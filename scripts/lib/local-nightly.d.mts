export type Layer =
	| "lsp"
	| "lsp-gate"
	| "lens-full"
	| "lsp-cascade"
	| "lsp-budgets"
	| "lsp-late-delivery"
	| "lsp-aged-answer";
export const LAYERS: readonly Layer[];
export const LINTER_LAYER: "linters";
export const TABLE_LAYERS: Readonly<Record<string, "format" | "autofix">>;
export const EXIT: Readonly<
	Record<"ok" | "red" | "notRun" | "usage" | "timeout" | "interrupted", number>
>;
export class UsageError extends Error {}
export interface Options {
	command: "run" | "stop" | "clean" | "help";
	names: string[];
	layers: Array<Layer | "linters" | "format" | "autofix">;
	/** The `--formatters` and `--autofix` asks, as given. */
	tables: Array<{ flag: string; layer: string; names: string[] }>;
	/** Linters to run alone ([] is all), or null. */
	linters: string[] | null;
	repeat: number;
	slow: number;
	cpus: number;
	memoryGb: number;
	timeoutMin: number;
	ref: string | null;
	against: string | null;
	out: string | null;
	/** The program of one server to install again, or null. */
	refresh: string | null;
}
export function parseOptions(argv: readonly string[]): Options;
export type Outcome =
	| "pass"
	| "known-defect"
	| "no-diagnostics"
	| "late"
	| "inline"
	| "covered-by-primary"
	| "fail"
	| "not-run";
export function outcomeOf(row: { state: string; noRow?: boolean }): Outcome;
export interface TalliedRow {
	key: string;
	layer: string;
	title: string;
	lang: string;
	runner: string;
	total: number;
	passed: number;
	known: number;
	failed: number;
	notRun: number;
	/** Rows whose server reports no diagnostics (#6475). */
	none: number;
	late: number;
	inline: number;
	covered?: number;
	tookMs?: number;
	detail: string;
}
export interface Tally {
	rows: TalliedRow[];
	problems: string[];
}
export function tally(
	plan: { layers: Record<string, string[]> },
	passes: readonly unknown[],
): Tally;
export function exitCodeOf(side: Tally): number;
export function rateOf(row: TalliedRow | undefined): string;
export function compare(
	a: Tally,
	b: Tally,
): Array<{
	key: string;
	kind?: "pass-to-late" | "slower";
	a: string;
	b: string;
}>;
export const SLOWER: Readonly<{ ratio: number; ms: number }>;
