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
