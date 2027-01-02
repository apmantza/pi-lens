/**
 * Claude Code's account of an edit, turned into the plain data
 * `clients/file-edited.ts` records (#6776, #4938). The payload's
 * `tool_response` is undocumented for `Edit`, so its patch is used only when it
 * adds up (captured from Claude Code 2.1.358); any other answer is "unknown".
 */
import { diffTouchesImports, type FileEdited } from "../file-edited.js";
import { rangesOfLines } from "../line-alignment.js";

/** What the after-edit hook forwards of the edit its payload tells of (#6776). */
export interface HookEdit {
	/** The payload's `tool_name`. */
	tool: string;
	/** The payload's `tool_use_id`: one per edit, however many hooks report it. */
	id?: string | undefined;
	/** An `Edit`'s `structuredPatch`, as sent. The server judges it. */
	patch?: unknown;
}

const isLine = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * The changed lines of one patch hunk, numbered as pi's own diff numbers them:
 * an added line by its place in the new file, a removed one by its place in the
 * old. Undefined when the hunk's counts and its lines disagree.
 */
function changedLines(hunk: unknown): number[] | undefined {
	const { oldStart, oldLines, newStart, newLines, lines } = (hunk ??
		{}) as Record<string, unknown>;
	if (!isLine(oldStart) || !isLine(newStart) || !Array.isArray(lines))
		return undefined;
	const changed: number[] = [];
	let before = oldStart;
	let after = newStart;
	for (const line of lines) {
		const sign = typeof line === "string" ? line[0] : undefined;
		if (sign === "+") changed.push(after++);
		else if (sign === "-") changed.push(before++);
		else if (sign === " ") {
			before += 1;
			after += 1;
		} else if (sign !== "\\") return undefined; // "\ No newline at end of file"
	}
	return before - oldStart === oldLines && after - newStart === newLines
		? changed
		: undefined;
}

/** The edit one hook event tells of. Its fields come from another process. */
export function readHookEdit({
	tool,
	patch,
}: HookEdit): Omit<FileEdited, "filePath"> {
	if (tool === "Write")
		return { kind: "write", source: "agent-write", lines: "whole" };
	const source =
		tool === "Edit" ? "agent-edit" : (`agent-tool:${tool}` as const);
	const hunks = Array.isArray(patch) ? patch.map(changedLines) : [];
	const lines = hunks.flatMap((hunk) => hunk ?? []);
	if (lines.length === 0 || hunks.includes(undefined))
		return { kind: "edit", source, lines: "unknown" };
	return {
		kind: "edit",
		source,
		lines: rangesOfLines(lines),
		importsChanged: diffTouchesImports(
			(patch as { lines: string[] }[]).flatMap((hunk) => hunk.lines).join("\n"),
		),
	};
}
