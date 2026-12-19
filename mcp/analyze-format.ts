/**
 * Result formatter for the MCP `pilens_analyze` tool. Kept beside the server
 * so the ignored-result branch is testable without starting the stdio entry.
 */
import * as path from "node:path";
import type { McpAnalyzeResult } from "../clients/mcp/analyze.js";
import { verdictUncheckedReason } from "../clients/dispatch/types.js";
import { renderToolText as toolText } from "../tools/render-compact.js";

export function formatAnalyze(
	result: McpAnalyzeResult,
	cwd: string,
	mode: "warm" | "fresh",
	servedBy?: string,
): { content: { type: "text"; text: string }[] } {
	if (result.ignored) {
		const rel = path.relative(cwd, result.filePath) || result.filePath;
		const text =
			`${rel} [${mode}] — ignored: ${result.ignored.reason} (not analyzed)` +
			(servedBy ? `\n\nservedBy: ${servedBy}` : "");
		return toolText(text, servedBy ? { ...result, servedBy } : result);
	}
	// Surface the LSP outcome so a cold/indexing server's "0" is never silently
	// read as "clean" — a known limit on large projects (warm mode / re-run once
	// the persistent server has indexed gives complete LSP coverage).
	const lspNote = result.lsp
		? ` · lsp ${result.lsp.diagnosticCount} (${result.lsp.status}${result.lsp.failureKind ? `: ${result.lsp.failureKind}` : ""}, ${result.lsp.durationMs}ms)`
		: "";
	const notChecked = verdictUncheckedReason(result.verdict);
	const summary =
		`${path.relative(cwd, result.filePath) || result.filePath} [${mode}] — ` +
		`${result.counts.blockers} blocking, ${result.counts.warnings} warning(s), ` +
		// #2420: advisories (hint/info-tier style opinions) are reported under
		// their own label so they are no longer folded into the warning count.
		`${result.counts.advisories} advisory(ies), ` +
		`${result.counts.diagnostics} total` +
		// #5287: zero counts beside a check that never completed are not a clean
		// file, so the summary says so beside them.
		// A worker reply from an older build carries no verdict (the facade casts
		// it unvalidated), which the shared reader also treats as unchecked.
		(notChecked === undefined ? "" : ` · not checked: ${notChecked}`) +
		(result.latency ? ` · ${result.latency.totalDurationMs}ms` : "") +
		lspNote +
		(result.counts.fixed > 0 ? ` · ${result.counts.fixed} auto-fixed` : "") +
		(servedBy ? `\n\nservedBy: ${servedBy}` : "");
	return toolText(summary, servedBy ? { ...result, servedBy } : result);
}
