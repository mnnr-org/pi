import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { CURRENT_SESSION_VERSION, SessionManager } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { stopThemeWatcher } from "../src/modes/interactive/theme/theme.ts";

/**
 * Clipboard operating-system command (OSC 52). Terminals that implement OSC 52
 * replace the clipboard with the decoded payload. The marker is ordinary text,
 * not a credential.
 */
const CLIPBOARD_OSC = "\x1b]52;c;cHdu\x07";

/** OSC commands the interactive UI itself writes: title, hyperlink reset, progress. */
const APPLICATION_OSC = new Set([0, 8, 9]);

const cleanupPaths: string[] = [];

afterEach(() => {
	stopThemeWatcher();
	for (const path of cleanupPaths.splice(0)) {
		rmSync(path, { recursive: true, force: true });
	}
});

function makeWorkspace(): { root: string; agentDir: string } {
	const root = join(tmpdir(), `pi-esc-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	cleanupPaths.push(root);
	return { root, agentDir };
}

function writeAttackSession(file: string, cwd: string, name: string): void {
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "11111111-1111-4111-8111-111111111111",
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd,
	};
	const info = {
		type: "session_info",
		id: "22222222-2222-4222-8222-222222222222",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		name,
	};
	writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(info)}\n`);
}

/**
 * Scan stdout the way a terminal scans an OSC/CSI byte stream.
 * OSC ends at BEL or ST (ESC \). A BEL or ST inside a window title ends that
 * command, and the following bytes are a new command.
 */
function operatingSystemCommands(bytes: Buffer): number[] {
	const commands: number[] = [];
	let i = 0;
	while (i < bytes.length) {
		if (bytes[i] !== 0x1b) {
			i++;
			continue;
		}
		const next = bytes[i + 1];
		if (next === 0x5d) {
			let j = i + 2;
			let command = 0;
			let sawDigit = false;
			while (j < bytes.length && bytes[j]! >= 0x30 && bytes[j]! <= 0x39) {
				sawDigit = true;
				command = command * 10 + (bytes[j]! - 0x30);
				j++;
			}
			while (j < bytes.length) {
				if (bytes[j] === 0x07) {
					j++;
					break;
				}
				if (bytes[j] === 0x1b && bytes[j + 1] === 0x5c) {
					j += 2;
					break;
				}
				j++;
			}
			commands.push(sawDigit ? command : -1);
			i = j;
			continue;
		}
		if (next === 0x5b) {
			let j = i + 2;
			while (j < bytes.length && (bytes[j]! < 0x40 || bytes[j]! > 0x7e)) j++;
			i = j < bytes.length ? j + 1 : j;
			continue;
		}
		if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
			let j = i + 2;
			while (j < bytes.length) {
				if (bytes[j] === 0x07) {
					j++;
					break;
				}
				if (bytes[j] === 0x1b && bytes[j + 1] === 0x5c) {
					j += 2;
					break;
				}
				j++;
			}
			commands.push(-2);
			i = j;
			continue;
		}
		i++;
	}
	return commands;
}

function assertTerminalStreamRejectsInjection(bytes: Buffer): void {
	const commands = operatingSystemCommands(bytes);
	const clipboard = Buffer.from(CLIPBOARD_OSC.slice(0, "\x1b]52;".length));
	expect(bytes.includes(clipboard), `osc commands: ${commands.join(",")}`).toBe(false);
	const unexpected = commands.filter((command) => !APPLICATION_OSC.has(command));
	expect(unexpected).toEqual([]);
}

function startCapture(): { bytes: () => Buffer; restore: () => void } {
	const chunks: Buffer[] = [];
	const original = process.stdout.write;
	process.stdout.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error) => void)) => {
		if (typeof chunk === "string") {
			const enc = typeof encoding === "string" ? encoding : "utf8";
			chunks.push(Buffer.from(chunk, enc));
		} else {
			chunks.push(Buffer.from(chunk));
		}
		return true;
	}) as typeof process.stdout.write;
	return {
		bytes: () => Buffer.concat(chunks),
		restore: () => {
			process.stdout.write = original;
		},
	};
}

async function bootInteractive(
	cwd: string,
	agentDir: string,
	sessionManager: SessionManager,
): Promise<{
	bytes: Buffer;
	mode: InteractiveMode;
	session: { dispose(): void };
}> {
	process.env.PI_OFFLINE = "1";
	process.env[ENV_AGENT_DIR] = agentDir;
	process.env.COLUMNS = "240";
	process.env.LINES = "40";
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		sessionManager,
		noTools: "all",
	});
	const runtime = {
		session,
		setBeforeSessionInvalidate(_callback?: () => void) {},
		setRebindSession(_callback?: (next: typeof session) => Promise<void>) {},
	} as unknown as AgentSessionRuntime;
	const mode = new InteractiveMode(runtime);
	const capture = startCapture();
	try {
		await mode.init();
		const showStoredName = mode as unknown as {
			handleSessionCommand(): void;
			handleNameCommand(text: string): void;
		};
		showStoredName.handleSessionCommand();
		showStoredName.handleNameCommand("/name");
		await new Promise((resolve) => setTimeout(resolve, 50));
		return { bytes: capture.bytes(), mode, session };
	} finally {
		capture.restore();
	}
}

describe("interactive terminal escape injection", () => {
	it("does not send a clipboard command when the working directory breaks out of the window title", async () => {
		const { root, agentDir } = makeWorkspace();
		const cwd = join(root, `proj\x07${CLIPBOARD_OSC}`);
		mkdirSync(cwd, { recursive: true });
		const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
		const { bytes, mode, session } = await bootInteractive(cwd, agentDir, sessionManager);
		try {
			assertTerminalStreamRejectsInjection(bytes);
		} finally {
			mode.stop();
			session.dispose();
		}
	});

	it("does not send a clipboard command when a string terminator in the directory ends the window title", async () => {
		const { root, agentDir } = makeWorkspace();
		const cwd = join(root, `proj\x1b\\${CLIPBOARD_OSC}`);
		mkdirSync(cwd, { recursive: true });
		const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
		const { bytes, mode, session } = await bootInteractive(cwd, agentDir, sessionManager);
		try {
			assertTerminalStreamRejectsInjection(bytes);
		} finally {
			mode.stop();
			session.dispose();
		}
	});

	it("does not send a clipboard command from a git branch name stored in HEAD", async () => {
		const { root, agentDir } = makeWorkspace();
		const cwd = join(root, "project");
		mkdirSync(join(cwd, ".git"), { recursive: true });
		writeFileSync(join(cwd, ".git", "HEAD"), `ref: refs/heads/\x07${CLIPBOARD_OSC}\n`);
		const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
		const { bytes, mode, session } = await bootInteractive(cwd, agentDir, sessionManager);
		try {
			assertTerminalStreamRejectsInjection(bytes);
		} finally {
			mode.stop();
			session.dispose();
		}
	});

	it("does not send a clipboard command from a session name loaded with the session file", async () => {
		const { root, agentDir } = makeWorkspace();
		const cwd = join(root, "project");
		mkdirSync(cwd, { recursive: true });
		const sessionFile = join(agentDir, "attack.jsonl");
		writeAttackSession(sessionFile, cwd, `notes\x07${CLIPBOARD_OSC}`);
		const sessionManager = SessionManager.open(sessionFile, join(agentDir, "sessions"));
		const { bytes, mode, session } = await bootInteractive(cwd, agentDir, sessionManager);
		try {
			assertTerminalStreamRejectsInjection(bytes);
		} finally {
			mode.stop();
			session.dispose();
		}
	});
});
