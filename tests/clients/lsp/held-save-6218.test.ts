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
		publish: (version: number) =>
			handlers.get("textDocument/publishDiagnostics")?.({
				uri: URI,
				version,
				diagnostics: [],
			}),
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
		s.state.documentContentHashes.get(normalizeMapKey(FILE))?.text,
	).toBeUndefined();
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("#6218: didSave waits for the answer to its change (didSaveOvertakesChange)", () => {
	it("sends the save of each send only after a publish stamped with its version", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		expect(s.wire()).toEqual([["textDocument/didOpen", 0, null]]);
		s.publish(0);
		await s.touch(REAL);
		// The reporter's order: the change goes out alone, and a publish stamped
		// with the older version (fsautocomplete's late answer) releases nothing.
		s.publish(0);
		expect(s.wire()).toEqual([
			["textDocument/didOpen", 0, null],
			["textDocument/didSave", null, SNAPSHOT],
			["textDocument/didChange", 1, null],
		]);
		s.publish(1);
		expect(s.wire().slice(3)).toEqual([["textDocument/didSave", null, REAL]]);
		// One save per send: the server's further publishes of the version send
		// no second save.
		s.publish(1);
		expect(s.wire()).toHaveLength(4);
	});

	it("sends a save at once for a version the server already answered", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		s.publish(0);
		vi.mocked(s.state.connection.sendNotification).mockClear();
		await handleNotifySave(s.state, FILE);
		expect(s.wire()).toEqual([["textDocument/didSave", null, null]]);
	});

	it("drops a held save once a newer send replaced the bytes it saves", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		// An unsaved send of newer bytes (a background touch) before any answer.
		await handleNotifyOpen(s.state, FILE, REAL, "fsharp", false, true, false);
		s.publish(0);
		s.publish(1);
		expect(s.wire().map(([method]) => method)).toEqual([
			"textDocument/didOpen",
			"textDocument/didChange",
		]);
	});

	// Found on the real server in this round: the queue's owed-save call carries
	// no text and re-held the save without it, and fsautocomplete then got a
	// save with no `text` (a textless save makes it throw in SaveDocument).
	it("keeps the held text when the queue's owed save re-holds it", async () => {
		const s = arm();
		await s.touch(REAL);
		await handleNotifySave(s.state, FILE, true);
		s.publish(0);
		expect(s.wire()).toEqual([
			["textDocument/didOpen", 0, null],
			["textDocument/didSave", null, REAL],
		]);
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
	// `recordSentContent` rebuilt a document's record without `answered` once
	// its text was evicted, so a standalone save for the version the server had
	// already answered was held forever (wire empty).
	it("sends a standalone save for an answered version after eviction past 128 documents", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		s.publish(0);
		await evictFileText(s);
		vi.mocked(s.state.connection.sendNotification).mockClear();
		await handleNotifySave(s.state, FILE);
		expect(s.wire()).toEqual([["textDocument/didSave", null, null]]);
	});

	// Recurrence (verify r2 N1 on #6222): the same rewrite dropped `heldSave`, so
	// the publish that answered the in-flight version released nothing and the
	// save was lost after eviction.
	it("releases a save held before eviction when the server answers its version", async () => {
		const s = arm();
		await s.touch(SNAPSHOT);
		s.publish(0);
		await s.touch(REAL);
		expect(s.wire()).toEqual([
			["textDocument/didOpen", 0, null],
			["textDocument/didSave", null, SNAPSHOT],
			["textDocument/didChange", 1, null],
		]);
		await evictFileText(s);
		vi.mocked(s.state.connection.sendNotification).mockClear();
		s.publish(1);
		expect(s.wire()).toEqual([["textDocument/didSave", null, REAL]]);
	});
});
