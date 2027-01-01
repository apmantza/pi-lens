export interface TestRunnerRowResult {
	state: "pass" | "fail" | "skip" | "setup-failed" | "known-defect";
	lang: string;
	runner: string;
	diags: number;
	detail: string;
}

export interface TestRunnerRow {
	id: string;
	runner: string;
	test: string;
	testName: string;
	files: Record<string, string>;
	pass: string;
	fail: string;
	broken: string;
	/** A syntax error is a failed run that names the file, not a run that never was. */
	brokenFails?: boolean;
	needs?: string[];
	hide: string[];
	ownInstallOnly?: boolean;
	install?: (root: string) => string | null;
	version?: (root: string) => string | undefined;
}

/** What the client said about one run. */
export interface RunAnswer {
	runner?: string;
	passed?: number;
	failed?: number;
	error?: string;
	completed?: boolean;
	didNotRun?: boolean;
	notRun?: string;
	text?: string;
}

export const TEST_RUNNER_EVENTS: string[];

export const TEST_RUNNER_ROWS: ReadonlyArray<TestRunnerRow>;

export function hasBinary(bin: string, args?: string[]): boolean;

export function observeRun(run: {
	root: string;
	testFile: string;
}): Promise<RunAnswer>;

export function judgeRun(
	event: string,
	rowDef: {
		runner: string;
		test: string;
		testName: string;
		hide: string[];
		brokenFails?: boolean;
		ownInstallOnly?: boolean;
	},
	seen: RunAnswer,
): { kind: "ok" | "wrong"; got: string; detail: string };

export function evaluateTestRunnerRow(
	rowDef: Partial<TestRunnerRow> & { id: string; runner: string },
	deps: {
		newRoot: () => string;
		observe?: typeof observeRun;
		absent?: (rowDef: TestRunnerRow, root: string) => Promise<RunAnswer>;
		has?: typeof hasBinary;
	},
): Promise<TestRunnerRowResult[]>;
