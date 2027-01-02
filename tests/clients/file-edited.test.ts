/**
 * Recurrence (#6776): pi and the Claude Code hook each recorded a landed edit
 * their own way, and a file nobody could read counted as an empty one.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	noteCascadeWrite,
	settleCascadePendingAfterWrite,
} from "../../clients/cascade-format.js";
import {
	type FileEdited,
	recordFileEdited,
} from "../../clients/file-edited.js";
import { readHookEdit } from "../../clients/host/claude-edit.js";
import { readProjectChanges } from "../../clients/project-changes.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { setupTestEnvironment } from "./test-utils.js";

const TEXT = 'import a from "x";\nconst b = a;\n';
let env: ReturnType<typeof setupTestEnvironment>;
beforeEach(() => {
	env = setupTestEnvironment("pi-lens-file-edited-");
});
afterEach(() => env.cleanup());

/** Record one edit of `f.ts` and read back what the stores hold. */
function record(edit: Pick<FileEdited, "lines" | "importsChanged">) {
	const filePath = path.join(env.tmpDir, "f.ts");
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
	const cacheManager = new CacheManager(false);
	const toAnalyse = recordFileEdited(
		{ filePath, kind: "edit", source: "agent-edit", ...edit },
		{
			analysisRootMode: "session",
			runtime,
			cacheManager,
			session: runtime.captureSessionGeneration(),
			turnStateCwd: env.tmpDir,
			sessionId: undefined,
			getFlag: () => undefined,
			dbg: () => {},
		},
	);
	const entry = cacheManager.readTurnState(env.tmpDir).files["f.ts"];
	return {
		toAnalyse,
		worklist: entry && [
			...entry.modifiedRanges.map(({ start, end }) => [start, end]),
			entry.importsChanged,
		],
		rows: readProjectChanges(env.tmpDir).map((row) => row.changedRange),
	};
}
const file = () => path.join(env.tmpDir, "f.ts");

describe("recordFileEdited", () => {
	const all = { start: 1, end: 3 };
	const two = { start: 2, end: 2 };
	it.each<
		[string, string, Pick<FileEdited, "lines" | "importsChanged">, unknown]
	>([
		[
			"named lines and a stated answer about imports",
			TEXT,
			{ lines: [two], importsChanged: false },
			{ toAnalyse: [two], worklist: [[2, 2], false], rows: [two] },
		],
		[
			"named lines alone: the text answers for the imports",
			TEXT,
			{ lines: [two] },
			{ toAnalyse: [two], worklist: [[2, 2], true], rows: [two] },
		],
		[
			"the whole file, which imports nothing",
			"const b = 1;\n\n",
			{ lines: "whole" },
			{ toAnalyse: [all], worklist: [[1, 3], false], rows: [all] },
		],
		[
			"unknown lines: the imports count as changed though none are left",
			"const b = 1;\n\n",
			{ lines: "unknown" },
			{ toAnalyse: [all], worklist: [[1, 3], true], rows: [all] },
		],
		[
			"no line named: the change alone",
			TEXT,
			{ lines: [] },
			{ toAnalyse: undefined, worklist: undefined, rows: [undefined] },
		],
	])("%s", (_name, text, edit, expected) => {
		fs.writeFileSync(file(), text);
		expect(record(edit)).toEqual(expected);
	});

	it("an empty file: its one line", () => {
		fs.writeFileSync(file(), "");
		const one = { start: 1, end: 1 };
		expect(record({ lines: "whole" })).toEqual({
			toAnalyse: [one],
			worklist: [[1, 1], false],
			rows: [one],
		});
	});

	it("a missing file: the change alone, no line to check", () => {
		expect(record({ lines: "whole" })).toEqual({
			toAnalyse: undefined,
			worklist: undefined,
			rows: [undefined],
		});
	});

	it("an unread file: every line of it, and no line the log could name", () => {
		// A folder opens nowhere as a file, whatever the user's rights.
		fs.mkdirSync(file());
		expect(record({ lines: "whole" })).toEqual({
			toAnalyse: undefined,
			worklist: [[1, Number.MAX_SAFE_INTEGER], true],
			rows: [undefined],
		});
	});

	it("outdates the verdict the file had", () => {
		fs.writeFileSync(file(), TEXT);
		noteCascadeWrite(file(), ["lsp"]);
		expect(settleCascadePendingAfterWrite(file(), 0)).toBe(true);
		record({ lines: "whole" });
		expect(settleCascadePendingAfterWrite(file(), 0)).toBe(false);
	});
});

// Captured from Claude Code 2.1.358, one patch per form.
const REPLACE_ALL = [
	{
		oldStart: 1,
		oldLines: 5,
		newStart: 1,
		newLines: 5,
		lines: [
			' import a from "x";',
			"-const one = 1;",
			"+const uno = 1;",
			" const two = 2;",
			" const three = 3;",
			" const four = 4;",
		],
	},
	{
		oldStart: 10,
		oldLines: 4,
		newStart: 10,
		newLines: 4,
		lines: [
			" const eight = 8;",
			" const nine = 9;",
			" const ten = 10;",
			"-const one2 = 1;",
			"+const uno2 = 1;",
		],
	},
];
const DELETION = {
	oldStart: 8,
	oldLines: 6,
	newStart: 8,
	newLines: 5,
	lines: [
		" const extra = 0;",
		" const seven = 7;",
		" const eight = 8;",
		"-const nine = 9;",
		" const ten = 10;",
		" const uno2 = 1;",
	],
};

describe("readHookEdit", () => {
	it("reads each hunk of a patch that adds up", () => {
		expect(readHookEdit({ tool: "Edit", patch: REPLACE_ALL })).toEqual({
			kind: "edit",
			source: "agent-edit",
			lines: [
				{ start: 2, end: 2 },
				{ start: 13, end: 13 },
			],
			importsChanged: true,
		});
		expect(readHookEdit({ tool: "Edit", patch: [DELETION] })).toMatchObject({
			lines: [{ start: 11, end: 11 }],
			importsChanged: false,
		});
	});

	it("takes a last line without a line break", () => {
		const patch = [
			{
				...DELETION,
				lines: [...DELETION.lines, "\\ No newline at end of file"],
			},
		];
		expect(readHookEdit({ tool: "Edit", patch })).toMatchObject({
			lines: [{ start: 11, end: 11 }],
		});
	});

	// Fail closed: one part that does not add up makes the whole edit unknown.
	it.each<[string, unknown]>([
		["none", undefined],
		["no list", { ...DELETION }],
		["no hunk", []],
		["a null hunk", [null]],
		[
			"a hunk of context only",
			[{ ...DELETION, oldLines: 1, newLines: 1, lines: [" a"] }],
		],
		["a wrong old count", [{ ...DELETION, oldLines: 7 }]],
		["a wrong new count", [{ ...DELETION, newLines: 6 }]],
		["a start that is no line", [{ ...DELETION, newStart: -1 }]],
		["an old start that is no line", [{ ...DELETION, oldStart: -1 }]],
		[
			"lines that are no list",
			[{ ...DELETION, oldLines: 1, newLines: 0, lines: "-" }],
		],
		[
			"a line of another kind",
			[{ ...DELETION, lines: ["@@", ...DELETION.lines] }],
		],
		["a null line", [{ ...DELETION, lines: [null, ...DELETION.lines] }]],
		["one good and one bad hunk", [DELETION, {}]],
	])("a patch with %s is unknown", (_name, patch) => {
		expect(readHookEdit({ tool: "Edit", patch })).toEqual({
			kind: "edit",
			source: "agent-edit",
			lines: "unknown",
		});
	});

	it("names a write whole and another tool by its name", () => {
		expect(readHookEdit({ tool: "Write" })).toEqual({
			kind: "write",
			source: "agent-write",
			lines: "whole",
		});
		expect(readHookEdit({ tool: "mcp__fs__edit_file" })).toMatchObject({
			source: "agent-tool:mcp__fs__edit_file",
			lines: "unknown",
		});
	});
});
