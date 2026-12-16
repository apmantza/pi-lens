import type { Outcome, Run } from "./git-install-smoke.mjs";

export type PostPublishPm = "npm" | "pnpm" | "bun";
export const POST_PUBLISH_PMS: readonly PostPublishPm[];
export const PUBLISHED_VERSION: RegExp;
export function listsPublishedSpec(output: string, version: string): boolean;
export function judge(version: string, facts: unknown): Outcome[];
export function collectFacts(args: {
	pm: PostPublishPm;
	version: string;
	pi: string;
	work: string;
	run?: Run;
}): Record<string, unknown>;
export function main(argv?: string[]): number;
