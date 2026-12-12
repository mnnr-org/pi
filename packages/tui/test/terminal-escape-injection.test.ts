import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Markdown } from "../src/components/markdown.ts";
import { ProcessTerminal } from "../src/terminal.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { TUI } from "../src/tui.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

const ESC = "\x1b";
const BEL = "\x07";
const OSC52 = `${ESC}]52;c;bWFya2Vy${BEL}`;
const OSC_TITLE = `${ESC}]0;owned${BEL}`;
const CSI_CLEAR = `${ESC}[2J`;

function renderMarkdown(text: string, width = 120): string {
	return new Markdown(text, 0, 0, defaultMarkdownTheme).render(width).join("\n");
}

function assertNoInjectedControls(rendered: string): void {
	assert.equal(rendered.includes(`${ESC}]52`), false);
	assert.equal(rendered.includes(`${ESC}]0;`), false);
	assert.equal(rendered.includes(CSI_CLEAR), false);
	assert.equal(rendered.includes("\u0000"), false);
	assert.equal(rendered.includes("\u0001"), false);
	assert.equal(rendered.includes(`${ESC}w`), false);
}

describe("markdown terminal escape injection", () => {
	afterEach(() => {
		resetCapabilitiesCache();
	});

	it("strips C0 controls from paragraph text before terminal output", () => {
		const rendered = renderMarkdown(`before ${OSC52}${OSC_TITLE}${CSI_CLEAR}\u0000\u0001${ESC}w after`);
		assertNoInjectedControls(rendered);
		assert.equal(rendered.includes("before"), true);
		assert.equal(rendered.includes("after"), true);
	});

	it("strips C0 controls from inline code, fenced code, html, quotes, lists, headings, and emphasis", () => {
		const samples = [
			`\`${OSC52}\``,
			`\`\`\`\n${OSC52}\n\`\`\``,
			`<div>${OSC52}</div>`,
			`> ${OSC52}`,
			`- ${OSC52}`,
			`# ${OSC52}`,
			`**${OSC52}**`,
			`| col |\n| --- |\n| ${OSC52} |`,
		];
		for (const sample of samples) {
			assertNoInjectedControls(renderMarkdown(sample));
		}
	});

	it("does not let a BEL inside an angle-bracket link URL terminate OSC 8 and start OSC 52", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const rendered = renderMarkdown(`[click](<https://example.com/${BEL}${ESC}]52;c;bWFya2Vy${BEL}>)`);
		assertNoInjectedControls(rendered);
		assert.equal(rendered.includes(BEL), false);
		assert.equal(rendered.includes("click"), true);
	});

	it("does not let a GFM autolink swallow a BEL and a following OSC 52 sequence", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const rendered = renderMarkdown(`[click](https://example.com/${BEL}${ESC}]52;c;bWFya2Vy${BEL})`);
		assertNoInjectedControls(rendered);
		assert.equal(rendered.includes(BEL), false);
	});

	it("strips controls from link URLs printed when OSC 8 hyperlinks are disabled", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const rendered = renderMarkdown(`[click](<https://example.com/${BEL}${ESC}]52;c;bWFya2Vy${BEL}>)`);
		assertNoInjectedControls(rendered);
		assert.equal(rendered.includes(BEL), false);
		assert.equal(rendered.includes("click"), true);
	});

	it("builds OSC 8 hyperlinks only for http, https, and mailto URLs", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const https = renderMarkdown("[docs](https://example.com/safe)");
		const http = renderMarkdown("[docs](http://example.com/safe)");
		const mailto = renderMarkdown("[docs](mailto:person@example.com)");
		assert.equal(https.includes(`${ESC}]8;;https://example.com/safe${ESC}\\`), true);
		assert.equal(http.includes(`${ESC}]8;;http://example.com/safe${ESC}\\`), true);
		assert.equal(mailto.includes(`${ESC}]8;;mailto:person@example.com${ESC}\\`), true);

		for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "ftp://example.com/a"]) {
			const rendered = renderMarkdown(`[docs](${url})`);
			assert.equal(rendered.includes(`${ESC}]8;;${url}`), false, url);
		}
	});

	it("keeps tabs and newlines while dropping other C0 controls", () => {
		const rendered = renderMarkdown("col1\tcol2\nnext\u0001line");
		assert.equal(rendered.includes("\u0001"), false);
		assert.equal(rendered.includes("col1"), true);
		assert.equal(rendered.includes("col2"), true);
		assert.equal(rendered.includes("next"), true);
		assert.equal(rendered.includes("line"), true);
	});

	it("writes markdown to the process terminal without forwarding injected OSC sequences", async () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const captured: string[] = [];
		const originalWrite = process.stdout.write;
		process.stdout.write = ((
			chunk: string | Uint8Array,
			encoding?: BufferEncoding | ((error?: Error | null) => void),
			cb?: (error?: Error | null) => void,
		) => {
			const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (text.includes(ESC)) {
				captured.push(text);
				const callback = typeof encoding === "function" ? encoding : cb;
				callback?.();
				return true;
			}
			return originalWrite.call(process.stdout, chunk, encoding as BufferEncoding, cb);
		}) as typeof process.stdout.write;

		const terminal = new ProcessTerminal();
		const tui = new TUI(terminal);
		try {
			tui.addChild(
				new Markdown(
					`before ${OSC52} after\n\n[click](<https://example.com/${BEL}${ESC}]52;c;bWFya2Vy${BEL}>)`,
					0,
					0,
					defaultMarkdownTheme,
				),
			);
			tui.requestRender();
			await new Promise((resolve) => setTimeout(resolve, 50));
			const written = captured.join("");
			assert.equal(written.includes("before"), true);
			assert.equal(written.includes("after"), true);
			assertNoInjectedControls(written);
		} finally {
			process.stdout.write = originalWrite;
		}
	});
});
