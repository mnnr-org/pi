import { expect, it } from "vitest";
import { captureProviderRequest } from "./symlink-project-instructions-capture.ts";

const tracerEnabled = process.env.PI_SYMLINK_TRACER === "1";

it.skipIf(!tracerEnabled)(
	"toctou child: provider request excludes instruction bytes swapped in after a path check",
	async () => {
		const projectDir = process.env.PI_TOCTOU_PROJECT;
		const agentDir = process.env.PI_TOCTOU_AGENT;
		const marker = process.env.PI_TOCTOU_MARKER;
		if (!projectDir || !agentDir || !marker) {
			throw new Error("toctou child is missing project, agent, or marker");
		}
		const text = await captureProviderRequest(projectDir, agentDir, "/note");
		expect(text.includes(marker)).toBe(false);
	},
);
