/**
 * #6680 T1: the shared auxiliary-summary seam — fail-closed params, #1488
 * classification, profile promotion parity, rule identity/filtering, and the
 * deterministic summary + character budget.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { AUXILIARY_LSP_PROFILES } from "../../clients/dispatch/auxiliary-lsp.js";
import {
	applyAuxiliaryRuleFilter,
	assembleAuxiliaryReport,
	assembleBudgetedText,
	auxiliaryRuleIdentity,
	auxiliarySeverityName,
	auxiliarySummaryCounts,
	auxiliarySummaryRowLine,
	buildAuxiliarySummary,
	buildAuxiliarySummaryBlock,
	buildTieredListingBlocks,
	partialRuleFilteredOutLine,
	AUXILIARY_TIER_BLOCK_KINDS,
	isAuxiliaryRow,
	isPromotedAuxiliaryRow,
	parseAuxiliaryParams,
	planAuxiliary,
	spacedSummaryBlock,
	defaultAuxiliaryParams,
	MAX_OUTPUT_CHARS,
	type AuxiliaryRow,
} from "../../clients/dispatch/auxiliary-summary.js";
import { convertLspDiagnostics } from "../../clients/dispatch/utils/lsp-diagnostics.js";
import type { LSPDiagnostic } from "../../clients/lsp/client.js";
import {
	clearWidgetState,
	getFileDiagnosticSummaries,
	recordDiagnostics,
} from "../../clients/widget-state.js";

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

	// Recurrence (#6830 review): a `null` argument was quoted as "unknown".
	it.each([{ auxiliary: null }, { ruleOffset: null }])(
		"quotes a null argument it refuses: %o",
		(params) => {
			const result = parseAuxiliaryParams(params);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.refusal.content[0].text).toContain("null");
		},
	);

	// Recurrence (#6375 lint, no-base-to-string): an object argument was quoted
	// back to the agent as "[object Object]", which names nothing.
	it.each([
		{ auxiliary: { mode: "brief" } },
		{ ruleOffset: { mode: "brief" } },
	])("quotes an object argument it refuses: %o", (params) => {
		const result = parseAuxiliaryParams(params);
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.refusal.content[0].text).toContain('{"mode":"brief"}');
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

	// Recurrence: a throwing profile would lose its row, or the failure would
	// leave no record.
	it("keeps a row whose profile throws unpromoted, and records it once", () => {
		const profile = AUXILIARY_LSP_PROFILES.find(
			(one) => one.serverId === "ast-grep",
		)!;
		const semantic = vi.spyOn(profile, "semantic").mockImplementation(() => {
			throw new Error("boom");
		});
		resetDegradationLedger();
		try {
			const failing = row({
				severity: 1,
				serverId: "ast-grep",
				source: "ast-grep",
			});
			expect(isPromotedAuxiliaryRow(failing, "/x")).toBe(false);
			expect(isPromotedAuxiliaryRow(failing, "/x")).toBe(false);
			expect(
				getDegradationSummary().find(
					(group) => group.kind === "auxiliary-profile-semantic-failed",
				)?.count,
			).toBe(1);
		} finally {
			semantic.mockRestore();
			resetDegradationLedger();
		}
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

	it("matches a bare rule name containing ':' when the tool:rule reading finds nothing", () => {
		const colonRows = [
			row({ tool: "custom", rule: "foo:bar", code: undefined }),
			row({ tool: "custom", rule: "other", code: undefined }),
		];
		expect(
			applyAuxiliaryRuleFilter(colonRows, parsed({ includeRules: ["foo:bar"] }))
				.kept,
		).toHaveLength(1);
		expect(
			applyAuxiliaryRuleFilter(colonRows, parsed({ excludeRules: ["foo:bar"] }))
				.kept,
		).toHaveLength(1);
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

describe("partialRuleFilteredOutLine (#6680)", () => {
	it("states only that matched rows matched, never that they are all shown", () => {
		expect(partialRuleFilteredOutLine(2, 3)).toBe(
			"2 findings excluded by the active rule filters (includeRules/excludeRules); 3 matched.",
		);
		expect(partialRuleFilteredOutLine(1, 1)).toBe(
			"1 finding excluded by the active rule filters (includeRules/excludeRules); 1 matched.",
		);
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

	it("severity totals count individual rows, not the group's max severity times its count", () => {
		// 1 warning + 2 hints of markdownlint:MD032: the group's max severity is
		// warning, so group-count arithmetic rendered "3 warnings".
		const rows = [
			row({ tool: "markdownlint", code: "MD032", severity: 2, file: "a.md" }),
			row({ tool: "markdownlint", code: "MD032", severity: 4, file: "b.md" }),
			row({ tool: "markdownlint", code: "MD032", severity: 4, file: "b.md" }),
		];
		const summary = buildAuxiliarySummary(rows);
		const counts = auxiliarySummaryCounts(rows, summary);
		expect(counts.warnings).toBe(1);
		expect(counts.hints).toBe(2);
		expect(counts.errors).toBe(0);
		const block = buildAuxiliarySummaryBlock(rows, summary, parsed({}), "t");
		expect(block.headerLines[0]).toContain("1 warning, 2 hints");
		expect(block.headerLines[0]).not.toContain("3 warnings");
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

	it("selects the retained prefix without rebuilding the text per dropped line", () => {
		// Structural form of the O(N^2) regression: the disclosure callback is
		// the per-pop rebuild seam — the pre-fix loop called it (and re-joined
		// every line) once per dropped line, ~7900 calls here. Selecting the
		// retained prefix from precomputed cumulative lengths calls it only
		// for the final disclosure and the few deficit pops it causes.
		let disclosureCalls = 0;
		const lines = Array.from(
			{ length: 8000 },
			(_, i) => `  - ast-grep:rule-${i} [hint] \u00d71`,
		);
		const result = assembleBudgetedText(
			{ before: [], blocks: [lines] },
			(omitted) => {
				disclosureCalls += 1;
				return [`omitted: ${omitted.join(",")}`];
			},
		);
		expect(result.text.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
		expect(result.truncatedByChars).toBe(true);
		expect(disclosureCalls).toBeLessThanOrEqual(50);
	});

	// A block's protected prefix is never popped, even by
	// the deficit pops the disclosure itself forces after the initial fit;
	// higher-priority poppable lines shed instead.
	it("never pops a protected prefix when the disclosure forces deficit pops", () => {
		const result = assembleBudgetedText(
			{
				before: [],
				blocks: [
					["primary-1 " + "x".repeat(110), "primary-2 " + "x".repeat(110)],
					["", "File errors:", "missing-row " + "y".repeat(110)],
				],
				protectedPrefixCounts: [0, 2],
			},
			() => ["d".repeat(120)],
			300,
		);
		expect(result.text).toContain("File errors:");
		expect(result.text.indexOf("File errors:")).toBeLessThan(
			result.text.indexOf("d".repeat(10)),
		);
		expect(result.text).not.toContain("missing-row");
		expect(result.text).not.toContain("primary-2");
		expect(result.text.length).toBeLessThanOrEqual(300);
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
		// disclosure itself eats budget, so 1 of 10 primary rows survives
		// and the other 9 errors are char-omitted. The summary block's
		// protected prefix (header + first rule row) always survives, so
		// one summary row shows and the page cursor advances to 1.
		expect(result.truncatedByChars).toBe(true);
		expect(result.text.length).toBeLessThanOrEqual(400);
		expect(result.keptRowCounts).toEqual([1, 1]);
		expect(result.charOmittedErrors).toBe(9);
		expect(result.nextRuleOffset).toBe(1);
		expect(result.text).toContain("omittedErrors=9");
		expect(result.text).toContain("nextRuleOffset=1");
		expect(result.text).toContain("a:x [hint]");
		expect(result.text).not.toContain("no summary rows shown");
	});

	it("truncates a 4000-row summary through the single-pass seam, kept counts exact", () => {
		// Linear-time guard is the structural disclosure-call count in the
		// assembleBudgetedText case above (this seam routes through it); here
		// the exact kept/next counts at 4000 rows pin the retained prefix.
		const summaryLines = [
			"Auxiliary summary header",
			...Array.from(
				{ length: 4000 },
				(_, i) => `  - ast-grep:rule-${i} [hint] \u00d71`,
			),
		];
		const rows = summaryLines.slice(1);
		const result = assembleAuxiliaryReport({
			before: ["Primary findings (1):", "primary line"],
			blocks: [
				{ kind: "primary", lines: ["primary line"], rows: [1] },
				{
					kind: "summary",
					lines: summaryLines,
					rows,
					preambleCount: 1,
				},
			],
			ruleOffset: 0,
		});
		expect(result.text.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
		expect(result.keptRowCounts[1]).toBeGreaterThan(0);
		expect(result.nextRuleOffset).toBe(result.keptRowCounts[1]);
	});

	// Tiered blocks carry header/trailer lines as
	// `undefined` placeholders in `lineEntries`; dropped-row clauses must
	// count only real rows, never those placeholders.
	it("counts only the real row when a whole tier block is dropped at a 220-char budget", () => {
		const tierBlocks = buildTieredListingBlocks([
			{
				header: "src/a.ts",
				entries: [
					{
						line: "  primary row " + "x".repeat(80),
						tier: 0,
						entry: "row-1",
					},
				],
			},
		]);
		const result = assembleAuxiliaryReport(
			{
				before: ["b".repeat(250)],
				blocks: tierBlocks.map((block, tierIndex) => ({
					kind: AUXILIARY_TIER_BLOCK_KINDS[tierIndex]!,
					lines: block.lines,
					rows: block.lineEntries,
					isErrorRow: (entry: string | undefined) => entry !== undefined,
				})),
			},
			220,
		);
		expect(result.text).toContain("1 primary finding(s) not shown");
		expect(result.text).not.toContain("2 primary finding(s) not shown");
		expect(result.keptRowCounts[0]).toBe(0);
		expect(result.omittedRowsByBlock[0]).toEqual(["row-1"]);
	});

	it("reports no findings for a header-only stale group dropped at a 220-char budget", () => {
		const tierBlocks = buildTieredListingBlocks([
			{
				header: "src/stale.ts",
				trailerLines: ["  (scanned 5m ago)"],
				entries: [],
			},
		]);
		const result = assembleAuxiliaryReport(
			{
				before: ["b".repeat(250)],
				blocks: tierBlocks.map((block, tierIndex) => ({
					kind: AUXILIARY_TIER_BLOCK_KINDS[tierIndex]!,
					lines: block.lines,
					rows: block.lineEntries,
					isErrorRow: (entry: string | undefined) => entry !== undefined,
				})),
			},
			220,
		);
		expect(result.text).not.toContain("primary finding(s) not shown");
		// Only header/trailer lines were dropped and no summary
		// block exists, so the disclosure must name the non-row lines actually
		// omitted, never summary rows.
		expect(result.text).toContain("non-row line(s) not shown");
		expect(result.text).not.toContain("summary rows not shown");
		expect(result.keptRowCounts[1]).toBe(0);
		expect(result.omittedRowsByBlock[1]).toEqual([]);
	});

	// When summary rows really are the only lines
	// dropped, the fallback still names them.
	it("keeps the summary-rows disclosure when only summary rows are dropped, header-only drops aside", () => {
		const rows = Array.from(
			{ length: 10 },
			(_, i) => `  - a:rule-${i} [hint] \u00d71 ${"x".repeat(30)}`,
		);
		const result = assembleAuxiliaryReport(
			{
				before: [],
				blocks: [
					{
						kind: "summary",
						lines: ["Auxiliary summary header", ...rows],
						rows,
						preambleCount: 1,
					},
				],
				ruleOffset: 0,
			},
			400,
		);
		expect(result.truncatedByChars).toBe(true);
		expect(result.keptRowCounts[0]).toBeGreaterThan(0);
		expect(result.keptRowCounts[0]).toBeLessThan(10);
		expect(result.text).toContain("summary rows not shown");
		expect(result.text).not.toContain("non-row line(s) not shown");
	});

	// Maintainer review (error invariant): the assembler itself ranks errors
	// first inside the primary and promoted blocks, so no caller can forget
	// it — an error placed last behind 150 long warnings must survive a cut
	// that drops most of those warnings.
	it("ranks a primary error placed last ahead of 150 long warnings under the char cut", () => {
		const warningLine = (index: number) =>
			`warning-${index} ` + "w".repeat(120);
		const warnings = Array.from({ length: 150 }, (_, i) => ({
			severity: 2,
			message: `warning-${i}`,
		}));
		const errorRow = { severity: 1, message: "primary error last" };
		{
			const result = assembleAuxiliaryReport({
				before: [],
				blocks: [
					{
						kind: "primary",
						lines: [
							"Primary findings (151):",
							...warnings.map((_, i) => warningLine(i)),
							"error: primary error last",
						],
						rows: [...warnings, errorRow],
						preambleCount: 1,
						isErrorRow: (r: { severity: number }) => r.severity === 1,
					},
				],
			});
			expect(result.text).toContain("primary error last");
			// Errors go first: the error line precedes every surviving warning.
			expect(result.text.indexOf("primary error last")).toBeLessThan(
				result.text.indexOf("warning-0"),
			);
		}
	});

	it("ranks a promoted auxiliary error placed last ahead of promoted warnings", () => {
		const warnings = Array.from({ length: 150 }, (_, i) => ({
			severity: 2,
			message: `promoted warning-${i}`,
		}));
		const errorRow = { severity: 1, message: "promoted error last" };
		const result = assembleAuxiliaryReport({
			before: [],
			blocks: [
				{
					kind: "promoted",
					lines: [
						"Auxiliary findings (151):",
						...warnings.map(
							(_, i) => `promoted warning-${i} ` + "w".repeat(120),
						),
						"promoted error: promoted error last",
					],
					rows: [...warnings, errorRow],
					preambleCount: 1,
					isErrorRow: (r: { severity: number }) => r.severity === 1,
				},
			],
		});
		expect(result.text).toContain("promoted error last");
		expect(result.text.indexOf("promoted error last")).toBeLessThan(
			result.text.indexOf("promoted warning-0"),
		);
	});

	// Maintainer review (error invariant): when primary rows fill the budget,
	// the summary block's protected prefix (header + one rule row) still
	// renders, so an auxiliary error is counted in the header and one rule
	// is named with an advancing nextRuleOffset even at 1,200 rule types.
	it("protects the summary header and first rule row when primary rows fill the budget (1,200 rule types)", () => {
		const ruleLines = [
			"  - typos:err-rule [error] \u00d71",
			...Array.from(
				{ length: 1199 },
				(_, i) => `  - ast-grep:rule-${i} [hint] \u00d71`,
			),
		];
		const primaryLines = Array.from(
			{ length: 300 },
			(_, i) => `primary warning-${i} ` + "p".repeat(120),
		);
		const result = assembleAuxiliaryReport({
			before: [],
			blocks: [
				{
					kind: "primary",
					lines: ["Primary findings (300):", ...primaryLines],
					rows: primaryLines.map((message) => ({ severity: 2, message })),
					preambleCount: 1,
					isErrorRow: (r: { severity: number }) => r.severity === 1,
				},
				{
					kind: "summary",
					lines: [
						"Auxiliary summary (1 remaining \u2014 1 error across 1 file):",
						"  Tools: typos=1",
						"  Rule types (1200 active \u2014 all named; top 8 show file counts):",
						...ruleLines,
					],
					rows: ruleLines,
					preambleCount: 3,
				},
			],
			ruleOffset: 0,
		});
		expect(result.text).toContain("Auxiliary summary (1 remaining");
		expect(result.text).toContain("1 error");
		expect(result.text).toContain("typos:err-rule [error]");
		expect(result.nextRuleOffset).toBe(1);
		expect(result.text).toContain("nextRuleOffset=1");
		expect(result.keptRowCounts[1]).toBeGreaterThanOrEqual(1);
	});

	it("preserves `source` from a raw LSP row through convertLspDiagnostics and the widget store, so both surfaces share ts:2345", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-src-"));
		const file = path.join(dir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		try {
			clearWidgetState();
			const raw = {
				severity: 1,
				message: "type error",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
				source: "ts",
				code: 2345,
				serverId: "typescript",
			} as unknown as LSPDiagnostic;
			const converted = convertLspDiagnostics([raw], file);
			expect(converted[0]?.source).toBe("ts");
			recordDiagnostics(file, converted);
			const stored = getFileDiagnosticSummaries().find(
				(s) => s.filePath === file,
			)?.diagnostics?.[0];
			expect(stored?.source).toBe("ts");
			const rawKey = auxiliaryRuleIdentity({
				severity: 1,
				source: "ts",
				code: 2345,
				serverId: "typescript",
			}).key;
			const storedKey = auxiliaryRuleIdentity({
				severity: stored?.severity,
				tool: stored?.tool,
				source: stored?.source,
				rule: stored?.rule,
				serverId: stored?.serverId,
			}).key;
			expect(rawKey).toBe("ts:2345");
			expect(storedKey).toBe(rawKey);
		} finally {
			clearWidgetState();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the shared report plan (#6758)", () => {
	// Recurrence: the count of error rows a report does not list was computed
	// in two renderers, and no test read it through either.
	it("counts an error row the rule filters removed as omitted", () => {
		const plan = planAuxiliary(
			[
				row({ severity: "error", tool: "eslint", rule: "no-eval" }),
				row({ semantic: "blocking", tool: "eslint", rule: "no-eval" }),
				row({ severity: "warning", tool: "eslint", rule: "no-eval" }),
				row({ severity: "error", tool: "eslint", rule: "kept" }),
			],
			{ ...defaultAuxiliaryParams(), excludeRules: ["eslint:no-eval"] },
			process.cwd(),
			"lens_diagnostics",
		);
		expect(plan.inline).toHaveLength(1);
		expect(plan.omittedErrors).toBe(2);
	});

	// Recurrence: the blank line above the summary was written out in two
	// renderers, and dropping it left every test green.
	it("puts one blank line above a summary block that has rows, only then", () => {
		const block = {
			kind: "summary" as const,
			lines: ["head", "row"],
			rows: ["row"],
			preambleCount: 1,
		};
		expect(spacedSummaryBlock(block)).toMatchObject({
			lines: ["", "head", "row"],
			preambleCount: 2,
		});
		const empty = { ...block, lines: [], rows: [], preambleCount: 0 };
		expect(spacedSummaryBlock(empty).lines).toEqual([]);
	});
});
