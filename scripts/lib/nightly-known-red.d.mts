// Type declarations for nightly-known-red.mjs (untyped .mjs imported from .ts
// tests). The rule lives in the .mjs; these types describe what the CLI and
// tests/scripts/nightly-known-red.test.ts read.

export declare const NIGHTLY_PLATFORMS: string[];
export declare const REASON_MIN_LENGTH: number;
export declare function baselinePath(platform: string): string;

export interface BaselineRow {
	id: string;
	file: string;
	test: string | undefined;
	issue: number | undefined;
	reason: string | undefined;
	shape: string | undefined;
	intermittent: boolean;
}

export declare function parseBaseline(
	value: unknown,
	options: { platform: string },
): { rows: BaselineRow[]; errors: string[] };

export interface NightlyFailure {
	/** `null` for an unhandled error whose origin file vitest did not name. */
	file: string | null;
	/** `null` for a file-level failure (it never loaded, a hook threw, or an unhandled error). */
	test: string | null;
	message: string;
	/** Present (true) on an unhandled error read from the shard's log. */
	unhandled?: true;
}

export interface UnhandledError {
	file: string | null;
	message: string;
}

export interface RemovableRow {
	id: string;
	issue: number | undefined;
	reason: string | undefined;
	shape: string | undefined;
	why: "passed" | "skipped" | "not-found";
}

export interface NightlyVerdict {
	platform: string;
	status: "clean" | "attention" | "refused";
	refused: string[];
	incomplete: string[];
	newFailures: NightlyFailure[];
	timedOut: NightlyFailure[];
	/** One line when the timed-out count is above the budget. */
	timeoutBudget: string[];
	removable: RemovableRow[];
	stillRed: number;
	observed: { files: number; tests: number; failed: number };
}

export declare function compareToBaseline(input: {
	platform: string;
	baseline: BaselineRow[];
	baselineErrors?: string[];
	shards: {
		name: string;
		report: unknown;
		exitCode: number | null;
		/** `null` when the shard's log is missing or has no run summary. */
		unhandledErrors: UnhandledError[] | null;
	}[];
	expectShards: number;
	minFiles?: number;
	maxTimedOut?: number;
}): NightlyVerdict;

export declare function renderReport(
	verdict: NightlyVerdict,
	options?: { runUrl?: string; limit?: number },
): string;
