export const GATE_DEADLINE_MS: number;
export interface GateJob {
	name: string;
	status: string;
	conclusion: string | null;
}
export interface GateVerdict {
	block: string[];
	wait: string[];
	notMeasured: string[];
}
export function judgeInstallJobs(
	jobs: readonly GateJob[],
	readUntested: (job: GateJob) => string | null,
	atDeadline?: boolean,
): GateVerdict;
export function runGate(options: {
	repository: string;
	runId: string;
	gh?: (args: string[]) => string;
	readUntested?: (job: GateJob) => string | null;
	sleep?: (ms: number) => Promise<unknown>;
	now?: () => number;
	log?: (line: string) => void;
}): Promise<number>;
export function readFromCiVerdict(
	repository: string,
	read?: (
		repository: string,
		row: Record<string, unknown>,
	) => { untested: string | null },
): (job: Record<string, unknown>) => string | null;
