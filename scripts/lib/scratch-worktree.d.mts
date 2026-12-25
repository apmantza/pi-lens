export class Interrupted extends Error {}
export function buildTree(
	run: ReturnType<typeof createGroupRunner>["run"],
	options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{
	status: number | null;
	signal: NodeJS.Signals | null;
	output: string;
	timedOut: boolean;
}>;
export function removeScratch(directory: string, tool: string): void;
export function removeWorktree(
	cwd: string,
	worktree: string,
	tool: string,
): void;
export function materializeTree(options: {
	cwd: string;
	worktree: string;
	sha: string;
	tarFile: string;
	ref: string;
	tool: string;
	label: string;
}): "worktree" | "archive";
export function reapStaleRuns(
	cwd: string,
	prefix: string,
	treeName: string,
	tool: string,
): void;
export function createGroupRunner(): {
	interrupted(): number;
	dispose(): void;
	run(
		command: string,
		args: string[],
		options?: {
			cwd?: string;
			env?: NodeJS.ProcessEnv;
			timeoutMs?: number;
		},
	): Promise<{
		status: number | null;
		signal: NodeJS.Signals | null;
		output: string;
		timedOut: boolean;
	}>;
};
