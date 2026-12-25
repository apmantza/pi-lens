/**
 * The single post-autofix instruction about a written file (#1590).
 *
 * `handleToolResult` is the only caller: the pipeline supplies the data (display
 * paths it already resolved), and the layer that knows what the agent sent picks
 * the sentence. Keeping the renderer out of `pipeline.ts` also keeps it real in
 * tests that mock the pipeline away.
 *
 * #6599: the agent gets the lines that changed. It used to get the whole file
 * again, which every later request of the session replayed.
 */
import { alignLines } from "./line-alignment.js";

/** Display-path inputs for the post-autofix notice. */
export interface PostAutofixNotice {
	/** Display path of the write target this tool result is about. */
	targetPath: string;
	/** Display paths of every file this pipeline run changed. */
	changedFiles: string[];
}

/**
 * What the agent was told about the write target after pi-lens changed it.
 *
 * `shown`: the change itself, so the agent holds the whole file again.
 * `re-read`: the change cannot be stated briefly, or the agent never sent the
 * text it applies to (a bash write). `none`: no bytes of the target were read
 * back (a format-only change, or a fixer that removed it).
 */
export type PostAutofixDecision = "shown" | "re-read" | "none";

/** Longer than this, a change costs more than it saves: the agent reads the file. */
const MAX_CHANGE_CHARS = 4_000;
/** Lines added plus removed beyond which the change cannot fit that anyway. */
const MAX_CHANGE_LINES = 200;

/**
 * #6599: how `after` differs from the `before` the agent wrote, as unified diff
 * hunks without context lines, or undefined when that is not brief. The lines
 * are compared exactly: pi-lens's own line hash ignores white space, and an
 * edit that repeats a changed indentation would then not match the file.
 */
export function briefChange(before: string, after: string): string | undefined {
	const ids = new Map<string, number>();
	const idOf = (line: string): number => {
		const id = ids.get(line) ?? ids.size;
		ids.set(line, id);
		return id;
	};
	const old = before.split("\n");
	const now = after.split("\n");
	const lineNow = alignLines(
		Uint32Array.from(old, idOf),
		Uint32Array.from(now, idOf),
		MAX_CHANGE_LINES,
	);
	if (!lineNow) return undefined;
	const hunks: string[] = [];
	let from = 0;
	let to = 0;
	const hunkUntil = (oldEnd: number, nowEnd: number): void => {
		if (from === oldEnd && to === nowEnd) return;
		// A side with no lines names the line before it, as diff does.
		const side = (start: number, end: number) =>
			`${start < end ? start + 1 : start},${end - start}`;
		hunks.push(
			`@@ -${side(from, oldEnd)} +${side(to, nowEnd)} @@`,
			...old.slice(from, oldEnd).map((line) => `-${line}`),
			...now.slice(to, nowEnd).map((line) => `+${line}`),
		);
	};
	for (let index = 0; index < old.length; index += 1) {
		const line = lineNow(index + 1);
		if (line === undefined) continue;
		hunkUntil(index, line - 1);
		from = index + 1;
		to = line;
	}
	hunkUntil(old.length, now.length);
	const change = hunks.join("\n");
	return change.length <= MAX_CHANGE_CHARS ? change : undefined;
}

/** How many modified files any autofix message names before it summarises. */
const MODIFIED_FILES_SHOWN = 8;

/**
 * The modified-file list every autofix message shows: the first eight, then
 * one "... and N more" entry, so a package-wide fix over thousands of files
 * never puts every name in one message (#5891 r6).
 */
export function boundModifiedFiles(files: readonly string[]): string[] {
	if (files.length <= MODIFIED_FILES_SHOWN) return [...files];
	return [
		...files.slice(0, MODIFIED_FILES_SHOWN),
		"... and " + (files.length - MODIFIED_FILES_SHOWN) + " more",
	];
}

/**
 * Render the ONE post-autofix instruction. `change` is what `briefChange` gave;
 * an empty one means the file still holds what the agent wrote.
 */
export function renderPostAutofixNotice(
	notice: PostAutofixNotice,
	change?: string,
): string {
	const { targetPath } = notice;
	const others = boundModifiedFiles(
		notice.changedFiles.filter((file) => file !== targetPath),
	);
	const lines: string[] = [];
	if (change === undefined)
		lines.push(
			`⚠️ Auto-format/fix changed ${targetPath}. Re-read it before you edit it again.`,
		);
	else if (change !== "")
		lines.push(
			`Auto-format/fix changed ${targetPath}. It holds what you wrote, with this change:\n${change}`,
		);
	if (others.length > 0)
		lines.push(
			`⚠️ Auto-format/fix also changed these files. Re-read them before you edit them: ${others.join(", ")}`,
		);
	return lines.join("\n");
}
