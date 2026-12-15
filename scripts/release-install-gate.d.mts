export const REQUIRED_INSTALL_CHECKS: readonly string[];
export function judgeInstallChecks(
	checkRuns: Array<{
		name: string;
		status?: string;
		conclusion?: string | null;
		started_at?: string;
	}>,
	opts: { final: boolean },
	required?: readonly string[],
): { verdict: "pass" | "wait" | "fail"; lines: string[] };
export function main(
	argv?: string[],
	deps?: {
		fetchRuns?: (
			repo: string,
			sha: string,
		) => Promise<{ check_runs?: unknown[] } | undefined>;
		now?: () => number;
		sleep?: (ms: number) => Promise<void>;
		log?: (line: string) => void;
	},
): Promise<number>;
