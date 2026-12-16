import * as path from "node:path";
import { pathsEqual } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { findToolConfig } from "../../tool-config-presence.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import {
	resolveToolCommandWithInstallFallback,
	toolAbsentSkip,
} from "./utils/runner-helpers.js";
import {
	EMPTY_REPORT,
	parseToolRun,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import { finishParsedRun } from "./utils/tool-failure.js";
import { hasEntries, semanticFor } from "../types.js";

// A tflint report is an object with `issues`, `errors` or both (fixture
// runner-output/tflint/real). An issue or error that misses a field the
// parser reads makes the report unreadable (#6216).
const TFLINT_REPORT = {
	fields: {
		issues: {
			optional: {
				list: {
					fields: {
						rule: { fields: { name: "string", severity: "string" } },
						message: "string",
						range: {
							fields: {
								filename: { optional: "string" },
								start: { fields: { line: "number", column: "number" } },
							},
						},
					},
				},
			},
		},
		errors: { optional: { list: { fields: { message: "string" } } } },
	},
} as const satisfies ReportShape;

/**
 * `null` is "no tflint report" (#5258), and so is a report that holds only
 * tool errors (a plugin that did not load): neither says the file is clean.
 * `EMPTY_REPORT` is a report that was read and holds nothing for this file.
 */
function parseTflintOutput(
	raw: string,
	filePath: string,
	toolCwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const parsed = sink.json(raw, TFLINT_REPORT);
	// An object with neither `issues` nor `errors` is no tflint report.
	if (!parsed || (parsed.issues == null && parsed.errors == null)) return null;
	const issues = parsed.issues ?? [];
	if (issues.length === 0 && (parsed.errors?.length ?? 0) > 0) return null;

	// #3295: tflint loads EVERY `*.tf` in its working directory — `--filter` is
	// best-effort — and names each issue's own `range.filename`, relative to
	// the directory it ran in (`toolCwd`, which is the file's dir, not the
	// runner cwd).
	const absTarget = path.resolve(toolCwd, filePath);
	const diagnostics = issues.flatMap((issue): Diagnostic[] => {
		if (
			issue.range.filename &&
			!pathsEqual(path.resolve(toolCwd, issue.range.filename), absTarget)
		) {
			sink.otherFile({
				file: issue.range.filename,
				line: issue.range.start.line,
				message: issue.message,
			});
			return [];
		}
		const severity = issue.rule.severity === "error" ? "error" : "warning";
		return [
			{
				id: `tflint-${issue.rule.name}-${issue.range.start.line}`,
				message: `[${issue.rule.name}] ${issue.message}`,
				filePath,
				line: issue.range.start.line,
				column: issue.range.start.column,
				severity,
				semantic: semanticFor(severity),
				tool: "tflint",
				rule: issue.rule.name,
				fixable: false,
			},
		];
	});
	// A tflint report object (the owner read each issue) naming nothing here.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

const tflintRunner: RunnerDefinition = {
	id: "tflint",
	appliesTo: ["terraform"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "tflint");

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "tflint");
		if (!cmd) return toolAbsentSkip(cwd, { id: "tflint" });

		const absPath = path.resolve(cwd, ctx.filePath);
		const fileDir = path.dirname(absPath);
		const args = [
			"--format=json",
			"--no-color",
			`--filter=${path.basename(absPath)}`,
		];
		// tflint resolves `.tflint.hcl` from its own working directory and never
		// walks parents (its only fallback is `~/.tflint.hcl`). We run it from the
		// edited file's directory, so a repo-root config would govern nothing
		// beneath the root unless we name it. The seam is the same one the policy
		// asks. `TFLINT_CONFIG_FILE` set means no `--config`: it outranks the env
		// var in tflint's own precedence and would override a deliberate choice.
		const configPath = process.env.TFLINT_CONFIG_FILE
			? undefined
			: findToolConfig("tflint", fileDir)?.file;
		if (configPath) args.push(`--config=${configPath}`);

		const result = await safeSpawnAsync(cmd, args, {
			cwd: fileDir,
			timeout: 30000,
		});

		// #1948: tflint exits nonzero and writes its JSON report to stdout, so a
		// nonzero exit whose report yields zero diagnostics is a parser break,
		// not a clean file. No exit-code table: tflint's nonzero codes are not
		// verified against a real binary here, so the conservative
		// nothing-to-parse rule stays the only discriminator.
		const run = parseToolRun(
			"tflint",
			{
				result,
				// EXIT TABLE (TFLint 0.52 measured fixture): 0 clean; 1 error; 2 findings; other nonzero rejected.
				exitCodes: { ran: [1, 2] },
			},
			(out, sink) => parseTflintOutput(out, absPath, fileDir, sink),
		);
		if (run.skipped) return run.skipped;

		const diagnostics = run.diagnostics;
		return finishParsedRun({
			tool: "tflint",
			ctx,
			result,
			diagnostics,
			report: run.report,
			classify: (diagnostics) => {
				const hasErrors = diagnostics.some((d) => d.severity === "error");
				return {
					status: hasErrors ? "failed" : "succeeded",
					semantic: hasErrors ? "blocking" : "warning",
				};
			},
		});
	},
};

export default tflintRunner;
