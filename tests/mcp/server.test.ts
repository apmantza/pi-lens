/**
 * MCP `pilens_analyze` result formatter: the ignored branch names the ignore
 * reason and never reads as a clean or not-checked report, and it keeps the
 * `servedBy` marker for a fresh-routed answer.
 */
import { describe, expect, it } from "vitest";
import type { McpAnalyzeResult } from "../../clients/mcp/analyze.js";
import { formatAnalyze } from "../../mcp/analyze-format.js";

const ignoredResult: McpAnalyzeResult = {
	filePath: "/workspace/ignored.ts",
	cwd: "/workspace",
	fileKind: "jsts",
	durationMs: 0,
	hasBlockers: false,
	verdict: { checked: false, reason: "ignored by project ignore config" },
	ignored: { reason: "ignored by project ignore config" },
	counts: {
		diagnostics: 0,
		blockers: 0,
		warnings: 0,
		advisories: 0,
		fixed: 0,
	},
	diagnostics: [],
};

describe("formatAnalyze ignored result", () => {
	it("names the ignored reason in warm mode", () => {
		const formatted = formatAnalyze(ignoredResult, "/workspace", "warm");
		const text = formatted.content[0]?.text ?? "";
		expect(text).toContain(
			"ignored.ts [warm] — ignored: ignored by project ignore config (not analyzed)",
		);
		expect(text).not.toContain("not checked:");
	});

	it("keeps the servedBy marker on a fresh-routed ignored result", () => {
		const formatted = formatAnalyze(
			ignoredResult,
			"/workspace",
			"fresh",
			"warm code stale: served fresh",
		);
		const text = formatted.content[0]?.text ?? "";
		expect(text).toContain(
			"ignored.ts [fresh] — ignored: ignored by project ignore config (not analyzed)",
		);
		expect(text).toContain("servedBy: warm code stale: served fresh");
	});
});
