export interface ChangedFile {
	path: string;
	status: "added" | "modified" | "deleted";
	added: number;
	removed: number;
}
export interface RunSummary {
	summary: string;
	failing: { file: string; tests: number; titles: string[] }[];
}
export interface FoldCandidate {
	number: string;
	relation: string;
}
export declare function parseArgs(argv: string[]): {
	base: string;
	tests: string[];
	fold: string | null;
	foldNone: boolean;
	docs: boolean;
};
export declare function parseChangedList(
	nameStatus: string,
	numstat: string,
): ChangedFile[];
export declare function renderOutline(files: ChangedFile[]): string;
export declare function summarizeRun(json: unknown, root: string): RunSummary;
export declare function parseFoldCandidates(text: string): FoldCandidate[];
export declare function buildSections(input: {
	files: ChangedFile[];
	added: Map<string, string>;
	runs: RunSummary[];
	runNames: string[];
	fold: FoldCandidate[] | "none" | null;
	testsStub: string;
	notesStub: string;
	docs: boolean;
	/** The refused `TLA+ unaffected:` stubs, one per unmet coverage-map row. */
	tlaLines: string[];
}): { body: string; notes: string[] };
export declare function run(
	argv: string[],
	io?: {
		git?: (
			args: string[],
			options?: { cwd?: string; encoding?: string; maxBuffer?: number },
		) => string | Buffer;
		readFile?: (path: string) => string;
		/** The checked-in coverage map; defaults to `loadCoverageMap(cwd)`. */
		readMap?: () => unknown;
		cwd?: string;
		out?: (text: string) => void;
		err?: (text: string) => void;
	},
): number;
