/**
 * #6625: delta for the rows of a deferred (collect-later) run.
 *
 * A late run's rows never enter the delta snapshot, so turn end listed every
 * one as news, old ones included. {@link lateDeltaAnswer} marks each warning,
 * info and hint row when the run settles, from the evidence read when it
 * started; {@link splitLateRows} is the reading of the mark. An error, as its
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
import { crossLaneKey, foldSpace, hashText } from "../finding-identity.js";
import { normalizeToLF } from "../host-edit-normalize.js";
import { formatBlockerPlaces } from "../inline-blocker-fields.js";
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

/**
 * One id per error, for the transcript's record of what it shows: an old error
 * is told in full once. The line is not part of it, as in `findingIds`: an edit
 * above moves an error without making it news. Equal errors are counted, the
 * marked ones first, so one more of them has an id of its own.
 */
function errorIds(rows: readonly Diagnostic[]): Map<Diagnostic, string> {
	const errors = rows.filter(isReportedError);
	const count = new Map<string, number>();
	return new Map(
		[
			...errors.filter((d) => d.lateDelta !== undefined),
			...errors.filter((d) => d.lateDelta === undefined),
		].map((d) => {
			const same = JSON.stringify([
				normalizeMapKey(d.filePath),
				d.tool,
				d.rule,
				foldSpace(d.message),
			]);
			const nth = (count.get(same) ?? 0) + 1;
			count.set(same, nth);
			return [d, hashText(`open-error\0${nth}\0${same}`)];
		}),
	);
}

export interface SplitRows {
	/** Told in full. */
	listed: Diagnostic[];
	/** The id of each error, for the text that prints its row. */
	idOf: ReadonlyMap<Diagnostic, string>;
	/** Old and unplaced errors a text the next request replays shows in full. */
	repeated: Diagnostic[];
	/** The one line that stands for `repeated`, empty when there are none. */
	repeatedLine: string;
	old: number;
	unknown: number;
	/** The line that counts the rows pi-lens cannot place, empty when none. */
	unknownLine: string;
}

/**
 * The one reading of the marks, for the edit, turn end and idle. Every error
 * is told: in full, or on the short line while the transcript shows it. A new
 * one is always told in full. Warnings and the rest are listed only when new.
 */
export function splitLateRows(
	rows: readonly Diagnostic[],
	about: {
		/** The file as the text names it. */
		file: string;
		/** `TranscriptView.showsSection`; absent (MCP), every error is told in full. */
		shows?: ((id: string) => boolean) | undefined;
	},
): SplitRows {
	const idOf = errorIds(rows);
	const isRepeat = (d: Diagnostic): boolean =>
		d.lateDelta !== undefined && about.shows?.(idOf.get(d) ?? "") === true;
	const listed = rows.filter((d) =>
		idOf.has(d) ? !isRepeat(d) : d.lateDelta === undefined,
	);
	const repeated = [...idOf.keys()].filter(isRepeat);
	const unknown = rows.filter(
		(d) => !idOf.has(d) && d.lateDelta === "unknown",
	).length;
	const [first] = repeated;
	const one = repeated.length === 1;
	const asks = asksOldErrorFixes() && repeated.some(isOld);
	return {
		listed,
		idOf,
		repeated,
		repeatedLine: first
			? `The same ${repeated.length} error${one ? "" : "s"} as before ${one ? "is" : "are"} still in ${about.file}${formatBlockerPlaces(repeated, first.filePath)}${asks ? `; fix ${one ? "it" : "them"} too` : ""}.`
			: "",
		old: rows.length - listed.length - repeated.length - unknown,
		unknown,
		unknownLine:
			unknown === 0
				? ""
				: `pi-lens cannot tell whether ${unknown} more note${unknown === 1 ? " is" : "s are"} new; not listed.`,
	};
}

/** The ids of the errors `split` lists in full. */
export const toldErrorIds = (split: SplitRows | undefined): string[] =>
	split?.listed.flatMap((d) => split.idOf.get(d) ?? []) ?? [];

/** The lines of a late part that are no finding's row. */
export const noteLines = (notes: readonly string[]): string[] =>
	notes.filter(Boolean).map((note) => `  ${note}`);

const isOld = (d: Diagnostic): boolean => d.lateDelta === "old";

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
	byFile.set(normalizeMapKey(ctx.filePath), place);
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
