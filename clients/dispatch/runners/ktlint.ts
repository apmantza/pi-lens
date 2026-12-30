import { toolConfigDirs } from "../../tool-config-presence.js";
import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { hasEntries, skipped } from "../types.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathsEqual } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd, resolveToolCwd } from "../../tool-cwd.js";
import {
	getAutofixCapability,
	getLinterPolicyForCwd,
} from "../../tool-policy.js";
import { PRIORITY } from "../priorities.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
	PolicySkipReason,
} from "../types.js";
import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	skipUnlessToolRan,
	parseToolRun,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
	type ShapedReport,
} from "./utils/tool-failure.js";

// KtLint's exit contract, declared HERE rather than in the shared classifier:
// an admission is a property of this tool, and #3291 round 2 shipped it through
// a shared `parseToolRun` option that silently erased every OTHER runner's
// table. KtLint 1.8.0's CLI page documents the JSON reporter and a nonzero exit
// on violations, but does not enumerate numeric classes; 1, 2 and 3 are the
// statuses this runner observes carrying a valid reporter payload, and a valid
// payload is the evidence that analysis was reached. Any other nonzero status
// stays a rejected invocation.
const KTLINT_EXIT_CODES = { ran: [1, 2, 3] } as const;

// A file result with no `errors`, or an error that misses a field the finding
// is built from, makes the report unreadable (#6216).
const KTLINT_FILE = {
	fields: {
		file: { optional: "string" },
		errors: {
			list: {
				fields: {
					line: "number",
					column: "number",
					message: "string",
					rule: "string",
				},
			},
		},
	},
} as const satisfies ReportShape;

type KtlintResult = ShapedReport<typeof KTLINT_FILE>;

/** An array of file results, or one bare file result. */
function parseResults(
	text: string,
	sink: ReportSink,
): readonly KtlintResult[] | null {
	const list = sink.json(text, { list: KTLINT_FILE });
	if (list) return list;
	const single = sink.json(text, KTLINT_FILE);
	return single ? [single] : null;
}

/**
 * ktlint 1.8.0 prints its own log lines (`HH:MM:SS.mmm [main] WARN ...`) on
 * stdout, ahead of the reporter's JSON document
 * (tests/fixtures/runner-output/ktlint/real.captured.json), so the whole stream
 * is not JSON. The document starts at the first line that opens one (a log line
 * never starts with `[` or `{`) and ends at the last line that closes one and
 * still parses (#4522: the dirty cell of the tool-state matrix read the real
 * bytes as a parse error).
 */
function parseReporterDocument(
	raw: string,
	sink: ReportSink,
): readonly KtlintResult[] | null {
	const lines = raw.split(/\r?\n/);
	const start = lines.findIndex((line) => /^\s*[[{]/.test(line));
	if (start < 0) return parseResults(raw, sink);
	for (let end = lines.length - 1; end >= start; end--) {
		if (!/[\]}]\s*$/.test(lines[end] ?? "")) continue;
		const results = parseResults(lines.slice(start, end + 1).join("\n"), sink);
		if (results) return results;
	}
	return null;
}

function parseKtlintOutput(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const parsed = parseReporterDocument(raw, sink);
	if (!parsed) return null;

	const autofix = getAutofixCapability("ktlint");
	const diagnostics: Diagnostic[] = [];
	const absTarget = path.resolve(cwd, filePath);
	for (const result of parsed) {
		// #3295: ktlint's JSON reporter is an array of FILES; `.editorconfig`
		// globs put more than the argv in it.
		if (result.file && !pathsEqual(path.resolve(cwd, result.file), absTarget)) {
			continue;
		}
		for (const err of result.errors) {
			diagnostics.push({
				id: `ktlint-${err.rule}-${err.line}-${err.column}`,
				message: `[${err.rule}] ${err.message}`,
				filePath,
				line: err.line,
				column: err.column,
				severity: "warning",
				semantic: "warning",
				tool: "ktlint",
				rule: err.rule,
				fixable: true,
				autoFixAvailable: autofix?.safePipelineAutofix ?? false,
				fixKind: autofix?.fixKind === "none" ? undefined : autofix?.fixKind,
			});
		}
	}
	// A reporter document (the owner read each file result) naming nothing here.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

// A project that formats with ktfmt does not lint with ktlint. `run()` and
// `policySkip` (the one predicate `effective_config` asks, #5830) both end here.
function ktlintPolicySkip(
	filePath: string,
	cwd: string,
	selected: readonly string[] | undefined,
): PolicySkipReason | undefined {
	const policy = getLinterPolicyForCwd(filePath, cwd, selected);
	return policy && !policy.preferredRunners.includes("ktlint")
		? "not-preferred"
		: undefined;
}

/** ec4j's refusal of an `.editorconfig`, as ktlint 2.0 prints it on stderr. */
const KTLINT_EDITORCONFIG_REFUSED =
	'Exception in thread "main" java.util.concurrent.ExecutionException: org.ec4j.core.parser.ParseException: ';
/** ktlint's own debug line when `.editorconfig` leaves no rule for the file. */
const KTLINT_NO_RULES =
	"VisitorProvider -- Skipping file as no enabled rules are found to be executed";

function refusedEditorconfig(
	stderr: string,
): { file?: string; detail: string } | undefined {
	const line = stderr
		.split("\n")
		.find((raw) => raw.startsWith(KTLINT_EDITORCONFIG_REFUSED));
	if (!line) return undefined;
	const detail = line.slice(KTLINT_EDITORCONFIG_REFUSED.length);
	// `path:<file>:<line>:<column>: <message>`
	const end = detail.indexOf(".editorconfig:");
	return {
		...(detail.startsWith("path:") &&
			end >= 0 && { file: detail.slice(5, end + ".editorconfig".length) }),
		detail,
	};
}

/** Whether any `.editorconfig` above `file` mentions ktlint at all. */
function editorconfigNamesKtlint(file: string): boolean {
	for (const dir of toolConfigDirs(path.dirname(file))) {
		const config = path.join(dir, ".editorconfig");
		if (
			fs.existsSync(config) &&
			fs.readFileSync(config, "utf8").includes("ktlint")
		)
			return true;
	}
	return false;
}

const ktlintRunner: RunnerDefinition = {
	id: "ktlint",
	appliesTo: ["kotlin"],
	priority: PRIORITY.FORMAT_AND_LINT_PRIMARY,
	skipTestFiles: false,
	policySkip: (ctx) =>
		ktlintPolicySkip(
			ctx.filePath,
			resolveToolCwd("runner", "ktlint", ctx.filePath, ctx).cwd,
			ctx.configuredLint?.tools,
		),

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "ktlint");
		const policySkip = ktlintPolicySkip(
			ctx.filePath,
			cwd,
			ctx.configuredLint?.tools,
		);
		if (policySkip) return skipped(policySkip);

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "ktlint");

		if (!cmd) return toolAbsentSkip(cwd, { id: "ktlint" });

		const absPath = path.resolve(cwd, ctx.filePath);
		const invocation = await readOnlyCheckInvocation({
			tool: "ktlint",
			command: cmd,
			cwd,
			args: ["--reporter=json", absPath],
		});
		const result = await safeSpawnAsync(invocation.command, invocation.args, {
			cwd,
			timeout: 30000,
		});

		// ktlint writes its reporter payload to stdout and its errors to stderr.
		// The report is stdout; stderr stands in only for a failing run with no
		// stdout, so stderr chatter beside an exit-0 run is not read as a report
		// that failed to parse (#5258). The exit table rides in this same
		// per-runner input, never in a shared option (#3291 r3).
		const run = parseToolRun<Diagnostic>(
			"ktlint",
			{ result, exitCodes: KTLINT_EXIT_CODES },
			(output, sink) =>
				// #5258: text that is no reporter document is `null`, not `[]`.
				parseKtlintOutput(output, ctx.filePath, cwd, sink),
			{ parseStreams: "stdout-else-stderr" },
		);
		if (run.skipped) return run.skipped;
		// #6735: `ktlint = disabled` answers `[]` at exit 0, like a clean file.
		// Only the debug log says so, and it is asked only when an empty run has
		// an `.editorconfig` that names ktlint.
		let analysed: boolean | undefined;
		if (
			classifyRunOutcome({ result }).status === 0 &&
			run.diagnostics.length === 0 &&
			editorconfigNamesKtlint(absPath)
		) {
			const debug = await safeSpawnAsync(
				invocation.command,
				[...invocation.args, "--log-level=debug"],
				{ cwd, timeout: 30000, cooldown: false },
			);
			if (
				skipUnlessToolRan("ktlint", { result: debug }) ||
				classifyRunOutcome({ result: debug }).status !== 0
			)
				return skipped("read-unconfirmed");
			analysed = !debug.stdout.includes(KTLINT_NO_RULES);
		}
		return finishParsedRun({
			analysed,
			rejectedConfig: refusedEditorconfig(result.stderr ?? ""),
			tool: "ktlint",
			ctx,
			result,
			diagnostics: run.diagnostics,
			report: run.report,
		});
	},
};

export default ktlintRunner;
