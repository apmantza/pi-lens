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
	setupIncomingHandlers,
	type LSPClientState,
} from "../../../clients/lsp/client.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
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
	}) as never;

type Publish = (params: {
	uri: string;
	diagnostics: unknown[];
	version?: number;
}) => void;

function wire(mode: "pull" | "push-only"): {
	state: LSPClientState;
	publish: Publish;
	refresh: () => Promise<unknown>;
} {
	const state = createMockState({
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
	const publish = (
		vi.mocked(state.connection.onNotification).mock.calls as unknown as Array<
			[string, Publish]
		>
	).find((c) => c[0] === "textDocument/publishDiagnostics")?.[1] as Publish;
	const refresh = (
		vi.mocked(state.connection.onRequest).mock.calls as unknown as Array<
			[string, () => Promise<unknown>]
		>
	).find(
		(c) => c[0] === "workspace/diagnostic/refresh",
	)?.[1] as () => Promise<unknown>;
	return { state, publish, refresh };
}

async function seedPreviousVersion(state: LSPClientState, publish: Publish) {
	state.documentVersions.set(TEST_KEY, 2);
	publish({ uri: URI, version: 2, diagnostics: [] });
	await vi.advanceTimersByTimeAsync(500);
	state.documentVersions.set(TEST_KEY, 3);
}

describe("workspace/diagnostic/refresh leaves push state to the publish path (#6012)", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([{}, { pullOnly: true }])(
		"accepts a refresh queued before the wait but sent after it: %j (#6114)",
		async (options) => {
			vi.useFakeTimers();
			const { state, refresh, publish } = wire("pull");
			if (options.pullOnly) await seedPreviousVersion(state, publish);
			const first = gatedPromise<unknown>();
			const clean = { kind: "full", items: [] };
			const send = vi.mocked(state.connection.sendRequest);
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

	// DUO8_: the caller captured its baseline before a pull completed.
	it.each([0, undefined, 1])(
		"keeps only pull evidence newer than the caller baseline %s (#6114)",
		async (minVersion) => {
			vi.useFakeTimers();
			const { state } = wire("pull");
			const send = vi.mocked(state.connection.sendRequest);
			send.mockResolvedValueOnce({ kind: "full", items: [] });
			const seed = clientWaitForDiagnostics(state, TEST_FILE, 1_000);
			await vi.advanceTimersByTimeAsync(500);
			expect(await seed).toBe("answered");
			send.mockRejectedValue(new Error("foreground failed"));
			const wait = clientWaitForDiagnostics(state, TEST_FILE, 1_000, {
				minVersion,
				pullOnly: true,
			});
			await vi.advanceTimersByTimeAsync(1_000);
			expect(await wait).toBe(
				minVersion === 0 ? "answered" : "deadline-expired",
			);
		},
	);

	it("a second wait can answer the first after the listener arms (#6114)", async () => {
		vi.useFakeTimers();
		const { state } = wire("pull");
		const clean = { kind: "full", items: [] };
		const later = gatedPromise<unknown>();
		const send = vi.mocked(state.connection.sendRequest);
		send
			.mockResolvedValueOnce(clean)
			.mockResolvedValueOnce(clean)
			.mockReturnValueOnce(later.promise);
		const check = () => clientWaitForDiagnostics(state, TEST_FILE, 5_000);
		const seed = check();
		await vi.advanceTimersByTimeAsync(500);
		expect(await seed).toBe("answered");
		const first = check();
		const second = check();
		await vi.advanceTimersByTimeAsync(500);
		expect(state.pendingPushWaits.size).toBe(1);
		later.resolve(clean);
		await vi.advanceTimersByTimeAsync(500);
		expect(state.pendingPushWaits.size).toBe(0);
		expect(await Promise.all([first, second])).toEqual([
			"answered",
			"answered",
		]);
	});

	// #6114: the foreground pull is held while a refresh answers the open file.
	// The named source is the difference between a whole answer and a slice.
	it.each([
		["both sources answer", true],
		["one source fails", false],
		["one fails after a versioned publish", false],
		["one fails after an unversioned publish", false],
		["one fails before a new publish", false],
	] as const)("a refresh when %s (#6114)", async (order, answered) => {
		vi.useFakeTimers();
		const { state, refresh, publish } = wire("pull");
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
		state.dynamicRegistrations.set("semantic", {
			method: "textDocument/diagnostic",
			identifier: "semantic",
		});
		const clean = { kind: "full", items: [] };
		const send = vi.mocked(state.connection.sendRequest);
		send.mockResolvedValueOnce(clean).mockResolvedValueOnce(clean);
		send.mockResolvedValueOnce(clean);
		if (order === "both sources answer") send.mockResolvedValueOnce(clean);
		else send.mockRejectedValueOnce(new Error("no semantic answer"));
		const minVersion = state.diagnosticsVersion;
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
			minVersion,
		});
		await refresh();
		await vi.advanceTimersByTimeAsync(500);
		if (order === "one fails before a new publish")
			publish({ uri: URI, version: 3, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(500);
		expect(send).toHaveBeenCalledTimes(4);
		// The service also reads this stamp after an unanswered wait.
		expect(diagnosticsVersionForPath(state, TEST_KEY) > minVersion).toBe(
			answered,
		);
		expect(state.pendingPushWaits.size).toBe(answered ? 0 : 1);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await wait).toBe(answered ? "answered" : "deadline-expired");
	});

	it("retiring an empty source keeps a complete replacement answer (#6114)", async () => {
		vi.useFakeTimers();
		const { state, refresh } = wire("pull");
		state.dynamicRegistrations.set("semantic", {
			method: "textDocument/diagnostic",
			identifier: "semantic",
		});
		const unregister = (
			vi.mocked(state.connection.onRequest).mock.calls as unknown as Array<
				[
					string,
					(params: { unregisterations: { id: string }[] }) => Promise<unknown>,
				]
			>
		).find(([method]) => method === "client/unregisterCapability")?.[1];
		if (!unregister)
			throw new Error("unregisterCapability handler not installed");
		const send = vi.mocked(state.connection.sendRequest);
		send.mockResolvedValue({ kind: "full", items: [] });
		const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
			pullOnly: true,
		});
		await vi.advanceTimersByTimeAsync(50);
		await refresh();
		await vi.advanceTimersByTimeAsync(50);
		expect(send).toHaveBeenCalledTimes(4);
		await unregister({ unregisterations: [{ id: "semantic" }] });
		await vi.advanceTimersByTimeAsync(500);
		expect(await wait).toBe("answered");
	});

	// #6115 F3: unchanged findings have only the complete union's new stamp.
	it.each([
		["empty", true],
		["finding", true],
		["finding", false],
	] as const)(
		"retiring a %s source preserves the answer date (replacement %s, #6114)",
		async (retired, renewed) => {
			vi.useFakeTimers();
			const { state } = wire("pull");
			state.dynamicRegistrations.set("semantic", {
				method: "textDocument/diagnostic",
				identifier: "semantic",
			});
			const unregister = (
				vi.mocked(state.connection.onRequest).mock.calls as unknown as Array<
					[
						string,
						(params: {
							unregisterations: { id: string }[];
						}) => Promise<unknown>,
					]
				>
			).find(([method]) => method === "client/unregisterCapability")?.[1];
			if (!unregister) throw new Error("unregister handler missing");
			const send = vi.mocked(state.connection.sendRequest);
			const full = (items: unknown[]) => ({
				kind: "full",
				resultId: "seed",
				items,
			});
			send
				.mockResolvedValueOnce(full([finding("survives")]))
				.mockResolvedValueOnce(
					full(retired === "finding" ? [finding("retires")] : []),
				);
			const check = () =>
				clientWaitForDiagnostics(state, TEST_FILE, 5_000, { pullOnly: true });
			const seed = check();
			await vi.advanceTimersByTimeAsync(500);
			expect(await seed).toBe("answered");
			send.mockRejectedValue(new Error("foreground failed"));
			const first = check();
			await vi.advanceTimersByTimeAsync(50);
			// A full reply from the retiring source renews the complete union, while
			// the survivor's unchanged slice still has its pre-wait finding stamp.
			send
				.mockResolvedValueOnce({ kind: "unchanged", resultId: "seed" })
				.mockResolvedValueOnce(
					full(retired === "finding" ? [finding("retires")] : []),
				);
			const replacement = renewed ? check() : undefined;
			await vi.advanceTimersByTimeAsync(50);
			await unregister({ unregisterations: [{ id: "semantic" }] });
			await vi.advanceTimersByTimeAsync(5_000);
			expect(state.documentPullDiagnostics.get(TEST_KEY)).toEqual([
				finding("survives"),
			]);
			if (replacement) expect(await replacement).toBe("answered");
			expect(await first).toBe(renewed ? "answered" : "deadline-expired");
		},
	);

	it("a refreshed finding answers a pull-only wait even if a sibling fails (#6114)", async () => {
		vi.useFakeTimers();
		const { state, refresh, publish } = wire("pull");
		for (const identifier of ["semantic", "syntax"]) {
			state.dynamicRegistrations.set(identifier, {
				method: "textDocument/diagnostic",
				identifier,
			});
		}
		const clean = { kind: "full", items: [] };
		const send = vi.mocked(state.connection.sendRequest);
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
		expect(state.pendingDiagnostics.has(TEST_KEY)).toBe(true);
		expect(state.documentPullDiagnostics.get(TEST_KEY)).toEqual([
			finding("error"),
		]);
		expect(settled).toHaveBeenCalledWith("answered");
	});

	it.each(["unchanged", "full", "unchanged then loading"])(
		"a complete round renews an inherited finding when %s arrives last (#6114)",
		async (last) => {
			vi.useFakeTimers();
			const { state } = wire("pull");
			state.dynamicRegistrations.set("semantic", {
				method: "textDocument/diagnostic",
				identifier: "semantic",
			});
			const send = vi.mocked(state.connection.sendRequest);
			const clean = { kind: "full", items: [] };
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
			await vi.advanceTimersByTimeAsync(1);
			if (last === "unchanged then loading")
				state.serverStatus = { quiescent: false, failed: false, revision: 1 };
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await second).toBe("answered");
			expect(state.documentPullDiagnostics.get(TEST_KEY)).toEqual(findings);
			expect(diagnosticsVersionForPath(state, TEST_KEY)).toBeGreaterThan(
				baseline,
			);
			expect(await first).toBe("answered");
		},
	);

	// DUO87: allowing nonempty unions across loading must still reject empty
	// ones, even when an older push finding keeps the general readiness gate open.
	it("a replacement empty pull cannot borrow a push finding's readiness (#6114)", async () => {
		vi.useFakeTimers();
		const { state, publish } = wire("pull");
		publish({ uri: URI, version: 3, diagnostics: [finding("push only")] });
		await vi.advanceTimersByTimeAsync(500);
		const send = vi.mocked(state.connection.sendRequest);
		send.mockRejectedValue(new Error("foreground failed"));
		const check = () =>
			clientWaitForDiagnostics(state, TEST_FILE, 1_000, {
				minVersion: 1,
				pullOnly: true,
			});
		const first = check();
		await vi.advanceTimersByTimeAsync(50);
		send.mockResolvedValueOnce({ kind: "full", items: [] });
		const second = check();
		await vi.advanceTimersByTimeAsync(50);
		state.serverStatus = { quiescent: false, failed: false, revision: 1 };
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await first).toBe("deadline-expired");
		expect(await second).toBe("deadline-expired");
	});

	it("unchanged without any previous answer is not clean (#6114)", async () => {
		vi.useFakeTimers();
		const { state } = wire("pull");
		vi.mocked(state.connection.sendRequest).mockResolvedValue({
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
		vi.useFakeTimers();
		const { state, publish } = wire("pull");
		state.dynamicRegistrations.set("semantic", {
			method: "textDocument/diagnostic",
			identifier: "semantic",
		});
		const clean = { kind: "full", items: [] };
		const send = vi.mocked(state.connection.sendRequest);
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
		expect(state.pushDiagnostics.get(TEST_KEY)).toEqual([]);
		expect(await wait).toBe("deadline-expired");
	});

	it.each([
		["stored", {}, 5_000, "answered", [finding("late")]],
		["stored", { pullOnly: true }, 5_000, "answered", [finding("late")]],
		["superseded", { pullOnly: true }, 5_000, "answered", []],
		["deadline", { pullOnly: true }, 300, "deadline-expired", undefined],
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
			vi.useFakeTimers();
			const { state, refresh, publish } = wire("pull");
			if (receipt === "superseded") await seedPreviousVersion(state, publish);
			const send = vi.mocked(state.connection.sendRequest);
			send.mockResolvedValue({ kind: "full", items: [] });
			const wait = clientWaitForDiagnostics(state, TEST_FILE, budget, {
				minVersion: 0,
				...options,
			});
			const settled = vi.fn();
			void wait.then((result) =>
				settled(result, state.pushDiagnostics.get(TEST_KEY)),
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
			expect(state.pendingDiagnostics.has(TEST_KEY)).toBe(true);
			expect(settled).not.toHaveBeenCalled();
			if (receipt === "withdrawn pull") {
				send.mockRejectedValueOnce(new Error("refresh failed"));
				await refresh();
			}
			await vi.advanceTimersByTimeAsync(
				outcome === "answered" ? 500 : budget - 251,
			);
			expect(settled).toHaveBeenCalledWith(outcome, pushedAtSettle);
		},
	);

	it.each(["failed refresh", "new source"])(
		"a %s during the hold withdraws the first clean answer (#6114)",
		async (event) => {
			vi.useFakeTimers();
			const { state, refresh } = wire("pull");
			const send = vi.mocked(state.connection.sendRequest);
			send.mockResolvedValueOnce({ kind: "full", items: [] });
			send.mockRejectedValueOnce(new Error("refresh failed"));
			const wait = clientWaitForDiagnostics(state, TEST_FILE, 5_000, {
				minVersion: 0,
			});
			await vi.advanceTimersByTimeAsync(50);
			if (event === "failed refresh") await refresh();
			else
				state.dynamicRegistrations.set("semantic", {
					method: "textDocument/diagnostic",
					identifier: "semantic",
				});
			await vi.advanceTimersByTimeAsync(500);
			expect(state.pendingPushWaits.size).toBe(1);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await wait).toBe("deadline-expired");
		},
	);

	it.each([0, 500])(
		"a skipped or failed pull cannot reuse an old clean answer (budget %i, #6114)",
		async (budget) => {
			vi.useFakeTimers();
			const { state } = wire("pull");
			const send = vi.mocked(state.connection.sendRequest);
			send.mockResolvedValueOnce({ kind: "full", items: [] });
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
		expect(state.pushDiagnostics.get(TEST_KEY)?.length).toBe(1);
		expect(state.diagnosticsVersionsByPath.has(TEST_KEY)).toBe(true);
		expect(state.diagnosticBindings.has(TEST_KEY)).toBe(true);
		const pushedAt = state.pushDiagnosticTimestamps.get(TEST_KEY);
		state.documentPullDiagnostics.set(TEST_KEY, [finding("stale pull")]);
		state.pullResultIds.set(TEST_KEY, "stale-result-id");

		await refresh();

		expect(state.pushDiagnostics.get(TEST_KEY)?.map((d) => d.message)).toEqual([
			"borrow of moved value",
		]);
		expect(state.pushDiagnosticTimestamps.get(TEST_KEY)).toBe(pushedAt);
		expect(state.diagnosticDocVersions.get(TEST_KEY)).toBe(3);
		// Recurrence: CR2 on #6017. A full pull writes the binding and the stamp
		// too, so a kept pair could describe the pull answer just dropped; the
		// refresh drops both, as master did.
		expect(state.diagnosticsVersionsByPath.has(TEST_KEY)).toBe(false);
		expect(state.diagnosticBindings.has(TEST_KEY)).toBe(false);
		expect(state.documentPullDiagnostics.has(TEST_KEY)).toBe(false);
		expect(state.pullResultIds.has(TEST_KEY)).toBe(false);
	});

	// Recurrence: #6012 (the pending-receipt half): the handler cancelled the
	// timer of a receipt still in its quiet window, so that scan's answer never
	// reached the cache and counted as dropped.
	it("does not cancel a push receipt still in its quiet window", async () => {
		const { state, publish, refresh } = wire("push-only");
		publish({ uri: URI, diagnostics: [finding("pending finding")] });
		expect(state.pendingDiagnostics.has(TEST_KEY)).toBe(true);

		await refresh();

		expect(state.pendingDiagnostics.has(TEST_KEY)).toBe(true);
		vi.advanceTimersByTime(5000);
		expect(state.pushDiagnostics.get(TEST_KEY)?.map((d) => d.message)).toEqual([
			"pending finding",
		]);
	});

	// Recurrence: #6012 for a push-only server: nothing re-pulls after the
	// clear, so the erased findings stayed gone until the next publish.
	it("keeps a push-only server's findings and sends no pull", async () => {
		const { state, publish, refresh } = wire("push-only");
		state.documentVersions.set(TEST_KEY, 1);
		publish({ uri: URI, version: 1, diagnostics: [finding("kept")] });
		vi.advanceTimersByTime(5000);
		expect(state.pushDiagnostics.get(TEST_KEY)?.length).toBe(1);

		await refresh();
		await new Promise((resolve) => setImmediate(resolve));

		expect(state.pushDiagnostics.get(TEST_KEY)?.length).toBe(1);
		expect(
			vi
				.mocked(state.connection.sendRequest)
				.mock.calls.some((c) => c[0] === "textDocument/diagnostic"),
		).toBe(false);
	});
});
