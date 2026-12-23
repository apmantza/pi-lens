import type { StartRound } from "./rpc-load-check.mjs";

export const START_BUDGETS: Readonly<
	Record<string, { ms: number; peakMb: number }>
>;
export function resolvableHostPackages(packageDir: string): string[];
export function cellBudgetFailures(
	rounds: readonly StartRound[],
	platform: string,
): string[];
export function judgeInstalled(options: {
	label: string;
	packageDir: string;
	agentDir: string;
	pi: string;
	work: string;
	expectedTools?: string[];
}): Promise<string[]>;
export function runCell(options: {
	pm: string;
	pi: string;
	source: string;
	work: string;
	expectedTools?: string[];
}): Promise<string[]>;
export function resolvePi(pi: string, env?: NodeJS.ProcessEnv): string;
export function main(argv: string[]): Promise<number>;
