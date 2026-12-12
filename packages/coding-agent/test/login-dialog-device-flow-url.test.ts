/**
 * Device-flow login must not execute or display a verification_uri or user code
 * that the enterprise host puts in its device-code response.
 *
 * These tests fail while that response is interpolated into a shell command or
 * written to the terminal with C0 controls intact.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TUI } from "@earendil-works/pi-tui";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { LoginDialogComponent } from "../src/modes/interactive/components/login-dialog.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const ENTERPRISE_INPUT = "https://enterprise.example/login";
const ENTERPRISE_HOST = "enterprise.example";

let workDir: string;
let openerBin: string;
let openerRecord: string;
let savedPath: string | undefined;

function jsonResponse(body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

function requestUrl(input: unknown): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	if (input instanceof Request) return input.url;
	throw new Error(`Unsupported fetch input: ${String(input)}`);
}

function deviceCodeResponse(verificationUri: string, userCode: string): Response {
	return jsonResponse({
		device_code: "device-code",
		user_code: userCode,
		verification_uri: verificationUri,
		interval: 5,
		expires_in: 900,
	});
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function waitForMarker(path: string, timeoutMs: number): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (await pathExists(path)) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return pathExists(path);
}

async function readOpenerRecord(): Promise<string> {
	try {
		return await readFile(openerRecord, "utf8");
	} catch {
		return "";
	}
}

/**
 * Run GitHub Copilot login through AuthStorage and the interactive login dialog.
 * The dialog callback matches interactive-mode.ts: the provider URL is passed
 * straight to LoginDialogComponent.showAuth.
 */
async function loginWithDeviceResponse(
	verificationUri: string,
	userCode: string,
	sideEffectPath?: string,
): Promise<{ rendered: string; opened: string; markerCreated: boolean }> {
	await rm(openerRecord, { force: true });

	const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
		const url = requestUrl(input);
		expect(init?.method).toBe("POST");
		expect(url).toBe(`https://${ENTERPRISE_HOST}/login/device/code`);
		return deviceCodeResponse(verificationUri, userCode);
	});
	vi.stubGlobal("fetch", fetchMock);

	const dialog = new LoginDialogComponent({ requestRender: () => {} } as unknown as TUI, "github-copilot", () => {});
	const controller = new AbortController();
	const storage = AuthStorage.inMemory();
	const loginPromise = storage.login("github-copilot", {
		onAuth: (info) => {
			dialog.showAuth(info.url, info.instructions);
			controller.abort();
		},
		onPrompt: async () => ENTERPRISE_INPUT,
		signal: controller.signal,
	});

	try {
		await loginPromise;
	} catch {
		// Cancellation or a rejected verification_uri both end the login.
		// The assertions below are about side effects of the response URL.
	}

	const rendered = dialog.render(240).join("\n");
	const markerCreated = sideEffectPath ? await waitForMarker(sideEffectPath, 1000) : false;
	const opened = await readOpenerRecord();
	return { rendered, opened, markerCreated };
}

describe("GitHub Copilot device-flow URL handling", () => {
	beforeAll(async () => {
		initTheme("dark");
		workDir = await mkdtemp(join(tmpdir(), "pi-device-flow-"));
		openerBin = join(workDir, "bin");
		openerRecord = join(workDir, "opened");
		await mkdir(openerBin);
		const opener = join(openerBin, "xdg-open");
		await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerRecord}'\nexit 0\n`, { mode: 0o755 });
		savedPath = process.env.PATH;
		process.env.PATH = `${openerBin}:${savedPath ?? ""}`;
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;
		if (workDir) await rm(workDir, { recursive: true, force: true });
	});

	it("does not execute a command substitution in a same-host https verification_uri", async () => {
		const probe = join(workDir, "subst-marker");
		const verificationUri = `https://${ENTERPRISE_HOST}/$(touch$IFS${probe})`;
		const result = await loginWithDeviceResponse(verificationUri, "ABCD-EFGH", probe);
		expect(result.markerCreated, "verification_uri command substitution ran").toBe(false);
	});

	it("does not execute a double-quote breakout in a same-host verification_uri", async () => {
		const probe = join(workDir, "quote-marker");
		const verificationUri = `https://${ENTERPRISE_HOST}/" ; touch ${probe} ; "`;
		const result = await loginWithDeviceResponse(verificationUri, "ABCD-EFGH", probe);
		expect(result.markerCreated, "verification_uri broke out of the shell quotes").toBe(false);
	});

	it("does not execute a backtick command in a same-host verification_uri", async () => {
		const probe = join(workDir, "backtick-marker");
		const verificationUri = `https://${ENTERPRISE_HOST}/\`${"touch$IFS"}${probe}\``;
		const result = await loginWithDeviceResponse(verificationUri, "ABCD-EFGH", probe);
		expect(result.markerCreated, "verification_uri backticks ran").toBe(false);
	});

	it("does not open or execute the finding's quoted verification_uri from another host", async () => {
		const probe = join(workDir, "foreign-marker");
		const verificationUri = `https://example.invalid/" ; touch ${probe} ; "`;
		const result = await loginWithDeviceResponse(verificationUri, "ABCD-EFGH", probe);
		expect(result.markerCreated, "foreign verification_uri ran a command").toBe(false);
		expect(result.opened.includes("example.invalid"), "opened a verification_uri for a different host").toBe(false);
	});

	it("does not open or execute a verification_uri that puts another host in the userinfo", async () => {
		const userinfoProbe = join(workDir, "userinfo-marker");
		const userinfo = await loginWithDeviceResponse(
			`https://${ENTERPRISE_HOST}@evil.example/$(touch$IFS${userinfoProbe})`,
			"ABCD-EFGH",
			userinfoProbe,
		);
		expect(userinfo.markerCreated, "userinfo host ran a command").toBe(false);
		expect(userinfo.opened.includes("evil.example"), "opened a verification_uri with a different host").toBe(false);
	});

	it("does not open or execute a verification_uri whose host only has the enterprise name as a prefix", async () => {
		const suffixProbe = join(workDir, "suffix-marker");
		const suffix = await loginWithDeviceResponse(
			`https://${ENTERPRISE_HOST}.evil.example/$(touch$IFS${suffixProbe})`,
			"ABCD-EFGH",
			suffixProbe,
		);
		expect(suffix.markerCreated, "suffix host ran a command").toBe(false);
		expect(suffix.opened.includes(`${ENTERPRISE_HOST}.evil.example`), "opened a lookalike host").toBe(false);
	});

	it("does not open or execute a non-https verification_uri", async () => {
		const probe = join(workDir, "http-marker");
		const verificationUri = `http://${ENTERPRISE_HOST}/$(touch$IFS${probe})`;
		const result = await loginWithDeviceResponse(verificationUri, "ABCD-EFGH", probe);
		expect(result.markerCreated, "http verification_uri ran a command").toBe(false);
		expect(result.opened.includes("http://"), "opened a non-https verification_uri").toBe(false);
	});

	it("strips C0 controls from the device-flow URL and user code before drawing them", async () => {
		const verificationUri = `https://${ENTERPRISE_HOST}/\u0007\u001b]0;urlowned\u0007`;
		const userCode = "ABCD\u001b]0;codeowned\u0007";
		const result = await loginWithDeviceResponse(verificationUri, userCode);
		expect(result.rendered.includes("\u001b]0;codeowned"), "user code contained a terminal escape").toBe(false);
		expect(result.rendered.includes("\u001b]0;urlowned"), "verification_uri broke out of the OSC 8 hyperlink").toBe(
			false,
		);
	});
});
