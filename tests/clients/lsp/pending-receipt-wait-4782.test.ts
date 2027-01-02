/**
 * #4782: a stored push answer never settles a diagnostics wait while a LATER
 * receipt for the same path sits in the publish handler's quiet window.
 *
 * Recurrence this file prevents: the #4507 phantom STOP under load. A bash
 * command rewrote a dependency z.ts and its dependent a.ts. The primary's
 * answer for a.ts checked against z.ts's old bytes was stored; its answer
 * after z.ts's change arrived right before the drain reply and was still in
 * its quiet window when the dispatch read a.ts, so the read took the stored
 * one (`tests/clients/head-move-resync-4493.test.ts` drives that end to end).
 *
 * Production chain: the REAL `publishDiagnostics` handler from
 * `setupIncomingHandlers` and the REAL `clientWaitForDiagnostics` over
 * `createMockState` ("test-server": the default strategy, a 150 ms quiet
 * window); the JSON-RPC connection is the only double. Each case records the
 * cache the moment the wait resolves: that is what `touchFile` reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearDiagnosticsForPath,
	clientWaitForDiagnostics,
	diagnosticsVersionForPath,
	type LSPClientState,
	type LSPDiagnostic,
	noteServerShowMessage,
	setupIncomingHandlers,
} from "../../../clients/lsp/client.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { createMockState } from "./mock-client-state.js";
import { openDocumentRecords } from "../../support/lsp-open-documents.js";

const FILE = "/project/src/a.ts";
const KEY = normalizeMapKey(FILE);
const URI = `file://${FILE}`;
const QUIET_MS = 150;
const WAIT_MS = 2_000;
const STALE: LSPDiagnostic = {
	severity: 1,
	message: "Module '\"./z\"' has no exported member 'isChatModelConfig'.",
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
};
const FOUND: LSPDiagnostic = { ...STALE, message: "a finding that stands" };

type Publish = (params: {
	uri: string;
	diagnostics?: LSPDiagnostic[];
	version?: number;
}) => void;

function harness(overrides?: Partial<LSPClientState>): {
	state: LSPClientState;
	publish: Publish;
} {
	const state = createMockState(overrides);
	openDocumentRecords(state).openDocuments.add(KEY);
	openDocumentRecords(state).openDocumentUris.set(KEY, URI);
	openDocumentRecords(state).documentVersions.set(KEY, 1);
	setupIncomingHandlers(state, {});
	const calls = vi.mocked(state.connection.onNotification).mock
		.calls as unknown as Array<[string, Publish]>;
	const publish = calls.find(
		(call) => call[0] === "textDocument/publishDiagnostics",
	)?.[1] as Publish;
	return { state, publish };
}

/** Start a no-baseline wait (the skipped dispatch touch's) and watch it. */
function startWait(state: LSPClientState) {
	const started = Date.now();
	const settled: {
		at?: number;
		read?: readonly import("../../../clients/lsp/diagnostic-evidence.js").ReadonlyDiagnostic[];
	} = {};
	const wait = clientWaitForDiagnostics(state, FILE, WAIT_MS).then(() => {
		settled.at = Date.now() - started;
		settled.read = state.evidence.pushDiagnostics.get(KEY);
	});
	return { wait, settled };
}

describe("#4782: a later receipt in the quiet window outranks the stored answer", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	// Recurrence: #4782, the measured shape: the wait starts with the stale
	// answer stored and the newer one pending.
	it("does not return the stored answer at once while a later receipt is pending", async () => {
		const { state, publish } = harness();
		publish({ uri: URI, diagnostics: [STALE] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, diagnostics: [] });

		const { wait, settled } = startWait(state);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([]);
		expect(settled.at).toBeLessThan(WAIT_MS);
	});

	// Recurrence: the same race one step later: the stale answer is stored
	// while the wait listens, and the newer receipt arrives before the quiet
	// window it armed comes due.
	it("does not settle on the stored answer when a later receipt arrives inside the quiet window", async () => {
		const { state, publish } = harness();
		const { wait, settled } = startWait(state);
		publish({ uri: URI, diagnostics: [STALE] });
		await vi.advanceTimersByTimeAsync(QUIET_MS + 100);
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([]);
		expect(settled.at).toBeLessThan(WAIT_MS);
	});

	// Recurrence: a guard that waits for a receipt must not wait out the whole
	// budget when that receipt is dropped unstored: superseded here (an older
	// version than the one sent), so the stored answer decides at once again.
	it("settles on the stored answer as soon as the pending receipt is dropped as superseded", async () => {
		const { state, publish } = harness();
		publish({ uri: URI, diagnostics: [FOUND], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, diagnostics: [], version: 0 });

		const { wait, settled } = startWait(state);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([FOUND]);
		expect(settled.at).toBeLessThanOrEqual(QUIET_MS);
	});

	// Recurrence: the other unstored exit (#4764): an empty receipt from a
	// scanner whose rules failed to load while it was pending is refused.
	it("settles on the stored answer as soon as the pending receipt is refused for a config failure", async () => {
		const { state, publish } = harness();
		publish({ uri: URI, diagnostics: [FOUND] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, diagnostics: [] });
		state.configLoadFailure = { message: "rules failed to load", atMs: 0 };

		const { wait, settled } = startWait(state);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([FOUND]);
		expect(settled.at).toBeLessThanOrEqual(QUIET_MS);
	});

	// Recurrence: #6073 review r1 F1. An empty receipt sent before the server
	// announced loading is refused when its quiet window ends; the wait that
	// deferred to it settles then, not at its deadline.
	it("settles on the stored answer as soon as the pending receipt is refused for a readiness change", async () => {
		const { state, publish } = harness();
		publish({ uri: URI, diagnostics: [FOUND] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, diagnostics: [] });
		state.serverStatus = { quiescent: false, failed: false, revision: 1 };

		const { wait, settled } = startWait(state);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([FOUND]);
		expect(settled.at).toBeLessThanOrEqual(QUIET_MS);
	});

	// Recurrence: a quiet window that came due while a receipt was pending is
	// owed its settle when that receipt is dropped, even on an empty answer
	// (an empty cache alone never ends a wait at its start).
	it("settles a deferred quiet window when the pending receipt is dropped", async () => {
		const { state, publish } = harness();
		const { wait, settled } = startWait(state);
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS + 100);
		publish({ uri: URI, diagnostics: [STALE], version: 0 });
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([]);
		expect(settled.at).toBeLessThan(WAIT_MS);
	});

	// Recurrence: #4785 review F1. A seed-first store left the receipt pending
	// before it alive, so the pending-receipt rule made the wait defer to that
	// OLDER answer, which then overwrote the newer one. The path: an auxiliary
	// with a stored empty answer and a finding pending; its #4764 config failure
	// retracts the empty store and keeps the timer; the next publish seeds.
	it("a seed-first store supersedes the receipt pending before it", async () => {
		// `zizmor` is a registry auxiliary whose strategy row sets
		// `seedFirstPush: true` (wait-policy/strategies.ts). This test first used
		// `eslint`, a runner id, not a server; its strategy row was deleted (#5485).
		const { state, publish } = harness({
			serverId: "zizmor",
			serverRole: "auxiliary",
		});
		const NEW: LSPDiagnostic = { ...STALE, message: "the newest answer" };
		publish({ uri: URI, diagnostics: [] });
		publish({ uri: URI, diagnostics: [STALE] });
		noteServerShowMessage(state, {
			type: 1,
			message:
				"Fatal error: failed to load config from https://example.invalid/p/default",
		});
		publish({ uri: URI, diagnostics: [NEW] });

		const { wait, settled } = startWait(state);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([NEW]);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([NEW]);
		expect(settled.at).toBe(0);
	});

	// Recurrence: #4785 verify F4. Round 2 ended this wait at once when the
	// clear cancelled the pending receipt, on a store the clear had emptied,
	// and the touch read that early resolve as a confirmed clean. The wait now
	// waits for the server's next answer (or its deadline).
	it("waits for a later answer when a clear cancels the pending receipt it deferred to", async () => {
		const { state, publish } = harness();
		publish({ uri: URI, diagnostics: [FOUND] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, diagnostics: [] });

		const { wait, settled } = startWait(state);
		clearDiagnosticsForPath(state, KEY);
		await vi.advanceTimersByTimeAsync(100);
		publish({ uri: URI, diagnostics: [STALE] });
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([STALE]);
		expect(settled.at).toBeLessThan(WAIT_MS);
	});

	// Recurrence: #4785 verify F4, the window sibling (on master too). A clear
	// inside the quiet window a store armed emptied the store, and the window
	// still settled: an early resolve with nothing stored.
	it("does not settle on a store that a clear removed inside the quiet window", async () => {
		const { state, publish } = harness();
		const { wait, settled } = startWait(state);
		publish({ uri: URI, diagnostics: [FOUND] });
		await vi.advanceTimersByTimeAsync(QUIET_MS + 50);
		clearDiagnosticsForPath(state, KEY);
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, diagnostics: [STALE] });
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([STALE]);
		expect(settled.at).toBeLessThan(WAIT_MS);
	});

	// Recurrence: #4785 verify F4 through the drop exit. After a clear, a
	// superseded receipt's drop must not end a deferred wait on the emptied
	// store; the answer for the new send does.
	it("does not end a deferred wait on a drop after a clear emptied the store", async () => {
		const { state, publish } = harness();
		const NEW: LSPDiagnostic = { ...STALE, message: "the answer for v2" };
		publish({ uri: URI, diagnostics: [FOUND], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, diagnostics: [], version: 1 });

		const { wait, settled } = startWait(state);
		clearDiagnosticsForPath(state, KEY);
		openDocumentRecords(state).documentVersions.set(KEY, 2);
		publish({ uri: URI, diagnostics: [STALE], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS + 50);
		publish({ uri: URI, diagnostics: [NEW], version: 2 });
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([NEW]);
		expect(settled.at).toBeLessThan(WAIT_MS);
	});
});

/**
 * #6013: a stored, fresh, versioned EMPTY answer settles the wait at arm.
 * typos (`seedFirstPush`) stores its versioned empty answer 1 ms after the
 * send, before the touch arms the wait; the early return required findings,
 * so every clean warm edit ran to typos' 1500 ms deadline (measured on the
 * real typos-lsp over json, css, C, TS, Python, YAML, shell and Rust).
 */
describe("#6013: a versioned empty answer stored before the wait settles it", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	function startWaitFrom(state: LSPClientState, minVersion: number) {
		const settled: { at?: number; outcome?: string } = {};
		const started = Date.now();
		const wait = clientWaitForDiagnostics(state, FILE, 1_500, {
			minVersion,
		}).then((outcome) => {
			settled.at = Date.now() - started;
			settled.outcome = outcome;
		});
		return { wait, settled };
	}

	// Recurrence: #6013, the typos shape on every warm edit.
	it("settles at arm on a seeded versioned empty publish for the sent version", async () => {
		const { state, publish } = harness({ serverId: "typos" });
		const baseline = state.evidence.diagnosticsVersionsByPath.get(KEY) ?? 0;
		publish({ uri: URI, diagnostics: [], version: 1 });

		const { wait, settled } = startWaitFrom(state, baseline);
		// The clock runs past the deadline, so the pre-fix wait reads 1500.
		await vi.advanceTimersByTimeAsync(1_500);
		await wait;

		expect(settled).toEqual({ at: 0, outcome: "answered" });
	});

	// Recurrence: the boundary of the rule. An unversioned empty publish
	// proves no version, so widening the early return to any empty answer
	// would settle on one computed for older bytes.
	it("does not settle at arm on an unversioned empty publish", async () => {
		const { state, publish } = harness();
		const baseline = state.evidence.diagnosticsVersionsByPath.get(KEY) ?? 0;
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);

		const { wait, settled } = startWaitFrom(state, baseline);
		await vi.advanceTimersByTimeAsync(1_500);
		await wait;

		expect(settled).toEqual({ at: 1_500, outcome: "answered" });
	});

	// Recurrence: review of #6021 (F1). A dependent's version does not move
	// when its dependency changes, so its stored versioned empty answer, computed
	// against the dependency's old bytes, is not the answer for the current
	// ones. A wait with no baseline (a debounced touch, `getDiagnostics`) read it
	// at arm and returned clean; master waited for the republish and read the
	// finding (clangd, gopls, fsharp, cue).
	it("does not settle a wait with no baseline on a stored versioned empty answer", async () => {
		const { state, publish } = harness();
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS);

		const { wait, settled } = startWait(state);
		await vi.advanceTimersByTimeAsync(300);
		publish({ uri: URI, diagnostics: [FOUND], version: 1 });
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([FOUND]);
		expect(settled.at).toBeGreaterThanOrEqual(300);
	});

	// Recurrence: review of #6021 (C3). An unversioned publication that replaced
	// a versioned one kept the earlier entry, so an unversioned empty answer
	// passed the version clause.
	it("does not settle at arm on an unversioned empty publish after a versioned one", async () => {
		const { state, publish } = harness();
		const baseline = state.evidence.diagnosticsVersionsByPath.get(KEY) ?? 0;
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);

		const { wait, settled } = startWaitFrom(state, baseline);
		await vi.advanceTimersByTimeAsync(1_500);
		await wait;

		expect(settled).toEqual({ at: 1_500, outcome: "answered" });
	});

	// Recurrence: #4782 holds for the new case too: a later receipt in the
	// quiet window outranks a stored versioned empty answer.
	it("defers a stored versioned empty answer to a later pending receipt", async () => {
		const { state, publish } = harness();
		const baseline = state.evidence.diagnosticsVersionsByPath.get(KEY) ?? 0;
		publish({ uri: URI, diagnostics: [], version: 1 });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, diagnostics: [FOUND], version: 1 });

		const { wait, settled } = startWaitFrom(state, baseline);
		await vi.advanceTimersByTimeAsync(1_500);
		await wait;

		expect(settled.outcome).toBe("answered");
		expect(settled.at).toBeGreaterThan(0);
		expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([FOUND]);
	});
});

// #6110: exercise every stored-push fallback after an unanswered pull.
describe("unanswered pulls require a finding unless pushes are complete (#6110)", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
	// #5775: capability alone cannot erase a withdrawal when no pull was asked.
	it.each(["no pull", "sibling pull", "cleared pull"] as const)(
		"keeps an empty push after %s (#5775)",
		async (prior) => {
			const { state, publish } = harness({
				workspaceDiagnosticsSupport: {
					advertised: true,
					mode: "pull",
					workspaceDiagnostics: false,
					diagnosticProviderKind: "documentDiagnosticProvider",
				},
			});
			if (prior !== "no pull") {
				const wait = clientWaitForDiagnostics(
					state,
					prior === "sibling pull" ? "/project/src/b.ts" : FILE,
					0,
				);
				await vi.advanceTimersByTimeAsync(WAIT_MS);
				await wait;
				if (prior === "cleared pull") clearDiagnosticsForPath(state, KEY);
			}
			publish({ uri: URI, version: 1, diagnostics: [] });
			await vi.advanceTimersByTimeAsync(QUIET_MS);
			expect(diagnosticsVersionForPath(state, KEY)).toBeGreaterThan(0);
		},
	);
	it.each(["timeout", "error", "skip"] as const)(
		"%s cannot borrow an empty push (#6110)",
		async (failure) => {
			vi.useFakeTimers();
			const { state, publish } = harness({
				workspaceDiagnosticsSupport: {
					advertised: true,
					mode: "pull",
					workspaceDiagnostics: false,
					diagnosticProviderKind: "documentDiagnosticProvider",
				},
			});
			state.connection.sendRequest = vi.fn(() =>
				failure === "timeout"
					? new Promise(() => {})
					: Promise.reject(
							Object.assign(new Error("internal"), { code: -32603 }),
						),
			) as never;
			publish({ uri: URI, version: 1, diagnostics: [] });
			await vi.advanceTimersByTimeAsync(QUIET_MS);
			const wait = clientWaitForDiagnostics(
				state,
				FILE,
				failure === "skip" ? 0 : WAIT_MS,
				{ minVersion: 0 },
			);
			await vi.advanceTimersByTimeAsync(WAIT_MS * 3);
			expect(await wait).toBe("deadline-expired");
		},
	);
	it.each(["python", "test-server", "refused"])(
		"keeps finding, complete-push and refused-pull answers for %s (#6110)",
		async (serverId) => {
			const { state, publish } = harness({
				serverId,
				workspaceDiagnosticsSupport: {
					advertised: true,
					mode: "pull",
					workspaceDiagnostics: false,
					diagnosticProviderKind: "documentDiagnosticProvider",
				},
			});
			if (serverId === "refused")
				state.connection.sendRequest = vi.fn(() =>
					Promise.reject(
						Object.assign(new Error("unsupported"), { code: -32601 }),
					),
				) as never;
			publish({
				uri: URI,
				version: 1,
				diagnostics: serverId === "test-server" ? [FOUND] : [],
			});
			await vi.advanceTimersByTimeAsync(500);
			const wait = clientWaitForDiagnostics(
				state,
				FILE,
				serverId === "refused" ? WAIT_MS : 0,
				{ minVersion: 0 },
			);
			await vi.advanceTimersByTimeAsync(WAIT_MS * 3);
			expect(await wait).toBe("answered");
		},
	);
	// #6110: the evidence rule must not merge a server's entire positive
	// publish just to read its counter (measured with 1000 findings).
	it("reads a positive push's version without enumerating its findings (#6110)", async () => {
		vi.useFakeTimers();
		const { state, publish } = harness({
			workspaceDiagnosticsSupport: {
				advertised: true,
				mode: "pull",
				workspaceDiagnostics: false,
				diagnosticProviderKind: "documentDiagnosticProvider",
			},
		});
		const unanswered = clientWaitForDiagnostics(state, FILE, 0);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await unanswered;
		publish({ uri: URI, version: 1, diagnostics: [FOUND] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		const stored = state.evidence.pushDiagnostics.get(KEY) as LSPDiagnostic[];
		const finding = stored[0];
		const readFinding = vi.fn(() => finding);
		Object.defineProperty(stored, "0", { get: readFinding });
		expect(diagnosticsVersionForPath(state, KEY)).toBeGreaterThan(0);
		expect(readFinding).not.toHaveBeenCalled();
	});
});

// #6094: a pull answer must not end the wait while a publish for the file sits
// in the quiet window. Measured on rust-analyzer 1.100.0: the publish with the
// error arrived, the empty pull ended the wait before it was stored (8 of 16
// edits). Real wait and publish handler; the pull reply is the only double.
describe("#6094: a pull answer waits for a pending publish", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	function pullHarness(items: LSPDiagnostic[]) {
		const harnessed = harness({
			workspaceDiagnosticsSupport: {
				advertised: true,
				mode: "pull",
				workspaceDiagnostics: false,
				diagnosticProviderKind: "static",
			},
		});
		vi.mocked(harnessed.state.connection.sendRequest).mockResolvedValue({
			kind: "full",
			items,
		});
		return harnessed;
	}
	// A wait that met a pending publish pays a second quiet window after the
	// store, as every push answer does. The first empty pull is held this long before it may end the wait
	// (FIRST_EMPTY_ANSWER_HOLD_MS); a publish just before the end of the hold
	// is still in its quiet window then.
	const HOLD_MS = 400;
	/** Start a wait; publish `diagnostics` shortly before the hold ends. */
	async function waitWithLatePublish(
		diagnostics: LSPDiagnostic[],
		version?: number,
	) {
		const { state, publish } = pullHarness([]);
		const started = startWait(state);
		await vi.advanceTimersByTimeAsync(HOLD_MS - 50);
		publish({
			uri: URI,
			diagnostics,
			...(version !== undefined && { version }),
		});
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await started.wait;
		return started.settled;
	}
	const HINT: LSPDiagnostic = {
		...STALE,
		severity: 4,
		message: "a pulled hint",
	};

	it("reads the pending error before an empty pull ends the wait", async () => {
		const settled = await waitWithLatePublish([FOUND]);

		expect(settled.read).toEqual([FOUND]);
		expect(settled.at).toBe(HOLD_MS - 50 + 2 * QUIET_MS);
	});

	// The same shape on the other pull answer: a pulled hint is not the pushed
	// error that is still on its way.
	it("reads the pending error before a found pull ends the wait", async () => {
		const { state, publish } = pullHarness([HINT]);
		publish({ uri: URI, diagnostics: [FOUND] });

		const { wait, settled } = startWait(state);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.read).toEqual([FOUND]);
		expect(settled.at).toBe(2 * QUIET_MS);
	});

	// Control: a clean edit with nothing pending is not delayed.
	it("ends the wait with the hold on an empty pull with no pending publish", async () => {
		const { state } = pullHarness([]);

		const { wait, settled } = startWait(state);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		await wait;

		expect(settled.at).toBe(HOLD_MS);
	});

	// Control: a pending empty publish reads clean, within the quiet window.
	it("reads clean after a pending empty publish", async () => {
		const settled = await waitWithLatePublish([]);

		expect(settled.read).toEqual([]);
		expect(settled.at).toBe(HOLD_MS - 50 + 2 * QUIET_MS);
	});

	// An empty publish about older text is dropped at store time and holds the
	// wait for no longer than its quiet window.
	it("ends the wait when an older version's empty publish is dropped", async () => {
		const settled = await waitWithLatePublish([], 0);

		expect(settled.at).toBe(HOLD_MS - 50 + QUIET_MS);
	});

	// A server that never stops publishing ends the wait at its deadline.
	it("ends at the deadline while a publish stays pending", async () => {
		const { state, publish } = pullHarness([]);
		publish({ uri: URI, diagnostics: [FOUND] });

		const { wait, settled } = startWait(state);
		for (let at = 0; at < WAIT_MS; at += QUIET_MS - 50) {
			await vi.advanceTimersByTimeAsync(QUIET_MS - 50);
			publish({ uri: URI, diagnostics: [FOUND] });
		}
		await wait;

		expect(settled.at).toBe(WAIT_MS);
	});
});
