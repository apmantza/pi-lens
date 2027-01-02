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
 * - `old`: the delta snapshot has its `crossLaneKey` with its message, a known
 *   row's line text appears again (a moved row), or the pre-edit seed holds
 *   its identity on its line's text.
 * - new (no mark): it sits on a line this write named, short of the whole
 *   file, or the file did not exist before its first dispatch, and no
 *   unmatched known row shares its identity.
 * - `unknown`: neither, including a row on a changed line that shares its
 *   identity with an unmatched known row: that proves nothing about whether
 *   the old occurrence is gone. A snapshot lacks every row of a runner that
 *   always runs late, so a row's absence there proves nothing.
 *
 * A language server's late answer has no run to carry the mark, so each
 * post-write dispatch keeps its file's closure ({@link rememberLateDelta}).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { BoundedLruCache } from "../bounded-cache.js";
import {
	ANY_POSITION,
	crossLaneKey,
	foldedFindingIdentity,
	foldSpace,
	recordedFindingsStillReported,
} from "../finding-identity.js";
import { normalizeToLF } from "../host-edit-normalize.js";
import {
	alignLines,
	type LineMap,
	lineHashesOf,
	linesOfRanges,
	rangesOfLines,
} from "../line-alignment.js";
import { normalizeMapKey, pathsEqual } from "../path-utils.js";
import { formatDiagnostics, type RenderedFor } from "./utils/format-utils.js";
import {
	coversEveryLine,
	originReader,
	wasAbsentBeforeEdit,
	withUnknownOrigin,
} from "./pre-edit-seed.js";
import {
	type Diagnostic,
	type DispatchContext,
	isReportedError,
	type ModifiedRange,
	type RunnerResult,
	spanOverlapsModifiedRanges,
} from "./types.js";

/**
 * One look's place and text. A new finding can take an old one's line, column
 * and rule; without its message it read as the old one.
 */
const placedMessage = (d: Diagnostic): string =>
	`${crossLaneKey(d)}\0${foldSpace(d.message)}`;

interface LateDeltaPlace {
	(result: RunnerResult): RunnerResult;
	state?: LateDeltaState;
	scope?: ChangedLines | undefined;
	/** #6734: the exact text `scope` was read from. */
	textDigest?: string | undefined;
}

/** #3897: the lines the file's writes changed, in the content they name. */
interface ChangedLines {
	hashes: Uint32Array;
	/** Undefined: unknown, so every line. */
	lines: readonly ModifiedRange[] | undefined;
}

interface LateDeltaState {
	filePath: string;
	runnerId: string;
	/** The rows the delta snapshot held when this answer started. */
	knownRows: readonly Diagnostic[] | undefined;
	/** What the file held before its first edit, as this answer's start knew it. */
	readOrigins: ReturnType<typeof originReader>;
	createdByThisWrite: boolean;
	hashes: Uint32Array | undefined;
	/** The lines any waiting write named, in the latest content's coordinates. */
	changedLines: readonly ModifiedRange[];
	/** The latest write's ranges, for the seed's edit-gated runners. */
	ranges: readonly ModifiedRange[] | undefined;
}

function answerFromState(state: LateDeltaState): LateDeltaPlace {
	const {
		filePath,
		runnerId,
		knownRows,
		readOrigins,
		createdByThisWrite,
		hashes,
		changedLines,
		ranges,
	} = state;
	const seen = new Set(knownRows?.map(placedMessage));
	const answer: LateDeltaPlace = (result) => {
		const rows = result.diagnostics.map((d) => ({
			...d,
			runnerId: d.runnerId ?? runnerId,
		}));
		const ownRows = rows.filter((d) => pathsEqual(d.filePath, filePath));
		// A known row matched by place is used up before line text matches, so
		// it cannot vouch for a second occurrence on a changed line (#6523 F14).
		const known = knownRows ?? [];
		const observedPlaced = new Set(ownRows.map(placedMessage));
		const remainingKnown = known.filter(
			(prior) => !observedPlaced.has(placedMessage(prior)),
		);
		const remainingOwn = ownRows.filter((d) => !seen.has(placedMessage(d)));
		const matched = recordedFindingsStillReported(
			remainingKnown,
			remainingOwn,
			{
				positionOf: () => ANY_POSITION,
				// Line text only: sharing identity on a changed line proves nothing
				// about whether the row is the old one (#6523 F14).
				matchesAnywhere: (prior, observed) =>
					prior.lineHash !== undefined &&
					observed.line !== undefined &&
					hashes?.[observed.line - 1] === prior.lineHash,
			},
		);
		const moved = new Set(matched.map(({ observed }) => observed));
		const matchedKnown = new Set(matched.map(({ recorded }) => recorded));
		const unmatchedKnownIdentities = new Set(
			remainingKnown
				.filter((prior) => !matchedKnown.has(prior))
				.map(foldedFindingIdentity),
		);
		const origins = readOrigins({
			rows,
			lines: {
				count: hashes?.length ?? 0,
				hashAt: (line) => hashes?.[line - 1],
			},
			answered: new Set(),
			ranges,
		});
		return {
			...result,
			...(hashes && { lineHashes: hashes }),
			diagnostics: rows.map((row): Diagnostic => {
				const d =
					row.semantic === "blocking" ? withUnknownOrigin(row, origins) : row;
				if (
					seen.has(placedMessage(d)) ||
					moved.has(row) ||
					origins.old.has(row)
				)
					return { ...d, lateDelta: "old" };
				const onNamedLine =
					changedLines.length > 0 &&
					d.line !== undefined &&
					pathsEqual(d.filePath, filePath) &&
					spanOverlapsModifiedRanges(d.line, d.line, changedLines);
				const sharesUnmatchedKnown =
					pathsEqual(d.filePath, filePath) &&
					unmatchedKnownIdentities.has(foldedFindingIdentity(d));
				if (onNamedLine && sharesUnmatchedKnown)
					return { ...d, lateDelta: "unknown" };
				return createdByThisWrite || onNamedLine
					? d
					: { ...d, lateDelta: "unknown" };
			}),
		};
	};
	answer.state = state;
	return answer;
}

/** Line endings and a BOM aside, any difference in the text differs here. */
const textDigestOf = (content: string): string =>
	createHash("sha256")
		.update(normalizeToLF(content.replace(/^\uFEFF/, "")))
		.digest("hex");

/** Call where the run is deferred: it reads the facts a later write replaces. */
export function lateDeltaAnswer(
	ctx: DispatchContext,
	runnerId: string,
	/** The dispatcher's key of this file's delta snapshot. */
	snapshotKey: string,
): LateDeltaPlace {
	const content = ctx.facts.getFileFact<string>(ctx.filePath, "file.content");
	// The closure outlives the write (`byFile`), so it keeps no file text: not
	// this string, and not `ctx`, whose fact store holds it.
	const hashes = content ? lineHashesOf(content) : undefined;
	const ranges = ctx.modifiedRanges;
	const namedLines =
		ranges?.length &&
		typeof content === "string" &&
		!coversEveryLine(ranges, normalizeToLF(content).split("\n").length)
			? ranges
			: undefined;
	const textDigest = content ? textDigestOf(content) : undefined;
	// Kept with delta off too: the on-time edit-scope rule does not read it.
	const scope = hashes && {
		hashes,
		lines: namedLines ? [...namedLines] : undefined,
	};
	if (!ctx.deltaMode) {
		const unmarked: LateDeltaPlace = (result) => result;
		unmarked.scope = scope;
		unmarked.textDigest = textDigest;
		return unmarked;
	}
	const previous = ctx.facts.getBoundedSessionFact<Diagnostic[]>(snapshotKey);
	const readOrigins = originReader(ctx.facts, ctx.filePath);
	// The absent note is never read once a snapshot exists, so under the store's
	// LRU it leaves before the snapshot does.
	const createdByThisWrite =
		previous === undefined && wasAbsentBeforeEdit(ctx.facts, ctx.filePath);
	const answer = answerFromState({
		filePath: ctx.filePath,
		runnerId,
		knownRows: previous,
		readOrigins,
		createdByThisWrite,
		hashes,
		changedLines: scope?.lines ?? [],
		ranges,
	});
	answer.scope = scope;
	answer.textDigest = textDigest;
	return answer;
}

/**
 * #6523 F13: extend a pinned answer with a later waiting write. The first
 * pre-skip baseline stays the old rows; the changed lines are carried through
 * the line alignment to the latest content and joined with the new write's;
 * the line hashes are the latest content's. No previous state is retained, so
 * the closure does not grow with each write.
 */
export function extendLateDeltaAnswer(
	previous: LateDeltaPlace | undefined,
	current: LateDeltaPlace,
): LateDeltaPlace {
	const prev = previous?.state;
	const next = current.state;
	if (!prev || !next) return current;
	const map =
		prev.hashes && next.hashes
			? alignLines(prev.hashes, next.hashes)
			: undefined;
	// When alignment gives up the old line numbers are not current coordinates:
	// drop them so their rows stay unknown instead of becoming new.
	const carried = map
		? linesOfRanges(prev.changedLines).flatMap((line) => {
				const at = map(line);
				return at === undefined ? [] : [at];
			})
		: [];
	const extended = answerFromState({
		filePath: prev.filePath,
		runnerId: prev.runnerId,
		knownRows: prev.knownRows,
		readOrigins: prev.readOrigins,
		createdByThisWrite: prev.createdByThisWrite,
		hashes: next.hashes,
		changedLines: rangesOfLines([
			...carried,
			...linesOfRanges(next.changedLines),
		]),
		ranges: next.ranges,
	});
	extended.scope = current.scope;
	extended.textDigest = current.textDigest;
	return extended;
}

/** The file held this row before the write. */
export const isOld = (d: Diagnostic): boolean => d.lateDelta === "old";

/** The words after an old error's row. */
export function inFileBeforeNote(d: Diagnostic): string {
	return isReportedError(d) && isOld(d)
		? ` (already in the file before this edit${requestOldErrorFixes ? "; fix it too" : ""})`
		: "";
}

/** One row per error with its rule; the sentence above the rows is the header. */
export function errorRows(findings: readonly Diagnostic[], owner: RenderedFor) {
	return formatDiagnostics(
		findings.map((d) =>
			d.rule && !d.message.includes(d.rule)
				? { ...d, message: `[${d.rule}] ${d.message}` }
				: d,
		),
		"none",
		undefined,
		owner,
	).trimEnd();
}

/**
 * #4483: the errors of `file` that are older than the session. The write that
 * finds them says it, or the turn end once a slow linter's answer shows it.
 */
export function olderErrorsText(
	rows: readonly Diagnostic[],
	file: string,
	owner: RenderedFor,
): string {
	const one = rows.length === 1;
	const does = one ? "it does" : "they do";
	const request = asksOldErrorFixes()
		? `Fix ${one ? "it" : "them"} too; ${does}`
		: one
			? "It does"
			: "They do";
	return `ℹ ${rows.length} error${one ? " was" : "s were"} already in ${file} before this session's first edit. ${request} not block.\n${errorRows(rows, owner)}`;
}

/**
 * Whether these rows start an idle request. An old error starts one only to
 * have it fixed.
 */
export function startsRequest(listed: readonly Diagnostic[]): boolean {
	return listed.some((d) => asksOldErrorFixes() || !isOld(d));
}

const MAX_REMEMBERED_FILES = 256;
const byFile = new BoundedLruCache<string, LateDeltaPlace>(
	MAX_REMEMBERED_FILES,
);
/**
 * The session's last dispatch mode, for a file no dispatch has seen. Before the
 * first post-write dispatch pi-lens does not know the mode, and marks nothing.
 */
let deltaSession = false;

/** #6734: post-write dispatches of a file that have not ended. */
const running = new Map<string, number>();

/**
 * Keeps `place`, the file's {@link lateDeltaAnswer}, for its late answers.
 * Returns the call that ends this dispatch: until then a later write's lines
 * join its lines.
 */
export function rememberLateDelta(
	ctx: DispatchContext,
	place: LateDeltaPlace,
	/** #3897: an earlier write's answer is still owed, so its lines still count. */
	joinEarlier = false,
): () => void {
	deltaSession = ctx.deltaMode;
	const unfinished = running.get(ctx.filePath) ?? 0;
	if ((joinEarlier || unfinished > 0) && place.scope) {
		const earlier = byFile.get(ctx.filePath);
		// An earlier entry that left the store takes its lines with it.
		place.scope = earlier
			? joinChangedLines(earlier.scope, place.scope)
			: { hashes: place.scope.hashes, lines: undefined };
	}
	byFile.set(ctx.filePath, place);
	running.set(ctx.filePath, unfinished + 1);
	return () => {
		const left = (running.get(ctx.filePath) ?? 0) - 1;
		if (left > 0) running.set(ctx.filePath, left);
		else running.delete(ctx.filePath);
	};
}

function joinChangedLines(
	earlier: ChangedLines | undefined,
	next: ChangedLines,
): ChangedLines {
	const map = earlier?.lines && alignLines(earlier.hashes, next.hashes);
	if (!map || !next.lines) return { hashes: next.hashes, lines: undefined };
	const carried = linesOfRanges(earlier.lines ?? []).flatMap((line) => {
		const at = map(line);
		return at === undefined ? [] : [at];
	});
	return {
		hashes: next.hashes,
		lines: rangesOfLines([...carried, ...linesOfRanges(next.lines)]),
	};
}

/**
 * The lines the file's writes changed, or undefined when they are unknown:
 * no dispatch, no ranges, or `content` is not the text they were read from.
 */
export function changedLinesFor(
	filePath: string,
	content: string,
): readonly ModifiedRange[] | undefined {
	const place = byFile.get(normalizeMapKey(filePath));
	return place?.textDigest === textDigestOf(content)
		? place.scope?.lines
		: undefined;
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

/** One checker's last finished late answer about a file. */
interface AnsweredErrors {
	/** The file's write time when the answer was read. */
	mtimeMs: number;
	/** Each error, by `rowFinding`, with the write time an answer last lacked it at. */
	errors: ReadonlyMap<string, number | undefined>;
}
/**
 * #6623: by file and checker. It says when an error was gone, never what was
 * told: only the transcript says that.
 */
const answeredErrors = new BoundedLruCache<string, Map<string, AnsweredErrors>>(
	MAX_REMEMBERED_FILES,
);

/** Call for each finished late answer, a clean one too. */
export function noteAnsweredErrors(
	filePath: string,
	checker: string,
	errors: ReadonlySet<string>,
	mtimeMs: number,
): void {
	const key = normalizeMapKey(filePath);
	const checkers = answeredErrors.get(key) ?? new Map<string, AnsweredErrors>();
	const before = checkers.get(checker);
	checkers.set(checker, {
		mtimeMs,
		errors: new Map(
			[...errors].map((id) => [
				id,
				before?.errors.has(id) ? before.errors.get(id) : before?.mtimeMs,
			]),
		),
	});
	answeredErrors.set(key, checkers);
}

/**
 * The write time at which this error was last known to be gone. A text older
 * than that told an error that was fixed and is back, so "the same error as
 * before" would be wrong.
 */
export function errorGoneAt(
	filePath: string,
	finding: string,
): number | undefined {
	const times = [
		...(answeredErrors.get(normalizeMapKey(filePath))?.values() ?? []),
	].flatMap(({ errors }) => errors.get(finding) ?? []);
	return times.length > 0 ? Math.max(...times) : undefined;
}

/**
 * #6623: a new warning the agent never read: the size cap cut it from a
 * turn-end message, or its run was dropped as outdated. The next write makes it
 * old or unplaced, so the next message lists it whatever its mark. Its place is
 * part of it: an equal warning on another line is another warning.
 */
interface UnreadWarning {
	/** `ToldRow.id`: the finding, "@", its line and column. */
	id: string;
	/** The lines of the text that `id` names a line of. */
	lines: Uint32Array | undefined;
}
const MAX_UNREAD_PER_FILE = 512;
const unreadWarnings = new BoundedLruCache<string, readonly UnreadWarning[]>(
	MAX_REMEMBERED_FILES,
);

function linesOnDisk(filePath: string): Uint32Array | undefined {
	try {
		return lineHashesOf(fs.readFileSync(filePath, "utf8"));
	} catch {
		// none: a file that is gone has no late rows to match.
		return undefined;
	}
}

/**
 * The file's unread warnings, each under the id its row has now: the line is
 * followed through the edits since. One whose own line changed is over: the run
 * that reads the new line decides.
 */
function unreadNow(filePath: string): readonly UnreadWarning[] {
	const key = normalizeMapKey(filePath);
	const unread = unreadWarnings.get(key);
	if (!unread?.length) return [];
	const now = linesOnDisk(filePath);
	const maps = new Map<Uint32Array, LineMap | undefined>();
	const lineNow = (lines: Uint32Array | undefined, line: number) => {
		if (!lines || !now) return line;
		if (!maps.has(lines)) maps.set(lines, alignLines(lines, now));
		return maps.get(lines)?.(line);
	};
	const moved = unread.flatMap(({ id, lines }) => {
		const [finding, line, column] = id.split(/[@:]/);
		const at = lineNow(lines, Number(line));
		return at === undefined
			? []
			: [{ id: `${finding}@${at}:${column}`, lines: now }];
	});
	unreadWarnings.set(key, moved);
	return moved;
}

/** The unread warnings, by `ToldRow.id`. */
export const unreadIds = (filePath: string): ReadonlySet<string> =>
	new Set(unreadNow(filePath).map(({ id }) => id));

/** Rows of the file as it is, by `ToldRow.id`: `read` were told, `cut` were not. */
export function noteCutWarnings(
	filePath: string,
	read: Iterable<string>,
	cut: readonly string[],
): void {
	const settled = new Set([...read, ...cut]);
	const kept = unreadNow(filePath).filter(({ id }) => !settled.has(id));
	if (kept.length === 0 && cut.length === 0)
		unreadWarnings.delete(normalizeMapKey(filePath));
	else keepUnread(filePath, kept, cut, linesOnDisk(filePath));
}

/** The new warnings of a run that is dropped, for its text was replaced. */
export function noteDroppedWarnings(
	filePath: string,
	ids: readonly string[],
	/** The lines of that text. */
	lines: Uint32Array | undefined,
): void {
	const kept = unreadWarnings.get(normalizeMapKey(filePath)) ?? [];
	keepUnread(filePath, kept, ids, lines);
}

function keepUnread(
	filePath: string,
	kept: readonly UnreadWarning[],
	ids: readonly string[],
	lines: Uint32Array | undefined,
): void {
	const all = [...kept, ...ids.map((id) => ({ id, lines }))];
	unreadWarnings.set(
		normalizeMapKey(filePath),
		all.slice(-MAX_UNREAD_PER_FILE),
	);
}

export function resetLateDelta(): void {
	byFile.clear();
	running.clear();
	answeredErrors.clear();
	unreadWarnings.clear();
	deltaSession = false;
}
