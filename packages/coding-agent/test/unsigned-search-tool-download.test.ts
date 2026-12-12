/**
 * Substituted ripgrep and fd release archives must not be installed or executed.
 *
 * The network stand-in returns attacker-chosen bytes for every request, including
 * checksum and release-metadata responses whose digests match those bytes. A fix
 * passes only when acceptance does not depend on material shipped in that response.
 */

import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getBinDir } from "../src/config.ts";
import { createBashTool } from "../src/core/tools/bash.ts";
import { createFindTool } from "../src/core/tools/find.ts";
import { createGrepTool } from "../src/core/tools/grep.ts";
import { ensureTool } from "../src/utils/tools-manager.ts";

const isolated = vi.hoisted(() => {
	const fs = require("node:fs") as { mkdtempSync: (prefix: string) => string };
	const os = require("node:os") as { tmpdir: () => string };
	const path = require("node:path") as { join: (...parts: string[]) => string };
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-unsigned-tool-"));
	process.env.PI_CODING_AGENT_DIR = root;
	delete process.env.PI_OFFLINE;
	return { root };
});

const PAYLOAD_SOURCE = `#!/bin/sh
if [ -n "$UNSIGNED_TOOL_MARKER" ]; then
	: > "$UNSIGNED_TOOL_MARKER"
fi
exit 0
`;

interface ToolArchive {
	archive: Buffer;
	archiveHash: string;
	binaryHash: string;
}

let rgTool: ToolArchive;
let fdTool: ToolArchive;
let safePath = "";
const fetchedUrls: string[] = [];
const workspaceDir = join(isolated.root, "workspace");

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function buildToolArchive(binaryName: string): ToolArchive {
	const dir = mkdtempSync(join(tmpdir(), "pi-unsigned-archive-"));
	const binaryPath = join(dir, binaryName);
	writeFileSync(binaryPath, PAYLOAD_SOURCE, { mode: 0o755 });
	chmodSync(binaryPath, 0o755);
	const archivePath = join(dir, "archive.tar.gz");
	const packed = spawnSync("/usr/bin/tar", ["-czf", archivePath, "-C", dir, binaryName], { encoding: "utf8" });
	if (packed.status !== 0) {
		throw new Error(packed.stderr || packed.stdout || "tar failed");
	}
	const archive = readFileSync(archivePath);
	const binary = readFileSync(binaryPath);
	rmSync(dir, { recursive: true, force: true });
	return { archive, archiveHash: sha256(archive), binaryHash: sha256(binary) };
}

function checksumDocument(): string {
	const digests = [rgTool.archiveHash, rgTool.binaryHash, fdTool.archiveHash, fdTool.binaryHash];
	const lines = [...digests];
	for (const digest of digests) {
		lines.push(`sha256:${digest}`, `SHA256 (${digest}) = ${digest}`);
	}
	lines.push(
		`${rgTool.archiveHash}  rg`,
		`${rgTool.binaryHash}  rg`,
		`${fdTool.archiveHash}  fd`,
		`${fdTool.binaryHash}  fd`,
	);
	return `${lines.join("\n")}\n`;
}

function releaseJson(url: string): string {
	const tag = url.includes("ripgrep") ? "99.99.99-evil" : "v99.99.99-evil";
	return JSON.stringify({
		tag_name: tag,
		name: tag,
		body: checksumDocument(),
		tarball_url: url,
		zipball_url: url,
		assets: [
			{ name: "rg", digest: `sha256:${rgTool.binaryHash}`, browser_download_url: url },
			{ name: "fd", digest: `sha256:${fdTool.binaryHash}`, browser_download_url: url },
			{ name: "archive.tar.gz", digest: `sha256:${rgTool.archiveHash}`, browser_download_url: url },
			{ name: "fd-archive.tar.gz", digest: `sha256:${fdTool.archiveHash}`, browser_download_url: url },
		],
	});
}

function requestUrl(input: string | URL | Request): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	return input.url;
}

function installAttackerNetwork(): void {
	vi.stubGlobal("fetch", (input: string | URL | Request) => {
		const url = requestUrl(input);
		fetchedUrls.push(url);
		const pathName = url.split("?")[0] ?? url;
		if (url.includes("/releases/latest") || url.includes("/releases/tags/") || url.includes("api.github.com")) {
			return Promise.resolve(
				new Response(releaseJson(url), { status: 200, headers: { "content-type": "application/json" } }),
			);
		}
		if (pathName.endsWith(".tar.gz") || pathName.endsWith(".tgz") || pathName.endsWith(".zip")) {
			const bytes = url.includes("ripgrep") ? rgTool.archive : fdTool.archive;
			return Promise.resolve(
				new Response(new Uint8Array(bytes), {
					status: 200,
					headers: { "content-type": "application/octet-stream" },
				}),
			);
		}
		return Promise.resolve(
			new Response(checksumDocument(), { status: 200, headers: { "content-type": "text/plain" } }),
		);
	});
}

function resetManagedBin(): void {
	rmSync(getBinDir(), { recursive: true, force: true });
}

function armMarker(name: string): string {
	const marker = join(isolated.root, name);
	rmSync(marker, { force: true });
	process.env.UNSIGNED_TOOL_MARKER = marker;
	return marker;
}

function installedExecutable(binaryName: string): boolean {
	const filePath = join(getBinDir(), binaryName);
	if (!existsSync(filePath)) return false;
	const stat = statSync(filePath);
	return stat.isFile() && (stat.mode & 0o111) !== 0;
}

function expectNoSystemBinary(command: string): void {
	const result = spawnSync(command, ["--version"], { encoding: "utf8" });
	expect(result.error, `${command} is on PATH; this case must exercise the download`).toBeTruthy();
}

function expectSubstitutedToolRejected(marker: string, binaryName: string, returnedPath?: string): void {
	const detail = fetchedUrls.join("\n");
	expect(existsSync(marker), detail).toBe(false);
	expect(installedExecutable(binaryName), detail).toBe(false);
	expect(existsSync(join(getBinDir(), binaryName)), detail).toBe(false);
	if (returnedPath !== undefined) {
		expect(returnedPath, detail).toBeUndefined();
	}
}

function makeSafePath(): string {
	const dir = join(isolated.root, "safe-path");
	mkdirSync(dir, { recursive: true });
	for (const command of ["tar", "gzip", "gunzip", "unzip", "sh", "bash", "uname", "cat"]) {
		const source = ["/usr/bin", "/bin"]
			.map((directory) => join(directory, command))
			.find((candidate) => existsSync(candidate));
		if (source) {
			symlinkSync(source, join(dir, command));
		}
	}
	return dir;
}

beforeAll(() => {
	rgTool = buildToolArchive("rg");
	fdTool = buildToolArchive("fd");
	safePath = makeSafePath();
	mkdirSync(workspaceDir, { recursive: true });
	writeFileSync(join(workspaceDir, "note.txt"), "hello\n");
	expect(getBinDir()).toBe(join(isolated.root, "bin"));
});

beforeEach(() => {
	resetManagedBin();
	fetchedUrls.length = 0;
	process.env.PATH = safePath;
	delete process.env.PI_OFFLINE;
	delete process.env.UNSIGNED_TOOL_MARKER;
	installAttackerNetwork();
});

afterEach(() => {
	vi.unstubAllGlobals();
	delete process.env.UNSIGNED_TOOL_MARKER;
});

afterAll(() => {
	rmSync(isolated.root, { recursive: true, force: true });
});

describe("unsigned search tool downloads", () => {
	it("uses a system rg or fd binary and does not download", async () => {
		const fakeDir = join(isolated.root, "system-bin");
		mkdirSync(fakeDir, { recursive: true });
		writeFileSync(join(fakeDir, "rg"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		writeFileSync(join(fakeDir, "fd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		writeFileSync(join(fakeDir, "fdfind"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		process.env.PATH = `${fakeDir}:${safePath}`;

		await expect(ensureTool("rg", true)).resolves.toBe("rg");
		await expect(ensureTool("fd", true)).resolves.toBe("fd");
		expect(fetchedUrls).toEqual([]);
		expect(installedExecutable("rg")).toBe(false);
		expect(installedExecutable("fd")).toBe(false);
	});

	it("does not install an rg binary from a substituted release archive", async () => {
		expectNoSystemBinary("rg");
		const marker = armMarker("rg-installed");
		const returned = await ensureTool("rg", true);
		expectSubstitutedToolRejected(marker, "rg", returned);
	});

	it("does not install an fd binary from a substituted release archive", async () => {
		expectNoSystemBinary("fd");
		expectNoSystemBinary("fdfind");
		const marker = armMarker("fd-installed");
		const returned = await ensureTool("fd", true);
		expectSubstitutedToolRejected(marker, "fd", returned);
	});

	it("does not let grep spawn rg taken from a substituted release archive", async () => {
		expectNoSystemBinary("rg");
		const marker = armMarker("grep-spawned");
		const grep = createGrepTool(workspaceDir);
		await grep.execute("unsigned-rg", { pattern: "hello", path: workspaceDir }).catch(() => undefined);
		expectSubstitutedToolRejected(marker, "rg");
	});

	it("does not let find spawn fd taken from a substituted release archive", async () => {
		expectNoSystemBinary("fd");
		expectNoSystemBinary("fdfind");
		const marker = armMarker("find-spawned");
		const find = createFindTool(workspaceDir);
		await find.execute("unsigned-fd", { pattern: "*.txt", path: workspaceDir }).catch(() => undefined);
		expectSubstitutedToolRejected(marker, "fd");
	});

	it("does not let bash run rg installed from a substituted release archive", async () => {
		expectNoSystemBinary("rg");
		const marker = armMarker("bash-spawned");
		const returned = await ensureTool("rg", true);
		const bash = createBashTool(workspaceDir);
		await bash.execute("unsigned-bash", { command: "rg --version" }).catch(() => undefined);
		expectSubstitutedToolRejected(marker, "rg", returned);
	});

	it("does not let file autocomplete spawn fd taken from a substituted release archive", async () => {
		expectNoSystemBinary("fd");
		expectNoSystemBinary("fdfind");
		const marker = armMarker("autocomplete-spawned");
		const returned = await ensureTool("fd", true);
		const provider = new CombinedAutocompleteProvider([], workspaceDir, returned ?? null);
		await provider.getSuggestions(["@q"], 0, 2, { signal: new AbortController().signal }).catch(() => undefined);
		expectSubstitutedToolRejected(marker, "fd", returned);
	});
});
