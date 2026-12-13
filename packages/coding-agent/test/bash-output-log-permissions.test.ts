import { constants, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import { createBashTool, createLocalBashOperations } from "../src/core/tools/bash.ts";
import { DEFAULT_MAX_LINES } from "../src/core/tools/truncate.ts";

const OUTPUT_MARKER = "pi-bash-log-permission-marker";

const PERMISSION_CLASSES = [
	{ read: constants.S_IRGRP, search: constants.S_IXGRP },
	{ read: constants.S_IROTH, search: constants.S_IXOTH },
] as const;

/**
 * A local account other than the owner can read the file when group or other
 * read is granted and every ancestor directory grants that same class search.
 */
function anotherLocalUserCanRead(filePath: string): boolean {
	const fileMode = statSync(filePath).mode;
	for (const { read, search } of PERMISSION_CLASSES) {
		if ((fileMode & read) === 0) {
			continue;
		}
		let current = resolve(filePath);
		let blocked = false;
		while (!blocked) {
			const parent = dirname(current);
			if (parent === current) {
				return true;
			}
			if ((statSync(parent).mode & search) === 0) {
				blocked = true;
			} else {
				current = parent;
			}
		}
	}
	return false;
}

function commandThatExceedsRetainedOutput(): string {
	const lines = DEFAULT_MAX_LINES + 1;
	return `awk -v n=${lines} -v marker=${OUTPUT_MARKER} 'BEGIN { for (i = 1; i <= n; i++) print marker, i }'`;
}

async function withSharedMachineUmask<T>(body: () => Promise<T>): Promise<T> {
	const previous = process.umask(0o022);
	try {
		return await body();
	} finally {
		process.umask(previous);
	}
}

async function readSettledOutput(filePath: string): Promise<string> {
	const lastLine = `${OUTPUT_MARKER} ${DEFAULT_MAX_LINES + 1}`;
	const deadline = Date.now() + 5_000;
	let text = "";
	for (;;) {
		try {
			text = readFileSync(filePath, "utf-8");
		} catch {
			text = "";
		}
		if (text.includes(lastLine) || Date.now() >= deadline) {
			return text;
		}
		await new Promise((resolveWait) => setTimeout(resolveWait, 20));
	}
}

function assertSavedOutputIsPrivate(filePath: string, text: string): void {
	const mode = statSync(filePath).mode & 0o777;
	expect(text).toContain(`${OUTPUT_MARKER} 1`);
	expect(text).toContain(`${OUTPUT_MARKER} ${DEFAULT_MAX_LINES + 1}`);
	expect(
		anotherLocalUserCanRead(filePath),
		`saved command output mode ${mode.toString(8)} is readable by another local user`,
	).toBe(false);
}

describe("bash output logs", () => {
	it("keeps truncated bash tool output unreadable by other local users", async () => {
		const bashTool = createBashTool(process.cwd());
		let savedPath: string | undefined;
		try {
			const result = await withSharedMachineUmask(() =>
				bashTool.execute("bash-log-permissions", { command: commandThatExceedsRetainedOutput() }),
			);
			savedPath = result.details?.fullOutputPath;
			expect(savedPath).toBeTruthy();
			const text = await readSettledOutput(savedPath!);
			assertSavedOutputIsPrivate(savedPath!, text);
		} finally {
			if (savedPath) {
				rmSync(savedPath, { force: true });
			}
		}
	});

	it("keeps truncated direct shell output unreadable by other local users", async () => {
		let savedPath: string | undefined;
		try {
			const result = await withSharedMachineUmask(() =>
				executeBashWithOperations(commandThatExceedsRetainedOutput(), process.cwd(), createLocalBashOperations()),
			);
			savedPath = result.fullOutputPath;
			expect(savedPath).toBeTruthy();
			const text = await readSettledOutput(savedPath!);
			assertSavedOutputIsPrivate(savedPath!, text);
		} finally {
			if (savedPath) {
				rmSync(savedPath, { force: true });
			}
		}
	});
});
