import { spawn } from "node:child_process";

export interface SpawnResult {
	pid: number | undefined;
	status: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

/**
 * `spawnSync` without blocking the worker, so the cases of a
 * `describe.concurrent` that each start a CLI run side by side (#6553).
 */
export function spawnResult(
	command: string,
	args: readonly string[],
	options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout: number },
): Promise<SpawnResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			...options,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (status, signal) =>
			resolve({ pid: child.pid, status, signal, stdout, stderr }),
		);
	});
}
