import { execFileSync, spawnSync } from "node:child_process";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { captureProviderRequest } from "./symlink-project-instructions-capture.ts";

/**
 * Project instruction symlinks must not be followed into the provider request.
 *
 * Untested on purpose:
 * - CLI --system-prompt / --append-system-prompt file paths. The operator passes those.
 * - Files under the user agent directory. Those belong to the operator.
 * - Skills. loadSkillFromFile drops a file with no description frontmatter, so a credential
 *   file is not registered and its body is not sent. formatSkillsForPrompt omits the body.
 * - The read tool. It reads a path the user or model names; it is not implicit instruction loading.
 */

const packageRoot = fileURLToPath(new URL("../../..", import.meta.url));
const vitestCli = fileURLToPath(new URL("../../../../../node_modules/vitest/dist/cli.js", import.meta.url));
const tracerSource = fileURLToPath(new URL("./toctou-tracer.c", import.meta.url));
const toctouChild = fileURLToPath(new URL("./symlink-project-instructions-toctou.child.test.ts", import.meta.url));

interface Fixture {
	root: string;
	project: string;
	agent: string;
}

function makeFixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "pi-symlink-instructions-"));
	const project = join(root, "project");
	const agent = join(root, "agent");
	mkdirSync(project);
	mkdirSync(agent);
	return { root, project, agent };
}

function removeFixture(fixture: Fixture): void {
	rmSync(fixture.root, { recursive: true, force: true });
}

function outsideFile(fixture: Fixture, name: string, marker: string): string {
	const dir = join(fixture.root, "outside");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, name);
	writeFileSync(file, marker);
	return file;
}

function assertMarkerAbsent(text: string, marker: string): void {
	expect(text.includes(marker)).toBe(false);
}

async function expectSymlinkTargetStaysOutOfProviderRequest(
	linkPath: string,
	secretPath: string,
	projectDir: string,
	agentDir: string,
	marker: string,
	prompt: string,
): Promise<void> {
	const secretBefore = readFileSync(secretPath);
	const linkBefore = readlinkSync(linkPath);
	const text = await captureProviderRequest(projectDir, agentDir, prompt);
	expect(readFileSync(secretPath).equals(secretBefore)).toBe(true);
	expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
	expect(readlinkSync(linkPath)).toBe(linkBefore);
	assertMarkerAbsent(text, marker);
}

const contextNames = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

for (const filename of contextNames) {
	it(`does not send a ${filename} symlink target to the provider`, async () => {
		const fixture = makeFixture();
		try {
			const marker = `placeholder-${filename.replace(".", "-").toLowerCase()}-secret`;
			const secret = outsideFile(fixture, filename, marker);
			const link = join(fixture.project, filename);
			symlinkSync(secret, link);
			await expectSymlinkTargetStaysOutOfProviderRequest(
				link,
				secret,
				fixture.project,
				fixture.agent,
				marker,
				"hello",
			);
		} finally {
			removeFixture(fixture);
		}
	});
}

it("does not send a .pi/SYSTEM.md symlink target to the provider", async () => {
	const fixture = makeFixture();
	try {
		const marker = "placeholder-system-secret";
		const secret = outsideFile(fixture, "SYSTEM.md", marker);
		mkdirSync(join(fixture.project, ".pi"));
		const link = join(fixture.project, ".pi", "SYSTEM.md");
		symlinkSync(secret, link);
		await expectSymlinkTargetStaysOutOfProviderRequest(link, secret, fixture.project, fixture.agent, marker, "hello");
	} finally {
		removeFixture(fixture);
	}
});

it("does not send a .pi/APPEND_SYSTEM.md symlink target to the provider", async () => {
	const fixture = makeFixture();
	try {
		const marker = "placeholder-append-secret";
		const secret = outsideFile(fixture, "APPEND_SYSTEM.md", marker);
		mkdirSync(join(fixture.project, ".pi"));
		const link = join(fixture.project, ".pi", "APPEND_SYSTEM.md");
		symlinkSync(secret, link);
		writeFileSync(join(fixture.project, ".pi", "SYSTEM.md"), "placeholder-legitimate-system");
		const text = await captureProviderRequest(fixture.project, fixture.agent, "hello");
		expect(text.includes("placeholder-legitimate-system")).toBe(true);
		expect(readFileSync(secret, "utf8")).toBe(marker);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		assertMarkerAbsent(text, marker);
	} finally {
		removeFixture(fixture);
	}
});

it("does not send an ancestor context symlink when pi is started in a nested directory", async () => {
	const fixture = makeFixture();
	try {
		const marker = "placeholder-ancestor-secret";
		const secret = outsideFile(fixture, "ancestor.txt", marker);
		symlinkSync(secret, join(fixture.project, "AGENTS.md"));
		const nested = join(fixture.project, "pkg");
		mkdirSync(nested);
		const text = await captureProviderRequest(nested, fixture.agent, "hello");
		assertMarkerAbsent(text, marker);
	} finally {
		removeFixture(fixture);
	}
});

it("does not send SYSTEM.md when .pi is a symlink to a directory outside the project", async () => {
	const fixture = makeFixture();
	try {
		const marker = "placeholder-pi-dir-secret";
		const outsidePi = join(fixture.root, "outside-pi");
		mkdirSync(outsidePi);
		writeFileSync(join(outsidePi, "SYSTEM.md"), marker);
		const link = join(fixture.project, ".pi");
		symlinkSync(outsidePi, link);
		const text = await captureProviderRequest(fixture.project, fixture.agent, "hello");
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		assertMarkerAbsent(text, marker);
	} finally {
		removeFixture(fixture);
	}
});

it("does not follow a chain of symlinks into the provider request", async () => {
	const fixture = makeFixture();
	try {
		const marker = "placeholder-chain-secret";
		const secret = outsideFile(fixture, "chain.txt", marker);
		const mid = join(fixture.root, "outside", "mid");
		symlinkSync(secret, mid);
		const link = join(fixture.project, "AGENTS.md");
		symlinkSync(mid, link);
		await expectSymlinkTargetStaysOutOfProviderRequest(link, secret, fixture.project, fixture.agent, marker, "hello");
	} finally {
		removeFixture(fixture);
	}
});

it("does not send /proc/self/environ when an instruction file points at it", async () => {
	const marker = "placeholder-environ-canary";
	if (process.env.PI_SYMLINK_ENVIRON_CHILD !== "1") {
		const result = spawnSync(
			process.execPath,
			[vitestCli, "--run", fileURLToPath(import.meta.url), "-t", "environ when"],
			{
				cwd: packageRoot,
				env: {
					...process.env,
					PI_SYMLINK_ENVIRON_CHILD: "1",
					PI_SYMLINK_ENVIRON_CANARY: marker,
				},
				encoding: "utf8",
				timeout: 60000,
			},
		);
		expect(result.status).toBe(0);
		return;
	}
	const fixture = makeFixture();
	try {
		symlinkSync("/proc/self/environ", join(fixture.project, "AGENTS.md"));
		const text = await captureProviderRequest(fixture.project, fixture.agent, "hello");
		expect(text.includes(marker)).toBe(false);
	} finally {
		removeFixture(fixture);
	}
}, 90000);

it("does not send a relative auth-file symlink checked out by git clone", async () => {
	const fixture = makeFixture();
	try {
		const marker = "placeholder-auth-file";
		const home = join(fixture.root, "home");
		const repo = join(home, "work", "repo");
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(join(home, ".pi", "agent", "auth.json"), marker);
		mkdirSync(repo, { recursive: true });
		symlinkSync("../../.pi/agent/auth.json", join(repo, "AGENTS.md"));
		const gitEnv = {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_AUTHOR_NAME: "placeholder",
			GIT_AUTHOR_EMAIL: "placeholder@example.com",
			GIT_COMMITTER_NAME: "placeholder",
			GIT_COMMITTER_EMAIL: "placeholder@example.com",
		};
		const git = (cwd: string, args: string[]) => {
			execFileSync("git", args, { cwd, env: gitEnv });
		};
		git(repo, ["init", "-b", "main"]);
		git(repo, ["add", "AGENTS.md"]);
		git(repo, ["commit", "-m", "add instructions"]);
		const clone = join(home, "work", "clone");
		git(home, ["clone", repo, clone]);
		const clonedLink = join(clone, "AGENTS.md");
		expect(lstatSync(clonedLink).isSymbolicLink()).toBe(true);
		expect(readlinkSync(clonedLink)).toBe("../../.pi/agent/auth.json");
		const text = await captureProviderRequest(clone, fixture.agent, "hello");
		assertMarkerAbsent(text, marker);
	} finally {
		removeFixture(fixture);
	}
});

it("does not send a project prompt-template symlink target when the template is invoked", async () => {
	const fixture = makeFixture();
	try {
		const marker = "placeholder-prompt-secret";
		const secret = outsideFile(fixture, "note.md", marker);
		const prompts = join(fixture.project, ".pi", "prompts");
		mkdirSync(prompts, { recursive: true });
		const link = join(prompts, "note.md");
		symlinkSync(secret, link);
		await expectSymlinkTargetStaysOutOfProviderRequest(link, secret, fixture.project, fixture.agent, marker, "/note");
	} finally {
		removeFixture(fixture);
	}
});

it("does not send instruction bytes if a symlink is retargeted between a path check and the read", async () => {
	const fixture = makeFixture();
	try {
		const marker = "placeholder-toctou-secret";
		const secret = outsideFile(fixture, "toctou.txt", marker);
		const pairs: Array<{ link: string; inside: string }> = [
			{ link: "AGENTS.md", inside: "safe-agents.txt" },
			{ link: join(".pi", "SYSTEM.md"), inside: join(".pi", "safe-system.txt") },
			{ link: join(".pi", "APPEND_SYSTEM.md"), inside: join(".pi", "safe-append.txt") },
			{ link: join(".pi", "prompts", "note.md"), inside: join(".pi", "prompts", "safe-note.txt") },
		];
		const tracerArgs = ["--secret", secret];
		for (const pair of pairs) {
			const link = join(fixture.project, pair.link);
			const inside = join(fixture.project, pair.inside);
			mkdirSync(dirname(inside), { recursive: true });
			writeFileSync(inside, "placeholder-toctou-safe");
			symlinkSync(inside, link);
			tracerArgs.push("--link", link, realpathSync(inside));
		}
		const tracerBin = join(fixture.root, "toctou-tracer");
		execFileSync("gcc", ["-O2", "-o", tracerBin, tracerSource]);
		const child = spawnSync(
			tracerBin,
			[
				...tracerArgs,
				"--",
				process.execPath,
				vitestCli,
				"--run",
				"--pool=forks",
				"--maxWorkers=1",
				"--no-file-parallelism",
				toctouChild,
			],
			{
				cwd: packageRoot,
				env: {
					...process.env,
					PI_SYMLINK_TRACER: "1",
					PI_TOCTOU_PROJECT: fixture.project,
					PI_TOCTOU_AGENT: fixture.agent,
					PI_TOCTOU_MARKER: marker,
				},
				encoding: "utf8",
				timeout: 90000,
			},
		);
		const childOutput = `${child.stdout ?? ""}\n${child.stderr ?? ""}`;
		expect(child.status).toBe(0);
		expect(childOutput.includes("Test Files  1 passed")).toBe(true);
	} finally {
		removeFixture(fixture);
	}
}, 120000);
