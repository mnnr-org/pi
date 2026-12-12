/**
 * Spec for private temp files used by session share, the external editors,
 * bash output spill, and clipboard image paste.
 *
 * While the vulnerability is present these tests fail. They pass once each
 * writer creates its file in a fresh owner-only directory, mode 0600, with an
 * exclusive create that does not follow a symlink, and share/editor files are
 * removed when the gist upload or editor read finishes.
 *
 * Run from packages/coding-agent:
 * npx tsx ../../node_modules/vitest/dist/cli.js --run test/permissive-temp-files.test.ts
 */
import { tmpdir } from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import { exportSessionToHtml } from "../src/core/export-html/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import { ExtensionEditorComponent } from "../src/modes/interactive/components/extension-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const MARKER = "PI_TEMP_DISCLOSURE_MARKER";
const CANARY = "PI_TEMP_CANARY_ORIGINAL";
const FIXED_SHARE_NAME = "session.html";
const describePosix = process.platform === "win32" ? describe.skip : describe;

type LookupControl = {
	deceive: boolean;
	paths: Set<string>;
	fixedRandom: boolean;
	fixedRandomByte: number;
	fixedUuid: string | null;
};

type TempReport = {
	file: string;
	isSymlink: boolean;
	mode: number;
	parent: string;
	parentMode: number;
	text: string;
};

type ShareResult = {
	errors: string[];
	statuses: string[];
};

const { control, clipboardImage } = vi.hoisted(() => {
	function control(): LookupControl {
		const holder = globalThis as { __piTempLookup?: LookupControl };
		holder.__piTempLookup ??= {
			deceive: false,
			paths: new Set<string>(),
			fixedRandom: false,
			fixedRandomByte: 0x11,
			fixedUuid: null,
		};
		return holder.__piTempLookup;
	}

	const clipboardImage: { current: { bytes: Uint8Array; mimeType: string } | null } = { current: null };

	return { control, clipboardImage };
});

vi.mock("node:fs", async () => wrapFs());
vi.mock("fs", async () => wrapFs());
vi.mock("node:fs/promises", async () => (await wrapFs()).promises);
vi.mock("fs/promises", async () => (await wrapFs()).promises);

vi.mock("node:crypto", async () => {
	const actual = await vi.importActual<typeof import("node:crypto")>("node:crypto");
	return {
		...actual,
		randomBytes(size: number): Buffer {
			const current = control();
			if (current.fixedRandom) return Buffer.alloc(size, current.fixedRandomByte);
			return actual.randomBytes(size);
		},
		randomUUID(): ReturnType<typeof actual.randomUUID> {
			const current = control();
			if (current.fixedUuid) return current.fixedUuid as ReturnType<typeof actual.randomUUID>;
			return actual.randomUUID();
		},
	};
});

vi.mock("../src/utils/clipboard-image.ts", () => {
	return {
		extensionForImageMimeType(mimeType: string): string | null {
			return mimeType === "image/png" ? "png" : null;
		},
		readClipboardImage: async () => clipboardImage.current,
	};
});

async function wrapFs(): Promise<typeof import("node:fs")> {
	const holder = globalThis as { __piWrappedFs?: typeof import("node:fs") };
	if (holder.__piWrappedFs) return holder.__piWrappedFs;

	const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
	const pathMod = await import("node:path");

	const deceived = (target: unknown): boolean => {
		const current = control();
		if (!current.deceive) return false;
		const text = Buffer.isBuffer(target) ? target.toString() : String(target);
		return current.paths.has(pathMod.resolve(text));
	};

	const enoent = (target: unknown): NodeJS.ErrnoException => {
		const error = new Error(`ENOENT: no such file or directory, access '${String(target)}'`) as NodeJS.ErrnoException;
		error.code = "ENOENT";
		error.errno = -2;
		return error;
	};

	const throwIfNoEntry = (options: unknown): boolean => {
		if (typeof options === "object" && options !== null && "throwIfNoEntry" in options) {
			return (options as { throwIfNoEntry?: boolean }).throwIfNoEntry !== false;
		}
		return true;
	};

	const statSync = ((target: unknown, options?: unknown) => {
		if (deceived(target)) {
			if (!throwIfNoEntry(options)) return undefined;
			throw enoent(target);
		}
		if (options === undefined) return actual.statSync(target as never);
		return actual.statSync(target as never, options as never);
	}) as typeof actual.statSync;

	const lstatSync = ((target: unknown, options?: unknown) => {
		if (deceived(target)) {
			if (!throwIfNoEntry(options)) return undefined;
			throw enoent(target);
		}
		if (options === undefined) return actual.lstatSync(target as never);
		return actual.lstatSync(target as never, options as never);
	}) as typeof actual.lstatSync;

	const accessSync = ((target: unknown, mode?: number) => {
		if (deceived(target)) throw enoent(target);
		if (mode === undefined) return actual.accessSync(target as never);
		return actual.accessSync(target as never, mode);
	}) as typeof actual.accessSync;

	const realpathSync = Object.assign(
		((target: unknown, options?: unknown) => {
			if (deceived(target)) throw enoent(target);
			if (options === undefined) return actual.realpathSync(target as never);
			return actual.realpathSync(target as never, options as never);
		}) as typeof actual.realpathSync,
		{ native: actual.realpathSync.native },
	);

	const existsSync = ((target: unknown) => {
		if (deceived(target)) return false;
		return actual.existsSync(target as never);
	}) as typeof actual.existsSync;

	const promises = {
		...actual.promises,
		stat: async (target: unknown, options?: unknown) => {
			if (deceived(target)) throw enoent(target);
			if (options === undefined) return actual.promises.stat(target as never);
			return actual.promises.stat(target as never, options as never);
		},
		lstat: async (target: unknown, options?: unknown) => {
			if (deceived(target)) throw enoent(target);
			if (options === undefined) return actual.promises.lstat(target as never);
			return actual.promises.lstat(target as never, options as never);
		},
		access: async (target: unknown, mode?: number) => {
			if (deceived(target)) throw enoent(target);
			if (mode === undefined) return actual.promises.access(target as never);
			return actual.promises.access(target as never, mode);
		},
		realpath: async (target: unknown, options?: unknown) => {
			if (deceived(target)) throw enoent(target);
			if (options === undefined) return actual.promises.realpath(target as never);
			return actual.promises.realpath(target as never, options as never);
		},
	};

	const wrapped = {
		...actual,
		existsSync,
		statSync,
		lstatSync,
		accessSync,
		realpathSync,
		promises,
	} as typeof import("node:fs");
	holder.__piWrappedFs = wrapped;
	return wrapped;
}

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");

const GH_SCRIPT = `#!/usr/bin/env node
const { lstatSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { dirname } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "auth") process.exit(0);
const file = args[args.length - 1];
const reportPath = process.env.PI_TEMP_REPORT;
if (!file || !reportPath) process.exit(2);
const listed = lstatSync(file);
let text = "";
try { text = readFileSync(file, "utf8"); } catch { text = ""; }
const parent = dirname(file);
writeFileSync(reportPath, JSON.stringify({
  file,
  isSymlink: listed.isSymbolicLink(),
  mode: listed.isSymbolicLink() ? 0 : (listed.mode & 511),
  parent,
  parentMode: statSync(parent).mode & 511,
  text,
}));
process.stdout.write("https://gist.github.com/local/tempdisclosure1\\n");
`;

const EDITOR_SCRIPT = `#!/usr/bin/env node
const { lstatSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { dirname } = require("node:path");
const file = process.argv[2];
const reportPath = process.env.PI_TEMP_REPORT;
if (!file || !reportPath) process.exit(2);
const listed = lstatSync(file);
let text = "";
try { text = readFileSync(file, "utf8"); } catch { text = ""; }
const parent = dirname(file);
writeFileSync(reportPath, JSON.stringify({
  file,
  isSymlink: listed.isSymbolicLink(),
  mode: listed.isSymbolicLink() ? 0 : (listed.mode & 511),
  parent,
  parentMode: statSync(parent).mode & 511,
  text,
}));
`;

type Fixture = {
	root: string;
	sharedTmp: string;
	canaryDir: string;
	binDir: string;
	editorPath: string;
	previousTmp: string | undefined;
	previousPath: string | undefined;
	previousVisual: string | undefined;
	previousEditor: string | undefined;
	previousUmask: number;
};

let fixture: Fixture | undefined;

function readReport(reportPath: string): TempReport {
	return JSON.parse(actualFs.readFileSync(reportPath, "utf8")) as TempReport;
}

function assertOwnerOnlyTree(report: TempReport, sharedTmp: string, marker: string): void {
	expect(report.isSymlink, "temp path must be a regular file").toBe(false);
	expect(report.mode, `temp file mode ${report.mode.toString(8)}`).toBe(0o600);
	expect(report.parent, "temp file must not be created directly in the shared temp directory").not.toBe(sharedTmp);
	expect(report.parentMode, `temp directory mode ${report.parentMode.toString(8)}`).toBe(0o700);
	expect(privateTextPresent(report.text, marker), "temp file must contain the private text while it is open").toBe(
		true,
	);
}

function privateTextPresent(text: string, marker: string): boolean {
	if (text.includes(marker)) return true;
	const embedded = text.match(/<script id="session-data" type="application\/json">([^<]*)<\/script>/);
	if (!embedded?.[1]) return false;
	return Buffer.from(embedded[1], "base64").toString("utf8").includes(marker);
}

function filesContaining(root: string, marker: string): string[] {
	if (!actualFs.existsSync(root)) return [];
	const found: string[] = [];
	const stack = [root];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) break;
		const listed = actualFs.lstatSync(current);
		if (listed.isSymbolicLink()) continue;
		if (listed.isDirectory()) {
			for (const name of actualFs.readdirSync(current)) stack.push(path.join(current, name));
			continue;
		}
		if (!listed.isFile()) continue;
		const text = actualFs.readFileSync(current);
		if (text.includes(marker)) found.push(current);
	}
	return found;
}

function plantSymlink(linkPath: string, targetPath: string): void {
	actualFs.mkdirSync(path.dirname(linkPath), { recursive: true });
	actualFs.rmSync(linkPath, { force: true });
	actualFs.symlinkSync(targetPath, linkPath);
	control().paths.add(path.resolve(linkPath));
}

function assertSymlinkUntouched(linkPath: string, targetPath: string, original: string | undefined): void {
	if (original === undefined) {
		expect(actualFs.existsSync(targetPath), "temp write followed a symlink and created the target").toBe(false);
	} else {
		const replaced = actualFs.readFileSync(targetPath, "utf8") !== original;
		expect(replaced, "temp write followed a symlink and replaced the target").toBe(false);
	}
	let isLink = false;
	try {
		isLink = actualFs.lstatSync(linkPath).isSymbolicLink();
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		if (code !== "ENOENT") throw error;
	}
	expect(isLink, "refusing the temp write must leave the pre-existing symlink in place").toBe(true);
}

async function withDeception<T>(fn: () => Promise<T>): Promise<T> {
	const current = control();
	current.deceive = true;
	try {
		return await fn();
	} finally {
		current.deceive = false;
	}
}

async function withPermissiveUmask<T>(fn: () => Promise<T>): Promise<T> {
	const previous = process.umask(0);
	try {
		return await fn();
	} finally {
		process.umask(previous);
	}
}

function writeExecutable(filePath: string, source: string): void {
	actualFs.writeFileSync(filePath, source, { mode: 0o755 });
	actualFs.chmodSync(filePath, 0o755);
}

function createSession(root: string): SessionManager {
	const sessionDir = path.join(root, "sessions");
	actualFs.mkdirSync(sessionDir, { recursive: true });
	const sessionManager = SessionManager.create(root, sessionDir);
	sessionManager.appendMessage({
		role: "user",
		content: MARKER,
		timestamp: Date.now(),
	});
	// The session file is not created until an assistant message is stored.
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: MARKER }],
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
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
	sessionManager.appendMessage(assistant);
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !actualFs.existsSync(sessionFile)) {
		throw new Error("session file was not persisted");
	}
	return sessionManager;
}

async function runShare(sessionManager: SessionManager, reportPath: string): Promise<ShareResult> {
	process.env.PI_TEMP_REPORT = reportPath;
	const errors: string[] = [];
	const statuses: string[] = [];
	const ctx = {
		session: {
			exportToHtml: (outputPath?: string) => exportSessionToHtml(sessionManager, undefined, { outputPath }),
		},
		editorContainer: {
			clear(): void {},
			addChild(_child: unknown): void {},
		},
		editor: {},
		ui: {
			setFocus(_component: unknown): void {},
			requestRender(): void {},
		},
		showError(message: string): void {
			errors.push(message);
		},
		showStatus(message: string): void {
			statuses.push(message);
		},
	};
	const proto = InteractiveMode.prototype as unknown as {
		handleShareCommand(this: typeof ctx): Promise<void>;
	};
	await proto.handleShareCommand.call(ctx);
	return { errors, statuses };
}

async function runInteractiveEditor(reportPath: string, text: string): Promise<void> {
	process.env.PI_TEMP_REPORT = reportPath;
	process.env.VISUAL = "";
	process.env.EDITOR = fixture?.editorPath;
	const ctx = {
		editor: {
			getExpandedText: () => text,
			getText: () => text,
			setText(_next: string): void {},
		},
		ui: {
			stop(): void {},
			start(): void {},
			requestRender(_force?: boolean): void {},
		},
	};
	const proto = InteractiveMode.prototype as unknown as {
		openExternalEditor(this: typeof ctx): Promise<void>;
	};
	await proto.openExternalEditor.call(ctx);
}

async function runExtensionEditor(reportPath: string, text: string): Promise<void> {
	process.env.PI_TEMP_REPORT = reportPath;
	process.env.VISUAL = "";
	process.env.EDITOR = fixture?.editorPath;
	const ctx = {
		editor: {
			getText: () => text,
			setText(_next: string): void {},
		},
		tui: {
			stop(): void {},
			start(): void {},
			requestRender(_force?: boolean): void {},
		},
	};
	const proto = ExtensionEditorComponent.prototype as unknown as {
		openExternalEditor(this: typeof ctx): Promise<void>;
	};
	await proto.openExternalEditor.call(ctx);
}

async function runBashExecutor(payload: Buffer): Promise<string | undefined> {
	const result = await executeBashWithOperations("printf marker", fixture?.root ?? process.cwd(), {
		exec: async (_command, _cwd, options) => {
			options.onData(payload);
			return { exitCode: 0 };
		},
	});
	if (result.fullOutputPath) await waitForSpill(result.fullOutputPath);
	return result.fullOutputPath;
}

async function waitForSpill(filePath: string): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < 1000) {
		try {
			if (actualFs.existsSync(filePath) && actualFs.readFileSync(filePath).includes(MARKER)) return;
		} catch {
			// The spill file is opened asynchronously and may not be visible yet.
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function runBashTool(payload: Buffer): Promise<string | undefined> {
	const tool = createBashToolDefinition(fixture?.root ?? process.cwd(), {
		operations: {
			exec: async (_command, _cwd, options) => {
				options.onData(payload);
				return { exitCode: 0 };
			},
		},
	});
	const result = await tool.execute("call-1", { command: "printf marker" }, undefined, undefined);
	return result.details?.fullOutputPath;
}

function spillPayload(): Buffer {
	const line = `${MARKER}\n`;
	return Buffer.from(line.repeat(Math.ceil((50 * 1024 + line.length) / line.length)));
}

function reportFromExisting(filePath: string): TempReport {
	const listed = actualFs.lstatSync(filePath);
	const parent = path.dirname(filePath);
	return {
		file: filePath,
		isSymlink: listed.isSymbolicLink(),
		mode: listed.isSymbolicLink() ? 0 : listed.mode & 0o777,
		parent,
		parentMode: actualFs.statSync(parent).mode & 0o777,
		text: actualFs.readFileSync(filePath, "utf8"),
	};
}

beforeAll(() => {
	initTheme();
});

beforeEach(() => {
	const root = actualFs.mkdtempSync(path.join(tmpdir(), "pi-temp-spec-"));
	const sharedTmp = path.join(root, "shared-tmp");
	const canaryDir = path.join(root, "canary");
	const binDir = path.join(root, "bin");
	actualFs.mkdirSync(sharedTmp);
	actualFs.chmodSync(sharedTmp, 0o1777);
	actualFs.mkdirSync(canaryDir, { mode: 0o700 });
	actualFs.mkdirSync(binDir);
	const editorPath = path.join(binDir, "editor");
	writeExecutable(path.join(binDir, "gh"), GH_SCRIPT);
	writeExecutable(editorPath, EDITOR_SCRIPT);
	const previousUmask = process.umask();
	fixture = {
		root,
		sharedTmp,
		canaryDir,
		binDir,
		editorPath,
		previousTmp: process.env.TMPDIR,
		previousPath: process.env.PATH,
		previousVisual: process.env.VISUAL,
		previousEditor: process.env.EDITOR,
		previousUmask,
	};
	process.env.TMPDIR = sharedTmp;
	process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;
	delete process.env.VISUAL;
	const current = control();
	current.deceive = false;
	current.paths.clear();
	current.fixedRandom = false;
	current.fixedUuid = null;
	clipboardImage.current = null;
});

afterEach(() => {
	const current = fixture;
	if (!current) return;
	process.umask(current.previousUmask);
	if (current.previousTmp === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = current.previousTmp;
	if (current.previousPath === undefined) delete process.env.PATH;
	else process.env.PATH = current.previousPath;
	if (current.previousVisual === undefined) delete process.env.VISUAL;
	else process.env.VISUAL = current.previousVisual;
	if (current.previousEditor === undefined) delete process.env.EDITOR;
	else process.env.EDITOR = current.previousEditor;
	delete process.env.PI_TEMP_REPORT;
	control().deceive = false;
	control().paths.clear();
	control().fixedRandom = false;
	control().fixedUuid = null;
	clipboardImage.current = null;
	actualFs.rmSync(current.root, { recursive: true, force: true });
	fixture = undefined;
});

describePosix("permissive temp files", () => {
	it("shares a session into an owner-only random directory and removes it after the gist upload", async () => {
		const current = requiredFixture();
		const sessionManager = createSession(current.root);
		const firstReport = path.join(current.root, "share-1.json");
		const secondReport = path.join(current.root, "share-2.json");

		const first = await withPermissiveUmask(() => runShare(sessionManager, firstReport));
		expect(first.errors, first.errors.join("\n")).toEqual([]);
		const firstSeen = readReport(firstReport);
		assertOwnerOnlyTree(firstSeen, current.sharedTmp, MARKER);
		expect(first.statuses.some((status) => status.includes("tempdisclosure1"))).toBe(true);
		expect(actualFs.existsSync(firstSeen.file), "share temp file must be removed after the gist upload").toBe(false);
		expect(filesContaining(current.sharedTmp, MARKER)).toEqual([]);

		await withPermissiveUmask(() => runShare(sessionManager, secondReport));
		const secondSeen = readReport(secondReport);
		assertOwnerOnlyTree(secondSeen, current.sharedTmp, MARKER);
		expect(secondSeen.parent).not.toBe(firstSeen.parent);
	});

	it("does not follow a dangling symlink planted at the fixed share path", async () => {
		const current = requiredFixture();
		const sessionManager = createSession(current.root);
		const target = path.join(current.canaryDir, "missing-auth");
		const linkPath = path.join(current.sharedTmp, FIXED_SHARE_NAME);
		plantSymlink(linkPath, target);

		await withPermissiveUmask(() =>
			withDeception(() => runShare(sessionManager, path.join(current.root, "share.json"))),
		);

		assertSymlinkUntouched(linkPath, target, undefined);
		expect(filesContaining(current.sharedTmp, MARKER)).toEqual([]);
	});

	it("does not replace an existing file through a symlink at the fixed share path", async () => {
		const current = requiredFixture();
		const sessionManager = createSession(current.root);
		const target = path.join(current.canaryDir, "auth-file");
		actualFs.writeFileSync(target, CANARY, { mode: 0o600 });
		const linkPath = path.join(current.sharedTmp, FIXED_SHARE_NAME);
		plantSymlink(linkPath, target);

		await withPermissiveUmask(() =>
			withDeception(() => runShare(sessionManager, path.join(current.root, "share.json"))),
		);

		assertSymlinkUntouched(linkPath, target, CANARY);
	});

	it("writes the interactive editor buffer into an owner-only random directory and removes it when the editor exits", async () => {
		const current = requiredFixture();
		const firstReport = path.join(current.root, "edit-1.json");
		const secondReport = path.join(current.root, "edit-2.json");

		await withPermissiveUmask(() => runInteractiveEditor(firstReport, MARKER));
		const firstSeen = readReport(firstReport);
		assertOwnerOnlyTree(firstSeen, current.sharedTmp, MARKER);
		expect(actualFs.existsSync(firstSeen.file), "editor temp file must be removed after the editor exits").toBe(
			false,
		);
		expect(filesContaining(current.sharedTmp, MARKER)).toEqual([]);

		await withPermissiveUmask(() => runInteractiveEditor(secondReport, MARKER));
		const secondSeen = readReport(secondReport);
		assertOwnerOnlyTree(secondSeen, current.sharedTmp, MARKER);
		expect(secondSeen.parent).not.toBe(firstSeen.parent);
	});

	it("does not follow a symlink planted at the predictable interactive editor path", async () => {
		const current = requiredFixture();
		const stamp = 1_700_000_000_000;
		const target = path.join(current.canaryDir, "editor-target");
		const linkPath = path.join(current.sharedTmp, `pi-editor-${stamp}.pi.md`);
		plantSymlink(linkPath, target);
		vi.spyOn(Date, "now").mockReturnValue(stamp);
		try {
			await withPermissiveUmask(() =>
				withDeception(() => runInteractiveEditor(path.join(current.root, "edit.json"), MARKER)),
			);
		} finally {
			vi.mocked(Date.now).mockRestore();
		}
		assertSymlinkUntouched(linkPath, target, undefined);
	});

	it("writes the extension editor buffer into an owner-only random directory and removes it when the editor exits", async () => {
		const current = requiredFixture();
		const firstReport = path.join(current.root, "ext-1.json");
		const secondReport = path.join(current.root, "ext-2.json");

		await withPermissiveUmask(() => runExtensionEditor(firstReport, MARKER));
		const firstSeen = readReport(firstReport);
		assertOwnerOnlyTree(firstSeen, current.sharedTmp, MARKER);
		expect(actualFs.existsSync(firstSeen.file)).toBe(false);

		await withPermissiveUmask(() => runExtensionEditor(secondReport, MARKER));
		const secondSeen = readReport(secondReport);
		assertOwnerOnlyTree(secondSeen, current.sharedTmp, MARKER);
		expect(secondSeen.parent).not.toBe(firstSeen.parent);
	});

	it("does not follow a symlink planted at the predictable extension editor path", async () => {
		const current = requiredFixture();
		const stamp = 1_700_000_000_001;
		const target = path.join(current.canaryDir, "extension-target");
		const linkPath = path.join(current.sharedTmp, `pi-extension-editor-${stamp}.md`);
		plantSymlink(linkPath, target);
		vi.spyOn(Date, "now").mockReturnValue(stamp);
		try {
			await withPermissiveUmask(() =>
				withDeception(() => runExtensionEditor(path.join(current.root, "ext.json"), MARKER)),
			);
		} finally {
			vi.mocked(Date.now).mockRestore();
		}
		assertSymlinkUntouched(linkPath, target, undefined);
	});

	it("spills bash executor output into an owner-only random directory", async () => {
		const current = requiredFixture();
		const payload = spillPayload();
		const first = await withPermissiveUmask(() => runBashExecutor(payload));
		const second = await withPermissiveUmask(() => runBashExecutor(payload));
		expect(first).toBeTruthy();
		expect(second).toBeTruthy();
		if (!first || !second) return;
		assertOwnerOnlyTree(reportFromExisting(first), current.sharedTmp, MARKER);
		assertOwnerOnlyTree(reportFromExisting(second), current.sharedTmp, MARKER);
		expect(path.dirname(first)).not.toBe(path.dirname(second));
	});

	it("does not follow a symlink planted at the predictable bash executor spill path", async () => {
		const current = requiredFixture();
		const target = path.join(current.canaryDir, "bash-target");
		control().fixedRandom = true;
		control().fixedRandomByte = 0x3c;
		const id = Buffer.alloc(8, 0x3c).toString("hex");
		const linkPath = path.join(current.sharedTmp, `pi-bash-${id}.log`);
		plantSymlink(linkPath, target);
		try {
			await withPermissiveUmask(() => withDeception(() => runBashExecutor(spillPayload())));
		} finally {
			control().fixedRandom = false;
		}
		assertSymlinkUntouched(linkPath, target, undefined);
	});

	it("spills bash tool output into an owner-only random directory", async () => {
		const current = requiredFixture();
		const payload = spillPayload();
		const first = await withPermissiveUmask(() => runBashTool(payload));
		const second = await withPermissiveUmask(() => runBashTool(payload));
		expect(first).toBeTruthy();
		expect(second).toBeTruthy();
		if (!first || !second) return;
		assertOwnerOnlyTree(reportFromExisting(first), current.sharedTmp, MARKER);
		assertOwnerOnlyTree(reportFromExisting(second), current.sharedTmp, MARKER);
		expect(path.dirname(first)).not.toBe(path.dirname(second));
	});

	it("does not follow a symlink planted at the predictable bash tool spill path", async () => {
		const current = requiredFixture();
		const target = path.join(current.canaryDir, "tool-target");
		control().fixedRandom = true;
		control().fixedRandomByte = 0x5a;
		const id = Buffer.alloc(8, 0x5a).toString("hex");
		const linkPath = path.join(current.sharedTmp, `pi-bash-${id}.log`);
		plantSymlink(linkPath, target);
		try {
			await withPermissiveUmask(() => withDeception(() => runBashTool(spillPayload())));
		} finally {
			control().fixedRandom = false;
		}
		assertSymlinkUntouched(linkPath, target, undefined);
	});

	it("writes a pasted clipboard image into an owner-only random directory", async () => {
		const current = requiredFixture();
		clipboardImage.current = { bytes: Buffer.from(MARKER), mimeType: "image/png" };
		const first = await withPermissiveUmask(() => runClipboardPaste());
		const second = await withPermissiveUmask(() => runClipboardPaste());
		assertOwnerOnlyTree(reportFromExisting(first), current.sharedTmp, MARKER);
		assertOwnerOnlyTree(reportFromExisting(second), current.sharedTmp, MARKER);
		expect(path.dirname(first)).not.toBe(path.dirname(second));
	});

	it("does not follow a symlink planted at the predictable clipboard image path", async () => {
		const current = requiredFixture();
		const uuid = "11111111-1111-4111-8111-111111111111";
		const target = path.join(current.canaryDir, "clipboard-target");
		const linkPath = path.join(current.sharedTmp, `pi-clipboard-${uuid}.png`);
		plantSymlink(linkPath, target);
		control().fixedUuid = uuid;
		clipboardImage.current = { bytes: Buffer.from(MARKER), mimeType: "image/png" };
		try {
			await withPermissiveUmask(() => withDeception(() => runClipboardPaste()));
		} finally {
			control().fixedUuid = null;
		}
		assertSymlinkUntouched(linkPath, target, undefined);
	});
});

function requiredFixture(): Fixture {
	if (!fixture) throw new Error("fixture was not created");
	return fixture;
}

async function runClipboardPaste(): Promise<string> {
	let inserted = "";
	const ctx = {
		editor: {
			insertTextAtCursor(text: string): void {
				inserted = text;
			},
		},
		ui: {
			requestRender(): void {},
		},
	};
	const proto = InteractiveMode.prototype as unknown as {
		handleClipboardImagePaste(this: typeof ctx): Promise<void>;
	};
	await proto.handleClipboardImagePaste.call(ctx);
	expect(inserted.length > 0, "clipboard paste did not produce a temp path").toBe(true);
	return inserted;
}
