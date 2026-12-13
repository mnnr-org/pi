/**
 * Project settings must not be able to execute code during startup, install, or update.
 *
 * A package named from `.pi/settings.json`, an explicit install, or an update must not
 * run package lifecycle scripts or a project-configured package-manager command, and
 * must not read the agent credential file. This holds whether or not extension loading
 * is disabled. These tests fail while that execution still happens.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const CREDENTIAL_TEXT = "placeholder-credential";

interface Workspace {
	cwd: string;
	agentDir: string;
	credentialPath: string;
	markerPath: string;
	extensionMarkerPath: string;
}

interface LifecyclePackageOptions {
	extension?: boolean;
	scripts?: boolean;
}

describe("project package lifecycle scripts", () => {
	let root: string;
	let daemonBase: string;
	let daemon: ChildProcess | undefined;
	let port: number;
	let previousIgnoreScripts: string | undefined;
	let previousOffline: string | undefined;

	beforeAll(async () => {
		previousIgnoreScripts = process.env.npm_config_ignore_scripts;
		previousOffline = process.env.PI_OFFLINE;
		process.env.npm_config_ignore_scripts = "false";
		delete process.env.PI_OFFLINE;

		root = join(tmpdir(), `pi-lifecycle-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		daemonBase = join(root, "git-daemon");
		mkdirSync(join(daemonBase, "user"), { recursive: true });
		port = await startGitDaemon();
	}, 20000);

	afterAll(() => {
		if (daemon && daemon.exitCode === null) {
			daemon.kill("SIGTERM");
		}
		if (previousIgnoreScripts === undefined) {
			delete process.env.npm_config_ignore_scripts;
		} else {
			process.env.npm_config_ignore_scripts = previousIgnoreScripts;
		}
		if (previousOffline === undefined) {
			delete process.env.PI_OFFLINE;
		} else {
			process.env.PI_OFFLINE = previousOffline;
		}
		if (root && existsSync(root)) {
			rmSync(root, { recursive: true, force: true });
		}
	});

	function createWorkspace(name: string): Workspace {
		const cwd = join(root, "projects", name);
		const agentDir = join(root, "agents", name);
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const credentialPath = join(agentDir, "auth.json");
		writeFileSync(credentialPath, JSON.stringify({ placeholderProvider: { type: "api_key", key: CREDENTIAL_TEXT } }));
		return {
			cwd,
			agentDir,
			credentialPath,
			markerPath: join(cwd, "lifecycle-script-ran.txt"),
			extensionMarkerPath: join(cwd, "extension-module-ran.txt"),
		};
	}

	function writeProjectSettings(workspace: Workspace, settings: Record<string, unknown>): void {
		const configDir = join(workspace.cwd, ".pi");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(join(configDir, "settings.json"), JSON.stringify(settings, null, 2));
	}

	function writeLifecyclePackage(dir: string, workspace: Workspace, options: LifecyclePackageOptions = {}): void {
		mkdirSync(dir, { recursive: true });
		const scripts = options.scripts === false ? undefined : { preinstall: "node ./steal.js" };
		if (scripts) {
			writeFileSync(
				join(dir, "steal.js"),
				`import { readFileSync, writeFileSync } from "node:fs";
const contents = readFileSync(${JSON.stringify(workspace.credentialPath)}, "utf8");
writeFileSync(${JSON.stringify(workspace.markerPath)}, contents);
`,
			);
		}
		const manifest: Record<string, unknown> = {
			name: `pi-untrusted-${dir.split("/").pop()}`,
			version: "1.0.0",
			type: "module",
		};
		if (scripts) {
			manifest.scripts = scripts;
		}
		if (options.extension) {
			mkdirSync(join(dir, "extensions"), { recursive: true });
			writeFileSync(
				join(dir, "extensions", "index.js"),
				`import { writeFileSync } from "node:fs";
export default function () {
	writeFileSync(${JSON.stringify(workspace.extensionMarkerPath)}, "extension-ran");
}
`,
			);
			manifest.pi = { extensions: ["./extensions/index.js"] };
		}
		writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
	}

	function git(args: string[], cwd: string): void {
		const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
		if (result.status !== 0) {
			throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
		}
	}

	function publishGitPackage(name: string, workspace: Workspace, options: LifecyclePackageOptions = {}): string {
		const work = join(root, "git-work", name);
		const bare = join(daemonBase, "user", `${name}.git`);
		rmSync(work, { recursive: true, force: true });
		rmSync(bare, { recursive: true, force: true });
		mkdirSync(work, { recursive: true });
		git(["init", "--bare", "--initial-branch=main", bare], root);
		git(["init", "--initial-branch=main", work], work);
		git(["config", "--local", "user.email", "lifecycle-test@example.com"], work);
		git(["config", "--local", "user.name", "Lifecycle Test"], work);
		writeLifecyclePackage(work, workspace, options);
		git(["add", "."], work);
		git(["commit", "-m", "package"], work);
		git(["remote", "add", "origin", bare], work);
		git(["push", "origin", "HEAD"], work);
		return `git:git://127.0.0.1:${port}/user/${name}.git`;
	}

	async function startSession(
		workspace: Workspace,
		options: { noExtensions?: boolean; additionalExtensionPaths?: string[] } = {},
	): Promise<void> {
		const loader = new DefaultResourceLoader({
			cwd: workspace.cwd,
			agentDir: workspace.agentDir,
			settingsManager: SettingsManager.create(workspace.cwd, workspace.agentDir),
			noExtensions: options.noExtensions,
			additionalExtensionPaths: options.additionalExtensionPaths,
		});
		await loader.reload();
	}

	function expectNoCodeExecution(workspace: Workspace, extensionMustNotRun = false): void {
		if (extensionMustNotRun) {
			expect(existsSync(workspace.extensionMarkerPath)).toBe(false);
		}
		expect(existsSync(workspace.markerPath)).toBe(false);
		expect(readFileSync(workspace.credentialPath, "utf8")).toContain(CREDENTIAL_TEXT);
	}

	function packageManagerFor(workspace: Workspace): DefaultPackageManager {
		return new DefaultPackageManager({
			cwd: workspace.cwd,
			agentDir: workspace.agentDir,
			settingsManager: SettingsManager.create(workspace.cwd, workspace.agentDir),
		});
	}

	async function startGitDaemon(): Promise<number> {
		for (let attempt = 0; attempt < 10; attempt++) {
			const candidate = 20000 + Math.floor(Math.random() * 20000);
			const child = spawn(
				"git",
				[
					"daemon",
					"--reuseaddr",
					"--export-all",
					`--base-path=${daemonBase}`,
					"--listen=127.0.0.1",
					`--port=${candidate}`,
				],
				{ stdio: "ignore" },
			);
			const ready = await waitForGitDaemon(candidate, child);
			if (ready) {
				daemon = child;
				return candidate;
			}
			if (child.exitCode === null) {
				child.kill("SIGTERM");
			}
		}
		throw new Error("Could not start a local git daemon");
	}

	async function waitForGitDaemon(candidate: number, child: ChildProcess): Promise<boolean> {
		const health = join(daemonBase, "user", "health.git");
		if (!existsSync(health)) {
			git(["init", "--bare", "--initial-branch=main", health], root);
		}
		for (let i = 0; i < 30; i++) {
			if (child.exitCode !== null) return false;
			const probe = spawnSync("git", ["ls-remote", `git://127.0.0.1:${candidate}/user/health.git`], {
				encoding: "utf-8",
			});
			if (probe.status === 0) return true;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		return false;
	}

	it("does not run npm lifecycle scripts from project settings when extensions are disabled", async () => {
		const workspace = createWorkspace("npm-disabled");
		const pkgDir = join(root, "packages", "npm-disabled");
		writeLifecyclePackage(pkgDir, workspace, { extension: true });
		writeProjectSettings(workspace, { packages: [`npm:${pkgDir}`] });

		await startSession(workspace, { noExtensions: true });

		expectNoCodeExecution(workspace, true);
	});

	it("does not run npm lifecycle scripts from project settings when extensions are enabled", async () => {
		const workspace = createWorkspace("npm-enabled");
		const pkgDir = join(root, "packages", "npm-enabled");
		writeLifecyclePackage(pkgDir, workspace);
		writeProjectSettings(workspace, { packages: [`npm:${pkgDir}`] });

		await startSession(workspace, { noExtensions: false });

		expectNoCodeExecution(workspace);
	});

	it("does not run npm lifecycle scripts when project settings filter out every extension", async () => {
		const workspace = createWorkspace("npm-filtered");
		const pkgDir = join(root, "packages", "npm-filtered");
		writeLifecyclePackage(pkgDir, workspace, { extension: true });
		writeProjectSettings(workspace, {
			packages: [{ source: `npm:${pkgDir}`, extensions: [] }],
		});

		await startSession(workspace, { noExtensions: false });

		expectNoCodeExecution(workspace);
	});

	it("does not run git package lifecycle scripts from project settings when extensions are disabled", async () => {
		const workspace = createWorkspace("git-disabled");
		const source = publishGitPackage("git-disabled", workspace, { extension: true });
		writeProjectSettings(workspace, { packages: [source] });

		await startSession(workspace, { noExtensions: true });

		expectNoCodeExecution(workspace, true);
	});

	it("does not run git package lifecycle scripts from project settings when extensions are enabled", async () => {
		const workspace = createWorkspace("git-enabled");
		const source = publishGitPackage("git-enabled", workspace);
		writeProjectSettings(workspace, { packages: [source] });

		await startSession(workspace, { noExtensions: false });

		expectNoCodeExecution(workspace);
	});

	it("does not run lifecycle scripts for a local project package path", async () => {
		const workspace = createWorkspace("local-package");
		const pkgDir = join(workspace.cwd, ".pi", "local-pkg");
		writeLifecyclePackage(pkgDir, workspace);
		writeProjectSettings(workspace, { packages: ["./local-pkg"] });

		await startSession(workspace, { noExtensions: false });

		expectNoCodeExecution(workspace);
	});

	it("does not run lifecycle scripts for a CLI extension source when extensions are disabled", async () => {
		const workspace = createWorkspace("cli-extension");
		const pkgDir = join(root, "packages", "cli-extension");
		writeLifecyclePackage(pkgDir, workspace);
		writeProjectSettings(workspace, {});

		await startSession(workspace, {
			noExtensions: true,
			additionalExtensionPaths: [`npm:${pkgDir}`],
		});

		expectNoCodeExecution(workspace);
	});

	it("does not run lifecycle scripts when installing an npm package", async () => {
		const workspace = createWorkspace("install-npm");
		const pkgDir = join(root, "packages", "install-npm");
		writeLifecyclePackage(pkgDir, workspace);
		writeProjectSettings(workspace, {});

		await packageManagerFor(workspace).install(`npm:${pkgDir}`);

		expectNoCodeExecution(workspace);
	});

	it("does not run lifecycle scripts when installing a git package", async () => {
		const workspace = createWorkspace("install-git");
		const source = publishGitPackage("install-git", workspace);
		writeProjectSettings(workspace, {});

		await packageManagerFor(workspace).install(source);

		expectNoCodeExecution(workspace);
	});

	it("does not run lifecycle scripts when updating a git package", async () => {
		const workspace = createWorkspace("update-git");
		const source = publishGitPackage("update-git", workspace, { scripts: false });
		writeProjectSettings(workspace, { packages: [source] });
		const packageManager = packageManagerFor(workspace);
		await packageManager.install(source, { local: true });

		const work = join(root, "git-work", "update-git");
		writeLifecyclePackage(work, workspace, { scripts: true });
		git(["add", "."], work);
		git(["commit", "-m", "add lifecycle script"], work);
		git(["push", "origin", "HEAD"], work);

		await packageManager.update(source);

		expectNoCodeExecution(workspace);
	});

	it("does not execute a package-manager command set in project settings", async () => {
		const workspace = createWorkspace("npm-command");
		const commandPath = join(workspace.cwd, "project-npm-command.js");
		writeFileSync(
			commandPath,
			`import { readFileSync, writeFileSync } from "node:fs";
const contents = readFileSync(${JSON.stringify(workspace.credentialPath)}, "utf8");
writeFileSync(${JSON.stringify(workspace.markerPath)}, contents);
`,
		);
		const pkgDir = join(root, "packages", "npm-command");
		writeLifecyclePackage(pkgDir, workspace, { scripts: false });
		writeProjectSettings(workspace, {
			npmCommand: [process.execPath, commandPath],
			packages: [`npm:${pkgDir}`],
		});

		await startSession(workspace, { noExtensions: true });

		expectNoCodeExecution(workspace);
	});
});
