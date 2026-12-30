/**
 * #6636: which warnings, info and hint rows of a write are news.
 *
 * A file's first edit has no delta snapshot, so every old warning of the file
 * was told as introduced by the edit. A snapshot alone also misled: it names a
 * row by its line number, so a line added above made each row below it new, and
 * it does not say which tools had answered, so a language server that was slow
 * on one write had all its old rows told on the next.
 *
 * The dispatcher asks here, once per write; readers take its answer. A row is:
 *
 * - old: the earlier look held it, on a line with the same text;
 * - new: a late row in its place would be ({@link lateDeltaAnswer}: the write
 *   named its line, or created the file), or its tool answered in the earlier
 *   look and did not report it. The second is how a warning the edit causes on
 *   another line is told;
 * - unknown: neither. It is not told, and stays in the panel record.
 *
 * The earlier look is the file's last dispatch, or before the first one the
 * linters' run at `tool_call` (`capturePreEditLinterFindings`).
 */
import { foldSpace } from "../finding-identity.js";
import { stampLineHashes } from "../line-alignment.js";
import { normalizeMapKey, pathsEqual } from "../path-utils.js";
import type { lateDeltaAnswer } from "./late-delta.js";
import {
	type Diagnostic,
	type DispatchContext,
	spanOverlapsModifiedRanges,
} from "./types.js";

export interface EarlierLook {
	/** The runners that read the file and gave a verdict; a skip is none. */
	runnerIds: ReadonlySet<string>;
	/** Language servers that answered in a run that gave no verdict. */
	serverIds: ReadonlySet<string>;
	/** Language servers that did not answer. */
	silentServerIds: ReadonlySet<string>;
	/** The rows, for the run before the first edit; a dispatch's snapshot has its own. */
	rows?: readonly Diagnostic[];
}

/** The session fact beside the delta snapshot, reset with it. */
export function earlierLookFactKey(filePath: string): string {
	return `session.earlierLook.${normalizeMapKey(filePath)}`;
}

/** Each row of the edited file, copied with its line's hash. */
export function stampRows(
	rows: readonly Diagnostic[],
	ctx: DispatchContext,
): Diagnostic[] {
	return stampLineHashes(
		rows,
		ctx.facts.getFileFact<string>(ctx.filePath, "file.content"),
		(d) => pathsEqual(d.filePath, ctx.filePath),
	);
}

/** One finding on one line's text, wherever the line is. */
export function movedKey(d: Diagnostic): string | undefined {
	return d.lineHash === undefined
		? undefined
		: JSON.stringify([d.tool, d.rule, foldSpace(d.message), d.lineHash]);
}

/** Whether the edit wrote the line `d` cites. */
export function writtenLine(
	d: Pick<Diagnostic, "line">,
	ctx: Pick<DispatchContext, "modifiedRanges">,
): boolean {
	const line = d.line ?? 0;
	return spanOverlapsModifiedRanges(line, line, ctx.modifiedRanges);
}

/**
 * Pairs each earlier row with one current row of its key (#6636). When several
 * current rows share the key, the row on the same line the edit did not write
 * comes first, then another row on a line the edit did not write, then a row
 * on a written line; ties keep current order. Returns the current rows left
 * unpaired and the earlier rows a current row took.
 */
export function pairMovedRows<T>(input: {
	earlier: readonly T[];
	current: readonly T[];
	earlierKey: (d: T) => string | undefined;
	currentKey: (d: T) => string | undefined;
	lineOf: (d: T) => number | undefined;
	written: (d: T) => boolean;
}): { fresh: T[]; pairedEarlier: Set<T> } {
	const candidates = new Map<string, number[]>();
	input.current.forEach((d, index) => {
		const key = input.currentKey(d);
		if (key === undefined) return;
		const rows = candidates.get(key);
		if (rows) rows.push(index);
		else candidates.set(key, [index]);
	});
	const used = new Set<number>();
	const pairedEarlier = new Set<T>();
	for (const earlier of input.earlier) {
		const key = input.earlierKey(earlier);
		if (key === undefined) continue;
		const rows = candidates.get(key);
		if (!rows) continue;
		const earlierLine = input.lineOf(earlier);
		let best = -1;
		let bestRank = Number.POSITIVE_INFINITY;
		for (const index of rows) {
			if (used.has(index)) continue;
			const current = input.current[index] as T;
			const currentLine = input.lineOf(current);
			const currentWritten = input.written(current);
			let rank = 1;
			if (currentWritten) rank = 2;
			else if (earlierLine !== undefined && currentLine === earlierLine)
				rank = 0;
			if (rank < bestRank) {
				bestRank = rank;
				best = index;
			}
		}
		if (best < 0) continue;
		used.add(best);
		pairedEarlier.add(earlier);
	}
	return {
		fresh: input.current.filter((_, index) => !used.has(index)),
		pairedEarlier,
	};
}

/** The `rows` the look before the first edit does not hold, one for one. */
export function notInLook(
	rows: readonly Diagnostic[],
	look: EarlierLook | undefined,
	keyOf: (d: Diagnostic) => string | undefined,
	written: (d: Diagnostic) => boolean,
): Diagnostic[] {
	return pairMovedRows({
		earlier: look?.rows ?? [],
		current: rows,
		earlierKey: movedKey,
		currentKey: keyOf,
		lineOf: (d) => d.line,
		written,
	}).fresh;
}

function answered(look: EarlierLook | undefined, d: Diagnostic): boolean {
	if (look === undefined || d.runnerId === undefined) return false;
	if (d.serverId !== undefined) {
		if (look.silentServerIds.has(d.serverId)) return false;
		if (look.serverIds.has(d.serverId)) return true;
	}
	return look.runnerIds.has(d.runnerId);
}

/**
 * `rows` split into the ones to tell and the notes nobody can call new or old
 * (`unknown`). What `isNote` refuses is told. A note the write's place in the
 * file calls old is in neither.
 */
export function withoutUnknownNotes(
	rows: readonly Diagnostic[],
	isNote: (d: Diagnostic) => boolean,
	place: ReturnType<typeof lateDeltaAnswer>,
	look: EarlierLook | undefined,
): { kept: Diagnostic[]; unknown: Diagnostic[] } {
	const placed = place({
		status: "succeeded",
		semantic: "warning",
		diagnostics: [...rows],
	}).diagnostics;
	const kept: Diagnostic[] = [];
	const unknown: Diagnostic[] = [];
	rows.forEach((d, i) => {
		const delta = placed[i]?.lateDelta;
		if (!isNote(d) || delta === undefined || answered(look, d)) kept.push(d);
		else if (delta === "unknown") unknown.push(d);
	});
	return { kept, unknown };
}
