/**
 * The rows of a `source=lsp` report: how one is capped, filtered and printed,
 * and which auxiliaries the report does not speak for.
 */
import { auxiliaryNotRunSentences } from "../clients/dispatch/auxiliary-lsp.js";
import { auxiliaryServerAppliesToFile } from "../clients/lsp/config.js";
import { LSP_SEVERITY_NAMES } from "../clients/lsp/severity-names.js";
import { capFindings } from "../clients/findings-cap.js";
import type { LSPDiagnostic } from "../clients/lsp/client.js";
import { toDisplayPath } from "../clients/path-utils.js";
import { type NotChecked, noteRows } from "./tool-data.js";

export const MAX_DIAGNOSTICS = 200;

export type FileDiag = {
	file: string;
	line?: number;
	character?: number;
	severity: number;
	message: string;
	source?: string;
	serverId?: string;
	code?: string | number;
};

/**
 * #6680: the one cap for a diagnostics list. `capFindings` (the shared owner
 * in `clients/findings-cap.ts`) selects in priority order (primary errors,
 * other primary rows, promoted auxiliary rows, auxiliary errors, other
 * auxiliary rows; without a promoted predicate the middle three collapse to
 * auxiliary errors); this caller counts the hidden rows by kind. A slice before
 * ranking let auxiliary hints in an early file decide which later primary
 * errors survived.
 */
export type CappedDiagnostics<T> = {
	kept: T[];
	truncated: boolean;
	omitted: number;
	omittedErrors: number;
	/** Hidden primary rows that are not errors. */
	omittedPrimary: number;
	omittedAuxiliary: number;
};

export function capDiagnostics<T extends { severity: number }>(
	rows: readonly T[],
	isPrimary: (row: T) => boolean,
	cap = MAX_DIAGNOSTICS,
	// #6680: promoted auxiliary rows outrank the inline auxiliary remainder
	// (budget priority 3 over 5); absent, the pre-#6680 four buckets hold.
	isPromoted?: (row: T) => boolean,
): CappedDiagnostics<T> {
	const { kept, hidden } = capFindings(rows, cap, (row) => {
		const error = row.severity === 1;
		if (isPrimary(row)) return error ? 0 : 1;
		if (isPromoted !== undefined) return isPromoted(row) ? 2 : error ? 3 : 4;
		return error ? 2 : 3;
	});
	let omittedErrors = 0;
	let omittedPrimary = 0;
	let omittedAuxiliary = 0;
	for (const row of hidden) {
		const error = row.severity === 1;
		if (error) omittedErrors += 1;
		if (!isPrimary(row)) omittedAuxiliary += 1;
		else if (!error) omittedPrimary += 1;
	}
	return {
		kept,
		truncated: hidden.length > 0,
		omitted: hidden.length,
		omittedErrors,
		omittedPrimary,
		omittedAuxiliary,
	};
}

export function diagnosticsCapSummary(
	total: number,
	shown: number,
	omitted: Pick<
		CappedDiagnostics<unknown>,
		"omittedErrors" | "omittedPrimary" | "omittedAuxiliary"
	>,
): string {
	const reasons: string[] = [];
	if (omitted.omittedErrors > 0) {
		reasons.push(
			`${omitted.omittedErrors} error${omitted.omittedErrors === 1 ? "" : "s"} not shown`,
		);
	}
	if (omitted.omittedPrimary > 0) {
		reasons.push(
			`${omitted.omittedPrimary} non-error primary row${omitted.omittedPrimary === 1 ? "" : "s"} not shown`,
		);
	}
	if (omitted.omittedAuxiliary > 0)
		reasons.push("auxiliary rows dropped first");
	return `Found ${total} diagnostics (showing ${shown}; ${reasons.join("; ")}):`;
}

export function omittedDiagnosticsLine(
	omitted: number,
	omittedErrors: number,
): string {
	const errorClause =
		omittedErrors > 0
			? `, including ${omittedErrors} error${omittedErrors === 1 ? "" : "s"}`
			: "";
	return `... (${omitted} more diagnostics not shown${errorClause})`;
}

export function applySeverityFilter<T extends { severity: number }>(
	diags: T[],
	severity: string,
): T[] {
	if (severity === "all") return diags;
	const maxLevel: Record<string, number> = {
		error: 1,
		warning: 2,
		information: 3,
		hint: 4,
	};
	const max = maxLevel[severity] ?? 0;
	if (max === 0) return diags;
	return diags.filter((d) => (d.severity ?? 3) <= max);
}

export function formatDisplayDiag(d: FileDiag): string {
	const sevName = LSP_SEVERITY_NAMES[d.severity] ?? "unknown";
	const file = toDisplayPath(d.file);
	const loc =
		d.line !== undefined
			? `${file}:${d.line + 1}:${(d.character ?? 0) + 1}`
			: file;
	const src = d.source ? `[${d.source}]` : "";
	const code = d.code ? ` (${d.code})` : "";
	return `${loc}: ${sevName}${src}${code}: ${d.message}`;
}

export function formatDiag(diag: LSPDiagnostic): string {
	const loc =
		diag.range?.start?.line !== undefined
			? `L${diag.range.start.line + 1}:${(diag.range.start.character ?? 0) + 1}`
			: "";
	const src = diag.source ? `[${diag.source}]` : "";
	const code = diag.code ? ` (${diag.code})` : "";
	const sevName = LSP_SEVERITY_NAMES[diag.severity] ?? "unknown";
	return `${loc}: ${sevName}${src}${code}: ${diag.message}`;
}

/**
 * #1470: names the auxiliaries a read does not speak for, so "no auxiliary
 * findings" can never be read as "the security scanners found nothing".
 */
export function auxiliaryCoverageLine(
	unconfirmedServerIds: readonly string[],
	takesWaitMs = true,
): string | undefined {
	return unconfirmedServerIds.length > 0
		? `Auxiliary coverage INCOMPLETE — ${[...unconfirmedServerIds].join(", ")} did not answer within the wait budget, so ${unconfirmedServerIds.length === 1 ? "its findings are" : "their findings are"} NOT included here. This is not a clean bill of health for ${unconfirmedServerIds.length === 1 ? "that scanner" : "those scanners"}; re-check after the next edit.${takesWaitMs ? " waitMs can extend an ordinary wait, but it cannot override a session-demoted scanner." : ""}`
		: undefined;
}

/** Of the servers this call leaves unstarted, the ones that apply to this file. */
export function auxiliariesNotRun(
	file: string,
	serverScope: "primary" | "all",
	excludeServerIds: ReadonlySet<string> | undefined,
): string[] {
	if (serverScope !== "all") return [];
	return [...(excludeServerIds ?? [])]
		.filter((id) => auxiliaryServerAppliesToFile(id, file))
		.sort();
}

export function notRunRows(serverIds: Iterable<string>): NotChecked[] {
	return [...serverIds].flatMap((id) =>
		noteRows(id, auxiliaryNotRunSentences([id]).join(" ")),
	);
}
