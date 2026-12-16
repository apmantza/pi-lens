import { describe, expect, it } from "vitest";
import { parseSqlfluffOutput } from "../../../../clients/dispatch/runners/sqlfluff.js";
import { readEntries } from "../../../support/runner-double.js";

function violationJson(
	violations: Array<{
		code: string;
		description: string;
		line_no?: number;
		line_pos?: number;
	}>,
): string {
	return JSON.stringify([
		{
			filepath: "queries/example.sql",
			violations,
		},
	]);
}

describe("parseSqlfluffOutput — fixable propagation (#112 slice)", () => {
	it("marks layout / capitalisation rules as fixable with a fixSuggestion", () => {
		const raw = violationJson([
			{
				code: "LT01",
				description: "Expected single whitespace between identifiers.",
				line_no: 3,
				line_pos: 5,
			},
			{
				code: "CP01",
				description: "Keywords must be upper case.",
				line_no: 1,
				line_pos: 1,
			},
		]);
		const diags =
			readEntries(raw, (o, s) =>
				parseSqlfluffOutput(o, "queries/example.sql", ".", s),
			) ?? [];
		expect(diags).toHaveLength(2);
		for (const d of diags) {
			expect(d.tool).toBe("sqlfluff");
			expect(d.fixable).toBe(true);
			expect(d.fixSuggestion).toMatch(/sqlfluff fix/);
		}
	});

	it("does not mark rules outside the allowlist as fixable", () => {
		const raw = violationJson([
			{
				code: "AM01",
				description: "Ambiguous use of DISTINCT in select with GROUP BY.",
				line_no: 4,
				line_pos: 8,
			},
			{
				code: "ST05",
				description: "Move subquery to CTE.",
				line_no: 10,
				line_pos: 3,
			},
		]);
		const diags =
			readEntries(raw, (o, s) =>
				parseSqlfluffOutput(o, "queries/example.sql", ".", s),
			) ?? [];
		expect(diags).toHaveLength(2);
		for (const d of diags) {
			expect(d.fixable).toBe(false);
			expect(d.fixSuggestion).toBeUndefined();
		}
	});

	// #5258: `[]` is a report that was read and holds nothing; `null` is output
	// that is no sqlfluff report, never a clean file.
	it("answers [] for an empty report and null for blank or foreign output", () => {
		expect(
			readEntries("", (o, s) =>
				parseSqlfluffOutput(o, "queries/example.sql", ".", s),
			),
		).toBeNull();
		expect(
			readEntries("[]", (o, s) =>
				parseSqlfluffOutput(o, "queries/example.sql", ".", s),
			),
		).toEqual([]);
		expect(
			readEntries("not json", (o, s) =>
				parseSqlfluffOutput(o, "queries/example.sql", ".", s),
			),
		).toBeNull();
		expect(
			readEntries("{}", (o, s) =>
				parseSqlfluffOutput(o, "queries/example.sql", ".", s),
			),
		).toBeNull();
	});

	it("falls back to code 'SQL' when sqlfluff omits a code (never matches the allowlist)", () => {
		const raw = JSON.stringify([
			{
				filepath: "queries/example.sql",
				violations: [
					{
						description: "Some violation without a code field.",
						line_no: 1,
						line_pos: 1,
					},
				],
			},
		]);
		const diags =
			readEntries(raw, (o, s) =>
				parseSqlfluffOutput(o, "queries/example.sql", ".", s),
			) ?? [];
		expect(diags).toHaveLength(1);
		expect(diags[0].rule).toBe("SQL");
		expect(diags[0].fixable).toBe(false);
	});

	// sqlfluff 3+ prints `start_line_*`; a parser reading only the `line_*`
	// spelling older versions wrote put every real finding on 1:1 (#6250 r1).
	it("places a finding at start_line_no/start_line_pos, and at line_no/line_pos for an older sqlfluff", () => {
		const raw = JSON.stringify([
			{
				filepath: "queries/example.sql",
				violations: [
					{
						code: "LT01",
						description: "Expected single whitespace.",
						start_line_no: 3,
						start_line_pos: 9,
					},
					{
						code: "LT01",
						description: "Expected single whitespace.",
						line_no: 4,
						line_pos: 2,
					},
				],
			},
		]);
		const diags =
			readEntries(raw, (o, s) =>
				parseSqlfluffOutput(o, "queries/example.sql", ".", s),
			) ?? [];
		expect(diags.map((d) => [d.line, d.column])).toEqual([
			[3, 9],
			[4, 2],
		]);
	});
});
