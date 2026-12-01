import type { ExecVitest } from "./ci-shuffle-changed-tests.mjs";

export declare const BUDGET_MS: number;
export type ChangedRanges = Array<[number, number]>;
export interface CoverageTests {
	tests: string[];
	byReason: { changed: number; mirror: number; import: number };
	capped: boolean;
	/** CI-only suites the pre-push selector removed that matched a source. */
	ciOnlyLeftOut?: string[];
}
export interface DiffCoverageResult {
	files: Array<{ file: string; covered: number; uncovered: number[] }>;
	unmeasured: Array<{ file: string; reason: string }>;
	covered: number;
	executable: number;
}
export declare function parseArgs(argv: string[]): {
	base: string | null;
	head: string | null;
};
export declare function selectCoverageTests(
	changed: string[],
	allTests: string[],
	select?: (
		changed: string[],
		allTests: string[],
	) => {
		selected: string[];
		selectionReasons: Map<string, string>;
		capped: boolean;
		excludedCiOnly?: string[];
	},
): CoverageTests;
export declare function coverageIncludeFor(
	file: string,
	exists?: (file: string) => boolean,
): string | null;
export declare function formatLineRanges(lines: number[]): string;
export declare function intersectDiffCoverage(input: {
	sources: string[];
	rangesByFile: Map<string, ChangedRanges>;
	coverage: Record<string, object> | null;
	root: string;
	unmeasured?: Map<string, string>;
}): DiffCoverageResult;
export declare function renderReport(
	result: DiffCoverageResult,
	context: { tests: CoverageTests; vitestStatus: number | null },
): string[];
export declare function readAddedRanges(
	files: string[],
	refs: { base: string; head: string; cwd?: string },
	git?: (args: string[], options: Record<string, unknown>) => string,
): Map<string, ChangedRanges>;
export declare function run(
	argv: string[],
	io?: {
		env?: NodeJS.ProcessEnv;
		cwd?: string;
		diff?: (range: string) => string[] | null;
		ranges?: (
			files: string[],
			refs: { base: string; head: string; cwd?: string },
		) => Map<string, ChangedRanges>;
		allTests?: () => string[];
		select?: Parameters<typeof selectCoverageTests>[2];
		exec?: ExecVitest;
		readCoverage?: (directory: string) => Record<string, object> | null;
		exists?: (file: string) => boolean;
		now?: () => number;
		log?: (line: string) => void;
	},
): number;
