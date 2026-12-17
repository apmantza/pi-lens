// flake-shape: elapsed-time-assertion — the defect under test is catastrophic
// regex backtracking through the server-supplied watcher glob. A mocked clock
// cannot observe the synchronous matcher cost.

/**
 * #6279 R3-1 — the watcher-glob matcher must answer a deep URI in linear time.
 *
 * Recurrence: `globToRegExp` compiled the admitted cap boundary
 * (`"**" + "/"` repeated 8 times, plus `"x"`: 25 chars, 8 wildcards) to
 * eight sibling `(?:[^/]+/)*` groups, so a 30-segment URI took 3257 ms and a
 * 40-segment URI exceeded an 8 s timeout. The length and wildcard caps stay as
 * input limits; the matcher itself is now a linear-time token pass.
 */
import { describe, expect, it } from "vitest";
import {
	classifyWatchedFilesNotice,
	type WireRow,
} from "../../scripts/lib/lsp-conformance.mjs";

const BUDGET_MS = 50;
const SEGMENTS = 40;
const PATTERN = `${"**/".repeat(8)}x`;
const WATCHED_URI = `file:///workspace/${Array.from(
	{ length: SEGMENTS },
	(_, i) => `seg${i}`,
).join("/")}/watched-probe-a.js`;
const DOC_URI = "file:///workspace/a.js";

function rowsWithWatcher(pattern: string): WireRow[] {
	return [
		{
			t: 1,
			dir: "recv",
			kind: "request",
			method: "client/registerCapability",
			id: 1,
			registrations: [
				{
					id: "w",
					method: "workspace/didChangeWatchedFiles",
					watchers: [{ globPattern: pattern, kind: 1 }],
				},
			],
		},
		{
			t: 2,
			dir: "send",
			kind: "notification",
			method: "workspace/didChangeWatchedFiles",
			watched: [{ uri: WATCHED_URI, type: 1 }],
		},
		{
			t: 3,
			dir: "send",
			kind: "notification",
			method: "textDocument/didOpen",
			uri: DOC_URI,
			version: 1,
		},
		{
			t: 4,
			dir: "recv",
			kind: "notification",
			method: "textDocument/publishDiagnostics",
			uri: DOC_URI,
			count: 0,
			ranges: [],
		},
	];
}

describe("watcher glob matching stays linear (R3-1)", () => {
	it("answers a 40-segment URI against eight '**/' segments within 50ms", () => {
		const started = performance.now();
		const res = classifyWatchedFilesNotice(rowsWithWatcher(PATTERN), {
			uri: DOC_URI,
			watchedUri: WATCHED_URI,
		});
		const elapsed = performance.now() - started;

		expect(res.raw?.registered).toBe(false);
		expect(res.cell).toBe("inconclusive");
		expect(elapsed).toBeLessThan(BUDGET_MS);
	});

	it("still matches an admitted real-server glob on a deep URI", () => {
		const res = classifyWatchedFilesNotice(rowsWithWatcher("**/*.js"), {
			uri: DOC_URI,
			watchedUri: WATCHED_URI,
		});
		expect(res.raw?.registered).toBe(true);
	});
});
