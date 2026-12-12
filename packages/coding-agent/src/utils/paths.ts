import { closeSync, constants, fstatSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve as resolvePath, sep } from "node:path";
import { spawnProcessSync } from "./child-process.ts";

/**
 * Resolve a path to its canonical (real) form, following symlinks.
 * Falls back to the raw path if resolution fails (e.g. the target does
 * not exist yet), so that callers never crash on missing filesystem
 * entries.
 */
export function canonicalizePath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * Returns true if the value is NOT a package source (npm:, git:, etc.)
 * or a URL protocol. Bare names and relative paths without ./ prefix
 * are considered local.
 */
export function isLocalPath(value: string): boolean {
	const trimmed = value.trim();
	// Known non-local prefixes
	if (
		trimmed.startsWith("npm:") ||
		trimmed.startsWith("git:") ||
		trimmed.startsWith("github:") ||
		trimmed.startsWith("http:") ||
		trimmed.startsWith("https:") ||
		trimmed.startsWith("ssh:")
	) {
		return false;
	}
	return true;
}

function resolveAgainstCwd(filePath: string, cwd: string): string {
	return isAbsolute(filePath) ? resolvePath(filePath) : resolvePath(cwd, filePath);
}

export function getCwdRelativePath(filePath: string, cwd: string): string | undefined {
	const resolvedCwd = resolvePath(cwd);
	const resolvedPath = resolveAgainstCwd(filePath, resolvedCwd);
	const relativePath = relative(resolvedCwd, resolvedPath);
	const isInsideCwd =
		relativePath === "" ||
		(relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));

	return isInsideCwd ? relativePath || "." : undefined;
}

/**
 * Read a UTF-8 file only if its real path is a regular file inside `rootDir`.
 * Throws when the file, through symlinks or otherwise, resolves outside `rootDir`,
 * or when the opened file is not the one that passed the check.
 */
export function readFileInsideDir(filePath: string, rootDir: string): string {
	const realRoot = realpathSync(rootDir);
	const realFile = realpathSync(filePath);
	if (getCwdRelativePath(realFile, realRoot) === undefined) {
		throw new Error(`${filePath} resolves outside ${rootDir}`);
	}
	// O_NOFOLLOW is undefined on Windows; there the identity checks below still apply.
	const fd = openSync(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile()) {
			throw new Error(`${filePath} is not a regular file`);
		}
		let openedPath: string | undefined;
		try {
			openedPath = readlinkSync(`/proc/self/fd/${fd}`);
		} catch {
			openedPath = undefined;
		}
		if (openedPath !== undefined) {
			if (getCwdRelativePath(openedPath, realRoot) === undefined) {
				throw new Error(`${filePath} resolves outside ${rootDir}`);
			}
		} else {
			const current = statSync(realFile);
			if (realpathSync(realFile) !== realFile || current.dev !== opened.dev || current.ino !== opened.ino) {
				throw new Error(`${filePath} changed while it was being opened`);
			}
		}
		return readFileSync(fd, "utf-8");
	} finally {
		closeSync(fd);
	}
}

export function formatPathRelativeToCwdOrAbsolute(filePath: string, cwd: string): string {
	const absolutePath = resolveAgainstCwd(filePath, cwd);
	return (getCwdRelativePath(absolutePath, cwd) ?? absolutePath).split(sep).join("/");
}

export function markPathIgnoredByCloudSync(path: string): void {
	const attrs =
		process.platform === "darwin"
			? ["com.dropbox.ignored", "com.apple.fileprovider.ignore#P"]
			: process.platform === "linux"
				? ["user.com.dropbox.ignored"]
				: [];

	for (const attr of attrs) {
		if (process.platform === "darwin") {
			spawnProcessSync("xattr", ["-w", attr, "1", path], { encoding: "utf-8", stdio: "ignore" });
		} else {
			spawnProcessSync("setfattr", ["-n", attr, "-v", "1", path], { encoding: "utf-8", stdio: "ignore" });
		}
	}
}
