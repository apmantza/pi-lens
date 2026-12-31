/**
 * #6758 slice 10: guards of the pull owner (`clients/lsp/pull.ts`) that no
 * test reddened when each was neutered. All predate the move.
 *
 * Connection-double tests: `state.connection.sendRequest` is a mock, not a
 * wire-protocol server (as in `pull-diagnostic-identifiers.test.ts`).
 */
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetDegradationLedger } from "../../../clients/degradation-ledger.js";
import {
	clientWaitForDiagnostics,
	handleNotifyOpen,
	type LSPClientState,
	setupIncomingHandlers,
} from "../../../clients/lsp/client.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { gatedPromise } from "../../support/fault-injection.js";
import { createMockState } from "./mock-client-state.js";

const FILE = "/project/app.ts";
const OTHER = "/project/other.ts";

function pullState(): LSPClientState {
	return createMockState({
		serverId: "typescript",
		root: "/project",
		workspaceDiagnosticsSupport: {
			advertised: true,
			mode: "pull",
			workspaceDiagnostics: false,
			diagnosticProviderKind: "static",
		},
		staticDiagnosticsMode: "push-only",
	});
}

interface Sent {
	uri: string;
	cancelled: boolean;
	answer(report: unknown): void;
}

/** Every pull stays open until the test answers it. */
function holdPulls(state: LSPClientState, onSent?: () => void): Sent[] {
	const sent: Sent[] = [];
	state.connection.sendRequest = vi.fn(
		(
			method: string,
			params: { textDocument: { uri: string } },
			token?: { onCancellationRequested(listener: () => void): unknown },
		) => {
			if (method !== "textDocument/diagnostic")
				return Promise.resolve(undefined);
			return new Promise<unknown>((resolve) => {
				const one: Sent = {
					uri: params.textDocument.uri,
					cancelled: false,
					answer: resolve,
				};
				token?.onCancellationRequested(() => {
					one.cancelled = true;
				});
				sent.push(one);
				onSent?.();
			});
		},
	) as unknown as typeof state.connection.sendRequest;
	return sent;
}

const pull = (state: LSPClientState, file: string) =>
	clientWaitForDiagnostics(state, file, 30, { pullOnly: true });

afterEach(() => {
	resetDegradationLedger();
});

describe("#6758 pull owner guards", () => {
	it("keeps the newest ten failures and hands out copies", async () => {
		const state = pullState();
		let calls = 0;
		state.connection.sendRequest = vi.fn(async (method: string) => {
			if (method !== "textDocument/diagnostic") return undefined;
			calls += 1;
			throw new Error(`boom ${calls}`);
		}) as unknown as typeof state.connection.sendRequest;

		while (calls < 12) await pull(state, FILE);

		const kept = state.pulls.failures();
		expect(kept).toHaveLength(10);
		expect(kept.at(-1)?.message).toBe(`boom ${calls}`);
		kept[0].message = "changed by a caller";
		expect(state.pulls.failures()[0].message).toBe(`boom ${calls - 9}`);
	});

	it("an edit cancels the open pull of its own document only", async () => {
		const state = pullState();
		const sent = holdPulls(state);
		await handleNotifyOpen(state, FILE, "v1\n", "typescript");
		await handleNotifyOpen(state, OTHER, "w1\n", "typescript");
		await pull(state, FILE);
		await pull(state, OTHER);
		expect(sent.map((one) => one.cancelled)).toEqual([false, false]);

		await handleNotifyOpen(state, FILE, "v2\n", "typescript");

		expect(sent.map((one) => [one.uri, one.cancelled])).toEqual([
			[pathToFileURL(FILE).href, true],
			[pathToFileURL(OTHER).href, false],
		]);
	});

	it("a late reply to a destroyed client stores nothing", async () => {
		const state = pullState();
		const sent = holdPulls(state);
		await pull(state, FILE);
		state.isDestroyed = true;

		sent[0].answer({
			kind: "full",
			items: [
				{
					message: "too late",
					severity: 1,
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
				},
			],
		});
		await new Promise((resolve) => setImmediate(resolve));

		expect(
			state.evidence.documentPullDiagnostics.get(normalizeMapKey(FILE)),
		).toBeUndefined();
	});

	it("a reply of a source unregistered while it was in flight is dropped", async () => {
		const state = pullState();
		setupIncomingHandlers(state, undefined);
		const handlers = new Map(
			vi.mocked(state.connection.onRequest).mock.calls as unknown as Array<
				[string, (params: unknown) => Promise<unknown>]
			>,
		);
		const handler = (method: string) => {
			const found = handlers.get(method);
			if (!found) throw new Error("handler missing: " + method);
			return found;
		};
		await handler("client/registerCapability")({
			registrations: [
				{
					id: "semantic-1",
					method: "textDocument/diagnostic",
					registerOptions: { identifier: "semantic" },
				},
			],
		});
		const both = gatedPromise<void>();
		const sent: Sent[] = holdPulls(state, () => {
			if (sent.length === 2) both.resolve();
		});
		const waiting = clientWaitForDiagnostics(state, FILE, 1000, {
			pullOnly: true,
		});
		await both.promise;

		await handler("client/unregisterCapability")({
			unregisterations: [{ id: "semantic-1" }],
		});
		sent[1].answer({
			kind: "full",
			items: [
				{
					message: "retired",
					severity: 1,
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
				},
			],
		});
		sent[0].answer({ kind: "full", items: [] });
		await waiting;

		expect(
			state.evidence.documentPullDiagnostics.get(normalizeMapKey(FILE)) ?? [],
		).toEqual([]);
	});
});
