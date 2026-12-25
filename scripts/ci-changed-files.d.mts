export declare const PR_FILES_API_CAP: number;
export declare const PR_SMOKE_PATHS: string[];
export declare const HOT_PATH_PATHS: string[];
export declare const INSTALL_PATHS: string[];
export declare const POSIX_PROCESS_PATHS: string[];
export declare const MACOS_PATHS: string[];
export declare const TRUST_LABEL: string;
export declare const TRUST_BOUNDARY_PATHS: string[];
export declare function classifyChangedFiles(
	paths: string[],
	options?: {
		labels?: readonly string[];
		costTables?: { base: string; head: string };
	},
): {
	code: boolean;
	formal: boolean;
	formalDirs: string;
	smoke: boolean;
	hotpath: boolean;
	install: boolean;
	posix: boolean;
	trust: boolean;
	macos: boolean;
	reason: string;
};
export declare function pathsFromPrFiles(
	files: Array<{ filename: string; previous_filename?: string }>,
): string[];
export declare function ghPrFiles(
	repo: string,
	pr: string,
	exec?: (
		file: string,
		args: string[],
		options: { encoding: string; timeout: number; maxBuffer: number },
	) => string,
): string[];
export declare function gitCostTables(
	exec?: (
		file: string,
		args: string[],
		options: { encoding: string; timeout: number; maxBuffer: number },
	) => string,
): { base: string; head: string };
export declare function parseArgs(argv: string[]): {
	event: string;
	repo: string | null;
	pr: string | null;
	labels: string[];
	before: string | null;
	after: string | null;
};
export declare function gitPushFiles(
	before: string,
	after: string,
	exec?: (
		file: string,
		args: string[],
		options: { encoding: string; timeout: number; maxBuffer: number },
	) => string,
): string[];
export declare function run(
	argv: string[],
	io?: {
		env?: NodeJS.ProcessEnv;
		fetchFiles?: (repo: string, pr: string) => string[];
		fetchPushFiles?: (before: string, after: string) => string[];
		fetchCostTables?: () => { base: string; head: string };
		log?: (line: string) => void;
	},
): number;
