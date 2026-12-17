import { toolAbsentSkip } from "./utils/runner-helpers.js";
import path from "node:path";
import { pathsEqual, toPosix } from "../../path-utils.js";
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
	finishParsedRun,
	parseToolRun,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
	type ShapedReport,
} from "./utils/tool-failure.js";
import { hasEntries } from "../types.js";

// Every actionlint issue carries its `message` (fixture
// runner-output/actionlint/real); a record without one, such as a wrapper's
// `{filepath, error}`, makes the report unreadable (#6216). The fields the
// parser defaults stay optional.
const ACTIONLINT_ISSUE = {
	fields: {
		message: "nonempty",
		filepath: { optional: "string" },
		line: { optional: "number" },
		column: { optional: "number" },
		kind: { optional: "string" },
		snippet: { optional: "string" },
	},
} as const satisfies ReportShape;

type ActionlintIssue = ShapedReport<typeof ACTIONLINT_ISSUE>;

export function isGitHubWorkflowFile(filePath: string): boolean {
	const normalized = toPosix(filePath);
	return /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i.test(normalized);
}

function toDiagnostic(issue: ActionlintIssue, filePath: string): Diagnostic {
	const line = issue.line && issue.line > 0 ? issue.line : 1;
	const column = issue.column && issue.column > 0 ? issue.column : 1;
	const rule = issue.kind || "actionlint";
	const message = issue.message;
	const idMessage = message
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 80);

	return {
		id: `actionlint-${rule}-${line}-${column}-${idMessage}`,
		message,
		filePath,
		line,
		column,
		severity: "error",
		semantic: "blocking",
		tool: "actionlint",
		rule,
		defectClass: "correctness",
		matchedText: issue.snippet ?? undefined,
	};
}

/**
 * `null` is "this output is no actionlint report" (#5258); `EMPTY_REPORT` is a
 * JSON issue list that was read and holds nothing for this file.
 */
export function parseActionlintJson(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	// #3295: actionlint resolves reusable-workflow and composite-action refs, so
	// its `filepath` is not always the workflow we asked about.
	const absTarget = path.resolve(cwd, filePath);
	const isTarget = (issue: ActionlintIssue): boolean =>
		!issue.filepath || pathsEqual(path.resolve(cwd, issue.filepath), absTarget);
	const answer = (issues: readonly ActionlintIssue[]) => {
		const diagnostics = issues.flatMap((issue) =>
			isTarget(issue) ? [toDiagnostic(issue, filePath)] : [],
		);
		return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
	};

	const list = sink.json(trimmed, { list: ACTIONLINT_ISSUE });
	if (list) return answer(list);
	const single = sink.json(trimmed, ACTIONLINT_ISSUE);
	if (single) return answer([single]);
	// Some actionlint versions or wrappers may emit one JSON object per line.
	// Other lines are chatter; the caller will synthesize a generic diagnostic
	// if actionlint failed and no structured diagnostics were parsed.
	const lines = trimmed
		.split(/\r?\n/)
		.flatMap((line) => sink.json(line, ACTIONLINT_ISSUE) ?? []);
	// No line was an issue object either: this is no actionlint report.
	return hasEntries(lines) ? answer(lines) : null;
}

const actionlintRunner: RunnerDefinition = {
	id: "actionlint",
	appliesTo: ["yaml"],
	priority: PRIORITY.YAML_LINT + 1,
	skipTestFiles: false,

	when(ctx: DispatchContext): boolean {
		return isGitHubWorkflowFile(ctx.filePath);
	},

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "actionlint");
		let cmd: string | null = null;

		cmd = await resolveToolCommandWithInstallFallback(cwd, "actionlint");

		if (!cmd) return toolAbsentSkip(cwd, { id: "actionlint" });

		const relativeFilePath = path.relative(cwd, ctx.filePath) || ctx.filePath;
		const result = await safeSpawnAsync(
			cmd,
			["-format", "{{json .}}", relativeFilePath],
			{
				cwd,
				timeout: 15000,
			},
		);

		// The report is stdout; stderr stands in only for a failing run with no
		// stdout, so stderr chatter beside an exit-0 run cannot read as a report
		// that failed to parse (#5258).
		const parsed = parseToolRun(
			"actionlint",
			{
				result,
				// EXIT TABLE (actionlint 1.7.7 measured fixture): 0 clean; 1 findings; 2 error; other nonzero rejected.
				exitCodes: { ran: [1, 2] },
			},
			(raw, sink) => parseActionlintJson(raw, ctx.filePath, cwd, sink),
			{ parseStreams: "stdout-else-stderr" },
		);
		if (parsed.skipped) return parsed.skipped;
		return finishParsedRun({
			tool: "actionlint",
			ctx,
			result,
			diagnostics: parsed.diagnostics,
			report: parsed.report,
			classify: () => ({ status: "failed", semantic: "blocking" }),
		});
	},
};

export default actionlintRunner;
