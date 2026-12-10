import type { TlaCoverageMap } from "./lib/tla-coverage.mjs";
export interface DriftPr {
	number: number;
	merged_at: string | null;
	updated_at: string;
	base: { ref: string };
}
export function driftForFiles(
	map: TlaCoverageMap,
	files: string[],
): Array<[string, string[]]>;
export function collectDrift(input: {
	map: TlaCoverageMap;
	since: string;
	until: string;
	listPage: (page: number) => DriftPr[];
	filesForPr: (number: number) => string[];
}): string[];
export function run(env?: NodeJS.ProcessEnv): string;
export const REPORT_JOB: string;
export function sunsetDue(map: { sunset?: unknown }, today: Date): string[];
export function runSunset(env?: NodeJS.ProcessEnv, today?: Date): number;
export function main(
	argv: string[],
	env?: NodeJS.ProcessEnv,
	today?: Date,
): number;
