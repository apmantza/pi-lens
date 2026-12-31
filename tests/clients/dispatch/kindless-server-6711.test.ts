/**
 * #6711 — a file a language server handles but no file kind names was never
 * checked on write. Real dispatch, real LSPService and a real stdio server;
 * only trust is stubbed. Recurrence: the write path asked the file-kind table
 * "does anything check this file", so tinymist's error on a `.typ` write read
 * "no analyzer handles this file type".
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	dispatchLintWithResult,
	getAvailableRunners,
	recheckRecordedRunners,
} from "../../../clients/dispatch/integration.js";
import { primaryGroupFor } from "../../../clients/dispatch/primary-group.js";
import { detectFileKind } from "../../../clients/file-kinds.js";
import { createGenerationSource } from "../../../clients/generation-guard.js";
import {
	initLSPConfig,
	resetLSPConfigStateForTests,
} from "../../../clients/lsp/config.js";
import { getLSPService, resetLSPService } from "../../../clients/lsp/index.js";
import { LSP_SERVERS } from "../../../clients/lsp/server.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { assertNonEmptyScan } from "../../support/sweep-kit.js";
import { createTempFile, setupTestEnvironment } from "../test-utils.js";

const fakeServer = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../fixtures/fake-lsp-server.mjs",
);
const fake = (extension: string) => ({
	name: `Fake ${extension} LSP`,
	extensions: [extension],
	command: process.execPath,
	args: [fakeServer],
});
const pi = (noLsp = false) => ({
	getFlag: (flag: string) => (flag === "no-lsp" ? noLsp : undefined),
});

describe("a language server with no file kind (#6711)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;

	beforeAll(() => {
		setProjectTrustState("trusted");
		env = setupTestEnvironment("pi-lens-kindless-");
		fs.mkdirSync(path.join(env.tmpDir, ".pi-lens"), { recursive: true });
	});

	// Per test: one of them replaces the config file.
	beforeEach(async () => {
		fs.writeFileSync(
			path.join(env.tmpDir, ".pi-lens", "lsp.json"),
			JSON.stringify({
				disabledServers: ["tinymist"],
				servers: {
					"fake-typst": fake(".typ"),
					"fake-own": fake(".unlisted"),
				},
			}),
		);
		resetLSPConfigStateForTests();
		await initLSPConfig(env.tmpDir);
	});

	afterAll(async () => {
		resetProjectTrust();
		await getLSPService().shutdown();
		resetLSPService({ fast: true });
		resetLSPConfigStateForTests();
		env?.cleanup();
	});

	const write = (name: string, noLsp = false) =>
		dispatchLintWithResult(
			createTempFile(env.tmpDir, name, "greet();\n"),
			env.tmpDir,
			pi(noLsp),
		);

	it.each(["broken.typ", "broken.unlisted"])(
		"shows the server's error on a write to %s",
		async (name) => {
			expect(detectFileKind(name)).toBeUndefined();

			const result = await write(name);

			expect(result.diagnostics.map((d) => d.rule)).toContain(
				"fake-lsp:FAKE1001",
			);
			expect(result.hasBlockers).toBe(true);
			expect(result.verdict.checked).toBe(true);
		},
	);

	it("names the file by its extension when the server does not answer", async () => {
		fs.writeFileSync(
			path.join(env.tmpDir, ".pi-lens", "lsp.json"),
			JSON.stringify({
				disabledServers: ["tinymist"],
				servers: {
					"fake-dead": {
						...fake(".dead"),
						args: ["-e", "process.exit(1)"],
					},
				},
			}),
		);
		resetLSPConfigStateForTests();
		await initLSPConfig(env.tmpDir);

		const result = await write("x.dead");

		expect(result.verdict.checked).toBe(false);
		expect(result.output).toContain("Pi-lens .dead analysis");
		expect(result.output).not.toContain("undefined");

		const off = await write("y.typ");
		expect(off.output).toContain(
			"disabled in config by lsp.disabledServers or lsp.servers.<id>.enabled",
		);
	});

	it("lists the lsp runner for a server-only file", async () => {
		expect(await getAvailableRunners("/w/a.typc")).toEqual(["lsp"]);
		expect(await getAvailableRunners("/w/a.nobody")).toEqual([]);
	});

	it("keeps a file no server handles not analysed", async () => {
		const result = await write("notes.nobody");

		expect(result.verdict).toMatchObject({
			checked: false,
			inapplicable: true,
			reason: "no analyzer handles this file type",
		});
		expect(result.diagnostics).toEqual([]);
	});

	it("keeps --no-lsp's answer for a server-only file", async () => {
		const result = await write("off.typ", true);

		expect(result.verdict).toMatchObject({
			reason: "no analyzer handles this file type",
		});
	});
});

// Recurrence: a built-in server gains an extension the write path never asks
// it about (tinymist's `.typ`, #6711).
describe("every built-in server's extensions are checked on write", () => {
	const claimed = LSP_SERVERS.filter((s) => s.role !== "auxiliary").flatMap(
		(s) =>
			s.extensions.map((e) => ({
				server: s.id,
				file: e.startsWith(".") ? `/w/a${e}` : `/w/${e}`,
			})),
	);

	it("plans the lsp runner for each", () => {
		// 51 servers when written; `.typ` is the one with no kind.
		assertNonEmptyScan("built-in server extensions", claimed.length, 100);
		expect(claimed.map((c) => c.file)).toContain("/w/a.typ");
		const unchecked = claimed.filter(
			({ file }) =>
				!primaryGroupFor(file, detectFileKind(file), true)?.runnerIds.includes(
					"lsp",
				),
		);
		expect(unchecked).toEqual([]);
	});
});

// Recurrence (#6711 review F2): a kindless file named `json` (a user server
// claims that basename) shared the once-per-session unavailable key with
// `a.json`, whose kind id is also `json`, so a.json's first notice was lost.
describe("a kindless file named like a kind id (#6711)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;

	beforeAll(async () => {
		setProjectTrustState("trusted");
		env = setupTestEnvironment("pi-lens-kindless-json-");
		fs.mkdirSync(path.join(env.tmpDir, ".pi-lens"), { recursive: true });
		fs.writeFileSync(
			path.join(env.tmpDir, ".pi-lens", "lsp.json"),
			JSON.stringify({
				servers: {
					"fake-json-dead": {
						...fake("json"),
						args: ["-e", "process.exit(1)"],
					},
				},
			}),
		);
		await initLSPConfig(env.tmpDir);
	});

	afterAll(async () => {
		resetProjectTrust();
		await getLSPService().shutdown();
		resetLSPService({ fast: true });
		resetLSPConfigStateForTests();
		env?.cleanup();
	});

	it("prints a.json's own notice after a kindless json file's", async () => {
		const write = (name: string) =>
			dispatchLintWithResult(
				createTempFile(env.tmpDir, name, ""),
				env.tmpDir,
				pi(),
			);

		expect((await write("json")).output).toContain(
			"Pi-lens json analysis unavailable",
		);
		expect((await write("a.json")).output).toContain(
			"Pi-lens json analysis unavailable",
		);
	});
});

// Recurrence (#6711 review F1(b)): recheckRecordedRunners returned before it
// reached the server list for a kindless file, so an import change never ran
// the server that had recorded the blocker again.
describe("an import re-check of a kindless file (#6711)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;

	beforeAll(async () => {
		setProjectTrustState("trusted");
		env = setupTestEnvironment("pi-lens-kindless-recheck-");
		fs.mkdirSync(path.join(env.tmpDir, ".pi-lens"), { recursive: true });
		fs.writeFileSync(
			path.join(env.tmpDir, ".pi-lens", "lsp.json"),
			JSON.stringify({
				disabledServers: ["tinymist"],
				servers: { "fake-typst": fake(".typ") },
			}),
		);
		await initLSPConfig(env.tmpDir);
	});

	afterAll(async () => {
		resetProjectTrust();
		await getLSPService().shutdown();
		resetLSPService({ fast: true });
		resetLSPConfigStateForTests();
		env?.cleanup();
	});

	it("starts the lsp runner again over a kindless file", async () => {
		const file = createTempFile(env.tmpDir, "broken.typ", "greet();\n");

		const started = await recheckRecordedRunners(file, env.tmpDir, pi(), {
			runnerIds: new Set(["lsp"]),
			ranges: undefined,
			analysisRootMode: "session",
			sessionGeneration: createGenerationSource(
				"kindless-recheck-6711",
			).capture(),
			sessionId: "kindless-recheck-6711",
		});

		expect(started).toEqual(["lsp"]);
	});
});
