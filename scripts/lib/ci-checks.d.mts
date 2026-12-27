export declare const BRANCH_PROTECTION_CONTEXTS: readonly string[];
export declare const CI_JOB_NAMES: Readonly<{
	CHANGED_FILES: string;
	REUSE_PR_RUN: string;
	LINT_AND_TYPECHECK: string;
	UNIT_TESTS: string;
	TLA_CHECKS: string;
}>;
export declare const TLA_SHARD_PATTERN: RegExp;
export declare function isUnitTestsJobName(name: unknown): boolean;
export declare function isUnitTestsShardJobName(name: unknown): boolean;
export declare const ADVISORY_CHECKS: Set<string>;
export declare function isNonPrCiEvent(event: unknown): boolean;
export declare const INSTALL_TEST_MACOS: string;
export declare const INSTALL_TEST_SKIPPED: string;
export declare const CAPACITY_LEGS: ReadonlySet<string>;
export declare const FINAL_CHECKS_LABEL: string;
export declare const FINAL_CHECKS: readonly string[];
export declare function finalChecksWithoutResult(
	rows: ReadonlyArray<{
		name: string;
		present?: boolean;
		status?: string | null;
		conclusion?: string | null;
	}>,
): string[];
export declare const INSTALL_MATRIX_SIBLINGS: ReadonlySet<string>;
export declare function isAdvisoryCheck(name: string): boolean;
export declare function isBlockingConclusion(
	conclusion: string | null | undefined,
): boolean;
export declare function isUncertainConclusion(
	conclusion: string | null | undefined,
): boolean;
/**
 * The aggregate a sharded job row belongs to (`"X (shard 3/5)"` -> `"X"`), or
 * null. The aggregate judges its shards for CI gate.
 */
export declare function shardAggregateName(name: unknown): string | null;
/** Names every one of whose runs came from a non-PR-CI event (#4090). */
export declare function resolveTriggerAdvisoryNames(
	checkRuns: CheckRunRecord[] | null | undefined,
): Set<string>;
/**
 * Whether a check name gates this head: required by branch protection, or not
 * advisory and not a schedule-only lane. One owner for both readers.
 */
export declare function isGatingCheckName(
	name: string,
	context?: {
		required?: Iterable<string>;
		triggerAdvisoryNames?: Set<string>;
	},
): boolean;

export interface CheckRunRecord {
	name: string;
	status?: string | null;
	conclusion?: string | null;
	startedAt?: string | null;
	started_at?: string | null;
	[key: string]: unknown;
}

export declare function resolveLatestByName<T extends CheckRunRecord>(
	checkRuns: T[] | null | undefined,
): Map<string, T>;
