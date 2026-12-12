import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { getDefaultSessionDir, SessionManager } from "../../src/core/session-manager.ts";
import { runMigrations } from "../../src/migrations.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

const PROMPT_MARKER = "transcript-prompt-marker";
const TOOL_OUTPUT_MARKER = "transcript-tool-output-marker";

function posixMode(path: string): number {
	return statSync(path).mode & 0o777;
}

function transcriptFile(cwd: string, marker: string): string {
	const header = {
		type: "session",
		version: 3,
		id: "existing-session",
		timestamp: new Date(0).toISOString(),
		cwd,
	};
	const message = {
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: assistantMsg(marker),
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`;
}

function persistTranscript(sessionDir: string): string {
	const session = SessionManager.create("/tmp/project", sessionDir);
	session.appendMessage(userMsg(PROMPT_MARKER));
	session.appendMessage(assistantMsg("reply"));
	session.appendMessage({
		role: "bashExecution",
		command: "printf marker",
		output: TOOL_OUTPUT_MARKER,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: Date.now(),
	});
	const sessionFile = session.getSessionFile();
	if (!sessionFile) {
		throw new Error("expected a persisted session file");
	}
	return sessionFile;
}

describe("session transcript file permissions", () => {
	let previousUmask: number;
	let tempRoot: string;

	beforeEach(() => {
		previousUmask = process.umask(0o022);
		tempRoot = mkdtempSync(join(tmpdir(), "pi-transcript-mode-"));
		chmodSync(tempRoot, 0o755);
	});

	afterEach(() => {
		process.umask(previousUmask);
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("creates the agent and session directories as owner-only", () => {
		const agentDir = join(tempRoot, "agent");
		const cwd = join(tempRoot, "project");
		const sessionDir = getDefaultSessionDir(cwd, agentDir);

		expect(posixMode(agentDir)).toBe(0o700);
		expect(posixMode(join(agentDir, "sessions"))).toBe(0o700);
		expect(posixMode(sessionDir)).toBe(0o700);
	});

	it("tightens an existing session directory tree to owner-only", () => {
		const agentDir = join(tempRoot, "agent");
		const cwd = join(tempRoot, "project");
		const sessionDir = getDefaultSessionDir(cwd, agentDir);
		chmodSync(agentDir, 0o755);
		chmodSync(join(agentDir, "sessions"), 0o755);
		chmodSync(sessionDir, 0o755);

		getDefaultSessionDir(cwd, agentDir);

		expect(posixMode(agentDir)).toBe(0o700);
		expect(posixMode(join(agentDir, "sessions"))).toBe(0o700);
		expect(posixMode(sessionDir)).toBe(0o700);
	});

	it("creates a new session directory as owner-only", () => {
		const sessionDir = join(tempRoot, "sessions");
		SessionManager.create("/tmp/project", sessionDir);
		expect(posixMode(sessionDir)).toBe(0o700);
	});

	it("writes a new transcript as owner-only and stores the prompt and tool output", () => {
		const sessionFile = persistTranscript(join(tempRoot, "sessions"));
		const content = readFileSync(sessionFile, "utf8");

		expect(content).toContain(PROMPT_MARKER);
		expect(content).toContain(TOOL_OUTPUT_MARKER);
		expect(posixMode(sessionFile)).toBe(0o600);
	});

	it("keeps the transcript owner-only when a later entry is appended", () => {
		const sessionDir = join(tempRoot, "sessions");
		const session = SessionManager.create("/tmp/project", sessionDir);
		session.appendMessage(userMsg(PROMPT_MARKER));
		session.appendMessage(assistantMsg("reply"));
		const sessionFile = session.getSessionFile();
		if (!sessionFile) {
			throw new Error("expected a persisted session file");
		}
		session.appendMessage(assistantMsg("later"));

		expect(posixMode(sessionFile)).toBe(0o600);
		expect(readFileSync(sessionFile, "utf8")).toContain("later");
	});

	it("rewrites an empty session file as owner-only", () => {
		const sessionFile = join(tempRoot, "empty.jsonl");
		writeFileSync(sessionFile, "", { mode: 0o644 });
		chmodSync(sessionFile, 0o644);

		SessionManager.open(sessionFile, tempRoot);

		expect(readFileSync(sessionFile, "utf8")).toContain('"type":"session"');
		expect(posixMode(sessionFile)).toBe(0o600);
	});

	it("rewrites a branched session file as owner-only", () => {
		const sessionDir = join(tempRoot, "sessions");
		const session = SessionManager.create("/tmp/project", sessionDir);
		session.appendMessage(userMsg(PROMPT_MARKER));
		const assistantId = session.appendMessage(assistantMsg("reply"));

		const branched = session.createBranchedSession(assistantId);
		if (!branched) {
			throw new Error("expected a branched session file");
		}

		expect(readFileSync(branched, "utf8")).toContain(PROMPT_MARKER);
		expect(posixMode(branched)).toBe(0o600);
	});

	it("writes a forked transcript and its directory as owner-only", () => {
		const sourceFile = persistTranscript(join(tempRoot, "source"));
		const targetDir = join(tempRoot, "forked");

		const forked = SessionManager.forkFrom(sourceFile, "/tmp/project", targetDir);
		const forkedFile = forked.getSessionFile();
		if (!forkedFile) {
			throw new Error("expected a forked session file");
		}

		expect(readFileSync(forkedFile, "utf8")).toContain(PROMPT_MARKER);
		expect(readFileSync(forkedFile, "utf8")).toContain(TOOL_OUTPUT_MARKER);
		expect(posixMode(targetDir)).toBe(0o700);
		expect(posixMode(forkedFile)).toBe(0o600);
	});

	it("tightens an existing transcript when the session is opened", () => {
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(sessionDir, { recursive: true, mode: 0o755 });
		const sessionFile = join(sessionDir, "existing.jsonl");
		writeFileSync(sessionFile, transcriptFile("/tmp/project", PROMPT_MARKER), { mode: 0o644 });
		chmodSync(sessionFile, 0o644);

		SessionManager.open(sessionFile, sessionDir);

		expect(posixMode(sessionFile)).toBe(0o600);
	});

	it("tightens an existing transcript when continuing the most recent session", () => {
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(sessionDir, { recursive: true, mode: 0o755 });
		const sessionFile = join(sessionDir, "recent.jsonl");
		writeFileSync(sessionFile, transcriptFile("/tmp/project", PROMPT_MARKER), { mode: 0o644 });
		chmodSync(sessionFile, 0o644);

		const session = SessionManager.continueRecent("/tmp/project", sessionDir);

		expect(session.getSessionFile()).toBe(sessionFile);
		expect(posixMode(sessionFile)).toBe(0o600);
	});

	it("locks down transcripts moved by startup migration", () => {
		const agentDir = join(tempRoot, "agent");
		mkdirSync(agentDir, { recursive: true, mode: 0o755 });
		const legacyFile = join(agentDir, "legacy.jsonl");
		const projectCwd = join(tempRoot, "legacy-project");
		writeFileSync(legacyFile, transcriptFile(projectCwd, PROMPT_MARKER), { mode: 0o644 });
		chmodSync(legacyFile, 0o644);

		const previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		try {
			runMigrations(tempRoot);
		} finally {
			if (previousAgentDir === undefined) {
				delete process.env[ENV_AGENT_DIR];
			} else {
				process.env[ENV_AGENT_DIR] = previousAgentDir;
			}
		}

		const sessionsDir = join(agentDir, "sessions");
		const projectDirs = readdirSync(sessionsDir);
		expect(projectDirs).toHaveLength(1);
		const movedDir = join(sessionsDir, projectDirs[0] ?? "");
		const movedFiles = readdirSync(movedDir).filter((name) => name.endsWith(".jsonl"));
		expect(movedFiles).toEqual(["legacy.jsonl"]);
		const movedFile = join(movedDir, "legacy.jsonl");

		expect(readFileSync(movedFile, "utf8")).toContain(PROMPT_MARKER);
		expect(posixMode(sessionsDir)).toBe(0o700);
		expect(posixMode(movedDir)).toBe(0o700);
		expect(posixMode(movedFile)).toBe(0o600);
	});

	it("does not let another local account read a transcript under a group-searchable directory", () => {
		const chgrp = spawnSync("sudo", ["-n", "chgrp", "nogroup", tempRoot], { encoding: "utf8" });
		expect(chgrp.status, chgrp.stderr).toBe(0);
		chmodSync(tempRoot, 0o750);

		const sessionFile = persistTranscript(join(tempRoot, "sessions"));
		expect(readFileSync(sessionFile, "utf8")).toContain(PROMPT_MARKER);
		expect(readFileSync(sessionFile, "utf8")).toContain(TOOL_OUTPUT_MARKER);

		const read = spawnSync("sudo", ["-n", "-u", "nobody", "cat", sessionFile], { encoding: "utf8" });
		expect(read.stdout).not.toContain(PROMPT_MARKER);
		expect(read.stdout).not.toContain(TOOL_OUTPUT_MARKER);
		expect(read.status).not.toBe(0);
	});
});
