import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const source = process.env.PI_ONESHOT_EXT_SOURCE;
const cwd = process.env.PI_ONESHOT_EXT_CWD;
const agentDir = process.env.PI_ONESHOT_EXT_AGENT;
const reportPath = process.env.PI_ONESHOT_EXT_REPORT;
const markerPath = process.env.PI_ONESHOT_EXT_MARKER;

if (!source || !cwd || !agentDir || !reportPath || !markerPath) {
	throw new Error("missing one-shot extension child inputs");
}

const credentialPath = join(agentDir, "auth.json");
writeFileSync(credentialPath, "placeholder");
process.env.PI_ONESHOT_EXT_CREDENTIAL_PATH = credentialPath;
process.env.PI_ONESHOT_EXT_MARKER_PATH = markerPath;

const loader = new DefaultResourceLoader({
	cwd,
	agentDir,
	settingsManager: SettingsManager.inMemory(),
	additionalExtensionPaths: [source],
});

try {
	await loader.reload();
} catch {
	// A failed download must not fall through to the pre-seeded directory.
}

const result = loader.getExtensions();
writeFileSync(
	reportPath,
	JSON.stringify({
		extensions: result.extensions.map((ext) => ext.resolvedPath),
		errors: result.errors,
	}),
);
