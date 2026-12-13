export declare function stripAnsi(text: string): string;
export declare function stripLineTimestamps(text: string): string;
export declare function normalizeVitestOutput(text: string): string;
/** A count is `null` when the transcript does not print it. */
export interface VitestSummary {
	noTests: boolean;
	testsFailed: number | null;
	testsPassed: number | null;
	testsSkipped: number | null;
	failedTestsHeader: number | null;
	suitesFailed: number | null;
	filesFailed: number | null;
	unhandledErrors: number | null;
	failureIds: string[];
	failedFiles: string[];
}
export declare function parseVitestSummary(output: string): VitestSummary;
/** Vitest's own record of one run, read from its console transcript. */
export interface VitestRunRecord {
	/** The total on the `Test Files` line. */
	files: number;
	failedFiles: number;
	failedTests: number;
	/** The `Failed Suites N` banner, 0 when there is none. */
	suites: number;
	/** The `Errors N` line, 0 when there is none. */
	errors: number;
	/** One per suite the section printed; `file` null for a name not read. */
	failedSuites: {
		file: string | null;
		suite: string | null;
		message: string;
	}[];
	/** As printed; `file` is the origin vitest names, or null. */
	unhandledErrors: { file: string | null; message: string }[];
}
/** `null` unless the transcript ends in a whole run summary. */
export declare function parseVitestRunRecord(
	output: string,
): VitestRunRecord | null;
