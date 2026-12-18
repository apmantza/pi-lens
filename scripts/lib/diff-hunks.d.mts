// Type declarations for diff-hunks.mjs (#5894).

export interface AddedLine {
	/** The new-side line number. */
	line: number;
	/** The line without its leading `+`. */
	text: string;
}

export interface DiffHunk {
	/** The `+start` of the `@@` header. */
	newStart: number;
	/** The `+start,count` count; 1 when omitted, 0 for a deletion-only hunk. */
	newCount: number;
	added: AddedLine[];
}

export interface DiffFile {
	/** The new-side path without `b/`; `null` for `/dev/null` or a headerless hunk. */
	path: string | null;
	hunks: DiffHunk[];
}

export function readDiffFiles(diffText: string): DiffFile[];
