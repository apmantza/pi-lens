// Types for the (plain-JS) re-capture manifest, so TS consumers can read it.

/** One capture: the runner id, the case name, and the invocation to record. */
export interface RunnerCapture {
	runner: string;
	tool: string;
	/** Fixture case name; `real` when absent. */
	case?: string;
	workspace: string;
	file: string;
	argv: readonly string[];
	/** Why a re-capture must skip this row: its bytes are one tool version's. */
	frozen?: string;
	[key: string]: unknown;
}

/** The manifest the re-capture drives: every fixture's invocation, by runner and case. */
export const CAPTURES: readonly RunnerCapture[];

/** Where a runner's clean capture workspace lives. */
export function cleanWorkspaceFor(runner: string): string;

/** The rows a run drives, and the frozen rows it skips. */
export function selectCaptures(
	captures: readonly RunnerCapture[],
	only: readonly string[],
	includeFrozen: boolean,
): { selected: RunnerCapture[]; frozen: RunnerCapture[] };
