// flake-shape: in-process-mock — the handler under test runs over a real client state and the real publish handler; only the transport is a double, and the wire-level case (a real child process, the verdict through `LSPService.touchFile`) is in refresh-and-sync-kind.test.ts
/**
 * #6012: what a `workspace/diagnostic/refresh` may touch, per state the
 * handler meets.
 *
 * Recurrence this guards: rust-analyzer publishes its cargo-check errors by a
 * versioned push and sends the refresh a few milliseconds later; the handler
 * cleared push state for every open document, so a borrow error read
 * `✓ Rust clean`. A refresh says "re-pull"; the publish path alone owns push
 * state. The cases read the per-path state the handler leaves, through the real
 * publish handler.
 */
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clientWaitForDiagnostics,
	diagnosticsVersionForPath,
	handleNotifyChange,
	handleNotifyOpen,
	setupIncomingHandlers,
	type LSPClientState,
} from "../../../clients/lsp/client.js";
import { readStoredAnswer } from "../../../clients/lsp/diagnostic-evidence.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { installBusSinkReader } from "../../support/bus-sink-reader.js";
import { gatedPromise } from "../../support/fault-injection.js";
import { createMockState } from "./mock-client-state.js";

const TEST_FILE = "/project/app.ts";
const TEST_KEY = normalizeMapKey(TEST_FILE);
const URI = pathToFileURL(TEST_FILE).href;

const finding = (message: string) =>
	({
		message,
		severity: 1,
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		},
	}) as const;

type Publish = (params: {
	uri: string;
	diagnostics: unknown[];
	version?: number;
}) => void;

// JSON-RPC's last overload omits the method; the registered calls have both arguments.
function handler<T>(calls: unknown[][], method: string): T {
	const callback = calls.find(([name]) => name === method)?.[1];
	if (typeof callback !== "function")
		throw new Error(`${method} handler missing`);
	return callback as T;
}

function wire(mode: "pull" | "push-only", serverId = "test-server") {
	const state = createMockState({
		serverId,
		workspaceDiagnosticsSupport: {
			advertised: mode === "pull",
			mode,
			workspaceDiagnostics: false,
			diagnosticProviderKind:
				mode === "pull" ? "documentDiagnosticProvider" : "none",
		},
	});
	state.openDocuments.add(TEST_KEY);
	state.openDocumentUris?.set(TEST_KEY, URI);
	state.documentVersions.set(TEST_KEY, 3);
	setupIncomingHandlers(state, {});
	const notices = vi.mocked(state.connection.onNotification).mock.calls;
	const requests = vi.mocked(state.connection.onRequest).mock.calls;
	const announce = handler<
		(params: { quiescent: boolean; health?: string }) => void
	>(notices, "experimental/serverStatus");
	const unregister = handler<
		(params: { unregisterations: { id: string }[] }) => Promise<unknown>
	>(requests, "client/unregisterCapability");
	return {
		state,
		send: vi.mocked(state.connection.sendRequest),
		publish: handler<Publish>(notices, "textDocument/publishDiagnostics"),
		refresh: handler<() => Promise<unknown>>(
			requests,
			"workspace/diagnostic/refresh",
		),
		announce,
		loading: () => announce({ quiescent: false }),
		addSource(identifier: string) {
			state.dynamicRegistrations.set(identifier, {
				method: "textDocument/diagnostic",
				identifier,
			});
		},
		retire: (id: string) => unregister({ unregisterations: [{ id }] }),
	};
}

async function seedPreviousVersion(state: LSPClientState, publish: Publish) {
	state.documentVersions.set(TEST_KEY, 2);
	publish({ uri: URI, version: 2, diagnostics: [] });
	await vi.advanceTimersByTimeAsync(500);
	state.documentVersions.set(TEST_KEY, 3);
}

afterEach(() => {
	vi.useRealTimers();
});

describe("replacement pull evidence (#6114)", () => {
	const clean = { kind: "full", items: [] };
	beforeEach(() => {
		vi.useFakeTimers();
	});

	it.each([{}, { pullOnly: true }])(
		"accepts a refresh queued before the wait but sent after it: %j (#6114)",
		async (options) => {
			const { state, send, refresh, publish } = wire("pull");
			if (options.pullOnly) await seedPreviousVersion(state, publish);
			const first = gatedPromise<unknown>();
			send.mockReturnValueOnce(first.promise).mockResolvedValueOnce(clean);
			await refresh();
			const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
				minVersion: 0,
				...options,
			});
			expect(send).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(0);
			expect(send).toHaveBeenCalledTimes(2);
			first.resolve(clean);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(state.pendingPushWaits.size).toBe(0);
			expect(await wait).toBe("answered");
		},
	);

	it("arms after the stale reply's hold and drains the finding (PullScheduleWitness, #6114)", async () => {
		const { state, send, refresh, publish } = wire("pull");
		const stale = gatedPromise<unknown>();
		const replacement = gatedPromise<unknown>();
		send
			.mockReturnValueOnce(stale.promise)
			.mockReturnValueOnce(replacement.promise);
		const start = Date.now();
		const at = (ms: number) =>
			vi.advanceTimersByTimeAsync(start + ms - Date.now());
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
			pullOnly: true,
		});
		await at(30);
		await refresh();
		await at(100);
		stale.resolve(clean);
		await at(170);
		replacement.resolve(clean);
		await at(300);
		publish({ uri: URI, version: 3, diagnostics: [finding("late")] });
		await at(349);
		expect(state.pendingPushWaits.size).toBe(0);
		await at(350);
		expect(state.pendingPushWaits.size).toBe(1);
		expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(true);
		await at(450);
		expect(state.evidence.pushDiagnostics.get(TEST_KEY)).toEqual([
			finding("late"),
		]);
		await at(599);
		expect(state.pendingPushWaits.size).toBe(1);
		await at(600);
		expect(state.pendingPushWaits.size).toBe(0);
		expect(await wait).toBe("answered");
	});

	it.each([false, true])(
		"a second wait answers after the listener arms only without a pending publish (pending %s, #6114)",
		async (pending) => {
			const { state, send, publish } = wire("pull");
			const later = gatedPromise<unknown>();
			send
				.mockResolvedValueOnce(clean)
				.mockResolvedValueOnce(clean)
				.mockReturnValueOnce(later.promise);
			const check = (ms = 5_000) =>
				clientWaitForDiagnostics(state, TEST_FILE, ms);
			const seed = check();
			await vi.advanceTimersByTimeAsync(500);
			expect(await seed).toBe("answered");
			const first = check(300);
			const second = check();
			await vi.advanceTimersByTimeAsync(500);
			expect(state.pendingPushWaits.size).toBe(1);
			if (pending)
				publish({ uri: URI, version: 3, diagnostics: [finding("late")] });
			later.resolve(clean);
			// The 250 ms hold plus the 300 ms push wait ends before the publish stores.
			await vi.advanceTimersByTimeAsync(49);
			expect(state.pendingPushWaits.size).toBe(pending ? 1 : 0);
			await vi.advanceTimersByTimeAsync(1);
			expect(state.pendingPushWaits.size).toBe(0);
			expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(pending);
			expect(await first).toBe(pending ? "deadline-expired" : "answered");
			await vi.advanceTimersByTimeAsync(450);
			expect(await second).toBe("answered");
			if (pending)
				expect(state.evidence.pushDiagnostics.get(TEST_KEY)).toEqual([
					finding("late"),
				]);
		},
	);

	// #6114: the foreground pull is held while a refresh answers the open file.
	// The named source is the difference between a whole answer and a slice.
	it.each([
		["both sources answer", true, undefined],
		["one source fails", false, undefined],
		["one fails after a versioned publish", false, undefined],
		["one fails after an unversioned publish", false, undefined],
		// #6110: a partial empty publish cannot supply the missing pull.
		["one fails before a new empty publish", false, []],
		["one fails before a new finding", true, [finding("late")]],
	] as const)("a refresh when %s (#6114)", async (order, answered, later) => {
		const { state, send, refresh, publish, addSource } = wire("pull");
		if (
			order === "one fails after a versioned publish" ||
			order === "one fails after an unversioned publish"
		) {
			publish({
				uri: URI,
				...(order === "one fails after a versioned publish" && { version: 3 }),
				diagnostics: [],
			});
			await vi.advanceTimersByTimeAsync(500);
			expect(diagnosticsVersionForPath(state, TEST_KEY)).toBeGreaterThan(0);
		}
		addSource("semantic");
		send
			.mockResolvedValueOnce(clean)
			.mockResolvedValueOnce(clean)
			.mockResolvedValueOnce(clean);
		if (order === "both sources answer") send.mockResolvedValueOnce(clean);
		else send.mockRejectedValueOnce(new Error("no semantic answer"));
		const minVersion = state.evidence.diagnosticsVersion;
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
			minVersion,
		});
		await refresh();
		await vi.advanceTimersByTimeAsync(500);
		if (later) {
			const before = vi.getTimerCount();
			publish({ uri: URI, version: 3, diagnostics: [...later] });
			// At store, only an admissible answer starts the wait's quiet timer.
			await vi.advanceTimersByTimeAsync(150);
			expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(false);
			expect(vi.getTimerCount() - before).toBe(answered ? 1 : 0);
		}
		await vi.advanceTimersByTimeAsync(later ? 350 : 500);
		if (later)
			expect(state.evidence.pushDiagnostics.get(TEST_KEY)).toEqual(later);
		expect(send).toHaveBeenCalledTimes(4);
		// The service also reads this stamp after an unanswered wait.
		expect(diagnosticsVersionForPath(state, TEST_KEY) > minVersion).toBe(
			answered,
		);
		expect(state.pendingPushWaits.size).toBe(answered ? 0 : 1);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await wait).toBe(answered ? "answered" : "deadline-expired");
	});

	// A malformed related report used to fail after its primary had already
	// helped certify clean. Only a valid sibling's own finding can stand.
	it.each(["alone", "first", "last", "with finding"])(
		"rejects a malformed replacement reply %s (#6114)",
		async (order) => {
			const { state, send, refresh, addSource } = wire("pull");
			const named = order !== "alone";
			if (named) addSource("semantic");
			send.mockResolvedValue(clean);
			const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
				pullOnly: true,
			});
			await vi.advanceTimersByTimeAsync(50);
			const baseline = state.evidence.diagnosticsVersion;
			const invalid = {
				...clean,
				resultId: "invalid",
				relatedDocuments: {
					"file:///project/other.ts": {
						kind: "full",
						items: [{ ...finding("bad"), message: 7 }],
					},
				},
			};
			const items = order === "with finding" ? [finding("sibling")] : [];
			const last = gatedPromise<unknown>();
			send.mockResolvedValueOnce(order === "last" ? clean : invalid);
			if (named) send.mockReturnValueOnce(last.promise);
			await refresh();
			await vi.advanceTimersByTimeAsync(0);
			if (named) last.resolve(order === "last" ? invalid : { ...clean, items });
			await vi.advanceTimersByTimeAsync(200);
			expect(state.pullFailureHistory).toHaveLength(1);
			expect(await wait).toBe(items.length ? "answered" : "deadline-expired");
			expect(diagnosticsVersionForPath(state, TEST_KEY) > baseline).toBe(
				items.length > 0,
			);
			expect([...state.evidence.pullResultIds.values()]).not.toContain(
				"invalid",
			);
			expect(state.evidence.documentPullDiagnostics.get(TEST_KEY)).toEqual(
				named ? items : undefined,
			);
		},
	);

	it("retiring an empty source keeps a complete replacement answer (#6114)", async () => {
		const { state, send, refresh, addSource, retire } = wire("pull");
		addSource("semantic");
		send.mockResolvedValue(clean);
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
			pullOnly: true,
		});
		await vi.advanceTimersByTimeAsync(50);
		await refresh();
		await vi.advanceTimersByTimeAsync(50);
		expect(send).toHaveBeenCalledTimes(4);
		await retire("semantic");
		await vi.advanceTimersByTimeAsync(500);
		expect(await wait).toBe("answered");
	});

	// A surviving finding can stand alone, but clean needs the original union date.
	it.each([
		["empty", true, "finding"],
		["finding", true, "finding"],
		["finding", false, "finding"],
		["empty", true, "empty"],
		["finding", true, "empty"],
		["finding", false, "empty"],
	] as const)(
		"retiring a %s source preserves the answer date (replacement %s, survivor %s, #6114)",
		async (retired, renewed, survivor) => {
			const { state, send, addSource, retire } = wire("pull");
			addSource("semantic");
			const full = (items: unknown[]) => ({
				kind: "full",
				resultId: "seed",
				items,
			});
			const kept = survivor === "finding" ? [finding("survives")] : [];
			const removed = full(retired === "finding" ? [finding("retires")] : []);
			send.mockResolvedValueOnce(full(kept)).mockResolvedValueOnce(removed);
			const check = () =>
				clientWaitForDiagnostics(state, TEST_FILE, 5_000, { pullOnly: true });
			const seed = check();
			await vi.advanceTimersByTimeAsync(500);
			expect(await seed).toBe("answered");
			send.mockRejectedValue(new Error("foreground failed"));
			const first = check();
			await vi.advanceTimersByTimeAsync(50);
			send
				.mockResolvedValueOnce({ kind: "unchanged", resultId: "seed" })
				.mockResolvedValueOnce(removed);
			const replacement = renewed ? check() : undefined;
			await vi.advanceTimersByTimeAsync(50);
			await retire("semantic");
			await vi.advanceTimersByTimeAsync(5_000);
			expect(state.evidence.documentPullDiagnostics.get(TEST_KEY)).toEqual(
				kept,
			);
			if (replacement) expect(await replacement).toBe("answered");
			expect(await first).toBe(renewed ? "answered" : "deadline-expired");
		},
	);

	it("a refreshed finding answers a pull-only wait even if a sibling fails (#6114)", async () => {
		const { state, send, refresh, publish, addSource } = wire("pull");
		addSource("semantic");
		addSource("syntax");
		send.mockResolvedValue(clean);
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
			pullOnly: true,
		});
		send
			.mockResolvedValueOnce({ kind: "full", items: [finding("error")] })
			.mockRejectedValueOnce(new Error("no semantic answer"));
		const settled = vi.fn();
		void wait.then(settled);
		await refresh();
		await vi.advanceTimersByTimeAsync(249);
		publish({ uri: URI, version: 3, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(2);
		expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(true);
		expect(state.evidence.documentPullDiagnostics.get(TEST_KEY)).toEqual([
			finding("error"),
		]);
		expect(settled).toHaveBeenCalledWith("answered");
	});

	// Neither loading nor a later incomplete fan-out erases a confirmed finding.
	it.each([
		["unchanged", "ready"],
		["full", "ready"],
		["unchanged", "loading"],
		["full", "loading"],
		["unchanged", "partial"],
		["full", "partial"],
	] as const)(
		"a complete round renews an inherited finding when %s arrives last (then %s, #6114)",
		async (last, next) => {
			const { state, send, loading, addSource } = wire("pull");
			addSource("semantic");
			const findings = [finding("inherited")];
			const unchanged = { kind: "unchanged", resultId: "found" };
			const check = () =>
				clientWaitForDiagnostics(state, TEST_FILE, 5_000, { pullOnly: true });
			send.mockResolvedValueOnce(clean).mockResolvedValueOnce({
				kind: "full",
				resultId: "found",
				items: findings,
			});
			const seed = check();
			await vi.advanceTimersByTimeAsync(500);
			expect(await seed).toBe("answered");
			const baseline = diagnosticsVersionForPath(state, TEST_KEY);

			send.mockRejectedValue(new Error("no reply for the first wait"));
			const first = check();
			await vi.advanceTimersByTimeAsync(50);
			const reply = gatedPromise<unknown>();
			if (last === "full")
				send
					.mockReturnValueOnce(reply.promise)
					.mockResolvedValueOnce(unchanged);
			else send.mockResolvedValueOnce(clean).mockReturnValueOnce(reply.promise);
			const second = check();
			await vi.advanceTimersByTimeAsync(50);
			reply.resolve(last === "full" ? clean : unchanged);
			await vi.advanceTimersByTimeAsync(0);
			expect(await second).toBe("answered");
			if (next === "loading") loading();
			if (next === "partial") {
				// Bare rebuilds the union. Semantic fails: the finding stands for
				// the first waiter, but is not newer than the third one's baseline.
				send.mockResolvedValueOnce(clean);
				const third = check();
				await vi.advanceTimersByTimeAsync(250);
				expect(await third).toBe("deadline-expired");
			}
			await vi.advanceTimersByTimeAsync(500);
			expect(state.evidence.documentPullDiagnostics.get(TEST_KEY)).toEqual(
				findings,
			);
			expect(diagnosticsVersionForPath(state, TEST_KEY)).toBeGreaterThan(
				baseline,
			);
			expect(await first).toBe("answered");
		},
	);

	// A pushed finding keeps the general readiness gate open, not the empty pull.
	it("a replacement empty pull cannot borrow a push finding's readiness (#6114)", async () => {
		const { state, publish, send, loading } = wire("pull");
		publish({ uri: URI, version: 3, diagnostics: [finding("push only")] });
		await vi.advanceTimersByTimeAsync(500);
		send.mockRejectedValue(new Error("foreground failed"));
		const check = () =>
			clientWaitForDiagnostics(state, TEST_FILE, 1_000, {
				minVersion: 1,
				pullOnly: true,
			});
		const first = check();
		await vi.advanceTimersByTimeAsync(50);
		send.mockResolvedValueOnce(clean);
		const second = check();
		await vi.advanceTimersByTimeAsync(50);
		loading();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await first).toBe("deadline-expired");
		expect(await second).toBe("deadline-expired");
	});

	it("unchanged without any previous answer is not clean (#6114)", async () => {
		const { state, send } = wire("pull");
		send.mockResolvedValue({
			kind: "unchanged",
			resultId: "missing",
		});
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
			pullOnly: true,
		});
		await vi.advanceTimersByTimeAsync(500);
		expect(await wait).toBe("deadline-expired");
	});

	it("a push cannot finish a partial pull-only wait (#6114)", async () => {
		const { state, send, publish, addSource } = wire("pull");
		addSource("semantic");
		send.mockResolvedValueOnce(clean).mockResolvedValueOnce(clean);
		const check = () =>
			clientWaitForDiagnostics(state, TEST_FILE, 5_000, { pullOnly: true });
		const seed = check();
		await vi.advanceTimersByTimeAsync(500);
		expect(await seed).toBe("answered");
		send
			.mockResolvedValueOnce(clean)
			.mockRejectedValueOnce(new Error("no semantic answer"));
		const wait = check();
		publish({ uri: URI, version: 3, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(500);
		expect(state.evidence.pushDiagnostics.get(TEST_KEY)).toEqual([]);
		expect(await wait).toBe("deadline-expired");
	});

	it.each([
		["stored", {}, 5_000, "answered", [finding("late")]],
		["stored", { pullOnly: true }, 5_000, "answered", [finding("late")]],
		["superseded", { pullOnly: true }, 5_000, "answered", []],
		// A receipt at 249 ms is pending at 300 and stored at 399. An ordinary
		// wait can take that push, even if the replacement has since gone away.
		["deadline", {}, 300, "deadline-expired", undefined],
		["deadline", { pullOnly: true }, 300, "deadline-expired", undefined],
		["stored at deadline", {}, 450, "answered", [finding("late")]],
		["withdrawn pull", {}, 5_000, "answered", [finding("late")]],
		// #6290 CR3 (V2): the two pull-only rows below store only a push
		// finding while the pull answer is deferred. At the deadline the
		// stored-answer check must still refuse push evidence for a pull-only
		// wait; skipping that refusal at the deadline reads both "answered".
		[
			"loading",
			{ pullOnly: true },
			5_000,
			"deadline-expired",
			[finding("late")],
		],
		[
			"withdrawn pull",
			{ pullOnly: true },
			5_000,
			"deadline-expired",
			[finding("late")],
		],
	] as const)(
		"a replacement clean answer waits for a pending finding: %s, %j (#6114)",
		async (receipt, options, budget, outcome, pushedAtSettle) => {
			const { state, send, refresh, publish, loading } = wire("pull");
			if (receipt === "superseded") await seedPreviousVersion(state, publish);
			send.mockResolvedValue(clean);
			const wait = clientWaitForDiagnostics(state, TEST_FILE, budget, {
				minVersion: 0,
				...options,
			});
			const settled = vi.fn();
			void wait.then((result) =>
				settled(result, state.evidence.pushDiagnostics.get(TEST_KEY)),
			);
			await vi.advanceTimersByTimeAsync(50);
			await refresh();
			await vi.advanceTimersByTimeAsync(199);
			publish({
				uri: URI,
				version: receipt === "superseded" ? 2 : 3,
				diagnostics: [finding("late")],
			});
			await vi.advanceTimersByTimeAsync(2);
			expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(true);
			expect(settled).not.toHaveBeenCalled();
			if (receipt === "loading") loading();
			if (receipt === "withdrawn pull") {
				send.mockRejectedValueOnce(new Error("refresh failed"));
				await refresh();
			}
			if (outcome === "deadline-expired") {
				await vi.advanceTimersByTimeAsync(budget - 252);
				expect(settled).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
			} else {
				await vi.advanceTimersByTimeAsync(Math.min(500, budget - 251));
			}
			expect(settled).toHaveBeenCalledWith(outcome, pushedAtSettle);
		},
	);

	describe("deferred TypeScript settlement", () => {
		const { latencyRows } = installBusSinkReader();

		it.each([true, false])(
			"attributes the deferred answer to the right source (pullOnly %s, #6114)",
			async (pullOnly) => {
				const { state, send, refresh, publish } = wire("pull", "typescript");
				const stale = gatedPromise<typeof clean>();
				send.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(clean);
				const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
					minVersion: 0,
					pullOnly,
					pullSettleSource: "pull-warmup",
				});
				await vi.advanceTimersByTimeAsync(50);
				await refresh();
				await vi.advanceTimersByTimeAsync(0);
				publish({ uri: URI, version: 3, diagnostics: [finding("late")] });
				stale.resolve(clean);
				await vi.advanceTimersByTimeAsync(0);
				expect(state.pendingPushWaits.size).toBe(1);
				// TypeScript stores at +50 and finishes its quiet window at +100.
				await vi.advanceTimersByTimeAsync(100);
				expect(state.pendingPushWaits.size).toBe(0);
				expect(await wait).toBe("answered");
				const sequence = (await latencyRows()).filter(
					(row) => row.phase === "lsp_typescript_diagnostic_sequence",
				);
				expect(sequence).toMatchObject([
					{ metadata: { settleSource: "publication" } },
					{ metadata: { settleSource: "quiet-window" } },
					...(pullOnly
						? [{ durationMs: 150, metadata: { settleSource: "pull-warmup" } }]
						: []),
				]);
			},
		);
	});

	// Failed loading invalidates a deferred clean answer, not a current finding.
	it.each([
		["ordinary empty", false, "empty", 2_000, false, "deadline-expired"],
		["pull-only empty", true, "empty", 2_000, false, "deadline-expired"],
		["stored finding", false, "stored", 2_000, true, "answered"],
		[
			"stored finding behind a stale receipt at failure",
			false,
			"stored-before-stale",
			2_000,
			true,
			"answered",
		],
		["queued finding", false, "queued", 2_000, true, "answered"],
		[
			"queued finding superseded after failure",
			false,
			"dropped",
			2_000,
			true,
			"deadline-expired",
		],
		[
			"queued finding superseded after recovery",
			false,
			"recovered",
			2_000,
			true,
			"answered",
		],
		[
			"stored finding loses its stamp during the quiet window",
			false,
			"refreshed",
			2_000,
			true,
			"deadline-expired",
		],
		[
			"queued finding at deadline",
			false,
			"queued",
			300,
			true,
			"deadline-expired",
		],
		["pull-only finding", true, "queued", 2_000, false, "deadline-expired"],
		["stale finding", false, "stale", 2_000, false, "deadline-expired"],
		[
			"finding replaced by empty",
			false,
			"replaced",
			2_000,
			false,
			"deadline-expired",
		],
	] as const)(
		"a failed load ends only an unanswered deferral: %s (#6114)",
		async (_, pullOnly, receipt, budget, staysOpen, outcome) => {
			const { state, send, refresh, publish, announce } = wire("pull");
			send.mockResolvedValue(clean);
			const wait = clientWaitForDiagnostics(state, TEST_FILE, budget, {
				minVersion: 0,
				pullOnly,
			});
			const settled = vi.fn();
			void wait.then(settled);
			await vi.advanceTimersByTimeAsync(50);
			await refresh();
			await vi.advanceTimersByTimeAsync(199);
			publish({
				uri: URI,
				version: receipt === "stale" ? 2 : 3,
				diagnostics: receipt === "empty" ? [] : [finding("late")],
			});
			if (receipt === "replaced")
				publish({ uri: URI, version: 3, diagnostics: [] });
			await vi.advanceTimersByTimeAsync(2);
			expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(true);
			if (receipt === "stored" || receipt === "stored-before-stale")
				await vi.advanceTimersByTimeAsync(150);
			if (receipt === "stored-before-stale") {
				expect(state.evidence.pushDiagnostics.get(TEST_KEY)).toEqual([
					finding("late"),
				]);
				publish({ uri: URI, version: 2, diagnostics: [finding("stale")] });
			}
			announce({ quiescent: true, health: "warning" });
			expect(state.pendingPushWaits.size).toBe(1);
			announce({ quiescent: false, health: "error" });
			expect(state.pendingPushWaits.size).toBe(1);
			announce({ quiescent: true, health: "error" });
			await vi.advanceTimersByTimeAsync(0);
			expect(settled).toHaveBeenCalledTimes(staysOpen ? 0 : 1);
			if (receipt === "dropped" || receipt === "recovered") {
				if (receipt === "recovered") announce({ quiescent: true });
				// The stale replacement cancels the only viable receipt. Once it
				// drops, the failed load must end the wait before its deadline.
				publish({ uri: URI, version: 2, diagnostics: [finding("stale")] });
				await vi.advanceTimersByTimeAsync(149);
				expect(settled).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
				expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(false);
				if (receipt === "recovered") {
					expect(settled).not.toHaveBeenCalled();
					publish({ uri: URI, version: 3, diagnostics: [finding("late")] });
					await vi.advanceTimersByTimeAsync(300);
				}
			} else if (receipt === "refreshed") {
				await vi.advanceTimersByTimeAsync(150);
				expect(state.evidence.pushDiagnostics.get(TEST_KEY)).toEqual([
					finding("late"),
				]);
				await refresh();
				await vi.advanceTimersByTimeAsync(150);
			} else if (budget === 300) {
				await vi.advanceTimersByTimeAsync(budget - 252);
				expect(settled).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
			} else if (staysOpen) {
				await vi.advanceTimersByTimeAsync(300);
			}
			expect(settled).toHaveBeenCalledWith(outcome);
			expect(state.evidence.pushDiagnostics.get(TEST_KEY)).toEqual(
				outcome === "answered" || receipt === "refreshed"
					? [finding("late")]
					: undefined,
			);
			expect(
				state.diagnosticEmitter.listenerCount("server-status-changed"),
			).toBe(0);
			expect(send).toHaveBeenCalledTimes(receipt === "refreshed" ? 3 : 2);
		},
	);

	// #6290 CR14: round 2's failed-load check read the stored answer without
	// the deadline's rule, so a stored finding the send backlog does not
	// attribute no longer held the deferred wait open, and a failed-load
	// notice ended it "deadline-expired" at once. I1: that finding answers the
	// wait at its deadline, as an attributed one does ("stored finding" above).
	it("keeps a deferred wait open on a failed load while an unattributed finding is stored", async () => {
		const { state, send, refresh, publish, announce } = wire("pull");
		send.mockResolvedValue(clean);
		await handleNotifyChange(state, TEST_FILE, "edit 1\n");
		await handleNotifyChange(state, TEST_FILE, "edit 2\n");
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 2_000, {
			minVersion: 0,
		});
		const settled = vi.fn();
		void wait.then(settled);
		await vi.advanceTimersByTimeAsync(50);
		await refresh();
		await vi.advanceTimersByTimeAsync(199);
		publish({ uri: URI, diagnostics: [finding("late")] });
		await vi.advanceTimersByTimeAsync(2);
		expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(true);
		await vi.advanceTimersByTimeAsync(150);
		expect(readStoredAnswer(state, TEST_KEY)).toMatchObject({
			kind: "finding",
			pushBinding: "unattributed",
		});
		announce({ quiescent: true, health: "error" });
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(settled).toHaveBeenCalledWith("answered");
	});

	it("keeps a push-only wait open after a failed load drops a stale receipt (#6114)", async () => {
		const { state, publish, announce } = wire("push-only");
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 2_000, {
			minVersion: 0,
		});
		const settled = vi.fn();
		void wait.then(settled);
		announce({ quiescent: true, health: "error" });
		publish({ uri: URI, version: 2, diagnostics: [finding("stale")] });
		await vi.advanceTimersByTimeAsync(150);
		expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(false);
		expect(settled).not.toHaveBeenCalled();

		publish({ uri: URI, version: 3, diagnostics: [finding("current")] });
		await vi.advanceTimersByTimeAsync(300);
		expect(settled).toHaveBeenCalledWith("answered");
	});

	// An unanswered source has no slice to remove, but its registration alone
	// hid a complete answer. Retirement must wake the wait without dating it.
	it.each([0, 1])(
		"rechecks a bare pull when an unanswered source retires (baseline %i, #6114)",
		async (minVersion) => {
			const { state, send, addSource, retire } = wire("pull");
			send.mockResolvedValueOnce(clean);
			const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
				minVersion,
			});
			await vi.advanceTimersByTimeAsync(50);
			expect(diagnosticsVersionForPath(state, TEST_KEY)).toBe(1);
			addSource("semantic");
			await vi.advanceTimersByTimeAsync(200);
			expect(diagnosticsVersionForPath(state, TEST_KEY)).toBe(0);
			expect(state.pendingPushWaits.size).toBe(1);
			await retire("semantic");
			await vi.advanceTimersByTimeAsync(0);
			expect(diagnosticsVersionForPath(state, TEST_KEY)).toBe(1);
			expect(state.pendingPushWaits.size).toBe(minVersion === 0 ? 0 : 1);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await wait).toBe(
				minVersion === 0 ? "answered" : "deadline-expired",
			);
			expect(send).toHaveBeenCalledTimes(1);
		},
	);

	it.each(["failed refresh", "new source"])(
		"a %s during the hold withdraws the first clean answer (#6114)",
		async (event) => {
			const { state, send, refresh, addSource } = wire("pull");
			send.mockResolvedValueOnce(clean);
			send.mockRejectedValueOnce(new Error("refresh failed"));
			const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
				minVersion: 0,
			});
			await vi.advanceTimersByTimeAsync(50);
			if (event === "failed refresh") await refresh();
			else addSource("semantic");
			await vi.advanceTimersByTimeAsync(500);
			expect(state.pendingPushWaits.size).toBe(1);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await wait).toBe("deadline-expired");
		},
	);

	// #6114: a pull can answer between the caller's send and the wait arming.
	// Without that baseline, the same answer predates this request.
	it.each([
		[{ minVersion: 0 }, "answered"],
		[{ minVersion: 0, pullOnly: true }, "answered"],
		[{ minVersion: 1, pullOnly: true }, "deadline-expired"],
		[{ pullOnly: true }, "deadline-expired"],
	] as const)(
		"dates a retained clean pull against the caller's baseline: %j (#6114)",
		async (options, expected) => {
			const { state, send } = wire("pull");
			send.mockResolvedValueOnce(clean);
			const seed = clientWaitForDiagnostics(state, TEST_FILE, 5_000);
			await vi.advanceTimersByTimeAsync(500);
			expect(await seed).toBe("answered");
			expect(diagnosticsVersionForPath(state, TEST_KEY)).toBe(1);

			send.mockRejectedValueOnce(new Error("foreground failed"));
			const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, options);
			await vi.advanceTimersByTimeAsync(250);
			expect(state.pendingPushWaits.size).toBe(0);
			expect(await wait).toBe(expected);
		},
	);

	it("a push kept across a resync cannot answer a failed pull for the new version (#6114)", async () => {
		const { state, publish, send } = wire("pull");
		publish({ uri: URI, version: 3, diagnostics: [finding("retained")] });
		await vi.advanceTimersByTimeAsync(500);
		await handleNotifyOpen(state, TEST_FILE, "x = 1;", "typescript", true);
		expect(state.documentVersions.get(TEST_KEY)).toBe(4);
		expect(state.evidence.diagnosticDocVersions.get(TEST_KEY)).toBe(3);
		send.mockRejectedValueOnce(new Error("no answer"));
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 500);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(state.evidence.pushDiagnostics.get(TEST_KEY)).toEqual([
			finding("retained"),
		]);
		expect(await wait).toBe("deadline-expired");
	});

	it.each([0, 500])(
		"a skipped or failed pull cannot reuse an old clean answer (budget %i, #6114)",
		async (budget) => {
			const { state, send } = wire("pull");
			send.mockResolvedValueOnce(clean);
			const first = clientWaitForDiagnostics(state, TEST_FILE, 500);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(await first).toBe("answered");
			send.mockRejectedValueOnce(new Error("no answer"));
			const next = clientWaitForDiagnostics(state, TEST_FILE, budget);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(send).toHaveBeenCalledTimes(budget === 0 ? 1 : 2);
			expect(await next).toBe("deadline-expired");
		},
	);
});

describe("workspace/diagnostic/refresh leaves push state to the publish path (#6012)", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});

	// Recurrence: #6012. Mixed server: the pull holds nothing, the push holds
	// the cargo-check error, and the refresh behind it left a merge of 0.
	it("keeps the stored push findings, their timestamp and version, and drops the pull state, the binding and the stamp", async () => {
		const { state, publish, refresh } = wire("pull");
		publish({
			uri: URI,
			version: 3,
			diagnostics: [finding("borrow of moved value")],
		});
		vi.advanceTimersByTime(5000);
		expect(state.evidence.pushDiagnostics.get(TEST_KEY)?.length).toBe(1);
		expect(state.evidence.diagnosticsVersionsByPath.has(TEST_KEY)).toBe(true);
		expect(state.evidence.diagnosticBindings.has(TEST_KEY)).toBe(true);
		const pushedAt = state.evidence.pushDiagnosticTimestamps.get(TEST_KEY);
		state.evidence.documentPullDiagnostics.set(TEST_KEY, [
			finding("stale pull"),
		]);
		state.evidence.pullResultIds.set(TEST_KEY, "stale-result-id");

		await refresh();

		expect(
			state.evidence.pushDiagnostics.get(TEST_KEY)?.map((d) => d.message),
		).toEqual(["borrow of moved value"]);
		expect(state.evidence.pushDiagnosticTimestamps.get(TEST_KEY)).toBe(
			pushedAt,
		);
		expect(state.evidence.diagnosticDocVersions.get(TEST_KEY)).toBe(3);
		// Recurrence: CR2 on #6017. A full pull writes the binding and the stamp
		// too, so a kept pair could describe the pull answer just dropped; the
		// refresh drops both, as master did.
		expect(state.evidence.diagnosticsVersionsByPath.has(TEST_KEY)).toBe(false);
		expect(state.evidence.diagnosticBindings.has(TEST_KEY)).toBe(false);
		expect(state.evidence.documentPullDiagnostics.has(TEST_KEY)).toBe(false);
		expect(state.evidence.pullResultIds.has(TEST_KEY)).toBe(false);
	});

	// Recurrence: #6012 (the pending-receipt half): the handler cancelled the
	// timer of a receipt still in its quiet window, so that scan's answer never
	// reached the cache and counted as dropped.
	it("does not cancel a push receipt still in its quiet window", async () => {
		const { state, publish, refresh } = wire("push-only");
		publish({ uri: URI, diagnostics: [finding("pending finding")] });
		expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(true);

		await refresh();

		expect(state.evidence.pendingDiagnostics.has(TEST_KEY)).toBe(true);
		vi.advanceTimersByTime(5000);
		expect(
			state.evidence.pushDiagnostics.get(TEST_KEY)?.map((d) => d.message),
		).toEqual(["pending finding"]);
	});

	// Recurrence: #6012 for a push-only server: nothing re-pulls after the
	// clear, so the erased findings stayed gone until the next publish.
	it("keeps a push-only server's findings and sends no pull", async () => {
		const { state, publish, refresh } = wire("push-only");
		state.documentVersions.set(TEST_KEY, 1);
		publish({ uri: URI, version: 1, diagnostics: [finding("kept")] });
		vi.advanceTimersByTime(5000);
		expect(state.evidence.pushDiagnostics.get(TEST_KEY)?.length).toBe(1);

		await refresh();
		await new Promise((resolve) => setImmediate(resolve));

		expect(state.evidence.pushDiagnostics.get(TEST_KEY)?.length).toBe(1);
		expect(
			vi
				.mocked(state.connection.sendRequest)
				.mock.calls.some((c) => c[0] === "textDocument/diagnostic"),
		).toBe(false);
	});
});
