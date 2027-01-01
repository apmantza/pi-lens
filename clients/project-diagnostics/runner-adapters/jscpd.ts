import { reportedPath } from "../../dispatch/runners/utils/tool-failure.js";
import { toolBaseDir } from "../../path-types.js";
import { toProjectRelativePath } from "../../path-utils.js";
import type { DuplicateClone, JscpdResult } from "../../jscpd-client.js";
import type { ProjectDiagnostic } from "../types.js";

/**
 * A jscpd clone is a *relationship* between two spans (`fileA:startA` ↔
 * `fileB:startB`), unlike a single-point knip finding. Emit a diagnostic on
 * BOTH ends so the duplication surfaces on whichever file the agent is looking
 * at, each one naming the other end.
 */
function jscpdCloneToProjectDiagnostics(
	cwd: string,
	clone: DuplicateClone,
): ProjectDiagnostic[] {
	const ranIn = toolBaseDir(cwd);
	const a = reportedPath(ranIn, clone.fileA, cwd);
	const b = reportedPath(ranIn, clone.fileB, cwd);

	const make = (
		at: typeof a,
		line: number,
		other: typeof a,
		otherLine: number,
	): ProjectDiagnostic => ({
		filePath: at.filePath,
		line,
		severity: "warning",
		semantic: "warning",
		tool: "jscpd",
		runner: "jscpd",
		rule: "jscpd:duplicate",
		message: `${at.note}Duplicate code (${clone.lines} lines) — also at ${other.note}${toProjectRelativePath(other.filePath, cwd)}:${otherLine}`,
		source: "project-scan",
	});

	return [
		make(a, clone.startA, b, clone.startB),
		make(b, clone.startB, a, clone.startA),
	];
}

/**
 * Map a whole jscpd scan into per-file `ProjectDiagnostic`s (two per clone).
 * Empty when the scan failed or found no duplication.
 */
export function jscpdResultToProjectDiagnostics(
	cwd: string,
	result: JscpdResult,
): ProjectDiagnostic[] {
	if (!result.success || result.clones.length === 0) return [];
	return result.clones.flatMap((clone) =>
		jscpdCloneToProjectDiagnostics(cwd, clone),
	);
}
