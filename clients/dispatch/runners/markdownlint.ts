import * as path from "node:path";
import { pathsEqual } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import {
	isPlainCli2Target,
	markdownlintTargetScope,
} from "../../tool-config-presence.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import {
	markdownlintConfigArgs,
	optionSafeTargetArg,
} from "../../tool-policy.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { skipped } from "../types.js";
import { markdownlintNoFixInvocation } from "./utils/markdownlint-api.js";
import {
	resolveToolCommandWithInstallFallback,
	toolAbsentSkip,
} from "./utils/runner-helpers.js";
import type { ToolExitCodes } from "./utils/spawn-outcome.js";
import {
	finishParsedRun,
	parseToolRun,
	REPORT_LINE,
	type ReportAnswer,
	readReportLines,
} from "./utils/tool-failure.js";

// EXIT TABLE (markdownlint-cli2 0.17 README https://github.com/DavidAnson/markdownlint-cli2#exit-codes): 0 = no
// findings, 1 = lint findings, 2 = unexpected error (unreadable config, bad
// glob, crash). Only 2 is a rejected invocation.
const MARKDOWNLINT_EXIT_CODES: ToolExitCodes = { ran: [1] };

// markdownlint-cli2 text output does not include per-violation fixability,
// so we keep a static allowlist of MD### rules whose --fix is deterministic.
// Sourced from the rule pages in
// https://github.com/DavidAnson/markdownlint/blob/main/doc/Rules.md — every
// entry below is documented as "Fixable: yes" (or equivalent). Update when
// markdownlint adds or changes auto-fix support.
const MARKDOWNLINT_FIXABLE_RULES = new Set<string>([
	"MD001",
	"MD004",
	"MD005",
	"MD007",
	"MD009",
	"MD010",
	"MD011",
	"MD012",
	"MD014",
	"MD018",
	"MD019",
	"MD020",
	"MD021",
	"MD022",
	"MD023",
	"MD026",
	"MD027",
	"MD030",
	"MD031",
	"MD032",
	"MD034",
	"MD037",
	"MD038",
	"MD039",
	"MD044",
	"MD047",
	"MD049",
	"MD050",
	"MD053",
	"MD058",
]);

// markdownlint-cli2 output: `path:line[:col] [error|warning] RULE[/name…] message`
// Two things the original parser missed (→ silent 0 diagnostics, #212):
//   1. cli2 emits a severity token (`error`/`warning`) between the col and the
//      rule code — older markdownlint-cli did not.
//   2. some rules carry MULTIPLE slash-separated names (e.g.
//      `MD041/first-line-heading/first-line-h1`).
// The severity token is optional so older/relative-path output still parses.
// A custom or plugin rule prints its own names in the same slot
// (`no-todo/CUSTOM001`, real cli2 0.24.2), so the rule token is any name, not
// only `MD###` (#6205 F1: such a finding read as a clean file).
//
// `null` is "this output is no markdownlint report" (#5258, #6205):
// `readReportLines` refuses a `path:line` line this grammar cannot read, and
// output where no line is a finding or the closing `Summary:` line cli2 prints
// on every run (fixture markdownlint/real, clean run). `[]` is a report that
// holds nothing for this file.
const MARKDOWNLINT_FINDING =
	/^(.*?):(\d+)(?::(\d+))?\s+(?:error|warning)?\s*([A-Za-z][\w-]*(?:\/[\w-]+)*)\s+(.+)$/; // NOSONAR S8786: one line of markdownlint output, bounded only by the 32 MiB spawn output cap; quadratic on a long blank run (#6253)

function parseMarkdownlintOutput(
	raw: string,
	filePath: string,
	cwd: string,
): ReportAnswer<Diagnostic> {
	const absTarget = path.resolve(cwd, filePath);
	return readReportLines<Diagnostic>(raw, (line) => {
		if (line.startsWith("Summary: ")) return REPORT_LINE;
		// The rule token is one char class (`[\w-]` and slash-joined names) with
		// no nested quantifier over the same text, so there's no super-linear
		// backtracking (S5852).
		const match = line.match(MARKDOWNLINT_FINDING);
		if (!match) return undefined;
		const [, reported, lineNum, col, ruleCode, message] = match;
		// #3295: the leading `.*?` this parser discarded IS markdownlint-cli2's
		// reported path, and its config globs can widen the run past the argv.
		if (reported && !pathsEqual(path.resolve(cwd, reported), absTarget))
			return REPORT_LINE;
		const ruleName = ruleCode.split("/")[0];
		const fixable = MARKDOWNLINT_FIXABLE_RULES.has(ruleName);
		return {
			id: `markdownlint-${lineNum}-${ruleName}`,
			message: `[${ruleCode}] ${message}`,
			filePath,
			line: Number(lineNum),
			column: col ? Number(col) : 1,
			severity: "warning",
			semantic: "warning",
			tool: "markdownlint",
			rule: ruleName,
			fixable,
			fixSuggestion: fixable
				? "Run `markdownlint-cli2 --fix` to apply the deterministic auto-correction for this rule."
				: undefined,
		};
	});
}

const markdownlintRunner: RunnerDefinition = {
	id: "markdownlint",
	appliesTo: ["markdown"],
	priority: PRIORITY.DOC_QUALITY,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "markdownlint");
		const cmd = await resolveToolCommandWithInstallFallback(
			cwd,
			"markdownlint",
		);

		if (!cmd) return toolAbsentSkip(cwd, { id: "markdownlint" });

		// Shared config-args seam (#1247): the autofix path consumes the same
		// builder, so the package-owned fallback config can never drift.
		const configArgs = markdownlintConfigArgs(cwd);
		// #5544: cli2 matches its config's `ignores` globs against the path string it
		// is handed, so an absolute argument lets a glob that names an ANCESTOR of the
		// file exclude the file from its own lint — a lane under
		// `<scratch>/.claude/worktrees/lane1` with `ignores: ["**/.claude/**"]`
		// selected no file, exited 0, and the runner reported a silent clean. The
		// spawn cwd is the project, so the argument is the project-relative path,
		// actionlint's form (clients/dispatch/runners/actionlint.ts); a dispatched
		// file outside the project keeps today's absolute form, as it has no
		// project-relative spelling. The builder also `./`-prefixes a relative name
		// whose first character is outside a known-safe class, so cli2 cannot read it
		// as a modifier (#5544 rounds 2-3), and is shared with the autofix surface,
		// so the two cannot drift.
		// #1884: the config's own globs would lint every file they match, and
		// another file's finding then read as a fault of this one.
		const target = optionSafeTargetArg(cwd, ctx.filePath);
		const scope = markdownlintTargetScope(cwd, target);
		const args = [...scope.flags, ...configArgs, target, ...scope.excludes];
		// #5119: cli2's own `fix` option cannot be turned off from the CLI, and a
		// project `"fix": true` rewrote the file on a diagnostics pass. Lint
		// through its exported `main` with `optionsOverride: { fix: false }` in a
		// package-owned child, under the same spawn budget and kill; the bare
		// command is spawned (never with --fix) only when no package is found.
		const invocation = markdownlintNoFixInvocation({ command: cmd, cwd, args });
		// #5413: a timeout arms the cooldown in `safeSpawnAsync`, keyed by this
		// runner's id (the dispatcher's runner scope), and the dispatcher skips
		// the runner before it runs again this session.
		const result = await safeSpawnAsync(invocation.command, invocation.args, {
			timeout: 15000,
			cwd,
		});

		// #1816: this runner read `result.status` zero times, so an exit-2
		// config error with an empty stdout parsed to zero diagnostics and was
		// reported as a clean Markdown file. An empty result must distinguish
		// clean from errored.
		const raw = `${result.stdout ?? ""}${result.stderr ?? ""}`;
		// #1948: one seam for both gates — the tool produced nothing, and the
		// tool produced something the parser could not read.
		const run = parseToolRun(
			"markdownlint",
			{ result, output: raw, exitCodes: MARKDOWNLINT_EXIT_CODES },
			// ADR 0009: the finding is attributed to the dispatched path; the parser
			// resolves the tool's project-relative report against the spawn cwd.
			(out) => parseMarkdownlintOutput(out, ctx.filePath, cwd),
		);
		if (run.skipped) return run.skipped;

		const diagnostics = run.diagnostics;
		const verdict = finishParsedRun({
			tool: "markdownlint",
			ctx,
			result,
			diagnostics,
			report: run.report,
			classify: () => ({ status: "succeeded", semantic: "warning" }),
		});
		// #1884: no finding is a clean file only when cli2 linted this one. It
		// names no linted file, so the proof is a nonzero count and a target it
		// cannot read as another file's glob (`{a,b}.md` lints `a.md`). An
		// excluded or unmatched file counts 0.
		const linted =
			isPlainCli2Target(target) && /^Linting: [1-9]/m.test(result.stdout ?? "");
		if (verdict.status === "succeeded" && diagnostics.length === 0 && !linted) {
			return skipped("no-files-matched");
		}
		return verdict;
	},
};

export default markdownlintRunner;
