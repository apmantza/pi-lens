/**
 * #6232: a ServerCancelled (-32802) pull re-asks once within the caller's
 * budget, and respects a server's declared deviation from the rule.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	clientRequestWorkspaceDiagnostics,
	clientWaitForDiagnostics,
	type LSPClientState,
} from "../../../clients/lsp/client.js";
import { answerRulesFor } from "../../../clients/lsp/answer-rules.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { createMockState } from "./mock-client-state.js";

const FILE = "/project/app.ts";
const KEY = normalizeMapKey(FILE);
const BUDGET = 6_000;
const FINDING = {
	range: {
		start: { line: 0, character: 0 },
		end: { line: 0, character: 1 },
	},
	message: "CS0029",
};
const CANCELLED = (data?: { retriggerRequest: boolean }) =>
	Object.assign(new Error("server cancelled"), { code: -32802, data });

function pullState(overrides?: Partial<LSPClientState>): LSPClientState {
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
		...overrides,
	});
}

function workspacePullState(
	overrides?: Partial<LSPClientState>,
): LSPClientState {
	return pullState({
		workspaceDiagnosticsSupport: {
			advertised: true,
			mode: "pull",
			workspaceDiagnostics: true,
			diagnosticProviderKind: "static",
		},
		...overrides,
	});
}

function installSendRequest(
	state: LSPClientState,
	handler: (n: number) => Promise<unknown>,
	method = "textDocument/diagnostic",
) {
	const pulls: number[] = [];
	const mock = vi.fn((requestMethod: string) => {
		if (requestMethod !== method) return Promise.resolve(undefined);
		const n = pulls.length + 1;
		pulls.push(n);
		return handler(n);
	});
	state.connection.sendRequest =
		mock as unknown as typeof state.connection.sendRequest;
	return pulls;
}

const failedPullCount = () =>
	getDegradationSummary().find((g) => g.kind === "lsp-pull-failed")?.count ?? 0;

describe("#6232 ServerCancelled retrigger", () => {
	beforeEach(() => {
		resetDegradationLedger();
	});
	afterEach(() => {
		vi.useRealTimers();
		resetDegradationLedger();
	});

	it("re-asks a pull cancelled with retriggerRequest true and stores the report", async () => {
		const state = pullState();
		const pulls = installSendRequest(state, (n) =>
			n === 1
				? Promise.reject(CANCELLED({ retriggerRequest: true }))
				: Promise.resolve({ kind: "full", items: [FINDING] }),
		);

		const outcome = await clientWaitForDiagnostics(state, FILE, BUDGET, {
			pullOnly: true,
		});

		expect(outcome).toBe("answered");
		expect(pulls).toHaveLength(2);
		expect(state.evidence.documentPullDiagnostics.get(KEY)).toEqual([FINDING]);
		expect(state.pullFailureHistory).toHaveLength(0);
		expect(failedPullCount()).toBe(0);
	});

	it("defaults retriggerRequest to true when ServerCancelled carries no data", async () => {
		const state = pullState();
		const pulls = installSendRequest(state, (n) =>
			n === 1
				? Promise.reject(Object.assign(new Error("cancel"), { code: -32802 }))
				: Promise.resolve({ kind: "full", items: [FINDING] }),
		);

		const outcome = await clientWaitForDiagnostics(state, FILE, BUDGET, {
			pullOnly: true,
		});

		expect(outcome).toBe("answered");
		expect(pulls).toHaveLength(2);
		expect(failedPullCount()).toBe(0);
	});

	it("does not re-ask when retriggerRequest is false and records no failure", async () => {
		const state = pullState();
		const pulls = installSendRequest(state, () =>
			Promise.reject(CANCELLED({ retriggerRequest: false })),
		);

		const outcome = await clientWaitForDiagnostics(state, FILE, BUDGET, {
			pullOnly: true,
		});

		expect(outcome).toBe("deadline-expired");
		expect(pulls).toHaveLength(1);
		expect(state.pullFailureHistory).toHaveLength(0);
		expect(failedPullCount()).toBe(0);
	});

	it("asks at most once more when the second pull is also cancelled", async () => {
		const state = pullState();
		const pulls = installSendRequest(state, (n) =>
			n <= 2
				? Promise.reject(CANCELLED({ retriggerRequest: true }))
				: Promise.resolve({ kind: "full", items: [FINDING] }),
		);

		const outcome = await clientWaitForDiagnostics(state, FILE, BUDGET, {
			pullOnly: true,
		});

		expect(outcome).toBe("deadline-expired");
		expect(pulls).toHaveLength(2);
		expect(state.pullFailureHistory).toHaveLength(1);
		expect(failedPullCount()).toBe(1);
	});

	it("does not re-ask a RequestCancelled (-32800) error", async () => {
		const state = pullState();
		const requestCancelled = Object.assign(new Error("request cancelled"), {
			code: -32800,
		});
		const pulls = installSendRequest(state, () =>
			Promise.reject(requestCancelled),
		);

		const outcome = await clientWaitForDiagnostics(state, FILE, BUDGET, {
			pullOnly: true,
		});

		expect(outcome).toBe("deadline-expired");
		expect(pulls).toHaveLength(1);
		expect(state.pullFailureHistory).toHaveLength(1);
		expect(failedPullCount()).toBe(1);
	});

	it("does not re-ask when the cancellation leaves less than the usable budget", async () => {
		vi.useFakeTimers();
		const state = pullState();
		const pulls = installSendRequest(state, (n) =>
			n === 1
				? new Promise((_resolve, reject) =>
						setTimeout(() => reject(CANCELLED({ retriggerRequest: true })), 97),
					)
				: Promise.resolve({ kind: "full", items: [FINDING] }),
		);
		const wait = clientWaitForDiagnostics(state, FILE, 100, {
			pullOnly: true,
		});

		await vi.advanceTimersByTimeAsync(100);

		expect(await wait).toBe("deadline-expired");
		expect(pulls).toHaveLength(1);
		expect(state.pullFailureHistory).toHaveLength(0);
		expect(failedPullCount()).toBe(0);
	});

	it("re-asks a cancelled workspace/diagnostic pull once and stores the report", async () => {
		const state = workspacePullState();
		const pulls = installSendRequest(
			state,
			(n) =>
				n === 1
					? Promise.reject(CANCELLED({ retriggerRequest: true }))
					: Promise.resolve({
							items: [
								{
									uri: "file:///project/app.ts",
									kind: "full",
									items: [FINDING],
								},
							],
						}),
			"workspace/diagnostic",
		);

		const result = await clientRequestWorkspaceDiagnostics(state, BUDGET);

		expect(pulls).toHaveLength(2);
		expect(result?.map((entry) => entry.diagnostics)).toEqual([[FINDING]]);
		expect(state.pullFailureHistory).toHaveLength(0);
		expect(failedPullCount()).toBe(0);
	});

	it("records one failure when a workspace pull is cancelled a second time", async () => {
		const state = workspacePullState();
		const pulls = installSendRequest(
			state,
			() => Promise.reject(CANCELLED({ retriggerRequest: true })),
			"workspace/diagnostic",
		);

		const result = await clientRequestWorkspaceDiagnostics(state, BUDGET);

		expect(result).toBeUndefined();
		expect(pulls).toHaveLength(2);
		expect(state.pullFailureHistory).toHaveLength(1);
		expect(failedPullCount()).toBe(1);
	});

	it("spends only the caller's remaining budget on the re-ask", async () => {
		vi.useFakeTimers();
		const state = pullState();
		const pulls = installSendRequest(state, (n) =>
			n === 1
				? new Promise((_resolve, reject) =>
						setTimeout(() => reject(CANCELLED({ retriggerRequest: true })), 80),
					)
				: new Promise(() => {}),
		);
		let settled = false;
		const wait = clientWaitForDiagnostics(state, FILE, 100, {
			pullOnly: true,
		}).then((outcome) => {
			settled = true;
			return outcome;
		});

		await vi.advanceTimersByTimeAsync(100);

		expect(pulls).toHaveLength(2);
		expect(settled).toBe(true);
		expect(await wait).toBe("deadline-expired");
	});

	it("does not re-ask a server that declares a deviation from the retrigger rule", async () => {
		const state = pullState({
			answerRules: answerRulesFor(
				"typescript",
				undefined,
				{
					SERVER_CANCELLED_RETRIGGER: {
						rule: "SERVER_CANCELLED_RETRIGGER",
						observed:
							"test server ignores retriggerRequest and keeps cancelling",
						measuredIn: {
							probe: "server-cancelled-retrigger",
							server: "test",
							asOf: "2026-12-17",
							evidence: "test fixture",
						},
					},
				},
				undefined,
			),
		});
		const pulls = installSendRequest(state, (n) =>
			n === 1
				? Promise.reject(CANCELLED({ retriggerRequest: true }))
				: Promise.resolve({ kind: "full", items: [FINDING] }),
		);

		const outcome = await clientWaitForDiagnostics(state, FILE, BUDGET, {
			pullOnly: true,
		});

		expect(outcome).toBe("deadline-expired");
		expect(pulls).toHaveLength(1);
		expect(state.pullFailureHistory).toHaveLength(0);
		expect(failedPullCount()).toBe(0);
		expect(state.evidence.documentPullDiagnostics.get(KEY)).toBeUndefined();
	});
});
