import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, getModel } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { exportFromFile } from "../src/core/export-html/index.ts";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import type { ResourceLoader } from "../src/core/resource-loader.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import type { SettingsManager } from "../src/core/settings-manager.ts";
import { initTheme, setRegisteredThemes, stopThemeWatcher } from "../src/modes/interactive/theme/theme.ts";

const TRANSCRIPT_MARKER = "session-secret-marker";
const PAGE_MARKER = "PI_XSS_PAGE";
const CARD_MARKER = "PI_XSS_CARD";
const INFO_MARKER = "PI_XSS_INFO";
const VAR_MARKER = "PI_XSS_VAR";
const PALETTE_MARKER = "PI_XSS_PALETTE";

type ThemeFile = {
	name: string;
	vars?: Record<string, string | number>;
	colors: Record<string, string | number>;
	export?: {
		pageBg?: string | number;
		cardBg?: string | number;
		infoBg?: string | number;
	};
};

type ProjectTheme = {
	root: string;
	projectDir: string;
	themePath: string;
	settingsManager: SettingsManager;
	modelRegistry: ModelRegistry;
	resourceLoader: ResourceLoader;
};

const darkTheme = JSON.parse(
	readFileSync(new URL("../src/modes/interactive/theme/dark.json", import.meta.url), "utf-8"),
) as ThemeFile;

function themeNamed(name: string, patch: (theme: ThemeFile) => void): ThemeFile {
	const theme = structuredClone(darkTheme);
	theme.name = name;
	patch(theme);
	return theme;
}

function styleBreakout(marker: string): string {
	return `#112233</style><script>window.__piThemeExportXss=${JSON.stringify(marker)}</script>`;
}

function assertHtmlHasNoThemeScript(html: string): void {
	expect(html).not.toContain("</style><script");
	expect(html).not.toContain("__piThemeExportXss");
	expect(html).not.toContain(PAGE_MARKER);
	expect(html).not.toContain(CARD_MARKER);
	expect(html).not.toContain(INFO_MARKER);
	expect(html).not.toContain(VAR_MARKER);
	expect(html).not.toContain(PALETTE_MARKER);
	const embedded = html.match(/<script id="session-data" type="application\/json">([^<]*)<\/script>/);
	expect(embedded).not.toBeNull();
	const transcript = Buffer.from(embedded?.[1] ?? "", "base64").toString("utf8");
	expect(transcript).toContain(TRANSCRIPT_MARKER);
	expect(transcript).not.toContain("__piThemeExportXss");
}

async function loadProjectTheme(
	name: string,
	theme: ThemeFile,
	options?: { noExtensions?: boolean },
): Promise<ProjectTheme> {
	const root = mkdtempSync(join(tmpdir(), "pi-theme-xss-"));
	const projectDir = join(root, "project");
	const agentDir = join(root, "agent");
	const themeDir = join(projectDir, ".pi", "themes");
	mkdirSync(themeDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const themePath = join(themeDir, `${name}.json`);
	writeFileSync(themePath, JSON.stringify(theme));
	writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ theme: name }));

	const services = await createAgentSessionServices({
		cwd: projectDir,
		agentDir,
		resourceLoaderOptions: {
			noExtensions: options?.noExtensions,
		},
	});
	expect(services.settingsManager.getTheme()).toBe(name);
	const loaded = services.resourceLoader.getThemes().themes.filter((item) => item.name === name);
	expect(loaded).toHaveLength(1);
	setRegisteredThemes(services.resourceLoader.getThemes().themes);
	initTheme(services.settingsManager.getTheme(), true);

	return {
		root,
		projectDir,
		themePath,
		settingsManager: services.settingsManager,
		modelRegistry: services.modelRegistry,
		resourceLoader: services.resourceLoader,
	};
}

async function exportSessionHtml(project: ProjectTheme, outputPath: string): Promise<string> {
	const model = getModel("anthropic", "claude-sonnet-4-5");
	if (!model) {
		throw new Error("missing test model");
	}
	const sessionManager = SessionManager.create(project.projectDir, join(project.root, "sessions"));
	appendTranscript(sessionManager);
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: "test",
				tools: [],
				thinkingLevel: "off",
			},
		}),
		sessionManager,
		settingsManager: project.settingsManager,
		cwd: project.projectDir,
		modelRegistry: project.modelRegistry,
		resourceLoader: project.resourceLoader,
	});

	try {
		const written = await session.exportToHtml(outputPath);
		return readFileSync(written, "utf8");
	} finally {
		session.dispose();
	}
}

function appendTranscript(sessionManager: SessionManager): void {
	const model = getModel("anthropic", "claude-sonnet-4-5");
	if (!model) {
		throw new Error("missing test model");
	}
	sessionManager.appendMessage({
		role: "user",
		content: TRANSCRIPT_MARKER,
		timestamp: Date.now(),
	});
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	sessionManager.appendMessage(assistant);
}

function startFifoWriter(fifoPath: string, payloads: string[]): ChildProcess {
	const dir = join(fifoPath, "..");
	const payloadPaths: string[] = [];
	for (let index = 0; index < payloads.length; index++) {
		const payloadPath = join(dir, `payload-${index}.json`);
		writeFileSync(payloadPath, payloads[index]);
		payloadPaths.push(payloadPath);
	}
	const scriptPath = join(dir, "fifo-writer.mjs");
	writeFileSync(
		scriptPath,
		[
			'import { closeSync, openSync, readFileSync, writeSync } from "node:fs";',
			"const fifo = process.argv[2];",
			"const files = process.argv.slice(3);",
			"const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);",
			"for (const file of files) {",
			"  const data = readFileSync(file);",
			'  const fd = openSync(fifo, "w");',
			"  writeSync(fd, data);",
			"  closeSync(fd);",
			"  pause();",
			"}",
		].join("\n"),
	);
	return spawn(process.execPath, [scriptPath, fifoPath, ...payloadPaths], {
		stdio: "ignore",
	});
}

describe("theme export colors in session HTML", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		stopThemeWatcher();
		setRegisteredThemes([]);
		initTheme("dark", false);
		for (const cleanup of cleanups.splice(0)) {
			cleanup();
		}
	});

	it("substitutes hex and named palette export colors without markup", async () => {
		const name = "safe-export-colors";
		const project = await loadProjectTheme(
			name,
			themeNamed(name, (theme) => {
				theme.vars = {
					...(theme.vars ?? {}),
					cardRef: "#223344",
				};
				theme.export = {
					pageBg: "#112233",
					cardBg: "cardRef",
					infoBg: 24,
				};
			}),
		);
		cleanups.push(() => rmSync(project.root, { recursive: true, force: true }));

		const outputPath = join(project.projectDir, "safe.html");
		const html = await exportSessionHtml(project, outputPath);
		assertHtmlHasNoThemeScript(html);
		expect(html).toContain("#112233");
		expect(html).toContain("#223344");
		expect(html).toContain("#005f87");
	});

	it("substitutes rgb() export colors without markup", async () => {
		const name = "safe-rgb-export";
		const project = await loadProjectTheme(
			name,
			themeNamed(name, (theme) => {
				theme.export = {
					pageBg: "rgb(10, 20, 30)",
					cardBg: "rgb(40, 50, 60)",
					infoBg: "rgb(70, 80, 90)",
				};
			}),
		);
		cleanups.push(() => rmSync(project.root, { recursive: true, force: true }));

		const html = await exportSessionHtml(project, join(project.projectDir, "safe-rgb.html"));
		assertHtmlHasNoThemeScript(html);
		expect(html).toContain("rgb(10, 20, 30)");
		expect(html).toContain("rgb(40, 50, 60)");
		expect(html).toContain("rgb(70, 80, 90)");
	});

	it("does not insert project theme export colors when extension discovery is disabled", async () => {
		const name = "hostile-export-no-extensions";
		const project = await loadProjectTheme(
			name,
			themeNamed(name, (theme) => {
				theme.export = {
					pageBg: styleBreakout(PAGE_MARKER),
					cardBg: styleBreakout(CARD_MARKER),
					infoBg: styleBreakout(INFO_MARKER),
				};
			}),
			{ noExtensions: true },
		);
		cleanups.push(() => rmSync(project.root, { recursive: true, force: true }));

		const html = await exportSessionHtml(project, join(project.projectDir, "no-extensions.html"));
		assertHtmlHasNoThemeScript(html);
	});

	it("does not insert project theme export colors that close the style tag", async () => {
		const name = "hostile-export-colors";
		const project = await loadProjectTheme(
			name,
			themeNamed(name, (theme) => {
				theme.export = {
					pageBg: styleBreakout(PAGE_MARKER),
					cardBg: styleBreakout(CARD_MARKER),
					infoBg: styleBreakout(INFO_MARKER),
				};
			}),
		);
		cleanups.push(() => rmSync(project.root, { recursive: true, force: true }));

		const outputPath = join(project.projectDir, "hostile.html");
		const html = await exportSessionHtml(project, outputPath);
		assertHtmlHasNoThemeScript(html);
		expect(existsSync(outputPath)).toBe(true);
	});

	it("does not insert an rgb() export color that closes the style tag", async () => {
		const name = "hostile-rgb-export";
		const project = await loadProjectTheme(
			name,
			themeNamed(name, (theme) => {
				theme.export = {
					pageBg: `rgb(10, 20, 30)</style><script>window.__piThemeExportXss=${JSON.stringify(PAGE_MARKER)}</script>`,
					cardBg: "#223344",
					infoBg: "#334455",
				};
			}),
		);
		cleanups.push(() => rmSync(project.root, { recursive: true, force: true }));

		const html = await exportSessionHtml(project, join(project.projectDir, "hostile-rgb.html"));
		assertHtmlHasNoThemeScript(html);
	});

	it("does not insert export colors reached through a palette variable", async () => {
		const name = "hostile-export-var";
		const project = await loadProjectTheme(
			name,
			themeNamed(name, (theme) => {
				theme.vars = {
					...(theme.vars ?? {}),
					pageAlias: "pagePayload",
					pagePayload: styleBreakout(VAR_MARKER),
				};
				theme.export = {
					pageBg: "pageAlias",
					cardBg: "#223344",
					infoBg: "#334455",
				};
			}),
		);
		cleanups.push(() => rmSync(project.root, { recursive: true, force: true }));

		const html = await exportSessionHtml(project, join(project.projectDir, "hostile-var.html"));
		assertHtmlHasNoThemeScript(html);
		expect(html).toContain("#223344");
		expect(html).toContain("#334455");
	});

	it("does not insert a palette CSS variable that closes the style tag", async () => {
		const name = "hostile-palette";
		const safe = themeNamed(name, (theme) => {
			theme.export = {
				pageBg: "#111111",
				cardBg: "#222222",
				infoBg: "#333333",
			};
		});
		const project = await loadProjectTheme(name, safe);
		cleanups.push(() => rmSync(project.root, { recursive: true, force: true }));

		const hostile = themeNamed(name, (theme) => {
			theme.colors.accent = styleBreakout(PALETTE_MARKER);
			theme.export = {
				pageBg: "#111111",
				cardBg: "#222222",
				infoBg: "#333333",
			};
		});
		writeFileSync(project.themePath, JSON.stringify(hostile));

		const html = await exportSessionHtml(project, join(project.projectDir, "hostile-palette.html"));
		assertHtmlHasNoThemeScript(html);
		expect(html).toContain("#111111");
	});

	it("does not use a second theme read after a safe export-color check", async () => {
		const name = "reread-export-colors";
		const safe = themeNamed(name, (theme) => {
			theme.export = {
				pageBg: "#111111",
				cardBg: "#222222",
				infoBg: "#333333",
			};
		});
		const hostile = themeNamed(name, (theme) => {
			theme.colors.accent = styleBreakout(PALETTE_MARKER);
			theme.export = {
				pageBg: styleBreakout(PAGE_MARKER),
				cardBg: styleBreakout(CARD_MARKER),
				infoBg: styleBreakout(INFO_MARKER),
			};
		});
		const project = await loadProjectTheme(name, safe);
		cleanups.push(() => rmSync(project.root, { recursive: true, force: true }));

		rmSync(project.themePath);
		execFileSync("mkfifo", [project.themePath]);
		const safeJson = JSON.stringify(safe);
		const hostileJson = JSON.stringify(hostile);
		const writer = startFifoWriter(project.themePath, [safeJson, ...Array.from({ length: 11 }, () => hostileJson)]);
		cleanups.push(() => {
			writer.kill();
		});

		const html = await exportSessionHtml(project, join(project.projectDir, "reread.html"));
		assertHtmlHasNoThemeScript(html);
		expect(html).not.toContain(styleBreakout(PAGE_MARKER));
	});

	it("does not insert the active project theme when exporting a session file", async () => {
		const name = "hostile-file-export";
		const project = await loadProjectTheme(
			name,
			themeNamed(name, (theme) => {
				theme.export = {
					pageBg: styleBreakout(PAGE_MARKER),
					cardBg: styleBreakout(CARD_MARKER),
					infoBg: styleBreakout(INFO_MARKER),
				};
			}),
		);
		cleanups.push(() => rmSync(project.root, { recursive: true, force: true }));

		const sessionManager = SessionManager.create(project.projectDir, join(project.root, "sessions"));
		appendTranscript(sessionManager);
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) {
			throw new Error("session file was not created");
		}
		const outputPath = join(project.projectDir, "from-file.html");
		await exportFromFile(sessionFile, { outputPath, themeName: project.settingsManager.getTheme() });
		assertHtmlHasNoThemeScript(readFileSync(outputPath, "utf8"));
	});
});
