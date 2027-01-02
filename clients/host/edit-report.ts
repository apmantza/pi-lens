/**
 * What a host says after an edit (#4938): the words and the choice between them
 * and silence. A host only wraps the text in its own envelope.
 */
import {
	type CoverageVerdict,
	verdictUncheckedReason,
} from "../dispatch/types.js";
import type { DependentsReply } from "../edit-verdict.js";
import { capFindings } from "../findings-cap.js";
import { showPath, toolBaseDir } from "../path-types.js";
import type { PipelineResult } from "../pipeline.js";

/** What the report reads of an edit's answer. */
export interface EditAnswer {
	filePath: string;
	verdict: CoverageVerdict;
	/** The per-edit pipeline's words; empty when a check called the file clean. */
	told?: string;
	ignored?: { reason: string };
	counts: {
		diagnostics: number;
		blockers: number;
		warnings: number;
		advisories: number;
	};
	diagnostics: readonly {
		line?: number;
		semantic: string;
		tool: string;
		rule?: string;
		message: string;
	}[];
	lsp?: { status: string };
}

/**
 * What the agent hears of the edit and of the files that depend on it; nothing
 * only when a check found them clean.
 */
export function toldOf(
	result: PipelineResult,
	dependents: DependentsReply,
): string {
	return [
		ownChecks(result),
		dependents.findings?.trim(),
		dependents.scopeNote?.trim(),
		...dependents.unchecked.map((reason) => dependentsGap(reason)),
	]
		.filter(Boolean)
		.join("\n\n");
}

const dependentsGap = (reason: string): string =>
	`\u26a0 dependents not fully checked: ${reason}`;

function ownChecks({ output, told, verdict }: PipelineResult): string {
	if (told?.allClear) return "";
	// The pipeline says once that a check is not done (#5258), and the hook's
	// agent has no status line that still says so beside a later reply.
	const reason =
		!told?.uncheckedSaid && verdict && verdictUncheckedReason(verdict);
	const unsaid = reason
		? `\u26a0 not checked: ${reason} (no findings is not a clean result)`
		: "";
	return [output.trim(), unsaid].filter(Boolean).join("\n\n");
}

/** Claude Code runs hooks side by side, so every answer names its file. */
const heading = ({ filePath }: EditAnswer, cwd: string): string =>
	`🔎 pi-lens: ${showPath(toolBaseDir(cwd), filePath)}`;

/** The words for a question, the cold pass and a server older than `told`. */
function formatReport(result: EditAnswer, cwd: string): string {
	const head = heading(result, cwd);
	if (result.ignored)
		return `${head} — ignored: ${result.ignored.reason} (not analyzed)`;
	const notChecked = verdictUncheckedReason(result.verdict);
	const lines = [
		// #2420: advisories (hint/info-tier style opinions) reported under their
		// own label — no longer folded into the warning count on this surface.
		`${head} — ${result.counts.blockers} blocking, ${result.counts.warnings} warning(s), ${result.counts.advisories} advisory(ies)`,
		...(notChecked === undefined
			? []
			: [`  ⚠ not checked: ${notChecked} (no findings is not a clean result)`]),
	];
	// Blocking rows first: the cut must not hide what the header counts.
	const rank = (d: (typeof result.diagnostics)[number]) =>
		d.semantic === "blocking" ? 0 : 1;
	const capped = capFindings(result.diagnostics, 30, rank);
	const ranked = [...capped.kept].sort((a, b) => rank(a) - rank(b));
	for (const d of ranked) {
		const marker = d.semantic === "blocking" ? "🔴" : "⚠";
		const label = d.rule ?? d.tool;
		lines.push(`  ${marker} L${d.line ?? "?"} ${label}: ${d.message}`);
	}
	if (capped.hidden.length > 0) {
		const hiddenBlocking = capped.hidden.filter(
			(d) => d.semantic === "blocking",
		).length;
		const blockingClause =
			hiddenBlocking > 0 ? `, including ${hiddenBlocking} blocking` : "";
		lines.push(`  … ${capped.hidden.length} more${blockingClause}`);
	}
	if (
		result.lsp &&
		(result.lsp.status === "skipped" || result.lsp.status === "deferred")
	) {
		lines.push(
			"  (LSP diagnostics were skipped or deferred — run pilens_analyze on the warm MCP server for type errors)",
		);
	}
	return lines.join("\n");
}

/**
 * The text for one answer, or nothing when there is nothing to say.
 * `dependentsUnchecked` says why an answer without `told` covers no dependents.
 */
export function editReport(
	result: EditAnswer,
	cwd: string,
	dependentsUnchecked?: string,
): string | undefined {
	if (result.told !== undefined)
		return result.told ? `${heading(result, cwd)}\n${result.told}` : undefined;
	if (dependentsUnchecked !== undefined)
		return `${formatReport(result, cwd)}\n  ${dependentsGap(dependentsUnchecked)}`;
	// A checked file with no findings is the one silent answer (clean → no noise).
	if (
		result.counts.diagnostics === 0 &&
		verdictUncheckedReason(result.verdict) === undefined
	)
		return undefined;
	return formatReport(result, cwd);
}
