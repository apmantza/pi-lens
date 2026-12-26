import type { ShardJob } from "./check-shard-verdict.mjs";

export declare const TESTED_COMMIT_STEP: string;
export declare const REUSED_RUN_STEP: string;
export declare function reusedRunId(jobs: readonly ShardJob[]): string | null;
export declare function findReusableRun(args: {
	sha: string;
	repository: string;
	token?: string;
	fetchImpl?: typeof fetch;
}): Promise<{ run: { id: number; html_url: string } | null; reason: string }>;
export declare function main(
	env: Record<string, string | undefined>,
	fetchImpl?: typeof fetch,
): Promise<void>;
export declare function checkNewest(
	env: Record<string, string | undefined>,
	fetchImpl?: typeof fetch,
): Promise<void>;
