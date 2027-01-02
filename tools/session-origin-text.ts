/**
 * What `lens_diagnostics` says about whose work a finding is, when the process
 * holds more than one session (#6895). With one session every text here is the
 * one that names "this session".
 */

import {
	countOtherFolderFindingFiles,
	type FileDiagnosticSummary,
} from "../clients/widget-state.js";

const plural = (n: number): string => (n === 1 ? "" : "s");

/** The findings an empty delta does not show, by the session that made them. */
export function carriedOverText(
	carried: readonly FileDiagnosticSummary[],
): string {
	let text = "";
	for (const [files, origin] of [
		[
			carried.filter((f) => !f.otherSession),
			"carried over from earlier this session",
		],
		[carried.filter((f) => f.otherSession), "from another session"],
	] as const) {
		const issues = files.reduce((n, f) => n + f.diagnostics.length, 0);
		if (files.length > 0)
			text += ` ${issues} finding${plural(issues)} across ${files.length} file${plural(files.length)} ${origin} — use mode=all to see them.`;
	}
	return text;
}

/** Who diagnosed the files a count speaks for. */
export function diagnosedBy(
	summaries: readonly FileDiagnosticSummary[],
): string {
	const others = summaries.filter((s) => s.otherSession).length;
	return others === 0
		? "diagnosed this session"
		: `diagnosed, ${others} by another session`;
}

/** The mark on one file's line; nothing for the asking session's own. */
export const originMark = (summary: FileDiagnosticSummary): string[] =>
	summary.otherSession ? ["(from another session)"] : [];

/** One line when findings of another session's folder are left out. */
export function leftOutLines(
	includeFile: (filePath: string) => boolean,
): string[] {
	const n = countOtherFolderFindingFiles(includeFile);
	return n === 0
		? []
		: [
				`Not listed: ${n} file${plural(n)} with findings in another session's folder.`,
			];
}
