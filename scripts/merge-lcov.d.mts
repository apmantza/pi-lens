export declare const SHARD_ARTIFACT_RE: RegExp;
export declare const SHARD_REPORT: string;
export declare class LcovError extends Error {}
export interface FileRecord {
	lines: Map<number, number>;
	functions: Map<string, { line: number; hits: number }>;
	branches: Map<string, number | null>;
}
export declare function parseLcov(
	text: string,
	label?: string,
): Map<string, FileRecord>;
export declare function mergeLcov(
	reports: Array<Map<string, FileRecord>>,
): Map<string, FileRecord>;
export declare function formatLcov(files: Map<string, FileRecord>): {
	text: string;
	lines: { found: number; hit: number };
};
export declare function readShards(
	shardsDir: string,
): Array<{ name: string; report: Map<string, FileRecord> }>;
export declare function relativizeToRoot(
	report: Map<string, FileRecord>,
	root: string,
	unmapped?: string[],
): Map<string, FileRecord>;
export declare function mergeShards(options: {
	root: string;
	shardsDir: string;
	out: string;
}): {
	shards: number;
	files: number;
	lines: { found: number; hit: number };
	unmapped: string[];
};
export declare function parseArgs(argv: string[]): {
	root: string;
	shardsDir: string;
	out: string;
};
