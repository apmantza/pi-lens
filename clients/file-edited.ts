/**
 * The record of one edit that landed on disk (#6776): the turn's worklist
 * entry, the change-log row and the cascade note. Every host reports an edit
 * here, with plain data, before it analyses the file, so no early exit of the
 * analysis loses the record. How a host learns of the lines stays with the
 * host: pi's diffs in `runtime-tool-result.ts`, Claude Code's hook payload in
 * `host/claude-edit.ts`.
 */
import { constants } from "node:buffer";
import { readBoundedFile } from "./bounded-file-read.js";
import type { ModifiedRange } from "./cache-manager.js";
import { noteCascadeWrite } from "./cascade-format.js";
import {
	type CoordinatorWrite,
	recordToolResultWrite,
} from "./mutation-bridge.js";
import type { ProjectChangeSource } from "./project-changes.js";

export interface FileEdited {
	/** Absolute. */
	filePath: string;
	kind: "write" | "edit";
	source: ProjectChangeSource;
	/**
	 * The changed lines (empty: the host named none), `whole` for an edit that
	 * wrote the whole file, or `unknown`, which counts the whole file and its
	 * imports as changed.
	 */
	lines: ModifiedRange[] | "whole" | "unknown";
	/** Left out, the text on disk answers: does the file import anything? */
	importsChanged?: boolean;
}

/** Whose edit it is, and where its records go. */
export type EditRecorder = Omit<CoordinatorWrite, "filePath" | "source"> &
	Pick<Parameters<typeof recordToolResultWrite>[0], "analysisRootMode">;

/** Whether a diff, context lines included, shows an import. */
export function diffTouchesImports(diff: string): boolean {
	return /import\s/.test(diff) || /from\s+['"]/.test(diff);
}

/** `hunks` is undefined for a file that exists and could not be read. */
function changesOf({ filePath, lines, importsChanged }: FileEdited): {
	hunks: ModifiedRange[] | undefined;
	importsChanged: boolean;
} {
	const named = typeof lines === "string" ? undefined : lines;
	if (named && importsChanged !== undefined)
		return { hunks: named, importsChanged };
	// The analysis reads the file whole, so its size is no reason not to count.
	const read = readBoundedFile(filePath, {
		maxBytes: constants.MAX_STRING_LENGTH,
	});
	if (read.kind === "missing") return { hunks: [], importsChanged: false };
	const { text } = read;
	if (text === undefined) return { hunks: named, importsChanged: true };
	return {
		hunks: named ?? [{ start: 1, end: text.split("\n").length }],
		importsChanged: lines === "unknown" || /^import\s/m.test(text),
	};
}

/**
 * Record one landed edit, once. Returns the lines to analyse: undefined means
 * the whole file.
 */
export function recordFileEdited(
	edit: FileEdited,
	recorder: EditRecorder,
): ModifiedRange[] | undefined {
	const { hunks, importsChanged } = changesOf(edit);
	recordToolResultWrite({
		...recorder,
		filePath: edit.filePath,
		kind: edit.kind,
		source: edit.source,
		hunks: hunks ?? "uncounted",
		importsChanged,
	});
	// #5812 F2: the write outdates the file's last verdict.
	noteCascadeWrite(edit.filePath, []);
	return hunks?.length ? hunks : undefined;
}
