/**
 * golangci-lint runner for dispatch system
 *
 * Runs golangci-lint when a .golangci.yml config is present.
 * golangci-lint is the standard meta-linter for Go projects — it runs
 * staticcheck, errcheck, gosimple, and many others in one pass.
 *
 * Gate: skips when no .golangci.yml/.golangci.yaml config is found (project
 * relies on go-vet only). This avoids noisy default-rule runs on projects
 * that haven't opted in.
 */

import { hasEntries, skipped } from "../types.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import {
	goErrorUnjudged,
	goFilesBeside,
	goLintTarget,
	goPackageArg,
} from "../../go-client.js";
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
	finishParsedRun,
	parseToolRun,
	readReport,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
	type ShapedReport,
} from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";

/** Every `golangci-lint run` output format except json (2.14.0 `run --help`). */
const OTHER_OUTPUT_FORMATS = [
	"text",
	"tab",
	"html",
	"checkstyle",
	"code-climate",
	"junit-xml",
	"teamcity",
	"sarif",
];

const GOLANGCI_REPLACEMENT = {
	fields: {
		NeedOnlyDelete: { optional: "boolean" },
		NewLines: { optional: { list: "string" } },
		Inline: {
			optional: { fields: { NewString: { optional: "string" } } },
		},
	},
} as const satisfies ReportShape;

type GolangciReplacement = ShapedReport<typeof GOLANGCI_REPLACEMENT>;

// A golangci-lint report always carries an `Issues` key, `null` or an array
// (#6205 F35); an issue that misses a field the finding is built from makes the
// report unreadable (#6216).
const GOLANGCI_REPORT = {
	fields: {
		Issues: {
			nullable: {
				list: {
					fields: {
						FromLinter: "string",
						Text: "string",
						Severity: { optional: "string" },
						Pos: {
							fields: { Filename: "string", Line: "number", Column: "number" },
						},
						Replacement: { optional: GOLANGCI_REPLACEMENT },
					},
				},
			},
		},
	},
} as const satisfies ReportShape;

/**
 * Summarize a golangci-lint Replacement into a single-line fixSuggestion.
 * Prefers the Inline rewrite (precise + short) over multi-line block
 * replacements, and reports a delete-only fix when there's no new content.
 * Returns undefined when there is no Replacement attached.
 */
function describeReplacement(
	replacement: GolangciReplacement | null | undefined,
): string | undefined {
	if (!replacement) return undefined;
	if (replacement.Inline?.NewString != null) {
		return `Replace with: ${replacement.Inline.NewString}`;
	}
	if (replacement.NeedOnlyDelete) return "Delete this code";
	if (replacement.NewLines && replacement.NewLines.length > 0) {
		const preview = replacement.NewLines[0].trim();
		const hint =
			replacement.NewLines.length > 1
				? ` (+${replacement.NewLines.length - 1} more lines)`
				: "";
		return `Replace with: ${preview}${hint}`;
	}
	return "Apply golangci-lint suggested fix";
}

type GolangciIssue = NonNullable<
	ShapedReport<typeof GOLANGCI_REPORT>["Issues"]
>[number];

/** The compiler's `file:line:col: text`; the assembler names no column. */
const COMPILER_LINE = /^(.+?):(\d+):(?:(\d+):)?\s*(.+)/;

/**
 * A package that does not build is one `typecheck` issue at line 1, column 0 of
 * one of its files, whose text holds the compiler's own lines (2.16.0).
 * Each line is an issue at the place it names, relative to `cwd`.
 */
function compilerLines(issue: GolangciIssue): GolangciIssue[] {
	if (issue.FromLinter !== "typecheck" || issue.Pos.Column !== 0)
		return [issue];
	const lines = issue.Text.split("\n").flatMap((line) => {
		const found = COMPILER_LINE.exec(line);
		if (!found) return [];
		const [, filename = "", at, column, text = ""] = found;
		const Pos = {
			Filename: filename,
			Line: Number(at),
			Column: Number(column ?? 0),
		};
		return [{ ...issue, Text: text, Pos }];
	});
	return lines.length > 0 ? lines : [issue];
}

/**
 * `null` is "this output is no golangci-lint report" (#5258); `EMPTY_REPORT`
 * is a report that was read and holds nothing for this file. `unseen` says
 * which compile errors this run cannot judge (#6775); the rest are findings.
 */
function parseGolangciJson(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
	unseen: (message: string) => boolean = () => false,
): ReportAnswer<Diagnostic> {
	const output = sink.json(raw, GOLANGCI_REPORT);
	if (!output) return null;
	if (output.Issues === null) return EMPTY_REPORT;

	// #3278: one seam for reported-path attribution — see javac.ts. The base
	// matters here more than anywhere else in the family: golangci-lint's
	// `PathPrettifier` OVERWRITES `Pos.Filename` with `filepath.Rel(basePath,
	// …)` before the JSON printer sees it (v1.64.8,
	// `pkg/result/processors/path_prettifier.go:31` +
	// `path_relativity.go:43`), so the spelling is relative to the child's
	// base path — the `cwd` we spawned it in — and `path.resolve` with no
	// base resolved it against the EXTENSION's cwd instead.
	// A package run reports its sibling files too: theirs are not this file's.
	const own = output.Issues.flatMap(compilerLines).filter((issue) => {
		if (sink.isTarget(cwd, issue.Pos.Filename, filePath))
			return !(isTypecheck(issue) && unseen(issue.Text));
		sink.otherFile({
			file: issue.Pos.Filename,
			line: issue.Pos.Line,
			message: issue.Text,
		});
		return false;
	});
	const diagnostics = own.map((issue) => {
		const severity = issue.Severity === "error" ? "error" : "warning";
		// golangci-lint's JSON output emits a Replacement object per
		// issue when `golangci-lint run --fix` would deterministically
		// rewrite the code. Mirror the rust-clippy structured-output path
		// (commit 221b34d): propagate the field to fixable / fixSuggestion
		// so the diagnostic routes through actionable-warnings.
		const fixSuggestion = describeReplacement(issue.Replacement);
		return {
			id: `golangci:${issue.FromLinter}:${issue.Pos.Line}`,
			message: `${issue.FromLinter}: ${issue.Text}`,
			filePath,
			line: issue.Pos.Line,
			column: issue.Pos.Column,
			severity,
			semantic: semanticFor(severity),
			tool: "golangci-lint",
			rule: issue.FromLinter,
			// Its `packageFiles` go with the text, and Go has no import cycles.
			judgedApart: true,
			defectClass: "correctness",
			fixable: Boolean(issue.Replacement),
			fixSuggestion,
		} satisfies Diagnostic;
	});
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

/**
 * #6741: with `-v`, golangci-lint logs how many issues each of its output
 * filters took in and let through. `exclusions.paths` and `paths-except` drop
 * findings in the `exclusion_paths` one.
 */
const EXCLUSION_PATHS_STAT =
	/^level=info msg="\[runner\] Processors filtering stat \(in\/out\): [^"\n]*\bexclusion_paths: (\d+)\/(\d+)\b/m;

function droppedByExclusion(run: { stderr?: string }): boolean {
	const stat = EXCLUSION_PATHS_STAT.exec(run.stderr ?? "");
	return stat !== null && Number(stat[1]) > Number(stat[2]);
}

/** The report's issues, or `undefined` when the run wrote no readable report. */
function reportedIssues(run: {
	stdout?: string;
}): readonly GolangciIssue[] | undefined {
	let issues: readonly GolangciIssue[] | undefined;
	readReport(run.stdout ?? "", (raw, sink) => {
		issues = sink.json(raw, GOLANGCI_REPORT)?.Issues ?? undefined;
		return null;
	});
	return issues;
}

/** A package that does not type-check was not linted beyond that. */
function isTypecheck(issue: GolangciIssue): boolean {
	return issue.FromLinter === "typecheck";
}

/**
 * The build tags the run says it uses (2.16.0: config of any format plus
 * `--build-tags`, and no line when there are none). `undefined`: it did not
 * say, so no package may be trusted to hold the file.
 */
function usedBuildTags(stderr: string): string[] | undefined {
	if (!stderr.includes('msg="[loader] Go packages loading')) return undefined;
	const said =
		/^level=info msg="\[loader\] Using build tags: \[([^\]"\\]*)\]"$/m.exec(
			stderr,
		);
	if (said) return (said[1] ?? "").split(" ").filter(Boolean);
	return stderr.includes("Using build tags") ? undefined : [];
}

/** Under the runner's 90 s, so a cut run still answers. */
const RUN_BUDGET_MS = 85_000;

// Exported for the parser unit tests (#112 golangci-lint slice).
export { parseGolangciJson };

const golangciRunner: RunnerDefinition = {
	id: "golangci-lint",
	appliesTo: ["go"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	timeoutMs: 90_000,
	requiresConfig: (cwd) => hasToolConfig("golangci-lint", cwd),
	packageFiles: async (ctx) =>
		hasToolConfig("golangci-lint", resolveRunnerCwd(ctx, "golangci-lint"))
			? goFilesBeside(ctx.filePath)
			: [],

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "golangci-lint");

		// Only run if project has opted in via config file
		if (!golangciRunner.requiresConfig?.(cwd)) {
			return skipped("not-configured");
		}

		const cmd = await resolveToolCommandWithInstallFallback(
			cwd,
			"golangci-lint",
		);
		if (!cmd) return toolAbsentSkip(cwd, { id: "golangci-lint" });

		const deadlineAt = Date.now() + RUN_BUDGET_MS;
		// v2 (the major the installer downloads) removed `--out-format`: it exits
		// 3 "unknown flag" (#4455). JSON now comes from `--output.json.path`, and
		// the run stats go to stdout after the document unless switched off,
		// which leaves stdout unparseable as one JSON value. The project's own
		// `output.formats` merge with the flags, so a config that prints any other
		// format to stdout puts that text beside the JSON; every other format is
		// pointed at nowhere (`--output.<format>.path=`), probed against 2.14.0.
		// The issue caps are off: across a package they would cut this file's
		// findings for a sibling's.
		const lint = async (argument: string) => {
			const invocation = await readOnlyCheckInvocation({
				tool: "golangci-lint",
				command: cmd,
				cwd,
				args: [
					"run",
					"--output.json.path=stdout",
					...OTHER_OUTPUT_FORMATS.map((format) => `--output.${format}.path=`),
					"--show-stats=false",
					"--max-issues-per-linter=0",
					"--max-same-issues=0",
					"-v",
					// #4483: a run on a file's old text may still be out when the
					// next write's starts, which would wait for its lock and fail
					// after 5 s (exit 3).
					...(ctx.preEditCapture ? ["--allow-parallel-runners"] : []),
					argument,
				],
			});
			return safeSpawnAsync(invocation.command, invocation.args, {
				timeout: 60000,
				deadlineAt,
				cwd,
			});
		};
		// Run on the file's package: given one file, golangci-lint compiles it
		// alone (#6775). The package run says which build tags it used; the file
		// is run by itself when that build does not load it.
		let target = goPackageArg(cwd, ctx.filePath) ?? ctx.filePath;
		let verbose = await lint(target);
		if (target !== ctx.filePath) {
			const answer = await goLintTarget(
				cwd,
				ctx.filePath,
				usedBuildTags(verbose.stderr ?? ""),
				deadlineAt,
			);
			if (answer !== target) verbose = await lint((target = answer));
		}

		// Exit table: 0 is clean-or-findings; 1 means issues, 3 failure,
		// 4 timeout, and 5 missing config. Every nonzero code is a ran outcome
		// whose parser decides: JSON issues remain findings, while emitted
		// non-JSON text becomes a parse-error diagnostic and no output stays
		// skipped. `parseStreams` keeps stderr as the parse input when stdout is
		// absent so tool errors cannot be mistaken for a clean file.
		const judge = () => {
			let partly = false;
			const unseen = (message: string) => {
				const alone = target === ctx.filePath;
				const dropped = goErrorUnjudged(message, ctx.filePath, alone);
				partly ||= dropped;
				return dropped;
			};
			// The `-v` log is no part of the report or of a failure's text.
			const result = {
				...verbose,
				stderr: (verbose.stderr ?? "")
					.split("\n")
					.filter((line) => !line.startsWith("level=info "))
					.join("\n"),
			};
			const parsed = parseToolRun(
				"golangci-lint",
				{
					result,
					// EXIT TABLE (golangci-lint v2 docs https://golangci-lint.run/docs/welcome/quick-start/; 2.14.0 exits 1 on findings and 3 on an unknown flag): 0 clean; 1 findings; 2 error; 3 error; 4 error; 5 error; other nonzero rejected.
					exitCodes: { ran: [1, 2, 3, 4, 5] },
				},
				(raw, sink) => parseGolangciJson(raw, ctx.filePath, cwd, sink, unseen),
				{ parseStreams: "stdout-else-stderr" },
			);
			// A package that does not build was not linted: errors of this file
			// are delivered, and none of them is not a clean file.
			const broken =
				!parsed.skipped &&
				parsed.diagnostics.length === 0 &&
				reportedIssues(result)?.some(isTypecheck) === true;
			return { result, parsed, broken, partly };
		};
		let run = judge();
		// A sibling broke the package: the file alone may still be judged.
		if (run.broken && target !== ctx.filePath) {
			verbose = await lint((target = ctx.filePath));
			run = judge();
		}
		const { result, parsed } = run;
		if (parsed.skipped) return parsed.skipped;
		if (run.broken) return skipped("build-failed");

		// #6741: findings the path exclusions dropped may be this file's. One
		// file's run answers for one file; a package's does not, so ask again.
		let analysed: false | undefined;
		if (parsed.diagnostics.length === 0 && droppedByExclusion(verbose)) {
			if (target === ctx.filePath) analysed = false;
			else {
				const alone = await lint(ctx.filePath);
				if (droppedByExclusion(alone)) analysed = false;
				// The file cannot be compiled alone, so no run could say.
				else if (reportedIssues(alone)?.some(isTypecheck) !== false)
					return skipped("read-unconfirmed");
			}
		}
		const verdict = finishParsedRun({
			tool: "golangci-lint",
			ctx,
			result,
			diagnostics: parsed.diagnostics,
			report: parsed.report,
			// Findings dropped for this file and none left: it is not clean. A
			// clean excluded file stays clean, since golangci-lint did analyse it.
			analysed,
		});
		if (!run.partly) return verdict;
		// Most linters do not run behind a compile error, so after one this run
		// cannot judge the file is not checked; what was found is delivered.
		const { diagnostics, semantic } = verdict;
		return { ...skipped("build-failed"), diagnostics, semantic };
	},
};

export default golangciRunner;
