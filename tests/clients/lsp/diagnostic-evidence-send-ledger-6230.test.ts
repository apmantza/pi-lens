// flake-shape: in-process-mock — the send ledger runs through the real client state, publish handler and wait; only the JSON-RPC transport is a double
/**
 * #6230 L2: the per-path send ledger binds a version-less publish to its send
 * ordinal. The wait and the stored reading consume the same reading.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clientWaitForDiagnostics,
	diagnosticsVersionForPath,
	handleNotifyChange,
	handleNotifyOpen,
	publicationCountsForPath,
	type LSPClientState,
	type LSPDiagnostic,
	setupIncomingHandlers,
} from "../../../clients/lsp/client.js";
import {
	answerBacklogForPath,
	hasUnwithdrawnPushFinding,
	noteSendJudged,
	noteSendsRead,
	rebaselineForRulesRefresh,
	recordPublicationReceipt,
	readStoredAnswer,
} from "../../../clients/lsp/diagnostic-evidence.js";
import { readLateAuxRearmTtlMs } from "../../../clients/lsp/pending-aux-coverage.js";
import { hashContentBytes } from "../../../clients/content-stamp.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { createMockState } from "./mock-client-state.js";

const FILE = "/project/src/ledger.ts";
const KEY = normalizeMapKey(FILE);
const URI = `file://${FILE}`;
const QUIET_MS = 150;
const OPENGREP_QUIET_MS = 300;
const WAIT_MS = 2_000;
const FINDING: LSPDiagnostic = {
	severity: 1,
	message: "ledger finding",
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
};

type Publish = (params: {
	uri: string;
	diagnostics?: LSPDiagnostic[];
	version?: number;
}) => void;

function harness(serverId?: string): {
	state: LSPClientState;
	publish: Publish;
} {
	const state = createMockState(serverId ? { serverId } : undefined);
	setupIncomingHandlers(state, {});
	const calls = vi.mocked(state.connection.onNotification).mock
		.calls as unknown as Array<[string, Publish]>;
	const publish = calls.find(
		(call) => call[0] === "textDocument/publishDiagnostics",
	)?.[1] as Publish;
	return { state, publish };
}

const bytesHash = (text: string) => hashContentBytes(Buffer.from(text));

async function open(state: LSPClientState, content: string): Promise<void> {
	await handleNotifyOpen(state, FILE, content, "plaintext");
}

describe("#6230 L2 send ledger", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("does not let B1's finding settle B2's wait", async () => {
		const { state, publish } = harness();
		await open(state, "b0");
		await handleNotifyChange(state, FILE, "b1");
		// B1's finding arrives before send 2 goes out, so it stays bound to
		// B1's ordinal and cannot settle B2's wait.
		publish({ uri: URI, diagnostics: [FINDING] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		// preserveDiagnostics keeps B1's stored finding across B2's send.
		await handleNotifyOpen(state, FILE, "b2", "plaintext", true);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "finding",
			pushBinding: "unattributed",
		});
		const wait = clientWaitForDiagnostics(state, FILE, WAIT_MS);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		expect(await wait).toBe("deadline-expired");
	});

	it("settles a dirty send's wait on its own publish after a silent clean send", async () => {
		const { state, publish } = harness();
		await open(state, "clean 0");
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		// Send 1 is clean-to-clean: the server publishes nothing, so its send
		// stays owed when send 2 (dirty) goes out.
		await handleNotifyChange(state, FILE, "clean 1");
		await handleNotifyChange(state, FILE, "dirty 2");
		// The publish arriving after send 2 answers send 2, not the older owed
		// send, and settles the send-2 wait.
		publish({ uri: URI, diagnostics: [FINDING] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		const wait = clientWaitForDiagnostics(state, FILE, WAIT_MS);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		expect(await wait).toBe("answered");
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "finding",
			pushBinding: "current",
		});
	});

	it("reads an older stored version-less answer as unattributed after a newer send", async () => {
		const { state, publish } = harness();
		await open(state, "b0");
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "clean",
			basis: "attributed",
		});
		const baseline = diagnosticsVersionForPath(state, KEY);
		// preserveDiagnostics keeps the older stored answer across the resync.
		await handleNotifyOpen(state, FILE, "b2", "plaintext", true);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "unconfirmed",
			rule: "PUBLISH_VERSION",
			reason: "unattributed",
		});
		const wait = clientWaitForDiagnostics(state, FILE, WAIT_MS, {
			minVersion: baseline,
		});
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		expect(await wait).toBe("deadline-expired");
	});

	it("does not read a pre-send stored answer as clean after a later fallback open", async () => {
		const { state, publish } = harness();
		// A server may publish for a path before any send exists (workspace
		// files). The receipt pairs to ordinal 0; a later send is ordinal 1.
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(publicationCountsForPath(state, KEY).sent).toBe(0);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "clean",
			basis: "attributed",
		});
		await handleNotifyChange(state, FILE, "b1");
		expect(publicationCountsForPath(state, KEY).sent).toBe(1);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "unconfirmed",
			rule: "PUBLISH_VERSION",
			reason: "unattributed",
		});
	});

	it("does not count a receipt against a send made after it arrived", async () => {
		const { state, publish } = harness();
		await open(state, "b0");
		await handleNotifyChange(state, FILE, "b1");
		publish({ uri: URI, diagnostics: [] });
		// The receipt is still in its quiet window when B2 is sent; the
		// preserveDiagnostics resync keeps that window alive across the send.
		await handleNotifyOpen(state, FILE, "b2", "plaintext", true);
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "unconfirmed",
			rule: "PUBLISH_VERSION",
			reason: "unattributed",
		});
	});

	it("caps a receipt at the send sequence present when it arrived", async () => {
		const { state } = harness();
		await open(state, "b0");
		await handleNotifyChange(state, FILE, "b1");
		await handleNotifyChange(state, FILE, "b2");
		expect(publicationCountsForPath(state, KEY).sent).toBe(3);
		recordPublicationReceipt(state, KEY, undefined, 3);
		expect(publicationCountsForPath(state, KEY).published).toBe(1);
		// A receipt that arrived while only send 1 had left cannot credit send 2.
		recordPublicationReceipt(state, KEY, undefined, 1);
		expect(publicationCountsForPath(state, KEY).published).toBe(1);
	});

	it("does not credit a send as lost at the wait budget", async () => {
		const { state, publish } = harness();
		await open(state, "b0");
		await handleNotifyChange(state, FILE, "b1");
		const first = clientWaitForDiagnostics(state, FILE, 2_000);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(await first).toBe("deadline-expired");
		// The wait budget credited nothing: B1's answer still arrives as B1's
		// receipt, and a later send makes that stored answer older.
		expect(publicationCountsForPath(state, KEY)).toEqual({
			sent: 2,
			published: 0,
		});
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(publicationCountsForPath(state, KEY)).toEqual({
			sent: 2,
			published: 1,
		});
		await handleNotifyOpen(state, FILE, "b2", "plaintext", true);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "unconfirmed",
			rule: "PUBLISH_VERSION",
			reason: "unattributed",
		});
	});

	it("refuses the silence fallback for an unconfirmed stored reading", async () => {
		const { state, publish } = harness();
		await open(state, "b0");
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		// preserveDiagnostics keeps the stored empty answer across a newer
		// send, so it reads unconfirmed and must refuse the silence fallback.
		await handleNotifyOpen(state, FILE, "b1", "plaintext", true);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "unconfirmed",
			rule: "PUBLISH_VERSION",
			reason: "unattributed",
		});
		expect(hasUnwithdrawnPushFinding(state, KEY)).toBe(true);
	});

	it("settles a wait on a fresh pulled finding beside an unattributed push", async () => {
		const { state, publish } = harness();
		await open(state, "b0");
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		// preserveDiagnostics keeps the empty push as an older, unattributed
		// answer across the newer send while a fresh pull arrives.
		await handleNotifyOpen(state, FILE, "b1", "plaintext", true);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "unconfirmed",
			rule: "PUBLISH_VERSION",
			reason: "unattributed",
		});
		const minVersion = diagnosticsVersionForPath(state, KEY);
		const pulled = [FINDING];
		const { storePullSourceDiagnostics, stampPullAnswer } =
			await import("../../../clients/lsp/diagnostic-evidence.js");
		storePullSourceDiagnostics(state, KEY, undefined, pulled);
		stampPullAnswer(state, KEY, pulled, false);
		const wait = clientWaitForDiagnostics(state, FILE, WAIT_MS, { minVersion });
		await vi.advanceTimersByTimeAsync(0);
		expect(await wait).toBe("answered");
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "finding",
			pushBinding: "unattributed",
		});
	});

	it("owes recovery only once an out-of-order burst's answer debt reaches zero", async () => {
		const { state, publish } = harness("opengrep");
		await open(state, "b0");
		await handleNotifyChange(state, FILE, "b1");
		// Both sends are owed, and the burst has marked the ledger ambiguous.
		publish({ uri: URI, diagnostics: [FINDING] });
		await vi.advanceTimersByTimeAsync(OPENGREP_QUIET_MS);
		expect(answerBacklogForPath(state, KEY)).toEqual({
			owedSends: 1,
			unattributed: true,
			recoveryOwed: false,
		});
		// The second receipt finishes the burst; waiting cannot repair the
		// attribution, so one fresh send of the latest content is owed.
		publish({ uri: URI, diagnostics: [FINDING] });
		await vi.advanceTimersByTimeAsync(OPENGREP_QUIET_MS);
		expect(answerBacklogForPath(state, KEY)).toEqual({
			owedSends: 0,
			unattributed: true,
			recoveryOwed: true,
		});
	});

	it("does not owe recovery while an ambiguous receipt is still owed", async () => {
		const { state, publish } = harness("opengrep");
		await open(state, "b0");
		await handleNotifyChange(state, FILE, "b1");
		publish({ uri: URI, diagnostics: [FINDING] });
		await vi.advanceTimersByTimeAsync(OPENGREP_QUIET_MS);
		expect(answerBacklogForPath(state, KEY)).toEqual({
			owedSends: 1,
			unattributed: true,
			recoveryOwed: false,
		});
	});

	it("does not owe recovery for an attributed version-less answer", async () => {
		const { state, publish } = harness();
		await open(state, "b0");
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(OPENGREP_QUIET_MS);
		expect(answerBacklogForPath(state, KEY)).toEqual({
			owedSends: 0,
			unattributed: false,
			recoveryOwed: false,
			currentAnswer: true,
			about: { hash: bytesHash("b0"), named: false },
		});
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "clean",
			basis: "attributed",
		});
	});

	it("keeps a versioned no-change edit on the version check without recovery", async () => {
		const { state, publish } = harness();
		await open(state, "b0");
		publish({ uri: URI, version: 0, diagnostics: [FINDING] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "finding",
			pushBinding: "current",
		});
		// Re-sending the same bytes with diagnostics preserved advances the
		// document version; the old stamped answer is older-version, not
		// unattributed, and the ledger adds no ambiguity mark.
		await handleNotifyOpen(state, FILE, "b0", "plaintext", true);
		expect(publicationCountsForPath(state, KEY)).toEqual({
			sent: 2,
			published: 1,
		});
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "finding",
			pushBinding: "older-version",
		});
		expect(answerBacklogForPath(state, KEY)).toEqual({
			owedSends: 1,
			unattributed: false,
			recoveryOwed: false,
		});
	});

	it("does not owe recovery for a versioned answer", async () => {
		const { state, publish } = harness();
		await open(state, "b0");
		publish({ uri: URI, version: 0, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(OPENGREP_QUIET_MS);
		expect(answerBacklogForPath(state, KEY)).toEqual({
			owedSends: 0,
			unattributed: false,
			recoveryOwed: false,
			currentAnswer: true,
			about: { hash: bytesHash("b0"), named: true },
		});
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "clean",
			basis: "versioned-current",
		});
	});

	// Recurrence (#6534 review 1): a clean answer to an older send was read as
	// one about the file on disk, and it opened the commit gate on a broken file.
	describe("which bytes a version-less answer is about (#6417)", () => {
		type Harness = ReturnType<typeof harness>;
		const change = (h: Harness, text: string) =>
			handleNotifyChange(h.state, FILE, text);
		const answer = async (h: Harness, version?: number) => {
			h.publish({
				uri: URI,
				diagnostics: [],
				...(version === undefined ? {} : { version }),
			});
			await vi.advanceTimersByTimeAsync(OPENGREP_QUIET_MS);
		};
		const about = (h: Harness) => answerBacklogForPath(h.state, KEY).about;
		const only = (text: string) => ({ hash: bytesHash(text), named: false });

		it.each<[string, (h: Harness) => Promise<unknown>, string | undefined]>([
			["one send, one answer", (h) => answer(h), "b0"],
			[
				"an answer before each send",
				async (h) => {
					await answer(h);
					await change(h, "b1");
					await answer(h);
				},
				"b1",
			],
			[
				"one answer while two sends are out",
				async (h) => {
					await change(h, "b1");
					await answer(h);
				},
				undefined,
			],
			[
				"two answers for two sends: both can be about the first",
				async (h) => {
					await change(h, "b1");
					await answer(h);
					await answer(h);
				},
				undefined,
			],
			[
				"an older send past the late-answer bound",
				async (h) => {
					await vi.advanceTimersByTimeAsync(readLateAuxRearmTtlMs() + 1);
					await change(h, "b1");
					await answer(h);
				},
				"b1",
			],
			[
				"an older send the touch already judged",
				async (h) => {
					noteSendJudged(h.state, KEY, bytesHash("b0"));
					await change(h, "b1");
					await answer(h);
				},
				"b1",
			],
			[
				"a touch that judged an older send than the latest",
				async (h) => {
					await change(h, "b1");
					noteSendJudged(h.state, KEY, bytesHash("b0"));
					await change(h, "b2");
					await answer(h);
				},
				undefined,
			],
			[
				"the same bytes sent again while an older send is out",
				async (h) => {
					await change(h, "b1");
					await change(h, "b1");
					await answer(h);
				},
				undefined,
			],
			[
				"an older send whose version was named",
				async (h) => {
					await answer(h, 0);
					await change(h, "b1");
					await answer(h);
				},
				"b1",
			],
			[
				"a named older version while the latest send is out",
				async (h) => {
					await change(h, "b1");
					await answer(h, 0);
					await change(h, "b2");
					await answer(h);
				},
				undefined,
			],
			[
				"the same bytes sent twice, one answer",
				async (h) => {
					await change(h, "b0");
					await answer(h);
				},
				"b0",
			],
			[
				"the same bytes sent twice, both answered before the next send",
				async (h) => {
					await change(h, "b0");
					await answer(h);
					await answer(h);
					await change(h, "b1");
					await answer(h);
				},
				"b1",
			],
			[
				"the same bytes sent twice, one answer still out at the next send",
				async (h) => {
					await change(h, "b0");
					await answer(h);
					await change(h, "b1");
					await answer(h);
				},
				undefined,
			],
			[
				"a rules refresh, which republishes an answered send",
				async (h) => {
					await answer(h);
					rebaselineForRulesRefresh(h.state);
					await change(h, "b1");
					await answer(h);
				},
				undefined,
			],
		])("%s", async (_case, steps, text) => {
			const h = harness();
			await open(h.state, "b0");
			await steps(h);
			expect(about(h)).toEqual(text === undefined ? undefined : only(text));
		});

		it("a reply that proves the server read every send", async () => {
			const h = harness("yaml");
			await open(h.state, "b0");
			await change(h, "b1");
			noteSendsRead(h.state, KEY);
			await answer(h);
			expect(about(h)).toEqual(only("b1"));
			await change(h, "b2");
			await answer(h);
			expect(about(h)).toEqual(only("b2"));
		});

		it("a version names the bytes", async () => {
			const h = harness();
			await open(h.state, "b0");
			await change(h, "b1");
			await answer(h, 1);
			expect(about(h)).toEqual({ hash: bytesHash("b1"), named: true });
		});
	});
});
