/**
 * Ruff runner for dispatch system
 *
 * Dispatch mode is diagnostics-only.
 * Autofix is handled earlier by the post-write pipeline to avoid
 * mutating files mid-dispatch after LSP sync has already happened.
 * Supports venv-local installations.
 */

import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import { stripAnsi } from "../../sanitize.js";
import {
	getAutofixCapability,
	ruffBundledCodeMayBlock,
	ruffConfigArgs,
} from "../../tool-policy.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	parseToolRun,
	secondAnswer,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import { parseRuffOutput } from "./utils/diagnostic-parsers.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";
import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { hasEntries, semanticFor, skipped } from "../types.js";

/**
 * The fields of a ruff violation the parser reads. Every one carries its
 * `message` (fixture runner-output/ruff-lint/real), which a finding is never
 * built without (#6216); the rest the parser defaults.
 */
const RUFF_FIELDS = {
	message: "nonempty",
	code: { optional: "string" },
	filename: { optional: "string" },
	location: {
		optional: {
			fields: {
				row: { optional: "number" },
				column: { optional: "number" },
			},
		},
	},
	severity: { optional: "string" },
	fix: { optional: "unknown" },
} as const;

// A ruff violation names its `code` or its `filename` (#5258: an array of
// records that do neither is no ruff report); a syntax error's `code` is null
// (fixture runner-output/ruff-lint/real). A record that names neither makes the
// report unreadable (#6216).
const RUFF_REPORT = {
	list: {
		either: [
			{ fields: { ...RUFF_FIELDS, code: "string" } },
			{ fields: { ...RUFF_FIELDS, filename: "string" } },
		],
	},
} as const satisfies ReportShape;

/**
 * `null` is "this is no ruff JSON report" (#5258); `[]` is a report holding
 * nothing. `bundledConfig` says ruff ran under the package's own config, so only
 * {@link ruffBundledCodeMayBlock} codes stay errors (#6815).
 */
export function parseRuffJson(
	raw: string,
	filePath: string,
	sink: ReportSink,
	bundledConfig: boolean,
): Diagnostic[] | null {
	const parsed = sink.json(raw, RUFF_REPORT);
	if (!parsed) return null;

	const autofix = getAutofixCapability("ruff");
	return parsed.map((item, index) => {
		const severity =
			item.severity === "error" &&
			(!bundledConfig || ruffBundledCodeMayBlock(item.code))
				? "error"
				: "warning";
		const code = item.code || "ruff";
		const toolFixable = Boolean(item.fix);
		return {
			id: `ruff-${code}-${item.location?.row ?? index + 1}`,
			message: item.message,
			filePath: item.filename || filePath,
			line: item.location?.row ?? 1,
			column: item.location?.column ?? 1,
			severity,
			semantic: semanticFor(severity),
			tool: "ruff",
			rule: code,
			judgedApart: true,
			fixable: toolFixable,
			autoFixAvailable: toolFixable && (autofix?.safePipelineAutofix ?? false),
			fixKind:
				toolFixable && autofix?.fixKind !== "none"
					? autofix?.fixKind
					: undefined,
		};
	});
}

const ruffRunner: RunnerDefinition = {
	id: "ruff-lint",
	appliesTo: ["python"],
	priority: PRIORITY.FORMAT_AND_LINT_PRIMARY,
	lintsGivenContent: true,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "ruff");
		const cmd = await resolveToolCommandWithInstallFallback(cwd, "ruff");
		if (!cmd) {
			return toolAbsentSkip(cwd, { id: "ruff" });
		}

		// Shared config-args seam (#1247): the autofix path consumes the same
		// builder, so the package-owned fallback config can never drift.
		const configArgs = ruffConfigArgs(cwd);

		// Step 1: Capture diagnostics (before fixing) — teaching signal for the agent.
		const invocation = await readOnlyCheckInvocation({
			tool: "ruff",
			command: cmd,
			cwd,
			args: [
				"check",
				"--output-format",
				"json",
				...configArgs,
				// #5621: given bytes arrive on stdin under the file's real path, so
				// the config, the ignores and the reported filename are the file's.
				...(ctx.givenContent === undefined
					? [ctx.filePath]
					: ["--stdin-filename", ctx.filePath, "-"]),
			],
		});
		const checkResult = await safeSpawnAsync(
			invocation.command,
			invocation.args,
			{
				cwd,
				timeout: 30000,
				...(ctx.givenContent !== undefined && { input: ctx.givenContent }),
			},
		);

		// EXIT TABLE (Ruff 0.6 docs https://docs.astral.sh/ruff/linter/): 0 = clean, 1 = findings, 2 = findings/error or
		// tool error. A nonzero exit with valid findings stays findings; empty or
		// unparsable output must never become clean (#1816).
		const run = parseToolRun(
			"ruff",
			{ result: checkResult, exitCodes: { ran: [1, 2] } },
			(rawOutput, sink) => {
				// The report is stdout: ruff prints deprecation notices on stderr
				// beside a valid JSON document (#5411).
				const output = stripAnsi(rawOutput);
				const json = parseRuffJson(
					output,
					ctx.filePath,
					sink,
					configArgs.length > 0,
				);
				if (json !== null && hasEntries(json)) return json;
				const text = parseRuffOutput(output, ctx.filePath, cwd, sink);
				if (hasEntries(text)) return text;
				// #5258: a JSON array holding nothing is clean; output that is neither
				// a report nor a finding line is no ruff report. Blank output never
				// reaches here: the owner reads it as no report (#6205 F11).
				return json !== null ? EMPTY_REPORT : null;
			},
			{ parseStreams: "stdout-else-stderr" },
		);
		if (run.skipped) return run.skipped;
		// #6733: under `force-exclude` an excluded file answers `[]`, like a clean
		// one. `--show-files` names the file only when ruff would lint it.
		let analysed: boolean | undefined;
		if (
			run.diagnostics.length === 0 &&
			classifyRunOutcome({ result: checkResult }).kind === "ran" &&
			hasToolConfig("ruff", cwd)
		) {
			const listing = secondAnswer(
				"ruff",
				await safeSpawnAsync(
					cmd,
					["check", "--show-files", ...configArgs, ctx.filePath],
					{ cwd, timeout: 30000, cooldown: false },
				),
			);
			if (!listing) return skipped("read-unconfirmed");
			analysed = listing.stdout.trim() !== "";
		}
		return finishParsedRun({
			tool: "ruff",
			ctx,
			result: checkResult,
			diagnostics: run.diagnostics,
			report: run.report,
			analysed,
		});
	},
};

export default ruffRunner;
