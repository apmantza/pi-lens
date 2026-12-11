// #5944 (from #5970): `windows-repeat-probe.yml` repeats a Vitest file to
// measure a flake's rate. Its inline bash loop ran under `bash -e`, so the
// first failing run ended the step: the remaining runs never happened and the
// summary with the counts was never written. `scripts/repeat-command.mjs` owns
// the loop now; these cases judge it through its exported seam, with the
// command replaced by a function (no process is spawned here).
import { describe, expect, it } from "vitest";
import { repeatRuns } from "../../scripts/repeat-command.mjs";

function scripted(statuses: Array<number | null>) {
	const calls: number[] = [];
	return {
		calls,
		runOnce(i: number) {
			calls.push(i);
			return { status: statuses[i - 1], output: `log of run ${i}` };
		},
	};
}

describe("repeat-command runs every repeat and counts all of them (#5944)", () => {
	// Recurrence: the probe stopped at the first red run and printed no count.
	it("keeps running after a failing run and reports every run", () => {
		const run = scripted([0, 1, 0, 0, 1]);
		const result = repeatRuns({ repeat: 5, runOnce: run.runOnce, label: "f" });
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
		expect(result.logs).toHaveLength(5);
	});

	// Recurrence: a signal death or a spawn failure reads `status: null`; it
	// must count as a failure, never as a pass.
	it("counts a run killed by a signal as a failure", () => {
		const result = repeatRuns({
			repeat: 2,
			runOnce: scripted([null, 0]).runOnce,
		});
		expect(result.failed).toBe(1);
		expect(result.lines[0]).toBe("run 1/2: FAIL (exit null)");
	});

	// Recurrence: maxBuffer can produce an error while the child reports status
	// zero; that interrupted capture is not a successful probe result.
	it("counts a zero-status run with a spawn error as a failure", () => {
		const result = repeatRuns({
			repeat: 2,
			runOnce: (i) =>
				i === 1
					? { status: 0, error: new Error("ENOBUFS"), output: "truncated" }
					: { status: 0, output: "ok" },
		});
		expect(result.passed).toBe(1);
		expect(result.failed).toBe(1);
		expect(result.lines[0]).toBe("run 1/2: FAIL (exit 0)");
	});

	it("reports no failure when every run passes", () => {
		const result = repeatRuns({
			repeat: 3,
			runOnce: scripted([0, 0, 0]).runOnce,
			label: "g",
		});
		expect(result.failed).toBe(0);
		expect(result.lines.at(-1)).toBe("g: passed=3 failed=0 of 3");
	});
});
