export type PackageManager = "bun" | "pnpm";
export interface RunResult {
	status: number | null;
	stdout?: string;
	stderr?: string;
	error?: Error;
}
export type Run = (
	command: string,
	args: string[],
	options?: { cwd?: string; env?: Record<string, string> },
) => RunResult;
export interface Outcome {
	name: string;
	ok: boolean;
	detail: string;
}
export const GIT_INSTALL_ARGS: Record<PackageManager, string[]>;
export const PM_ENV: Record<PackageManager, Record<string, string>>;
export const BLOCKED_REPORT_ARGS: Record<PackageManager, string[]>;
export const BUN_PREPARE_RESIDUAL: string[];
export const BUN_PREPARE_CAUSE: string;
export function reportsNoBlockedScripts(
	pm: PackageManager,
	output: string,
): boolean;
export function isAdmittedPrepareFailure(
	pm: PackageManager,
	status: number | null,
	output: string,
): boolean;
export function judge(pm: PackageManager, facts: unknown): Outcome[];
export function collectFacts(args: {
	pm: PackageManager;
	repo: string;
	ref: string;
	work: string;
	run?: Run;
}): Record<string, unknown>;
export function main(argv?: string[]): number;
