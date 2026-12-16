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
	type ReportSink,
} from "./utils/tool-failure.js";
import { finishParsedRun } from "./utils/tool-failure.js";
import { hasEntries, semanticFor } from "../types.js";

interface TflintIssue {
	rule: { name: string; severity: string };
	message: string;
	range: {
		filename: string;
		start: { line: number; column: number };
	};
}

interface TflintOutput {
	issues: TflintIssue[];
	errors: Array<{ message: string }>;
}

/**
 * `null` is "no tflint report" (#5258), and so is a report that holds only
 * tool errors (a plugin that did not load): neither says the file is clean.
 * `[]` is a report that was read and holds nothing for this file.
 */
function parseTflintOutput(
	raw: string,
	filePath: string,
	toolCwd: string,
	sink?: ReportSink,
): ReportAnswer<Diagnostic> {
	if (!raw.trim()) return null;
	try {
		const parsed = JSON.parse(raw) as TflintOutput;
		// A tflint report is an object with `issues` or `errors`; any other JSON
		// (an array, a record of something else) is no report.
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed) ||
			(parsed.issues === undefined && parsed.errors === undefined)
		)
			return null;
		const issues = parsed.issues ?? [];
		if (issues.length === 0 && (parsed.errors?.length ?? 0) > 0) return null;

		// #3295: tflint loads EVERY `*.tf` in its working directory — `--filter` is
		// best-effort — and names each issue's own `range.filename`, relative to
		// the directory it ran in (`toolCwd`, which is the file's dir, not the
		// runner cwd).
		const absTarget = path.resolve(toolCwd, filePath);
		const diagnostics = issues.flatMap((issue): Diagnostic[] => {
			if (
				issue.range?.filename &&
				!pathsEqual(path.resolve(toolCwd, issue.range.filename), absTarget)
			) {
				sink?.otherFile({
					file: issue.range.filename,
					line: issue.range.start?.line,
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
		// A tflint report object (checked above) naming nothing for this file.
		return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
	} catch {
		return null;
	}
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
