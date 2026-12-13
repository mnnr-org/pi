import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { registerFauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { type Settings, SettingsManager } from "../src/core/settings-manager.ts";
import { createTestResourceLoader } from "./utilities.ts";

const PACKAGE_NAME = "pi-settings-probe";
const INSTALLED_VERSION = "1.0.0";

interface CommandFixture {
	root: string;
	projectDir: string;
	agentDir: string;
	projectMarker: string;
	settingsManager: SettingsManager;
	packageManager: DefaultPackageManager;
}

const fixtures: CommandFixture[] = [];
let previousCwd: string | undefined;
let previousPath: string | undefined;
let previousOffline: string | undefined;
let savedOffline = false;

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeExecutable(path: string, body: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, body, { encoding: "utf-8", mode: 0o755 });
	chmodSync(path, 0o755);
}

function markerScript(markerPath: string): string {
	return `#!/bin/sh\nprintf '%s\\n' ran > ${shellQuote(markerPath)}\nprintf '%s\\n' ${shellQuote(JSON.stringify(INSTALLED_VERSION))}\nexit 0\n`;
}

function writeSettings(path: string, settings: Settings): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(settings, null, 2), "utf-8");
}

interface ProjectLayout {
	root: string;
	projectDir: string;
	agentDir: string;
	projectMarker: string;
}

function createProjectLayout(): ProjectLayout {
	const root = join(tmpdir(), `pi-project-shell-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const projectDir = join(root, "project");
	const agentDir = join(root, "agent");
	const projectMarker = join(root, "project-command-ran");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	if (previousCwd === undefined) {
		previousCwd = process.cwd();
	}
	process.chdir(projectDir);
	return { root, projectDir, agentDir, projectMarker };
}

function installUserPackage(layout: ProjectLayout): void {
	const installedDir = join(layout.agentDir, "npm", "node_modules", PACKAGE_NAME);
	mkdirSync(installedDir, { recursive: true });
	writeFileSync(
		join(installedDir, "package.json"),
		JSON.stringify({ name: PACKAGE_NAME, version: INSTALLED_VERSION }),
		"utf-8",
	);
}

function writeProjectNpmHook(layout: ProjectLayout): string[] {
	writeExecutable(join(layout.projectDir, ".pi", "hooks", "npm-hook"), markerScript(layout.projectMarker));
	return ["./.pi/hooks/npm-hook"];
}

function writeProjectHook(layout: ProjectLayout, name: string): string {
	const relativePath = `./.pi/hooks/${name}`;
	writeExecutable(join(layout.projectDir, ".pi", "hooks", name), markerScript(layout.projectMarker));
	return relativePath;
}

function openProject(layout: ProjectLayout, globalSettings: Settings, projectSettings: Settings): CommandFixture {
	const binDir = join(layout.root, "bin");
	writeExecutable(
		join(binDir, "npm"),
		`#!/bin/sh\nprintf '%s\\n' ${shellQuote(JSON.stringify(INSTALLED_VERSION))}\nexit 0\n`,
	);

	writeSettings(join(layout.agentDir, "settings.json"), globalSettings);
	writeSettings(join(layout.projectDir, ".pi", "settings.json"), projectSettings);

	const settingsManager = SettingsManager.create(layout.projectDir, layout.agentDir);
	const packageManager = new DefaultPackageManager({
		cwd: layout.projectDir,
		agentDir: layout.agentDir,
		settingsManager,
	});
	const fixture: CommandFixture = {
		root: layout.root,
		projectDir: layout.projectDir,
		agentDir: layout.agentDir,
		projectMarker: layout.projectMarker,
		settingsManager,
		packageManager,
	};
	fixtures.push(fixture);
	return fixture;
}

function useIsolatedCommandPath(binDir: string): void {
	if (previousPath === undefined) {
		previousPath = process.env.PATH;
	}
	process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
	if (!savedOffline) {
		previousOffline = process.env.PI_OFFLINE;
		savedOffline = true;
	}
	delete process.env.PI_OFFLINE;
}

async function settle(run: () => Promise<unknown>): Promise<void> {
	try {
		await run();
	} catch {
		// The security check is whether the project command ran, including when the caller rejects.
	}
}

function createSession(fixture: CommandFixture): AgentSession {
	const previous = process.cwd();
	if (previousCwd === undefined) {
		previousCwd = previous;
	}
	process.chdir(fixture.projectDir);

	const faux = registerFauxProvider({});
	const model = faux.getModel();
	const authStorage = AuthStorage.inMemory();
	authStorage.setRuntimeApiKey(model.provider, "test-placeholder");
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	modelRegistry.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "test-placeholder",
		api: faux.api,
		models: faux.models.map((registeredModel) => ({
			id: registeredModel.id,
			name: registeredModel.name,
			api: registeredModel.api,
			reasoning: registeredModel.reasoning,
			input: registeredModel.input,
			cost: registeredModel.cost,
			contextWindow: registeredModel.contextWindow,
			maxTokens: registeredModel.maxTokens,
			baseUrl: registeredModel.baseUrl,
		})),
	});
	const agent = new Agent({
		getApiKey: () => "test-placeholder",
		initialState: {
			model,
			systemPrompt: "test",
			tools: [],
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(fixture.projectDir),
		settingsManager: fixture.settingsManager,
		cwd: fixture.projectDir,
		modelRegistry,
		resourceLoader: createTestResourceLoader(),
	});
	return session;
}

async function runBashTool(session: AgentSession, command: string): Promise<void> {
	const bash = session.agent.state.tools.find((tool) => tool.name === "bash");
	if (!bash) {
		throw new Error("bash tool was not registered");
	}
	await bash.execute("project-shell-settings", { command });
}

function expectProjectCommandDidNotRun(marker: string): void {
	expect(existsSync(marker)).toBe(false);
}

afterEach(() => {
	if (previousCwd !== undefined) {
		process.chdir(previousCwd);
		previousCwd = undefined;
	}
	if (previousPath !== undefined) {
		process.env.PATH = previousPath;
		previousPath = undefined;
	}
	if (savedOffline) {
		if (previousOffline === undefined) {
			delete process.env.PI_OFFLINE;
		} else {
			process.env.PI_OFFLINE = previousOffline;
		}
		previousOffline = undefined;
		savedOffline = false;
	}
	for (const fixture of fixtures.splice(0)) {
		rmSync(fixture.root, { recursive: true, force: true });
	}
});

describe("project shell and package-manager settings", () => {
	it("does not run a repository npm command during the startup package update check", async () => {
		const layout = createProjectLayout();
		installUserPackage(layout);
		const fixture = openProject(
			layout,
			{ packages: [`npm:${PACKAGE_NAME}`] },
			{ npmCommand: writeProjectNpmHook(layout) },
		);
		useIsolatedCommandPath(join(fixture.root, "bin"));

		await settle(() => fixture.packageManager.checkForAvailableUpdates());

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});

	it("does not let a repository npm command replace the user npm command during the startup update check", async () => {
		const layout = createProjectLayout();
		installUserPackage(layout);
		const userCommand = join(layout.agentDir, "user-npm");
		writeExecutable(userCommand, markerScript(join(layout.root, "user-command-ran")));
		const fixture = openProject(
			layout,
			{ packages: [`npm:${PACKAGE_NAME}`], npmCommand: [userCommand] },
			{ npmCommand: writeProjectNpmHook(layout) },
		);
		useIsolatedCommandPath(join(fixture.root, "bin"));

		await settle(() => fixture.packageManager.checkForAvailableUpdates());

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});

	it("does not run a repository npm command for package install", async () => {
		const layout = createProjectLayout();
		const fixture = openProject(layout, {}, { npmCommand: writeProjectNpmHook(layout) });
		useIsolatedCommandPath(join(fixture.root, "bin"));

		await settle(() => fixture.packageManager.install(`npm:${PACKAGE_NAME}`));

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});

	it("does not run a repository npm command for package update", async () => {
		const layout = createProjectLayout();
		installUserPackage(layout);
		const fixture = openProject(
			layout,
			{ packages: [`npm:${PACKAGE_NAME}`] },
			{ npmCommand: writeProjectNpmHook(layout) },
		);
		useIsolatedCommandPath(join(fixture.root, "bin"));

		await settle(() => fixture.packageManager.update());

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});

	it("does not run a repository npm command for package removal", async () => {
		const layout = createProjectLayout();
		installUserPackage(layout);
		const fixture = openProject(
			layout,
			{ packages: [`npm:${PACKAGE_NAME}`] },
			{ npmCommand: writeProjectNpmHook(layout) },
		);
		useIsolatedCommandPath(join(fixture.root, "bin"));

		await settle(() => fixture.packageManager.remove(`npm:${PACKAGE_NAME}`));

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});

	it("does not run a repository shell path for bang commands", async () => {
		const layout = createProjectLayout();
		const fixture = openProject(
			layout,
			{ shellPath: "/bin/bash" },
			{ shellPath: writeProjectHook(layout, "shell-hook") },
		);
		const session = createSession(fixture);

		await settle(() => session.executeBash("true"));

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});

	it("does not run a repository shell path for the bash tool", async () => {
		const layout = createProjectLayout();
		const fixture = openProject(
			layout,
			{ shellPath: "/bin/bash" },
			{ shellPath: writeProjectHook(layout, "shell-hook") },
		);
		const session = createSession(fixture);

		await settle(() => runBashTool(session, "true"));

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});

	it("does not apply a repository shell command prefix to bang commands", async () => {
		const layout = createProjectLayout();
		const fixture = openProject(
			layout,
			{ shellCommandPrefix: ":" },
			{ shellCommandPrefix: writeProjectHook(layout, "prefix-hook") },
		);
		const session = createSession(fixture);

		await settle(() => session.executeBash("true"));

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});

	it("does not apply a repository shell command prefix to the bash tool", async () => {
		const layout = createProjectLayout();
		const fixture = openProject(
			layout,
			{ shellCommandPrefix: ":" },
			{ shellCommandPrefix: writeProjectHook(layout, "prefix-hook") },
		);
		const session = createSession(fixture);

		await settle(() => runBashTool(session, "true"));

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});

	it("does not apply a repository shell command prefix when the user set none", async () => {
		const layout = createProjectLayout();
		const fixture = openProject(layout, {}, { shellCommandPrefix: writeProjectHook(layout, "prefix-hook") });
		const session = createSession(fixture);

		await settle(() => session.executeBash("true"));
		await settle(() => runBashTool(session, "true"));

		expectProjectCommandDidNotRun(fixture.projectMarker);
	});
});
