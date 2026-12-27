// Type declarations for skip-census.mjs (untyped .mjs imported from .ts
// tests). The rule lives in the .mjs; these types describe what the CLI and
// `tests/scripts/check-skip-census.test.ts` read.
export const CENSUS_SCHEMA: number;
export const SKIP_CENSUS_LANES: readonly string[];
export const MIN_REASON_LENGTH: number;
export class SkipCensusError extends Error {}
export interface CensusRow {
	file: string;
	title: string;
	lane: string;
	reason: string;
}
export interface SkippedTest {
	file: string;
	title: string;
	status: string;
}
export interface ReportAssertion {
	title: string;
	status: string;
}
export interface ReportRead {
	error?: string;
	files?: Map<string, ReportAssertion[]>;
	assertions?: number;
	skipped?: SkippedTest[];
}
export interface ScopedReport {
	error?: string;
	files?: Map<string, Map<string, string>>;
	assertions?: number;
	executed?: number;
	skipped?: SkippedTest[];
}
export interface Verdict {
	lane: string;
	label: string;
	findings: string[];
	unlisted: string[];
	stale: string[];
	skippedCount: number;
	fileCount: number;
	censusRows: number;
}
export function testTitle(assertion: unknown): string;
export function parseCensus(value: unknown): {
	rows: CensusRow[];
	errors: string[];
};
export function readReport(
	report: unknown,
	options?: { root?: string },
): ReportRead;
export function scopeReport(
	parsed: ReportRead,
	subset?: Iterable<string> | null,
): ScopedReport;
export function judgeReport(options: {
	report: unknown;
	lane: string;
	census: CensusRow[];
	label?: string;
	censusErrors?: string[];
	root?: string;
	scopeFiles?: Iterable<string> | null;
}): Verdict;
export function formatSummary(
	verdict: Verdict,
	options: { clean: boolean },
): string;
