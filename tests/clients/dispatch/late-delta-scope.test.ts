/**
 * #3897: the changed lines a late `ast-grep` answer is scoped by. Each case
 * guards one way the lines could be narrower than what the writes changed,
 * which would let a late blocker through the commit gate.
 */
import { describe, expect, it } from "vitest";
import {
	changedLinesFor,
	lateDeltaAnswer,
	rememberLateDelta,
} from "../../../clients/dispatch/late-delta.js";
import type { DispatchContext } from "../../../clients/dispatch/types.js";

const FIRST = "a\nb\nc\nd\n";
let files = 0;

function writer(folder = "/project") {
	const filePath = `${folder}/scope-${++files}.ts`;
	return {
		filePath,
		write(
			content: string,
			modifiedRanges: DispatchContext["modifiedRanges"],
			joinEarlier = false,
		) {
			const ctx = {
				filePath,
				deltaMode: false,
				modifiedRanges,
				facts: { getFileFact: () => content },
			} as unknown as DispatchContext;
			rememberLateDelta(ctx, lateDeltaAnswer(ctx, "lsp", "key"), joinEarlier);
		},
	};
}

describe("changedLinesFor (#3897)", () => {
	it("moves an earlier write's lines to where the next one left them", () => {
		const file = writer();
		file.write(FIRST, [{ start: 2, end: 2 }]);
		file.write("new\n" + FIRST, [{ start: 1, end: 1 }], true);
		expect(changedLinesFor(file.filePath, "new\n" + FIRST)).toEqual([
			{ start: 1, end: 1 },
			{ start: 3, end: 3 },
		]);
	});

	it.each([
		["the earlier write", undefined, [{ start: 1, end: 1 }]],
		["the later write", [{ start: 1, end: 1 }], undefined],
	])("is unknown when the lines of %s are unknown", (_name, first, second) => {
		const file = writer();
		file.write(FIRST, first);
		file.write(FIRST, second, true);
		expect(changedLinesFor(file.filePath, FIRST)).toBeUndefined();
	});

	// Recurrence: stored under the path as given, read under its map key, so a
	// native Windows path was never found and its late rows stayed unplaced.
	it("finds a file stored under another spelling of its path", () => {
		const file = writer("/project/lib/..");
		file.write(FIRST, [{ start: 2, end: 2 }]);
		expect(
			changedLinesFor(file.filePath.replace("/lib/..", ""), FIRST),
		).toEqual([{ start: 2, end: 2 }]);
	});

	it("is unknown for text no write read, such as after a shell edit", () => {
		const file = writer();
		file.write(FIRST, [{ start: 2, end: 2 }]);
		expect(changedLinesFor(file.filePath, "a\nb\nC\nd\n")).toBeUndefined();
	});
});
