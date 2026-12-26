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
import type { Diagnostic, DispatchContext } from "./types.js";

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

/** The `rows` the look before the first edit does not hold, one for one. */
export function notInLook(
	rows: readonly Diagnostic[],
	look: EarlierLook | undefined,
	keyOf: (d: Diagnostic) => string | undefined,
): Diagnostic[] {
	const held = new Map<string, number>();
	for (const d of look?.rows ?? []) {
		const key = movedKey(d);
		if (key !== undefined) held.set(key, (held.get(key) ?? 0) + 1);
	}
	return rows.filter((d) => {
		const key = keyOf(d);
		const left = key === undefined ? 0 : (held.get(key) ?? 0);
		if (key !== undefined && left > 0) held.set(key, left - 1);
		return left === 0;
	});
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
 * `rows` without the notes nobody can call new. What `isNote` refuses stays.
 */
export function withoutUnknownNotes(
	rows: readonly Diagnostic[],
	isNote: (d: Diagnostic) => boolean,
	place: ReturnType<typeof lateDeltaAnswer>,
	look: EarlierLook | undefined,
): Diagnostic[] {
	const placed = place({
		status: "succeeded",
		semantic: "warning",
		diagnostics: [...rows],
	}).diagnostics;
	return rows.filter(
		(d, i) =>
			!isNote(d) || placed[i]?.lateDelta === undefined || answered(look, d),
	);
}
