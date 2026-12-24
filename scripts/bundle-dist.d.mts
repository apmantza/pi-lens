export declare function buildEsbuildExecInvocation(args: {
	runnerCli: string | undefined;
	execPrefix: string;
}): {
	command: string;
	argv: string[];
	options: { cwd: string; stdio: "inherit" };
};

export declare function main(): void;

/** #3219: `[output path under dist/, tsc input]` for every split entry. */
export declare const SPLIT_ENTRIES: ReadonlyArray<readonly [string, string]>;

/** #6480: the runtime host packages installed under `dir`. */
export declare function installedHostPackages(dir?: string): string[];

export declare function buildSplitEsbuildExecInvocation(args: {
	runnerCli: string | undefined;
	execPrefix: string;
	inline?: string[];
}): {
	command: string;
	argv: string[];
	options: { cwd: string; stdio: "inherit" };
};

/** #6473: host package name to the shim that reads the entry's copy of it. */
export declare const HOST_MODULE_SHIMS: Readonly<Record<string, string>>;

export declare function escapeNonAscii(code: string): string;
