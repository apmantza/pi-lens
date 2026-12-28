/**
 * #6680 T1: the shared auxiliary-summary seam — fail-closed params, #1488
 * classification, profile promotion parity, rule identity/filtering, and the
 * deterministic summary + character budget.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	applyAuxiliaryRuleFilter,
	assembleAuxiliaryReport,
	assembleBudgetedText,
	auxiliaryRuleIdentity,
	auxiliarySeverityName,
	auxiliarySummaryRowLine,
	buildAuxiliarySummary,
	buildAuxiliarySummaryBlock,
	isAuxiliaryRow,
	isPromotedAuxiliaryRow,
	parseAuxiliaryParams,
	MAX_OUTPUT_CHARS,
	type AuxiliaryRow,
} from "../../clients/dispatch/auxiliary-summary.js";

const row = (overrides: Partial<AuxiliaryRow>): AuxiliaryRow => ({
	severity: 2,
	message: "m",
	...overrides,
});

function parsed(params: Parameters<typeof parseAuxiliaryParams>[0]) {
	const result = parseAuxiliaryParams(params);
	if (!result.ok) throw new Error("expected params to parse");
	return result.params;
}

describe("parseAuxiliaryParams (#6680)", () => {
	it("defaults to summary mode at offset 0", () => {
		expect(parsed({}).effectiveMode).toBe("summary");
		expect(parsed({}).ruleOffset).toBe(0);
	});

	it("an explicit mode always wins over includeRules auto-promotion", () => {
		expect(
			parsed({ auxiliary: "summary", includeRules: ["ast-grep:x"] })
				.effectiveMode,
		).toBe("summary");
		expect(
			parsed({ auxiliary: "none", includeRules: ["ast-grep:x"] }).effectiveMode,
		).toBe("none");
	});

	it("a non-empty includeRules auto-promotes to full when no mode is named", () => {
		expect(parsed({ includeRules: ["ast-grep:x"] }).effectiveMode).toBe("full");
	});

	it("refuses an unknown auxiliary mode, naming the accepted values", () => {
		const result = parseAuxiliaryParams({ auxiliary: "brief" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.refusal.isError).toBe(true);
			expect(result.refusal.content[0].text).toContain("summary, full, none");
		}
	});

	it("refuses non-array, non-string, blank, and malformed rule lists", () => {
		for (const bad of [
			{ includeRules: "ast-grep:x" },
			{ includeRules: [7] },
			{ includeRules: ["  "] },
			{ excludeRules: [""] },
			{ excludeRules: [":rule"] },
			{ excludeRules: ["*:"] },
		]) {
			expect(parseAuxiliaryParams(bad).ok, JSON.stringify(bad)).toBe(false);
		}
	});

	it("refuses a negative or non-integer ruleOffset", () => {
		expect(parseAuxiliaryParams({ ruleOffset: -1 }).ok).toBe(false);
		expect(parseAuxiliaryParams({ ruleOffset: 1.5 }).ok).toBe(false);
		expect(parseAuxiliaryParams({ ruleOffset: "2" }).ok).toBe(false);
		expect(parsed({ ruleOffset: 3 }).ruleOffset).toBe(3);
	});
});

describe("isAuxiliaryRow (#1488)", () => {
	it("classifies by the registered server role when serverId is present", () => {
		expect(isAuxiliaryRow(row({ serverId: "ast-grep" }))).toBe(true);
		expect(isAuxiliaryRow(row({ serverId: "opengrep" }))).toBe(true);
		expect(isAuxiliaryRow(row({ serverId: "typescript" }))).toBe(false);
	});

	it("falls back to the source profile for an unregistered serverId", () => {
		expect(
			isAuxiliaryRow(row({ serverId: "custom-scan", source: "Semgrep" })),
		).toBe(true);
	});

	it("uses auxiliary tool ids when serverId is absent", () => {
		expect(isAuxiliaryRow(row({ tool: "ast-grep-napi" }))).toBe(true);
		expect(isAuxiliaryRow(row({ tool: "tree-sitter" }))).toBe(true);
		expect(isAuxiliaryRow(row({ tool: "markdownlint" }))).toBe(true);
		expect(isAuxiliaryRow(row({ tool: "opengrep" }))).toBe(true);
	});

	it("keeps compilers, type-checkers, project linters, and heavy analyzers primary", () => {
		for (const tool of [
			"typescript",
			"eslint",
			"gitleaks",
			"trivy",
			"govulncheck",
			"knip",
			"jscpd",
			"madge",
			"dead-code",
		]) {
			expect(isAuxiliaryRow(row({ tool })), tool).toBe(false);
		}
	});
});

describe("isPromotedAuxiliaryRow (#6680 promotion parity)", () => {
	it("promotes flagged and already-blocking rows", () => {
		expect(isPromotedAuxiliaryRow(row({ flagged: true }), "/x")).toBe(true);
		expect(isPromotedAuxiliaryRow(row({ semantic: "blocking" }), "/x")).toBe(
			true,
		);
	});

	it("does not promote a non-blocking Opengrep auto error (no local config)", () => {
		const opengrepAuto = row({
			severity: 1,
			serverId: "opengrep",
			source: "Semgrep",
			code: "jwt-none-alg",
		});
		// An isolated empty fixture root has no opengrep config, so
		// allowBlocking is false there (never the ambient process cwd).
		const fixtureDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6680-opengrep-"),
		);
		try {
			expect(isPromotedAuxiliaryRow(opengrepAuto, fixtureDir)).toBe(false);
		} finally {
			fs.rmSync(fixtureDir, { recursive: true, force: true });
		}
	});

	it("promotes an ast-grep error, whose profile always allows blocking", () => {
		expect(
			isPromotedAuxiliaryRow(
				row({ severity: 1, serverId: "ast-grep", source: "ast-grep" }),
				"/x",
			),
		).toBe(true);
		expect(
			isPromotedAuxiliaryRow(
				row({ severity: 2, serverId: "ast-grep", source: "ast-grep" }),
				"/x",
			),
		).toBe(false);
	});

	it("promotes a profile-less auxiliary only at error severity", () => {
		expect(
			isPromotedAuxiliaryRow(row({ severity: 1, tool: "tree-sitter" }), "/x"),
		).toBe(true);
		expect(
			isPromotedAuxiliaryRow(row({ severity: 2, tool: "tree-sitter" }), "/x"),
		).toBe(false);
	});
});

describe("applyAuxiliaryRuleFilter (#6680)", () => {
	const rows = [
		row({ tool: "ast-grep", code: "nested-ternary", serverId: "ast-grep" }),
		row({ tool: "ast-grep", code: "no-alert", serverId: "ast-grep" }),
		row({ tool: "typos", code: undefined, serverId: "typos" }),
		row({ tool: "typescript", code: 2345, source: "ts" }),
	];

	it("matches tool:rule, bare rule, and tool:* case-insensitively", () => {
		expect(
			applyAuxiliaryRuleFilter(
				rows,
				parsed({ includeRules: ["AST-GREP:Nested-Ternary"] }),
			).kept,
		).toHaveLength(1);
		expect(
			applyAuxiliaryRuleFilter(rows, parsed({ includeRules: ["2345"] })).kept,
		).toHaveLength(1);
		expect(
			applyAuxiliaryRuleFilter(rows, parsed({ includeRules: ["ast-grep:*"] }))
				.kept,
		).toHaveLength(2);
	});

	it("excludeRules wins over includeRules", () => {
		const result = applyAuxiliaryRuleFilter(
			rows,
			parsed({
				includeRules: ["ast-grep:*"],
				excludeRules: ["nested-ternary"],
			}),
		);
		expect(result.kept).toHaveLength(1);
		expect(result.filteredOutCount).toBe(3);
	});

	it("normalizes a missing rule code to (no-rule) and strips double prefixes", () => {
		const summary = buildAuxiliarySummary([
			row({ tool: "typos", serverId: "typos", file: "a.md" }),
			row({
				tool: "ast-grep",
				rule: "ast-grep:no-alert",
				serverId: "ast-grep",
				file: "a.ts",
			}),
			row({
				tool: "opengrep",
				rule: "semgrep:rule-x",
				source: "Semgrep",
				file: "a.ts",
			}),
		]);
		const keys = summary.map((entry) => entry.key);
		expect(keys).toContain("typos:(no-rule)");
		expect(keys).toContain("ast-grep:no-alert");
		expect(keys).toContain("opengrep:rule-x");
		expect(keys).not.toContain("ast-grep:ast-grep:no-alert");
	});
});

describe("buildAuxiliarySummary (#6680)", () => {
	it("groups by key, keeps the highest severity, counts distinct files, and sorts deterministically", () => {
		const summary = buildAuxiliarySummary([
			row({ tool: "markdownlint", code: "MD032", severity: 4, file: "a.md" }),
			row({ tool: "markdownlint", code: "MD032", severity: 2, file: "b.md" }),
			row({ tool: "markdownlint", code: "MD032", severity: 4, file: "a.md" }),
			row({ tool: "ast-grep", code: "big", severity: 2, file: "a.ts" }),
			row({ tool: "ast-grep", code: "big", severity: 2, file: "a.ts" }),
			row({ tool: "ast-grep", code: "err", severity: 1, file: "a.ts" }),
		]);
		expect(summary[0]).toMatchObject({
			key: "ast-grep:err",
			severity: "error",
			count: 1,
		});
		// warning tier: count desc puts big (2) before MD032 ... MD032's highest
		// severity is warning too; tie on count 3 vs 2 -> MD032 first.
		expect(summary[1]).toMatchObject({
			key: "markdownlint:MD032",
			severity: "warning",
			count: 3,
			files: 2,
		});
		expect(summary[2]).toMatchObject({ key: "ast-grep:big", count: 2 });
	});

	it("breaks severity/count ties by code-unit key order", () => {
		const summary = buildAuxiliarySummary([
			row({ tool: "typos", code: "z-rule", severity: 4, file: "a" }),
			row({ tool: "typos", code: "a-rule", severity: 4, file: "a" }),
		]);
		expect(summary.map((entry) => entry.key)).toEqual([
			"typos:a-rule",
			"typos:z-rule",
		]);
	});
});

describe("assembleBudgetedText (#6680)", () => {
	it("keeps reserved lines and sheds the lowest-priority blocks first", () => {
		const long = "x".repeat(100);
		const result = assembleBudgetedText(
			{
				before: ["reserved header"],
				blocks: [
					["primary", long],
					["summary-1", "summary-2"],
				],
				after: ["reserved footer"],
			},
			(omitted) => [`omitted: ${omitted.join(",")}`],
			150,
		);
		expect(result.text.length).toBeLessThanOrEqual(150);
		expect(result.text).toContain("reserved header");
		expect(result.text).toContain("reserved footer");
		expect(result.text).toContain("primary");
		expect(result.text).not.toContain("summary-2");
		expect(result.truncatedByChars).toBe(true);
	});

	it("returns the text untouched when it fits", () => {
		const result = assembleBudgetedText(
			{ before: ["h"], blocks: [["a", "b"]] },
			() => ["should not render"],
		);
		expect(result.text).toBe("h\na\nb");
		expect(result.truncatedByChars).toBe(false);
		expect(MAX_OUTPUT_CHARS).toBe(16_000);
	});
});

describe("auxiliaryRuleIdentity parity (#6680 review round 1)", () => {
	it("canonicalizes raw and session-widget spellings of an opengrep row to opengrep:rule-x", () => {
		const raw = auxiliaryRuleIdentity(
			row({ source: "Semgrep", code: "rule-x", serverId: "opengrep" }),
		);
		const widget = auxiliaryRuleIdentity(
			row({
				tool: "opengrep",
				source: "Semgrep",
				rule: "Semgrep:rule-x",
				serverId: "opengrep",
			}),
		);
		expect(raw.key).toBe("opengrep:rule-x");
		expect(widget.key).toBe("opengrep:rule-x");
	});

	it("canonicalizes a primary ts row on both surfaces to ts:2345", () => {
		const raw = auxiliaryRuleIdentity(
			row({ source: "ts", code: 2345, serverId: "typescript" }),
		);
		const widget = auxiliaryRuleIdentity(
			row({
				tool: "lsp",
				source: "ts",
				rule: "ts:2345",
				serverId: "typescript",
			}),
		);
		expect(raw.key).toBe("ts:2345");
		expect(widget.key).toBe("ts:2345");
	});

	it("strips repeated redundant prefixes, not just one", () => {
		expect(
			auxiliaryRuleIdentity(
				row({
					tool: "opengrep",
					source: "Semgrep",
					rule: "opengrep:Semgrep:Semgrep:rule-x",
					serverId: "opengrep",
				}),
			).key,
		).toBe("opengrep:rule-x");
		expect(
			auxiliaryRuleIdentity(
				row({ tool: "ast-grep", rule: "ast-grep:ast-grep:no-alert" }),
			).key,
		).toBe("ast-grep:no-alert");
	});

	it("keeps a rule filter written for the canonical key on both surfaces", () => {
		const filters = parsed({ includeRules: ["opengrep:rule-x"] });
		const rows = [
			row({ source: "Semgrep", code: "rule-x", serverId: "opengrep" }),
			row({
				tool: "opengrep",
				source: "Semgrep",
				rule: "Semgrep:rule-x",
				serverId: "opengrep",
			}),
		];
		expect(applyAuxiliaryRuleFilter(rows, filters).kept).toHaveLength(2);
		const tsFilters = parsed({ includeRules: ["ts:2345"] });
		const tsRows = [
			row({ source: "ts", code: 2345, serverId: "typescript" }),
			row({
				tool: "lsp",
				source: "ts",
				rule: "ts:2345",
				serverId: "typescript",
			}),
		];
		expect(applyAuxiliaryRuleFilter(tsRows, tsFilters).kept).toHaveLength(2);
	});
});

describe("auxiliarySeverityName shares the session/LSP tiers (#6680)", () => {
	it("reads help/info/note as the information tier, matching matchesRecordSeverity", () => {
		expect(auxiliarySeverityName("help")).toBe("information");
		expect(auxiliarySeverityName("info")).toBe("information");
		expect(auxiliarySeverityName("note")).toBe("information");
		expect(auxiliarySeverityName("information")).toBe("information");
		expect(auxiliarySeverityName("hint")).toBe("hint");
	});

	it("reads numeric severities from the shared LSP owner table", () => {
		expect(auxiliarySeverityName(1)).toBe("error");
		expect(auxiliarySeverityName(2)).toBe("warning");
		expect(auxiliarySeverityName(3)).toBe("information");
		expect(auxiliarySeverityName(4)).toBe("hint");
	});
});

describe("summary file counts (spec section 2.5)", () => {
	it("shows (N files) only on first-page top-8 multi-file rows", () => {
		const multi = {
			key: "ast-grep:x",
			tool: "ast-grep",
			rule: "x",
			severity: "hint" as const,
			count: 3,
			files: 2,
		};
		const single = { ...multi, key: "ast-grep:y", rule: "y", files: 1 };
		expect(auxiliarySummaryRowLine(multi, 0, 0)).toContain("(2 files)");
		expect(auxiliarySummaryRowLine(multi, 7, 0)).toContain("(2 files)");
		expect(auxiliarySummaryRowLine(multi, 8, 0)).not.toContain("files)");
		expect(auxiliarySummaryRowLine(single, 0, 0)).toBe(
			"  - ast-grep:y [hint] \u00d73",
		);
		expect(auxiliarySummaryRowLine(multi, 2, 2)).not.toContain("(2 files)");
	});

	it("carries no file count on a later summary page", () => {
		const rows = [
			row({ tool: "ast-grep", code: "a-rule", file: "a.ts" }),
			row({ tool: "ast-grep", code: "a-rule", file: "b.ts" }),
			row({ tool: "ast-grep", code: "b-rule", file: "a.ts" }),
			row({ tool: "ast-grep", code: "b-rule", file: "b.ts" }),
		];
		const summary = buildAuxiliarySummary(rows);
		const page = buildAuxiliarySummaryBlock(
			rows,
			summary,
			parsed({ ruleOffset: 1 }),
			"lens_diagnostics",
		);
		expect(page.rowLines).toHaveLength(1);
		expect(page.rowLines[0]).not.toContain("files)");
		const firstPage = buildAuxiliarySummaryBlock(
			rows,
			summary,
			parsed({}),
			"lens_diagnostics",
		);
		expect(firstPage.rowLines[0]).toContain("(2 files)");
	});
});

describe("assembleAuxiliaryReport (#6680 final counts)", () => {
	it("derives kept rows, char-omitted errors and nextRuleOffset from the final kept lines", () => {
		const line = "p".repeat(40);
		const result = assembleAuxiliaryReport(
			{
				before: [],
				blocks: [
					{
						kind: "primary",
						lines: ["Primary findings (10):", ...Array(10).fill(line)],
						rows: Array.from({ length: 10 }, (_, i) => i + 1),
						preambleCount: 1,
						isErrorRow: () => true,
					},
					{
						kind: "summary",
						lines: [
							"header",
							"  - a:x [hint] \u00d71",
							"  - a:y [hint] \u00d71",
							"  - a:z [hint] \u00d71",
						],
						rows: ["x", "y", "z"],
						preambleCount: 1,
					},
				],
				ruleOffset: 0,
			},
			400,
		);
		// Exact pins for this fixture (probed on the built seam): the
		// disclosure itself eats budget, so 2 of 10 primary rows survive,
		// no summary row survives, and the other 8 errors are char-omitted.
		expect(result.truncatedByChars).toBe(true);
		expect(result.text.length).toBeLessThanOrEqual(400);
		expect(result.keptRowCounts).toEqual([2, 0]);
		expect(result.charOmittedErrors).toBe(8);
		expect(result.nextRuleOffset).toBe(0);
		expect(result.text).toContain("omittedErrors=8");
		expect(result.text).toContain("(nextRuleOffset=0)");
	});
});
