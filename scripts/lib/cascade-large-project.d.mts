export const LARGE_IMPORTERS: number;
export const LARGE_IMPORTER_LINES: number;
export const LARGE_WARM_DEADLINE_MS: number;
export const LARGE_SETTLE_MS: number;
export const LARGE_EDITS: { edit: "break" | "fix"; startMs: number }[];

/** The client's own words: the server is asked, or it only publishes. */
export type DiagnosticsMode = "pull" | "push-only";

/** How one language writes the large project. */
export interface LargeProject {
	/** How the server gives its diagnostics; another mode is a red row. */
	mode: DiagnosticsMode;
	/** Path of importer `n`, relative to the workspace. */
	importer: (n: number) => string;
	/** Filler line `i` of an importer. */
	line: (i: number) => string;
	/** The text of importer `n` around its filler lines. */
	source: (n: number, body: string) => string;
	/** Files every importer needs, by relative path. */
	support?: (numbers: number[]) => Record<string, string>;
}

export interface LargeEdit {
	edit: "break" | "fix";
	/** From the write to the start of the cascade. */
	startedMs: number;
	cascadeMs: number;
	state: "conclusive" | "wrong-verdict" | "inconclusive";
	detail: string;
	unlogged: string[];
	snapshot: string[];
	waits: string[];
	cut: string[];
}

export interface LargeVerdict {
	state: "concluded" | "failed";
	/** Null for a server that is not asked. */
	waitsWithoutRequest: number | null;
	requestsCutShort: number | null;
	slowestCascadeMs: number;
	detail: string;
}

export function largeProjectFiles(fx: { large?: LargeProject }): {
	files: Record<string, string>;
	neighbours: string[];
};
export function writeLargeProject(
	fx: { large?: LargeProject },
	workspace: string,
): string[];
export function importerRows(
	logText: string,
	workspace: string,
	importers: readonly string[],
): { rel: string; row: any }[];
export function requestsBehindWaits(
	rows: readonly any[],
	importers: readonly string[],
	cascadeRows?: readonly { rel: string; row: any }[],
): {
	unlogged: string[];
	snapshot: string[];
	waits: string[];
	cut: string[];
};
export function judgeLargeEdits(
	edits: LargeEdit[],
	server: {
		/** The fixture's mode. */
		expected: DiagnosticsMode;
		/** The mode of each live language server, helpers left out. */
		modes: readonly (string | undefined)[];
	},
): LargeVerdict;
export function typeHeavyModule(depth: number): string;
export function typeHeavyLine(i: number): string;
