/**
 * #6625: delta for the rows of a deferred (collect-later) run.
 *
 * A late run's rows never enter the delta baseline, so turn end listed every
 * one as news, old ones included. {@link lateDeltaAnswer} marks each warning,
 * info and hint row when the run settles, from the evidence read when it
 * started; {@link splitLateRows} is turn end's reading of the mark. Error rows
 * are never marked (errors always show), and turn end reads no mark on a
 * blocker.
 *
 * - `old`: the delta baseline has its `crossLaneKey`, or the pre-edit seed
 *   holds its identity on its line's text.
 * - new (no mark): it sits on a line this write named, short of the whole
 *   file, or the file did not exist before its first dispatch.
 * - `unknown`: neither. A baseline lacks every row of a runner that always
 *   runs late, so a row's absence there proves nothing.
 *
 * Nothing is stored: the evidence lives in the run's closure.
 */
import { crossLaneKey } from "../finding-identity.js";
import { pathsEqual } from "../path-utils.js";
import {
	classifyPreExisting,
	coversEveryLine,
	preEditAbsentFactKey,
	preEditSeedFactKey,
} from "./pre-edit-seed.js";
import {
	type Diagnostic,
	type DispatchContext,
	type RunnerResult,
	spanOverlapsModifiedRanges,
} from "./types.js";

/** Call where the run is deferred: it reads the facts a later write replaces. */
export function lateDeltaAnswer(
	ctx: DispatchContext,
	runnerId: string,
	/** The dispatcher's key of this file's delta baseline. */
	baselineKey: string,
): (result: RunnerResult) => RunnerResult {
	if (!ctx.deltaMode) return (result) => result;
	const baseline = ctx.facts.getBoundedSessionFact<Diagnostic[]>(baselineKey);
	const seen = new Set(baseline?.map(crossLaneKey));
	const seed = ctx.facts.getBoundedSessionFact<Diagnostic[]>(
		preEditSeedFactKey(ctx.filePath),
	);
	const content = ctx.facts.getFileFact<string>(ctx.filePath, "file.content");
	// The absent note is never read once a baseline exists, so under the store's
	// LRU it leaves before the baseline does.
	const createdByThisWrite =
		baseline === undefined &&
		ctx.facts.hasBoundedSessionFact(preEditAbsentFactKey(ctx.filePath));
	const ranges = ctx.modifiedRanges;
	const namedLines =
		ranges?.length &&
		content !== undefined &&
		!coversEveryLine(ranges, content.split(/\r?\n/).length)
			? ranges
			: undefined;
	return (result) => {
		const rows = result.diagnostics.map((d) => ({
			...d,
			runnerId: d.runnerId ?? runnerId,
		}));
		const seeded = new Set<Diagnostic>(
			seed && content !== undefined
				? classifyPreExisting(seed, rows, content, new Set(), ranges)
						.preExisting
				: [],
		);
		return {
			...result,
			diagnostics: rows.map((d): Diagnostic => {
				if (d.severity === "error") return d;
				if (seen.has(crossLaneKey(d)) || seeded.has(d))
					return { ...d, lateDelta: "old" };
				const onNamedLine =
					namedLines !== undefined &&
					d.line !== undefined &&
					pathsEqual(d.filePath, ctx.filePath) &&
					spanOverlapsModifiedRanges(d.line, d.line, namedLines);
				return createdByThisWrite || onNamedLine
					? d
					: { ...d, lateDelta: "unknown" };
			}),
		};
	};
}

/**
 * Turn end's reading: the rows it lists, how many it leaves out as old, and
 * the line that counts the ones pi-lens cannot place (empty when none).
 */
export function splitLateRows(rows: readonly Diagnostic[]): {
	listed: Diagnostic[];
	old: number;
	unknown: number;
	unknownLine: string;
} {
	const listed = rows.filter((d) => d.lateDelta === undefined);
	const unknown = rows.filter((d) => d.lateDelta === "unknown").length;
	return {
		listed,
		old: rows.length - listed.length - unknown,
		unknown,
		unknownLine:
			unknown === 0
				? ""
				: `  pi-lens cannot tell whether ${unknown} more note${unknown === 1 ? " is" : "s are"} new; not listed.`,
	};
}
