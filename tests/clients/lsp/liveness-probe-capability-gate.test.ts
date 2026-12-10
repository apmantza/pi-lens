// flake-shape: real-process-spawn — the probe's requests are read off a real server's wire; a stub cannot show that a server without the capability received none
/**
 * #1969: the liveness probe only sends a method the server advertised.
 *
 * `clientPingLiveness` (#1277) hardcoded `workspace/symbol` because it needs no
 * open document, and counted a `MethodNotFound` reply as proof of life. The
 * round-trip reasoning is sound. The hardcoded method is not: a server that
 * does not implement it logs an error for every probe. ast-grep's tower_lsp
 * backend wrote "got a 'workspace/symbol' request, but it is not implemented"
 * on each one, and its `code=1` deaths clustered after them.
 *
 * The fix picks the probe from the server's advertised capabilities, best
 * first: `workspace/symbol`, then `textDocument/documentSymbol` on an open
 * document, then `textDocument/hover` on an open document, then nothing.
 * ast-grep advertises `hoverProvider` (docs/servercapabilities.md:53), so it
 * keeps a real round-trip rather than falling to the last rung.
 *
 * Assertions are on the WIRE — which method the client actually sends — not on
 * an internal branch, because "does not provoke an error in the server" is a
 * statement about what leaves the process.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";

// The degradation ledger's state is module state, not a process singleton, so
// after a case calls `vi.resetModules()` the statically imported copy is a
// stale sibling of the one the next `startClient()` writes to: its
// `unsupportedGroup()` read `undefined` while the record sat in the fresh
// copy. Every reader and resetter below resolves the ledger through the live
// registry — the same module instance the client under test imported — so the
// reset cannot split the writer from the reader.
function degradationLedger(): Promise<
	typeof import("../../../clients/degradation-ledger.js")
> {
	return import("../../../clients/degradation-ledger.js");
}

async function unsupportedGroup() {
	const { getDegradationSummary } = await degradationLedger();
	return getDegradationSummary().find(
		(group) => group.kind === "lsp-liveness-probe-unsupported",
	);
}

type Client = Awaited<
	ReturnType<typeof import("../../../clients/lsp/client.js").createLSPClient>
>;

async function startClient(env: NodeJS.ProcessEnv = {}): Promise<Client> {
	const { createLSPClient } = await import("../../../clients/lsp/client.js");
	const proc = await spawnFakeLspServer({
		cwd: process.cwd(),
		env,
	});
	return createLSPClient({
		serverId: "fake",
		process: proc,
		root: process.cwd(),
	});
}

describe("liveness probe — capability gated (#1969)", () => {
	let client: Client | undefined;

	beforeEach(async () => {
		const { resetDegradationLedger } = await degradationLedger();
		resetDegradationLedger();
	});

	afterEach(async () => {
		if (client) {
			try {
				await client.shutdown();
			} catch {
				/* ignore */
			}
			client = undefined;
		}
		const { resetDegradationLedger } = await degradationLedger();
		resetDegradationLedger();
	});

	it("sends NO workspace/symbol to a server that advertises no capability it can probe", async () => {
		client = await startClient({
			FAKE_LSP_NO_WORKSPACE_SYMBOL: "1",
			FAKE_LSP_NO_DOCUMENT_SYMBOL: "1",
			FAKE_LSP_NO_HOVER: "1",
		});
		const sendRequest = vi.spyOn(client.connection, "sendRequest");

		const alive = await client.pingLiveness?.(2_000);

		// The probe must not have gone out at all.
		const methods = sendRequest.mock.calls.map((call) => call[0]);
		expect(methods).not.toContain("workspace/symbol");
		expect(methods).toEqual([]);

		// ...and liveness still resolves, from process and connection state.
		expect(alive).toBe(true);

		// The weaker verdict is recorded rather than passed off as the strong
		// one. Deleting that ledger write reds this.
		const group = await unsupportedGroup();
		expect(group?.count).toBe(1);
		expect(group?.latestReasons.at(-1)?.subject).toBe("fake");
	}, 15_000);

	// Mutation guard for the gate's POSITIVE arm: a gate that always skipped
	// would pass the test above and red this one.
	it("still sends workspace/symbol when the server advertises workspaceSymbolProvider", async () => {
		client = await startClient();
		const sendRequest = vi.spyOn(client.connection, "sendRequest");

		const alive = await client.pingLiveness?.(2_000);

		expect(sendRequest.mock.calls.map((call) => call[0])).toContain(
			"workspace/symbol",
		);
		expect(alive).toBe(true);
		expect(await unsupportedGroup()).toBeUndefined();
	}, 15_000);

	// #1969 review F3: rung 2's own mutation guard. Without this the rung was
	// vacuous — deleting the whole `documentSymbol` branch left the suite green,
	// because every other test either takes rung 1 or falls past rung 2 to hover.
	it("uses textDocument/documentSymbol when documentSymbolProvider is advertised but workspaceSymbolProvider is not", async () => {
		client = await startClient({ FAKE_LSP_NO_WORKSPACE_SYMBOL: "1" });
		const filePath = path.join(process.cwd(), "liveness-probe-rung2.ts");
		await client.notify.open(
			filePath,
			"const probed = true;\n",
			"typescript",
			false,
			true,
		);

		const sendRequest = vi.spyOn(client.connection, "sendRequest");
		const alive = await client.pingLiveness?.(2_000);

		const methods = sendRequest.mock.calls.map((call) => call[0]);
		expect(methods).toContain("textDocument/documentSymbol");
		expect(methods).not.toContain("workspace/symbol");
		// Rung 2 must WIN over rung 3, not merely be reachable. Deleting rung 2
		// falls through to hover, which this catches.
		expect(methods).not.toContain("textDocument/hover");
		expect(alive).toBe(true);
		expect(await unsupportedGroup()).toBeUndefined();
	}, 15_000);

	// The ast-grep rung: no symbol provider of either kind, but hoverProvider
	// and an open document, so the round-trip #1714's notify throttle depends
	// on survives — without provoking an unimplemented-method error.
	it("falls back to textDocument/hover on an open document when only hoverProvider is advertised", async () => {
		client = await startClient({
			FAKE_LSP_NO_WORKSPACE_SYMBOL: "1",
			FAKE_LSP_NO_DOCUMENT_SYMBOL: "1",
		});
		const filePath = path.join(process.cwd(), "liveness-probe-fixture.ts");
		await client.notify.open(
			filePath,
			"const probed = true;\n",
			"typescript",
			false,
			true,
		);

		const sendRequest = vi.spyOn(client.connection, "sendRequest");
		const alive = await client.pingLiveness?.(2_000);

		const methods = sendRequest.mock.calls.map((call) => call[0]);
		expect(methods).toContain("textDocument/hover");
		expect(methods).not.toContain("workspace/symbol");
		expect(alive).toBe(true);
		expect(await unsupportedGroup()).toBeUndefined();
	}, 15_000);

	// Recurrence: #6061 r2 F1. lua-language-server answers the probe after its
	// idle wake, up to 1087 ms on the maintainer host
	// (tests/fixtures/lsp-wait-measurements/lua-liveness-ping-6055.json). The
	// 300 ms default read that live server dead, so lsp_diagnostics in all scope
	// read 5 of 8 clean Lua files inconclusive.
	it("the default probe wait admits the slowest measured answer of a live, idle lua-language-server", async () => {
		const measured = JSON.parse(
			fs.readFileSync(
				new URL(
					"../../fixtures/lsp-wait-measurements/lua-liveness-ping-6055.json",
					import.meta.url,
				),
				"utf8",
			),
		) as unknown;
		const samples: number[] = [];
		const collect = (value: unknown): void => {
			if (typeof value === "number") samples.push(value);
			else if (Array.isArray(value)) value.forEach(collect);
			else if (value !== null && typeof value === "object")
				Object.values(value).forEach(collect);
		};
		collect((measured as Record<string, unknown>).rawIdle);
		collect((measured as Record<string, unknown>).rawEditCycle);
		collect((measured as Record<string, unknown>).productPath);
		const slowest = Math.max(...samples);
		expect(slowest).toBe(1087);
		// A fresh module graph, so the default is read from the source with no
		// environment override left by another case.
		vi.resetModules();
		client = await startClient({
			FAKE_LSP_WORKSPACE_SYMBOL_DELAY_MS: String(slowest),
		});
		expect(await client.pingLiveness?.()).toBe(true);
	}, 15_000);

	// Recurrence: #4907 rounds 2-3. `PI_LENS_LSP_LIVENESS_PING_TIMEOUT_MS` is the
	// ping's default wait and `createLSPClient` its only exported caller. A
	// reader without the ceiling arms 2592000000, which Node fires after 1 ms,
	// so every ping read a live server as dead.
	it("a thirty-day ping wait with no argument is armed at the timer ceiling", async () => {
		const saved = process.env.PI_LENS_LSP_LIVENESS_PING_TIMEOUT_MS;
		process.env.PI_LENS_LSP_LIVENESS_PING_TIMEOUT_MS = "2592000000";
		try {
			vi.resetModules();
			client = await startClient();
			const real = globalThis.setTimeout;
			const delays: number[] = [];
			const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
				handler: () => void,
				ms?: number,
			) => {
				delays.push(Number(ms));
				return real(handler, ms);
			}) as unknown as typeof setTimeout);
			let alive: boolean | undefined;
			try {
				alive = await client.pingLiveness?.();
			} finally {
				spy.mockRestore();
			}
			expect(alive).toBe(true);
			expect(delays).toContain(2_147_483_647);
			expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
		} finally {
			if (saved === undefined)
				delete process.env.PI_LENS_LSP_LIVENESS_PING_TIMEOUT_MS;
			else process.env.PI_LENS_LSP_LIVENESS_PING_TIMEOUT_MS = saved;
		}
	}, 15_000);
});
