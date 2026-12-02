// Type declarations for scripts/test-smells/check-test-smells.mjs, in the
// same `.d.mts`-beside-`.mjs` shape as scripts/lib/knip-command.d.mts.
export function parseAddedLines(diffText: string): Map<string, Set<number>>;

export interface SmellFinding {
	file: string;
	/** 1-based, on a line the diff adds. */
	line: number;
	ruleId: string;
	message: string;
}

export interface SmellCheckOutcome {
	/** The merge-base ref (or base ref) the diff ran against. */
	base: string;
	/** `null` when the scan could not run: unavailable, never clean. */
	findings: SmellFinding[] | null;
	/** Set only on a failed scan. */
	error?: string;
	diffFiles?: number;
}

export function runSmellCheck(options: {
	cwd: string;
	base: string;
	/** Include disabled rules for precision audits. */
	auditDisabled?: boolean;
}): SmellCheckOutcome;
