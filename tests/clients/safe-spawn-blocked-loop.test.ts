// flake-shape: real-process-spawn — the defect is the order in which libuv hands over a real child's `exit` and its pipe's `data`; a fake child emits them in whatever order the test chose
/**
 * #6621: `safeSpawnAsync` answered `status 0` with empty stdout, and no flag,
 * while the child's output was still unread in the pipe. The commit gate then
 * judged a file as empty (tests/index-5553-staged-delta-gate.test.ts, lost in
 * 5 of 192 loaded runs).
 *
 * Two event-loop blocks force the order, about 1.3 s: both children exit while
 * an I/O callback runs, so Node reaps them and emits the second child's `exit`
 * before its `data`; then the first call's continuation blocks past the 100 ms
 * grace, before the next poll. POSIX only (`sh`, SIGCHLD);
 * safe-spawn-exit-idle-wait.test.ts holds the same order on every OS.
 */
import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { safeSpawnAsync } from "../../clients/safe-spawn.js";

const block = (ms: number): void => {
	const end = performance.now() + ms;
	while (performance.now() < end);
};

describe("safeSpawnAsync with a blocked event loop (#6621)", () => {
	it.skipIf(process.platform === "win32")(
		"keeps the output of a finished command when the loop was blocked past the grace",
		async () => {
			const run = (script: string) =>
				safeSpawnAsync("sh", ["-c", script], { timeout: 20_000, input: "" });
			// macOS awaits before the first spawn of a process. After this one,
			// both children below are spawned by the time `run` returns.
			await run(":");
			const first = run("sleep 0.2; echo x").then(() => block(200));
			const second = run("sleep 0.7; echo y");
			fs.stat("/", () => block(700));
			block(400);

			const [, result] = await Promise.all([first, second]);

			expect(result).toMatchObject({ status: 0, stdout: "y\n" });
		},
		30_000,
	);
});
