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
	setupIncomingHandlers,
	type LSPClientState,
} from "../../../clients/lsp/client.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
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

describe("workspace/diagnostic/refresh leaves push state to the publish path (#6012)", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});
	afterEach(() => {
		vi.useRealTimers();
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
