// #6146 round 6: the widget fold reads freshness from its owner
// (`judgeDeferredRunnerFindings` in clients/deferred-runner-blockers.ts,
// which probes through `gateFindingsByPathFreshness`), never by calling
// `findingPathFreshness` directly.
//
// Recurrence: PR #6149 round 5 — `clients/runtime-turn.ts` called
// `findingPathFreshness` beside the gate that owns the same decision
// (shape 83), and the direct call's `=== "stale"` guard let a deleted
// file's `"missing"` verdict publish a clean record (F9). Round 6 deleted
// the call; this sweep keeps it deleted. No earlier guard named this pair
// of files for this symbol, so there is nothing to retire or fold.
//
// The scan runs over comment-and-string-blanked text, so naming the
// function in a comment or a string is not a call. A planted direct call
// in synthetic source must be found — that plant is the detector's own
// witness, so a green here cannot be a vacuous regex.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { stripCommentsAndStrings } from "../support/session-state-scan.js";
import { turnEndModules } from "../support/turn-end-modules.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const GUARDED_FILES = [
	"clients/runtime-turn.ts",
	"clients/widget-state.ts",
	// From disk: the turn end's scanners moved into these (#6758).
	...turnEndModules(REPO_ROOT),
];
// F11: the bare identifier is the population — an alias import or a
// value binding must red as surely as a direct call (shape 69 plants).
const DIRECT_CALL = /\bfindingPathFreshness\b/;

function directCalls(source: string): boolean {
	return DIRECT_CALL.test(stripCommentsAndStrings(source));
}

describe("widget freshness reads its owner (#6146 r6)", () => {
	it("no guarded file calls findingPathFreshness directly", () => {
		for (const rel of GUARDED_FILES) {
			const source = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
			expect(
				directCalls(source),
				`${rel} must read the freshness verdict from judgeDeferredRunnerFindings, not findingPathFreshness`,
			).toBe(false);
		}
	});

	it("the detector finds a planted direct call and ignores one in a comment", () => {
		expect(directCalls("const v = findingPathFreshness(p, t);")).toBe(true);
		// F11 plants: an alias import and a value binding must red too —
		// the bare identifier is the population, not the call spelling.
		expect(
			directCalls(
				"import { findingPathFreshness as __fpf } from './freshness.js';\n__fpf('', 0);",
			),
		).toBe(true);
		expect(
			directCalls(
				"const __plantBinding = findingPathFreshness; __plantBinding('', 0);",
			),
		).toBe(true);
		expect(directCalls("// findingPathFreshness(p, t)\nconst v = 1;")).toBe(
			false,
		);
		expect(directCalls("const s = 'findingPathFreshness(p, t)';")).toBe(false);
	});
});
