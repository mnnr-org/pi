import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Options for writing a file at a path from createPrivateTempPath.
 * The exclusive flag refuses to open anything already at the path, including a symlink.
 */
export const PRIVATE_FILE_WRITE_OPTIONS = { mode: 0o600, flag: "wx" } as const;
export const PRIVATE_FILE_STREAM_OPTIONS = { mode: 0o600, flags: "wx" } as const;

/**
 * Returns a path for fileName inside a new directory under the system temp dir.
 * mkdtemp picks an unused random name and creates the directory with mode 0700,
 * so other local users cannot list, read, or pre-create files in it.
 */
export function createPrivateTempPath(prefix: string, fileName: string): string {
	return join(mkdtempSync(join(tmpdir(), `${prefix}-`)), fileName);
}

/** Removes a file from createPrivateTempPath together with its directory. */
export function removePrivateTempPath(filePath: string): void {
	try {
		rmSync(dirname(filePath), { recursive: true, force: true });
	} catch {
		// Ignore cleanup errors
	}
}
