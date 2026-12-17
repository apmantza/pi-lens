export const EXIT: { OK: 0; TOOL: 1; FINDING: 2 };
export type Verdict =
	| "failed"
	| "red_at_head"
	| "compile_only"
	| "still_passes";
export type Survivor = {
	file: string;
	line: number | null;
	status: string;
	mutator: string | null;
	original: string | null;
	replacement: string | null;
};
/** What a mutate run left out: a sample, a cap, an unrecognized field. */
export type Limit = { label: string; items?: string[] };
export function isTestFile(path: string): boolean;
export function parseNameStatus(
	text: string,
): { status: "A" | "M" | "D" | "T"; path: string }[];
export function classifyChanges(rows: { status: string; path: string }[]): {
	tests: string[];
	sources: { status: string; path: string }[];
};
export function verdictOf(entry: {
	status?: string;
	message?: string;
	assertionResults?: {
		status: string;
		fullName: string;
		failureMessages?: string[];
	}[];
}): {
	verdict: Verdict;
	passed: number;
	failed: number;
	failedNames?: string[];
	passedNames?: string[];
	/** Titles more than one case bears; HEAD cannot confirm them. */
	repeatedNames?: string[];
	firstFailure?: string;
	detail?: string;
};
export function survivorsOf(report: {
	files?: Record<string, { mutants?: Record<string, unknown>[] }>;
}): Survivor[];
export function summarizeMutation(
	driverStatus: number | null,
	report: Record<string, unknown> | undefined,
): {
	status: string;
	reason?: string;
	limits?: Limit[];
	survivors: Survivor[];
};
export function caveatsOf(report: {
	revert?: { status: string; tests?: { accepted?: string }[] };
	mutate?: { status: string; limits?: Limit[] };
}): string[];
export function applyControl<
	Revert extends { tests: { file: string; verdict: string }[] },
>(
	revert: Revert,
	control: { entries?: Record<string, unknown>; failure?: string },
): Revert;
export function decideExit(report: {
	pr?: { judged: boolean };
	revert?: { status: string; tests?: { verdict: string; accepted?: string }[] };
	mutate?: { status: string };
}): 0 | 1 | 2;
export type ProofVerdict = {
	verdict:
		| "clean"
		| "not_clean"
		| "not_judged"
		| "inconclusive"
		| "red"
		| "tool_failure";
	cause: string;
	schema: 1;
	exit: number;
	judged: boolean;
	via: string;
	source: string;
	revert: string | null;
	mutate: string | null;
	counts: {
		failed: number;
		still_passes: number;
		red_at_head: number;
		compile_only: number;
		accepted: number;
	};
};
export function proofVerdict(report: {
	outcome: number;
	pr?: { judged: boolean; via?: string; source?: string };
	revert?: { status: string; tests?: { verdict: string; accepted?: string }[] };
	mutate?: { status: string; limits?: Limit[] };
}): ProofVerdict;
export function main(argv?: string[]): Promise<number>;
