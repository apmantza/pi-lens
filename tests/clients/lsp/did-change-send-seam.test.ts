/**
 * The didChange send seam of `clients/lsp/client.ts`: a content notification, the
 * local mirror of what was sent, and the save it carries.
 *
 * Recurrence this file prevents: `handleNotifyOpenOnce` (a re-open of an open
 * document) and `handleNotifyChangeOnce` each kept a byte-identical copy of
 * "send didChange fenced, mirror it only once it left the process (#1669 F7),
 * then follow with the save the entry carries (#3545)". A fix to one copy (the
 * #3545 save inheritance reached the change runner a round after the open one)
 * left the other on the old behaviour. Both callers now go through one seam, and
 * each case below drives BOTH callers through it, so a break in the seam reds
 * the pair, and a divergence between the callers reds one of them.
 *
 * Screens: the only double is `state.connection`, the JSON-RPC transport (the true
 * process boundary); the notify queue, the fence, the mirror and the save gate
 * are the real production functions. Expected values are wire frames and the
 * independent `hashDiagnosticContent` fingerprint, never the client's own state
 * read back as the expectation.
 */

import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	handleNotifyChange,
	handleNotifyOpen,
	sentContentFor,
	type LSPClientState,
} from "../../../clients/lsp/client.js";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import { createMockState } from "./mock-client-state.js";

const TEST_FILE = path.join(os.tmpdir(), "pi-lens-did-change-seam.ts");
const OPENED = "const x = 1;\n";
const CHANGED = "const x = 2;\n";

type Caller = (
	state: LSPClientState,
	content: string,
	saved: boolean,
) => Promise<unknown>;

/** The two former copies of the seam, each reached through its public entry. */
const CALLERS: ReadonlyArray<readonly [string, Caller]> = [
	[
		"handleNotifyOpen on an open document",
		(state, content, saved) =>
			handleNotifyOpen(
				state,
				TEST_FILE,
				content,
				"typescript",
				false,
				true,
				saved,
			),
	],
	[
		"handleNotifyChange on an open document",
		async (state, content, saved) => {
			// handleNotifyChange declares no save of its own (#3405); it sends the
			// one its entry inherited (#3545), so a save is a saved touch that the
			// change replaces in the queue.
			const inherited = saved
				? handleNotifyOpen(
						state,
						TEST_FILE,
						OPENED,
						"typescript",
						false,
						true,
						true,
					)
				: Promise.resolve(true);
			const change = handleNotifyChange(state, TEST_FILE, content);
			return Promise.all([inherited, change]);
		},
	],
];

function sent(state: LSPClientState): Array<[string, unknown]> {
	return vi
		.mocked(state.connection.sendNotification)
		.mock.calls.map((call) => [String(call[0]), call[1]]);
}

describe.each(CALLERS)("didChange send seam via %s", (_name, caller) => {
	let state: LSPClientState;

	beforeEach(async () => {
		state = createMockState();
		state.saveOptions = { includeText: false };
		await handleNotifyOpen(state, TEST_FILE, OPENED, "typescript", false, true);
		vi.mocked(state.connection.sendNotification).mockClear();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends didChange at the next version, mirrors the sent bytes, then saves them", async () => {
		await caller(state, CHANGED, true);
		const frames = sent(state);
		expect(frames.map(([method]) => method)).toEqual([
			"textDocument/didChange",
			"textDocument/didSave",
		]);
		// #5844 F3: the frame must carry the new bytes, not only the version.
		expect(frames[0]?.[1]).toMatchObject({
			textDocument: { version: 1 },
			contentChanges: [{ text: CHANGED }],
		});
		const record = sentContentFor(state, TEST_FILE);
		expect(record?.hash).toBe(hashDiagnosticContent(CHANGED));
		expect(record?.savedHash).toBe(hashDiagnosticContent(CHANGED));
	});

	it("mirrors the sent bytes and sends no save when the touch carries none", async () => {
		await caller(state, CHANGED, false);
		const frames = sent(state);
		expect(frames.map(([method]) => method)).toEqual([
			"textDocument/didChange",
		]);
		// #5844 F3: the frame must carry the new bytes, not only the method.
		expect(frames[0]?.[1]).toMatchObject({
			contentChanges: [{ text: CHANGED }],
		});
		const record = sentContentFor(state, TEST_FILE);
		expect(record?.hash).toBe(hashDiagnosticContent(CHANGED));
		expect(record?.savedHash).not.toBe(hashDiagnosticContent(CHANGED));
	});

	it("neither mirrors the bytes nor saves them when the didChange never left the process", async () => {
		vi.mocked(state.connection.sendNotification).mockRejectedValueOnce(
			Object.assign(new Error("write after end"), {
				code: "ERR_STREAM_WRITE_AFTER_END",
			}),
		);
		await caller(state, CHANGED, true);
		expect(sent(state).map(([method]) => method)).toEqual([
			"textDocument/didChange",
		]);
		expect(sentContentFor(state, TEST_FILE)?.hash).toBe(
			hashDiagnosticContent(OPENED),
		);
	});
});
