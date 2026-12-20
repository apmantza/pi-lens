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
	state.documentVersions.set(normalizeMapKey(FILE), 1);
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
});
