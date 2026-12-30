// flake-shape: in-process-mock — the send ledger runs through the real client state, publish handler and wait; only the JSON-RPC transport is a double
/**
 * #6230 L2: the per-path send ledger binds a version-less publish to its send
 * ordinal. The wait and the stored reading consume the same reading.
 */
import * as path from "node:path";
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
	retirePullSource,
	storePullSourceDiagnostics,
} from "../../../clients/lsp/diagnostic-evidence.js";
import { TSSERVER_REQUEST_COMMAND } from "../../../clients/lsp/tsserver-sync.js";
import { normalizeMapKey, pathToUri } from "../../../clients/path-utils.js";
import { createMockState } from "./mock-client-state.js";

const FILE = path.resolve("/project/src/ledger.ts");
const KEY = normalizeMapKey(FILE);
const URI = pathToUri(FILE);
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

	// Recurrence (#6717 bot review): the serial was stamped by the shared version
	// bump, so a source the server withdrew read as an answer from it.
	it("numbers a publication as an answer, but not a retired pull source", async () => {
		const { state, publish } = harness();
		await open(state, "a");
		const serial = () => state.evidence.sendLedgers.get(KEY)?.answerSerial;
		publish({ uri: URI, diagnostics: [FINDING] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		const published = serial();
		expect(published ?? 0).toBeGreaterThan(0);
		storePullSourceDiagnostics(state, KEY, "types", [FINDING]);
		retirePullSource(state, "types");
		expect(serial()).toBe(published);
	});

	// Recurrence (#6717 bot review): the counter started over in a reloaded
	// module copy, so its answers read as older than the requests before them.
	it("a second module evaluation continues the answer serial", async () => {
		const { state, publish } = harness();
		await open(state, "a");
		publish({ uri: URI, diagnostics: [FINDING] });
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		const first = state.evidence.sendLedgers.get(KEY)?.answerSerial ?? 0;
		vi.resetModules();
		const second = await import("../../../clients/lsp/diagnostic-evidence.js");
		second.storePullSourceDiagnostics(state, KEY, undefined, [FINDING]);
		second.datePullAnswer(state, KEY, undefined, Date.now(), undefined);
		expect(state.evidence.sendLedgers.get(KEY)?.answerSerial).toBe(first + 1);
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

	// Recurrence (#6549): the empty answer to an older send arrived after the
	// latest one and read as its clean answer.
	describe("an empty set while an older send is owed its answer", () => {
		const send = (state: LSPClientState, text: string) =>
			handleNotifyChange(state, FILE, text);
		/** Opened and answered, then `b1` sent and not answered. */
		async function oneOwed(advertised: string[] = []) {
			const h = harness();
			for (const command of advertised) h.state.advertisedCommands.add(command);
			await open(h.state, "b0");
			h.publish({ uri: URI, diagnostics: [] });
			await send(h.state, "b1");
			const empty = async () => {
				h.publish({ uri: URI, diagnostics: [] });
				await vi.advanceTimersByTimeAsync(QUIET_MS);
				return readStoredAnswer(h.state, KEY).kind;
			};
			return { ...h, empty };
		}

		it("is no answer until each send has its own", async () => {
			const { state, empty } = await oneOwed();
			await send(state, "b2");
			expect(await empty()).toBe("unconfirmed");
			expect(await empty()).toBe("clean");
		});

		it("a finding counts at once, whichever send it answers", async () => {
			const { state, publish } = await oneOwed();
			await send(state, "b2");
			const range = {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			};
			publish({
				uri: URI,
				diagnostics: [{ severity: 1, message: "E", range }],
			});
			await vi.advanceTimersByTimeAsync(QUIET_MS);
			expect(readStoredAnswer(state, KEY)).toMatchObject({
				kind: "finding",
				pushBinding: "current",
			});
		});

		// Measured: taplo publishes three empty sets for each clean change, so
		// their count says nothing about which change the last one answers.
		it("from a server that says one answer several times is one after a quiet spell", async () => {
			const { state, publish, empty } = await oneOwed();
			publish({ uri: URI, diagnostics: [] });
			publish({ uri: URI, diagnostics: [] });
			await send(state, "b2");
			await send(state, "b3");
			await vi.advanceTimersByTimeAsync(600);
			expect(await empty()).toBe("unconfirmed");
			const wait = clientWaitForDiagnostics(state, FILE, 5_000, {
				minVersion: diagnosticsVersionForPath(state, KEY),
			});
			const startedAt = Date.now();
			const settledAt = wait.then(() => Date.now() - startedAt);
			expect(await empty()).toBe("unconfirmed");
			// Waiting makes it count, so nobody has to send the file again.
			expect(answerBacklogForPath(state, KEY).recoveryOwed).toBe(false);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await wait).toBe("answered");
			expect(await settledAt).toBeLessThan(2_000);
			expect(readStoredAnswer(state, KEY).kind).toBe("clean");
		});

		it.each([
			["twice as long as the answer took", 1_200, "clean"],
			["for less", 1_100, "unconfirmed"],
		])(
			"a server quiet since its last answer, %s: the next empty set reads %s",
			async (_case, quietMs, kind) => {
				const { state, empty } = await oneOwed();
				await send(state, "b2");
				await vi.advanceTimersByTimeAsync(600);
				expect(await empty()).toBe("unconfirmed");
				await vi.advanceTimersByTimeAsync(quietMs - QUIET_MS);
				await send(state, "b3");
				expect(await empty()).toBe(kind);
			},
		);

		it.each([
			["", [], 9_999, "unconfirmed"],
			["", [], 10_000, "clean"],
			[" that can be asked", [TSSERVER_REQUEST_COMMAND], 10_000, "unconfirmed"],
		])(
			"a server%s that never answered a send",
			async (_case, commands, quietMs, kind) => {
				const { state, empty } = await oneOwed(commands);
				await vi.advanceTimersByTimeAsync(quietMs);
				await send(state, "b2");
				expect(await empty()).toBe(kind);
			},
		);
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
