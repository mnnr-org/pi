import chalk from "chalk";
import { type SpawnSyncReturns, spawnSync } from "child_process";
import { createHash } from "crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { arch, platform } from "os";
import { join } from "path";
import { APP_NAME, getBinDir } from "../config.ts";

const TOOLS_DIR = getBinDir();
const DOWNLOAD_TIMEOUT_MS = 120_000;

function isOfflineModeEnabled(): boolean {
	const value = process.env.PI_OFFLINE;
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

interface ToolAsset {
	version: string;
	name: string;
	sha256: string;
}

interface ToolConfig {
	name: string;
	repo: string; // GitHub repo (e.g., "sharkdp/fd")
	binaryName: string; // Name of the binary inside the archive
	systemBinaryNames?: string[]; // Alternative system command names to try before downloading
	tagPrefix: string; // Prefix for tags (e.g., "v" for v1.0.0, "" for 1.0.0)
	// Pinned release archives keyed by `${platform}-${arch}`. Downloads are only
	// executed when their SHA-256 matches the digest recorded here.
	assets: Record<string, ToolAsset>;
}

const FD_VERSION = "10.5.2";
const RG_VERSION = "16.0.0";

const TOOLS: Record<string, ToolConfig> = {
	fd: {
		name: "fd",
		repo: "sharkdp/fd",
		binaryName: "fd",
		systemBinaryNames: ["fd", "fdfind"],
		tagPrefix: "v",
		assets: {
			"darwin-arm64": {
				version: FD_VERSION,
				name: `fd-v${FD_VERSION}-aarch64-apple-darwin.tar.gz`,
				sha256: "81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162",
			},
			"darwin-x64": {
				version: "10.3.0",
				name: "fd-v10.3.0-x86_64-apple-darwin.tar.gz",
				sha256: "50d30f13fe3d5914b14c4fff5abcbd4d0cdab4b855970a6956f4f006c17117a3",
			},
			"linux-arm64": {
				version: FD_VERSION,
				name: `fd-v${FD_VERSION}-aarch64-unknown-linux-gnu.tar.gz`,
				sha256: "4b144f38bd7352cd4c95020b58e8e575476e60edcdf1dc5e0733e3d01efba6dd",
			},
			"linux-x64": {
				version: FD_VERSION,
				name: `fd-v${FD_VERSION}-x86_64-unknown-linux-gnu.tar.gz`,
				sha256: "985e24041e9ef6e9a38e9e088743405dde23d7220aa96740f091862167d9ff28",
			},
			"win32-arm64": {
				version: FD_VERSION,
				name: `fd-v${FD_VERSION}-aarch64-pc-windows-msvc.zip`,
				sha256: "0ee570ad513e6e1909642dbd79bf7177cf3457652e912c27726582c0f49df86e",
			},
			"win32-x64": {
				version: FD_VERSION,
				name: `fd-v${FD_VERSION}-x86_64-pc-windows-msvc.zip`,
				sha256: "7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6",
			},
		},
	},
	rg: {
		name: "ripgrep",
		repo: "BurntSushi/ripgrep",
		binaryName: "rg",
		tagPrefix: "",
		assets: {
			"darwin-arm64": {
				version: RG_VERSION,
				name: `ripgrep-${RG_VERSION}-aarch64-apple-darwin.tar.gz`,
				sha256: "5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1",
			},
			"darwin-x64": {
				version: RG_VERSION,
				name: `ripgrep-${RG_VERSION}-x86_64-apple-darwin.tar.gz`,
				sha256: "aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa",
			},
			"linux-arm64": {
				version: RG_VERSION,
				name: `ripgrep-${RG_VERSION}-aarch64-unknown-linux-gnu.tar.gz`,
				sha256: "0b0bddcfaf42be1f3c56bf929d70defd1a2d96f2577aecbd7029a3734ddb4740",
			},
			"linux-x64": {
				version: RG_VERSION,
				name: `ripgrep-${RG_VERSION}-x86_64-unknown-linux-musl.tar.gz`,
				sha256: "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0",
			},
			"win32-arm64": {
				version: RG_VERSION,
				name: `ripgrep-${RG_VERSION}-aarch64-pc-windows-msvc.zip`,
				sha256: "3302ede09745d33ca2b287bf3c6434c54cb35c3b408a7d3a265939961add5a1a",
			},
			"win32-x64": {
				version: RG_VERSION,
				name: `ripgrep-${RG_VERSION}-x86_64-pc-windows-msvc.zip`,
				sha256: "f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931",
			},
		},
	},
};

// Check if a command exists in PATH by trying to run it
function commandExists(cmd: string): boolean {
	try {
		const result = spawnSync(cmd, ["--version"], { stdio: "pipe" });
		// Check for ENOENT error (command not found)
		return result.error === undefined || result.error === null;
	} catch {
		return false;
	}
}

// Get the path to a tool (system-wide or in our tools dir)
export function getToolPath(tool: "fd" | "rg"): string | null {
	const config = TOOLS[tool];
	if (!config) return null;

	// Check our tools directory first
	const localPath = join(TOOLS_DIR, config.binaryName + (platform() === "win32" ? ".exe" : ""));
	if (existsSync(localPath)) {
		return localPath;
	}

	// Check system PATH - if found, just return the command name (it's in PATH)
	const systemBinaryNames = config.systemBinaryNames ?? [config.binaryName];
	for (const systemBinaryName of systemBinaryNames) {
		if (commandExists(systemBinaryName)) {
			return systemBinaryName;
		}
	}

	return null;
}

// Download a release archive into memory and reject it unless it matches the pinned digest
async function downloadVerifiedArchive(url: string, expectedSha256: string): Promise<Buffer> {
	const response = await fetch(url, {
		headers: { "User-Agent": `${APP_NAME}-coding-agent` },
		signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
	});

	if (!response.ok) {
		throw new Error(`Failed to download: ${response.status}`);
	}

	const data = Buffer.from(await response.arrayBuffer());
	const actualSha256 = createHash("sha256").update(data).digest("hex");
	if (actualSha256 !== expectedSha256) {
		throw new Error(`Checksum mismatch for ${url}: expected sha256 ${expectedSha256}, got ${actualSha256}`);
	}
	return data;
}

function findBinaryRecursively(rootDir: string, binaryFileName: string): string | null {
	const stack: string[] = [rootDir];

	while (stack.length > 0) {
		const currentDir = stack.pop();
		if (!currentDir) continue;

		const entries = readdirSync(currentDir, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = join(currentDir, entry.name);
			if (entry.isFile() && entry.name === binaryFileName) {
				return fullPath;
			}
			if (entry.isDirectory()) {
				stack.push(fullPath);
			}
		}
	}

	return null;
}

function formatSpawnFailure(result: SpawnSyncReturns<Buffer>): string {
	if (result.error?.message) {
		return result.error.message;
	}
	const stderr = result.stderr?.toString().trim();
	if (stderr) {
		return stderr;
	}
	const stdout = result.stdout?.toString().trim();
	if (stdout) {
		return stdout;
	}
	return `exit status ${result.status ?? "unknown"}`;
}

function runExtractionCommand(command: string, args: string[]): string | null {
	const result = spawnSync(command, args, { stdio: "pipe" });
	if (!result.error && result.status === 0) {
		return null;
	}
	return `${command}: ${formatSpawnFailure(result)}`;
}

function extractTarGzArchive(archivePath: string, extractDir: string, assetName: string): void {
	const failure = runExtractionCommand("tar", ["xzf", archivePath, "-C", extractDir]);
	if (failure) {
		throw new Error(`Failed to extract ${assetName}: ${failure}`);
	}
}

function getWindowsTarCommand(): string {
	const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
	if (systemRoot) {
		const systemTar = join(systemRoot, "System32", "tar.exe");
		if (existsSync(systemTar)) {
			return systemTar;
		}
	}
	return "tar.exe";
}

function extractZipArchive(archivePath: string, extractDir: string, assetName: string): void {
	const failures: string[] = [];

	if (platform() === "win32") {
		// Windows ships bsdtar as tar.exe, which supports zip files. Prefer the
		// System32 binary over Git Bash's GNU tar, which does not handle zip archives.
		const tarFailure = runExtractionCommand(getWindowsTarCommand(), ["xf", archivePath, "-C", extractDir]);
		if (!tarFailure) return;
		failures.push(tarFailure);

		const script =
			"& { param($archive, $destination) $ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $archive -DestinationPath $destination -Force }";
		const powershellFailure = runExtractionCommand("powershell.exe", [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			script,
			archivePath,
			extractDir,
		]);
		if (!powershellFailure) return;
		failures.push(powershellFailure);
	} else {
		const unzipFailure = runExtractionCommand("unzip", ["-q", archivePath, "-d", extractDir]);
		if (!unzipFailure) return;
		failures.push(unzipFailure);

		const tarFailure = runExtractionCommand("tar", ["xf", archivePath, "-C", extractDir]);
		if (!tarFailure) return;
		failures.push(tarFailure);
	}

	throw new Error(`Failed to extract ${assetName}: ${failures.join("; ")}`);
}

// Download and install a tool
async function downloadTool(tool: "fd" | "rg"): Promise<string> {
	const config = TOOLS[tool];
	if (!config) throw new Error(`Unknown tool: ${tool}`);

	const plat = platform();
	const architecture = arch();

	const asset = config.assets[`${plat}-${architecture}`];
	if (!asset) {
		throw new Error(`Unsupported platform: ${plat}/${architecture}`);
	}
	const assetName = asset.name;

	const downloadUrl = `https://github.com/${config.repo}/releases/download/${config.tagPrefix}${asset.version}/${assetName}`;
	const archiveData = await downloadVerifiedArchive(downloadUrl, asset.sha256);

	mkdirSync(TOOLS_DIR, { recursive: true });
	const binaryExt = plat === "win32" ? ".exe" : "";
	const binaryPath = join(TOOLS_DIR, config.binaryName + binaryExt);

	// Use a unique work directory. fd and rg downloads can run concurrently
	// during startup, so sharing a fixed directory causes races.
	const workDir = mkdtempSync(join(TOOLS_DIR, `extract_tmp_${config.binaryName}_`));
	const archivePath = join(workDir, assetName);
	const extractDir = join(workDir, "extract");

	try {
		writeFileSync(archivePath, archiveData, { flag: "wx" });
		mkdirSync(extractDir);

		if (assetName.endsWith(".tar.gz")) {
			extractTarGzArchive(archivePath, extractDir, assetName);
		} else if (assetName.endsWith(".zip")) {
			extractZipArchive(archivePath, extractDir, assetName);
		} else {
			throw new Error(`Unsupported archive format: ${assetName}`);
		}

		// Find the binary in extracted files. Some archives contain files directly
		// at root, others nest under a versioned subdirectory.
		const binaryFileName = config.binaryName + binaryExt;
		const extractedDir = join(extractDir, assetName.replace(/\.(tar\.gz|zip)$/, ""));
		const extractedBinaryCandidates = [join(extractedDir, binaryFileName), join(extractDir, binaryFileName)];
		let extractedBinary = extractedBinaryCandidates.find((candidate) => existsSync(candidate));

		if (!extractedBinary) {
			extractedBinary = findBinaryRecursively(extractDir, binaryFileName) ?? undefined;
		}

		if (!extractedBinary) {
			throw new Error(`Binary not found in archive: expected ${binaryFileName} under ${extractDir}`);
		}

		// Make executable (Unix only)
		if (plat !== "win32") {
			chmodSync(extractedBinary, 0o755);
		}
		renameSync(extractedBinary, binaryPath);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}

	return binaryPath;
}

// Termux package names for tools
const TERMUX_PACKAGES: Record<string, string> = {
	fd: "fd",
	rg: "ripgrep",
};

// Ensure a tool is available, downloading if necessary
// Returns the path to the tool, or null if unavailable
export async function ensureTool(tool: "fd" | "rg", silent: boolean = false): Promise<string | undefined> {
	const existingPath = getToolPath(tool);
	if (existingPath) {
		return existingPath;
	}

	const config = TOOLS[tool];
	if (!config) return undefined;

	if (isOfflineModeEnabled()) {
		if (!silent) {
			console.log(chalk.yellow(`${config.name} not found. Offline mode enabled, skipping download.`));
		}
		return undefined;
	}

	// On Android/Termux, Linux binaries don't work due to Bionic libc incompatibility.
	// Users must install via pkg.
	if (platform() === "android") {
		const pkgName = TERMUX_PACKAGES[tool] ?? tool;
		if (!silent) {
			console.log(chalk.yellow(`${config.name} not found. Install with: pkg install ${pkgName}`));
		}
		return undefined;
	}

	// Tool not found - download it
	if (!silent) {
		console.log(chalk.dim(`${config.name} not found. Downloading...`));
	}

	try {
		const path = await downloadTool(tool);
		if (!silent) {
			console.log(chalk.dim(`${config.name} installed to ${path}`));
		}
		return path;
	} catch (e) {
		if (!silent) {
			console.log(chalk.yellow(`Failed to download ${config.name}: ${e instanceof Error ? e.message : e}`));
		}
		return undefined;
	}
}
