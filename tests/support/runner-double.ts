/**
 * A runner double for dispatcher tests (#6205).
 *
 * Production runners answer a `RunnerVerdict`: a `succeeded` one carries a
 * brand only `clients/dispatch/types.ts` builds, so a runner cannot state a
 * clean file by hand. A test double exists to hand the dispatcher a result
 * shape directly, any shape, so it is typed against the plain `RunnerResult`
 * and converted here, once, at the double's boundary. Production code never
 * imports from `tests/`.
 */
import type {
	DispatchContext,
	RunnerDefinition,
	RunnerResult,
} from "../../clients/dispatch/types.js";
import {
	EMPTY_REPORT,
	type ReportAnswer,
	type ReportSink,
	readReport,
} from "../../clients/dispatch/runners/utils/tool-failure.js";

export type RunnerDouble = Omit<RunnerDefinition, "run"> & {
	run(ctx: DispatchContext): Promise<RunnerResult>;
};

/** The double as the dispatcher's runner type; the same object, not a wrapper. */
export function asRunner(double: RunnerDouble): RunnerDefinition {
	return double as unknown as RunnerDefinition;
}

/**
 * A parser's answer as the list a test asserts on (#6205): its entries, `[]`
 * for `EMPTY_REPORT` (a report it read that holds nothing for the file), and
 * `null` for output that is no report. A test that needs the claim itself
 * compares the answer with `EMPTY_REPORT` directly.
 */
export function reportEntries<D>(answer: ReportAnswer<D>): D[] | null {
	if (answer === null) return null;
	// A test that reset its modules holds another instance's EMPTY_REPORT: the
	// answer's only symbol is that claim, whichever instance minted it.
	if (answer === EMPTY_REPORT || typeof answer === "symbol") return [];
	return [...answer];
}

/**
 * A parser run through the owner's own sink (#6216), as the list a test
 * asserts on: `null` when the owner reads no report (blank output, output that
 * is no report, or a malformed record), else the diagnostics (`[]` for a
 * report holding nothing for the file). A parser reads its tool's JSON only
 * through `ReportSink.json`, so a test that calls one directly goes through
 * `readReport` too.
 */
export function readEntries<D>(
	raw: string,
	parse: (output: string, sink: ReportSink) => ReportAnswer<D>,
): D[] | null {
	const read = readReport(raw, parse);
	return read.report.kind === "not-a-report" ? null : [...read.diagnostics];
}

/**
 * What a parser returns when handed the owner's own sink (#6216), for a parser
 * whose answer is a plain list (`parseBiomeJson`, `parseOxlintJson`,
 * `parseRuffJson`). Blank output never reaches a parser, so it is refused here.
 */
export function parseWithSink<T>(
	raw: string,
	parse: (output: string, sink: ReportSink) => T,
): T {
	const answers: T[] = [];
	readReport(raw, (output, sink) => {
		answers.push(parse(output, sink));
		return null;
	});
	const [answer] = answers;
	if (answers.length !== 1 || answer === undefined)
		throw new Error("parseWithSink: blank output never reaches a parser");
	return answer;
}
