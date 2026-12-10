export declare function globToRegExp(glob: string): RegExp;
export declare function matchGlob(glob: string, filePath: string): boolean;
export declare function loadCoverageMap(rootDir?: string): TlaCoverageMap;
export declare function parseChangedFiles(diff?: string): string[];
export declare function parsePostImageFiles(diff?: string): string[];
export interface TlaAnchorGeometry {
	ranges: Array<{
		name: string;
		kind: "symbol" | "member" | "hook";
		lines: [number, number];
		exported: boolean;
	}>;
	admitted: Array<[number, number]>;
	code: boolean[];
}
export declare function findAnchorRanges(
	source: string,
	file?: string,
): TlaAnchorGeometry | null;
export declare function anchorsForFileChange(input: {
	path: string;
	anchorNames: readonly string[];
	pre: string | null;
	post: string | null;
	added: ReadonlyMap<number, string>;
	removed: readonly string[];
	removedLines: readonly number[];
}): string[] | null;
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
		| "unplaced"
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
	changedAnchors?: readonly string[];
	body?: string;
}): TlaCoverageVerdict[];

export declare function evaluateTlaCoverage(input: {
	map: TlaCoverageMap;
	changedFiles?: readonly string[];
	changedAnchors?: readonly string[];
	body?: string;
}): { errors: string[]; advisories: string[] };

export interface TlaCoverageMap {
	$comment?: string;
	version?: number;
	families?: string[];
	map?: Record<string, string | string[] | TlaCoverageAnchoredRow>;
	notes?: Record<string, string>;
}

export interface TlaCoverageAnchoredRow {
	families: string[];
	anchors: Record<string, string[]>;
}
