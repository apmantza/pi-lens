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
	finishParsedRun,
	parseToolRun,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import { hasEntries, semanticFor, skipped } from "../types.js";

/**
 * SwiftLint JSON output is a flat array of violation objects:
 *
 * [
 *   {
 *     "rule_id": "identifier_name",
 *     "reason": "Variable name should be between 3 and 40 characters long",
 *     "character": 10,
 *     "file": "/path/to/file.swift",
 *     "severity": "Warning",
 *     "type": "Identifier Name",
 *     "line": 15
 *   }
 * ]
 *
 * An empty array means clean. Exit code is non-zero when violations exist.
 * A violation with no `reason` is no finding the parser can state, so it
 * makes the report unreadable (#6216); the fields it defaults stay optional.
 */
const SWIFTLINT_REPORT = {
	list: {
		fields: {
			reason: "nonempty",
			rule_id: { optional: "string" },
			character: { optional: "number" },
			file: { optional: "string" },
			severity: { optional: "string" },
			line: { optional: "number" },
		},
	},
} as const satisfies ReportShape;

// SwiftLint rules whose rule class declares a `corrector` — i.e. rules that
// `swiftlint --fix` rewrites deterministically. The JSON reporter does not
// surface a per-violation `is_corrected` flag, so we keep a curated allowlist.
// Source: https://realm.github.io/SwiftLint/rule-directory.html (each rule
// page indicates whether a corrector exists). Conservative — when in doubt,
// leave a rule off this list.
const SWIFTLINT_FIXABLE_RULES = new Set<string>([
	"closing_brace",
	"colon",
	"comma",
	"comma_inheritance",
	"control_statement",
	"duplicate_imports",
	"empty_collection_literal",
	"empty_enum_arguments",
	"empty_parameters",
	"empty_parentheses_with_trailing_closure",
	"empty_string",
	"explicit_init",
	"file_header",
	"joined_default_parameter",
	"legacy_constant",
	"legacy_constructor",
	"legacy_hashing",
	"legacy_nsgeometry_functions",
	"mark",
	"modifier_order",
	"no_extension_access_modifier",
	"no_space_in_method_call",
	"number_separator",
	"opening_brace",
	"operator_usage_whitespace",
	"prefer_zero_over_explicit_init",
	"private_over_fileprivate",
	"protocol_property_accessors_order",
	"redundant_discardable_let",
	"redundant_nil_coalescing",
	"redundant_objc_attribute",
	"redundant_optional_initialization",
	"redundant_string_enum_value",
	"redundant_type_annotation",
	"redundant_void_return",
	"return_arrow_whitespace",
	"self_in_property_initialization",
	"shorthand_operator",
	"sorted_imports",
	"statement_position",
	"trailing_comma",
	"trailing_newline",
	"trailing_semicolon",
	"trailing_whitespace",
	"unneeded_break_in_switch",
	"unneeded_parentheses_in_closure_argument",
	"unused_capture_list",
	"vertical_parameter_alignment",
	"vertical_whitespace",
	"vertical_whitespace_between_cases",
	"vertical_whitespace_closing_braces",
	"vertical_whitespace_opening_braces",
	"void_function_in_ternary",
	"void_return",
	"yoda_condition",
]);

/**
 * `null` is "this output is not a SwiftLint report" (#5411); `[]` is a report that
 * was read and holds nothing for this file. `finishParsedRun` tells them apart.
 */
function parseSwiftLintOutput(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const parsed = sink.json(raw, SWIFTLINT_REPORT);
	if (!parsed) return null;
	const diagnostics: Diagnostic[] = [];

	for (const item of parsed) {
		// #3295: `.swiftlint.yml` `included:` widens the run past the argv.
		if (item.file && !sink.isTarget(cwd, item.file, filePath)) {
			continue;
		}

		const severityMap: Record<string, "error" | "warning" | "info"> = {
			error: "error",
			warning: "warning",
			info: "info",
		};
		const severity =
			severityMap[item.severity?.toLowerCase() ?? ""] ?? "warning";
		const ruleId = item.rule_id ?? "swiftlint";
		const fixable = SWIFTLINT_FIXABLE_RULES.has(ruleId);

		diagnostics.push({
			id: `swiftlint-${item.line}-${ruleId}`,
			message: `[${ruleId}] ${item.reason}`,
			filePath,
			line: item.line ?? 1,
			column: item.character ?? 1,
			severity,
			semantic: semanticFor(severity),
			tool: "swiftlint",
			rule: ruleId,
			defectClass: "style",
			fixable,
			fixSuggestion: fixable
				? "Run `swiftlint --fix` to apply the deterministic auto-correction for this rule."
				: undefined,
		});
	}

	// A JSON array of swiftlint violations (the owner read each), none here.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

const NOTHING_LINTABLE = "Error: No lintable files found at paths:";

/**
 * How SwiftLint ends its report of a config it could not read: it then lints
 * with its default configuration and exits as for any run (0.65.1, #6735).
 */
const FELL_BACK_TO_DEFAULTS = "– Falling back to default configuration";

const swiftlintRunner: RunnerDefinition = {
	id: "swiftlint",
	appliesTo: ["swift"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "swiftlint");

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "swiftlint");

		if (!cmd) return toolAbsentSkip(cwd, { id: "swiftlint" });

		const result = await safeSpawnAsync(
			cmd,
			// --force-exclude: SwiftLint reads a file named on the command line past
			// its config's `excluded` without it (#6741).
			[
				"--reporter",
				"json",
				"--force-exclude",
				path.resolve(cwd, ctx.filePath),
			],
			{ cwd, timeout: 15000 },
		);

		// With every named file excluded, SwiftLint exits 1, prints no report and
		// says so on stderr (0.65.1): not checked, not failed (#6741).
		if (
			result.status === 1 &&
			!result.stdout?.trim() &&
			result.stderr
				?.split("\n")
				.some((line) => line.startsWith(NOTHING_LINTABLE))
		) {
			return skipped("no-files-matched");
		}

		// #1816: this runner read `result.status` zero times, so a SwiftLint
		// that refused the invocation reported a clean Swift file. A nonzero
		// exit with nothing to parse never ran.
		// SwiftLint exits non-zero on violations — stdout still has the JSON, so
		// a nonzero exit whose JSON yields nothing is a parser break (#1948),
		// which `finishParsedRun` reports as failed/parser_error (#5411).
		const said = (result.stderr ?? "").split("\n");
		const refused = said.findIndex((line) =>
			line.endsWith(FELL_BACK_TO_DEFAULTS),
		);
		const run = parseToolRun(
			"swiftlint",
			{
				result,
				// EXIT TABLE (SwiftLint 0.56 measured fixture): 0 clean; 1 findings; 2 error; other nonzero rejected.
				// 2 is admitted although it is an error: its output is then read by
				// the parser, and a run that printed nothing parseable is a parse
				// error (failed/parser_error), never a clean file (#5411).
				exitCodes: { ran: [1, 2] },
			},
			(out, sink) => parseSwiftLintOutput(out, ctx.filePath, cwd, sink),
			{
				rejectedConfig:
					refused >= 0
						? {
								file: path.join(cwd, ".swiftlint.yml"),
								detail: said.slice(0, refused + 1).join("\n"),
							}
						: undefined,
			},
		);
		if (run.skipped) return run.skipped;

		return finishParsedRun({
			tool: "swiftlint",
			ctx,
			result,
			diagnostics: run.diagnostics,
			report: run.report,
		});
	},
};

export default swiftlintRunner;
export { parseSwiftLintOutput, SWIFTLINT_FIXABLE_RULES };
