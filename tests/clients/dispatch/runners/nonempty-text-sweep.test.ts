/**
 * #6250 r4, the F2 sweep: a field whose master check kept a whitespace-only
 * value reads as `nonempty` (any text but an empty one), not `text`. Master
 * refused only an empty value, so one whitespace message on a real report made
 * the whole report unreadable and dropped every finding beside it.
 * Recurrence: PRRT_kwDORt8rec7E3HAN (vale; the same shape in trivy-config,
 * helm-render, PSScriptAnalyzer, actionlint and rust-clippy).
 *
 * Each row: a blank value beside a real finding keeps both; the same record with
 * an EMPTY value stays unreadable (the #6216 rule, which these tests keep).
 */
import { describe, expect, it } from "vitest";
import { hasEntries } from "../../../../clients/dispatch/types.js";
import { parseActionlintJson } from "../../../../clients/dispatch/runners/actionlint.js";
import { parseRenderedTrivyOutput } from "../../../../clients/dispatch/runners/helm-render.js";
import { parseRuffJson } from "../../../../clients/dispatch/runners/ruff.js";
import { parseTerragruntOutput } from "../../../../clients/dispatch/runners/terragrunt.js";
import { parsePSAnalyzerOutput } from "../../../../clients/dispatch/runners/psscriptanalyzer.js";
import { parseClippyOutput } from "../../../../clients/dispatch/runners/rust-clippy.js";
import { parseTrivyConfigOutput } from "../../../../clients/dispatch/runners/trivy-config.js";
import { readEntries } from "../../../support/runner-double.js";

const trivyReport = (id: string) =>
	JSON.stringify({
		Results: [
			{
				Target: "Dockerfile",
				Class: "config",
				Type: "dockerfile",
				Misconfigurations: [
					{
						ID: id,
						Title: "t",
						Severity: "HIGH",
						CauseMetadata: { StartLine: 1 },
					},
					{
						ID: "DS002",
						Title: "Image runs as root",
						Severity: "HIGH",
						CauseMetadata: { StartLine: 2 },
					},
				],
			},
		],
	});

describe("a blank-but-not-empty field keeps its finding (#6250 r4 F2 sweep)", () => {
	it("trivy-config: a blank ID beside a real misconfiguration keeps both", () => {
		const diags = readEntries(trivyReport(" "), (o, s) =>
			parseTrivyConfigOutput(o, "Dockerfile", process.cwd(), s),
		);
		expect(diags?.map((d) => d.line)).toEqual([1, 2]);
	});

	it("trivy-config: an empty ID stays unreadable", () => {
		expect(
			readEntries(trivyReport(""), (o, s) =>
				parseTrivyConfigOutput(o, "Dockerfile", process.cwd(), s),
			),
		).toBeNull();
	});

	const locate = (target: string) => ({
		filePath: `/repo/chart/templates/${target || "unknown"}`,
		detail: target,
	});

	it("helm-render: a blank rendered ID beside a real one keeps both", () => {
		const report = parseRenderedTrivyOutput(trivyReport(" "), locate);
		expect(report.understood).toBe(true);
		expect(report.diagnostics).toHaveLength(2);
	});

	it("helm-render: an empty rendered ID stays unreadable", () => {
		expect(parseRenderedTrivyOutput(trivyReport(""), locate).understood).toBe(
			false,
		);
	});

	const PS_RECORD = {
		RuleName: "PSAvoidUsingWriteHost",
		Severity: "Warning",
		Line: 3,
		Message: "Avoid Write-Host",
	};

	it("psscriptanalyzer: a blank Message beside a real record keeps both", () => {
		const diags = readEntries(
			JSON.stringify([PS_RECORD, { ...PS_RECORD, Line: 9, Message: " " }]),
			(o, s) => parsePSAnalyzerOutput(o, "a.ps1", s),
		);
		expect(diags?.map((d) => d.line)).toEqual([3, 9]);
	});

	it("actionlint: a blank message beside a real issue keeps both", () => {
		const diags = readEntries(
			JSON.stringify([
				{ message: " ", line: 3 },
				{ message: "bad", line: 4 },
			]),
			(o, s) =>
				parseActionlintJson(o, "/repo/.github/workflows/ci.yml", ".", s),
		);
		expect(diags?.map((d) => d.message)).toEqual([" ", "bad"]);
	});

	it("rust-clippy: a blank message on a located span is a finding", () => {
		const message = (text: string) =>
			JSON.stringify({
				reason: "compiler-message",
				message: {
					code: undefined,
					message: text,
					level: "warning",
					spans: [
						{
							file_name: "src/main.rs",
							line_start: 2,
							column_start: 1,
							is_primary: true,
						},
					],
				},
			});
		const finished = JSON.stringify({
			reason: "build-finished",
			success: true,
		});
		const diags = readEntries(
			[message(" "), message("real warning"), finished].join("\n"),
			(o, s) => parseClippyOutput(o, "src/main.rs", undefined, s),
		);
		expect(diags?.map((d) => d.message)).toEqual([" ", "real warning"]);
	});

	it("ruff: a blank message beside a real one keeps both", () => {
		const diags = readEntries(
			JSON.stringify([
				{
					code: "E999",
					message: " ",
					filename: "a.py",
					location: { row: 1, column: 1 },
				},
				{
					code: "E111",
					message: "real",
					filename: "a.py",
					location: { row: 2, column: 1 },
				},
			]),
			// The runner's own JSON branch (ruff.ts: `json !== null && hasEntries`).
			(o, s) => {
				const json = parseRuffJson(o, "a.py", s);
				return json !== null && hasEntries(json) ? json : null;
			},
		);
		expect(diags?.map((d) => d.message)).toEqual([" ", "real"]);
	});

	it("terragrunt: a blank summary beside a real diagnostic keeps both", () => {
		const diags = readEntries(
			JSON.stringify([
				{
					severity: "error",
					summary: " ",
					range: { filename: "terragrunt.hcl", start: { line: 1, column: 1 } },
				},
				{
					severity: "error",
					summary: "real",
					range: { filename: "terragrunt.hcl", start: { line: 2, column: 1 } },
				},
			]),
			(o, s) =>
				parseTerragruntOutput(
					o,
					"terragrunt.hcl",
					"/repo/unit/terragrunt.hcl",
					s,
				),
		);
		expect(diags?.map((d) => d.line)).toEqual([1, 2]);
	});
});
