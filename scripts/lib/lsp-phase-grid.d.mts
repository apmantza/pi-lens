// Types for the LSP phase grid (#5949), so the census and the gate tests can
// import it.
export type LspPhase =
	| "appears"
	| "fixToClean"
	| "repeatWriteSilent"
	| "createdModule"
	| "deletedModule"
	| "recreatedModule"
	| "outsideDependency"
	| "secondProject"
	| "confirmedClean";
/** One grid cell: runs, runs as a declared known red, or does not run. */
export type LspPhaseCell = "run" | { knownRed: string } | { exempt: string };
export type LspPhaseCells = Record<LspPhase, LspPhaseCell>;
/** #5960 r3: the nested-copy cell the smoke record shares with the nightly probe. */
export const PRISMA_NESTED: { exempt: string };
export const LSP_PHASES: readonly LspPhase[];
export const RUN: "run";
export function cellKind(cell: unknown): "run" | "knownRed" | "exempt" | null;
export function citedIssues(reason: string): number[];
export function gridPopulation<T extends { lang: string }>(fixtures: T[]): T[];
export function rowRuns(fixture: { phases?: unknown }): boolean;
export interface IssueSnapshot {
	issues: Record<string, "OPEN" | "CLOSED">;
}
export function readIssueSnapshot(file?: string): IssueSnapshot;
export function writeIssueSnapshot(
	states: Map<number, "OPEN" | "CLOSED">,
	file?: string,
): void;
export function gridCitedIssues(fixtures: unknown[]): number[];
export function gridProblems(
	fixtures: unknown[],
	snapshot: IssueSnapshot,
): string[];
