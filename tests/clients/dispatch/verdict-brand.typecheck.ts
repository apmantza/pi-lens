/**
 * #6205: the clean verdict and the report reading are types only their owners
 * build. `tsc` (the `lint-and-typecheck` gate, which includes tests/) checks
 * this file; it never runs. Each `@ts-expect-error` below is a spelling a
 * census once admitted or a review planted (#6205 F18 P1-P26, F30): if the
 * type ever accepts one, the directive is unused and `tsc` reds.
 *
 * Recurrence prevented: two census rounds enumerated bad spellings of a clean
 * claim and the second review found 13 more that passed. What `tsc` cannot
 * see (a double cast, `any`, `JSON.parse`, `Object.assign`, an import form)
 * is pinned by the plants in clean-exit-census.test.ts.
 */
import {
	cleanResult,
	type Diagnostic,
	faultSkip,
	findingsResult,
	type RunnerResult,
	type RunnerVerdict,
} from "../../../clients/dispatch/types.js";
import {
	checkCompleted,
	checkUnchecked,
	EMPTY_REPORT,
	finishLaneRun,
	finishParsedRun,
	type LaneCheck,
	type ParsedToolRun,
	type ReportAnswer,
	readReport,
} from "../../../clients/dispatch/runners/utils/tool-failure.js";

declare const diagnostics: Diagnostic[];
declare const prior: RunnerResult;
declare const run: ParsedToolRun<Diagnostic>;

/** Verdicts a runner's `run` might answer. */
export function verdicts(): RunnerVerdict[] {
	const S = "succeeded" as const;
	return [
		// The owner's forms.
		cleanResult(),
		cleanResult({ inconclusive: true }),
		{ status: "skipped", diagnostics: [], semantic: "none" },
		{ status: "failed", diagnostics, semantic: "blocking" },
		// @ts-expect-error P1: a clean-shaped literal, findings in a variable
		{ status: "succeeded", diagnostics, semantic: "warning" },
		// @ts-expect-error a local clean result
		{ status: "succeeded", diagnostics: [], semantic: "none" },
		// @ts-expect-error a status through an alias
		{ status: S, diagnostics: [], semantic: "none" },
		// prettier-ignore
		// @ts-expect-error an escaped clean status (#6205 F17)
		{ status: "succ\u0065eded", diagnostics: [], semantic: "none" },
		// prettier-ignore
		// @ts-expect-error a quoted status key
		{ "status": "succeeded", diagnostics: [], semantic: "none" },
		// @ts-expect-error a status from another result
		{ ...prior },
		// @ts-expect-error P4: a spread copy of the owner's verdict drops its brand
		{ ...cleanResult(), diagnostics },
		// @ts-expect-error a direct cast of a literal
		{ status: "succeeded", diagnostics: [], semantic: "none" } as RunnerVerdict,
	];
}

/** The findings builder takes a non-empty list only. */
export function findings(): RunnerVerdict[] {
	const one: [Diagnostic] = [diagnostics[0] as Diagnostic];
	return [
		findingsResult(one, { status: "succeeded", semantic: "warning" }),
		// @ts-expect-error P5: a list that may be empty
		findingsResult(diagnostics, { status: "succeeded", semantic: "warning" }),
		// @ts-expect-error the empty list
		findingsResult([], { status: "succeeded", semantic: "none" }),
	];
}

/** Parser answers: entries, EMPTY_REPORT or null, never an empty list. */
export function answers(raw: string): ReportAnswer<Diagnostic>[] {
	const none: Diagnostic[] = [];
	const accumulated: Diagnostic[] = [];
	for (const line of raw.split("\n"))
		if (line === "x") accumulated.push(prior.diagnostics[0] as Diagnostic);
	return [
		EMPTY_REPORT,
		null,
		// @ts-expect-error an empty list literal
		[],
		// @ts-expect-error P8: a constructed array
		new Array(),
		// @ts-expect-error P10: Array.from of nothing
		Array.from([]),
		// @ts-expect-error P11: an empty list bound to a const
		none,
		// @ts-expect-error P21: a nullish fallback to empty
		prior.diagnostics ?? [],
		// @ts-expect-error P22: a falsy fallback to empty
		(raw && diagnostics) || [],
		// @ts-expect-error P23: an accumulated list that may stay empty
		accumulated,
	];
}

/** P24: a parser whose JSON fallback is an empty list. */
export function parse(raw: string): ReportAnswer<Diagnostic> {
	const output = JSON.parse(raw) as unknown;
	// @ts-expect-error an empty list for a parsed value that was not a report
	if (!output) return [];
	return null;
}

/** Readings: only `parseToolRun` and `readReport` build one. */
export function readings(): unknown[] {
	const read = readReport("x", () => null);
	return [
		finishParsedRun({
			tool: "x",
			ctx: { filePath: "a" },
			result: { status: 0 },
			diagnostics,
			report: read.report,
		}),
		finishParsedRun({
			tool: "x",
			ctx: { filePath: "a" },
			result: { status: 0 },
			diagnostics,
			statusIsVerdict: true,
		}),
		// @ts-expect-error neither a reading nor statusIsVerdict
		finishParsedRun({
			tool: "x",
			ctx: { filePath: "a" },
			result: { status: 0 },
			diagnostics,
		}),
		finishParsedRun({
			tool: "x",
			ctx: { filePath: "a" },
			result: { status: 0 },
			diagnostics,
			// @ts-expect-error a hand-built reading
			report: { kind: "nothing" },
		}),
		// @ts-expect-error a parser that answers an empty list
		readReport("x", () => []),
	];
}

/** F30 P25: a reading is read-only. */
export function rewrite(): void {
	// @ts-expect-error P25: assigning the owner's reading
	run.report = { kind: "nothing" };
	// @ts-expect-error P25: even another owner-built reading
	run.report = readReport("x", () => EMPTY_REPORT).report;
}

/**
 * An in-process lane's check (#5258): completed only through `checkCompleted`,
 * and an unchecked one carries a verdict that is never a clean file.
 */
export function laneChecks(): LaneCheck[] {
	const S = "succeeded" as const;
	return [
		checkCompleted(),
		checkUnchecked(faultSkip("did-not-run")),
		checkUnchecked({ status: "skipped", diagnostics: [], semantic: "none" }),
		checkUnchecked({ status: "deferred", diagnostics: [], semantic: "none" }),
		// @ts-expect-error a literal cannot state a completed check
		{ completed: true },
		// @ts-expect-error a spread copy of the owner's check drops its brand
		{ ...checkCompleted() },
		// @ts-expect-error the clean verdict is no unchecked answer
		checkUnchecked(cleanResult()),
		// @ts-expect-error nor is a clean-shaped literal
		checkUnchecked({ status: "succeeded", diagnostics: [], semantic: "none" }),
		// @ts-expect-error nor a status through an alias
		checkUnchecked({ status: S, diagnostics: [], semantic: "none" }),
	];
}

/** The lane's answer is built by `finishLaneRun` alone, from a check. */
export function laneAnswers(check: LaneCheck): RunnerVerdict[] {
	return [
		finishLaneRun({ check, findings: diagnostics }),
		// @ts-expect-error a lane names its check; a boolean is no proof
		finishLaneRun({ check: true, findings: diagnostics }),
	];
}
