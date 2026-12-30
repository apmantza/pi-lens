import { findNearestConfigFile } from "../../tool-config-presence.js";
import { toolAbsentSkip } from "./utils/runner-helpers.js";
import * as path from "node:path";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { pathsEqual } from "../../path-utils.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { createAvailabilityChecker } from "./utils/runner-helpers.js";
import {
	entriesOnly,
	finishParsedRun,
	parseToolRun,
	skipUnlessToolRan,
} from "./utils/tool-failure.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import { PRIORITY } from "../priorities.js";
import { semanticFor, skipped } from "../types.js";
import { HOOK_WALL_BUDGET_MS } from "../../hook-budgets.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";

const dart = createAvailabilityChecker("dart", ".exe");
const flutter = createAvailabilityChecker("flutter", ".bat");

// Lint rules that `dart fix` rewrites deterministically. The `--format=
// machine` output does NOT surface a per-diagnostic fix flag, so we keep
// a curated allowlist. Sources: dart.dev/tools/dart-fix and the `linter`
// package's documentation of which rules ship a fix. Conservative — when
// in doubt, leave a rule off this list.
const DART_FIXABLE_RULES = new Set<string>([
	// const / final canonicalization
	"prefer_const_constructors",
	"prefer_const_constructors_in_immutables",
	"prefer_const_declarations",
	"prefer_const_literals_to_create_immutables",
	"prefer_final_fields",
	"prefer_final_in_for_each",
	"prefer_final_locals",
	"prefer_final_parameters",
	"unnecessary_const",
	"unnecessary_final",
	"unnecessary_new",
	// null-aware / null safety modernization
	"avoid_init_to_null",
	"avoid_null_checks_in_equality_operators",
	"avoid_returning_null_for_void",
	"null_closures",
	"prefer_if_null_operators",
	"prefer_null_aware_operators",
	"unnecessary_null_aware_assignments",
	"unnecessary_null_in_if_null_operators",
	// string / quoting / interpolation
	"prefer_adjacent_string_concatenation",
	"prefer_interpolation_to_compose_strings",
	"prefer_single_quotes",
	"unnecessary_brace_in_string_interps",
	"unnecessary_string_escapes",
	"unnecessary_string_interpolations",
	"use_raw_strings",
	"use_string_buffers",
	// collection literals / spread / where
	"prefer_collection_literals",
	"prefer_contains",
	"prefer_for_elements_to_map_fromiterable",
	"prefer_inlined_adds",
	"prefer_int_literals",
	"prefer_iterable_whereType",
	"prefer_is_empty",
	"prefer_is_not_empty",
	"prefer_is_not_operator",
	"prefer_spread_collections",
	"use_collection_literals_when_possible",
	// types / generics / function syntax
	"omit_local_variable_types",
	"prefer_expression_function_bodies",
	"prefer_function_declarations_over_variables",
	"prefer_generic_function_type_aliases",
	"prefer_typing_uninitialized_variables",
	"prefer_void_to_null",
	"type_init_formals",
	"use_function_type_syntax_for_parameters",
	// redundancy / cleanup
	"avoid_redundant_argument_values",
	"avoid_unused_constructor_parameters",
	"empty_catches",
	"empty_constructor_bodies",
	"unnecessary_lambdas",
	"unnecessary_overrides",
	"unnecessary_parenthesis",
	"unnecessary_this",
	// imports / sorting / formatting
	"combinators_ordering",
	"directives_ordering",
	"prefer_relative_imports",
	"sort_child_properties_last",
	"slash_for_doc_comments",
	// flutter-specific deterministic rewrites
	"sized_box_for_whitespace",
	"use_decorated_box",
	"use_full_hex_values_for_flutter_colors",
	"use_key_in_widget_constructors",
	"use_named_constants",
	"use_super_parameters",
	// misc
	"prefer_conditional_assignment",
	"prefer_equal_for_default_values",
	"prefer_initializing_formals",
	"avoid_void_async",
	"unawaited_futures",
	"use_rethrow_when_possible",
]);

// dart analyze --format=machine output:
// severity|type|code|file|line|col|length|message
function parseDartMachineOutput(
	raw: string,
	filePath: string,
	cwd: string,
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const absTarget = path.resolve(cwd, filePath);
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const parts = line.split("|");
		if (parts.length < 8) continue;

		const [severityStr, , code, file, lineStr, colStr, , ...messageParts] =
			parts;
		const message = messageParts.join("|").trim();
		const lineNum = parseInt(lineStr, 10);
		const colNum = parseInt(colStr, 10);

		// #3278: one seam for reported-path attribution — see javac.ts.
		// The `endsWith` outer arm this replaces was inert on the target (a
		// string ends with itself) and an over-merge risk everywhere else: any
		// reported path whose TAIL spelled the absolute target attached to it.
		// `file` is `parts[3]`, which `tsconfig.strict-indexed.json`
		// (`noUncheckedIndexedAccess`) types as `string | undefined` even behind the
		// `parts.length < 8` guard above — the strictness ratchet pins that, so the
		// optional chain stays.
		if (!pathsEqual(path.resolve(cwd, file?.trim() ?? ""), absTarget)) continue;

		const severity =
			severityStr?.trim().toLowerCase() === "error" ? "error" : "warning";
		const ruleId = code?.trim() ?? "dart";
		const fixable = DART_FIXABLE_RULES.has(ruleId);
		diagnostics.push({
			id: `dart-${ruleId}-${lineNum}-${colNum}`,
			message: `[${ruleId}] ${message}`,
			filePath,
			line: lineNum || 1,
			column: colNum || 1,
			severity,
			semantic: semanticFor(severity),
			tool: "dart",
			rule: ruleId,
			defectClass: "style",
			fixable,
			fixSuggestion: fixable
				? "Run `dart fix --apply` to apply the deterministic auto-correction for this rule."
				: undefined,
		});
	}
	return diagnostics;
}

const DART_OPTIONS_FILE = "analysis_options.yaml";

const dartAnalyzeRunner: RunnerDefinition = {
	id: "dart-analyze",
	appliesTo: ["dart"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "dart-analyze");
		const absPath = path.resolve(cwd, ctx.filePath);
		const availabilityDeadlineAt =
			Date.now() + HOOK_WALL_BUDGET_MS.tool_result_edit;
		const dartAvailable = await dart.isAvailableAsync(
			cwd,
			availabilityDeadlineAt,
		);
		const flutterAvailable =
			!dartAvailable &&
			(await flutter.isAvailableAsync(cwd, availabilityDeadlineAt));
		if (!dartAvailable && !flutterAvailable) {
			return toolAbsentSkip(cwd, { checker: dart });
		}
		const cmd = dartAvailable
			? dart.getCommand(cwd)!
			: flutter.getCommand(cwd)!;
		const args = dartAvailable
			? ["analyze", "--format=machine", absPath]
			: ["analyze", "--machine", absPath];

		const invocation = await readOnlyCheckInvocation({
			tool: "dart-analyze",
			command: cmd,
			cwd,
			args,
		});
		const result = await safeSpawnAsync(invocation.command, invocation.args, {
			cwd,
			timeout: 30000,
		});

		// dart analyze writes diagnostics to stderr in machine format
		const raw = (result.stderr || "") + (result.stdout || "");
		const parsed = parseToolRun(
			"dart-analyze",
			{
				result,
				output: raw,
				// EXIT TABLE (Dart 3.13 measured fixture, tests/fixtures/runner-output/
				// dart-analyze): 0 clean; 1 infos; 2 warnings; 3 errors; other nonzero
				// rejected. The 3.5 table stopped at 2, so a file with a compile error
				// read as a rejected invocation and its findings were dropped.
				exitCodes: { ran: [1, 2, 3] },
			},
			(out) => entriesOnly(parseDartMachineOutput(out, ctx.filePath, cwd)),
		);
		if (parsed.skipped) return parsed.skipped;
		// #6735: a one-file run is silent about a broken analysis_options.yaml,
		// and `dart analyze <that file>` reports it. Asked only after an empty
		// run: findings prove the file was analysed. A missing include or an
		// unknown lint leaves the rest in force, so only a parse error counts.
		let rejectedConfig: { file: string; detail: string } | undefined;
		const options = findNearestConfigFile(
			path.dirname(absPath),
			DART_OPTIONS_FILE,
		);
		if (
			dartAvailable &&
			options &&
			parsed.diagnostics.length === 0 &&
			classifyRunOutcome({ result }).status === 0
		) {
			const question = await readOnlyCheckInvocation({
				tool: "dart-analyze",
				command: cmd,
				cwd,
				args: ["analyze", "--format=machine", options],
			});
			const answer = await safeSpawnAsync(question.command, question.args, {
				cwd,
				timeout: 30000,
				// A slow second question pauses nothing; this run stays unchecked.
				cooldown: false,
			});
			if (
				skipUnlessToolRan("dart-analyze", { result: answer }) ||
				classifyRunOutcome({ result: answer }).kind !== "ran"
			)
				return skipped("read-unconfirmed");
			for (const line of `${answer.stdout}\n${answer.stderr}`.split("\n")) {
				const [, , code, file, , , , ...message] = line.split("|");
				if (code === "PARSE_ERROR" && file && pathsEqual(file, options))
					rejectedConfig = { file: options, detail: message.join("|").trim() };
			}
		}
		return finishParsedRun({
			rejectedConfig,
			tool: "dart-analyze",
			ctx,
			result,
			diagnostics: parsed.diagnostics,
			// #5258 known-good form: dart's exit status is its severity verdict (0
			// none, 1 infos, 2 warnings, 3 errors); a clean run's stderr banner is
			// free-form (pinned by secondary-language-runners.test.ts).
			statusIsVerdict: true,
		});
	},
};

export default dartAnalyzeRunner;
export { parseDartMachineOutput, DART_FIXABLE_RULES };
