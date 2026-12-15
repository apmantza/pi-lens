/**
 * #6205 F19: the runner's PowerShell script prints the literal `[]` for a
 * clean file, or a `ConvertTo-Json` object or array of records that carry
 * `RuleName` and `Severity` strings. Recurrence prevented: `{}`, `123` and
 * `[1]` at exit 0 parsed to no finding and read as a clean file.
 */
import { describe, expect, it } from "vitest";
import {
	EMPTY_REPORT,
	type ReportAnswer,
} from "../../../../clients/dispatch/runners/utils/tool-failure.js";
import { parsePSAnalyzerOutput } from "../../../../clients/dispatch/runners/psscriptanalyzer.js";
import type { Diagnostic } from "../../../../clients/dispatch/types.js";

const FILE = "C:\\w\\script.ps1";
const RECORD = {
	RuleName: "PSAvoidUsingWriteHost",
	Severity: "Warning",
	Line: 3,
	Column: 1,
	Message: "Avoid Write-Host",
};

function rules(answer: ReportAnswer<Diagnostic>): string[] | typeof answer {
	return answer === null || answer === EMPTY_REPORT
		? answer
		: answer.map((d) => `${d.rule}:${d.line}`);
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
	])("answers no report for %s", (_name, raw) => {
		expect(parsePSAnalyzerOutput(raw, FILE)).toBeNull();
	});

	it("reads the script's `[]` marker as a report holding nothing", () => {
		expect(parsePSAnalyzerOutput("[]\n", FILE)).toBe(EMPTY_REPORT);
	});

	it("reads one record (ConvertTo-Json unwraps a single item) and an array of them", () => {
		expect(rules(parsePSAnalyzerOutput(JSON.stringify(RECORD), FILE))).toEqual([
			"PSAvoidUsingWriteHost:3",
		]);
		expect(
			rules(
				parsePSAnalyzerOutput(
					JSON.stringify([RECORD, { ...RECORD, Line: 9 }]),
					FILE,
				),
			),
		).toEqual(["PSAvoidUsingWriteHost:3", "PSAvoidUsingWriteHost:9"]);
	});
});
