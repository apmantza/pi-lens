/**
 * #6073: the cells of a pull registration that lands while a push wait is
 * armed. The wait enters the pull branch again and keeps its own deadline.
 *
 * Recurrence: csharp-ls 0.28.0 registers `textDocument/diagnostic` about 50 ms
 * after `initialize` and never publishes. The wait read the mode once, sent no
 * pull, and the first C# check of a session always ran out its budget.
 *
 * The REAL `clientWaitForDiagnostics` and `applyDynamicCapabilities` run over
 * `createMockState`; the JSON-RPC connection is the only double. The wire case
 * is in `integration.test.ts` ("a pull registered after the wait is armed").
 */
import { _evidenceStateForTests } from "../../../clients/lsp/diagnostic-evidence.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyDynamicCapabilities,
	clientWaitForDiagnostics,
	type LSPClientState,
} from "../../../clients/lsp/client.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { setAmbientAbortSignal } from "../../../clients/safe-spawn.js";
import { createMockState } from "./mock-client-state.js";

const FILE = "/project/Program.cs";
const BUDGET = 6_000;
/** The pull branch's first-answer hold (400 ms) can run past a pull that used
 *  the whole budget, on this path as on every pull server's; then a 0 ms timer. */
const LATEST = BUDGET + 401;
const FINDING = {
	range: {
		start: { line: 6, character: 16 },
		end: { line: 6, character: 30 },
	},
	message: "CS0029",
};

interface CancelToken {
	onCancellationRequested(listener: () => void): unknown;
}

/** Every entry into the wait reads the pull support. Past the deadline a re-entry
 *  sends nothing and sleeps on nothing, so a wait that enters again without end
 *  holds the thread and the runner could report no failure (review r3, F7). */
const MAX_SUPPORT_READS = 1_000;
function boundReentries(state: LSPClientState): void {
	let support = state.workspaceDiagnosticsSupport;
	let reads = 0;
	Object.defineProperty(state, "workspaceDiagnosticsSupport", {
		get: () => {
			reads += 1;
			if (reads > MAX_SUPPORT_READS) throw new Error("re-entered without end");
			return support;
		},
		set: (next: typeof support) => {
			support = next;
		},
	});
}

/** A state whose document pulls are answered by `answer`, in request order. */
function pullingState(
	answer: (n: number, token: CancelToken) => Promise<unknown>,
	serverId = "csharp",
) {
	const state = createMockState({ serverId });
	boundReentries(state);
	const pulls: string[] = [];
	state.connection.sendRequest = vi.fn(
		(method: string, _params: unknown, token: CancelToken) => {
			if (method !== "textDocument/diagnostic")
				return Promise.resolve(undefined);
			pulls.push(method);
			return answer(pulls.length, token);
		},
	) as unknown as typeof state.connection.sendRequest;
	return { state, pulls };
}

function register(state: LSPClientState, id = "pull"): void {
	state.dynamicRegistrations.set(id, { method: "textDocument/diagnostic" });
	applyDynamicCapabilities(state);
}

function unregister(state: LSPClientState, id = "pull"): void {
	state.dynamicRegistrations.delete(id);
	applyDynamicCapabilities(state);
}

/** What the publish handler does with a publish past its quiet window. */
function publish(state: LSPClientState): void {
	const key = normalizeMapKey(FILE);
	_evidenceStateForTests(state).pushDiagnostics.set(key, [FINDING as never]);
	_evidenceStateForTests(state).pushDiagnosticTimestamps.set(key, Date.now());
	_evidenceStateForTests(state).diagnosticsVersionsByPath.set(
		key,
		++_evidenceStateForTests(state).diagnosticsVersion,
	);
	state.diagnosticEmitter.emit("diagnostics", key);
}

/** A server that holds the pull until the client cancels it. */
const held = (_n: number, token: CancelToken) =>
	new Promise<unknown>((_resolve, reject) => {
		token.onCancellationRequested(() =>
			reject(Object.assign(new Error("cancelled"), { code: -32800 })),
		);
	});
const found = async () => ({ kind: "full", items: [FINDING] });
const clean = async () => ({ kind: "full", items: [] });

/** The wait's outcome and the fake-clock time it settled at. */
function track(wait: Promise<string>) {
	const startedAt = Date.now();
	const seen: { outcome?: string; atMs?: number } = {};
	const settle = (outcome: string): void => {
		seen.outcome = outcome;
		seen.atMs = Date.now() - startedAt;
	};
	void wait.then(settle, (error: unknown) => settle(String(error)));
	return seen;
}

describe("a pull registered under an armed push wait (#6073)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetDegradationLedger();
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		setAmbientAbortSignal(undefined);
		resetDegradationLedger();
		vi.useRealTimers();
	});

	it("pulls on the registration and answers with the finding", async () => {
		const { state, pulls } = pullingState(found);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(50);
		expect(pulls).toHaveLength(0);

		register(state);
		await vi.advanceTimersByTimeAsync(0);

		expect(seen).toEqual({ outcome: "answered", atMs: 50 });
		expect(pulls).toHaveLength(1);
		expect(state.diagnosticEmitter.eventNames()).toEqual([]);
	});

	// The rule for a cold empty answer stays the pull branch's: an empty pull
	// ends the wait once the client's first-answer hold (400 ms) has passed.
	it("takes an empty pull only after the pull branch's first-answer hold", async () => {
		const { state } = pullingState(clean);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(50);

		register(state);
		await vi.advanceTimersByTimeAsync(250);
		expect(seen.outcome).toBeUndefined();
		await vi.advanceTimersByTimeAsync(150);

		expect(seen).toEqual({ outcome: "answered", atMs: 450 });
	});

	it("never reads a server that stays loading as answered", async () => {
		const { state, pulls } = pullingState(clean);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		state.serverStatus = { quiescent: false, failed: false, revision: 1 };

		register(state);
		await vi.advanceTimersByTimeAsync(BUDGET);

		expect(seen).toEqual({ outcome: "deadline-expired", atMs: BUDGET });
		expect(pulls).toHaveLength(0);
	});

	it("a pull that never answers ends at the first deadline, recorded", async () => {
		const { state, pulls } = pullingState(held);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(1_000);

		register(state);
		await vi.advanceTimersByTimeAsync(BUDGET * 2);

		expect(seen.outcome).toBe("deadline-expired");
		expect(seen.atMs).toBeLessThanOrEqual(LATEST);
		expect(pulls).toHaveLength(1);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "lsp-pull-diagnostic-timeout",
			)?.count,
		).toBe(1);
	});

	it("a failed pull goes back to the push wait, and a later publish answers", async () => {
		const { state } = pullingState(async () => {
			throw Object.assign(new Error("internal"), { code: -32603 });
		});
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		register(state);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(seen.outcome).toBeUndefined();

		publish(state);
		await vi.advanceTimersByTimeAsync(150);

		expect(seen).toEqual({ outcome: "answered", atMs: 1_150 });
		expect(
			getDegradationSummary().some((g) => g.kind === "lsp-pull-failed"),
		).toBe(true);
	});

	it("a publish that lands while the pull hangs settles the wait at the deadline", async () => {
		const { state } = pullingState(held);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		register(state);
		await vi.advanceTimersByTimeAsync(100);
		publish(state);
		await vi.advanceTimersByTimeAsync(BUDGET * 2);

		expect(seen.outcome).toBe("answered");
		expect(seen.atMs).toBeLessThanOrEqual(LATEST);
	});

	it("a registration inside a publish's quiet window pulls once and settles once", async () => {
		const { state, pulls } = pullingState(found);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		publish(state);
		register(state);
		await vi.advanceTimersByTimeAsync(0);

		expect(seen).toEqual({ outcome: "answered", atMs: 0 });
		expect(pulls).toHaveLength(1);
	});

	it("a second registration of a pull server wakes nothing", async () => {
		const { state, pulls } = pullingState(held);
		const seen = track(clientWaitForDiagnostics(state, FILE, 1_000));
		register(state, "first");
		await vi.advanceTimersByTimeAsync(0);
		const woken = vi.fn();
		state.diagnosticEmitter.on("pull-registered", woken);

		register(state, "second");
		await vi.advanceTimersByTimeAsync(2_000);

		expect(woken).not.toHaveBeenCalled();
		expect(pulls).toHaveLength(1);
		expect(seen.outcome).toBe("deadline-expired");
	});

	it("an unregistration keeps the push wait, and a new registration wakes it at the same deadline", async () => {
		// `typescript` has no pull retry: one wake sends one pull.
		const { state, pulls } = pullingState(async (n, token) => {
			if (n === 1) throw Object.assign(new Error("internal"), { code: -32603 });
			return held(n, token);
		}, "typescript");
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		register(state);
		await vi.advanceTimersByTimeAsync(500);
		unregister(state);
		await vi.advanceTimersByTimeAsync(500);
		expect(pulls).toHaveLength(1);
		expect(seen.outcome).toBeUndefined();

		register(state);
		await vi.advanceTimersByTimeAsync(BUDGET * 2);

		expect(pulls).toHaveLength(2);
		expect(seen.outcome).toBe("deadline-expired");
		expect(seen.atMs).toBeLessThanOrEqual(LATEST);
	});

	// #5911 captured the ambient abort once, at the call's start; the re-entry
	// must carry it, because the hook has cleared the slot by then.
	it("the woken pull keeps the ambient abort captured when the wait began", async () => {
		const turn = new AbortController();
		const { state, pulls } = pullingState(held);
		setAmbientAbortSignal(turn.signal);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		setAmbientAbortSignal(undefined);
		register(state);
		await vi.advanceTimersByTimeAsync(100);
		expect(pulls).toHaveLength(1);

		turn.abort();
		await vi.advanceTimersByTimeAsync(0);

		expect(seen).toEqual({ outcome: "aborted", atMs: 100 });
	});

	// #6073 review r1 F1, the cells the touch cases in
	// `server-status-readiness-5487.test.ts` cannot place exactly: the readiness
	// changes while the wait holds a first pull that answered nothing.
	function loadingPassed(state: LSPClientState): void {
		state.serverStatus = { quiescent: true, failed: false, revision: 2 };
	}

	it("a server that keeps announcing loading after every answer ends at the first deadline", async () => {
		const { state, pulls } = pullingState(clean);
		register(state);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		// Revision 1 would be a first notice of "ready", which no loading precedes.
		for (let revision = 2; revision <= 60; revision++) {
			await vi.advanceTimersByTimeAsync(200);
			state.serverStatus = { quiescent: false, failed: false, revision };
		}

		expect(pulls.length).toBeGreaterThanOrEqual(2);
		expect(seen.outcome).toBe("deadline-expired");
		expect(seen.atMs).toBeLessThanOrEqual(LATEST);
	});

	it("a pull that left open that then fails still ends at the first deadline", async () => {
		let fail = (): void => undefined;
		const failThird = new Promise<void>((resolve) => {
			fail = resolve;
		});
		const { state, pulls } = pullingState(async (n) => {
			if (n === 1) return clean();
			// The hold's own pull runs out and stays open; the next ask waits
			// on it (#6162), and then it fails.
			await failThird;
			throw Object.assign(new Error("internal"), { code: -32603 });
		});
		register(state);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(100);
		loadingPassed(state);
		await vi.advanceTimersByTimeAsync(2_000);
		fail();
		await vi.advanceTimersByTimeAsync(BUDGET * 2);

		expect(pulls).toHaveLength(2);
		expect(seen).toEqual({ outcome: "deadline-expired", atMs: BUDGET });
	});

	it("a pull that failed before loading is asked again after it", async () => {
		const { state, pulls } = pullingState(async (n) => {
			// #6232: a bare -32802 defaults to retriggerRequest:true and is re-asked
			// inside the same pull; this case is a failure that waits for readiness.
			if (n === 1)
				throw Object.assign(new Error("cancel"), {
					code: -32802,
					data: { retriggerRequest: false },
				});
			return found();
		});
		register(state);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(100);
		loadingPassed(state);
		await vi.advanceTimersByTimeAsync(BUDGET);

		expect(pulls).toHaveLength(2);
		expect(seen).toEqual({ outcome: "answered", atMs: 400 });
	});

	// The hold sends a second pull for a row that expects one, paced by the
	// interval capped at half the remaining budget; the interval is read when the
	// module loads. #6077 F6: the retry waits for the announced readiness.
	it("a finding pulled during the hold answers once the announced load ends", async () => {
		vi.stubEnv("PI_LENS_LSP_PULL_RETRY_INTERVAL_MS", "50");
		vi.resetModules();
		const fresh =
			(await import("../../../clients/lsp/client.js")) as typeof import("../../../clients/lsp/client.js");
		const { state, pulls } = pullingState((n) => (n === 1 ? clean() : found()));
		register(state);
		const seen = track(fresh.clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(20);
		state.serverStatus = { quiescent: false, failed: false, revision: 1 };
		await vi.advanceTimersByTimeAsync(40);
		expect(pulls).toHaveLength(1);
		state.serverStatus = { quiescent: true, failed: false, revision: 2 };
		state.diagnosticEmitter.emit("server-status-changed");
		await vi.advanceTimersByTimeAsync(BUDGET);

		expect(pulls).toHaveLength(2);
		expect(seen).toEqual({ outcome: "answered", atMs: 60 });
	});

	// #6077: the hold sleep is capped at half the remaining 400 ms first-answer
	// budget (200 ms). An interval below the cap paces the retry; one above it
	// waits the cap, never the whole hold.
	it.each([199, 201])(
		"caps the hold sleep at half the remaining budget (%i ms interval)",
		async (interval) => {
			vi.stubEnv("PI_LENS_LSP_PULL_RETRY_INTERVAL_MS", String(interval));
			vi.resetModules();
			const fresh = await import("../../../clients/lsp/client.js");
			const ledger = await import("../../../clients/degradation-ledger.js");
			const { state, pulls } = pullingState((n) =>
				n === 1 ? clean() : found(),
			);
			register(state);
			const seen = track(fresh.clientWaitForDiagnostics(state, FILE, BUDGET));
			await vi.advanceTimersByTimeAsync(BUDGET);

			expect(pulls).toHaveLength(2);
			expect(seen).toEqual({
				outcome: "answered",
				atMs: Math.min(interval, 200),
			});
			expect(
				ledger
					.getDegradationSummary()
					.find((row) => row.kind === "lsp-pull-skipped-budget-exhausted"),
			).toBeUndefined();
		},
	);

	it("a dropped answer takes no stored finding with it", async () => {
		const { state } = pullingState((n, token) =>
			n === 1 ? clean() : held(n, token),
		);
		register(state);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(50);
		publish(state);
		loadingPassed(state);
		await vi.advanceTimersByTimeAsync(BUDGET * 2);

		expect(seen.outcome).toBeDefined();
		expect(state.evidence.pushDiagnostics.get(normalizeMapKey(FILE))).toEqual([
			FINDING,
		]);
	});

	// Recurrence (review r3, F7): nothing is stored after a failed pull, and the
	// hold went back to the readiness gate for that alone. Past the deadline the
	// pull is skipped and the hold is empty, so the re-entry never yielded and the
	// process froze.
	it("a failing pull of a ready server is not asked again by the hold", async () => {
		const { state, pulls } = pullingState(async () => {
			throw Object.assign(new Error("internal"), { code: -32603 });
		});
		register(state);
		loadingPassed(state);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(BUDGET - 1_000);
		expect(pulls).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(BUDGET);

		expect(seen.outcome).toBe("deadline-expired");
		expect(seen.atMs).toBeLessThanOrEqual(LATEST);
	});

	// Recurrence: a record for a file this client never heard an answer about,
	// which no clear or close of an open document removes.
	it("an unchanged report about an unknown related file leaves no record", async () => {
		const { state } = pullingState(async () => ({
			...(await found()),
			relatedDocuments: {
				"file:///project/Unknown.cs": { kind: "unchanged", resultId: "r" },
			},
		}));
		register(state);

		expect(await clientWaitForDiagnostics(state, FILE, BUDGET)).toBe(
			"answered",
		);

		const known = [normalizeMapKey(FILE)];
		expect([...state.evidence.documentPullDiagnosticTimestamps.keys()]).toEqual(
			known,
		);
	});

	it("the wait on an open pull keeps the ambient abort captured at the start", async () => {
		const turn = new AbortController();
		const { state, pulls } = pullingState((n, token) =>
			n === 1 ? clean() : held(n, token),
		);
		register(state);
		setAmbientAbortSignal(turn.signal);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		setAmbientAbortSignal(undefined);
		await vi.advanceTimersByTimeAsync(100);
		loadingPassed(state);
		await vi.advanceTimersByTimeAsync(300);
		// The later ask joins the request still open (#6162).
		expect(pulls).toHaveLength(2);

		turn.abort();
		await vi.advanceTimersByTimeAsync(0);

		expect(seen).toEqual({ outcome: "aborted", atMs: 400 });
	});

	it("an abort, a race cancel and a death during the woken pull keep their own names", async () => {
		const abort = new AbortController();
		const aborted = pullingState(held);
		const abortSeen = track(
			clientWaitForDiagnostics(aborted.state, FILE, BUDGET, {
				abortSignal: abort.signal,
			}),
		);
		const cancel = new AbortController();
		const cancelled = pullingState(held);
		const cancelSeen = track(
			clientWaitForDiagnostics(cancelled.state, FILE, BUDGET, {
				abortSignal: undefined,
				cancelSignal: cancel.signal,
			}),
		);
		const died = pullingState(held);
		const diedSeen = track(
			clientWaitForDiagnostics(died.state, FILE, BUDGET, {
				abortSignal: undefined,
			}),
		);
		for (const { state } of [aborted, cancelled, died]) register(state);
		await vi.advanceTimersByTimeAsync(100);

		abort.abort();
		cancel.abort();
		died.state.isConnected = false;
		await vi.advanceTimersByTimeAsync(BUDGET * 2);

		expect(abortSeen).toEqual({ outcome: "aborted", atMs: 100 });
		expect(cancelSeen.outcome).toBe("cancelled");
		expect(diedSeen.outcome).toBe("client-died");
	});

	it("holds the FIRST empty answer of a client for the first-answer window", async () => {
		const { state } = pullingState(clean);
		register(state);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(250);
		expect(seen.outcome).toBeUndefined();
		await vi.advanceTimersByTimeAsync(150);
		expect(seen).toEqual({ outcome: "answered", atMs: 400 });
	});

	it("later empty answers keep the row's own hold", async () => {
		const { state } = pullingState(clean);
		register(state);
		const first = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(400);
		expect(first).toEqual({ outcome: "answered", atMs: 400 });
		const second = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(249);
		expect(second.outcome).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		expect(second).toEqual({ outcome: "answered", atMs: 250 });
	});

	it("PI_LENS_LSP_FIRST_ANSWER_HOLD_MS overrides the window", async () => {
		vi.stubEnv("PI_LENS_LSP_FIRST_ANSWER_HOLD_MS", "700");
		vi.resetModules();
		const fresh = await import("../../../clients/lsp/client.js");
		const { state } = pullingState(clean);
		register(state);
		const seen = track(fresh.clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(400);
		expect(seen.outcome).toBeUndefined();
		await vi.advanceTimersByTimeAsync(300);
		expect(seen).toEqual({ outcome: "answered", atMs: 700 });
	});

	it("dispatches a real second pull inside the hold for an expectSemanticSecondPush row", async () => {
		const { state, pulls } = pullingState((n, token) =>
			n === 1 ? clean() : held(n, token),
		);
		register(state);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(200);
		expect(pulls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(200);
		expect(seen).toEqual({ outcome: "answered", atMs: 400 });
		expect(pulls).toHaveLength(2);
	});

	it("sends no second pull for a false row", async () => {
		const { state, pulls } = pullingState(clean, "rust");
		register(state);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(BUDGET);
		expect(seen).toEqual({ outcome: "answered", atMs: 400 });
		expect(pulls).toHaveLength(1);
	});

	it("sends the semantic retry at most once inside the hold", async () => {
		const { state, pulls } = pullingState(clean);
		register(state);
		const seen = track(clientWaitForDiagnostics(state, FILE, BUDGET));
		await vi.advanceTimersByTimeAsync(BUDGET);
		expect(pulls).toHaveLength(2);
		expect(seen).toEqual({ outcome: "answered", atMs: 400 });
	});

	it("keeps the first-answer hold and its retry inside the caller timeout", async () => {
		let resolveFirst!: (value: unknown) => void;
		const firstAnswer = new Promise((resolve) => {
			resolveFirst = resolve;
		});
		const pullTimes: number[] = [];
		let startedAt = 0;
		const { state, pulls } = pullingState((n, token) => {
			pullTimes.push(Date.now() - startedAt);
			if (n === 1) return firstAnswer;
			return held(n, token);
		});
		register(state);
		startedAt = Date.now();
		const seen = track(clientWaitForDiagnostics(state, FILE, 300));
		await vi.advanceTimersByTimeAsync(200);
		resolveFirst({ kind: "full", items: [] });
		await vi.advanceTimersByTimeAsync(1_000);

		expect(seen).toEqual({ outcome: "answered", atMs: 300 });
		expect(pulls).toHaveLength(2);
		expect(pullTimes[1]).toBeLessThanOrEqual(300);
	});
});
