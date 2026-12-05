/**
 * #5895 r7 (state-table row 5): a client shut down or killed mid-wait settles
 * its pending push waits at once.
 *
 * Recurrence: the round-6 cancel handles closed the race cuts (#707 sync win,
 * R8 aux grace), but `clientShutdownOnce` still left a pending push wait's
 * clamped deadline timer armed after `removeAllListeners()`: the wait had no
 * exit left but its own deadline, so a touch's awaiters hung for the whole
 * budget (up to 24.8 days at the 30-day value) and the referenced timer kept a
 * one-shot process alive. Before #5895 an over-ceiling budget armed as 1 ms and
 * died; the clamp is what makes the shape live at the ceiling.
 *
 * Production chain: the REAL `clientWaitForDiagnostics` push phase and the REAL
 * `clientShutdown` fast teardown over `createMockState`; the JSON-RPC connection
 * and child process are the only doubles (the same shape
 * `shutdown-wedged-connection.test.ts` uses for pid 0). The wait must settle
 * `"cancelled"` — the existing teardown outcome, never a timeout, no
 * budget-exhaustion record — and its deadline must be off the clock when the
 * teardown returns.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clientShutdown,
	clientWaitForDiagnostics,
	type LSPClientState,
} from "../../../clients/lsp/client.js";
import { createMockState } from "./mock-client-state.js";

const FILE = "/project/src/a.ts";
const CEILING = 2_147_483_647;

/** A state whose kill path is inert: pid 0 never reaches a real signal. */
function killableState(): LSPClientState {
	return createMockState({
		lspProcess: {
			pid: 0,
			process: {
				killed: false,
				exitCode: null,
				signalCode: null,
				kill: vi.fn(() => true),
				unref: vi.fn(),
				once: vi.fn(),
				off: vi.fn(),
			},
		} as unknown as LSPClientState["lspProcess"],
	});
}

describe("#5895 r7: a shutdown settles the push waits it leaves pending", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("clientShutdown mid-wait settles the wait cancelled and clears its clamped deadline", async () => {
		const state = killableState();
		// Manual global swaps, never a vi.spyOn created under the fake clock: a
		// spy's restore target would be the fake clock, and a later
		// `vi.restoreAllMocks()` re-applies it as a dead clock (the G7 shape the
		// round-6 cancel cases walked into). The swaps restore the real clock
		// BEFORE `vi.useRealTimers()`, in the order the round-5 state table
		// prescribes.
		const realSetTimeout = globalThis.setTimeout;
		const realClearTimeout = globalThis.clearTimeout;
		const armed = new Map<unknown, number>();
		const cleared = new Set<unknown>();
		vi.useFakeTimers();
		const fakeSetTimeout = globalThis.setTimeout;
		const fakeClearTimeout = globalThis.clearTimeout;
		globalThis.setTimeout = ((handler: () => void, ms?: number) => {
			const timer = fakeSetTimeout(handler, ms);
			armed.set(timer, Number(ms));
			return timer;
		}) as unknown as typeof setTimeout;
		globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
			if (timer) cleared.add(timer);
			return fakeClearTimeout(timer);
		}) as unknown as typeof clearTimeout;
		let outcome: "answered" | "deadline-expired" | "cancelled" | undefined;
		try {
			const wait = clientWaitForDiagnostics(state, FILE, CEILING).then((o) => {
				outcome = o;
				return o;
			});
			// The wait armed its deadline at the clamp ceiling, with both of its
			// listeners live.
			const ceilingTimers = [...armed.entries()].filter(
				([, ms]) => ms === CEILING,
			);
			expect(ceilingTimers).toHaveLength(1);
			expect(state.diagnosticEmitter.eventNames()).toEqual([
				"diagnostics",
				"pending-receipt-dropped",
			]);
			// The kill lands mid-wait; the fast teardown runs to completion.
			await clientShutdown(state, { fast: true });
			// The wait settled the teardown outcome, not a timeout — at once,
			// without the deadline ever firing. Await the recorded promise first:
			// the settle resolves on a microtask after the teardown returns.
			await expect(wait).resolves.toBe("cancelled");
			expect(outcome).toBe("cancelled");
			expect(cleared.has(ceilingTimers[0]![0])).toBe(true);
			const liveCeiling = [...armed.entries()].filter(
				([timer, ms]) => ms === CEILING && !cleared.has(timer),
			);
			expect(liveCeiling).toHaveLength(0);
			expect(state.diagnosticEmitter.eventNames()).toEqual([]);
		} finally {
			for (const timer of armed.keys()) {
				fakeClearTimeout(timer as Parameters<typeof fakeClearTimeout>[0]);
			}
			globalThis.setTimeout = realSetTimeout;
			globalThis.clearTimeout = realClearTimeout;
			vi.useRealTimers();
		}
	});

	// #5895 r8 (state-table row 5, the reverse interleave): a push wait armed
	// AFTER the client died. `disposeClientConnection` is latched, so the r7
	// cancel walk never runs again — before the arm-time guard the wait had no
	// exit left but its own clamped deadline: up to 24.8 days holding the
	// touch's awaiters and a referenced timer, the G8 loser shape on the
	// reverse interleave.
	it("a wait armed after the client died settles cancelled at once", async () => {
		const state = killableState();
		// Same manual-swap discipline as the mid-wait case above (G7).
		const realSetTimeout = globalThis.setTimeout;
		const realClearTimeout = globalThis.clearTimeout;
		const armed = new Map<unknown, number>();
		vi.useFakeTimers();
		const fakeSetTimeout = globalThis.setTimeout;
		const fakeClearTimeout = globalThis.clearTimeout;
		globalThis.setTimeout = ((handler: () => void, ms?: number) => {
			const timer = fakeSetTimeout(handler, ms);
			armed.set(timer, Number(ms));
			return timer;
		}) as unknown as typeof setTimeout;
		globalThis.clearTimeout =
			fakeClearTimeout as unknown as typeof clearTimeout;
		try {
			// Die first: the fast teardown runs to completion, disposing the
			// connection so the r7 cancel walk is latched off.
			await clientShutdown(state, { fast: true });
			// Arm on the dead client.
			const wait = clientWaitForDiagnostics(state, FILE, CEILING);
			// The wait settles at once — cancelled, never its own deadline.
			await expect(wait).resolves.toBe("cancelled");
			// Nothing registered: no cancel handle, no listener, no deadline.
			expect(state.pendingPushWaits.size).toBe(0);
			expect(state.diagnosticEmitter.eventNames()).toEqual([]);
			expect([...armed.values()].filter((ms) => ms === CEILING)).toHaveLength(
				0,
			);
		} finally {
			for (const timer of armed.keys()) {
				fakeClearTimeout(timer as Parameters<typeof fakeClearTimeout>[0]);
			}
			globalThis.setTimeout = realSetTimeout;
			globalThis.clearTimeout = realClearTimeout;
			vi.useRealTimers();
		}
	});
});
