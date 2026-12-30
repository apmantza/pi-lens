import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathsEqual, walkUpDirs } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { logRunnerAdvisoryOnce, resolveRunnerCwd } from "../../tool-cwd.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";
import type { ToolExitCodes } from "./utils/spawn-outcome.js";
import {
	EMPTY_REPORT,
	parseToolRun,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import { finishParsedRun } from "./utils/tool-failure.js";
import { hasEntries } from "../types.js";

// sqlfluff exit codes (its CLI docs): 0 = clean, 1 = violations found, 2 = a
// user error that stopped the lint (unknown dialect, unreadable config).
// Only 2 is a rejected invocation.
//
// The exit TABLE is what protects this runner, not the nothing-to-parse rule:
// EXIT TABLE (SQLFluff 3.1 docs https://docs.sqlfluff.com/en/stable/production.html): 0 clean; 1 findings/error; other nonzero rejected.
// sqlfluff writes its user errors to STDOUT, not stderr (live: an unknown
// dialect prints the error there), so stdout is non-empty and the fallback
// rule would read the failed run as a run that found nothing.
const SQLFLUFF_EXIT_CODES: ToolExitCodes = { ran: [1] };

// sqlfluff's JSON report is an array of FILES, each with its `violations`
// (fixture runner-output/sqlfluff/real). A record the parser cannot read as a
// finding (no `violations`, a violation with no `description`) makes the report
// unreadable (#6216); the fields it defaults stay optional.
const SQLFLUFF_REPORT = {
	list: {
		fields: {
			filepath: "string",
			violations: {
				list: {
					fields: {
						description: "nonempty",
						code: { optional: "string" },
						// sqlfluff 3+ prints `start_line_*`; `line_*` is the older
						// spelling (real 4.6.0 and the 4.3.0 fixture, #6250 r1).
						start_line_no: { optional: "number" },
						start_line_pos: { optional: "number" },
						line_no: { optional: "number" },
						line_pos: { optional: "number" },
					},
				},
			},
		},
	},
} as const satisfies ReportShape;

// sqlfluff's JSON lint output does not carry a per-violation fixable flag —
// `sqlfluff fix` is a separate command and the lint surface doesn't tell us
// which violations its `--fix` would resolve. Mirror the stylelint /
// markdownlint pattern from commit 9c8db1b: maintain a curated set of rule
// codes whose `fix` is deterministic and safe, sourced from sqlfluff's docs
// pages that document each rule as "Auto-fix: yes" with a deterministic
// rewrite. Update when sqlfluff adds or removes fixable rules.
//
// Scope: layout / capitalisation / safe-convention / alias-formatting /
// reference-formatting rules whose fixes don't change query semantics.
// Excluded: ambiguity rules (AM01..), structural rules whose fix may
// change query plan (ST05, ST07..), and CV05 (which can flip null
// comparisons in ways that change result sets).
const SQLFLUFF_FIXABLE_RULES = new Set<string>([
	// Layout — pure formatting
	"LT01",
	"LT02",
	"LT03",
	"LT04",
	"LT05",
	"LT06",
	"LT07",
	"LT08",
	"LT09",
	"LT10",
	"LT11",
	"LT12",
	"LT13",
	// Capitalisation — pure formatting
	"CP01",
	"CP02",
	"CP03",
	"CP04",
	"CP05",
	// Aliasing — safe formatting / unused-alias removal
	"AL01",
	"AL05",
	"AL06",
	"AL07",
	"AL08",
	"AL09",
	// Convention — safe formatting / equivalent rewrites
	"CV01",
	"CV02",
	"CV06",
	"CV07",
	"CV10",
	"CV11",
	// References — quoting / qualifier formatting
	"RF02",
	"RF04",
	"RF05",
	"RF06",
	// Structure — only deterministic-safe simplifications
	"ST01",
	"ST02",
]);

/** `null` is "no sqlfluff report" (#5258); `EMPTY_REPORT` is a report holding nothing. */
function parseSqlfluffOutput(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const parsed = sink.json(raw, SQLFLUFF_REPORT);
	if (!parsed) return null;

	const diagnostics: Diagnostic[] = [];
	const absTarget = path.resolve(cwd, filePath);
	for (const item of parsed) {
		// #3295: sqlfluff's JSON is an array of FILES; a jinja `{% include %}`
		// or a directory argv puts a second one in it.
		if (
			item.filepath &&
			!pathsEqual(path.resolve(cwd, item.filepath), absTarget)
		) {
			continue;
		}
		for (const v of item.violations) {
			const code = v.code ?? "SQL";
			const line = v.start_line_no ?? v.line_no ?? 1;
			const column = v.start_line_pos ?? v.line_pos ?? 1;
			const fixable = SQLFLUFF_FIXABLE_RULES.has(code);
			diagnostics.push({
				id: `sqlfluff-${line}-${column}-${code}`,
				message: `[${code}] ${v.description}`,
				filePath,
				line,
				column,
				severity: "warning",
				semantic: "warning",
				tool: "sqlfluff",
				rule: code,
				fixable,
				fixSuggestion: fixable
					? "Run `sqlfluff fix` to apply the deterministic auto-correction for this rule."
					: undefined,
			});
		}
	}
	// An array of sqlfluff file records (the owner read each), empty here.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

// Exported for the parser unit tests (#112 sqlfluff slice).
export { parseSqlfluffOutput };

/** The files sqlfluff reads `ignore_paths` from, beside `.sqlfluffignore`. */
const IGNORE_PATH_CONFIGS = [
	".sqlfluff",
	"pyproject.toml",
	"setup.cfg",
	"tox.ini",
];

/**
 * Whether the project can make sqlfluff ignore this file. It only decides
 * whether an empty report needs explaining, so a mention of `ignore_paths` in a
 * config is enough.
 */
function hasIgnoreSetting(filePath: string, cwd: string): boolean {
	for (const dir of walkUpDirs(path.dirname(path.resolve(cwd, filePath)))) {
		if (fs.existsSync(path.join(dir, ".sqlfluffignore"))) return true;
		for (const name of IGNORE_PATH_CONFIGS) {
			try {
				if (
					fs.readFileSync(path.join(dir, name), "utf8").includes("ignore_paths")
				)
					return true;
			} catch {
				// Absent or unreadable config: no ignore setting from it.
			}
		}
	}
	return false;
}

const sqlfluffRunner: RunnerDefinition = {
	id: "sqlfluff",
	appliesTo: ["sql"],
	priority: PRIORITY.SQL_LINT,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "sqlfluff");
		const hasConfig = hasToolConfig("sqlfluff", cwd);
		if (!hasConfig) {
			logRunnerAdvisoryOnce(
				ctx,
				"sqlfluff",
				cwd,
				"sqlfluff: no config detected, using ANSI dialect defaults",
			);
		}

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "sqlfluff");

		if (!cmd) return toolAbsentSkip(cwd, { id: "sqlfluff" });

		// #1937: this used to be `args.splice(2, 0, "--dialect", "ansi")` on
		// `["lint", "--format", "json", file]`, which inserts BETWEEN the flag
		// and its value and yields `lint --format --dialect ansi json file`.
		// sqlfluff rejects `--dialect` as the value of `--format` and exits 2,
		// so every SQL project WITHOUT a .sqlfluff — exactly the case this
		// dialect default exists to serve — was never linted. Built in order
		// rather than patched by index, and pinned by the argv-tie assertion
		// in runners/captured-real-output.test.ts.
		const args = ["lint", "--format", "json"];
		if (!hasConfig) {
			args.push("--dialect", "ansi");
		}
		args.push(ctx.filePath);

		const invocation = await readOnlyCheckInvocation({
			tool: "sqlfluff",
			command: cmd,
			cwd,
			args,
		});
		const result = await safeSpawnAsync(invocation.command, invocation.args, {
			timeout: 20000,
			cwd,
		});

		// #1816: this runner read `result.status` zero times, so a user error
		// fell through `parseSqlfluffOutput`'s JSON catch to zero violations and
		// reported the SQL file as clean.
		// #1948: sqlfluff exit 1 with a JSON report we read nothing out of is a
		// parser break, not a clean file.
		const run = parseToolRun(
			"sqlfluff",
			{ result, exitCodes: SQLFLUFF_EXIT_CODES },
			(out, sink) => parseSqlfluffOutput(out, ctx.filePath, cwd, sink),
			{ parseOutput: result.stdout ?? "" },
		);
		if (run.skipped) return run.skipped;

		const diagnostics = run.diagnostics;
		return finishParsedRun({
			tool: "sqlfluff",
			ctx,
			result,
			diagnostics,
			report: run.report,
			// #6733: sqlfluff's JSON lists every file it linted, so an empty list
			// under an ignore setting is a file it never read. Without one, the
			// list is left alone: sqlfluff 2 omits clean files.
			analysed: !(
				run.report.kind === "nothing" && hasIgnoreSetting(ctx.filePath, cwd)
			),
			classify: () => ({ status: "failed", semantic: "warning" }),
		});
	},
};

export default sqlfluffRunner;
