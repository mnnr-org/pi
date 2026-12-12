import type { Context } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { createHarness } from "../harness.ts";

function flattenContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
			parts.push((part as { text: string }).text);
		}
	}
	return parts.join("\n");
}

export function providerRequestText(context: Context): string {
	const parts: string[] = [];
	if (context.systemPrompt) parts.push(context.systemPrompt);
	for (const message of context.messages) {
		parts.push(flattenContent(message.content));
	}
	return parts.join("\n");
}

/**
 * Reload project resources and send one prompt through AgentSession to the faux provider.
 * Returns the system prompt and message text the provider stream function received.
 */
export async function captureProviderRequest(projectDir: string, agentDir: string, prompt: string): Promise<string> {
	const loader = new DefaultResourceLoader({
		cwd: projectDir,
		agentDir,
	});
	await loader.reload();
	const harness = await createHarness({ resourceLoader: loader });
	let captured = "";
	try {
		harness.setResponses([
			(context) => {
				captured = providerRequestText(context);
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt(prompt);
		return captured;
	} finally {
		harness.cleanup();
	}
}
