/**
 * The didChange send seam of `clients/lsp/client.ts`: a content notification, the
 * local mirror of what was sent, and the save it carries.
 *
 * Recurrence this file prevents: two resync runners each kept a
 * byte-identical copy of "send didChange fenced, mirror it only once it left
 * the process (#1669 F7), then follow with the save the entry carries
 * (#3545)", and the #3545 save inheritance reached one a round after the
 * other. Each case below drives a plain resync and one that replaces a saved
 * touch in the queue, so both save origins cross the seam.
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

/** The two ways a save reaches the seam. */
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
		"a resync that replaces a saved touch in the queue",
		async (state, content, saved) => {
			// The replacing touch declares no save of its own; it sends the one
			// its entry inherited (#3545).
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
			const change = handleNotifyOpen(state, TEST_FILE, content, "typescript");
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
