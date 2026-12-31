import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { skipped } from "../types.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import { delimiter } from "node:path";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwdWithReason } from "../../tool-cwd.js";
import { toolBaseDir } from "../../path-types.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.js";
import type { ToolExitCodes } from "./utils/spawn-outcome.js";
import {
	parseToolRun,
	readReportLines,
	type ReportAnswer,
	REPORT_LINE,
	reportedPath,
} from "./utils/tool-failure.js";
import { finishParsedRun } from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";

// mypy exit codes: 0 = no type errors, 1 = type errors found, 2 = a blocking
// error. 2 is NOT a rejected invocation on its own — mypy reports a source
// SYNTAX error under 2 and still writes a normal parsable diagnostic to stdout
// (verified live against mypy 2.3.1: `syn.py:1: error: Invalid syntax
// [syntax]`). A bad flag or unreadable config also exits 2, but writes its
// message to STDERR and leaves stdout empty.
//
// EXIT TABLE (mypy 1.11 docs https://mypy.readthedocs.io/en/stable/command_line.html): 0 clean; 1 findings; 2 findings/error; other
// nonzero rejected. The exit code cannot separate the two, and the STREAM does:
// judges "nothing to parse" on stdout alone, while the parser still reads both.
// The table's remaining job is to reject any OTHER nonzero status.
const MYPY_EXIT_CODES: ToolExitCodes = { ran: [1, 2] };

// mypy output: file.py:10: error: Incompatible types [assignment]
//
// mypy follows imports and reports errors in OTHER modules, not just the file
// it was invoked on. Attribute each diagnostic to the file mypy names (group 1,
// resolved against cwd) rather than blanket-stamping ctx.filePath — otherwise a
// cross-file regression is mis-located onto the edited file (#265 A2). We do NOT
// filter to the edited file: surfacing the cross-file impact is the point.
/**
 * `null` is "this output is no mypy report" (#5258, #6205): not one line of it
 * is a `file:line: severity: text` report line (a `note` line is one: mypy
 * prints them on exit 0), or a `path:line` line does not read as one
 * (`readReportLines`). `[]` is a report that holds nothing.
 */
export function parseMypyOutput(
	raw: string,
	fallbackPath: string,
	cwd: string,
): ReportAnswer<Diagnostic> {
	const ranIn = toolBaseDir(cwd);
	return readReportLines<Diagnostic>(raw, (line) => {
		const match = line.match(
			/^(.+?):(\d+)(?::(\d+))?:\s*(error|warning|note):\s*(.+?)(?:\s+\[([^\]]+)\])?$/, // NOSONAR S8786: one line of mypy output, bounded only by the 32 MiB spawn output cap; quadratic on a long run of repeated ` [` (#6253)
		);
		if (!match) return undefined;
		const [, file, lineNum, col, level, message, errorCode] = match;
		if (!lineNum || !level || !message) return undefined;
		if (level === "note") return REPORT_LINE; // skip contextual notes
		const severity = level === "error" ? "error" : "warning";
		const rule = errorCode ?? "mypy";
		const placed = reportedPath(ranIn, file, fallbackPath);
		return {
			id: `mypy-${lineNum}-${rule}`,
			message:
				placed.note + (errorCode ? `[${errorCode}] ${message}` : message),
			filePath: placed.filePath,
			line: Number(lineNum),
			column: col ? Number(col) : 1,
			severity,
			semantic: semanticFor(severity),
			tool: "mypy",
			rule,
			defectClass: "correctness",
		};
	});
}

/**
 * mypy searches its cwd for modules and has no flag for more. Moving the cwd
 * to the config (#6086) must not drop the package the file lives in: a nested
 * `app/` with no `__init__.py` imports `app.models` through that directory.
 * `MYPYPATH` is mypy's own switch for it; the user's value stays after ours.
 */
function searchPathEnv(
	cwd: string,
	packageDir: string,
): NodeJS.ProcessEnv | undefined {
	if (packageDir === cwd) return undefined;
	const own = process.env.MYPYPATH;
	return {
		MYPYPATH: own ? [packageDir, own].join(delimiter) : packageDir,
	};
}

const mypyRunner: RunnerDefinition = {
	id: "mypy",
	appliesTo: ["python"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,
	requiresConfig: (cwd) => hasToolConfig("mypy", cwd),

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		// #6086: mypy runs where its config lives (the seam's config anchor), and
		// the package the file lives in still owns which mypy is found: its venv.
		const resolution = resolveRunnerCwdWithReason(ctx, "mypy");
		const cwd = resolution.cwd;
		const packageDir = resolution.packageDir ?? cwd;

		// Only run if mypy config exists — avoids false positives in untyped projects
		if (!mypyRunner.requiresConfig?.(cwd)) {
			return skipped("not-configured");
		}

		const cmd = await resolveToolCommandWithInstallFallback(packageDir, "mypy");

		if (!cmd) return toolAbsentSkip(packageDir, { id: "mypy" });

		const env = searchPathEnv(cwd, packageDir);
		const result = await safeSpawnAsync(
			cmd,
			// #6205 F23: `--no-pretty` beats a config's `pretty = True`, whose
			// indented source excerpt can hold a finding-shaped line that makes
			// the line grammar refuse the whole report.
			[
				"--no-error-summary",
				"--no-pretty",
				"--show-column-numbers",
				ctx.filePath,
			],
			{ timeout: 30000, cwd, ...(env && { env }) },
		);

		// #1816: this runner read `result.status` zero times, so an exit-2
		// config error reported the file as cleanly type-checked. The gate reads
		// stdout only (see MYPY_EXIT_CODES) so an exit-2 SYNTAX error, which
		// does write a diagnostic there, still reaches the parser.
		const raw = `${result.stdout ?? ""}${result.stderr ?? ""}`;
		// #1948: `parseOutput` keeps the split this runner already had — the gate
		// judges "did it run" on stdout alone, the parser still reads both
		// streams — so adding the parsed-nothing record does not widen the
		// did-it-run verdict.
		const run = parseToolRun(
			"mypy",
			{ result, output: result.stdout, exitCodes: MYPY_EXIT_CODES },
			(out) => parseMypyOutput(out, ctx.filePath, cwd),
			// mypy prints nothing for a clean file (fixture mypy/real, clean run).
			{ parseOutput: raw, silentWhenClean: true },
		);
		if (run.skipped) return run.skipped;

		const diagnostics = run.diagnostics;
		return finishParsedRun({
			tool: "mypy",
			ctx,
			result,
			diagnostics,
			report: run.report,
		});
	},
};

export default mypyRunner;
