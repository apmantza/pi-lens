import {
	type GovulncheckFinding,
	govulncheckProjectFrame,
	type GovulncheckResult,
} from "../../govulncheck-client.js";
import { reportedPath } from "../../dispatch/runners/utils/tool-failure.js";
import { toolBaseDir } from "../../path-types.js";
import type { ProjectDiagnostic } from "../types.js";

/**
 * A govulncheck finding is a vulnerable dependency of this module. Anchor a
 * called one at the project's own call site, and one that is only imported or
 * required at go.mod. Advisory (warning), not a code-blocking error.
 */
export function govulncheckFindingToProjectDiagnostic(
	cwd: string,
	finding: GovulncheckFinding,
): ProjectDiagnostic {
	const frame = govulncheckProjectFrame(finding);
	// govulncheck ran in `cwd` and prints a project file relative to it.
	const ranIn = toolBaseDir(cwd);
	const at = reportedPath(ranIn, frame?.filename || "go.mod", cwd);
	const fix = finding.fixedVersion ? ` (fixed in ${finding.fixedVersion})` : "";
	return {
		filePath: at.filePath,
		line: frame?.line,
		severity: "warning",
		semantic: "warning",
		tool: "govulncheck",
		runner: "govulncheck",
		rule: `govulncheck:${finding.osv}`,
		code: finding.packageName ?? finding.module,
		message: `${at.note}Vulnerability ${finding.osv}: ${finding.summary ?? (frame ? "reachable vulnerable dependency" : "vulnerable dependency")}${frame ? "" : " (required, not called)"}${fix}`,
		source: "project-scan",
	};
}

export function govulncheckResultToProjectDiagnostics(
	cwd: string,
	result: GovulncheckResult,
): ProjectDiagnostic[] {
	if (!result.success || result.findings.length === 0) return [];
	return result.findings.map((finding) =>
		govulncheckFindingToProjectDiagnostic(cwd, finding),
	);
}
