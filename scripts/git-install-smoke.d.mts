export type PackageManager = "npm" | "bun" | "pnpm";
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
export const BLOCKED_REPORT_ARGS: Partial<Record<PackageManager, string[]>>;
export const RPC_LOAD_CHECK: string;
export const PNPM_12_PIN: string;
export function reportsNoBlockedScripts(
	pm: PackageManager,
	output: string,
): boolean;
export function judge(pm: PackageManager, facts: unknown): Outcome[];
export function collectFacts(args: {
	pm: PackageManager;
	pmVersion?: string;
	repo: string;
	ref: string;
	work: string;
	pi?: string;
	acceptMissingBuild?: boolean;
	run?: Run;
}): Record<string, unknown>;
export function main(argv?: string[]): number;
