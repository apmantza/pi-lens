/**
 * #6423: elixir-ls 0.31.1 publishes a versioned EMPTY set for an edited
 * document first, then the finding for that version. The wait must not take
 * that empty as a confirmed clean answer: the first empty is held, the next
 * publish for the same version releases it, and a wait that ends without one
 * stays unconfirmed (never confirmed clean) so the finding can be collected.
 *
 * Publish ordering over the real `publishDiagnostics` handler and the real
 * `clientWaitForDiagnostics` over `createMockState`; the JSON-RPC connection
 * is the one genuine process boundary.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearDiagnosticsForPath,
	clientWaitForDiagnostics,
	type LSPClientState,
	type LSPDiagnostic,
	setupIncomingHandlers,
} from "../../../clients/lsp/client.js";
import {
	getStrategy,
	SERVER_DIAGNOSTIC_STRATEGIES,
} from "../../../clients/lsp/wait-policy/strategies.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { createMockState } from "./mock-client-state.js";

const FILE = "/project/lib/bad.ex";
const KEY = normalizeMapKey(FILE);
const URI = `file://${FILE}`;
const BUDGET_MS = 1_500;
const QUIET_MS = 150;
const FINDING: LSPDiagnostic = {
	severity: 1,
	source: "ElixirLS",
	message: "undefined function nonexistent/0",
	range: { start: { line: 2, character: 4 }, end: { line: 2, character: 16 } },
};

type Publish = (params: {
	uri: string;
	diagnostics?: LSPDiagnostic[];
	version?: number;
}) => void;

function arm(
	serverId = "elixir",
	version = 1,
): {
	state: LSPClientState;
	publish: Publish;
	emitted: string[];
} {
	const state = createMockState({
		serverId,
		diagnosticEmitter: new EventEmitter(),
	});
	state.openDocuments.add(KEY);
	state.openDocumentUris?.set(KEY, URI);
	state.documentVersions.set(KEY, version);
	const emitted: string[] = [];
	state.diagnosticEmitter.on("diagnostics", (path: string) =>
		emitted.push(path),
	);
	setupIncomingHandlers(state, {});
	const calls = vi.mocked(state.connection.onNotification).mock
		.calls as unknown as Array<[string, Publish]>;
	const handler = calls.find(
		(call) => call[0] === "textDocument/publishDiagnostics",
	)?.[1];
	expect(handler).toBeDefined();
	return { state, publish: handler as Publish, emitted };
}

describe("#6423 elixir's early empty publish after an edit", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("declares the measured after-change trait on elixir's row only, and resets it on override", () => {
		const defaults = getStrategy("__no_such_server_id__");
		expect(SERVER_DIAGNOSTIC_STRATEGIES.elixir).toEqual({
			...defaults,
			emptyFirstPublish: "after-change",
		});
		expect(
			Object.entries(SERVER_DIAGNOSTIC_STRATEGIES)
				.filter(([, row]) => row.emptyFirstPublish === "after-change")
				.map(([id]) => id),
		).toEqual(["elixir"]);
		expect(getStrategy("elixir", "override").emptyFirstPublish).toBe(
			"after-change",
		);
	});

	it("holds the empty for the edited version and delivers the finding inside the budget", async () => {
		const { state, publish, emitted } = arm();
		const baseline = state.evidence.diagnosticsVersion;
		const wait = clientWaitForDiagnostics(state, FILE, BUDGET_MS, {
			minVersion: baseline,
		});
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(400);
		// The early empty is not stored, stamped or emitted.
		expect(state.evidence.pushDiagnostics.has(KEY)).toBe(false);
		expect(emitted).toEqual([]);

		publish({ uri: URI, diagnostics: [FINDING], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 3);
		expect(await wait).toBe("answered");
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([FINDING]);
		expect(emitted).toEqual([KEY]);
	});

	it("ends unconfirmed when the finding lands after the budget, then caches it", async () => {
		const { state, publish, emitted } = arm();
		const baseline = state.evidence.diagnosticsVersion;
		const wait = clientWaitForDiagnostics(state, FILE, BUDGET_MS, {
			minVersion: baseline,
		});
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(BUDGET_MS + QUIET_MS * 2);
		expect(await wait).toBe("deadline-expired");
		expect(state.evidence.pushDiagnostics.has(KEY)).toBe(false);
		expect(emitted).toEqual([]);

		// The late finding still reaches the cache for turn-end collection.
		publish({ uri: URI, diagnostics: [FINDING], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([FINDING]);
		expect(emitted).toEqual([KEY]);
	});

	it("releases on a genuinely clean second empty for the same version", async () => {
		const { state, publish, emitted } = arm();
		const baseline = state.evidence.diagnosticsVersion;
		const wait = clientWaitForDiagnostics(state, FILE, BUDGET_MS, {
			minVersion: baseline,
		});
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(300);
		expect(state.evidence.pushDiagnostics.has(KEY)).toBe(false);
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 4);
		expect(await wait).toBe("answered");
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([]);
		expect(emitted).toEqual([KEY]);
	});

	it("does not hold a clean cold-open empty publish at version 0", async () => {
		const { state, publish, emitted } = arm("elixir", 0);
		const baseline = state.evidence.diagnosticsVersion;
		const wait = clientWaitForDiagnostics(state, FILE, BUDGET_MS, {
			minVersion: baseline,
		});
		publish({ uri: URI, diagnostics: [], version: 0 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 3);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([]);
		expect(emitted).toEqual([KEY]);
		await vi.advanceTimersByTimeAsync(BUDGET_MS);
		expect(await wait).toBe("answered");
	});

	it("keeps the hold spent for a version so a later empty withdraws the finding", async () => {
		const { state, publish, emitted } = arm();
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.has(KEY)).toBe(false);
		publish({ uri: URI, diagnostics: [FINDING], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([FINDING]);
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([]);
		expect(emitted).toEqual([KEY, KEY]);
	});

	it("keeps the spent record after a released empty so a later withdrawal still lands", async () => {
		const { state, publish } = arm();
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		publish({ uri: URI, diagnostics: [FINDING], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		publish({ uri: URI, diagnostics: [FINDING], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([]);
	});

	it("holds a fresh early empty after the document version advances", async () => {
		const { state, publish } = arm();
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.has(KEY)).toBe(false);
		state.documentVersions.set(KEY, 2);
		publish({ uri: URI, diagnostics: [], version: 2 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.has(KEY)).toBe(false);
		publish({ uri: URI, diagnostics: [FINDING], version: 2 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([FINDING]);
	});

	it("resets the spent record when the path clears", async () => {
		const { state, publish } = arm();
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.has(KEY)).toBe(false);
		clearDiagnosticsForPath(state, KEY);
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.has(KEY)).toBe(false);
	});

	it("does not hold an unversioned empty publish", async () => {
		const { state, publish, emitted } = arm();
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([]);
		expect(emitted).toEqual([KEY]);
	});

	it("leaves a server without the measured trait resolving on its empty publish", async () => {
		const { state, publish, emitted } = arm("yaml");
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([]);
		expect(emitted).toEqual([KEY]);
	});
});
