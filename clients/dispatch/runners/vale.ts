import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { hasEntries, skipped } from "../types.js";
import * as path from "node:path";
import { pathsEqual } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { optionSafeTargetArg } from "../../tool-policy.js";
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
	finishParsedRun,
	parseToolRun,
	type ReportAnswer,
	type ReportSink,
} from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";

/**
 * Parse Vale JSON output.
 *
 * #1933 review F1: this used to assume a `{ Data: { Files: [...] } }`
 * envelope that no real `vale` binary ever emits -- that shape traces to an
 * unverified claim, never checked against a real run (AGENTS.md defect
 * shape 16). Verified against a real `vale --output JSON` v3.9.6 run: the
 * top level is a flat map keyed by the linted file's path (exactly the
 * string passed on the command line, so its exact spelling isn't load-
 * bearing here -- one file is linted per invocation, so this reads every
 * value in the map rather than matching a specific key), each value an
 * array of alert objects:
 *
 * {
 *   "path/passed/on/cli.md": [
 *     {
 *       "Line": 10,
 *       "Span": [5, 12],
 *       "Severity": "warning",
 *       "Message": "some message",
 *       "Check": "Google.SomeRule"
 *     }
 *   ]
 * }
 *
 * There is no separate "Column" field. `Span` is the [start, end] column
 * range of the match within `Line`; `Span[0]` is the column Vale's own
 * `--output line` formatter prints.
 *
 * Before this fix, the old shape meant `parsed?.Data?.Files` was always
 * undefined, so every real Vale run -- however many errors it actually
 * found -- silently parsed to zero diagnostics and reported "succeeded".
 */
interface ValeAlert {
	Line?: number;
	Span?: [number, number];
	Severity?: string;
	Message?: string;
	Check?: string;
	Action?: unknown;
}

type ValeOutput = Record<string, ValeAlert[]>;

/**
 * `null` is "this output is not a vale report" (#5411); `[]` is a report that
 * was read and holds nothing for this file. `finishParsedRun` tells them apart.
 */
export function parseValeOutput(
	raw: string,
	filePath: string,
	cwd: string,
	sink?: ReportSink,
): ReportAnswer<Diagnostic> {
	const diagnostics: Diagnostic[] = [];

	if (!raw.trim()) return null;
	const absTarget = path.resolve(cwd, filePath);

	try {
		const parsed = JSON.parse(raw) as ValeOutput;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return null;
		// A vale report maps each linted path to an array of alerts; a value that is
		// not an array makes it some other JSON.
		if (!Object.entries(parsed).every(([, alerts]) => Array.isArray(alerts)))
			return null;

		// #3295: vale's top level is keyed BY the linted file's path — the only
		// place the reported path appears. `Object.values` dropped it, so a
		// `.vale.ini` glob or a directory argv charged a second file's alerts to
		// the dispatched one.
		for (const [reported, alerts] of Object.entries(parsed)) {
			if (!Array.isArray(alerts)) continue;
			if (reported && !pathsEqual(path.resolve(cwd, reported), absTarget)) {
				if (alerts.length) sink?.otherFile();
				continue;
			}

			for (const alert of alerts) {
				if (!alert.Message) continue;

				const severityMap: Record<string, "error" | "warning" | "info"> = {
					error: "error",
					warning: "warning",
					info: "info",
					suggestion: "info",
				};
				const severity =
					severityMap[alert.Severity?.toLowerCase() ?? ""] ?? "warning";

				diagnostics.push({
					id: `vale-${alert.Line}-${alert.Check ?? "unknown"}`,
					message: `[${alert.Check ?? "vale"}] ${alert.Message}`,
					filePath,
					line: alert.Line ?? 1,
					column: alert.Span?.[0] ?? 1,
					severity,
					semantic: semanticFor(severity),
					tool: "vale",
					rule: alert.Check ?? "vale",
					fixable: false,
				});
			}
		}
	} catch {
		return null;
	}

	// A vale object of alert arrays (checked above): `{}` is its clean report.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

const valeRunner: RunnerDefinition = {
	id: "vale",
	appliesTo: ["markdown"],
	priority: PRIORITY.DOC_QUALITY,
	skipTestFiles: false,
	requiresConfig: (cwd) => hasToolConfig("vale", cwd),

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "vale");

		// Config-gated: skip unless a .vale.ini is found
		if (!valeRunner.requiresConfig?.(cwd)) {
			return skipped("not-configured");
		}

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "vale");

		if (!cmd) return toolAbsentSkip(cwd, { id: "vale" });

		// Vale exits 1 when a run reports an error-level alert and 0 for
		// warning or suggestion alerts alone (exit table below).
		// #5556: vale matches its `.vale.ini` section globs against this string, so
		// an absolute path missed `[docs/*.md]` and met `[**/.claude/**]` in a
		// lane's own ancestors (a silent `{}`); `-a.md` is a flag, not a file.
		const result = await safeSpawnAsync(
			cmd,
			["--output", "JSON", optionSafeTargetArg(cwd, ctx.filePath)],
			{ cwd, timeout: 15000 },
		);

		// #1816: this runner read `result.status` zero times, so a Vale that
		// rejected its config exited nonzero with an empty stdout, parsed to
		// zero alerts, and reported clean prose.
		//
		// #1948: `parseToolRun` adds the second gate. Vale's `Data.Files`
		// envelope bug produced exactly this shape — exit 1, a full JSON
		// report on stdout, zero alerts parsed — and left no record. Since
		// #5411 `finishParsedRun` also gives that run its verdict,
		// failed/parser_error, the same as every other JSON runner.
		const run = parseToolRun(
			"vale",
			{
				result,
				// EXIT TABLE (Vale 3.9.6 docs https://vale.sh/docs/topics/metrics/): 0 clean; 1 findings; 2 error; other nonzero rejected.
				// 2 is admitted although it is an error: its output is then read by
				// the parser, so a run that printed nothing parseable is a parse
				// error, never a clean file (#5411).
				exitCodes: { ran: [1, 2] },
			},
			(raw, sink) => parseValeOutput(raw, ctx.filePath, cwd, sink),
		);
		if (run.skipped) return run.skipped;

		return finishParsedRun({
			tool: "vale",
			ctx,
			result,
			diagnostics: run.diagnostics,
			report: run.report,
		});
	},
};

export default valeRunner;
