/**
 * pi-ai login persists OAuth credentials from the provider login result.
 * Another local account that can traverse the working directory must not be
 * able to read those credentials. GitHub Copilot and ChatGPT login use the
 * same login command and the same write; Anthropic is the path exercised here.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ACCESS_PLACEHOLDER = "placeholder-access";
const REFRESH_PLACEHOLDER = "placeholder-refresh";
const PREVIOUS_REFRESH_PLACEHOLDER = "placeholder-previous-refresh";
const GROUP_PEER = "pi-oauth-peer";
const WORLD_PEER = "nobody";
const CLI_PATH = join(import.meta.dirname, "../src/cli.ts");

function filesContaining(dir: string, needle: string): string[] {
	const found: string[] = [];
	const stack = [dir];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === undefined || !existsSync(current)) continue;
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			if (entry.isSymbolicLink()) {
				try {
					if (!statSync(full).isFile()) continue;
					if (readFileSync(full, "utf-8").includes(needle)) found.push(full);
				} catch {
					continue;
				}
				continue;
			}
			if (entry.isDirectory()) {
				stack.push(full);
				continue;
			}
			if (!entry.isFile()) continue;
			if (readFileSync(full, "utf-8").includes(needle)) found.push(full);
		}
	}
	return found;
}

function assertAccountCannotRead(account: string, filePath: string): void {
	const result = spawnSync("sudo", ["-n", "-u", account, "cat", "--", filePath], {
		encoding: "utf-8",
		timeout: 5000,
	});
	const mode = (statSync(filePath).mode & 0o777).toString(8);
	if (result.status === 0) {
		throw new Error(`${account} read OAuth credentials at ${filePath} (mode ${mode})`);
	}
	const stderr = result.stderr ?? "";
	if (!stderr.includes("Permission denied")) {
		throw new Error(
			`reading ${filePath} as ${account} failed for a reason other than permissions (mode ${mode}): ${stderr}`,
		);
	}
}

function assertCredentialsUnreadable(filePath: string): void {
	assertAccountCannotRead(GROUP_PEER, filePath);
	assertAccountCannotRead(WORLD_PEER, filePath);
}

function writePreload(dir: string): string {
	const preloadPath = join(dir, "token-exchange-preload.mjs");
	writeFileSync(
		preloadPath,
		[
			"process.umask(Number(process.env.PI_LOGIN_TEST_UMASK));",
			"const access = process.env.PI_LOGIN_TEST_ACCESS;",
			"const refresh = process.env.PI_LOGIN_TEST_REFRESH;",
			"if (!access || !refresh) throw new Error('missing OAuth placeholder');",
			"globalThis.fetch = async () =>",
			"  new Response(",
			"    JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 3600 }),",
			"    { status: 200, headers: { 'content-type': 'application/json' } },",
			"  );",
			"",
		].join("\n"),
		"utf-8",
	);
	return preloadPath;
}

async function readAuthUrl(child: ChildProcess): Promise<URL> {
	const stdout = child.stdout;
	if (!stdout) throw new Error("login process has no stdout");
	let buffered = "";
	return await new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error(`timed out waiting for the OAuth URL\n${buffered}`));
		}, 10000);
		stdout.setEncoding("utf-8");
		stdout.on("data", (chunk: string) => {
			buffered += chunk;
			const match = buffered.match(/https:\/\/claude\.ai\/oauth\/authorize\?\S+/);
			if (!match) return;
			clearTimeout(timer);
			resolve(new URL(match[0]));
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`login exited (${code}) before printing the OAuth URL\n${buffered}`));
		});
	});
}

async function finishLogin(cwd: string, home: string, umask: number): Promise<void> {
	const preloadPath = writePreload(home);
	const child = spawn(
		process.execPath,
		["--import", preloadPath, "--experimental-strip-types", CLI_PATH, "login", "anthropic"],
		{
			cwd,
			env: {
				...process.env,
				HOME: home,
				XDG_CONFIG_HOME: join(home, ".config"),
				XDG_DATA_HOME: join(home, ".local", "share"),
				PI_OAUTH_CALLBACK_HOST: "127.0.0.1",
				PI_LOGIN_TEST_UMASK: String(umask),
				PI_LOGIN_TEST_ACCESS: ACCESS_PLACEHOLDER,
				PI_LOGIN_TEST_REFRESH: REFRESH_PLACEHOLDER,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	let stderr = "";
	child.stderr?.setEncoding("utf-8");
	child.stderr?.on("data", (chunk: string) => {
		stderr += chunk;
	});

	try {
		const authUrl = await readAuthUrl(child);
		const redirect = authUrl.searchParams.get("redirect_uri");
		const state = authUrl.searchParams.get("state");
		if (!redirect || !state) {
			throw new Error(`OAuth URL is missing redirect_uri or state: ${authUrl.href}`);
		}
		const redirectUrl = new URL(redirect);
		const callback = new URL(redirectUrl.pathname, `http://127.0.0.1:${redirectUrl.port}`);
		callback.searchParams.set("code", "placeholder-code");
		callback.searchParams.set("state", state);
		const callbackResponse = await fetch(callback);
		if (!callbackResponse.ok) {
			throw new Error(`OAuth callback returned ${callbackResponse.status}`);
		}

		const exitCode = await new Promise<number | null>((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error(`login did not exit\n${stderr}`));
			}, 10000);
			child.on("exit", (code) => {
				clearTimeout(timer);
				resolve(code);
			});
		});
		if (exitCode !== 0) {
			throw new Error(`login exited ${exitCode}\n${stderr}`);
		}
	} finally {
		if (child.exitCode === null && !child.killed) {
			child.kill("SIGKILL");
		}
	}
}

function savedCredentialFiles(cwd: string, home: string, needle: string): string[] {
	return [...filesContaining(cwd, needle), ...filesContaining(home, needle)];
}

describe.sequential("pi-ai login OAuth file exposure", () => {
	beforeAll(() => {
		const groupName = spawnSync("id", ["-gn"], { encoding: "utf-8" }).stdout.trim();
		if (!groupName) throw new Error("could not resolve the login process group");
		spawnSync("sudo", ["-n", "userdel", "-r", GROUP_PEER], { encoding: "utf-8" });
		const created = spawnSync(
			"sudo",
			["-n", "useradd", "-M", "-N", "-s", "/usr/sbin/nologin", "-g", groupName, GROUP_PEER],
			{ encoding: "utf-8" },
		);
		if (created.status !== 0) {
			throw new Error(`could not create a same-group local account: ${created.stderr}`);
		}
	});

	afterAll(() => {
		spawnSync("sudo", ["-n", "userdel", "-r", GROUP_PEER], { encoding: "utf-8" });
	});

	async function runSharedLogin(umask: number, seedWorldReadableAuth: boolean): Promise<void> {
		const root = mkdtempSync(join(tmpdir(), "pi-ai-login-"));
		const cwd = join(root, "project");
		const home = join(root, "home");
		mkdirSync(cwd);
		mkdirSync(home, { recursive: true });
		mkdirSync(join(home, ".config"), { recursive: true });
		mkdirSync(join(home, ".local", "share"), { recursive: true });
		for (const dir of [root, cwd, home, join(home, ".config"), join(home, ".local"), join(home, ".local", "share")]) {
			chmodSync(dir, 0o755);
		}

		try {
			if (seedWorldReadableAuth) {
				const existing = join(cwd, "auth.json");
				writeFileSync(
					existing,
					JSON.stringify({ anthropic: { type: "oauth", refresh: PREVIOUS_REFRESH_PLACEHOLDER } }),
					"utf-8",
				);
				chmodSync(existing, 0o644);
			}

			await finishLogin(cwd, home, umask);

			const saved = savedCredentialFiles(cwd, home, REFRESH_PLACEHOLDER);
			expect(saved.length).toBeGreaterThan(0);
			for (const filePath of saved) {
				expect(readFileSync(filePath, "utf-8")).toContain(ACCESS_PLACEHOLDER);
				assertCredentialsUnreadable(filePath);
			}

			for (const filePath of savedCredentialFiles(cwd, home, PREVIOUS_REFRESH_PLACEHOLDER)) {
				assertCredentialsUnreadable(filePath);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	it("does not leave login credentials readable by other local accounts under umask 022", async () => {
		await runSharedLogin(0o022, false);
	});

	it("does not leave login credentials readable by other local accounts under umask 000", async () => {
		await runSharedLogin(0o000, false);
	});

	it("stops other local accounts from reading credentials when auth.json was already world-readable", async () => {
		await runSharedLogin(0o022, true);
	});
});
