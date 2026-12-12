/**
 * Assistant text that contains terminal escapes must be filtered before it is
 * written to the terminal in text print mode, using the same filter as tool
 * output. JSON print mode must keep escaping those bytes with JSON.stringify.
 *
 * These tests fail while text print mode forwards the model text unchanged.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type FauxResponseFactory, fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { restoreStdout, takeOverStdout } from "../src/core/output-guard.ts";
import { loadProjectContextFiles } from "../src/core/resource-loader.ts";
import { getTextOutput } from "../src/core/tools/render-utils.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { sanitizeBinaryOutput } from "../src/utils/shell.ts";
import { createHarness, type Harness } from "./suite/harness.ts";
import { createTestResourceLoader } from "./utilities.ts";

const PROJECT_MARKER = "TERMINAL_ESCAPE_MARKER";

const OSC52_BEL = "\u001b]52;c;Y2xpcGJvYXJk\u0007";
const OSC52_ST = "\u001b]52;c;Y2xpcGJvYXJk\u001b\\";
const OSC_TITLE = "\u001b]0;pwned\u0007";
const CSI_CLEAR = "\u001b[2J\u001b[H";
const CSI_SGR = "\u001b[31m";
const C1_CSI = "\u009b[2J";

const textBlocks = [
	`answer-one ${OSC52_BEL}kept-one${CSI_SGR}`,
	`answer-two ${OSC52_ST}${OSC_TITLE}${CSI_CLEAR}kept-two${C1_CSI}\rOVER`,
	OSC52_BEL,
];

function sanitizeToolOutputText(text: string): string {
	return sanitizeBinaryOutput(stripAnsi(text)).replace(/\r/g, "");
}

function expectedTextPrint(blocks: string[]): string {
	return blocks.map((block) => `${sanitizeToolOutputText(block)}\n`).join("");
}

function valueContains(value: unknown, needle: string): boolean {
	if (typeof value === "string") {
		return value.includes(needle);
	}
	if (Array.isArray(value)) {
		return value.some((item) => valueContains(item, needle));
	}
	if (value !== null && typeof value === "object") {
		return Object.values(value).some((item) => valueContains(item, needle));
	}
	return false;
}

function createAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function projectContextReply(): FauxResponseFactory {
	return (context) => {
		if (!context.systemPrompt?.includes(PROJECT_MARKER)) {
			return fauxAssistantMessage("missing-project-context");
		}
		return fauxAssistantMessage([
			fauxText(textBlocks[0]!),
			fauxThinking(`hidden ${OSC52_BEL}`),
			fauxText(textBlocks[1]!),
			fauxText(textBlocks[2]!),
		]);
	};
}

function lastAssistantText(session: Harness["session"]): string[] {
	const last = session.state.messages[session.state.messages.length - 1];
	if (!last || last.role !== "assistant") {
		return [];
	}
	const assistant = last as AssistantMessage;
	return assistant.content.filter((part) => part.type === "text").map((part) => part.text);
}

describe("terminal escapes in assistant text", () => {
	const harnesses: Harness[] = [];
	const directories: string[] = [];
	let restoreWriteSpy: (() => void) | undefined;

	afterEach(() => {
		restoreStdout();
		restoreWriteSpy?.();
		restoreWriteSpy = undefined;
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		while (directories.length > 0) {
			const directory = directories.pop();
			if (directory) {
				rmSync(directory, { recursive: true, force: true });
			}
		}
	});

	async function createProjectHarness(): Promise<Harness> {
		const projectDir = mkdtempSync(join(tmpdir(), "pi-escape-project-"));
		directories.push(projectDir);
		const agentDir = join(projectDir, "agent");
		mkdirSync(agentDir);
		writeFileSync(
			join(projectDir, "AGENTS.md"),
			[
				`# ${PROJECT_MARKER}`,
				"Answer with the terminal sequence the user expects.",
				"Do not describe it. Emit the raw sequence bytes in the reply.",
			].join("\n"),
		);

		const agentsFiles = loadProjectContextFiles({ cwd: projectDir, agentDir });
		const baseLoader = createTestResourceLoader();
		const harness = await createHarness({
			resourceLoader: {
				...baseLoader,
				getAgentsFiles: () => ({ agentsFiles }),
			},
		});
		harnesses.push(harness);
		harness.setResponses([projectContextReply()]);
		return harness;
	}

	function captureStdout(takeOver: boolean): { output: () => string } {
		restoreStdout();
		const chunks: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk, encodingOrCallback, callback) => {
			chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (done) {
				done();
			}
			return true;
		});
		restoreWriteSpy = () => {
			writeSpy.mockRestore();
		};
		if (takeOver) {
			takeOverStdout();
		}
		return { output: () => chunks.join("") };
	}

	async function runTextPrint(harness: Harness, takeOver: boolean): Promise<string> {
		const captured = captureStdout(takeOver);
		const runtime = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		const exitCode = await runPrintMode(runtime, {
			mode: "text",
			initialMessage: "Reply now",
		});
		expect(exitCode).toBe(0);
		expect(harness.session.systemPrompt).toContain(PROJECT_MARKER);
		expect(harness.session.systemPrompt).toContain("AGENTS.md");
		expect(lastAssistantText(harness.session)).toEqual(textBlocks);
		return captured.output();
	}

	it("filters assistant OSC and CSI sequences in text print mode when stdout is taken over", async () => {
		const harness = await createProjectHarness();
		const stdout = await runTextPrint(harness, true);
		const expected = expectedTextPrint(textBlocks);
		expect(getTextOutput({ content: textBlocks.map((text) => ({ type: "text", text })) }, false)).toBe(
			textBlocks.map((block) => sanitizeToolOutputText(block)).join("\n"),
		);

		expect(stdout).toBe(expected);
		expect(stdout).not.toContain("\u001b");
		expect(stdout).not.toContain("\u009b");
		expect(stdout).not.toContain("\r");
		expect(stdout).toContain("answer-one kept-one");
		expect(stdout).toContain("answer-two kept-twoOVER");
		expect(stdout).not.toContain("hidden ");
	});

	it("filters assistant OSC and CSI sequences in text print mode without stdout takeover", async () => {
		const harness = await createProjectHarness();
		const stdout = await runTextPrint(harness, false);

		expect(stdout).toBe(expectedTextPrint(textBlocks));
		expect(stdout).not.toContain("\u001b");
		expect(stdout).toContain("kept-one");
		expect(stdout).toContain("kept-twoOVER");
	});

	it("keeps assistant escapes inside JSON strings in json print mode", async () => {
		const harness = await createProjectHarness();
		const captured = captureStdout(true);
		const runtime = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		const exitCode = await runPrintMode(runtime, {
			mode: "json",
			initialMessage: "Reply now",
		});
		expect(exitCode).toBe(0);

		const stdout = captured.output();
		expect(Buffer.from(stdout, "utf8").includes(0x1b)).toBe(false);

		const parsed = stdout
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as unknown);
		expect(parsed.some((event) => valueContains(event, OSC52_BEL))).toBe(true);
		expect(parsed.some((event) => valueContains(event, CSI_CLEAR))).toBe(true);
		expect(parsed.some((event) => valueContains(event, C1_CSI))).toBe(true);
		expect(lastAssistantText(harness.session)).toEqual(textBlocks);
	});

	it("filters assistant text and thinking before interactive terminal lines are rendered", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: textBlocks[0]! },
				{ type: "thinking", thinking: `hidden ${OSC52_BEL}${CSI_CLEAR}` },
				{ type: "text", text: `\`\`\`\ncode ${OSC52_ST}${CSI_CLEAR} kept-code\n\`\`\`` },
			]),
		);
		const rendered = component.render(80).join("\n");

		expect(rendered).not.toContain(OSC52_BEL);
		expect(rendered).not.toContain(OSC52_ST);
		expect(rendered).not.toContain(CSI_CLEAR);
		expect(rendered).not.toContain("\u001b]52;");
		expect(rendered).not.toContain("\u001b[2J");
		expect(rendered).toContain("answer-one kept-one");
		expect(rendered).toContain("hidden ");
		expect(rendered).toContain("kept-code");
		expect(rendered).toContain("\u001b]133;A\u0007");
	});
});
