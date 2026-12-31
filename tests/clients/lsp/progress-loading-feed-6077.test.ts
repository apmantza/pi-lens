/**
 * #6077: csharp-ls 0.20/0.21 announce workspace loading only through
 * `$/progress`, answer an empty pull while loading, and pi-lens read that
 * empty answer as confirmed clean.
 *
 * The declared WORKDONE_PROGRESS_READY deviation on the csharp server row
 * resolves into `AnswerRules.progressAnnouncesLoading`; the `$/progress`
 * handler feeds it into the same readiness state `experimental/serverStatus`
 * writes; and the first empty answer of a client is held past the measured
 * begin window.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerRulesFor } from "../../../clients/lsp/answer-rules.js";
import {
	clientWaitForDiagnostics,
	setupIncomingHandlers,
	type LSPClientState,
} from "../../../clients/lsp/client.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	readStoredAnswer,
	emptyAnswerStands,
} from "../../../clients/lsp/diagnostic-evidence.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { getServerById } from "../../../clients/lsp/server.js";
import { createMockState } from "./mock-client-state.js";
import { openDocumentRecords } from "../../support/lsp-open-documents.js";

const FILE = "/project/Program.cs";
const BUDGET = 6_000;

function progressHandler(state: LSPClientState) {
	const handlers = new Map<string, (params: unknown) => void>();
	state.connection.onNotification = vi.fn(
		(method: string, handler: (params: unknown) => void) => {
			handlers.set(method, handler);
		},
	) as unknown as typeof state.connection.onNotification;
	setupIncomingHandlers(state, {});
	const progress = handlers.get("$/progress");
	if (!progress) throw new Error("$/progress handler not registered");
	return progress;
}

type CancelToken = { onCancellationRequested(listener: () => void): unknown };

function pullingState(
	serverId: string,
	answer: (n: number, token: CancelToken) => Promise<unknown>,
) {
	const state = createMockState({
		serverId,
		root: "/project",
		workspaceDiagnosticsSupport: {
			advertised: true,
			mode: "pull",
			workspaceDiagnostics: false,
			diagnosticProviderKind: "static",
		},
	});
	openDocumentRecords(state).documentVersions.set(normalizeMapKey(FILE), 1);
	let pulls = 0;
	state.connection.sendRequest = vi.fn(
		(method: string, _params: unknown, token: CancelToken) => {
			if (method !== "textDocument/diagnostic")
				return Promise.resolve(undefined);
			pulls += 1;
			return answer(pulls, token);
		},
	) as unknown as typeof state.connection.sendRequest;
	return state;
}

const held = (_n: number, token: CancelToken) =>
	new Promise<unknown>((_resolve, reject) => {
		token.onCancellationRequested(() =>
			reject(Object.assign(new Error("cancelled"), { code: -32800 })),
		);
	});
const empty = async () => ({ kind: "full", items: [] });

describe("csharp-ls loading progress (#6077)", () => {
	it("resolves progressAnnouncesLoading only from a declared WORKDONE_PROGRESS_READY deviation", () => {
		const csharp = answerRulesFor(
			"csharp",
			undefined,
			getServerById("csharp")?.deviations,
			undefined,
		);
		expect(csharp.progressAnnouncesLoading).toBe(true);

		const rust = answerRulesFor(
			"rust",
			undefined,
			getServerById("rust")?.deviations,
			undefined,
		);
		expect(rust.progressAnnouncesLoading).toBe(false);

		const python = answerRulesFor(
			"python",
			undefined,
			getServerById("python")?.deviations,
			undefined,
		);
		expect(python.progressAnnouncesLoading).toBe(false);
	});

	it("a $/progress begin writes the loading state for a progress-announcing server", () => {
		const state = createMockState({ serverId: "csharp" });
		const progress = progressHandler(state);
		const changed = vi.fn();
		state.diagnosticEmitter.on("server-status-changed", changed);

		progress({ token: "t", value: { kind: "begin" } });

		expect(state.serverStatus).toEqual({
			quiescent: false,
			failed: false,
			revision: 1,
		});
		expect(changed).toHaveBeenCalledTimes(1);
	});

	it("the matching end writes ready again", () => {
		const state = createMockState({ serverId: "csharp" });
		const progress = progressHandler(state);

		progress({ token: "t", value: { kind: "begin" } });
		progress({ token: "t", value: { kind: "end" } });

		expect(state.serverStatus).toEqual({
			quiescent: true,
			failed: false,
			revision: 2,
		});
	});

	it("a server without the deviation writes no readiness state", () => {
		const state = createMockState({ serverId: "rust" });
		const progress = progressHandler(state);

		progress({ token: "t", value: { kind: "begin" } });

		expect(state.serverStatus).toBeUndefined();
	});

	it("a server without the deviation writes no readiness state on end either", () => {
		const state = createMockState({ serverId: "rust" });
		const progress = progressHandler(state);

		progress({ token: "t", value: { kind: "begin" } });
		progress({ token: "t", value: { kind: "end" } });

		expect(state.serverStatus).toBeUndefined();
	});

	it("two concurrent csharp tokens write ready only on the last end", () => {
		const state = createMockState({ serverId: "csharp" });
		const progress = progressHandler(state);

		progress({ token: "a", value: { kind: "begin" } });
		progress({ token: "b", value: { kind: "begin" } });
		progress({ token: "a", value: { kind: "end" } });

		expect(state.serverStatus).toEqual({
			quiescent: false,
			failed: false,
			revision: 1,
		});

		progress({ token: "b", value: { kind: "end" } });
		expect(state.serverStatus).toEqual({
			quiescent: true,
			failed: false,
			revision: 2,
		});
	});

	it("a repeated begin while loading writes no new revision", () => {
		const state = createMockState({ serverId: "csharp" });
		const progress = progressHandler(state);
		const changed = vi.fn();
		state.diagnosticEmitter.on("server-status-changed", changed);

		progress({ token: "t", value: { kind: "begin" } });
		progress({ token: "t", value: { kind: "begin" } });

		expect(state.serverStatus).toEqual({
			quiescent: false,
			failed: false,
			revision: 1,
		});
		expect(changed).toHaveBeenCalledTimes(1);
	});

	it("a token evicted at the 32-token cap never writes ready", () => {
		const state = createMockState({ serverId: "csharp" });
		const progress = progressHandler(state);

		for (let i = 0; i < 33; i++)
			progress({ token: `t${i}`, value: { kind: "begin" } });
		for (let i = 1; i <= 32; i++)
			progress({ token: `t${i}`, value: { kind: "end" } });

		expect(state.serverStatus).toEqual({
			quiescent: false,
			failed: false,
			revision: 1,
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		resetDegradationLedger();
	});

	it("a cold pull answered empty under a load token never reads clean (the #6077 cell)", async () => {
		vi.useFakeTimers();
		resetDegradationLedger();
		const state = pullingState("csharp", (n, token) =>
			n === 1 ? empty() : held(n, token),
		);
		const progress = progressHandler(state);
		setTimeout(
			() => progress({ token: "load", value: { kind: "begin" } }),
			250,
		);

		const wait = clientWaitForDiagnostics(state, FILE, BUDGET);
		await vi.advanceTimersByTimeAsync(BUDGET);

		expect(await wait).toBe("deadline-expired");
		expect(
			emptyAnswerStands(state, undefined),
			"the loading state refuses the pre-begin empty",
		).toBe(false);
		expect(
			readStoredAnswer(state, normalizeMapKey(FILE)).kind,
			"the stored empty never reads clean after the load begin",
		).not.toBe("clean");
		expect(
			getDegradationSummary().some(
				(row) => row.kind === "lsp-server-loading-gated",
			),
		).toBe(true);
	});

	it("does not send the semantic retry while a load token is open", async () => {
		vi.useFakeTimers();
		resetDegradationLedger();
		const pullTimes: number[] = [];
		const state = pullingState("csharp", (n, token) => {
			pullTimes.push(Date.now());
			return n === 1 ? empty() : held(n, token);
		});
		const progress = progressHandler(state);
		setTimeout(
			() => progress({ token: "load", value: { kind: "begin" } }),
			100,
		);

		const wait = clientWaitForDiagnostics(state, FILE, 1_000);
		await vi.advanceTimersByTimeAsync(1_000);

		expect(await wait).toBe("deadline-expired");
		expect(pullTimes).toHaveLength(1);
		expect(state.serverStatus?.quiescent).toBe(false);
	});

	it("an empty answer a refresh made out of date never settles the wait clean", async () => {
		vi.useFakeTimers();
		resetDegradationLedger();
		const state = pullingState("csharp", (n, token) => {
			if (n === 1) return empty();
			// The refresh pool's re-pull answers empty after the load cycle; every
			// later pull is held.
			if (n === 2)
				return new Promise((resolve) =>
					setTimeout(() => resolve({ kind: "full", items: [] }), 596),
				);
			return held(n, token);
		});
		const key = normalizeMapKey(FILE);
		openDocumentRecords(state).openDocuments.add(key);
		openDocumentRecords(state).openDocumentUris.set(key, `file://${FILE}`);
		const notifications = new Map<string, (params: unknown) => void>();
		const requests = new Map<string, (params: unknown) => Promise<unknown>>();
		state.connection.onNotification = vi.fn(
			(method: string, handler: (params: unknown) => void) => {
				notifications.set(method, handler);
			},
		) as unknown as typeof state.connection.onNotification;
		state.connection.onRequest = vi.fn(
			(method: string, handler: (params: unknown) => Promise<unknown>) => {
				requests.set(method, handler);
			},
		) as unknown as typeof state.connection.onRequest;
		setupIncomingHandlers(state, {});
		const progress = notifications.get("$/progress")!;
		const refresh = requests.get("workspace/diagnostic/refresh")!;

		const wait = clientWaitForDiagnostics(state, FILE, BUDGET);
		setTimeout(
			() => progress({ token: "load", value: { kind: "begin" } }),
			250,
		);
		setTimeout(() => progress({ token: "load", value: { kind: "end" } }), 650);
		await vi.advanceTimersByTimeAsync(100);
		await refresh({});
		await vi.advanceTimersByTimeAsync(BUDGET);

		expect(await wait).toBe("deadline-expired");
		expect(readStoredAnswer(state, key).kind).not.toBe("clean");
	});
});
