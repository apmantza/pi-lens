// Type declarations for tool-smoke-windows-rows.mjs (untyped .mjs imported from .ts tests). #5944.

export const ROWS_FILE: string;

export interface WindowsRowList {
	included?: Record<string, Record<string, string>>;
	excluded?: Record<string, Record<string, string>>;
}

export function layerRows(): Record<
	"lsp" | "tool" | "format" | "lens-full",
	string[]
>;

export function windowsRows(
	list: WindowsRowList,
	rows?: Record<string, string[]>,
): { selected: Record<string, string[]>; problems: string[] };
