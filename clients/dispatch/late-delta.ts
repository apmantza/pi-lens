/**
 * #6625: delta for the rows of a deferred (collect-later) run.
 *
 * A late run's rows never enter the delta snapshot, so turn end listed every
 * one as news, old ones included. {@link lateDeltaAnswer} marks each warning,
 * info and hint row when the run settles, from the evidence read when it
 * started; {@link splitLateRows} is the reading of the mark. An error row is
 * listed whatever its mark, and {@link inFileBeforeNote} asks for the old
 * ones' fix.
 *
 * - `old`: the delta snapshot has its `crossLaneKey`, or the pre-edit seed
 *   holds its identity on its line's text.
 * - new (no mark): it sits on a line this write named, short of the whole
 *   file, or the file did not exist before its first dispatch.
 * - `unknown`: neither. A snapshot lacks every row of a runner that always
 *   runs late, so a row's absence there proves nothing.
 *
 * A language server's late answer has no run to carry the mark, so each
 * post-write dispatch keeps its file's closure ({@link rememberLateDelta}).
 */
import { BoundedLruCache } from "../bounded-cache.js";
import { crossLaneKey } from "../finding-identity.js";
import { normalizeToLF } from "../host-edit-normalize.js";
import { normalizeMapKey, pathsEqual } from "../path-utils.js";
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
	/** The dispatcher's key of this file's delta snapshot. */
	snapshotKey: string,
): (result: RunnerResult) => RunnerResult {
	if (!ctx.deltaMode) return (result) => result;
	const previous = ctx.facts.getBoundedSessionFact<Diagnostic[]>(snapshotKey);
	const seen = new Set(previous?.map(crossLaneKey));
	const seed = ctx.facts.getBoundedSessionFact<Diagnostic[]>(
		preEditSeedFactKey(ctx.filePath),
	);
	const content = ctx.facts.getFileFact<string>(ctx.filePath, "file.content");
	// The absent note is never read once a snapshot exists, so under the store's
	// LRU it leaves before the snapshot does.
	const createdByThisWrite =
		previous === undefined &&
		ctx.facts.hasBoundedSessionFact(preEditAbsentFactKey(ctx.filePath));
	const ranges = ctx.modifiedRanges;
	const namedLines =
		ranges?.length &&
		content !== undefined &&
		!coversEveryLine(ranges, normalizeToLF(content).split("\n").length)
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
	// Errors always show, whatever their mark.
	const listed = rows.filter(
		(d) => d.severity === "error" || d.lateDelta === undefined,
	);
	const unknown = rows.filter(
		(d) => d.severity !== "error" && d.lateDelta === "unknown",
	).length;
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

/** The words after an old error's row. */
export function inFileBeforeNote(d: Diagnostic): string {
	return d.severity === "error" && d.lateDelta === "old"
		? ` (already in the file before this edit${requestOldErrorFixes ? "; fix it too" : ""})`
		: "";
}

const MAX_REMEMBERED_FILES = 256;
const byFile = new BoundedLruCache<
	string,
	(result: RunnerResult) => RunnerResult
>(MAX_REMEMBERED_FILES);
/**
 * The session's last dispatch mode, for a file no dispatch has seen. Before the
 * first post-write dispatch pi-lens does not know the mode, and marks nothing.
 */
let deltaSession = false;

export function rememberLateDelta(
	ctx: DispatchContext,
	snapshotKey: string,
): void {
	deltaSession = ctx.deltaMode;
	const key = normalizeMapKey(ctx.filePath);
	byFile.set(key, lateDeltaAnswer(ctx, "lsp", snapshotKey));
}

/** A late language-server answer's rows, marked by the file's last dispatch. */
export function markLateAnswerRows(
	filePath: string,
	diagnostics: Diagnostic[],
): readonly Diagnostic[] {
	const place = byFile.get(normalizeMapKey(filePath));
	if (place)
		return place({ status: "succeeded", diagnostics, semantic: "warning" })
			.diagnostics;
	// This file was never dispatched: nothing places its rows.
	return deltaSession
		? diagnostics.map((d) => ({ ...d, lateDelta: "unknown" as const }))
		: diagnostics;
}

/**
 * `contextInjection.requirePreExistingFixes`, set by `handleSessionStart` from
 * the global config it is given. It decides whether an old error's text asks
 * for a fix, and whether a late one starts a request.
 */
let requestOldErrorFixes = true;

export function setRequirePreExistingFixes(value: boolean | undefined): void {
	requestOldErrorFixes = value !== false;
}

export function asksOldErrorFixes(): boolean {
	return requestOldErrorFixes;
}

export function resetLateDelta(): void {
	byFile.clear();
	deltaSession = false;
}
