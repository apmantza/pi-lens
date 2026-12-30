// Type declarations for pre-push-targeted-tests.mjs (untyped .mjs imported
// from .ts tests, so the selection logic can be pinned down directly). #1804.

export const MAX_SELECTED_TESTS: number;

export const DIST_IMPORTS: readonly [
	{
		readonly source: "clients/lsp/server-traits.ts";
		readonly output: "dist/clients/lsp/server-traits.js";
	},
];

export function findStaleDistFiles(root: string): Array<{
	source: string;
	output: string;
	reason: "missing" | "stale" | "unreadable";
}>;

export const TREE_SCANNING_GOVERNANCE_TESTS: string[];

/** Tests-tree scanners armed on any tests/ change (#3472 recurrence, #3492). */
export const TEST_TREE_GOVERNANCE_TESTS: string[];

export function changesTestTreeFile(file: string): boolean;

/** CI-only suites (file → why it cannot run in pre-push), #3426 H3432-1. */
export const CI_ONLY_PRE_PUSH_TESTS: Record<string, string>;

/** `upstream/master` when it has commits `origin/master` lacks (#4724). */
export function resolveBaseRef(): "origin/master" | "upstream/master";

/**
 * Returns `<base>...<pushed sha>` ranges, or null for a deletion-only push.
 * `remoteTip` returns the pre-#4724 ranges, the fallback for an unresolvable
 * base.
 */
export function resolveDiffRange(
	input?: string,
	base?: string,
	options?: { remoteTip?: boolean },
): string[] | null;

/** The gate's temp root: `PI_LENS_PREPUSH_TMPDIR`, else `<PI_LENS_HOME>/prepush-tmp`, else `~/.local/share/pi-lens-prepush` (#5439, #5536). */
export function resolvePrePushTmpRoot(
	env?: NodeJS.ProcessEnv,
	pathImpl?: typeof import("node:path"),
): string;

/** Create the root and answer its kernel-real path (#5439). */
export function ensurePrePushTmpRoot(root: string): string;

export function changesProductionFile(file: string): boolean;

export function changedFiles(
	range: string,
	options?: {
		diffFilter?: string;
		noRenames?: boolean;
		cwd?: string;
		env?: NodeJS.ProcessEnv;
	},
): string[] | null;

/** Uncommitted tracked edits plus untracked, non-ignored files (#4047). */
export function worktreeChangedFiles(): string[] | null;

export function collectTestFiles(dir: string, out?: string[]): string[];

/** `changed` and `mirror` are the change's own tests, never capped (#4489). */
export type SelectionReason =
	| "changed"
	| "mirror"
	| "import"
	| "history"
	| "governance";

export interface TargetedTestSelection {
	/**
	 * When `capped`: the change's own tests, the best `MAX_SELECTED_TESTS` import
	 * matches (fewest importers first, ties by path), the armed governance
	 * registries (#3492) and the history picks (#4489).
	 */
	selected: string[];
	unmatched: string[];
	capped: boolean;
	totalBeforeCap: number;
	/** CI-only suites removed from `selected` for the local pre-push caller. */
	excludedCiOnly: string[];
	/** Tests only the history pass added (#3215 lane 3). */
	fromHistory: string[];
	/** The reason each selected test entered the final selection (#4034). */
	selectionReasons: Map<string, SelectionReason>;
}

export function selectTargetedTests(
	changed: string[],
	allTests: string[],
	options?: { includeCiOnly?: boolean; historyPicks?: string[] },
): TargetedTestSelection;

export interface PrePushRecord {
	head: string;
	base: string;
	timestamp: string;
	selected: Array<{
		file: string;
		reason: SelectionReason;
	}>;
	passed: number;
	failed: number;
	skipped: number;
	vitestExitCode: number | null;
	wallTimeMs: number;
	outcome:
		| "tests-not-started"
		| "build-only"
		| "build-failed"
		| "self-scan-failed"
		| "knip-failed"
		| "tests-complete"
		| "tests-failed"
		| "tests-lock-timeout"
		| "tests-runner-failed";
	/** Set only when the tests ran in a clean checkout of exactly this head. */
	treeBound?: true;
	/** The diff the selection came from; absent on records before #5182. */
	range?: string;
	/** On a follow-up only: the fully tested ancestor it stands on. */
	fullHead?: string;
}

export function readPrePushRecord(
	commonDir: string,
	head: string,
): PrePushRecord | null;

export function writePrePushRecord(input: {
	commonDir: string;
	head: string;
	base: string;
	at?: Date;
	selected: PrePushRecord["selected"];
	passed: number;
	failed: number;
	skipped: number;
	vitestExitCode: number | null;
	wallTimeMs: number;
	outcome?: PrePushRecord["outcome"];
	treeBound?: boolean;
	range?: string;
	fullHead?: string;
}): PrePushRecord;

export function resolveFollowUpRanges(
	input: string,
	base: string,
	commonDir: string,
):
	| { links: Map<string, { range: string; fullHead: string }>; reason?: never }
	| { links?: never; reason: string };

export function parseVitestCounts(output: string): {
	passed: number;
	failed: number;
	skipped: number;
};

export function main(): Promise<number>;
