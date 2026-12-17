/**
 * #6205 F19: the runner's PowerShell script prints the literal `[]` for a
 * clean file, or a `ConvertTo-Json` object or array of records that carry
 * `RuleName` and `Severity` strings. Recurrence prevented: `{}`, `123` and
 * `[1]` at exit 0 parsed to no finding and read as a clean file.
 */
import { describe, expect, it } from "vitest";
import { parsePSAnalyzerOutput } from "../../../../clients/dispatch/runners/psscriptanalyzer.js";
import type { Diagnostic } from "../../../../clients/dispatch/types.js";
import { readEntries } from "../../../support/runner-double.js";

const FILE = "C:\\w\\script.ps1";
const RECORD = {
	RuleName: "PSAvoidUsingWriteHost",
	Severity: "Warning",
	Line: 3,
	Column: 1,
	Message: "Avoid Write-Host",
};

/** The owner's reading of `raw` through the parser (#6216). */
function read(raw: string): Diagnostic[] | null {
	return readEntries(raw, (output, sink) =>
		parsePSAnalyzerOutput(output, FILE, sink),
	);
}

function rules(read: Diagnostic[] | null): string[] | null {
	return read && read.map((d) => [d.rule, d.line].join(":"));
}

describe("parsePSAnalyzerOutput reads only the script's own shapes (#6205 F19)", () => {
	it.each([
		["an empty object", "{}"],
		["a number", "123"],
		["an array of a number", "[1]"],
		["an array of an empty object", "[{}]"],
		["a JSON string", '"x"'],
		["a record without Severity", JSON.stringify({ RuleName: "R" })],
		["a mix of a record and a number", JSON.stringify([RECORD, 1])],
		["blank output", "  \n"],
		["a banner", "WARNING: module loaded"],
		// #6216: a record the parser would have dropped is no clean file.
		["a record without Message", JSON.stringify({ ...RECORD, Message: "" })],
		[
			"a record whose Line is a string",
			JSON.stringify({ ...RECORD, Line: "3" }),
		],
		["a record at line 0", JSON.stringify([RECORD, { ...RECORD, Line: 0 }])],
	])("answers no report for %s", (_name, raw) => {
		expect(read(raw)).toBeNull();
	});

	it("reads the script's `[]` marker as a report holding nothing", () => {
		expect(read("[]\n")).toEqual([]);
	});

	// Recurrence: #6136, the nightly Tool layer's `powershell psscriptanalyzer
	// report-missing` row. PSScriptAnalyzer 1.25.0 under pwsh 7.7.1 printed this
	// exact output for tests/fixtures/tool-smoke/powershell/bad.ps1: the
	// file-level PSUseBOMForUnicodeEncodedFile record has `Line: null`, and #6216
	// made one such record void the whole report, so the real finding after it
	// was lost and the run read as "produced no result".
	it("reads a file-level record (Line null) beside a line finding, anchored at line 1", () => {
		const real =
			'[{"RuleName":"PSUseBOMForUnicodeEncodedFile","Severity":"Warning","Line":null,"Column":null,"Message":"Missing BOM encoding for non-ASCII encoded file \'bad.ps1\'"},{"RuleName":"PSUseDeclaredVarsMoreThanAssignments","Severity":"Warning","Line":3,"Column":1,"Message":"The variable \'unused\' is assigned but never used."}]';
		const found = read(real);
		expect(rules(found)).toEqual([
			"PSUseBOMForUnicodeEncodedFile:1",
			"PSUseDeclaredVarsMoreThanAssignments:3",
		]);
		expect(found?.[0]).toMatchObject({ line: 1, column: 1 });
	});

	it("reads a lone file-level record as a finding, not a clean file or a lost report", () => {
		expect(
			rules(
				read(JSON.stringify({ ...RECORD, RuleName: "PSUseBOM", Line: null })),
			),
		).toEqual(["PSUseBOM:1"]);
	});

	it("reads one record (ConvertTo-Json unwraps a single item) and an array of them", () => {
		expect(rules(read(JSON.stringify(RECORD)))).toEqual([
			"PSAvoidUsingWriteHost:3",
		]);
		expect(
			rules(read(JSON.stringify([RECORD, { ...RECORD, Line: 9 }]))),
		).toEqual(["PSAvoidUsingWriteHost:3", "PSAvoidUsingWriteHost:9"]);
	});
});
