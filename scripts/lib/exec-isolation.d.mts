export declare function readLockedToolVersion(args: {
	root: string;
	packageName: string;
}): string;

export declare function createIsolatedExecPrefix(): string;

export declare function execRunnerOf(
	runnerCli: string | undefined,
): "npm" | "bun" | null;

export declare function buildIsolatedExecInvocation(args: {
	runnerCli: string | undefined;
	execPrefix: string;
	cwd: string;
	packageSpec: string;
	execArgv: string[];
}): {
	command: string;
	argv: string[];
	options: { cwd: string; stdio: "inherit" };
};
