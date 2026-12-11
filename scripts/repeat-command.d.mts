// Type declarations for repeat-command.mjs (untyped .mjs imported from .ts tests). #5944.

export function repeatRuns(options: {
	repeat: number;
	runOnce: (i: number) => { status: number | null; output: string };
	label?: string;
}): { passed: number; failed: number; lines: string[]; logs: string[] };
