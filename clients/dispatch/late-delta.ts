/**
 * #6625: delta for the rows of a deferred (collect-later) run.
 *
 * A late run's rows never enter the delta snapshot, so turn end listed every
 * one as news, old ones included. {@link lateDeltaAnswer} marks each warning,
 * info and hint row when the run settles, from the evidence read when it
 * started; `splitLateRows` (transcript-delivery.ts) reads the mark. An error, as its
 * tool reported it (`isReportedError`), is listed whatever its mark, and
 * {@link inFileBeforeNote} asks for the old ones' fix.
 *
 * - `old`: the delta snapshot has its `crossLaneKey` with its message, or the
 *   pre-edit seed holds its identity on its line's text.
 * - new (no mark): it sits on a line this write named, short of the whole
 *   file, or the file did not exist before its first dispatch.
 * - `unknown`: neither. A snapshot lacks every row of a runner that always
 *   runs late, so a row's absence there proves nothing.
 *
 * A language server's late answer has no run to carry the mark, so each
 * post-write dispatch keeps its file's closure ({@link rememberLateDelta}).
 */
import { BoundedLruCache } from "../bounded-cache.js";
import { crossLaneKey, foldSpace } from "../finding-identity.js";
import { normalizeToLF } from "../host-edit-normalize.js";
import { lineHashesOf } from "../line-alignment.js";
import { normalizeMapKey, pathsEqual } from "../path-utils.js";
import {
	coversEveryLine,
	preEditAbsentFactKey,
	preEditSeedFactKey,
	seededFindings,
} from "./pre-edit-seed.js";
import {
	type Diagnostic,
	type DispatchContext,
	isReportedError,
	type RunnerResult,
	spanOverlapsModifiedRanges,
} from "./types.js";

/**
 * One look's place and text. A new finding can take an old one's line, column
 * and rule; without its message it read as the old one.
 */
const placedMessage = (d: Diagnostic): string =>
	`${crossLaneKey(d)}\0${foldSpace(d.message)}`;

/** Call where the run is deferred: it reads the facts a later write replaces. */
export function lateDeltaAnswer(
	ctx: DispatchContext,
	runnerId: string,
	/** The dispatcher's key of this file's delta snapshot. */
	snapshotKey: string,
): (result: RunnerResult) => RunnerResult {
	if (!ctx.deltaMode) return (result) => result;
	const previous = ctx.facts.getBoundedSessionFact<Diagnostic[]>(snapshotKey);
	const seen = new Set(previous?.map(placedMessage));
	const seed = ctx.facts.getBoundedSessionFact<Diagnostic[]>(
		preEditSeedFactKey(ctx.filePath),
	);
	const content = ctx.facts.getFileFact<string>(ctx.filePath, "file.content");
	// The closure outlives the write (`byFile`), so it keeps no file text: not
	// this string, and not `ctx`, whose fact store holds it.
	const { filePath } = ctx;
	const hashes =
		seed?.length && content !== undefined ? lineHashesOf(content) : undefined;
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
			seed && hashes
				? seededFindings(
						seed,
						rows,
						{ count: hashes.length, hashAt: (line) => hashes[line - 1] },
						new Set(),
						ranges,
					)
				: [],
		);
		return {
			...result,
			diagnostics: rows.map((d): Diagnostic => {
				if (seen.has(placedMessage(d)) || seeded.has(d))
					return { ...d, lateDelta: "old" };
				const onNamedLine =
					namedLines !== undefined &&
					d.line !== undefined &&
					pathsEqual(d.filePath, filePath) &&
					spanOverlapsModifiedRanges(d.line, d.line, namedLines);
				return createdByThisWrite || onNamedLine
					? d
					: { ...d, lateDelta: "unknown" };
			}),
		};
	};
}

/** The file held this row before the write. */
export const isOld = (d: Diagnostic): boolean => d.lateDelta === "old";

/** The words after an old error's row. */
export function inFileBeforeNote(d: Diagnostic): string {
	return isReportedError(d) && isOld(d)
		? ` (already in the file before this edit${requestOldErrorFixes ? "; fix it too" : ""})`
		: "";
}

/**
 * Whether these rows start an idle request. An old error starts one only to
 * have it fixed.
 */
export function startsRequest(listed: readonly Diagnostic[]): boolean {
	return listed.some((d) => asksOldErrorFixes() || !isOld(d));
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

/** Keeps `place`, the file's {@link lateDeltaAnswer}, for its late answers. */
export function rememberLateDelta(
	ctx: DispatchContext,
	place: (result: RunnerResult) => RunnerResult,
): void {
	deltaSession = ctx.deltaMode;
	byFile.set(ctx.filePath, place);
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

/**
 * #6623: the findings, by `rowFinding`, that the next message tells in full
 * whatever their mark and whatever the transcript shows:
 *
 * - a row the size cap cut from a turn-end message. The agent never read it,
 *   and its next write makes the row old or unplaced.
 * - an error that the checker's answer before this one did not have. It was
 *   fixed and is back, so "the same error as before" would be wrong.
 */
const MAX_OWED_FINDINGS = 1024;
const owedInFull = new BoundedLruCache<string, true>(MAX_OWED_FINDINGS);

export function noteOwedFindings(
	told: Iterable<string>,
	owed: Iterable<string>,
): void {
	for (const id of told) owedInFull.delete(id);
	for (const id of owed) owedInFull.set(id, true);
}

export const isOwedInFull = (finding: string): boolean =>
	owedInFull.has(finding);

/** The errors in each checker's last late answer about a file. */
const lastErrors = new BoundedLruCache<string, ReadonlySet<string>>(
	MAX_REMEMBERED_FILES,
);

/** Call for each finished late answer, a clean one too. */
export function noteAnsweredErrors(
	filePath: string,
	checker: string,
	errors: ReadonlySet<string>,
): void {
	const key = `${normalizeMapKey(filePath)}\0${checker}`;
	const before = lastErrors.get(key);
	lastErrors.set(key, errors);
	if (before)
		noteOwedFindings(
			[],
			[...errors].filter((id) => !before.has(id)),
		);
}

export function resetLateDelta(): void {
	byFile.clear();
	owedInFull.clear();
	lastErrors.clear();
	deltaSession = false;
}
