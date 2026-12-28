/**
 * RuboCop runner for dispatch system
 *
 * Runs rubocop in lint-only mode (no auto-correct) on Ruby files.
 * Auto-correct is handled by the formatter pipeline — this runner
 * only reports remaining offenses after formatting.
 *
 * Supports bundle exec (preferred in Bundler projects).
 */

import {
	resolveRubocopCommand,
	toolAbsentSkip,
} from "./utils/runner-helpers.js";
import * as path from "node:path";
import { pathsEqual } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { getAutofixCapability, getRubocopCommand } from "../../tool-policy.js";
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
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import { hasEntries, semanticFor } from "../types.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";

// A rubocop report is an object whose `files` each carry `offenses` (fixture
// runner-output/rubocop/real); a file or offense that misses a field the finding
// is built from makes the report unreadable (#6216).
const RUBOCOP_REPORT = {
	fields: {
		files: {
			list: {
				fields: {
					path: { optional: "string" },
					offenses: {
						list: {
							fields: {
								severity: "string",
								message: "string",
								cop_name: "string",
								correctable: { optional: "boolean" },
								location: { fields: { line: "number", column: "number" } },
							},
						},
					},
				},
			},
		},
	},
} as const satisfies ReportShape;

const SEVERITY_MAP: Record<string, "error" | "warning" | "info"> = {
	fatal: "error",
	error: "error",
	warning: "warning",
	convention: "warning",
	refactor: "info",
};

/**
 * The first complete JSON value in `raw` (#5310): RuboCop with autocorrection
 * on and stdin prints the corrected source after its JSON report (after a
 * `====================` line), so the report is the first JSON object, not
 * the whole output. Returns null when no complete value opens the stream.
 */
function firstJsonValue(raw: string): string | null {
	const start = raw.search(/[[{]/);
	if (start < 0) return null;
	const stack: string[] = [];
	let inString = false;
	let escaped = false;
	for (let index = start; index < raw.length; index += 1) {
		const char = raw[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			continue;
		}
		if (char === "{") stack.push("}");
		else if (char === "[") stack.push("]");
		else if (char === "}" || char === "]") {
			if (stack.pop() !== char) return null;
			if (stack.length === 0) return raw.slice(start, index + 1);
		}
	}
	return null;
}

/** `null` is "no rubocop report" (#5258); `EMPTY_REPORT` is a report holding nothing. */
function parseRubocopJson(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const value = firstJsonValue(raw);
	if (!value) return null;
	const output = sink.json(value, RUBOCOP_REPORT);
	if (!output) return null;
	const autofix = getAutofixCapability("rubocop");
	const diagnostics: Diagnostic[] = [];
	const absTarget = path.resolve(cwd, filePath);

	for (const file of output.files) {
		// #3295: `.rubocop.yml` `Include:`/`inherit_from` can widen the run past
		// the argv, and each result carries its own `path`.
		if (file.path && !pathsEqual(path.resolve(cwd, file.path), absTarget)) {
			continue;
		}
		for (const offense of file.offenses) {
			const severity = SEVERITY_MAP[offense.severity] ?? "warning";
			const correctable = offense.correctable === true;
			diagnostics.push({
				id: `rubocop:${offense.cop_name}:${offense.location.line}`,
				message: `${offense.cop_name}: ${offense.message}`,
				filePath,
				line: offense.location.line,
				column: offense.location.column,
				severity,
				semantic: semanticFor(severity),
				tool: "rubocop",
				rule: offense.cop_name,
				fixable: correctable,
				autoFixAvailable:
					correctable && (autofix?.safePipelineAutofix ?? false),
				fixKind:
					correctable && autofix?.fixKind !== "none"
						? autofix?.fixKind
						: undefined,
			});
		}
	}

	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

const rubocopRunner: RunnerDefinition = {
	id: "rubocop",
	appliesTo: ["ruby"],
	priority: PRIORITY.FORMAT_AND_LINT_PRIMARY,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "rubocop");
		const resolved = await resolveRubocopCommand(getRubocopCommand(cwd), cwd);
		if (!resolved) return toolAbsentSkip(cwd, { id: "rubocop" });
		const { cmd, args } = resolved;

		const invocation = await readOnlyCheckInvocation({
			tool: "rubocop",
			command: cmd,
			cwd,
			filePath: ctx.filePath,
			args: [...args, "--format", "json", "--no-color"],
		});
		const result = await safeSpawnAsync(invocation.command, invocation.args, {
			timeout: 30000,
			cwd,
			...(invocation.input !== undefined && { input: invocation.input }),
		});

		// EXIT TABLE (RuboCop 1.66 docs https://docs.rubocop.org/rubocop/usage/basic_usage.html): 0 = clean, 1 = offenses/findings, 2 = fatal/error or rejected
		// invocation. A nonzero exit with valid JSON remains findings; a nonzero
		// exit with empty or unparsable JSON is never clean (#1816).
		const run = parseToolRun(
			"rubocop",
			{ result, exitCodes: { ran: [1, 2] } },
			(output, sink) => parseRubocopJson(output, ctx.filePath, cwd, sink),
			{ parseStreams: "stdout-else-stderr" },
		);
		if (run.skipped) return run.skipped;
		return finishParsedRun({
			tool: "rubocop",
			ctx,
			result,
			diagnostics: run.diagnostics,
			report: run.report,
		});
	},
};

export default rubocopRunner;
