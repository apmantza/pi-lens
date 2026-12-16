/**
 * The shared `git diff` hunk reader (#5894) and the readers that delegate to
 * it.
 *
 * The defect: `parseChangedLineRanges` took any line matching `+++ b/<path>`
 * as a file header, even inside a hunk. An added source line `++ b/x` prints
 * as `+++ b/x`, so the next hunks were filed under a path the diff never
 * touched, for both the diff-coverage job and the Stryker range lane.
 *
 * The properties render a generated multi-file `-U0` patch in git's own
 * spelling (an omitted count means one line, `\ No newline` after a side's
 * last line) whose content lines are drawn from header look-alikes, and
 * compare each reader with the model the patch was rendered from. fast-check
 * runs a bounded `numRuns` under a fixed seed; `examples` carries the patch
 * master misread.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readDiffFiles } from "../../scripts/lib/diff-hunks.mjs";
import { parseChangedLineRanges } from "../../scripts/lib/stryker-diff.mjs";
import { parseAddedLines } from "../../scripts/test-smells/check-test-smells.mjs";

interface ModelHunk {
	oldStart: number;
	newStart: number;
	removed: string[];
	added: string[];
}

interface ModelFile {
	path: string;
	hunks: ModelHunk[];
}

/** Content lines that spell a header, a hunk or a marker once prefixed. */
const contentLine = fc.oneof(
	fc.constantFrom(
		"++ b/x.ts",
		"++ counter;",
		"-- a/x.ts",
		"@@ -1 +1 @@",
		"diff --git a/z.ts b/z.ts",
		"\\ No newline at end of file",
		"",
		" ",
	),
	fc.string({ maxLength: 12 }).map((text) => text.replace(/\n/g, "")),
);

const modelHunk = fc
	.record({
		oldStart: fc.integer({ min: 0, max: 500 }),
		newStart: fc.integer({ min: 0, max: 500 }),
		removed: fc.array(contentLine, { maxLength: 4 }),
		added: fc.array(contentLine, { maxLength: 4 }),
	})
	.filter((hunk) => hunk.removed.length + hunk.added.length > 0);

const modelFiles = fc.uniqueArray(
	fc.record({
		path: fc.constantFrom("a.ts", "src/b.mjs", "x.ts", "z.ts", "dir/c.ts"),
		hunks: fc.array(modelHunk, { minLength: 1, maxLength: 3 }),
	}),
	{ selector: (file) => file.path, minLength: 1, maxLength: 3 },
);

function range(start: number, count: number): string {
	return count === 1 ? `${start}` : `${start},${count}`;
}

function renderPatch(files: ModelFile[], noNewlineMarker: boolean): string {
	const lines: string[] = [];
	for (const file of files) {
		lines.push(
			`diff --git a/${file.path} b/${file.path}`,
			"index 1111111..2222222 100644",
			`--- a/${file.path}`,
			`+++ b/${file.path}`,
		);
		for (const hunk of file.hunks) {
			lines.push(
				`@@ -${range(hunk.oldStart, hunk.removed.length)} +${range(hunk.newStart, hunk.added.length)} @@`,
			);
			for (const text of hunk.removed) lines.push(`-${text}`);
			if (noNewlineMarker && hunk.removed.length > 0)
				lines.push("\\ No newline at end of file");
			for (const text of hunk.added) lines.push(`+${text}`);
			if (noNewlineMarker && hunk.added.length > 0)
				lines.push("\\ No newline at end of file");
		}
	}
	return `${lines.join("\n")}\n`;
}

/** The patch master filed under `x.ts`: `a.ts` adds the line `++ b/x.ts`. */
const MASTER_MISREAD: [ModelFile[], boolean] = [
	[
		{
			path: "a.ts",
			hunks: [
				{ oldStart: 1, newStart: 2, removed: [], added: ["++ b/x.ts", "y"] },
				{ oldStart: 9, newStart: 12, removed: [], added: ["z"] },
			],
		},
	],
	false,
];

const RUNS = { numRuns: 300, seed: 5894, examples: [MASTER_MISREAD] };

describe("readDiffFiles (#5894)", () => {
	it("reads every file, hunk and added line the patch was rendered from", () => {
		fc.assert(
			fc.property(modelFiles, fc.boolean(), (files, marker) => {
				expect(readDiffFiles(renderPatch(files, marker))).toEqual(
					files.map((file) => ({
						path: file.path,
						hunks: file.hunks.map((hunk) => ({
							newStart: hunk.newStart,
							newCount: hunk.added.length,
							added: hunk.added.map((text, index) => ({
								line: hunk.newStart + index,
								text,
							})),
						})),
					})),
				);
			}),
			RUNS,
		);
	});

	it("counts context lines against both sides of a hunk", () => {
		const patch = [
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -3,3 +3,4 @@",
			" keep",
			"-++ b/gone.ts",
			"+++ b/x.ts",
			"+++ counter;",
			" keep",
			"+++ b/next.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");
		expect(readDiffFiles(patch)).toEqual([
			{
				path: "a.ts",
				hunks: [
					{
						newStart: 3,
						newCount: 4,
						added: [
							{ line: 4, text: "++ b/x.ts" },
							{ line: 5, text: "++ counter;" },
						],
					},
				],
			},
			{
				path: "next.ts",
				hunks: [
					{ newStart: 1, newCount: 1, added: [{ line: 1, text: "new" }] },
				],
			},
		]);
	});

	it("reads a /dev/null side and a space-holding path's trailing tab", () => {
		const patch = [
			"diff --git a/gone.ts b/gone.ts",
			"deleted file mode 100644",
			"--- a/gone.ts",
			"+++ /dev/null",
			"@@ -1 +0,0 @@",
			"-x",
			"diff --git a/sp ace.ts b/sp ace.ts",
			"--- a/sp ace.ts\t",
			"+++ b/sp ace.ts\t",
			"@@ -1,0 +2 @@",
			"+y",
		].join("\n");
		expect(readDiffFiles(patch).map(({ path }) => path)).toEqual([
			null,
			"sp ace.ts",
		]);
	});

	it("files a hunk that arrives before any header under a null path", () => {
		expect(readDiffFiles("@@ -0,0 +1 @@\n+++ b/x.ts\n")).toEqual([
			{
				path: null,
				hunks: [
					{ newStart: 1, newCount: 1, added: [{ line: 1, text: "++ b/x.ts" }] },
				],
			},
		]);
	});
	it("ends a hunk whose header over-counts at the next file", () => {
		const patch = [
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -1,2 +1,2 @@",
			"-a",
			"+b",
			"diff --git a/n.ts b/n.ts",
			"--- a/n.ts",
			"+++ b/n.ts",
			"@@ -0,0 +1 @@",
			"+c",
		].join("\n");
		expect(readDiffFiles(patch).map(({ path }) => path)).toEqual([
			"a.ts",
			"n.ts",
		]);
	});
});

describe("readers that delegate to readDiffFiles (#5894)", () => {
	it("parseChangedLineRanges files every hunk under the file that holds it", () => {
		fc.assert(
			fc.property(modelFiles, fc.boolean(), (files, marker) => {
				expect(parseChangedLineRanges(renderPatch(files, marker))).toEqual(
					new Map(
						files.map((file) => [
							file.path,
							file.hunks.map((hunk) => {
								const start = Math.max(1, hunk.newStart);
								return [
									start,
									Math.max(start, hunk.newStart + hunk.added.length - 1),
								];
							}),
						]),
					),
				);
			}),
			RUNS,
		);
	});

	it("parseAddedLines numbers every added line under the file that holds it", () => {
		fc.assert(
			fc.property(modelFiles, fc.boolean(), (files, marker) => {
				expect(parseAddedLines(renderPatch(files, marker))).toEqual(
					new Map(
						files.map((file) => [
							file.path,
							new Set(
								file.hunks.flatMap((hunk) =>
									hunk.added.map((_, index) => hunk.newStart + index),
								),
							),
						]),
					),
				);
			}),
			RUNS,
		);
	});
});
