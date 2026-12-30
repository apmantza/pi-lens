/**
 * #3897: the changed lines a late `ast-grep` answer is scoped by. Each case
 * guards one way the lines could be narrower than what the writes changed,
 * which would let a late blocker through the commit gate.
 */
import { describe, expect, it } from "vitest";
import {
	changedLinesFor,
	lateDeltaAnswer,
	resetLateDelta,
	rememberLateDelta,
} from "../../../clients/dispatch/late-delta.js";
import type { DispatchContext } from "../../../clients/dispatch/types.js";

const FIRST = "a\nb\nc\nd\n";
let files = 0;

function writer() {
	const filePath = `/project/scope-${++files}.ts`;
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
			return rememberLateDelta(
				ctx,
				lateDeltaAnswer(ctx, "lsp", "key"),
				joinEarlier,
			);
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

	it("is unknown for text no write read, such as after a shell edit", () => {
		const file = writer();
		file.write(FIRST, [{ start: 2, end: 2 }]);
		expect(changedLinesFor(file.filePath, "a\nb\nC\nd\n")).toBeUndefined();
	});

	// Recurrence (#6734): the comparison ignored whitespace, so an edit from
	// "pass word" to "password" outside pi-lens kept the old lines.
	it.each([
		["a space removed inside a line", "a\nb\nc d\n", "a\nb\ncd\n"],
		["trailing space added", FIRST, "a\nb \nc\nd\n"],
		["indentation changed", FIRST, "a\n\tb\nc\nd\n"],
	])("is unknown after %s", (_name, before, after) => {
		const file = writer();
		file.write(before, [{ start: 2, end: 2 }]);
		expect(changedLinesFor(file.filePath, after)).toBeUndefined();
	});

	it("keeps the lines across line endings and a BOM", () => {
		const file = writer();
		file.write(FIRST, [{ start: 2, end: 2 }]);
		expect(
			changedLinesFor(file.filePath, "\uFEFF" + FIRST.replaceAll("\n", "\r\n")),
		).toEqual([{ start: 2, end: 2 }]);
	});

	// Recurrence (#6734): a joined write whose earlier entry left the 256-file
	// store kept only its own lines.
	it("is unknown when the earlier entry left the store", () => {
		resetLateDelta();
		const file = writer();
		file.write(FIRST, [{ start: 2, end: 2 }]);
		for (let i = 0; i < 256; i += 1) writer().write(FIRST, undefined);
		file.write(FIRST, [{ start: 3, end: 3 }], true);
		expect(changedLinesFor(file.filePath, FIRST)).toBeUndefined();
	});

	it("joins an unfinished dispatch's lines, and no ended one's", () => {
		const file = writer();
		const end = file.write(FIRST, [{ start: 1, end: 1 }]);
		const endSecond = file.write(FIRST, [{ start: 2, end: 2 }]);
		expect(changedLinesFor(file.filePath, FIRST)).toEqual([
			{ start: 1, end: 2 },
		]);
		end();
		endSecond();
		file.write(FIRST, [{ start: 4, end: 4 }]);
		expect(changedLinesFor(file.filePath, FIRST)).toEqual([
			{ start: 4, end: 4 },
		]);
	});
});
