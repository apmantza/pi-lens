import { reportedPath } from "../../dispatch/runners/utils/tool-failure.js";
import { toolBaseDir } from "../../path-types.js";
import type { OpengrepFinding, OpengrepResult } from "../../opengrep-client.js";
import type { ProjectDiagnostic, ProjectDiagnosticSeverity } from "../types.js";

/**
 * opengrep's `extra.severity` is semgrep-compatible: `ERROR` / `WARNING` /
 * `INFO` (verified against the real installed 1.25.0 binary's `--json`
 * output). `ERROR` is treated as blocking — the same convention gitleaks
 * secrets and knip's "unlisted dependency" findings use.
 */
function severityFor(raw: string): {
	severity: ProjectDiagnosticSeverity;
	blocking: boolean;
} {
	switch (raw.toUpperCase()) {
		case "ERROR":
			return { severity: "error", blocking: true };
		case "INFO":
			return { severity: "info", blocking: false };
		default:
			return { severity: "warning", blocking: false };
	}
}

function opengrepFindingToProjectDiagnostic(
	cwd: string,
	finding: OpengrepFinding,
): ProjectDiagnostic {
	const { severity, blocking } = severityFor(finding.severity);
	const cweSuffix = finding.cwe?.length ? ` (${finding.cwe[0]})` : "";
	const at = reportedPath(toolBaseDir(cwd), finding.path, cwd);
	return {
		filePath: at.filePath,
		line: finding.startLine,
		column: finding.startCol,
		severity,
		semantic: blocking ? "blocking" : "warning",
		tool: "opengrep",
		runner: "opengrep",
		rule: `opengrep:${finding.checkId}`,
		message: `${at.note}${finding.message}${cweSuffix}`,
		source: "project-scan",
	};
}

export function opengrepResultToProjectDiagnostics(
	cwd: string,
	result: OpengrepResult,
): ProjectDiagnostic[] {
	if (!result.success || result.findings.length === 0) return [];
	return result.findings.map((finding) =>
		opengrepFindingToProjectDiagnostic(cwd, finding),
	);
}
