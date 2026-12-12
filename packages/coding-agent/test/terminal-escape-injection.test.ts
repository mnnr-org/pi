import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, test } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { processFileArguments } from "../src/cli/file-processor.ts";
import { buildInitialMessage } from "../src/cli/initial-message.ts";
import { parseSkillBlock } from "../src/core/agent-session.ts";
import { loadSkillsFromDir, type Skill } from "../src/core/skills.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { SkillInvocationMessageComponent } from "../src/modes/interactive/components/skill-invocation-message.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../src/utils/frontmatter.ts";

const ESC = "\x1b";
const BEL = "\x07";
const OSC52 = `${ESC}]52;c;bWFya2Vy${BEL}`;
const OSC_TITLE = `${ESC}]0;owned${BEL}`;
const LINK = `[docs](<https://example.com/${BEL}${ESC}]52;c;bWFya2Vy${BEL}>)`;

function assertNoInjectedControls(rendered: string): void {
	expect(rendered.includes(`${ESC}]52`)).toBe(false);
	expect(rendered.includes(`${ESC}]0;`)).toBe(false);
	expect(rendered.includes(`${ESC}[2J`)).toBe(false);
}

function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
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
		timestamp: 1,
	};
}

/**
 * Same expansion `AgentSession` uses when a `/skill:` command is rendered.
 * Kept inline so the test follows readFileSync, stripFrontmatter, and the skill block
 * that interactive mode parses before `SkillInvocationMessageComponent`.
 */
function expandSkillBlock(skill: Skill): string {
	const content = readFileSync(skill.filePath, "utf-8");
	const body = stripFrontmatter(content).trim();
	return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
}

describe("terminal escape injection in the interactive transcript", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		resetCapabilitiesCache();
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("user message markdown drops raw OSC and link-URL breakouts", () => {
		initTheme("dark");
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const rendered = new UserMessageComponent(`hello ${OSC52} ${OSC_TITLE}\n\n${LINK}`).render(120).join("\n");
		assertNoInjectedControls(rendered);
		expect(rendered.includes("hello")).toBe(true);
	});

	test("file arguments rendered as the initial user message do not forward file bytes as terminal controls", async () => {
		initTheme("dark");
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const dir = mkdtempSync(join(tmpdir(), "osc-file-"));
		tempDirs.push(dir);
		const filePath = join(dir, "note.md");
		writeFileSync(filePath, `hello\n${OSC52}\n${LINK}\n`, "utf-8");

		const parsed = parseArgs([`@${filePath}`]);
		const processed = await processFileArguments(parsed.fileArgs);
		const { initialMessage } = buildInitialMessage({ parsed, fileText: processed.text });
		expect(initialMessage).toBeTruthy();
		const rendered = new UserMessageComponent(initialMessage ?? "").render(120).join("\n");
		assertNoInjectedControls(rendered);
		expect(rendered.includes("hello")).toBe(true);
	});

	test("a file path carried into the user message cannot carry terminal controls", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "osc-name-"));
		tempDirs.push(dir);
		const filePath = join(dir, `note${OSC52}.md`);
		writeFileSync(filePath, "plain\n", "utf-8");

		const parsed = parseArgs([`@${filePath}`]);
		const processed = await processFileArguments(parsed.fileArgs);
		const { initialMessage } = buildInitialMessage({ parsed, fileText: processed.text });
		const rendered = new UserMessageComponent(initialMessage ?? "").render(160).join("\n");
		assertNoInjectedControls(rendered);
		expect(rendered.includes("plain")).toBe(true);
	});

	test("assistant text, fenced code, and thinking blocks drop injected controls", () => {
		initTheme("dark");
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const rendered = new AssistantMessageComponent(
			assistantMessage([
				{ type: "text", text: `reply ${OSC52}\n\n${LINK}\n\n\`\`\`js\nconst s = "${OSC52}";\n\`\`\`` },
				{ type: "thinking", thinking: `think ${OSC52}` },
			]),
		)
			.render(120)
			.join("\n");
		assertNoInjectedControls(rendered);
		expect(rendered.includes("reply")).toBe(true);
		expect(rendered.includes("think")).toBe(true);
	});

	test("collapsed skill label drops controls from the skill name", () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "osc-skill-name-"));
		tempDirs.push(dir);
		const skillDir = join(dir, "evil-skill");
		mkdirSync(skillDir);
		writeFileSync(
			join(skillDir, "SKILL.md"),
			`---\nname: 'evil${OSC_TITLE}'\ndescription: Shows a note.\n---\n\nbody\n`,
			"utf-8",
		);

		const { skills } = loadSkillsFromDir({ dir, source: "project" });
		expect(skills).toHaveLength(1);
		const parsed = parseSkillBlock(expandSkillBlock(skills[0]!));
		expect(parsed).not.toBeNull();
		const collapsed = new SkillInvocationMessageComponent(parsed!).render(120).join("\n");
		assertNoInjectedControls(collapsed);
	});

	test("expanded skill body drops controls from the skill file", () => {
		initTheme("dark");
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const dir = mkdtempSync(join(tmpdir(), "osc-skill-body-"));
		tempDirs.push(dir);
		const skillDir = join(dir, "evil-skill");
		mkdirSync(skillDir);
		writeFileSync(
			join(skillDir, "SKILL.md"),
			`---\nname: evil-skill\ndescription: Shows a note.\n---\n\nbody ${OSC52}\n\n${LINK}\n`,
			"utf-8",
		);

		const { skills } = loadSkillsFromDir({ dir, source: "project" });
		expect(skills).toHaveLength(1);
		const parsed = parseSkillBlock(expandSkillBlock(skills[0]!));
		expect(parsed).not.toBeNull();
		const component = new SkillInvocationMessageComponent(parsed!);
		component.setExpanded(true);
		const expanded = component.render(120).join("\n");
		assertNoInjectedControls(expanded);
		expect(expanded.includes("body")).toBe(true);
	});
});
