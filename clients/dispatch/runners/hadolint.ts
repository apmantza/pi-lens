import { toolAbsentSkip } from "./utils/runner-helpers.js";
import * as path from "node:path";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.js";
import {
	EMPTY_REPORT,
	parseToolRun,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import { finishParsedRun } from "./utils/tool-failure.js";
import { hasEntries, semanticFor } from "../types.js";

// Every hadolint finding names its code, message, line and level (fixture
// runner-output/hadolint/real); a record without one makes the report
// unreadable (#6216).
const HADOLINT_REPORT = {
	list: {
		fields: {
			code: "string",
			message: "string",
			line: "number",
			level: "string",
			column: { optional: "number" },
			file: { optional: "string" },
		},
	},
} as const satisfies ReportShape;

/** `null` is "no hadolint report" (#5258); `EMPTY_REPORT` is one holding nothing for this file. */
function parseHadolintOutput(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const parsed = sink.json(raw, HADOLINT_REPORT);
	if (!parsed) return null;

	const diagnostics = parsed.flatMap((item): Diagnostic[] => {
		// #3295: hadolint takes a LIST of Dockerfiles and names each finding's
		// own `file`.
		if (item.file && !sink.isTarget(cwd, item.file, filePath)) {
			return [];
		}
		const severity = item.level === "error" ? "error" : "warning";
		return [
			{
				id: `hadolint-${item.code}-${item.line}`,
				message: `[${item.code}] ${item.message}`,
				filePath,
				line: item.line,
				column: item.column ?? 1,
				severity,
				semantic: semanticFor(severity),
				tool: "hadolint",
				rule: item.code,
				fixable: false,
			},
		];
	});
	// An array of hadolint records: a report, every finding in it elsewhere.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

/**
 * On a config it cannot read, hadolint 2.19 exits 0, says this on stderr as one
 * quoted line and lints with its defaults. 2.20 exits 1, says it unquoted over
 * several lines and lints nothing.
 */
const HADOLINT_CONFIG_REFUSED = "Error parsing your config file in  '";

function refusedHadolintConfig(
	stderr: string,
): { file: string; detail: string } | undefined {
	const line = stderr
		.split("\n")
		.map((raw) => (raw.startsWith('"') ? raw.slice(1) : raw))
		.find((raw) => raw.startsWith(HADOLINT_CONFIG_REFUSED));
	if (!line) return undefined;
	const rest = line.slice(HADOLINT_CONFIG_REFUSED.length);
	// The closing quote is the one before the colon: a path may hold its own.
	return { file: rest.slice(0, rest.indexOf("':")), detail: line };
}

const hadolintRunner: RunnerDefinition = {
	id: "hadolint",
	appliesTo: ["docker"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "hadolint");

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "hadolint");

		if (!cmd) {
			return toolAbsentSkip(cwd, { id: "hadolint" });
		}

		const result = await safeSpawnAsync(
			cmd,
			["--format", "json", "--no-fail", path.resolve(cwd, ctx.filePath)],
			{ cwd },
		);

		// #1948: hadolint runs with `--no-fail`, so it exits 0 even when it finds
		// something. A nonzero exit therefore means hadolint itself failed, and
		// zero parsed diagnostics out of whatever it printed is a parser break.
		const run = parseToolRun(
			"hadolint",
			{
				result,
				// EXIT TABLE (Hadolint 2.12 measured fixture): 0 clean; 1 findings; 2 error; other nonzero rejected.
				exitCodes: { ran: [1, 2] },
			},
			(out, sink) => parseHadolintOutput(out, ctx.filePath, cwd, sink),
			{ rejectedConfig: refusedHadolintConfig(result.stderr ?? "") },
		);
		if (run.skipped) return run.skipped;

		const diagnostics = run.diagnostics;
		return finishParsedRun({
			tool: "hadolint",
			ctx,
			result,
			diagnostics,
			report: run.report,
			classify: (diagnostics) => {
				const hasErrors = diagnostics.some((d) => d.severity === "error");
				return {
					status: "failed",
					semantic: hasErrors ? "blocking" : "warning",
				};
			},
		});
	},
};

export default hadolintRunner;
