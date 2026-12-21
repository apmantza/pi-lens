/**
 * #6418 slice 2: an auxiliary denied through `lsp.disabledServers` must read
 * as switched off, not run, on the same surfaces that name a flag-switched
 * auxiliary. Driven through the real tool handler and real LSP service.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { getLSPService, resetLSPService } from "../../clients/lsp/index.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";

const fakeServer = fileURLToPath(
	new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
);
const env = setupTestEnvironment("pi-lens-6418-config-disabled-");
const workspace = fs.realpathSync(env.tmpDir);
const probe = path.join(workspace, "probe.json");
const startsMarker = path.join(workspace, "opengrep-starts.txt");

function opengrepStarts(): number {
	return fs.existsSync(startsMarker)
		? fs.readFileSync(startsMarker, "utf8").split("\n").filter(Boolean).length
		: 0;
}

async function diagnose(): Promise<string> {
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool(
		undefined,
		undefined,
		getLSPService,
		() => undefined,
	).execute(
		"probe-6418",
		{ path: probe, serverScope: "all", waitMs: 3000 },
		undefined,
		null,
		{ cwd: workspace },
	)) as { content: Array<{ text?: string }> };
	return String(result.content[0]?.text);
}

describe("an auxiliary denied through lsp.disabledServers (#6418 slice 2)", () => {
	let service: ReturnType<typeof getLSPService> | undefined;
	const savedInstall = process.env.PI_LENS_DISABLE_LSP_INSTALL;

	beforeAll(async () => {
		process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
		setProjectTrustState("trusted");
		const shim = (file: string, lines: string[]) => {
			fs.writeFileSync(
				file,
				[
					...lines,
					`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
					"",
				].join("\n"),
			);
		};
		const opengrepShim = path.join(workspace, "opengrep-server.mjs");
		shim(opengrepShim, [
			'import { appendFileSync } from "node:fs";',
			`appendFileSync(${JSON.stringify(startsMarker)}, process.pid + "\\n");`,
			'process.env.FAKE_LSP_RESPOND_PULL_WITH = "empty";',
		]);
		const jsonShim = path.join(workspace, "json-server.mjs");
		shim(jsonShim, ['process.env.FAKE_LSP_RESPOND_PULL_WITH = "empty";']);
		fs.writeFileSync(path.join(workspace, "package.json"), "{}\n");
		fs.writeFileSync(
			path.join(workspace, ".pi-lens.json"),
			JSON.stringify({
				lsp: {
					disabledServers: ["opengrep"],
					serverOverrides: {
						json: { command: [process.execPath, jsonShim] },
						opengrep: { command: [process.execPath, opengrepShim] },
					},
				},
			}),
		);
		fs.writeFileSync(probe, '{"a": 1}\n');
		const config = await import("../../clients/lsp/config.js");
		await config.initLSPConfig(workspace);
	});

	beforeEach(() => {
		fs.rmSync(startsMarker, { force: true });
		resetLSPService();
		service = getLSPService();
	});

	afterAll(async () => {
		await cleanupTestEnvironmentsDrained("pi-lens-6418-config-disabled-", {
			beforeDrain: async () => {
				await service?.shutdown();
			},
		});
		resetProjectTrust();
		if (savedInstall === undefined)
			delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
		else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedInstall;
	});

	it("names the denied auxiliary as switched off and never starts it", async () => {
		const text = await diagnose();
		expect(opengrepStarts()).toBe(0);
		expect(text).toContain("Switched off, not run: opengrep.");
		expect(text).not.toBe(
			"Primary LSP (json): confirmed clean.\n\nNo auxiliary findings.",
		);
	});

	it("names it in the lens_diagnostics mode=full sweep note", async () => {
		const { createLensDiagnosticsTool } =
			await import("../../tools/lens-diagnostics.js");
		const runWorkspaceDiagnostics = vi.fn(async () => [
			{ filePath: probe, diagnostics: [], count: 0 },
		]);
		const double = makeLspServiceDouble({ runWorkspaceDiagnostics });
		const tool = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => workspace,
			() => double as never,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			() => undefined,
		);
		const result = (await tool.execute(
			"1",
			{ mode: "full", paths: [probe] },
			new AbortController().signal,
			null as never,
			{ cwd: workspace } as never,
		)) as { content: Array<{ text: string }> };
		const text = result.content.map((c) => c.text).join("\n");
		expect(text).toContain("Switched off, not run (auxiliary LSP): opengrep.");
	});

	it("configDisabledAuxiliaryLspServerIds names the denied auxiliary", async () => {
		const { configDisabledAuxiliaryLspServerIds } =
			await import("../../clients/dispatch/auxiliary-lsp.js");
		expect([
			...configDisabledAuxiliaryLspServerIds(() => undefined, probe),
		]).toEqual(["opengrep"]);
	});
});
