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
	recordPublicationReceipt,
	readStoredAnswer,
} from "../../../clients/lsp/diagnostic-evidence.js";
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
		});
		expect(readStoredAnswer(state, KEY)).toMatchObject({
			kind: "clean",
			basis: "versioned-current",
		});
	});

	// Recurrence (#6524): groovy-language-server clears files nobody sent. A
	// clear that names its version says which text it read; one for a file never
	// sent answers nothing.
	it("takes a clear that names the current version from a server that clears unsent files", async () => {
		const { state, publish } = harness();
		state.answerRules = { ...state.answerRules!, clearsUnsentFiles: true };
		await open(state, "b0");
		publish({ uri: URI, version: 0, diagnostics: [FINDING] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		publish({ uri: URI, version: 0, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(readStoredAnswer(state, KEY)).toMatchObject({ kind: "clean" });
	});

	it("stores no clear of a file that was never sent from such a server", async () => {
		const { state, publish } = harness();
		state.answerRules = { ...state.answerRules!, clearsUnsentFiles: true };
		publish({ uri: URI, diagnostics: [] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(state.evidence.pushDiagnostics.has(KEY)).toBe(false);
	});
});
