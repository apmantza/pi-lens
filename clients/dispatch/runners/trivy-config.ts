/**
 * trivy config — per-edit IaC misconfiguration runner (#131 Mode 2).
 *
 * `trivy config <file>` runs Trivy's security-misconfiguration policy engine
 * (the former tfsec/Defsec checks) over infrastructure-as-code. Unlike the
 * dependency-CVE / secret / license modes (whole-tree session scans), misconfig
 * is genuine push-on-edit feedback, so it ships as a dispatch runner alongside
 * hadolint / tflint.
 *
 * v1 scope — the highest-value, lowest-overlap surface:
 *   - **Kubernetes manifests** (yaml with an `apiVersion:` + `kind:` signature):
 *     zero existing coverage in pi-lens, so no dedup needed.
 *   - **CloudFormation templates** (yaml OR json with an
 *     `AWSTemplateFormatVersion` key, or a `Resources` map whose entries carry
 *     an `AWS::`/`Custom::`-namespaced `Type`; refs #1757): same zero-overlap
 *     rationale as Kubernetes — trivy's `cloudformation` misconfig scanner is
 *     the only IaC-misconfig coverage pi-lens has for CFN.
 *   - **Dockerfiles**: overlaps hadolint on a few rules (`:latest`, root, …);
 *     the dispatcher suppresses trivy-config findings that hadolint already
 *     reports at the same line (`suppressRestatedFindings`), so trivy
 *     only adds the security checks hadolint lacks.
 *
 *   - **Terraform**: the `.tf` language files themselves — trivy evaluates
 *     the Terraform language directly, so no content gate is needed (unlike
 *     the yaml/k8s/CloudFormation heuristics above). Terragrunt (`.hcl`) is
 *     deliberately excluded: trivy has no terragrunt support, and terragrunt
 *     config is covered by the terragrunt runner instead.
 *
 * Deferred (tracked on #131): Helm chart rendering, Docker Compose.
 *
 * Gating: the same explicit `trivy.enabled` opt-in as the session-scan modes —
 * trivy is opt-in, period. (Misconfig needs only the small policy bundle, not
 * the 30-200 MB vuln DB, but we keep a single consent switch.) The misconfig
 * `--severity` floor reuses `pi-lens.trivy.minSeverity` (default HIGH).
 *
 * Refs: #131 (Mode 2)
 */

import {
	resolveToolCommandWithInstallFallback,
	toolAbsentSkip,
} from "./utils/runner-helpers.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	formatToolFailure,
	readReport,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { incrementDegradationCount } from "../../degradation-ledger.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import {
	peekTrivyEnabled,
	resolveSeverityFloor,
	type TrivySeverity,
} from "../../trivy-client.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	PolicySkipReason,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { faultSkip, hasEntries, skipped } from "../types.js";
/**
 * Heuristic: does this YAML look like a Kubernetes manifest (vs a CI workflow,
 * a Compose file, etc.)? A k8s object always declares a top-level `apiVersion:`
 * and `kind:`. Checked per-document so a multi-doc file with at least one k8s
 * object qualifies. Deliberately strict so we don't run trivy on every `.yaml`.
 */
export function looksLikeKubernetesManifest(content: string): boolean {
	for (const doc of content.split(/^---\s*$/m)) {
		if (/^apiVersion:\s*\S/m.test(doc) && /^kind:\s*\S/m.test(doc)) {
			return true;
		}
	}
	return false;
}

/**
 * Heuristic: does this file (yaml OR json) look like a CloudFormation
 * template? The unambiguous signal is the `AWSTemplateFormatVersion` key,
 * present on the vast majority of real templates; SAM templates instead
 * declare `Transform: AWS::Serverless-2016-10-31` (or an array containing
 * it). Templates that skip both still always declare a `Resources` map whose
 * entries carry a `Type` in the `AWS::`/`Custom::`/`Alexa::` namespaces — the
 * one field CFN mandates on every resource. Any one signal qualifies (refs
 * #1757).
 */
export function looksLikeCloudFormationTemplate(content: string): boolean {
	if (/AWSTemplateFormatVersion/.test(content)) return true;
	if (/Transform:\s*(\[.*)?["']?AWS::Serverless/.test(content)) return true;
	return /Type["']?\s*:\s*["']?(AWS|Custom|Alexa)::/.test(content);
}

function normalizeSeverity(raw: unknown): TrivySeverity {
	const s = typeof raw === "string" ? raw.toUpperCase() : "";
	if (s === "CRITICAL" || s === "HIGH" || s === "MEDIUM" || s === "LOW") {
		return s;
	}
	return "UNKNOWN";
}

// A result names its `Target` and a misconfiguration its `ID`; a record without
// one makes the report unreadable (#6216). trivy leaves `Misconfigurations`
// out of a result that has none, and `Results` out of a report that detected
// no config file.
const TRIVY_CONFIG_REPORT = {
	fields: {
		SchemaVersion: { optional: "unknown" },
		Results: {
			optional: {
				list: {
					fields: {
						Target: "string",
						Misconfigurations: {
							optional: {
								list: {
									fields: {
										ID: "nonempty",
										Title: { optional: "string" },
										Severity: { optional: "string" },
										Resolution: { optional: "string" },
										CauseMetadata: {
											optional: {
												fields: { StartLine: { optional: "number" } },
											},
										},
									},
								},
							},
						},
					},
				},
			},
		},
	},
} as const satisfies ReportShape;

/**
 * Map Trivy's `config --format json` report to diagnostics. The report is
 * `{ Results: [{ Target, Misconfigurations: [{ ID, Title, Severity,
 * CauseMetadata: { StartLine } }] }] }`. CRITICAL → blocking, the rest advisory.
 * Defensive: output that is no trivy report (not JSON, or a document with
 * neither `SchemaVersion` nor `Results`) returns `null` (#5258), which is not a
 * clean report's `EMPTY_REPORT`. Exported for unit tests.
 */
export function parseTrivyConfigOutput(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const report = sink.json(raw, TRIVY_CONFIG_REPORT);
	if (!report) return null;
	if (report.Results === undefined) {
		// trivy leaves `Results` out when it detected no config file.
		return report.SchemaVersion == null ? null : EMPTY_REPORT;
	}
	// A null `Results` is no list of results, so no report, as on master (#6250
	// r5: the owner's `optional` admits null, and it read as a clean file).
	if (report.Results === null) return null;

	const diagnostics: Diagnostic[] = [];
	// trivy names its Target relative to the folder of the file it was given
	// (measured on the nightly's trivy), whatever folder it ran in.
	const targetDir = path.dirname(path.resolve(cwd, filePath));
	for (const resultEntry of report.Results) {
		if (
			!sink.isTarget(targetDir, resultEntry.Target, path.resolve(cwd, filePath))
		)
			continue;
		for (const m of resultEntry.Misconfigurations ?? []) {
			const id = m.ID;
			const startLine = m.CauseMetadata?.StartLine;
			const line =
				typeof startLine === "number" && startLine > 0 ? startLine : 1;
			const severity = normalizeSeverity(m.Severity);
			const title = m.Title ?? id;
			const resolution = m.Resolution ? ` ${m.Resolution}` : "";
			diagnostics.push({
				id: `trivy-config-${id}-${line}`,
				message: `[${id}] ${title} (${severity}).${resolution}`.trim(),
				filePath,
				line,
				column: 1,
				severity: severity === "CRITICAL" ? "error" : "warning",
				semantic: severity === "CRITICAL" ? "blocking" : "warning",
				defectClass: "safety",
				tool: "trivy-config",
				rule: id,
				fixable: false,
			});
		}
	}
	// A trivy report with its `Results` array, no misconfiguration here.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

// Single opt-in switch: trivy is opt-in across all modes. `run()` and
// `policySkip` (the one predicate `effective_config` asks, #5830) both end
// here. The consent is read QUIETLY (#5875 F3): the report must not warn the
// user while it answers (effective-config.ts rule 2), and dispatch still
// reports through its own loud project load; `isTrivyEnabled` stays loud for
// `shouldScanTrivy`'s session-scan callers and helm-render's IaC consent.
function trivyConfigPolicySkip(cwd: string): PolicySkipReason | undefined {
	return peekTrivyEnabled(cwd) ? undefined : "not-enabled";
}

const trivyConfigRunner: RunnerDefinition = {
	id: "trivy-config",
	appliesTo: ["docker", "yaml", "terraform", "json"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	timeoutMs: 60_000,
	skipTestFiles: false,
	policySkip: (ctx) =>
		trivyConfigPolicySkip(resolveRunnerCwd(ctx, "trivy-config")),

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "trivy-config");

		// Stated, so a denied sibling's coverage notice names the opt-in rather
		// than a failed tool (#5042).
		const policySkip = trivyConfigPolicySkip(cwd);
		if (policySkip) return skipped(policySkip);

		const absPath = path.resolve(cwd, ctx.filePath);

		// YAML is far broader than k8s/CloudFormation; JSON is far broader than
		// CloudFormation — only scan files that look like one of the IaC
		// manifest shapes trivy's misconfig scanners understand (refs #1757).
		if (ctx.kind === "yaml" || ctx.kind === "json") {
			let content = "";
			try {
				content = fs.readFileSync(absPath, "utf-8");
			} catch {
				return { status: "skipped", diagnostics: [], semantic: "none" };
			}
			const isManifest =
				ctx.kind === "yaml"
					? looksLikeKubernetesManifest(content) ||
						looksLikeCloudFormationTemplate(content)
					: looksLikeCloudFormationTemplate(content);
			if (!isManifest) {
				return { status: "skipped", diagnostics: [], semantic: "none" };
			}
		}

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "trivy");
		if (!cmd) return toolAbsentSkip(cwd, { id: "trivy" });

		const severities = resolveSeverityFloor(cwd).join(",");
		const result = await safeSpawnAsync(
			cmd,
			[
				"config",
				// `--quiet` alone suppresses both the progress bar and log output.
				// `--no-progress` is NOT a `config` subcommand flag (unlike `fs`,
				// which does accept it) — trivy 0.73.0 exits 1 on the rejected
				// flag, but prints its full usage/help text (thousands of bytes)
				// to STDOUT before the FATAL line on stderr. That stdout is
				// non-empty, so an empty-output-only guard did not catch it: the
				// help text failed to JSON-parse, `parseTrivyConfigOutput`
				// returned `[]`, and this reported `{ status: "succeeded",
				// diagnostics: [] }` — a clean scan — on every single real
				// invocation (refs #1757; verified against the real installed
				// binary, not assumed).
				"--quiet",
				"--format",
				"json",
				"--severity",
				severities,
				absPath,
			],
			{ cwd, timeout: 60_000 },
		);

		// `trivy config` is not given `--exit-code`, so it exits 0 whenever it
		// completed (findings included — see parseTrivyConfigOutput's severity
		// mapping for how CRITICAL becomes blocking). ANY nonzero status is
		// therefore a real error, WITH or WITHOUT something on stdout — mirrors
		// the model already in clients/dispatch/runners/helm-render.ts's
		// runIacPass, which has the same "trivy prints usage text on a bad
		// flag" exposure and already got this right. A bounded ledger record
		// means a broken trivy invocation can no longer go unnoticed for an
		// entire lane's lifetime the way this one did (refs #1757).
		const outcome = classifyRunOutcome({
			result,
			output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
			exitCodes: { ran: [] },
		});
		if (outcome.kind !== "ran") {
			// #1816: one shared wording, one truncation, signal named. `subject`
			// stays the file path — the discriminating identity a reader needs
			// is WHICH file trivy stopped covering.
			incrementDegradationCount({
				kind: "runner-empty-result",
				subject: absPath,
				reason: formatToolFailure({
					tool: "trivy config",
					status: outcome.status,
					signal: outcome.signal,
					stderr: result.stderr || result.error?.message,
					stdout: result.stdout,
				}),
			});
			return faultSkip(
				outcome.kind === "rejected-invocation"
					? "rejected-invocation"
					: "did-not-run",
			);
		}

		// Exit 0 from here on: `finishParsedRun` owns the verdict, so a stdout
		// that is no trivy report reads as not checked, never clean (#5258).
		// #6741: trivy leaves `Results` out when it detected no config file, which
		// is what `skip-files` and `skip-dirs` leave it; a file it read and passed
		// has a result of its own (measured on trivy 0.77.0).
		let analysed: boolean | undefined;
		const read = readReport(result.stdout || "", (out, sink) => {
			analysed =
				sink.json(out, TRIVY_CONFIG_REPORT)?.Results === undefined
					? false
					: undefined;
			return parseTrivyConfigOutput(out, ctx.filePath, cwd, sink);
		});
		return finishParsedRun({
			tool: "trivy config",
			ctx,
			result,
			diagnostics: read.diagnostics,
			report: read.report,
			analysed,
		});
	},
};

export default trivyConfigRunner;
