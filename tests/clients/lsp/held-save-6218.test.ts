/**
 * #6218: a server that declares `didSaveOvertakesChange` gets each didSave
 * only once it has answered the change the save is for.
 *
 * Recurrence this file prevents: fsautocomplete 0.87.0 handles a didSave
 * before the didChange sent ahead of it. pi-lens sent the two in one breath,
 * so the ranged change (computed on the mid-write snapshot) was applied to the
 * saved text a second time, and a balanced 249-line file read as
 * `L250: #endif has no matching #if`, stamped with the current version. The
 * edit and the commit were refused for the session. The orders here are the
 * wire's (tests/fixtures/lsp-wait-measurements/fsharp-save-order-6218.json).
 *
 * Real: `handleNotifyOpen`, `handleNotifySave`, the notify queue, `sendDidSave`
 * and the `publishDiagnostics` handler of `setupIncomingHandlers`. The one
 * double is `state.connection`, the JSON-RPC transport; the assertions read
 * the frames it was handed.
 */
import { openDocumentRecords } from "../../support/lsp-open-documents.js";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	handleNotifyOpen,
	handleNotifySave,
	type LSPClientState,
	setupIncomingHandlers,
} from "../../../clients/lsp/client.js";
import { normalizeMapKey, pathToUri } from "../../../clients/path-utils.js";
import { TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL } from "../../../clients/lsp/sync-kind.js";
import { createMockState } from "./mock-client-state.js";
import {
	resetWorkspaceDiagnosticsCacheSession,
	workspaceFileCreatedAtFor,
} from "../../../clients/lsp/workspace-diagnostics-session.js";

const FILE = path.join(path.parse(process.cwd()).root, "project", "Facts.fs");
const URI = pathToUri(FILE);
/** The reporter's two documents: the mid-write snapshot, then the real bytes. */
const SNAPSHOT = "module Facts\nlet a = 1\n#endif\n";
const REAL = "module Facts\n#if DEBUG\nlet a = 1\n#endif\n";

function arm(serverId = "fsharp") {
	const state: LSPClientState = createMockState({ serverId });
	// fsautocomplete's `initialize` reply: Incremental, `save.includeText`.
	state.syncKind = TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL;
	state.saveOptions = { includeText: true };
	setupIncomingHandlers(state, {});
	const handlers = new Map(
		vi.mocked(state.connection.onNotification).mock.calls as unknown as Array<
			[string, (params: unknown) => void]
		>,
	);
	return {
		state,
		/** A saved touch, as the post-write sync and the runner send it. */
		touch: (content: string) =>
			handleNotifyOpen(state, FILE, content, "fsharp", false, true, true),
		/** A publish, then a macrotask so a save it released reaches the wire
		 *  through the path's queue. */
		publish: async (version: number) => {
			handlers.get("textDocument/publishDiagnostics")?.({
				uri: URI,
				version,
				diagnostics: [],
			});
			await new Promise((resolve) => setImmediate(resolve));
		},
		/** Holds the transport write of the didChange stamped `version`:
		 *  `started` settles once that write is handed to the transport, and
		 *  `finish` lets it complete. Every send is still recorded. */
		holdChangeWrite: (version: number) => {
			let finish: () => void = () => {};
			let begin: () => void = () => {};
			const written = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const started = new Promise<void>((resolve) => {
				begin = resolve;
			});
			vi.mocked(state.connection.sendNotification).mockImplementation((async (
				method: string,
				params: { textDocument?: { version?: number } },
			) => {
				if (
					method === "textDocument/didChange" &&
					params.textDocument?.version === version
				) {
					begin();
					await written;
				}
			}) as never);
			return { started, finish: () => finish() };
		},
		/** Each notification the server was sent: method, version, text. */
		wire: () =>
			vi
				.mocked(state.connection.sendNotification)
				.mock.calls.map(([method, params]) => {
					const p = params as {
						textDocument?: { version?: number };
						text?: string;
					};
					return [
						String(method),
						p.textDocument?.version ?? null,
						p.text ?? null,
					];
				}),
	};
}

/** A document other than FILE; the retained-text cap counts each one. */
const OTHER = (i: number) =>
	path.join(path.parse(process.cwd()).root, "project", `Other${i}.fs`);

/**
 * Sends 128 documents past FILE, so the retained-text cap evicts FILE's text
 * (its oldest entry) through the record rewrite in `recordSentContent`.
 */
async function evictFileText(s: ReturnType<typeof arm>): Promise<void> {
	for (let i = 0; i < 128; i++) {
		await handleNotifyOpen(
			s.state,
			OTHER(i),
			"let x = 1\n",
			"fsharp",
			false,
			true,
			false,
		);
	}
	expect(
		openDocumentRecords(s.state).documentContentHashes.get(
			normalizeMapKey(FILE),
		)?.text,
	).toBeUndefined();
}

afterEach(() => {
	vi.restoreAllMocks();
});

function didSaveStamp(state: LSPClientState, filePath = FILE): number {
	return workspaceFileCreatedAtFor(
		(id) => id === state.serverId,
		(candidate) => normalizeMapKey(candidate) === normalizeMapKey(state.root),
		(creation) =>
			creation.path === normalizeMapKey(filePath) &&
			creation.sentTo === "holders",
	);
}

describe("#6218: didSave waits for the answer to its change (didSaveOvertakesChange)", () => {
	it("sends the save of a change only after a publish stamped with its version", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		// A didOpen and its save answer right at once (`v0 10@247`, 4 of 4 raw).
		expect(s.wire()).toEqual([
			["textDocument/didOpen", 0, null],
			["textDocument/didSave", null, SNAPSHOT],
		]);
		await s.publish(0);
		await s.touch(REAL);
		// The reporter's order: the change goes out alone, and a publish stamped
		// with the older version (fsautocomplete's late answer) releases nothing.
		await s.publish(0);
		expect(s.wire()).toEqual([
			["textDocument/didOpen", 0, null],
			["textDocument/didSave", null, SNAPSHOT],
			["textDocument/didChange", 1, null],
		]);
		await s.publish(1);
		expect(s.wire().slice(3)).toEqual([["textDocument/didSave", null, REAL]]);
		// One save per send: the server's further publishes of the version send
		// no second save.
		await s.publish(1);
		expect(s.wire()).toHaveLength(4);
	});

	it("sends a save at once for a version the server already answered", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		vi.mocked(s.state.connection.sendNotification).mockClear();
		await handleNotifySave(s.state, FILE);
		expect(s.wire()).toEqual([["textDocument/didSave", null, null]]);
	});

	it("drops a held save once a newer send replaced the bytes it saves", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		// An unsaved send of newer bytes (a background touch) before any answer.
		await handleNotifyOpen(
			s.state,
			FILE,
			SNAPSHOT,
			"fsharp",
			false,
			true,
			false,
		);
		await s.publish(1);
		await s.publish(2);
		expect(s.wire().map(([method]) => method)).toEqual([
			"textDocument/didOpen",
			"textDocument/didSave",
			"textDocument/didChange",
			"textDocument/didChange",
		]);
	});

	// Recurrence (r3 fold on #6222): the explicit `lens_diagnostics` query sends
	// a didOpen and then a didSave with no didChange; the r2 hold engaged on the
	// unanswered didOpen and the save never reached the wire.
	it("sends a standalone save at once when no change is in flight", async () => {
		const s = arm();
		await handleNotifyOpen(s.state, FILE, REAL, "fsharp", false, true, false);
		await handleNotifySave(s.state, FILE);
		expect(s.wire()).toEqual([
			["textDocument/didOpen", 0, null],
			["textDocument/didSave", null, null],
		]);
	});

	// Found on the real server in this round: the queue's owed-save call carries
	// no text and re-held the save without it, and fsautocomplete then got a
	// save with no `text` (a textless save makes it throw in SaveDocument).
	it("keeps the held text when the queue's owed save re-holds it", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		await handleNotifySave(s.state, FILE, true);
		await s.publish(1);
		expect(s.wire().slice(2)).toEqual([
			["textDocument/didChange", 1, null],
			["textDocument/didSave", null, REAL],
		]);
	});

	it("holds caller text that matches the change when a save-only call re-holds it", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await handleNotifyOpen(s.state, FILE, REAL, "fsharp", false, true, false);
		vi.mocked(s.state.connection.sendNotification).mockClear();
		await expect(handleNotifySave(s.state, FILE, false, REAL)).resolves.toBe(
			true,
		);
		expect(s.wire()).toEqual([]);
		await s.publish(1);
		expect(s.wire()).toEqual([["textDocument/didSave", null, REAL]]);
	});

	it("leaves a server without the deviation its save in the same breath", async () => {
		const s = arm("typescript");
		await s.touch(SNAPSHOT);
		await s.touch(REAL);
		expect(s.wire()).toEqual([
			["textDocument/didOpen", 0, null],
			["textDocument/didSave", null, SNAPSHOT],
			["textDocument/didChange", 1, null],
			["textDocument/didSave", null, REAL],
		]);
	});

	// Recurrence (verify r2 N1 on #6222): the eviction rewrite in
	// `recordSentContent` rebuilt a document's record without its held-save
	// fields once its text was evicted; without the in-flight mark a standalone
	// save overtakes the change it saves, the #6218 reorder.
	it("still holds a standalone save behind a change in flight after eviction past 128 documents", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await handleNotifyOpen(s.state, FILE, REAL, "fsharp", false, true, false);
		await evictFileText(s);
		vi.mocked(s.state.connection.sendNotification).mockClear();
		await handleNotifySave(s.state, FILE);
		expect(s.wire()).toEqual([]);
		await s.publish(1);
		expect(s.wire()).toEqual([["textDocument/didSave", null, null]]);
	});

	// Recurrence (verify r2 N1 on #6222): the same rewrite dropped `heldSave`, so
	// the publish that answered the in-flight version released nothing and the
	// save was lost after eviction.
	it("releases a save held before eviction when the server answers its version", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		expect(s.wire()).toEqual([
			["textDocument/didOpen", 0, null],
			["textDocument/didSave", null, SNAPSHOT],
			["textDocument/didChange", 1, null],
		]);
		await evictFileText(s);
		vi.mocked(s.state.connection.sendNotification).mockClear();
		await s.publish(1);
		expect(s.wire()).toEqual([["textDocument/didSave", null, REAL]]);
	});

	// Recurrence (CodeRabbit on #6222, reproduced in r5): a publish of v1 that
	// lands while change v2's write is still on the transport matched the
	// record (still v1) and sent v1's save outside the queue, behind change
	// v2. fsautocomplete then took the old text as the document's bytes and
	// published S's error stamped v2 (1 of 3 raw runs).
	it("drops a held save whose publish lands while a newer change is being written", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		const write = s.holdChangeWrite(2);
		const newer = s.touch(SNAPSHOT);
		await write.started;
		await s.publish(1);
		write.finish();
		await newer;
		await s.publish(2);
		expect(s.wire().slice(2)).toEqual([
			["textDocument/didChange", 1, null],
			["textDocument/didChange", 2, null],
			["textDocument/didSave", null, SNAPSHOT],
		]);
	});

	// The same window with a newer touch queued behind the one being written:
	// the release must neither send the old save nor take the queued entry's
	// place, and it must not hand that unsaved touch a save (#3405).
	it("leaves a queued unsaved touch its change and no save when an old version is answered", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		const write = s.holdChangeWrite(2);
		const unsaved = (content: string) =>
			handleNotifyOpen(s.state, FILE, content, "fsharp", false, true, false);
		const writing = unsaved(SNAPSHOT);
		await write.started;
		const queued = unsaved(REAL + "// queued\n");
		await s.publish(1);
		write.finish();
		await Promise.all([writing, queued]);
		await s.publish(3);
		expect(s.wire().slice(2)).toEqual([
			["textDocument/didChange", 1, null],
			["textDocument/didChange", 2, null],
			["textDocument/didChange", 3, null],
		]);
	});

	// #6222 r5 (R5-2): a released save that fails is not retried at once, as a
	// standalone save's failure is. It leaves no save evidence, so the next
	// saved touch of the same bytes still owes the save and sends it.
	it("owes the save again after a released save fails to leave", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		vi.mocked(s.state.connection.sendNotification).mockImplementationOnce(
			(async () => {
				throw new Error("write failed");
			}) as never,
		);
		await s.publish(1);
		// No save evidence for these bytes: the failed release wrote none.
		const record = openDocumentRecords(s.state).documentContentHashes.get(
			normalizeMapKey(FILE),
		);
		expect(record?.savedHash).not.toBe(record?.hash);
		vi.mocked(s.state.connection.sendNotification).mockClear();
		await handleNotifySave(s.state, FILE, true);
		expect(s.wire()).toEqual([["textDocument/didSave", null, null]]);
	});

	// #6222 r5: a queued owed save already pending when the publish lands takes
	// the release's place in the queue. It carries no text, and a textless save
	// makes fsautocomplete throw, so the save that goes out carries the held
	// text and consumes it.
	it("sends the held text with a queued owed save that the release joins", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		const owed = handleNotifySave(s.state, FILE, true);
		await s.publish(1);
		await owed;
		expect(s.wire().slice(3)).toEqual([["textDocument/didSave", null, REAL]]);
	});

	// Recurrence (CodeRabbit on #6222, N7, reproduced by the r6 verify): the
	// cascade's `resendUnchanged` re-sends a held save's bytes unsaved, the new
	// record dropped the held save, and A1's save never reached the wire.
	it("keeps a held save across a re-send of the same bytes", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		await handleNotifyOpen(s.state, FILE, REAL, "fsharp", false, true, false);
		await s.publish(1);
		await s.publish(2);
		expect(s.wire().slice(2)).toEqual([
			["textDocument/didChange", 1, null],
			["textDocument/didChange", 2, null],
			["textDocument/didSave", null, REAL],
		]);
	});

	it("still drops a held save when the re-send carries different bytes", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		const other = REAL + "// other\n";
		await handleNotifyOpen(s.state, FILE, other, "fsharp", false, true, false);
		await s.publish(1);
		await s.publish(2);
		expect(s.wire().slice(2)).toEqual([
			["textDocument/didChange", 1, null],
			["textDocument/didChange", 2, null],
		]);
	});

	// #6222 r5: the release queued behind an unsaved touch being written must
	// check, when it runs, that the record still holds its save. The newer
	// record holds none, and sending one would give a background touch a save
	// it did not ask for (#3405), released by the newer version's publish.
	it("records freshness when a held save is released, not when it is queued", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const s = arm();
		await s.touch(SNAPSHOT);
		const firstStamp = didSaveStamp(s.state);
		expect(firstStamp).toBeGreaterThan(0);
		await s.publish(0);
		vi.useFakeTimers({ toFake: ["Date"], now: firstStamp + 1000 });
		try {
			await s.touch(REAL);
			expect(didSaveStamp(s.state)).toBe(firstStamp);
			expect(s.wire().slice(2)).toEqual([["textDocument/didChange", 1, null]]);
			await s.publish(1);
			expect(didSaveStamp(s.state)).toBe(firstStamp + 1000);
		} finally {
			vi.useRealTimers();
		}
		expect(s.wire().slice(2)).toEqual([
			["textDocument/didChange", 1, null],
			["textDocument/didSave", null, REAL],
		]);
	});

	it("records no freshness for a held save that is dropped before release", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const s = arm();
		await s.touch(SNAPSHOT);
		const firstStamp = didSaveStamp(s.state);
		expect(firstStamp).toBeGreaterThan(0);
		await s.publish(0);
		vi.useFakeTimers({ toFake: ["Date"], now: firstStamp + 1000 });
		try {
			await s.touch(REAL);
			await handleNotifyOpen(
				s.state,
				FILE,
				SNAPSHOT,
				"fsharp",
				false,
				true,
				false,
			);
			await s.publish(1);
			await s.publish(2);
		} finally {
			vi.useRealTimers();
		}
		expect(s.wire().slice(2)).toEqual([
			["textDocument/didChange", 1, null],
			["textDocument/didChange", 2, null],
		]);
		expect(didSaveStamp(s.state)).toBe(firstStamp);
	});

	it("sends no save for an unsaved touch the release waited behind", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		await s.publish(0);
		await s.touch(REAL);
		const write = s.holdChangeWrite(2);
		const unsaved = handleNotifyOpen(
			s.state,
			FILE,
			SNAPSHOT,
			"fsharp",
			false,
			true,
			false,
		);
		await write.started;
		await s.publish(1);
		write.finish();
		await unsaved;
		await s.publish(2);
		expect(s.wire().slice(2)).toEqual([
			["textDocument/didChange", 1, null],
			["textDocument/didChange", 2, null],
		]);
	});
});
