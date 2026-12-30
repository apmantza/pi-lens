import { skipped } from "../types.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { PRIORITY } from "../priorities.js";
import type {
	DispatchContext,
	NonEmptyDiagnostics,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { findingsResult } from "../types.js";
import {
	resolveToolCommandWithInstallFallback,
	toolAbsentSkip,
} from "./utils/runner-helpers.js";
import {
	finishParsedRun,
	readReport,
	skipUnlessToolRan,
} from "./utils/tool-failure.js";

// shfmt's only config source is .editorconfig. We treat its presence as the
// opt-in for the (non-error) format-diff warning, so out of the box shfmt only
// reports genuine parse errors instead of nagging every unformatted shell file
// against shfmt's built-in defaults (#211).
/**
 * shfmt runner — checks shell script formatting.
 * Reports files that differ from shfmt's canonical output as a single warning.
 * Does NOT auto-apply formatting (that's the formatter's job).
 */
const shfmtRunner: RunnerDefinition = {
	id: "shfmt",
	appliesTo: ["shell"],
	priority: PRIORITY.FORMAT_AND_LINT_PRIMARY,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "shfmt");

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "shfmt");
		if (!cmd) return toolAbsentSkip(cwd, { id: "shfmt" });

		// --diff exits 1 and prints a unified diff if the file needs formatting
		const result = await safeSpawnAsync(cmd, ["--diff", ctx.filePath], {
			timeout: 10000,
			cwd,
		});

		// A shfmt that was killed or timed out never reported an exit status; the
		// `?? 2` below would read that as a parse error in the script (#4522).
		// Both streams are its output: the diff is on stdout, a parse error on
		// stderr.
		const didNotRun = skipUnlessToolRan("shfmt", {
			result,
			output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
		});
		if (didNotRun) return didNotRun;

		// exit 0 = already formatted, exit 1 = needs formatting, exit >1 = parse error
		// `--diff` prints nothing when the file is formatted, so an exit 0 that
		// printed something is no shfmt answer (#5258): `finishParsedRun` withholds
		// the clean verdict from it.
		if (result.status === 0) {
			const read = readReport(
				(result.stdout ?? "") + (result.stderr ?? ""),
				() => null,
				{ silentWhenClean: true },
			);
			return finishParsedRun({
				tool: "shfmt",
				ctx,
				result,
				diagnostics: [],
				report: read.report,
			});
		}

		if ((result.status ?? 2) > 1) {
			// Parse error — report on line 1
			const errMsg = (result.stderr ?? "").split("\n")[0].trim();
			const diagnostics: NonEmptyDiagnostics = [
				{
					id: `shfmt-parse-${ctx.filePath}`,
					message: errMsg
						? `shfmt parse error: ${errMsg}`
						: "shfmt: failed to parse shell script",
					filePath: ctx.filePath,
					line: 1,
					column: 1,
					severity: "error",
					semantic: "blocking",
					tool: "shfmt",
					rule: "shfmt-parse-error",
				},
			];
			return findingsResult(diagnostics, {
				status: "failed",
				semantic: "blocking",
			});
		}

		// Needs formatting (exit 1). Only warn if the project opted into shfmt via
		// .editorconfig — otherwise this nags on every shell write against shfmt's
		// defaults (#211). Parse errors (above) are always reported.
		if (!hasToolConfig("editorconfig", cwd)) {
			// #211: without project opt-in, do not nag about formatting. But
			// shfmt DID exit 1 — differences exist — so this is "chose not to
			// check", reported as skipped, never as a clean result (#1839).
			return skipped("not-configured");
		}

		// Extract first changed line from diff if possible
		const diffOutput = result.stdout ?? result.stderr ?? "";
		let line = 1;
		// The hunk header names its first CONTEXT line; step past the unchanged
		// lines to the first one the diff touches (#6761).
		const hunk = /^@@\s+-(\d+)[^\n]*\n((?: [^\n]*\n)*)/m.exec(diffOutput);
		if (hunk) line = Number(hunk[1]) + hunk[2].split("\n").length - 1;

		const diagnostics: NonEmptyDiagnostics = [
			{
				id: `shfmt-format-${ctx.filePath}`,
				message: "Shell script is not formatted — run `shfmt -w` to fix",
				filePath: ctx.filePath,
				line,
				column: 1,
				severity: "warning",
				semantic: "warning",
				tool: "shfmt",
				rule: "shfmt-unformatted",
				fixable: true,
				autoFixAvailable: false,
				fixKind: "manual",
			},
		];
		return findingsResult(diagnostics, {
			status: "succeeded",
			semantic: "warning",
		});
	},
};

export default shfmtRunner;
