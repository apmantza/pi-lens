import type { Outcome, RunResult } from "./git-install-smoke.mjs";

export type Run = (
	command: string,
	args: string[],
	options?: { cwd?: string; env?: Record<string, string>; timeout?: number },
) => RunResult;

export type PostPublishPm = "npm" | "pnpm" | "bun";
export const POST_PUBLISH_PMS: readonly PostPublishPm[];
export const PUBLISHED_VERSION: RegExp;
export const REGISTRY_WAIT_TIMEOUT_MS: number;
export const REGISTRY_POLL_INTERVAL_MS: number;
export const REGISTRY_TIMEOUT_ENV: string;
export const REGISTRY_INTERVAL_ENV: string;
export function waitForRegistryVersion(args: {
	version: string;
	run: Run;
	cwd: string;
	env?: Record<string, string>;
	timeoutMs?: number;
	intervalMs?: number;
	sleep?: (ms: number) => void;
	now?: () => number;
}): {
	status: "available" | "timeout" | "error";
	polls: number;
	waitedMs: number;
	timeoutMs?: number;
	detail?: string;
};
export function defaultRun(
	command: string,
	args: string[],
	options?: { cwd?: string; env?: Record<string, string>; timeout?: number },
): RunResult;
export function listsPublishedSpec(output: string, version: string): boolean;
export function judge(version: string, facts: unknown): Outcome[];
export function collectFacts(args: {
	pm: PostPublishPm;
	version: string;
	pi: string;
	work: string;
	run?: Run;
}): Record<string, unknown>;
export function main(argv?: string[], run?: Run): number;
