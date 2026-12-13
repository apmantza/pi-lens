export declare function globToRegExp(glob: string): RegExp;
export declare function matchGlob(glob: string, filePath: string): boolean;
export declare function loadCoverageMap(rootDir?: string): TlaCoverageMap;
export declare function parseChangedFiles(diff?: string): string[];
export declare function parsePostImageFiles(diff?: string): string[];
export declare const MODEL_FILE: RegExp;
export declare const GATED_FAMILIES: ReadonlySet<string>;
export declare function validateCoverageMap(
	map: TlaCoverageMap,
	rootDir?: string,
): string[];
export declare function withoutDeclaredFamilies(
	text?: string,
	families?: readonly string[],
): string;
export interface TlaCoverageVerdict {
	glob: string;
	matched: string[];
	kind:
		| "unmodelled"
		| "malformed"
		| "unknown-family"
		| "satisfied"
		| "note-only"
		| "gate-unmet";
	families: string[];
	/** The advisory strings the lint prints for this row; absent for none. */
	advisories?: string[];
	/** The family names a row names that the map's `families` list does not. */
	unknown?: string[];
}

export declare function classifyTlaCoverage(input: {
	map: TlaCoverageMap;
	changedFiles?: readonly string[];
	body?: string;
}): TlaCoverageVerdict[];

export declare function evaluateTlaCoverage(input: {
	map: TlaCoverageMap;
	changedFiles?: readonly string[];
	body?: string;
}): { errors: string[]; advisories: string[] };

export interface TlaCoverageMap {
	$comment?: string;
	version?: number;
	families?: string[];
	map?: Record<string, string | string[]>;
	notes?: Record<string, string>;
	/** #3878: the retained families' 60-day sunset record. */
	sunset?: {
		startedOn: string;
		afterDays: number;
		owner: string;
		defectFindingMoves: Array<{ family: string; pr: number; date: string }>;
	};
}
