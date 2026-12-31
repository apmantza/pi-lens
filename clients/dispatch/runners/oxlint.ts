/**
 * Oxlint runner for dispatch system
 *
 * Fast JavaScript/TypeScript linter written in Rust.
 * Drop-in replacement for ESLint with better performance.
 *
 * Requires: oxlint (npm install -g oxlint)
 */

import * as path from "node:path";
import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { hasEntries, skipped } from "../types.js";
import { findToolConfig, hasToolConfig } from "../../tool-config-presence.js";
import { findLocalBinUpwards, localBinPath } from "../../package-manager.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwdWithReason, resolveToolCwd } from "../../tool-cwd.js";
import { truncatedByOutputCap } from "../../spawn-output-cap.js";
import {
	getJstsLintPolicyForCwd,
	optionSafeTargetArg,
} from "../../tool-policy.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
	PolicySkipReason,
} from "../types.js";
import { faultResult } from "../types.js";
import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.js";
import { spawnTimedOut } from "./utils/spawn-outcome.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	parseToolRun,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";

// One file's JSON report. Nothing legitimate approaches 8 MiB here, so this is
// a blast-radius bound on a runaway or wedged oxlint rather than a working
// limit — the same value MAX_SG_OUTPUT_BYTES and MAX_REPORT_BYTES use, and what
// makes `outputTruncated` reachable for this runner at all (#2100).
const MAX_OXLINT_OUTPUT_BYTES = 8 * 1024 * 1024;

const OXLINT_NO_FILES = Symbol("oxlint-no-files");
const OXLINT_NO_FILES_UNCONFIRMED = Symbol("oxlint-no-files-unconfirmed");
const OXLINT_NO_FILES_BANNER =
	"No files found to lint. Please check your paths and ignore patterns.";
const OXLINT_NO_FILES_REPORT_KEYS = new Set([
	"diagnostics",
	"number_of_files",
	"number_of_rules",
	"threads_count",
	"start_time",
]);

type OxlintProcessState =
	| "normal"
	| "spawn"
	| "timeout"
	| "killed"
	| "signal"
	| "truncated";
type OxlintNoFilesUnconfirmedReason =
	| `process-${Exclude<OxlintProcessState, "normal">}`
	| "status-zero"
	| "status-null"
	| "status-other"
	| "stderr-nonempty"
	| "banner-near"
	| "banner-missing"
	| "json-malformed"
	| "json-unknown-key"
	| "json-missing-key"
	| "json-known-field-invalid"
	| "diagnostics-nonempty"
	| "files-nonzero";

export type OxlintNoFilesDecision =
	| { kind: "expected-no-files" }
	| { kind: "ordinary-report" }
	| { kind: "unconfirmed-no-files"; reason: OxlintNoFilesUnconfirmedReason };

/**
 * Vite+'s `vp` from the project's own `node_modules/.bin`.
 *
 * Delegates to THE shared bin walker (#2544 review F1). This was a private,
 * UNCEILINGED copy of that walk, while `formatters.ts`'s `oxfmtFormatter`
 * resolved the SAME binary — `vp` — through the ceilinged `findInNodeModules`:
 * one `vp` resolver stopped at `$HOME` and the other climbed past it to the
 * filesystem root, so which policy applied depended on whether the format path
 * or the lint path asked. A `node_modules/.bin/vp` at or above `$HOME` can
 * never be this project's own Vite+ install (#2514).
 */
function resolveLocalVp(cwd: string): string | null {
	return localBinPath(findLocalBinUpwards("vp", cwd)) ?? null;
}

// `packageDir` is where the project's own `vp` is looked up, walking up to the
// trusted project root; past that the shared registry ladder answers (project
// shim from `cwd` to the root, then PATH with a version check, held in the
// shared latch).
async function resolveVitePlusCommand(
	packageDir: string,
	cwd: string,
): Promise<string | null> {
	const local = resolveLocalVp(packageDir);
	if (local) return local;
	return resolveToolCommandWithInstallFallback(cwd, "vp");
}

// The lint policy asks at the package the file lives in, never at a config
// anchor that only moved the spawn (#5541). `run()` and `policySkip` (the one
// predicate `effective_config` asks, #5830) both end here.
function oxlintPolicySkip(
	packageDir: string,
	selected: readonly string[] | undefined,
): PolicySkipReason | undefined {
	return getJstsLintPolicyForCwd(
		packageDir,
		selected,
	).preferredRunners.includes("oxlint")
		? undefined
		: "not-preferred";
}

const oxlintRunner: RunnerDefinition = {
	id: "oxlint",
	appliesTo: ["jsts"],
	priority: PRIORITY.LINT_SECONDARY,
	skipTestFiles: false,
	policySkip(ctx) {
		const resolution = resolveToolCwd("runner", "oxlint", ctx.filePath, ctx);
		return oxlintPolicySkip(
			resolution.packageDir ?? resolution.cwd,
			ctx.configuredLint?.tools,
		);
	},

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		// `cwd` is where the child starts (the config's directory, #5541); the
		// package the file lives in still answers every package-scoped question
		// below, so a root config moves the spawn and nothing else.
		const resolution = resolveRunnerCwdWithReason(ctx, "oxlint");
		const cwd = resolution.cwd;
		const packageDir = resolution.packageDir ?? cwd;
		const policySkip = oxlintPolicySkip(packageDir, ctx.configuredLint?.tools);
		if (policySkip) return skipped(policySkip);

		let cmd: string | null = null;
		let args: string[];
		if (hasToolConfig("vitePlus", packageDir)) {
			cmd = await resolveVitePlusCommand(packageDir, cwd);
		}
		// One spelling for lint and autofix (#5556): project-relative so the ignore
		// globs see the project's own path, `./`-prefixed so a `-D.ts` is a path.
		const target = optionSafeTargetArg(cwd, ctx.filePath);
		if (cmd) {
			args = ["lint", "--format", "json", target];
		} else {
			// One resolver (#5410): project shim at the package, managed, then PATH,
			// held in the shared latch, so a second PATH-only probe is not needed.
			cmd = await resolveToolCommandWithInstallFallback(packageDir, "oxlint");
			args = ["--format", "json", target];
		}
		if (!cmd) {
			return toolAbsentSkip(packageDir, { id: "oxlint" });
		}

		// Run oxlint (or Vite+'s vp lint wrapper) on the file.
		const invocation = await readOnlyCheckInvocation({
			tool: "oxlint",
			command: cmd,
			cwd,
			args,
		});
		const result = await safeSpawnAsync(invocation.command, invocation.args, {
			cwd,
			timeout: 30000,
			maxOutputBytes: MAX_OXLINT_OUTPUT_BYTES,
		});

		// Oxlint exits 0 whenever nothing at ERROR severity was found — that
		// includes a run that found only warnings, its own default severity
		// (#1947). A run that found nothing at all also exits 0, but still
		// prints a report with an empty `diagnostics` array, so parsing
		// unconditionally and branching on the parsed count (below) tells the
		// two apart instead of the exit code discarding the warning case.
		//
		// Parse JSON output. Fall back to the unix-format parser if JSON parsing
		// fails (older oxlint versions, malformed stderr noise, etc.) — keeps the
		// runner producing diagnostics even when the structured-fix metadata is
		// unavailable.
		const stdout = result.stdout ?? "";
		const stderr = result.stderr ?? "";
		const parsedOutput = stdout + stderr;
		const noFilesDecision = decideOxlintNoFiles(result, stdout, stderr);
		// #1994's shared gate classifies invocation and parsed-output failures.
		// The private markers preserve one legitimate nonzero/empty shape and
		// force a status-0 lookalike away from clean. Neither escapes this runner.
		// parseToolRun checks process failures before invoking this parser, so
		// spawn/timeout/killed/signal precedence remains owned by #1994.
		const parsedRun = parseToolRun<
			Diagnostic | typeof OXLINT_NO_FILES | typeof OXLINT_NO_FILES_UNCONFIRMED
		>(
			"oxlint",
			{
				result,
				output: parsedOutput,
				// EXIT TABLE (oxlint 0.8 measured fixture): 0 clean; 1 findings; 2 error; other nonzero rejected.
				exitCodes: { ran: [1, 2] },
			},
			(_output, sink) => {
				if (noFilesDecision.kind === "expected-no-files") {
					return [OXLINT_NO_FILES];
				}
				if (
					noFilesDecision.kind === "unconfirmed-no-files" &&
					result.status === 0
				) {
					return [OXLINT_NO_FILES_UNCONFIRMED];
				}
				const json = parseOxlintJson(stdout, ctx.filePath, cwd, sink);
				if (json !== null && hasEntries(json)) return json;
				const unix =
					stdout.length > 0
						? parseOxlintUnix(parsedOutput, ctx.filePath, cwd, sink)
						: [];
				if (hasEntries(unix)) return unix;
				// #5258: a JSON report holding nothing is clean; output that is
				// neither a report nor a unix finding line is no oxlint report.
				// Blank output never reaches here: the owner reads it as no
				// report (#6205 F11).
				return json !== null ? EMPTY_REPORT : null;
			},
			{ parseOutput: parsedOutput },
		);
		if (parsedRun.skipped) return parsedRun.skipped;

		if (parsedRun.diagnostics.includes(OXLINT_NO_FILES_UNCONFIRMED)) {
			const reason =
				noFilesDecision.kind === "unconfirmed-no-files"
					? noFilesDecision.reason
					: "status-zero";
			return faultResult(
				{ kind: "unconfirmed_output", failureMessage: `no-files-${reason}` },
				{
					id: `oxlint:no-files-unconfirmed:${reason}`,
					message: `oxlint no-files report was not canonical (${reason})`,
					filePath: ctx.filePath,
					line: 1,
					column: 1,
					tool: "oxlint",
				},
			);
		}
		const diagnostics = parsedRun.diagnostics.flatMap((diagnostic) =>
			diagnostic === OXLINT_NO_FILES ||
			diagnostic === OXLINT_NO_FILES_UNCONFIRMED
				? []
				: [diagnostic],
		);

		// A warning-only result on exit 0 is oxlint's normal outcome, not a
		// failure: exit 0 means nothing hit ERROR severity. `status: "failed"`
		// here would stop this arm from reporting "succeeded", which breaks two
		// things downstream — plan.ts's ["eslint", "oxlint", "biome-check-json"]
		// fallback group only stops at the first `status: "succeeded"` runner
		// (dispatcher.ts's `runGroup`), so biome-check-json would run again on
		// every warning-only save (extra spawns, a possible install, duplicate
		// findings); and it would mismatch the sibling convention (biome-check,
		// golangci-lint, rubocop) of keying `status` off blocking severity, not
		// off the tool's raw exit code. The findings themselves still reach the
		// delivery pipeline regardless of `status` — dispatcher.ts buckets by
		// each diagnostic's own `semantic`, so a warning stays a warning.
		return finishParsedRun({
			tool: "oxlint",
			ctx,
			result,
			diagnostics,
			// A well-formed report with no entry beside an error exit (a
			// `number_of_files: 0` report) is no proof of a clean file: the owner
			// reads that `nothing` at a nonzero exit as a parse error (#6205).
			report: parsedRun.report,
			// Real captured bytes: oxlint exits 1 with "No files found" and
			// `number_of_files: 0` when a config (root's or a nested one) excludes
			// the target, so the run read nothing.
			analysed: !parsedRun.diagnostics.includes(OXLINT_NO_FILES),
			classify: (diagnostics) => {
				const hasBlocking = diagnostics.some((d) => d.semantic === "blocking");
				return {
					status: !hasBlocking && result.status === 0 ? "succeeded" : "failed",
					semantic: hasBlocking ? "blocking" : "warning",
				};
			},
		});
	},
};

interface OxlintProcessEvidence {
	status?: number | null;
	error?: Error | null;
	failure?: string;
	signal?: NodeJS.Signals | null;
	outputTruncated?: boolean;
	spawnFailure?: { kind?: string };
}

function oxlintProcessState(result: OxlintProcessEvidence): OxlintProcessState {
	const failureKind = result.spawnFailure?.kind;
	if (truncatedByOutputCap(result)) return "truncated";
	if (spawnTimedOut(result)) return "timeout";
	if (result.failure === "aborted" || failureKind === "killed") return "killed";
	if (result.signal || result.failure === "signal") return "signal";
	if (result.failure === "spawn" || result.error) return "spawn";
	return "normal";
}

function isNonnegativeInteger(value: unknown): value is number {
	return Number.isInteger(value) && (value as number) >= 0;
}

function isPositiveInteger(value: unknown): value is number {
	return Number.isInteger(value) && (value as number) >= 1;
}

function isNonnegativeFinite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * One decision seam for every oxlint no-files axis (#1998).
 *
 * Real oxlint 1.79.0 establishes the only expected shape: a normal completed
 * process, exit 1, empty stderr, the exact no-files banner, and a JSON object
 * containing exactly the five captured summary fields with canonical types
 * and ranges. Diagnostics must be empty and `number_of_files` must be zero.
 *
 * Any process-control evidence wins before report bytes. Any no-files
 * lookalike that differs on status, stderr, banner, JSON syntax/schema,
 * diagnostics, or file count is unconfirmed rather than clean. A report with
 * no no-files evidence remains an ordinary oxlint report for the normal parser.
 */
export function decideOxlintNoFiles(
	result: OxlintProcessEvidence,
	stdout: string,
	stderr: string,
): OxlintNoFilesDecision {
	const processState = oxlintProcessState(result);
	if (processState !== "normal") {
		return {
			kind: "unconfirmed-no-files",
			reason: `process-${processState}`,
		};
	}

	const jsonStart = stdout.indexOf("{");
	const bannerText = (
		jsonStart === -1 ? stdout : stdout.slice(0, jsonStart)
	).trim();
	const banner =
		bannerText === OXLINT_NO_FILES_BANNER
			? "exact"
			: /no files found.+lint/i.test(bannerText)
				? "near"
				: "missing";

	let report: Record<string, unknown> | undefined;
	let jsonMalformed = jsonStart === -1;
	if (jsonStart !== -1) {
		try {
			const parsed = JSON.parse(stdout.slice(jsonStart)) as unknown;
			if (
				typeof parsed === "object" &&
				parsed !== null &&
				!Array.isArray(parsed)
			) {
				report = parsed as Record<string, unknown>;
			} else {
				jsonMalformed = true;
			}
		} catch {
			jsonMalformed = true;
		}
	}

	const hasFileCount =
		report !== undefined &&
		Object.prototype.hasOwnProperty.call(report, "number_of_files");
	const fileCount = report?.number_of_files;
	const hasNoFilesEvidence =
		banner !== "missing" ||
		(hasFileCount && (fileCount === 0 || !isNonnegativeInteger(fileCount)));
	if (!hasNoFilesEvidence) return { kind: "ordinary-report" };

	if (result.status == null) {
		return { kind: "unconfirmed-no-files", reason: "status-null" };
	}
	if (result.status === 0) {
		return { kind: "unconfirmed-no-files", reason: "status-zero" };
	}
	if (result.status !== 1) {
		return { kind: "unconfirmed-no-files", reason: "status-other" };
	}
	if (stderr.trim().length > 0) {
		return { kind: "unconfirmed-no-files", reason: "stderr-nonempty" };
	}
	if (banner === "near") {
		return { kind: "unconfirmed-no-files", reason: "banner-near" };
	}
	if (banner === "missing") {
		return { kind: "unconfirmed-no-files", reason: "banner-missing" };
	}
	if (jsonMalformed || !report) {
		return { kind: "unconfirmed-no-files", reason: "json-malformed" };
	}

	const keys = Object.keys(report);
	if (keys.some((key) => !OXLINT_NO_FILES_REPORT_KEYS.has(key))) {
		return { kind: "unconfirmed-no-files", reason: "json-unknown-key" };
	}
	if (
		OXLINT_NO_FILES_REPORT_KEYS.size !== keys.length ||
		[...OXLINT_NO_FILES_REPORT_KEYS].some(
			(key) => !Object.prototype.hasOwnProperty.call(report, key),
		)
	) {
		return { kind: "unconfirmed-no-files", reason: "json-missing-key" };
	}
	if (
		!Array.isArray(report.diagnostics) ||
		!isNonnegativeInteger(report.number_of_files) ||
		!isNonnegativeInteger(report.number_of_rules) ||
		!isPositiveInteger(report.threads_count) ||
		!isNonnegativeFinite(report.start_time)
	) {
		return {
			kind: "unconfirmed-no-files",
			reason: "json-known-field-invalid",
		};
	}
	if (report.diagnostics.length > 0) {
		return { kind: "unconfirmed-no-files", reason: "diagnostics-nonempty" };
	}
	if (report.number_of_files !== 0) {
		return { kind: "unconfirmed-no-files", reason: "files-nonzero" };
	}
	return { kind: "expected-no-files" };
}

// Oxlint codes look like "eslint(no-debugger)" or "oxc(approx-constant)".
// Strip the plugin prefix so the rule lines up with what users expect.
// indexOf-based extraction avoids a regex hot-spot Sonar flagged for
// potential super-linear backtracking on adversarial inputs.
function extractOxlintRule(code: string | undefined): string {
	if (!code) return "unknown";
	const open = code.indexOf("(");
	if (open === -1) return code;
	const close = code.indexOf(")", open + 1);
	if (close === -1 || close === open + 1) return code;
	return code.slice(open + 1, close);
}

/** The built-in plugins whose rules read the file's own syntax alone. */
const APART_PLUGINS: readonly string[] = ["eslint", "oxc", "unicorn"];
/** A config that is code may import the very file it is asked about. */
const DATA_CONFIGS = [".oxlintrc.json", ".oxlintrc.jsonc", "oxlint.json"];

// An oxlint JSON report carries its `diagnostics` array; a diagnostic with no
// `filename` is no finding the parser can place, so it makes the report
// unreadable (#6216). The fields the parser defaults stay optional.
const OXLINT_REPORT = {
	fields: {
		diagnostics: {
			list: {
				fields: {
					filename: "text",
					message: { optional: "string" },
					code: { optional: "string" },
					severity: { optional: "string" },
					help: { optional: "string" },
					labels: {
						optional: {
							list: {
								fields: {
									span: {
										optional: {
											fields: {
												line: { optional: "number" },
												column: { optional: "number" },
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

/** `null` is "this is no oxlint JSON report" (#5258); `[]` is a report holding nothing. */
export function parseOxlintJson(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): Diagnostic[] | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{")) return null;
	const parsed = sink.json(trimmed, OXLINT_REPORT);
	if (!parsed) return null;
	const diagnostics: Diagnostic[] = [];
	const at = path.dirname(path.resolve(cwd, filePath));
	const config = findToolConfig("oxlint", at)?.file;
	const dataConfig = !config || DATA_CONFIGS.includes(path.basename(config));
	for (const d of parsed.diagnostics) {
		if (!sink.isTarget(cwd, d.filename, filePath)) {
			continue;
		}
		const rule = extractOxlintRule(d.code ?? undefined);
		const label = d.labels?.[0]?.span;
		const lineNum = label?.line ?? 1;
		const colNum = label?.column ?? 1;
		const severity = d.severity === "error" ? "error" : "warning";
		const help = d.help?.trim();
		diagnostics.push({
			id: `oxlint-${rule}-${lineNum}`,
			message: `${d.message ?? "oxlint issue"} (${rule})`,
			filePath,
			line: lineNum,
			column: colNum,
			severity,
			semantic: semanticFor(severity),
			tool: "oxlint",
			rule,
			// An import rule, a type-aware one and a project's own plugin read more.
			...(dataConfig &&
				APART_PLUGINS.includes(d.code?.split("(")[0] ?? "") && {
					judgedApart: true as const,
				}),
			// Oxlint's help text is rule-specific guidance ("Remove the debugger
			// statement", "Consider removing this declaration"). Surface it as a
			// fix suggestion so the warning becomes actionable instead of falling
			// silently into code-quality.
			fixSuggestion: help && help.length > 0 ? help : undefined,
		});
	}
	return diagnostics;
}

function parseOxlintUnix(
	raw: string,
	filePath: string,
	cwd: string,
	sink: Pick<ReportSink, "isTarget">,
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	for (const line of raw.split("\n")) {
		// Parse: file:line:column: message (rule)
		const match = line.match(/^(.+):(\d+):(\d+):\s*(.+?)\s*\(([^)]+)\)$/); // NOSONAR S8786: one line of oxlint output, bounded only by its 8 MiB output cap; cubic on a long blank run followed by a non-blank (1k chars 119 ms, 2k chars 1.1 s); quadratic on a long `(` run (#6253)
		if (match) {
			const [, reportedPath, lineStr, _col, message, rule] = match;
			if (!reportedPath || !lineStr || !message || !rule) continue;
			if (!sink.isTarget(cwd, reportedPath, filePath)) {
				continue;
			}
			diagnostics.push({
				id: `oxlint-${rule}-${lineStr}`,
				message: `${message} (${rule})`,
				filePath,
				line: parseInt(lineStr, 10),
				severity: "warning",
				semantic: "warning",
				tool: "oxlint",
				rule,
			});
		}
	}
	return diagnostics;
}

export default oxlintRunner;
