export interface Win32Gate {
	file: string;
	line: number;
}

export interface WindowsLaneAdmission {
	file: string;
	reason: string;
}

export declare const WINDOWS_LANE_ADMISSIONS: readonly WindowsLaneAdmission[];
export declare const WINDOWS_PR_EXTRA_FILE_CAP: number;

/** Per-fork cap on remembered vanished paths; see the TypeScript seam's twin
 *  in tests/support/sweep-kit.ts for why it is bounded. */
export declare const VANISHED_PATH_RECORD_CAP: number;
/** Tolerant read for a path this module's own walk produced (#3082); warns
 *  once per distinct path and returns undefined when the file has vanished. */
export declare function readWalkedFile(absolute: string): string | undefined;
/** Test seam: the cap is only observable through many recorded paths. */
export declare function recordedVanishedPathCount(): number;
export declare function findWin32Gates(cwd?: string): Win32Gate[];
export declare function getWin32GateFiles(cwd?: string): string[];
export declare function getWin32LaneFiles(cwd?: string): string[];

export interface GitNameStatusEntry {
	status: string;
	file: string;
	oldFile?: string;
}
export interface ChangedTestEntry {
	file: string;
	kind: "added" | "changed";
	status: string;
	reason?: string;
}
export interface PrSelectionMetadata {
	cap: number;
	subset: string[];
	added: ChangedTestEntry[];
	changed: ChangedTestEntry[];
	deleted: string[];
	excluded: Array<ChangedTestEntry & { reason: string }>;
	notRun: Array<ChangedTestEntry & { reason: string }>;
	selected: ChangedTestEntry[];
}

export declare function parseGitNameStatus(
	output: string,
): GitNameStatusEntry[];
export interface LaneMetadataOverride {
	lspSpawnHeavy: Set<string> | string[];
	integration: Set<string> | string[];
	realHarness: Set<string> | string[];
	knownRed?: Set<string> | string[];
}
export declare function classifyChangedTestFile(
	root: string,
	file: string,
	laneMetadata?: LaneMetadataOverride,
): { category: string; reason: string } | undefined;
export declare function planChangedTestSelection(input: {
	root: string;
	changes: GitNameStatusEntry[];
	baseFiles?: string[];
	cap?: number;
	laneMetadata?: LaneMetadataOverride;
}): { runFiles: string[]; metadata: PrSelectionMetadata };
export declare function formatPrSelectionSummary(
	metadata: PrSelectionMetadata,
): string[];
export declare function main(
	argv?: string[],
	root?: string,
	io?: { log: (line: string) => void; error: (line: string) => void },
	deps?: { git?: (args: string[], options: { cwd: string }) => string },
): number;
