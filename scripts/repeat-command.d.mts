// Type declarations for repeat-command.mjs (untyped .mjs imported from .ts tests). #5944.

export interface RunResult {
	status: number | null;
	output: string;
	error?: unknown;
	timedOut?: boolean;
}

export function repeatRuns(options: {
	repeat: number;
	runOnce: (i: number) => RunResult | Promise<RunResult>;
	label?: string;
}): Promise<{
	passed: number;
	failed: number;
	lines: string[];
	logs: string[];
}>;

export function runCommand(options: {
	command: string[];
	logPath: string;
	timeoutMs: number;
}): Promise<RunResult>;
