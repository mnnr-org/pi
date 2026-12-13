import { closeSync, fstatSync, openSync, readFileSync, type Stats, statSync } from "node:fs";

/**
 * Whether another local user could have written this entry: it must be owned
 * by the current user or root and must not be world-writable. Always true where
 * POSIX ownership is unavailable (Windows).
 */
function isOwnedByTrustedUser(stats: Stats): boolean {
	const uid = process.geteuid?.();
	if (uid === undefined) return true;
	return (stats.uid === uid || stats.uid === 0) && (stats.mode & 0o002) === 0;
}

/** Whether a directory can only be modified by the current user or root. */
export function isTrustedDirectory(dir: string): boolean {
	try {
		const stats = statSync(dir);
		return stats.isDirectory() && isOwnedByTrustedUser(stats);
	} catch {
		return false;
	}
}

/**
 * Read a regular file only if it can only be modified by the current user or root.
 * Ownership is checked on the opened descriptor, so the checked file is the one read.
 * Returns undefined for untrusted or non-regular files.
 */
export function readTrustedFile(filePath: string): string | undefined {
	const fd = openSync(filePath, "r");
	try {
		const stats = fstatSync(fd);
		if (!stats.isFile() || !isOwnedByTrustedUser(stats)) return undefined;
		return readFileSync(fd, "utf-8");
	} finally {
		closeSync(fd);
	}
}
