/**
 * #6213 - a settled sweep that does not deliver its report must not advance
 * what it measured, and a timeout must not freeze the sweep.
 *
 * The sweep reports through `runObservedSettledSweep`. When the outer race (2x
 * the 200 ms budget) fires, or the caller's signal aborts, the caller gets an
 * empty result while the inner scan was still running. The scan used to
 * rebaseline each file as it went and push the drift into a result nobody
 * reads, so a file changed outside the agent was baselined and never reported.
 * The first fix dropped everything a timed-out scan measured, so one file
 * whose stat stays slow held the cursor on the same window for good (#6219
 * review F1). The rows:
 *
 *   complete, parked          commit all, report
 *   timeout, prefix measured  commit the prefix, report its drift, cursor past
 *                             the in-flight file, name it in the skip record
 *   timeout, nothing measured commit nothing, cursor past the in-flight file
 *   abort, failed             commit nothing, cursor stays
 *
 * Real files on real disk; the only injected input is a stalled `stat`, the
 * load condition (a network drive, antivirus, a loaded runner), never a
 * product input. The bounds stay at their defaults: widening them is what hides
 * the defect (#5813's tests do, on purpose).
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { isRecordableProjectPath } from "../../clients/file-utils.js";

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

/** The project-relative unscanned names a skip record carries, if any. */
function unscannedFilesOf(
	record: Record<string, unknown> | undefined,
): unknown {
	const metadata = record?.metadata;
	if (typeof metadata !== "object" || metadata === null) return undefined;
	return (metadata as Record<string, unknown>).unscannedFiles;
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

/** Stall every stat of one path for `ms`; every other path answers at once. */
function stallPath(file: string, ms: number) {
	const realStat = fs.promises.stat.bind(fs.promises);
	const wanted = path.resolve(file);
	const slow = vi.fn(realStat as (...args: unknown[]) => Promise<fs.Stats>);
	delayInside(slow, ms);
	return vi
		.spyOn(fs.promises, "stat")
		.mockImplementation(((...args: Parameters<typeof realStat>) =>
			path.resolve(String(args[0])) === wanted
				? slow(...args)
				: realStat(...args)) as typeof fs.promises.stat);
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
	it("advances each sweep with slow synchronous recordability checks", async () => {
		// RECURRENCE GUARDED: #6354 R5 F1. A 128-entry preflight exhausted
		// the inner deadline before the first stat on the reported slow FS.
		const env = setupTestEnvironment("pi-lens-6354-slow-recordability-");
		try {
			const tracked = Array.from({ length: 128 }, (_, i) => {
				const file = path.join(env.tmpDir, `slow${i}.ts`);
				fs.writeFileSync(file, SOURCE);
				return file;
			});
			const realStatSync = fs.statSync;
			let syncCalls = 0;
			vi.spyOn(fs, "statSync").mockImplementation(((
				...args: Parameters<typeof realStatSync>
			) => {
				if (String(args[0]).startsWith(env.tmpDir)) {
					syncCalls += 1;
					const end = performance.now() + 1;
					while (performance.now() < end) {
						/* reported 1ms sync FS cost */
					}
				}
				return realStatSync(...args);
			}) as typeof fs.statSync);
			syncBuiltinESMExports();
			for (let turnIndex = 0; turnIndex < 3; turnIndex += 1) {
				const previous = _observedMutationStateForTests().sweepCursor;
				const result = await runObservedSettledSweep({
					turnIndex,
					projectRoot: env.tmpDir,
					getTrackedPaths: () => tracked,
					record: sink().record,
					isRecordable: (file) => isRecordableProjectPath(file, env.tmpDir),
				});
				expect(syncCalls).toBeGreaterThan(0);
				expect(result.scanned).toBeGreaterThan(0);
				expect(result.cursor).not.toBe(previous);
			}
		} finally {
			vi.restoreAllMocks();
			syncBuiltinESMExports();
			env.cleanup();
		}
	});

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
				projectRoot: env.tmpDir,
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
				projectRoot: env.tmpDir,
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
				projectRoot: env.tmpDir,
				turnIndex: 2,
				getTrackedPaths: () => [control],
				record: next.record,
			});
			expect(second.reason).toBeUndefined();
			expect(second.drifted).toEqual([key]);
			expect(next.entries.map((entry) => entry.filePath)).toEqual([key]);
			// Delivered once: a third sweep sees a settled file.
			const third = await runObservedSettledSweep({
				projectRoot: env.tmpDir,
				turnIndex: 3,
				getTrackedPaths: () => [control],
				record: sink().record,
			});
			expect(third.drifted).toEqual([]);
		} finally {
			env.cleanup();
		}
	});

	it("names the stalled file of a timed-out sweep, once for the event", async () => {
		// RECURRENCE GUARDED: #6213. The skip record named no file, so a reader of
		// the log could not tell which file stalled. One sweep is one event: the
		// late inner scan emits nothing of its own.
		const env = setupTestEnvironment("pi-lens-6213-record-");
		try {
			const first = path.join(env.tmpDir, "first.ts");
			const second = path.join(env.tmpDir, "second.ts");
			fs.writeFileSync(first, SOURCE);
			fs.writeFileSync(second, SOURCE);
			await runObservedSettledSweep({
				projectRoot: env.tmpDir,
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
				projectRoot: env.tmpDir,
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
			expect(records[0]?.filePath).toBe(normalizeMapKey(path.resolve(first)));
			const group = getDegradationSummary().find(
				(entry) => entry.kind === "observed-mutation-budget",
			);
			expect(group).toBeDefined();
		} finally {
			env.cleanup();
		}
	});

	it("names each unscanned file of a timed-out sweep relative to the project root", async () => {
		// RECURRENCE GUARDED: #6213 bullet 2. The skip record named the stalled
		// file and only a COUNT of unscanned files, so a reader could not tell
		// which files the dropped pass never measured. The classified stalled file
		// is named relative to the root; the untouched tail stays count-only.
		const env = setupTestEnvironment("pi-lens-6213-unscanned-");
		try {
			const srcDir = path.join(env.tmpDir, "src");
			fs.mkdirSync(srcDir);
			const tracked = ["a", "b", "c"].map((name) => {
				const file = path.join(srcDir, name + ".ts");
				fs.writeFileSync(file, SOURCE);
				return file;
			});
			await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
				projectRoot: env.tmpDir,
			});
			const stat = stallPath(tracked[0], 450);
			const stalled = await runObservedSettledSweep({
				turnIndex: 1,
				getTrackedPaths: () => tracked,
				record: sink().record,
				projectRoot: env.tmpDir,
			});
			await Promise.all(stat.mock.results.map((result) => result.value));
			await new Promise<void>((resolve) => setImmediate(resolve));
			stat.mockRestore();
			expect(stalled.reason).toBe("timeout");
			const [record] = await skipRecords();
			expect({
				result: record?.result,
				filePath: record?.filePath,
				unscannedFiles: unscannedFilesOf(record),
			}).toEqual({
				result: "timeout unscanned:3",
				filePath: normalizeMapKey(path.resolve(tracked[0])),
				unscannedFiles: "src/a.ts, +2 not yet classified",
			});
		} finally {
			env.cleanup();
		}
	});

	it("counts unclassified files without naming them", async () => {
		// RECURRENCE GUARDED: #6213 bullet 2, #6354 R5. Only the stalled
		// entry has been classified. The tail stays anonymous and bounded.
		const env = setupTestEnvironment("pi-lens-6213-unscanned-cap-");
		try {
			const tracked = Array.from({ length: 8 }, (_, i) => {
				const file = path.join(env.tmpDir, "u" + String(i) + ".ts");
				fs.writeFileSync(file, SOURCE);
				return file;
			});
			const stat = stallPath(tracked[0], 450);
			const stalled = await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
				projectRoot: env.tmpDir,
			});
			await Promise.all(stat.mock.results.map((result) => result.value));
			await new Promise<void>((resolve) => setImmediate(resolve));
			stat.mockRestore();
			expect(stalled.reason).toBe("timeout");
			const [record] = await skipRecords();
			expect(record?.result).toBe("timeout unscanned:8");
			expect(unscannedFilesOf(record)).toBe("u0.ts, +7 not yet classified");
		} finally {
			env.cleanup();
		}
	});

	it("does no recordability work after a timed-out window starts stat", async () => {
		// RECURRENCE GUARDED: #6354 R4 F3. The 400ms timeout used to run
		// another 128 filesystem-backed predicates synchronously after firing.
		const env = setupTestEnvironment("pi-lens-6354-timeout-work-");
		try {
			const tracked = Array.from(
				{ length: OBSERVED_SWEEP_STAT_WINDOW },
				(_, i) => {
					const file = path.join(env.tmpDir, `f${i}.ts`);
					fs.writeFileSync(file, SOURCE);
					return file;
				},
			);
			let startedStat = false;
			let postStatChecks = 0;
			const realStat = fs.promises.stat.bind(fs.promises);
			const slow = vi.fn(realStat as (...args: unknown[]) => Promise<fs.Stats>);
			delayInside(slow, 450);
			vi.spyOn(fs.promises, "stat").mockImplementation(((
				...args: Parameters<typeof realStat>
			) => {
				if (String(args[0]) === tracked[0]) {
					startedStat = true;
					return slow(...args);
				}
				return realStat(...args);
			}) as typeof fs.promises.stat);
			const result = await runObservedSettledSweep({
				turnIndex: 0,
				projectRoot: env.tmpDir,
				getTrackedPaths: () => tracked,
				record: sink().record,
				isRecordable: (file) => {
					if (startedStat) postStatChecks += 1;
					return isRecordableProjectPath(file, env.tmpDir);
				},
			});
			// Snapshot before the losing scan resumes. Count expensive calls,
			// rather than requiring a load-sensitive wall-clock threshold.
			const checksAtTimeout = postStatChecks;
			await Promise.all(slow.mock.results.map((entry) => entry.value));
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(result.reason).toBe("timeout");
			expect(checksAtTimeout).toBe(0);
			expect(unscannedFilesOf((await skipRecords())[0])).toBe(
				"f0.ts, +127 not yet classified",
			);
		} finally {
			env.cleanup();
		}
	});

	it("omits an ignored file from the unscanned names but keeps the recordable ones", async () => {
		// RECURRENCE GUARDED: #6213 review F6, now for the unscanned list. A path
		// the project ignores must not reach the log. Unvisited files stay
		// anonymous because their recordability has not been decided.
		const env = setupTestEnvironment("pi-lens-6213-unscanned-ignored-");
		try {
			const tracked = ["first", "secret", "third"].map((name) => {
				const file = path.join(env.tmpDir, name + ".ts");
				fs.writeFileSync(file, SOURCE);
				return file;
			});
			const secretKey = normalizeMapKey(path.resolve(tracked[1]));
			const stat = stallPath(tracked[0], 450);
			const isRecordable = vi.fn(
				(candidate: string) => candidate !== secretKey,
			);
			const stalled = await runObservedSettledSweep({
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
				projectRoot: env.tmpDir,
				isRecordable,
			});
			await Promise.all(stat.mock.results.map((result) => result.value));
			await new Promise<void>((resolve) => setImmediate(resolve));
			stat.mockRestore();
			expect(stalled.reason).toBe("timeout");
			const [record] = await skipRecords();
			expect(record?.result).toBe("timeout unscanned:3");
			expect(unscannedFilesOf(record)).toBe("first.ts, +2 not yet classified");
			expect(isRecordable).toHaveBeenCalledTimes(1);
		} finally {
			env.cleanup();
		}
	});

	it("names none before the scan starts, and never stats or names a file the project ignores", async () => {
		// RECURRENCE GUARDED: #6213 (review F6). A sweep aborted before its scan
		// started has no file to name; the first cut named window files before
		// `isRecordable`, so an ignored secret's path reached the latency log.
		// #6354: the predicate now runs before a file is stat'ed, so an
		// all-excluded window finishes without touching the files or writing a
		// skip record.
		const env = setupTestEnvironment("pi-lens-6213-names-");
		try {
			const tracked = Array.from({ length: 3 }, (_, i) => {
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
				projectRoot: env.tmpDir,
				signal: early.signal,
			});
			expect(preAborted.reason).toBe("aborted");
			const abortedRecords = await skipRecords();
			expect(abortedRecords.map((r) => [r.result, r.filePath])).toEqual([
				["aborted unscanned:0", ""],
			]);
			expect(unscannedFilesOf(abortedRecords[0])).toBeUndefined();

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
				projectRoot: env.tmpDir,
				isRecordable: () => false,
			});
			expect(stalled.reason).toBeUndefined();
			expect(stalled.scanned).toBe(0);
			expect(
				stat.mock.calls.filter((call) =>
					tracked.some(
						(file) => path.resolve(String(call[0])) === path.resolve(file),
					),
				),
			).toEqual([]);
			stat.mockRestore();
			expect(await skipRecords()).toEqual([]);
		} finally {
			env.cleanup();
		}
	});

	it("counts only the window of a larger tracked set", async () => {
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
				projectRoot: env.tmpDir,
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

	it("names the stalled file of a window that resumes from the cursor", async () => {
		// RECURRENCE GUARDED: #6213. After a parked pass the next window starts at
		// the carried cursor and wraps; the record must name the file the pass was
		// inside, not the head of the tracked list, and the cursor moves past it.
		const env = setupTestEnvironment("pi-lens-6213-cursor-");
		try {
			const tracked = ["a", "b", "c"].map((name) => {
				const file = path.join(env.tmpDir, name + ".ts");
				fs.writeFileSync(file, SOURCE);
				return file;
			});
			const realStat = fs.promises.stat.bind(fs.promises);
			const cached = new Map<string, fs.Stats>();
			for (const file of tracked)
				cached.set(path.resolve(file), await realStat(file));
			// The baseline pass is set-up, not the deadline under test.
			_setObservedTimeBoundsForTests({ captureMs: 60_000 });
			await runObservedSettledSweep({
				projectRoot: env.tmpDir,
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			_setObservedTimeBoundsForTests({});
			// Park deterministically: the first stat returns from cached data and
			// advances the clock past the inner deadline, without a real timer that
			// can outrun the outer race on a loaded runner.
			const realNow = Date.now;
			let offsetMs = 0;
			const now = vi
				.spyOn(Date, "now")
				.mockImplementation(() => realNow() + offsetMs);
			const stat = vi.spyOn(fs.promises, "stat").mockImplementation((async (
				file: Parameters<typeof realStat>[0],
			) => {
				offsetMs = 250;
				return cached.get(path.resolve(String(file))) ?? realStat(file);
			}) as typeof fs.promises.stat);
			const parked = await runObservedSettledSweep({
				projectRoot: env.tmpDir,
				turnIndex: 1,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			expect(parked.reason).toBe("window-parked");
			expect(_observedMutationStateForTests().sweepCursor).toBe(1);
			stat.mockRestore();
			now.mockRestore();

			await sinkReader.clearBusRows();
			let releaseStat!: () => void;
			const statGate = new Promise<void>((resolve) => {
				releaseStat = resolve;
			});
			const wedged = vi.spyOn(fs.promises, "stat").mockImplementation((async (
				file: Parameters<typeof realStat>[0],
			) => {
				await statGate;
				return realStat(file);
			}) as typeof fs.promises.stat);
			const stalled = await runObservedSettledSweep({
				turnIndex: 2,
				getTrackedPaths: () => tracked,
				record: sink().record,
				projectRoot: env.tmpDir,
			});
			expect(stalled.reason).toBe("timeout");
			const [record] = await skipRecords();
			expect(record?.filePath).toBe(normalizeMapKey(path.resolve(tracked[1])));
			expect(record?.result).toBe("timeout unscanned:3");
			expect(unscannedFilesOf(record)).toBe("b.ts, +2 not yet classified");
			// Past the stalled file b, not parked on it.
			expect(_observedMutationStateForTests().sweepCursor).toBe(2);
			releaseStat();
			await Promise.all(wedged.mock.results.map((result) => result.value));
			wedged.mockRestore();
		} finally {
			env.cleanup();
		}
	});

	it("carries a window-parked pass to the next sweep", async () => {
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
				projectRoot: env.tmpDir,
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
				projectRoot: env.tmpDir,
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
				projectRoot: env.tmpDir,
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
				projectRoot: env.tmpDir,
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			fs.writeFileSync(file, REWRITTEN);
			const swept = await runObservedSettledSweep({
				projectRoot: env.tmpDir,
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
				projectRoot: env.tmpDir,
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
				projectRoot: env.tmpDir,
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
				projectRoot: env.tmpDir,
				turnIndex: 2,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			expect(resumed.drifted).toEqual([key]);
		} finally {
			env.cleanup();
		}
	});

	it("keeps sweeping past a file whose stat stays slow", async () => {
		// RECURRENCE GUARDED: #6219 review F1 (HIGH). The first fix committed
		// nothing on a timeout and left the cursor, so one slow-but-finite stat
		// (1500 ms, every call) made every sweep time out on the same window and
		// a change outside it was never reported again. Master reported it at
		// sweep 5. The cursor must pass the stalled file: the outside change next
		// to it is reported before the rotation wraps.
		const env = setupTestEnvironment("pi-lens-6219-liveness-");
		try {
			const tracked = Array.from({ length: 300 }, (_, i) => {
				const file = path.join(env.tmpDir, "f" + String(i) + ".ts");
				fs.writeFileSync(file, SOURCE);
				return file;
			});
			const realStat = fs.promises.stat.bind(fs.promises);
			const cached = new Map<string, fs.Stats>();
			for (const file of tracked)
				cached.set(path.resolve(file), await realStat(file));
			let stalledKey: string | undefined;
			let stallGate: Promise<void> | undefined;
			const stat = vi.spyOn(fs.promises, "stat").mockImplementation((async (
				file: Parameters<typeof realStat>[0],
			) => {
				const key = path.resolve(String(file));
				if (key === stalledKey && stallGate !== undefined) await stallGate;
				return cached.get(key) ?? realStat(file);
			}) as typeof fs.promises.stat);
			// Four baseline passes of 128 leave the cursor at 212. The set-up is
			// not under test: a loaded runner parked it short of its 128 files
			// (master run 51679811884, cursor 166). Wide bounds here only; the
			// passes under test keep the real budget.
			_setObservedTimeBoundsForTests({ captureMs: 60_000 });
			for (let pass = 0; pass < 4; pass += 1) {
				await runObservedSettledSweep({
					projectRoot: env.tmpDir,
					turnIndex: pass,
					getTrackedPaths: () => tracked,
					record: sink().record,
				});
			}
			_setObservedTimeBoundsForTests({});
			expect(_observedMutationStateForTests().sweepCursor).toBe(212);
			// The stalled file sits AT the cursor (no healthy prefix can eat the
			// 200 ms budget first), and the changed file sits right after it, so a
			// cursor left on the stalled file never reaches the drift.
			fs.writeFileSync(tracked[213], REWRITTEN);
			cached.set(path.resolve(tracked[213]), await realStat(tracked[213]));
			let releaseStall!: () => void;
			stallGate = new Promise<void>((resolve) => {
				releaseStall = resolve;
			});
			stalledKey = path.resolve(tracked[212]);

			const recorded = sink();
			const sweep = (turnIndex: number) =>
				runObservedSettledSweep({
					projectRoot: env.tmpDir,
					turnIndex,
					getTrackedPaths: () => tracked,
					record: recorded.record,
				});
			const first = await sweep(11);
			const second = await sweep(12);
			const third = await sweep(13);
			expect(first.reason).toBe("timeout");
			expect(
				[first, second, third].flatMap((result) => result.drifted),
			).toEqual([normalizeMapKey(path.resolve(tracked[213]))]);
			expect(recorded.entries.map((entry) => entry.filePath)).toEqual([
				normalizeMapKey(path.resolve(tracked[213])),
			]);
			releaseStall();
			await Promise.all(stat.mock.results.map((result) => result.value));
			await new Promise<void>((resolve) => setImmediate(resolve));
			stat.mockRestore();
		} finally {
			env.cleanup();
		}
	});

	it("reports the drift of the files a timed-out sweep measured, and keeps the stalled file's baseline", async () => {
		// RECURRENCE GUARDED: #6219 review F1. A timeout keeps its measured prefix
		// and reports that prefix's drift in the same sweep; the stalled file is
		// not baselined, so its own change is reported by the next sweep; and the
		// stalled scan resuming late (it finds b changed) adds nothing to the
		// result the caller already holds.
		const env = setupTestEnvironment("pi-lens-6219-prefix-");
		try {
			const [a, b, c] = ["a", "b", "c"].map((name) => {
				const file = path.join(env.tmpDir, name + ".ts");
				fs.writeFileSync(file, SOURCE);
				return file;
			});
			const tracked = [a, b, c];
			const keyOf = (file: string) => normalizeMapKey(path.resolve(file));
			const realStat = fs.promises.stat.bind(fs.promises);
			const cached = new Map<string, fs.Stats>();
			for (const file of tracked) cached.set(keyOf(file), await realStat(file));
			let stalledKey: string | undefined;
			let stallGate: Promise<void> | undefined;
			const stat = vi.spyOn(fs.promises, "stat").mockImplementation((async (
				file: Parameters<typeof realStat>[0],
			) => {
				const key = keyOf(String(file));
				if (key === stalledKey && stallGate !== undefined) await stallGate;
				return cached.get(key) ?? realStat(file);
			}) as typeof fs.promises.stat);
			// The baseline seeding is set-up, not the sweep under test.
			_setObservedTimeBoundsForTests({ captureMs: 60_000 });
			await runObservedSettledSweep({
				projectRoot: env.tmpDir,
				turnIndex: 0,
				getTrackedPaths: () => tracked,
				record: sink().record,
			});
			_setObservedTimeBoundsForTests({});
			fs.writeFileSync(a, REWRITTEN);
			fs.writeFileSync(b, REWRITTEN);
			cached.set(keyOf(a), await realStat(a));
			cached.set(keyOf(b), await realStat(b));
			let releaseStall!: () => void;
			stallGate = new Promise<void>((resolve) => {
				releaseStall = resolve;
			});
			stalledKey = keyOf(b);

			const realRead = fs.promises.readFile.bind(fs.promises);
			const read = vi
				.spyOn(fs.promises, "readFile")
				.mockImplementation(realRead as typeof fs.promises.readFile);
			const first = sink();
			const timedOut = await runObservedSettledSweep({
				projectRoot: env.tmpDir,
				turnIndex: 1,
				getTrackedPaths: () => tracked,
				record: first.record,
			});
			try {
				expect(timedOut.reason).toBe("timeout");
				expect(timedOut.scanned).toBe(1);
				expect(timedOut.drifted).toEqual([keyOf(a)]);
				expect(first.entries.map((entry) => entry.filePath)).toEqual([
					keyOf(a),
				]);
				// Past b, to c.
				expect(timedOut.cursor).toBe(2);
				expect(_observedMutationStateForTests().sweepCursor).toBe(2);
			} finally {
				releaseStall();
			}
			// The stalled scan resumes, finds b changed and keeps going.
			await untilLateScanEnds(stat, read);
			stat.mockRestore();
			read.mockRestore();
			expect(timedOut.drifted).toEqual([keyOf(a)]);
			// b and c were not measured; the record names the file that stalled.
			const [record] = await skipRecords();
			expect([record?.result, record?.filePath]).toEqual([
				"timeout unscanned:2",
				keyOf(b),
			]);

			// The follow-up sweep verifies the kept baseline; widen its budget so
			// shard load cannot park it before it reports b.
			_setObservedTimeBoundsForTests({ captureMs: 60_000 });
			const next = sink();
			const second = await runObservedSettledSweep({
				projectRoot: env.tmpDir,
				turnIndex: 2,
				getTrackedPaths: () => tracked,
				record: next.record,
			});
			_setObservedTimeBoundsForTests({});
			expect(second.reason).toBeUndefined();
			expect(second.drifted).toEqual([keyOf(b)]);
			expect(next.entries.map((entry) => entry.filePath)).toEqual([keyOf(b)]);
		} finally {
			env.cleanup();
		}
	});

	it("keeps nothing when the scan throws", async () => {
		// RECURRENCE GUARDED: #6213's commit-nothing rule for a pass the caller
		// never takes. A throw mid-window (here the stored-hash lookup) left the
		// files before it rebaselined on master, so their drift went unreported.
		const env = setupTestEnvironment("pi-lens-6219-failed-");
		try {
			const first = path.join(env.tmpDir, "first.ts");
			const second = path.join(env.tmpDir, "second.ts");
			fs.writeFileSync(first, SOURCE);
			fs.writeFileSync(second, SOURCE);
			const failed = await runObservedSettledSweep({
				projectRoot: env.tmpDir,
				turnIndex: 0,
				getTrackedPaths: () => [first, second],
				record: sink().record,
				getStoredLineHashes: (file) => {
					if (file.endsWith("second.ts")) throw new Error("hash lookup failed");
					return undefined;
				},
			});
			expect(failed.reason).toBe("failed");
			expect(_observedMutationStateForTests().ledger).toEqual([]);
			expect(_observedMutationStateForTests().sweepCursor).toBe(0);
			expect((await skipRecords()).map((r) => [r.result, r.filePath])).toEqual([
				["failed unscanned:2", ""],
			]);
		} finally {
			env.cleanup();
		}
	});

	it("keeps a file outside the settling session root for the primary sweep to report", async () => {
		// RECURRENCE GUARDED: #6354 (CodeRabbit PRRT_kwDORt8rec7GTLc). A secondary
		// session whose root excludes a primary-root file restaged that file's
		// baseline before `isRecordable` rejected it, so the primary sweep saw a
		// settled baseline and missed the change.
		const env = setupTestEnvironment("pi-lens-6354-roots-");
		try {
			const repo = path.join(env.tmpDir, "repo");
			const other = path.join(env.tmpDir, "other");
			fs.mkdirSync(path.join(repo, "src"), { recursive: true });
			fs.mkdirSync(other, { recursive: true });
			const file = path.join(repo, "src", "target.ts");
			fs.writeFileSync(file, SOURCE);
			const key = normalizeMapKey(path.resolve(file));
			const primary = (candidate: string) =>
				isRecordableProjectPath(candidate, repo);
			const secondary = (candidate: string) =>
				isRecordableProjectPath(candidate, other);

			const seed = await runObservedSettledSweep({
				projectRoot: repo,
				turnIndex: 0,
				getTrackedPaths: () => [file],
				isRecordable: primary,
				record: sink().record,
			});
			expect(seed.scanned).toBe(1);

			fs.writeFileSync(file, REWRITTEN);
			const otherSink = sink();
			const secondarySweep = await runObservedSettledSweep({
				projectRoot: other,
				turnIndex: 1,
				getTrackedPaths: () => [file],
				isRecordable: secondary,
				record: otherSink.record,
			});
			expect(secondarySweep.drifted).toEqual([]);
			expect(otherSink.entries).toEqual([]);

			const primarySink = sink();
			const swept = await runObservedSettledSweep({
				projectRoot: repo,
				turnIndex: 2,
				getTrackedPaths: () => [file],
				isRecordable: primary,
				record: primarySink.record,
			});
			expect(swept.drifted).toEqual([key]);
			expect(primarySink.entries.map((entry) => entry.filePath)).toEqual([key]);
			expect(secondarySweep.scanned).toBe(0);
		} finally {
			env.cleanup();
		}
	});
});
