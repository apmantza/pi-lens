// flake-shape: real-process-spawn — the hung-run case (#6561) kills a real child and its real grandchild; no double proves that the tree dies and the log stays.
// #5944 (from #5970): `windows-repeat-probe.yml` repeats a Vitest file to
// measure a flake's rate. Its inline bash loop ran under `bash -e`, so the
// first failing run ended the step: the remaining runs never happened and the
// summary with the counts was never written. `scripts/repeat-command.mjs` owns
// the loop now; these cases judge it through its exported seam, with the
// command replaced by a function. The hung-run case (#6561) spawns real Node
// processes: only a real tree shows that the kill reaches a grandchild.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { repeatRuns, runCommand } from "../../scripts/repeat-command.mjs";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { HANG_SOURCE } from "../support/hang-child.mjs";

const SCRIPT = fileURLToPath(
	new URL("../../scripts/repeat-command.mjs", import.meta.url),
);

function scripted(statuses: Array<number | null>) {
	const calls: number[] = [];
	return {
		calls,
		runOnce(i: number) {
			calls.push(i);
			return { status: statuses[i - 1] };
		},
	};
}

describe("repeat-command runs every repeat and counts all of them (#5944)", () => {
	// Recurrence: the probe stopped at the first red run and printed no count.
	it("keeps running after a failing run and reports every run", async () => {
		const run = scripted([0, 1, 0, 0, 1]);
		const result = await repeatRuns({
			repeat: 5,
			runOnce: run.runOnce,
			label: "f",
		});
		expect(run.calls).toEqual([1, 2, 3, 4, 5]);
		expect(result.passed).toBe(3);
		expect(result.failed).toBe(2);
		expect(result.lines).toEqual([
			"run 1/5: PASS",
			"run 2/5: FAIL (exit 1)",
			"run 3/5: PASS",
			"run 4/5: PASS",
			"run 5/5: FAIL (exit 1)",
			"f: passed=3 failed=2 of 5",
		]);
	});

	// Recurrence: a signal death or a spawn failure reads `status: null`; it
	// must count as a failure, never as a pass.
	it("counts a run killed by a signal as a failure", async () => {
		const result = await repeatRuns({
			repeat: 2,
			runOnce: scripted([null, 0]).runOnce,
		});
		expect(result.failed).toBe(1);
		expect(result.lines[0]).toBe("run 1/2: FAIL (exit null)");
	});

	// Recurrence: a capture limit once produced an error beside status zero; a
	// run with an error is not a successful probe result.
	it("counts a zero-status run with a spawn error as a failure", async () => {
		const result = await repeatRuns({
			repeat: 2,
			runOnce: (i) =>
				i === 1 ? { status: 0, error: new Error("ENOBUFS") } : { status: 0 },
		});
		expect(result.passed).toBe(1);
		expect(result.failed).toBe(1);
		expect(result.lines[0]).toBe("run 1/2: FAIL (exit 0)");
	});

	it("reports no failure when every run passes", async () => {
		const result = await repeatRuns({
			repeat: 3,
			runOnce: scripted([0, 0, 0]).runOnce,
			label: "g",
		});
		expect(result.failed).toBe(0);
		expect(result.lines.at(-1)).toBe("g: passed=3 failed=0 of 3");
	});
});

describe("repeat-command ends a run that does not end (#6561)", () => {
	// Recurrence: run 51691290681 hung in repeat 1 for 2 h 49 min and left no
	// log; a kill of the direct child alone leaves its workers running.
	it("fails the run, keeps its output, kills the tree and stops", async () => {
		const env = setupTestEnvironment("pi-lens-repeat-hang-");
		let pid = 0;
		try {
			const script = path.join(env.tmpDir, "hang.cjs");
			const pidFile = path.join(env.tmpDir, "grandchild.pid");
			fs.writeFileSync(
				script,
				`const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "${HANG_SOURCE}"], { stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
console.log("started");
${HANG_SOURCE}
`,
			);
			const logPath = path.join(env.tmpDir, "run-1.log");
			const runs: number[] = [];
			const result = await repeatRuns({
				repeat: 3,
				runOnce(i: number) {
					runs.push(i);
					return runCommand({
						command: [process.execPath, script],
						logPath,
						timeoutMs: 3_000,
					});
				},
			});
			expect(runs).toEqual([1]);
			expect(result.failed).toBe(1);
			expect(result.lines.slice(0, 2)).toEqual([
				"run 1/3: FAIL (no end within the limit)",
				"stopped after run 1: a hung run ends the repeats",
			]);
			expect(fs.readFileSync(logPath, "utf8")).toMatch(/^started\n/);
			pid = Number(fs.readFileSync(pidFile, "utf8"));
			await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
		} finally {
			// A red run must not leave the grandchild behind.
			if (pid && alive(pid)) process.kill(pid, "SIGKILL");
			removeTempDirSync(env.tmpDir);
		}
	}, 30_000);
});

describe("repeat-command stops what it started (#6561)", () => {
	// Recurrence: the command leads its own group, so Ctrl-C ended the script
	// and left the command running with no limit.
	it.skipIf(process.platform === "win32")(
		"kills the command when it is interrupted",
		async () => {
			const env = setupTestEnvironment("pi-lens-repeat-stop-");
			const logPath = path.join(env.tmpDir, "run-1.log");
			const pidOf = () =>
				fs.existsSync(logPath) ? Number(fs.readFileSync(logPath, "utf8")) : 0;
			const cli = spawn(
				process.execPath,
				[
					SCRIPT,
					"--repeat=1",
					"--log-dir=" + env.tmpDir,
					"--",
					process.execPath,
					"-e",
					`console.log(process.pid); ${HANG_SOURCE}`,
				],
				{ stdio: "ignore" },
			);
			try {
				await expect.poll(pidOf, { timeout: 10_000 }).toBeGreaterThan(0);
				cli.kill("SIGINT");
				await expect
					.poll(() => alive(pidOf()), { timeout: 10_000 })
					.toBe(false);
			} finally {
				cli.kill("SIGKILL");
				const pid = pidOf();
				if (pid && alive(pid)) process.kill(pid, "SIGKILL");
				removeTempDirSync(env.tmpDir);
			}
		},
		30_000,
	);

	it("records a command that cannot start as a failed run", async () => {
		const env = setupTestEnvironment("pi-lens-repeat-enoent-");
		try {
			const logPath = path.join(env.tmpDir, "run-1.log");
			const run = await runCommand({
				command: [path.join(env.tmpDir, "absent")],
				logPath,
				timeoutMs: 10_000,
			});
			expect(run.error).toBeDefined();
			expect(fs.readFileSync(logPath, "utf8")).toContain("ENOENT");
		} finally {
			removeTempDirSync(env.tmpDir);
		}
	});
});

// Recurrence: a mistyped limit reads as NaN, and a timer fires at once for NaN
// or a delay past 2^31 ms, so every run would be reported as hung.
describe("repeat-command refuses a limit it cannot use (#6561)", () => {
	it.each(["abc", "Infinity", "36000"])(
		"refuses %s",
		(limit) => {
			const env = setupTestEnvironment("pi-lens-repeat-usage-");
			try {
				const run = spawnSync(
					process.execPath,
					[
						SCRIPT,
						"--repeat=1",
						"--log-dir=" + env.tmpDir,
						"--run-timeout-minutes=" + limit,
						"--",
						process.execPath,
						"-e",
						"",
					],
					{ encoding: "utf8", timeout: 20_000 },
				);
				expect(run.status).toBe(2);
				expect(fs.readdirSync(env.tmpDir)).not.toContain("run-1.log");
			} finally {
				removeTempDirSync(env.tmpDir);
			}
		},
		30_000,
	);
});

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
