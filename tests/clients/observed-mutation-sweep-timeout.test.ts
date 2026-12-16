/**
 * #6213 - a settled sweep that does not deliver its report must not advance
 * what it measured.
 *
 * The sweep reports through `runObservedSettledSweep`. When the outer race (2x
 * the 200 ms budget) fires, or the caller's signal aborts, the caller gets an
 * empty result while the inner scan was still running. The scan used to
 * rebaseline each file as it went and push the drift into a result nobody
 * reads, so a file changed outside the agent was baselined and never reported.
 *
 * Real files on real disk; the only injected input is a stalled `stat`, the
 * load condition (a network drive, antivirus, a loaded runner), never a
 * product input. The bounds stay at their defaults: widening them is what hides
 * the defect (#5813's tests do, on purpose).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";

import {
	_observedMutationStateForTests,
	_setObservedTimeBoundsForTests,
	type ObservedReplayEntry,
	OBSERVED_SWEEP_STAT_WINDOW,
	resetObservedMutationNet,
	runObservedSettledSweep,
} from "../../clients/observed-mutation.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { installBusSinkReader } from "../support/bus-sink-reader.js";
import { delayInside } from "../support/fault-injection.js";
import { setupTestEnvironment } from "./test-utils.js";

const SOURCE = ["const a = 1;", "const b = 2;", "const c = 3;", ""].join("\n");
const REWRITTEN = `${SOURCE}const rewritten = 1;\n`;

function sink(): {
	record: (entry: ObservedReplayEntry) => boolean;
	entries: ObservedReplayEntry[];
} {
	const entries: ObservedReplayEntry[] = [];
	return {
		entries,
		record: (entry) => {
			entries.push(entry);
			return true;
		},
	};
}

const sinkReader = installBusSinkReader();

async function skipRecords(): Promise<Array<Record<string, unknown>>> {
	return (await sinkReader.latencyRows()).filter(
		(row) => row.phase === "observed_sweep_skipped_budget",
	);
}

/** Let a stalled inner scan run to its end: stat resolves, then it reads the file. */
async function untilLateScanEnds(
	stat: { mock: { results: Array<{ value: unknown }> } },
	read: { mock: { results: Array<{ value: unknown }> } },
): Promise<void> {
	await Promise.all(stat.mock.results.map((result) => result.value));
	await Promise.all(read.mock.results.map((result) => result.value));
	// The read's continuation (hash, rebaseline) runs as microtasks of the
	// resolved read; one macrotask turn drains them all.
	await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
	_setObservedTimeBoundsForTests({});
	resetObservedMutationNet();
	resetDegradationLedger();
	resetBoundedTelemetry();
});

afterEach(() => {
	vi.restoreAllMocks();
	_setObservedTimeBoundsForTests({});
});

describe("#6213 settled sweep outcomes and what they commit", () => {
	it("reports a drift on the next sweep when the outer race timed out on its file", async () => {
		// RECURRENCE GUARDED: #6213 (review of #6212, probe P2). One stat stalled past
		// the 400 ms outer race; the late inner scan rebaselined the file and
		// dropped the drift, so two later sweeps saw nothing.
		const env = setupTestEnvironment("pi-lens-6213-timeout-");
		try {
			const control = path.join(env.tmpDir, "control.ts");
			fs.writeFileSync(control, SOURCE);
			const key = normalizeMapKey(path.resolve(control));
			const base = await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => [control],
				record: sink().record,
			});
			expect(base.scanned).toBe(1);

			fs.writeFileSync(control, REWRITTEN);
			const realStat = fs.promises.stat.bind(fs.promises);
			const stat = vi
				.spyOn(fs.promises, "stat")
				.mockImplementation(realStat as typeof fs.promises.stat);
			const realRead = fs.promises.readFile.bind(fs.promises);
			const read = vi
				.spyOn(fs.promises, "readFile")
				.mockImplementation(realRead as typeof fs.promises.readFile);
			delayInside(stat as never, 450);
			const stalled = await runObservedSettledSweep({
				turnIndex: 1,
				getTrackedPaths: () => [control],
				record: sink().record,
			});
			expect(stalled.reason).toBe("timeout");
			expect(stalled.drifted).toEqual([]);
			await untilLateScanEnds(stat, read);
			stat.mockRestore();
			read.mockRestore();

			const next = sink();
			const second = await runObservedSettledSweep({
				turnIndex: 2,
				getTrackedPaths: () => [control],
				record: next.record,
			});
			expect(second.reason).toBeUndefined();
			expect(second.drifted).toEqual([key]);
			expect(next.entries.map((entry) => entry.filePath)).toEqual([key]);
			// Delivered once: a third sweep sees a settled file.
			const third = await runObservedSettledSweep({
				turnIndex: 3,
				getTrackedPaths: () => [control],
				record: sink().record,
			});
			expect(third.drifted).toEqual([]);
		} finally {
			env.cleanup();
		}
	});

	it("names the files a timed-out sweep did not report, once for the event", async () => {
		// RECURRENCE GUARDED: #6213. The skip record named no file, so a reader of
		// the log could not tell which files went unscanned. One sweep is one
		// event: the late inner scan emits nothing of its own.
		const env = setupTestEnvironment("pi-lens-6213-record-");
		try {
			const first = path.join(env.tmpDir, "first.ts");
			const second = path.join(env.tmpDir, "second.ts");
			fs.writeFileSync(first, SOURCE);
			fs.writeFileSync(second, SOURCE);
			await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => [first, second],
				record: sink().record,
			});
			fs.writeFileSync(second, REWRITTEN);
			const realStat = fs.promises.stat.bind(fs.promises);
			const stat = vi
				.spyOn(fs.promises, "stat")
				.mockImplementation(realStat as typeof fs.promises.stat);
			const realRead = fs.promises.readFile.bind(fs.promises);
			const read = vi
				.spyOn(fs.promises, "readFile")
				.mockImplementation(realRead as typeof fs.promises.readFile);
			delayInside(stat as never, 450);
			const stalled = await runObservedSettledSweep({
				turnIndex: 1,
				getTrackedPaths: () => [first, second],
				record: sink().record,
			});
			await untilLateScanEnds(stat, read);
			stat.mockRestore();
			read.mockRestore();

			expect(stalled.reason).toBe("timeout");
			const records = await skipRecords();
			expect(records).toHaveLength(1);
			expect(records[0]?.result).toBe("timeout unscanned:2");
			expect(records[0]?.filePath).toBe([first, second].join(","));
			const group = getDegradationSummary().find(
				(entry) => entry.kind === "observed-mutation-budget",
			);
			expect(group).toBeDefined();
		} finally {
			env.cleanup();
		}
	});

	it("names at most five files and counts them all, and names none when the scan never started", async () => {
		// RECURRENCE GUARDED: #6213. The record's file list is bounded like the
		// other sweep records (five names), the count is not; a sweep aborted
		// before its scan started has no window to name.
		const env = setupTestEnvironment("pi-lens-6213-cap-");
		try {
			const tracked = Array.from({ length: 7 }, (_, i) => {
				const file = path.join(env.tmpDir, "f" + String(i) + ".ts");
				fs.writeFileSync(file, SOURCE);
				return file;
			});
			const early = new AbortController();
			early.abort();
			const preAborted = await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
				signal: early.signal,
			});
			expect(preAborted.reason).toBe("aborted");
			expect((await skipRecords()).map((r) => [r.result, r.filePath])).toEqual([
				["aborted unscanned:0", ""],
			]);

			await sinkReader.clearBusRows();
			const realStat = fs.promises.stat.bind(fs.promises);
			const stat = vi
				.spyOn(fs.promises, "stat")
				.mockImplementation(realStat as typeof fs.promises.stat);
			delayInside(stat as never, 450);
			const stalled = await runObservedSettledSweep({
				turnIndex: 1,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			await Promise.all(stat.mock.results.map((result) => result.value));
			stat.mockRestore();
			expect(stalled.reason).toBe("timeout");
			const [record] = await skipRecords();
			expect(record?.result).toBe("timeout unscanned:7");
			expect(String(record?.filePath).split(",")).toEqual(tracked.slice(0, 5));
		} finally {
			env.cleanup();
		}
	});

	it("counts only the files of the pass's window when the tracked set is larger", async () => {
		// RECURRENCE GUARDED: #6213. `unscanned` is the pass's window (the stat
		// window), not the whole tracked set: counting the set would report files
		// the pass never meant to reach as unscanned.
		const env = setupTestEnvironment("pi-lens-6213-window-");
		try {
			const tracked = Array.from(
				{ length: OBSERVED_SWEEP_STAT_WINDOW + 3 },
				(_, i) => {
					const file = path.join(env.tmpDir, "w" + String(i) + ".ts");
					fs.writeFileSync(file, SOURCE);
					return file;
				},
			);
			const realStat = fs.promises.stat.bind(fs.promises);
			const stat = vi
				.spyOn(fs.promises, "stat")
				.mockImplementation(realStat as typeof fs.promises.stat);
			delayInside(stat as never, 450);
			const stalled = await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			await Promise.all(stat.mock.results.map((result) => result.value));
			stat.mockRestore();
			expect(stalled.reason).toBe("timeout");
			const [record] = await skipRecords();
			expect(record?.result).toBe(
				"timeout unscanned:" + String(OBSERVED_SWEEP_STAT_WINDOW),
			);
		} finally {
			env.cleanup();
		}
	});

	it("names the window from the resume cursor, not from the head of the list", async () => {
		// RECURRENCE GUARDED: #6213. After a parked pass the next window starts at
		// the carried cursor and wraps; the record must name those files in that
		// order, or it points a reader at files the pass never meant to reach.
		const env = setupTestEnvironment("pi-lens-6213-cursor-");
		try {
			const tracked = ["a", "b", "c"].map((name) => {
				const file = path.join(env.tmpDir, name + ".ts");
				fs.writeFileSync(file, SOURCE);
				return file;
			});
			await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			const realStat = fs.promises.stat.bind(fs.promises);
			const stat = vi
				.spyOn(fs.promises, "stat")
				.mockImplementation(realStat as typeof fs.promises.stat);
			delayInside(stat as never, 250);
			const parked = await runObservedSettledSweep({
				turnIndex: 1,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			expect(parked.reason).toBe("window-parked");
			expect(_observedMutationStateForTests().sweepCursor).toBe(1);
			stat.mockRestore();

			await sinkReader.clearBusRows();
			const wedged = vi
				.spyOn(fs.promises, "stat")
				.mockImplementation(realStat as typeof fs.promises.stat);
			delayInside(wedged as never, 450);
			const stalled = await runObservedSettledSweep({
				turnIndex: 2,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			await Promise.all(wedged.mock.results.map((result) => result.value));
			wedged.mockRestore();
			expect(stalled.reason).toBe("timeout");
			const [record] = await skipRecords();
			expect(String(record?.filePath).split(",")).toEqual([
				tracked[1],
				tracked[2],
				tracked[0],
			]);
			// Nothing moved: the same window is measured again.
			expect(_observedMutationStateForTests().sweepCursor).toBe(1);
		} finally {
			env.cleanup();
		}
	});

	it("still carries a window-parked pass: the reached files commit and the next sweep resumes at the cursor", async () => {
		// RECURRENCE GUARDED: #6213's fix commits nothing on a timeout; a fix that
		// went on to drop a PARKED pass too would turn the review's probe P1 (the
		// parked pass whose cursor carries) into the same lost drift. The first
		// stat takes 250 ms, past the 200 ms deadline but inside the outer race.
		const env = setupTestEnvironment("pi-lens-6213-parked-");
		try {
			const sibling = path.join(env.tmpDir, "sibling.ts");
			const control = path.join(env.tmpDir, "control.ts");
			fs.writeFileSync(sibling, SOURCE);
			fs.writeFileSync(control, SOURCE);
			const tracked = [sibling, control];
			const key = normalizeMapKey(path.resolve(control));
			await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			fs.writeFileSync(control, REWRITTEN);

			const realStat = fs.promises.stat.bind(fs.promises);
			const stat = vi
				.spyOn(fs.promises, "stat")
				.mockImplementation(realStat as typeof fs.promises.stat);
			delayInside(stat as never, 250);
			const parked = await runObservedSettledSweep({
				turnIndex: 1,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			stat.mockRestore();
			expect(parked.reason).toBe("window-parked");
			expect(parked.scanned).toBe(1);
			expect(_observedMutationStateForTests().sweepCursor).toBe(1);
			expect(await skipRecords()).toEqual([]);

			const resumed = await runObservedSettledSweep({
				turnIndex: 2,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			expect(resumed.drifted).toEqual([key]);
		} finally {
			env.cleanup();
		}
	});

	it("reports one drift for two spellings of the same tracked file", async () => {
		// RECURRENCE GUARDED: #6213's staging must keep what the sequential
		// rebaseline gave for free: a second visit to the same normalized key sees
		// the first visit's baseline, so a drift is reported once, not twice.
		const env = setupTestEnvironment("pi-lens-6213-dup-");
		try {
			const file = path.join(env.tmpDir, "dup.ts");
			const alias = env.tmpDir + path.sep + "." + path.sep + "dup.ts";
			fs.writeFileSync(file, SOURCE);
			const tracked = [file, alias];
			await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			fs.writeFileSync(file, REWRITTEN);
			const swept = await runObservedSettledSweep({
				turnIndex: 1,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			expect(swept.drifted).toEqual([normalizeMapKey(path.resolve(file))]);
		} finally {
			env.cleanup();
		}
	});

	it("keeps the drift of files an aborted sweep had already passed", async () => {
		// RECURRENCE GUARDED: #6213, the abort arm of the same loss. The caller's
		// signal fires while the scan is between files; the caller sees an
		// `aborted` empty result, and the files passed so far were rebaselined.
		const env = setupTestEnvironment("pi-lens-6213-abort-");
		try {
			const first = path.join(env.tmpDir, "first.ts");
			const second = path.join(env.tmpDir, "second.ts");
			fs.writeFileSync(first, SOURCE);
			fs.writeFileSync(second, SOURCE);
			const tracked = [first, second];
			const key = normalizeMapKey(path.resolve(first));
			await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			fs.writeFileSync(first, REWRITTEN);

			const controller = new AbortController();
			const realStat = fs.promises.stat.bind(fs.promises);
			let calls = 0;
			const stat = vi.spyOn(fs.promises, "stat").mockImplementation((async (
				...args: Parameters<typeof realStat>
			) => {
				calls += 1;
				if (calls === 2) controller.abort();
				return realStat(...args);
			}) as typeof fs.promises.stat);
			const aborted = await runObservedSettledSweep({
				turnIndex: 1,
				getTrackedPaths: () => tracked,
				record: sink().record,
				signal: controller.signal,
			});
			stat.mockRestore();
			expect(aborted.reason).toBe("aborted");
			expect(aborted.drifted).toEqual([]);
			// Let the in-flight inner scan end before the next sweep reads the ledger.
			await new Promise<void>((resolve) => setImmediate(resolve));

			const resumed = await runObservedSettledSweep({
				turnIndex: 2,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			expect(resumed.drifted).toEqual([key]);
		} finally {
			env.cleanup();
		}
	});
});
