/**
 * Tests for clients/resource-sampler.ts (#620) — the CPU/RSS sampling seam
 * used both for long-lived-process heartbeat sampling (instance-registry
 * host + LSP children) and transient-spawn bracketing (safe-spawn.ts).
 *
 * The sampler is platform-split: on Linux/macOS it uses `pidusage` (mocked
 * here so tests never touch a real process table); on Windows it runs a fully
 * guarded process-table query through the shared #2443 seam (the
 * `node:child_process` `spawn` is mocked so tests never spawn a real process,
 * and each test drives the fake child's stdout / error / exit to exercise a
 * specific path; the seam emits TAB-joined columns). Both
 * branches are exercised by forcing `process.platform` per describe block, so
 * coverage is identical regardless of the host OS this suite runs on.
 *
 * The whole point of the Windows path is #533/#620: pidusage's unguarded
 * internal spawn could throw `spawn UNKNOWN` synchronously in a detached
 * callback → uncaughtException → the pi host crashes. The regression tests
 * below simulate that spawn failing every way (sync throw / error event /
 * non-zero exit) and assert `sampleProcesses` still RESOLVES — a sampling
 * failure can only ever lose a data point, never crash the caller.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cimRow } from "../support/cim-row.js";
import { setPlatform } from "../support/platform-stub.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";

type ReadProcFileFn = (path: string, encoding?: unknown) => Promise<unknown>;
let fakeReadProcFile: ReadProcFileFn | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: (...args: Parameters<typeof actual.readFile>) => {
			const [target, encoding] = args;
			if (
				fakeReadProcFile &&
				typeof target === "string" &&
				target.startsWith("/proc/")
			) {
				return fakeReadProcFile(target, encoding) as ReturnType<
					typeof actual.readFile
				>;
			}
			return actual.readFile(...args);
		},
	};
});

// Controllable fake `spawn`. Each test assigns `fakeSpawn` to shape the child's
// behavior (emit stdout, emit an "error" event, close with a code, or throw
// synchronously). Defaults to a child that closes immediately with empty
// output — the neutral "no data this tick" shape.
type SpawnFn = (...args: unknown[]) => unknown;
let fakeSpawn: SpawnFn = () => makeFakeChild({ stdout: "" });
const timeoutControl = vi.hoisted(() => ({
	handler: undefined as
		| ((child: unknown, options: unknown) => Promise<"gone">)
		| undefined,
	called: false,
}));
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (...args: unknown[]) => fakeSpawn(...args),
	};
});
vi.mock("../../clients/instance-reaper.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/instance-reaper.js")>();
	return {
		...actual,
		terminateScannerChild: async (child: unknown, options: unknown) => {
			timeoutControl.called = true;
			return timeoutControl.handler?.(child, options) ?? "gone";
		},
	};
});

const {
	sampleProcesses,
	UsageAccumulator,
	walkDescendantPids,
	startSpawnUsageSampler,
	sampleProcessTreeCpuPercent,
	__resetCpuHistoryForTests,
	__cpuHistorySizeForTests,
	__cpuHistoryHasForTests,
} = await import("../../clients/resource-sampler.js");

/**
 * Build a fake ChildProcess that emits `stdout` (if any) then fires `close`
 * with `code`, all on the microtask queue so `await`-ing the sampler flushes
 * them. `emitError: true` fires an "error" event instead of closing normally.
 */
interface FakeChild {
	stdout: {
		on: (event: string, cb: (chunk: Buffer) => void) => void;
		unref: ReturnType<typeof vi.fn>;
	};
	once: (event: string, cb: (...a: unknown[]) => void) => void;
	unref: ReturnType<typeof vi.fn>;
}

/** Tests authored before the #6358 full Windows projection emit legacy
 * 5/6-column rows; pad them to the full 8-column table shape the shared
 * acquisition now requests, in the base64 wire encoding. */
function fullProjectionStdout(stdout: string): string {
	return stdout
		.split(/\r?\n/)
		.map((line) => {
			if (!line.trim()) return line;
			if (!line.includes("\t")) return line;
			const parts = line.split("\t");
			if (parts.length === 5)
				return cimRow([
					parts[0],
					"1",
					"0",
					parts[1],
					parts[2],
					parts[3],
					parts[4],
					"node x",
				]);
			if (parts.length === 6)
				return cimRow([
					parts[0],
					parts[1],
					"0",
					parts[2],
					parts[3],
					parts[4],
					parts[5],
					"node x",
				]);
			return cimRow(parts);
		})
		.join("\r\n");
}

function makeFakeChild(opts: {
	stdout?: string;
	code?: number;
	emitError?: boolean;
	holdOpen?: boolean;
	/** Settle only after this resolves: a slow process-table query. */
	gate?: Promise<void>;
}): FakeChild {
	const handlers = new Map<string, (...a: unknown[]) => void>();
	const dataCbs: Array<(chunk: Buffer) => void> = [];
	if (opts.stdout !== undefined)
		opts = { ...opts, stdout: fullProjectionStdout(opts.stdout) };
	const child = {
		stdout: {
			on: (event: string, cb: (chunk: Buffer) => void) => {
				if (event === "data") dataCbs.push(cb);
			},
			unref: vi.fn(),
		},
		once: (event: string, cb: (...a: unknown[]) => void) => {
			handlers.set(event, cb);
		},
		unref: vi.fn(),
		pid: 4242,
	};
	const settle = () => {
		if (opts.holdOpen) return;
		if (opts.emitError) {
			handlers.get("error")?.(new Error("spawn failed (async)"));
			return;
		}
		if (opts.stdout) {
			for (const cb of dataCbs) cb(Buffer.from(opts.stdout));
		}
		handlers.get("close")?.(opts.code ?? 0, null);
	};
	if (opts.gate) void opts.gate.then(settle);
	else queueMicrotask(settle);
	return child;
}

function gate(): { promise: Promise<void>; release: () => void } {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

function posixRows(
	entries: Array<{
		pid: number;
		rssKb?: number;
		cpuTime?: string;
		startedAt?: string;
		command?: string;
	}>,
): string {
	return (
		entries
			.map(
				(e) =>
					`  ${e.pid} ${e.rssKb ?? 1024} ${e.cpuTime ?? "0:00.00"} ${
						e.startedAt ?? "Sat Sep 26 09:26:02 2026"
					}`,
			)
			.join("\n") + "\n"
	);
}

const realPlatform = process.platform;
function requireMap<T>(result: Map<number, T> | null): Map<number, T> {
	if (result === null) throw new Error("expected a completed sample");
	return result;
}
afterEach(() => {
	setPlatform(realPlatform);
	fakeSpawn = () => makeFakeChild({ stdout: "" });
	fakeReadProcFile = undefined;
	timeoutControl.handler = undefined;
	timeoutControl.called = false;
	delete process.env.PI_LENS_SPAWN_USAGE;
	resetDegradationLedger();
});

// PR #6405 F2/B6: two consumers must share both acquisition and CPU rate.
describe("shared Windows usage observations", () => {
	beforeEach(() => {
		setPlatform("win32");
		__resetCpuHistoryForTests();
		vi.useFakeTimers();
		vi.setSystemTime(1000);
	});
	afterEach(() => vi.useRealTimers());
	it("reuses one acquisition across staggered spawn usage ticks", async () => {
		process.env.PI_LENS_SPAWN_USAGE = "1";
		const spawn = vi.fn(() =>
			makeFakeChild({ stdout: "111\t4096\t0\t0\tstart\n" }),
		);
		fakeSpawn = spawn;
		const a = startSpawnUsageSampler(111, 100, 10000);
		await vi.advanceTimersByTimeAsync(5);
		const b = startSpawnUsageSampler(111, 100, 10000);
		await vi.advanceTimersByTimeAsync(101);
		a.stop();
		b.stop();
		expect(spawn).toHaveBeenCalledTimes(1);
	});
	it("keeps a reused counter reset unmeasured until a new observation", async () => {
		fakeSpawn = () =>
			makeFakeChild({ stdout: "111\t4096\t10000000\t0\tstart\n" });
		await sampleProcesses([111]);
		vi.setSystemTime(2000);
		fakeSpawn = () => makeFakeChild({ stdout: "111\t4096\t0\t0\tstart\n" });
		expect(requireMap(await sampleProcesses([111])).has(111)).toBe(false);
		expect(requireMap(await sampleProcesses([111])).has(111)).toBe(false);
		vi.setSystemTime(3000);
		expect(requireMap(await sampleProcesses([111])).get(111)?.cpuBaseline).toBe(
			true,
		);
	});

	it("keeps the CPU rate and timestamp when a consumer reuses an observation", async () => {
		fakeSpawn = () => makeFakeChild({ stdout: "111\t4096\t0\t0\tstart\n" });
		await sampleProcesses([111]);
		vi.setSystemTime(2000);
		fakeSpawn = () =>
			makeFakeChild({ stdout: "111\t4096\t5000000\t0\tstart\n" });
		const first = requireMap(await sampleProcesses([111])).get(111);
		vi.setSystemTime(2005);
		const reused = requireMap(await sampleProcesses([111])).get(111);
		expect(first?.cpuPercent).toBeCloseTo(50);
		expect(reused).toEqual(first);
		vi.setSystemTime(3000);
		fakeSpawn = () =>
			makeFakeChild({ stdout: "111\t4096\t10000000\t0\tstart\n" });
		expect(
			requireMap(await sampleProcesses([111])).get(111)?.cpuPercent,
		).toBeCloseTo(50);
	});
});

describe("UsageAccumulator (pure)", () => {
	it("returns null when no sample was ever added", () => {
		const acc = new UsageAccumulator();
		expect(acc.summarize()).toBeNull();
		expect(acc.count).toBe(0);
	});

	it("tracks peak and average across multiple samples", () => {
		const acc = new UsageAccumulator();
		acc.addSample({ cpuPercent: 10, rssBytes: 100 });
		acc.addSample({ cpuPercent: 50, rssBytes: 300 });
		acc.addSample({ cpuPercent: 20, rssBytes: 200 });

		const summary = acc.summarize();
		expect(summary).not.toBeNull();
		expect(summary?.sampleCount).toBe(3);
		expect(summary?.peakCpuPercent).toBe(50);
		expect(summary?.peakRssBytes).toBe(300);
		expect(summary?.avgCpuPercent).toBeCloseTo((10 + 50 + 20) / 3);
		expect(summary?.avgRssBytes).toBeCloseTo((100 + 300 + 200) / 3);
	});

	it("a single sample is both the peak and the average", () => {
		const acc = new UsageAccumulator();
		acc.addSample({ cpuPercent: 42, rssBytes: 4096 });
		const summary = acc.summarize();
		expect(summary?.peakCpuPercent).toBe(42);
		expect(summary?.avgCpuPercent).toBe(42);
		expect(summary?.peakRssBytes).toBe(4096);
		expect(summary?.avgRssBytes).toBe(4096);
	});
});

describe("walkDescendantPids (pure BFS)", () => {
	it("returns an empty array for a leaf pid with no children", () => {
		expect(walkDescendantPids(100, [])).toEqual([]);
	});

	it("finds direct children", () => {
		const pairs: Array<[number, number]> = [
			[200, 100],
			[201, 100],
		];
		const result = walkDescendantPids(100, pairs);
		expect(result.sort()).toEqual([200, 201]);
	});

	it("walks multiple generations (grandchildren)", () => {
		const pairs: Array<[number, number]> = [
			[200, 100], // child of root
			[300, 200], // grandchild via 200
			[301, 200],
		];
		const result = walkDescendantPids(100, pairs);
		expect(result.sort()).toEqual([200, 300, 301]);
	});

	it("does not include unrelated processes", () => {
		const pairs: Array<[number, number]> = [
			[200, 100],
			[999, 888], // unrelated tree
		];
		const result = walkDescendantPids(100, pairs);
		expect(result).toEqual([200]);
	});

	it("is cycle-safe against a malformed/cyclic snapshot", () => {
		// A real process tree can never have a cycle, but the walk must not hang
		// if the data is ever wrong (best-effort sampler).
		const pairs: Array<[number, number]> = [
			[100, 200], // 100's parent is 200
			[200, 100], // 200's parent is 100 — a cycle
		];
		expect(() => walkDescendantPids(100, pairs)).not.toThrow();
	});
});

describe("sampleProcesses (POSIX shared snapshot path)", () => {
	beforeEach(() => {
		setPlatform("darwin");
		__resetCpuHistoryForTests();
		resetDegradationLedger();
	});

	it("returns an empty map and never spawns for an empty pid list", async () => {
		const spawn = vi.fn(() => makeFakeChild({ stdout: "" }));
		fakeSpawn = spawn;
		const result = requireMap(await sampleProcesses([]));
		expect(result.size).toBe(0);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("parses RSS and cumulative CPU time from the shared POSIX ps projection", async () => {
		const spawn = vi.fn(() =>
			makeFakeChild({
				stdout: posixRows([
					{ pid: 111, rssKb: 1024, cpuTime: "0:01.00" },
					{ pid: 222, rssKb: 2048, cpuTime: "0:00.00" },
				]),
			}),
		);
		fakeSpawn = spawn;
		const result = requireMap(await sampleProcesses([111, 222]));
		expect(result.get(111)).toEqual({
			rssBytes: 1024 * 1024,
			cpuPercent: 0,
			cpuBaseline: true,
		});
		expect(result.get(222)).toEqual({
			rssBytes: 2048 * 1024,
			cpuPercent: 0,
			cpuBaseline: true,
		});
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(
			(spawn.mock.calls[0] as unknown[] | undefined)?.[1] as string[],
		).toEqual(["-p", "111,222", "-o", "pid=,rss=,time=,lstart="]);
	});

	it("computes CPU% from cumulative CPU time across observations", async () => {
		vi.useFakeTimers();
		try {
			const start = Date.UTC(2026, 8, 26, 9, 26, 2);
			vi.setSystemTime(start);
			fakeSpawn = () =>
				makeFakeChild({
					stdout: posixRows([{ pid: 111, cpuTime: "0:00.00" }]),
				});
			await sampleProcesses([111]);
			vi.setSystemTime(start + 10_000);
			fakeSpawn = () =>
				makeFakeChild({
					stdout: posixRows([{ pid: 111, cpuTime: "0:05.00" }]),
				});
			const second = requireMap(await sampleProcesses([111]));
			expect(second.get(111)?.cpuPercent).toBeCloseTo(50);
			expect(second.get(111)?.rssBytes).toBe(1024 * 1024);
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves a pid absent from the result when ps does not list it", async () => {
		fakeSpawn = () => makeFakeChild({ stdout: posixRows([{ pid: 111 }]) });
		const result = requireMap(await sampleProcesses([111, 999]));
		expect(result.has(111)).toBe(true);
		expect(result.has(999)).toBe(false);
	});

	for (const [label, row] of [
		["non-numeric CPU time", "  111  1024  bad  Sat Sep 26 09:26:02 2026"],
		["unparseable lstart", "  111  1024  0:00.00  Sat Foo 26 09:26:02 2026"],
	] as const) {
		it(`leaves ${label} usage unmeasured`, async () => {
			fakeSpawn = () => makeFakeChild({ stdout: `${row}\n` });
			expect(requireMap(await sampleProcesses([111])).has(111)).toBe(false);
		});
	}

	it("treats a failed POSIX query as unknown, not an empty map", async () => {
		fakeSpawn = () => makeFakeChild({ emitError: true });
		await expect(sampleProcesses([111])).resolves.toBeNull();
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "resource-sampler-query-failed",
			),
		).toMatchObject({
			latestReasons: [{ subject: "posix-process-table" }],
		});
	});

	it("treats a batch whose every pid already exited as unsampled, not a query failure", async () => {
		// POSIX `ps -p` exits 1 with no rows when none of the pids exist (#5261).
		fakeSpawn = () => makeFakeChild({ stdout: "", code: 1 });
		const sampled = requireMap(await sampleProcesses([111]));
		expect(sampled.size).toBe(0);
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "resource-sampler-query-failed",
			),
		).toBeUndefined();
	});

	it("de-duplicates and drops invalid pids before sampling", async () => {
		const spawn = vi.fn(() =>
			makeFakeChild({ stdout: posixRows([{ pid: 111 }]) }),
		);
		fakeSpawn = spawn;
		await sampleProcesses([111, 111, -1, Number.NaN, 0]);
		expect(
			(spawn.mock.calls[0] as unknown[] | undefined)?.[1] as string[],
		).toEqual(["-p", "111", "-o", "pid=,rss=,time=,lstart="]);
	});
});

describe("sampleProcesses (Linux / procfs path)", () => {
	const formatLinuxStat = (opts: {
		pid: number;
		comm?: string;
		utime?: number | string;
		stime?: number | string;
		startTime?: number | string;
		rssPages?: number | string;
	}): string => {
		const fields = Array.from({ length: 50 }, (_, i) => String(i));
		fields[0] = "S";
		fields[11] = String(opts.utime ?? 0);
		fields[12] = String(opts.stime ?? 0);
		fields[19] = String(opts.startTime ?? 100);
		fields[21] = String(opts.rssPages ?? 2);
		return `${opts.pid} (${opts.comm ?? "node"}) ${fields.join(" ")}`;
	};

	beforeEach(() => {
		setPlatform("linux");
		__resetCpuHistoryForTests();
		resetDegradationLedger();
		fakeReadProcFile = async (target) => {
			if (target === "/proc/111/stat") {
				return formatLinuxStat({ pid: 111, rssPages: 2, startTime: 100 });
			}
			const err = new Error(`ENOENT: ${target}`) as NodeJS.ErrnoException;
			err.code = "ENOENT";
			throw err;
		};
	});

	it("reads /proc/<pid>/stat and never calls pidusage on Linux", async () => {
		const result = requireMap(await sampleProcesses([111]));
		expect(result.get(111)).toEqual({
			rssBytes: 8192,
			cpuPercent: 0,
			cpuBaseline: true,
		});
	});

	it("parses comm names containing spaces and closing parens", async () => {
		fakeReadProcFile = async (target) => {
			if (target === "/proc/222/stat") {
				return formatLinuxStat({
					pid: 222,
					comm: "my ) weird app",
					rssPages: 3,
					startTime: 500,
				});
			}
			const err = new Error(`ENOENT: ${target}`) as NodeJS.ErrnoException;
			err.code = "ENOENT";
			throw err;
		};
		const result = requireMap(await sampleProcesses([222]));
		expect(result.get(222)).toEqual({
			rssBytes: 12_288,
			cpuPercent: 0,
			cpuBaseline: true,
		});
	});

	it("computes CPU% from utime+stime delta over elapsed wall time on the second tick", async () => {
		vi.useFakeTimers();
		try {
			let utime = 10;
			let stime = 5;
			fakeReadProcFile = async (target) => {
				if (target === "/proc/111/stat") {
					return formatLinuxStat({
						pid: 111,
						utime,
						stime,
						rssPages: 4,
						startTime: 100,
					});
				}
				const err = new Error(`ENOENT: ${target}`) as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			};

			vi.setSystemTime(0);
			const first = requireMap(await sampleProcesses([111]));
			expect(first.get(111)).toEqual({
				rssBytes: 16_384,
				cpuPercent: 0,
				cpuBaseline: true,
			});

			vi.setSystemTime(1_000);
			utime = 60; // +50 ticks = +500ms at CLK_TCK=100
			const second = requireMap(await sampleProcesses([111]));
			expect(second.get(111)?.cpuPercent).toBeCloseTo(50);
			expect(second.get(111)?.rssBytes).toBe(16_384);
		} finally {
			vi.useRealTimers();
		}
	});

	it("reads custom AT_PAGESZ and AT_CLKTCK from /proc/self/auxv when present", async () => {
		vi.useFakeTimers();
		try {
			const ptrSize = process.arch === "arm" || process.arch === "ia32" ? 4 : 8;
			const auxv = Buffer.alloc(ptrSize * 6);
			const writeEntry = (idx: number, key: number, val: number) => {
				const off = idx * ptrSize * 2;
				if (ptrSize === 8) {
					auxv.writeBigUInt64LE(BigInt(key), off);
					auxv.writeBigUInt64LE(BigInt(val), off + 8);
				} else {
					auxv.writeUInt32LE(key, off);
					auxv.writeUInt32LE(val, off + 4);
				}
			};
			writeEntry(0, 6, 16_384); // AT_PAGESZ = 16 KiB
			writeEntry(1, 17, 250); // AT_CLKTCK = 250 Hz
			writeEntry(2, 0, 0); // AT_NULL

			let utime = 0;
			fakeReadProcFile = async (target) => {
				if (target === "/proc/self/auxv") return auxv;
				if (target === "/proc/111/stat") {
					return formatLinuxStat({
						pid: 111,
						utime,
						stime: 0,
						rssPages: 2,
						startTime: 100,
					});
				}
				const err = new Error(`ENOENT: ${target}`) as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			};

			vi.setSystemTime(0);
			const first = requireMap(await sampleProcesses([111]));
			expect(first.get(111)).toEqual({
				rssBytes: 32_768,
				cpuPercent: 0,
				cpuBaseline: true,
			});

			vi.setSystemTime(1_000);
			utime = 125; // 125 / 250 = 500ms -> 50%
			const second = requireMap(await sampleProcesses([111]));
			expect(second.get(111)?.cpuPercent).toBeCloseTo(50);
		} finally {
			vi.useRealTimers();
		}
	});

	it("invalidates CPU history when Linux reuses a PID", async () => {
		vi.useFakeTimers();
		try {
			let startTime = 100;
			let utime = 0;
			fakeReadProcFile = async (target) => {
				if (target === "/proc/111/stat") {
					return formatLinuxStat({
						pid: 111,
						utime,
						rssPages: 1,
						startTime,
					});
				}
				const err = new Error(`ENOENT: ${target}`) as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			};

			vi.setSystemTime(0);
			await sampleProcesses([111]);
			expect(__cpuHistoryHasForTests(111, "100")).toBe(true);

			vi.setSystemTime(10_000);
			startTime = 999;
			utime = 500;
			const replacement = requireMap(await sampleProcesses([111]));
			expect(replacement.get(111)?.cpuPercent).toBe(0);
			expect(__cpuHistoryHasForTests(111, "100")).toBe(false);
			expect(__cpuHistoryHasForTests(111, "999")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps a baseline-only Linux tick's RSS sample without a CPU rate (#6358 review)", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(0);
			const sampler = startSpawnUsageSampler(111, 100, 60_000);
			await vi.advanceTimersByTimeAsync(100);
			const summary = sampler.stop();
			expect(summary).toMatchObject({ sampleCount: 1, peakRssBytes: 8192 });
			expect(summary).not.toHaveProperty("avgCpuPercent");
			expect(summary).not.toHaveProperty("peakCpuPercent");
		} finally {
			vi.useRealTimers();
		}
	});

	it("treats a Linux counter reset as unmeasured for that tick", async () => {
		vi.useFakeTimers();
		try {
			let utime = 200;
			fakeReadProcFile = async (target) => {
				if (target === "/proc/111/stat") {
					return formatLinuxStat({
						pid: 111,
						utime,
						rssPages: 2,
						startTime: 100,
					});
				}
				const err = new Error(`ENOENT: ${target}`) as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			};

			vi.setSystemTime(0);
			await sampleProcesses([111]);

			vi.setSystemTime(10_000);
			utime = 10;
			expect(requireMap(await sampleProcesses([111])).has(111)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	for (const [label, line] of [
		["missing parens", "111 node S 1 2 3 4"],
		["truncated fields", "111 (node) S 1 2 3"],
		["non-numeric utime", formatLinuxStat({ pid: 111, utime: "NaN" })],
		["negative rss", formatLinuxStat({ pid: 111, rssPages: -1 })],
		["non-numeric starttime", formatLinuxStat({ pid: 111, startTime: "bad" })],
	] as const) {
		it(`leaves ${label} Linux /proc/stat line unmeasured`, async () => {
			fakeReadProcFile = async () => line;
			expect(requireMap(await sampleProcesses([111])).has(111)).toBe(false);
		});
	}

	for (const code of ["ENOENT", "ESRCH", "EACCES", "EPERM"] as const) {
		it(`treats ${code} on /proc/<pid>/stat as unsampled without recording a failure`, async () => {
			fakeReadProcFile = async (target) => {
				if (target === "/proc/111/stat") {
					const err = new Error(`${code}: ${target}`) as NodeJS.ErrnoException;
					err.code = code;
					throw err;
				}
				const err = new Error("ENOENT") as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			};
			const sampled = requireMap(await sampleProcesses([111]));
			expect(sampled.size).toBe(0);
			expect(
				getDegradationSummary().find(
					(g) => g.kind === "resource-sampler-query-failed",
				),
			).toBeUndefined();
		});
	}

	it("treats unexpected procfs read failures (e.g. EIO) as unknown and records degradation", async () => {
		fakeReadProcFile = async (target) => {
			if (target === "/proc/111/stat") {
				const err = new Error("EIO: i/o error") as NodeJS.ErrnoException;
				err.code = "EIO";
				throw err;
			}
			const err = new Error("ENOENT") as NodeJS.ErrnoException;
			err.code = "ENOENT";
			throw err;
		};
		await expect(sampleProcesses([111])).resolves.toBeNull();
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "resource-sampler-query-failed",
			),
		).toMatchObject({
			latestReasons: [{ subject: "linux-procfs-process-table" }],
		});
	});

	it("caps dated Linux PID history and evicts the oldest entry", async () => {
		fakeReadProcFile = async (target) => {
			const match = /^\/proc\/(\d+)\/stat$/.exec(target);
			if (match) {
				const pid = Number(match[1]);
				return formatLinuxStat({ pid, rssPages: 1, startTime: String(pid) });
			}
			const err = new Error("ENOENT") as NodeJS.ErrnoException;
			err.code = "ENOENT";
			throw err;
		};
		await sampleProcesses(Array.from({ length: 4_097 }, (_, i) => i + 1));
		expect(__cpuHistorySizeForTests()).toBeLessThanOrEqual(4_096);
		expect(__cpuHistoryHasForTests(1, "1")).toBe(false);
		expect(__cpuHistoryHasForTests(4_097, "4097")).toBe(true);
	});

	// #6156: a read that was issued earlier can be recorded later.
	describe("late CPU observations (#6156)", () => {
		let reads: number[];
		let holds: Map<number, Promise<void>>;
		let startTimes: Map<number, number>;
		let ticks: () => number;

		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(0);
			reads = [];
			holds = new Map();
			startTimes = new Map();
			// One core: CLK_TCK is 100 here, so 1 tick per 10 ms of wall time.
			ticks = () => Math.floor(Date.now() / 10);
			fakeReadProcFile = async (target) => {
				const match = /^\/proc\/(\d+)\/stat$/.exec(target);
				if (!match) {
					const err = new Error("ENOENT") as NodeJS.ErrnoException;
					err.code = "ENOENT";
					throw err;
				}
				const pid = Number(match[1]);
				reads.push(pid);
				// Content is captured now; a hold only delays the resolution.
				const line = formatLinuxStat({
					pid,
					utime: ticks(),
					startTime: startTimes.get(pid) ?? 100,
				});
				const hold = holds.get(pid);
				holds.delete(pid);
				if (hold) await hold;
				return line;
			};
		});

		afterEach(() => vi.useRealTimers());

		it("keeps the liveness baseline when a heartbeat batch held by a slow sibling records late", async () => {
			const sibling = gate();
			holds.set(222, sibling.promise);
			const batch = sampleProcesses([111, 222]);
			await vi.advanceTimersByTimeAsync(50);
			const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
			await vi.advanceTimersByTimeAsync(150);
			sibling.release();
			const late = requireMap(await batch);
			await vi.advanceTimersByTimeAsync(1_000);

			await expect(verdict).resolves.toEqual({
				busy: true,
				measured: true,
				cpuPercent: 100,
			});
			// The late caller gets the newer observation, still marked as no rate.
			expect(late.get(111)).toEqual({
				rssBytes: 8192,
				cpuPercent: 0,
				cpuBaseline: true,
			});
			expect(late.has(222)).toBe(true);
			// One read per requested pid per call: no extra /proc reads.
			expect(reads).toEqual([111, 222, 111, 111]);
		});

		it("keeps the liveness baseline when the spawn sampler's own read resolves late", async () => {
			const slow = gate();
			holds.set(111, slow.promise);
			const sampler = startSpawnUsageSampler(111, 100, 60_000);
			await vi.advanceTimersByTimeAsync(150);
			const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
			await vi.advanceTimersByTimeAsync(40);
			slow.release();
			await vi.advanceTimersByTimeAsync(0);
			const usage = sampler.stop();
			expect(usage).toMatchObject({ sampleCount: 1, peakRssBytes: 8192 });
			expect(usage).not.toHaveProperty("avgCpuPercent");
			await vi.advanceTimersByTimeAsync(1_000);

			await expect(verdict).resolves.toEqual({
				busy: true,
				measured: true,
				cpuPercent: 100,
			});
			expect(reads).toEqual([111, 111, 111]);
		});

		it("stamps each row with its own read time, not the slow sibling's", async () => {
			const sibling = gate();
			holds.set(222, sibling.promise);
			const batch = sampleProcesses([111, 222]);
			await vi.advanceTimersByTimeAsync(1_000);
			sibling.release();
			await batch;
			await vi.advanceTimersByTimeAsync(100);

			const next = requireMap(await sampleProcesses([111]));
			expect(next.get(111)?.cpuPercent).toBeCloseTo(100);
		});

		it("ignores a late row of the previous process after pid reuse", async () => {
			const sibling = gate();
			holds.set(222, sibling.promise);
			const batch = sampleProcesses([111, 222]);
			await vi.advanceTimersByTimeAsync(50);
			startTimes.set(111, 999);
			await sampleProcesses([111]);
			sibling.release();
			const late = requireMap(await batch);

			expect(late.has(111)).toBe(false);
			expect(__cpuHistoryHasForTests(111, "100")).toBe(false);
			expect(__cpuHistoryHasForTests(111, "999")).toBe(true);
			await vi.advanceTimersByTimeAsync(1_000);
			const next = requireMap(await sampleProcesses([111]));
			expect(next.get(111)?.cpuPercent).toBeCloseTo(100);
		});

		it.each([
			["the same millisecond", 10_000],
			["a wall clock stepped back", 5_000],
		])("orders reads by issue, not by %s", async (_label, newerClock) => {
			let counter = 100;
			ticks = () => counter;
			vi.setSystemTime(10_000);
			const sibling = gate();
			holds.set(222, sibling.promise);
			const batch = sampleProcesses([111, 222]);
			await vi.advanceTimersByTimeAsync(0);
			vi.setSystemTime(newerClock);
			counter = 101;
			await sampleProcesses([111]);
			sibling.release();

			expect(requireMap(await batch).get(111)).toMatchObject({
				cpuBaseline: true,
			});
			vi.setSystemTime(newerClock + 1_000);
			counter = 201;
			const next = requireMap(await sampleProcesses([111]));
			expect(next.get(111)?.cpuPercent).toBeCloseTo(100);
		});

		it.each([
			["the same millisecond", 10_000],
			["a wall clock stepped back", 5_000],
		])(
			"reports no rate, not 0%%, for an in-order read at %s",
			async (_label, at) => {
				let counter = 100;
				ticks = () => counter;
				vi.setSystemTime(10_000);
				await sampleProcesses([111]);
				vi.setSystemTime(at);
				counter = 101;

				const second = requireMap(await sampleProcesses([111]));
				expect(second.get(111)).toMatchObject({ cpuBaseline: true });
			},
		);

		it("keeps the stored rate for a same-millisecond read", async () => {
			let counter = 100;
			ticks = () => counter;
			vi.setSystemTime(9_000);
			await sampleProcesses([111]);
			vi.setSystemTime(10_000);
			counter = 200;
			await sampleProcesses([111]);

			// An idle process: the counter has not moved either.
			const idle = requireMap(await sampleProcesses([111]));
			expect(idle.get(111)).toEqual({ rssBytes: 8192, cpuPercent: 100 });
			counter = 201;
			const tie = requireMap(await sampleProcesses([111]));
			expect(tie.get(111)).toEqual({ rssBytes: 8192, cpuPercent: 100 });

			// A counter decrease in the same millisecond is still a reset.
			counter = 150;
			expect(requireMap(await sampleProcesses([111])).has(111)).toBe(false);
		});

		it.each([
			["first", 0],
			["window", 999],
		])(
			"stays measured when the %s liveness read is overtaken",
			async (_label, at) => {
				const slow = gate();
				if (at === 0) holds.set(111, slow.promise);
				const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
				await vi.advanceTimersByTimeAsync(at);
				if (at > 0) holds.set(111, slow.promise);
				// 21 ms puts the overtaking read on a whole CPU tick.
				await vi.advanceTimersByTimeAsync(21);
				await sampleProcesses([111]);
				slow.release();
				await vi.advanceTimersByTimeAsync(1_000);

				await expect(verdict).resolves.toEqual({
					busy: true,
					measured: true,
					cpuPercent: 100,
				});
			},
		);

		it("is unmeasured when the window read only seeds a baseline", async () => {
			const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
			await vi.advanceTimersByTimeAsync(0);
			startTimes.set(111, 999);
			await vi.advanceTimersByTimeAsync(1_000);

			await expect(verdict).resolves.toEqual({
				busy: false,
				measured: false,
				cpuPercent: null,
			});
		});
	});

	it("samples Linux CPU bursts via sampleProcessTreeCpuPercent and startSpawnUsageSampler without pidusage", async () => {
		vi.useFakeTimers();
		try {
			let tick = 0;
			fakeReadProcFile = async (target) => {
				if (target === "/proc/555/stat") {
					const utime = tick * 50; // +500ms per 1s tick => 50% CPU
					tick++;
					return formatLinuxStat({
						pid: 555,
						utime,
						rssPages: 3,
						startTime: 10,
					});
				}
				const err = new Error("ENOENT") as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			};
			vi.setSystemTime(0);
			const verdictPromise = sampleProcessTreeCpuPercent(555, 1_000, 10);
			await vi.runAllTimersAsync();
			await expect(verdictPromise).resolves.toMatchObject({
				busy: true,
				measured: true,
			});

			const sampler = startSpawnUsageSampler(555, 1_000, 60_000);
			await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(1_000);
			const summary = sampler.stop();
			expect(summary).toMatchObject({ peakRssBytes: 12_288 });
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("sampleProcesses (Windows / guarded CIM path)", () => {
	beforeEach(() => {
		__resetCpuHistoryForTests();
		setPlatform("win32");
		resetDegradationLedger();
	});

	it("never calls pidusage on Windows — the whole point of the fix", async () => {
		fakeSpawn = () =>
			makeFakeChild({
				stdout: "111\t1024\t0\t0\t2026-08-30T00:00:00Z\r\n",
				code: 0,
			});
		await sampleProcesses([111]);
	});

	it("parses RSS (WorkingSetSize) from the CIM output; first tick reports cpu 0", async () => {
		// One row per pid: pid, workingSet, kernel100ns, user100ns, creationDate.
		const spawn = vi.fn(() =>
			makeFakeChild({
				stdout:
					"111\t4096\t0\t0\t2026-08-30T00:00:00Z\r\n222\t8192\t0\t0\t2026-08-30T00:00:01Z\r\n",
				code: 0,
			}),
		);
		fakeSpawn = spawn;

		const result = requireMap(await sampleProcesses([111, 222]));
		expect(spawn).toHaveBeenCalledExactlyOnceWith(
			expect.any(String),
			expect.arrayContaining([
				expect.stringContaining("WorkingSetSize"),
				expect.stringContaining("KernelModeTime"),
				expect.stringContaining("UserModeTime"),
			]),
			expect.any(Object),
		);
		expect(result.get(111)).toEqual({
			rssBytes: 4096,
			cpuPercent: 0,
			cpuBaseline: true,
		});
		expect(result.get(222)).toEqual({
			rssBytes: 8192,
			cpuPercent: 0,
			cpuBaseline: true,
		});
	});

	it("computes CPU% from the kernel+user delta over elapsed wall time on the second tick", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(0);
			// Tick 1: cumulative CPU time = 0 (kernel=0,user=0). Seeds history.
			fakeSpawn = () =>
				makeFakeChild({
					stdout: "111\t4096\t0\t0\t2026-08-30T00:00:00Z\r\n",
					code: 0,
				});
			const first = requireMap(await sampleProcesses([111]));
			expect(first.get(111)).toEqual({
				rssBytes: 4096,
				cpuPercent: 0,
				cpuBaseline: true,
			});

			// 10s of wall time elapses; the process burned 5s of CPU.
			// UserModeTime is in 100 ns units → 5000 ms = 5000 * 1e4 = 5e7 units.
			vi.setSystemTime(10_000);
			fakeSpawn = () =>
				makeFakeChild({
					stdout: "111\t4096\t0\t50000000\t2026-08-30T00:00:00Z\r\n",
					code: 0,
				});
			const second = requireMap(await sampleProcesses([111]));
			// 5000 ms CPU / 10000 ms wall * 100 = 50%.
			expect(second.get(111)?.cpuPercent).toBeCloseTo(50);
			expect(second.get(111)?.rssBytes).toBe(4096);
		} finally {
			vi.useRealTimers();
		}
	});

	it("invalidates CPU history when Windows reuses a PID", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(0);
			fakeSpawn = () =>
				makeFakeChild({ stdout: "111\t4096\t0\t0\t2026-08-30T00:00:00Z\r\n" });
			await sampleProcesses([111]);
			vi.setSystemTime(10_000);
			fakeSpawn = () =>
				makeFakeChild({
					stdout: "111\t4096\t0\t50000000\t2026-08-30T00:01:00Z\r\n",
				});
			const replacement = requireMap(await sampleProcesses([111]));
			// The large inherited counter delta belongs to the predecessor. A
			// replacement starts at zero instead of appearing busy.
			expect(replacement.get(111)?.cpuPercent).toBe(0);
			expect(__cpuHistoryHasForTests(111, "2026-08-30T00:00:00Z")).toBe(false);
			expect(__cpuHistoryHasForTests(111, "2026-08-30T00:01:00Z")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("treats a Windows counter reset as unmeasured for that tick", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(0);
			fakeSpawn = () =>
				makeFakeChild({
					stdout: "111\t4096\t10000000\t0\t2026-08-30T00:00:00Z\r\n",
				});
			await sampleProcesses([111]);
			vi.setSystemTime(10_000);
			fakeSpawn = () =>
				makeFakeChild({ stdout: "111\t4096\t0\t0\t2026-08-30T00:00:00Z\r\n" });
			expect(requireMap(await sampleProcesses([111])).has(111)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	// Every row here is a WELL-FORMED table line (the right column count, tab
	// separated) carrying ONE unusable value, so the assertion exercises the
	// per-column rejection rather than passing because the whole line failed to
	// parse — the CSV spelling these used to carry would have been rejected
	// wholesale by the tab parser and passed vacuously (#2443).
	for (const [label, row] of [
		["empty kernel", "111\t4096\t\t0\t2026-08-30T00:00:00Z"],
		["empty user", "111\t4096\t0\t\t2026-08-30T00:00:00Z"],
		["nonfinite kernel", "111\t4096\tNaN\t0\t2026-08-30T00:00:00Z"],
		["nonfinite user", "111\t4096\t0\tInfinity\t2026-08-30T00:00:00Z"],
		["negative kernel", "111\t4096\t-1\t0\t2026-08-30T00:00:00Z"],
		["negative user", "111\t4096\t0\t-1\t2026-08-30T00:00:00Z"],
		["negative RSS", "111\t-1\t0\t0\t2026-08-30T00:00:00Z"],
		["missing creation identity", "111\t4096\t0\t0\t"],
	] as const) {
		it(`leaves ${label} Windows usage unmeasured`, async () => {
			fakeSpawn = () => makeFakeChild({ stdout: `${row}\r\n` });
			expect(requireMap(await sampleProcesses([111])).has(111)).toBe(false);
		});
	}

	it("refuses an over-bound table instead of evicting into apparent absence", async () => {
		const rows = Array.from(
			{ length: 4_097 },
			(_, index) => `${index + 1}\t1\t0\t0\t2026-08-30T00:00:${index}Z`,
		).join("\r\n");
		fakeSpawn = () => makeFakeChild({ stdout: rows });
		await expect(
			sampleProcesses(Array.from({ length: 4_097 }, (_, i) => i + 1)),
		).resolves.toBeNull();
		expect(__cpuHistorySizeForTests()).toBe(0);
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "process-snapshot-cap-reached",
			),
		).toMatchObject({ count: 1 });
	});

	it("marks a missing target unmeasured while tolerating missing descendants", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(0);
			const outputs = [
				"111\t1\t4096\t0\t0\t2026-08-30T00:00:00Z\r\n200\t111\t\t\t\t\r\n",
				"200\t111\t4096\t0\t50000000\t2026-08-30T00:00:00Z\r\n",
			];
			const spawn = vi.fn(() =>
				makeFakeChild({ stdout: outputs.shift() ?? "" }),
			);
			fakeSpawn = spawn;
			const resultPromise = sampleProcessTreeCpuPercent(111, 1, 10);
			await vi.runAllTimersAsync();
			await expect(resultPromise).resolves.toMatchObject({
				busy: false,
				measured: false,
				cpuPercent: null,
			});
			expect(spawn).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("measures a present target when a descendant has no usage row", async () => {
		vi.useFakeTimers();
		try {
			const row =
				"111\t1\t4096\t0\t0\t2026-08-30T00:00:00Z\r\n200\t111\t\t\t\t\r\n";
			fakeSpawn = () => makeFakeChild({ stdout: row });
			const resultPromise = sampleProcessTreeCpuPercent(111, 1, 10);
			await vi.runAllTimersAsync();
			await expect(resultPromise).resolves.toEqual({
				busy: false,
				measured: true,
				cpuPercent: 0,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	// --- Crash regression: the sampler must NEVER throw/reject (#533, #620) ---

	it("RESOLVES (never rejects) when spawn throws SYNCHRONOUSLY — the spawn UNKNOWN crash vector", async () => {
		fakeSpawn = () => {
			// This is exactly what pidusage's unguarded internal spawn does under
			// Windows handle/commit pressure: throw `spawn UNKNOWN` synchronously.
			const err = new Error("spawn UNKNOWN") as Error & {
				errno: number;
				code: string;
				syscall: string;
			};
			err.errno = -4094;
			err.code = "UNKNOWN";
			err.syscall = "spawn";
			throw err;
		};

		await expect(sampleProcesses([111])).resolves.toBeNull();
		const result = await sampleProcesses([111]);
		expect(result).toBeNull();
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "resource-sampler-query-failed",
			),
		).toMatchObject({
			count: 1,
			latestReasons: [{ subject: "windows-process-table" }],
		});
	});

	it("RESOLVES when the child emits an async 'error' event (e.g. ENOENT)", async () => {
		fakeSpawn = () => makeFakeChild({ emitError: true });
		await expect(sampleProcesses([111])).resolves.toBeNull();
	});

	it("reports an errored outcome when the child exits non-zero with garbage stdout", async () => {
		fakeSpawn = () =>
			makeFakeChild({ stdout: "not-a-table-line\r\n<<broken>>\r\n", code: 1 });
		await expect(sampleProcesses([111])).resolves.toBeNull();
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "resource-sampler-query-failed",
			),
		).toMatchObject({
			count: 1,
			latestReasons: [
				{
					subject: "windows-process-table",
					reason: "process-table query exit-error (exit code 1)",
				},
			],
		});
	});

	it("does not settle a timed-out sampler query until the tree-kill hook reports the child's fate", async () => {
		vi.useFakeTimers();
		let release!: (outcome: "gone") => void;
		timeoutControl.handler = async () =>
			new Promise<"gone">((resolve) => {
				release = resolve;
			});
		fakeSpawn = () => makeFakeChild({ holdOpen: true });
		let settled = false;
		const query = sampleProcesses([111]).then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(2_000);
		expect(timeoutControl.called).toBe(true);
		expect(settled).toBe(false);
		release("gone");
		await query;
		expect(settled).toBe(true);
	});

	it("uses one CIM query per tick and samples only the target and its descendants", async () => {
		vi.useFakeTimers();
		try {
			const startedAt = "2026-08-30T00:00:00Z";
			const spawn = vi.fn((_command: unknown, args: string[]) => {
				const query = args[3];
				if (query.includes("ParentProcessId") && /\bWHERE\b/i.test(query)) {
					return makeFakeChild({ code: 1 });
				}
				const rows = query.includes("ParentProcessId")
					? query.includes("WorkingSetSize")
						? [
								`111\t1\t100\t0\t0\t${startedAt}`,
								`222\t111\t\t\t\t`,
								`333\t222\t300\t0\t0\t${startedAt}`,
								`444\t1\t900\t0\t0\t${startedAt}`,
							]
						: ["111\t1", "222\t111", "333\t222", "444\t1"]
					: [`111\t100\t0\t0\t${startedAt}`, `333\t300\t0\t0\t${startedAt}`];
				return makeFakeChild({ stdout: rows.join("\r\n") });
			});
			fakeSpawn = (...args) => spawn(args[0], args[1] as string[]);
			const sampler = startSpawnUsageSampler(111, 750, 60_000);
			await vi.advanceTimersByTimeAsync(0);
			expect(spawn).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(750);
			expect(spawn).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(750);
			expect(spawn).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(0);
			expect(sampler.stop()).toMatchObject({
				sampleCount: 2,
				peakRssBytes: 400,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not turn a failed descendant process-table query into an empty tree", async () => {
		fakeSpawn = () => makeFakeChild({ emitError: true });
		vi.useFakeTimers();
		try {
			const sampler = startSpawnUsageSampler(999, 100, 60_000);
			await vi.advanceTimersByTimeAsync(100);
			expect(sampler.stop()).toEqual({ sampleCount: 0, reason: "unavailable" });
			expect(
				getDegradationSummary().find(
					(g) => g.kind === "resource-sampler-query-failed",
				),
			).toMatchObject({
				count: 1,
				latestReasons: [{ subject: "windows-descendant-process-table" }],
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("returns an empty map and never spawns for an empty pid list", async () => {
		const spy = vi.fn(() => makeFakeChild({ stdout: "" }));
		fakeSpawn = spy;
		const result = requireMap(await sampleProcesses([]));
		expect(result.size).toBe(0);
		expect(spy).not.toHaveBeenCalled();
	});
});

/**
 * #6156 on Windows and macOS: the shared process-table owner runs one
 * acquisition at a time and stamps each with its own start and generation, so a
 * held query cannot be recorded after a newer one. These pin that.
 */
describe("#6156 a held process-table query keeps the busy pid's baseline", () => {
	beforeEach(() => {
		__resetCpuHistoryForTests();
		resetDegradationLedger();
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});
	afterEach(() => vi.useRealTimers());

	for (const platform of ["win32", "darwin"] as const) {
		for (const caller of ["heartbeat batch", "spawn sampler"] as const) {
			it(`${platform}: ${caller} beside the liveness read`, async () => {
				setPlatform(platform);
				const slow = gate();
				let queries = 0;
				fakeSpawn = () => {
					// One core: CPU time equals wall time when the query starts.
					const cpuMs = Date.now();
					const stdout =
						platform === "win32"
							? `111\t1\t4096\t0\t${cpuMs * 10_000}\t2026-08-30T00:00:00Z\r\n222\t1\t4096\t0\t0\t2026-08-30T00:00:00Z\r\n`
							: posixRows([
									{
										pid: 111,
										cpuTime: `0:${(cpuMs / 1000).toFixed(2).padStart(5, "0")}`,
									},
									{ pid: 222 },
								]);
					return makeFakeChild({
						stdout,
						...(queries++ === 0 ? { gate: slow.promise } : {}),
					});
				};
				const sampler =
					caller === "spawn sampler"
						? startSpawnUsageSampler(111, 100, 60_000)
						: undefined;
				const batch = sampler ? undefined : sampleProcesses([111, 222]);
				await vi.advanceTimersByTimeAsync(150);
				const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
				await vi.advanceTimersByTimeAsync(100);
				slow.release();
				await batch;
				await vi.advanceTimersByTimeAsync(0);
				sampler?.stop();
				await vi.advanceTimersByTimeAsync(1_000);

				const result = await verdict;
				expect(result).toMatchObject({ busy: true, measured: true });
				expect(result.cpuPercent).toBeCloseTo(100, 0);
			});
		}
	}

	it("keeps a measured busy child when a new child only seeds a baseline", async () => {
		setPlatform("win32");
		const startedAt = "2026-08-30T00:00:00Z";
		let queries = 0;
		fakeSpawn = () => {
			const later = queries++ > 0;
			return makeFakeChild({
				stdout: [
					`111\t1\t4096\t0\t0\t${startedAt}`,
					`200\t111\t4096\t0\t${later ? 10_000_000 : 0}\t${startedAt}`,
					...(later ? [`300\t111\t4096\t0\t10000000\t${startedAt}`] : []),
				].join("\r\n"),
			});
		};
		const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
		await vi.runAllTimersAsync();

		await expect(verdict).resolves.toEqual({
			busy: true,
			measured: true,
			cpuPercent: 100,
		});
	});
});

/**
 * #2358: a liveness verdict answers "is this process working RIGHT NOW", so it
 * may only be read from the window this function itself brackets.
 *
 * Both platform samplers report a RATE between two observations, and the FIRST
 * observation of a pair is whatever the previous caller left behind — the
 * heartbeat sampler (clients/quiet-window.ts) reads every recorded LSP child
 * once per tick, and pidusage keeps 60 s of per-pid history. So the first read
 * can carry a burn the process has already stopped doing. Measured against the
 * real thing before this suite was written: a child that burned one core for
 * 1.5 s and then idled was reported `{busy:true, cpuPercent:46.5}` 1.6 s after
 * it had gone completely idle, because the verdict folded that first read in.
 */
describe("#2358 sampleProcessTreeCpuPercent — the verdict is the sample window", () => {
	beforeEach(() => {
		__resetCpuHistoryForTests();
		resetDegradationLedger();
	});

	it("POSIX: a process idle across the window is flat, whatever its history carries", async () => {
		setPlatform("darwin");
		vi.useFakeTimers();
		try {
			fakeSpawn = () =>
				makeFakeChild({
					stdout: posixRows([{ pid: 111, cpuTime: "0:01.00" }]),
				});
			const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
			await vi.runAllTimersAsync();
			await expect(verdict).resolves.toEqual({
				busy: false,
				measured: true,
				cpuPercent: 0,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("POSIX: a thirty-day window is armed at the timer ceiling, not 1 ms", async () => {
		setPlatform("darwin");
		let calls = 0;
		fakeSpawn = () =>
			makeFakeChild({
				stdout: posixRows([
					{ pid: 111, cpuTime: calls++ === 0 ? "0:00.00" : "0:01.00" },
				]),
			});
		vi.useFakeTimers();
		try {
			const spy = vi.spyOn(globalThis, "setTimeout");
			const verdict = sampleProcessTreeCpuPercent(111, 2_592_000_000, 10);
			await vi.runAllTimersAsync();
			await verdict;
			const delays = spy.mock.calls.map((call) => Number(call[1]));
			expect(delays).toContain(2_147_483_647);
			expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
		} finally {
			vi.useRealTimers();
		}
	});

	it("POSIX: a process burning across the window is busy on the window read alone", async () => {
		setPlatform("darwin");
		let calls = 0;
		fakeSpawn = () =>
			makeFakeChild({
				stdout: posixRows([
					{ pid: 111, cpuTime: calls++ === 0 ? "0:00.00" : "0:01.00" },
				]),
			});
		vi.useFakeTimers();
		try {
			const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
			await vi.runAllTimersAsync();
			await expect(verdict).resolves.toEqual({
				busy: true,
				measured: true,
				cpuPercent: 100,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("Windows: the same verdict against a heartbeat-seeded CPU baseline", async () => {
		setPlatform("win32");
		vi.useFakeTimers();
		try {
			vi.setSystemTime(0);
			// The heartbeat's own read seeds this pid's baseline at 0 ms of CPU.
			fakeSpawn = () =>
				makeFakeChild({ stdout: "111\t4096\t0\t0\t2026-08-30T00:00:00Z\r\n" });
			await sampleProcesses([111]);
			// A second later the server has burned 800 ms of CPU and stopped: the
			// discriminator's baseline read differences 800 ms over 1000 ms of wall
			// clock (80%), and its window read sees the counter stand still.
			vi.setSystemTime(1_000);
			const spawn = vi.fn((_command: unknown, args: string[]) => {
				const query = args[3];
				if (query.includes("ParentProcessId") && /\bWHERE\b/i.test(query)) {
					return makeFakeChild({ code: 1 });
				}
				const stdout = query.includes("ParentProcessId")
					? query.includes("WorkingSetSize")
						? "111\t1\t4096\t0\t8000000\t2026-08-30T00:00:00Z\r\n"
						: "111\t1\r\n"
					: "111\t4096\t0\t8000000\t2026-08-30T00:00:00Z\r\n";
				return makeFakeChild({ stdout });
			});
			fakeSpawn = (...args) => spawn(args[0], args[1] as string[]);
			const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
			await vi.runAllTimersAsync();
			await expect(verdict).resolves.toEqual({
				busy: false,
				measured: true,
				cpuPercent: 0,
			});
			expect(spawn).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("resource-sampler: fire-and-forget CIM spawns are unref'd (#1155)", () => {
	// Mirrors tests/clients/instance-reaper-unref.test.ts's shape (#1153/#1160):
	// a piped, `data`-listener-attached child re-references the libuv loop even
	// after `child.unref()` unless its stdout pipe is unref'd too — this module
	// uses the same query seam for explicit PID and tree reads.
	beforeEach(() => {
		__resetCpuHistoryForTests();
		setPlatform("win32");
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("sampleProcesses (sampleProcessesWindows) unrefs its CIM child + stdout", async () => {
		const spawned: ReturnType<typeof makeFakeChild>[] = [];
		fakeSpawn = () => {
			const child = makeFakeChild({
				stdout: "111\t4096\t0\t0\t2026-08-30T00:00:00Z\r\n",
				code: 0,
			});
			spawned.push(child);
			return child;
		};

		await sampleProcesses([111]);

		expect(spawned.length).toBeGreaterThanOrEqual(1);
		for (const child of spawned) {
			expect(child.unref).toHaveBeenCalled();
			expect(child.stdout.unref).toHaveBeenCalled();
		}
	});

	it("startSpawnUsageSampler unrefs its CIM child + stdout", async () => {
		vi.useFakeTimers();
		const spawned: ReturnType<typeof makeFakeChild>[] = [];
		fakeSpawn = () => {
			const child = makeFakeChild({ stdout: "", code: 0 });
			spawned.push(child);
			return child;
		};

		const sampler = startSpawnUsageSampler(999, 100, 60_000);
		await vi.advanceTimersByTimeAsync(100); // first lazy tick
		sampler.stop();

		expect(spawned.length).toBeGreaterThanOrEqual(1);
		for (const child of spawned) {
			expect(child.unref).toHaveBeenCalled();
			expect(child.stdout.unref).toHaveBeenCalled();
		}
	});
});

describe("startSpawnUsageSampler", () => {
	beforeEach(() => {
		// Force POSIX so the tick samples the bare pid via the shared ps
		// snapshot (no CIM descendant lookup).
		setPlatform("darwin");
		__resetCpuHistoryForTests();
		resetDegradationLedger();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("returns a no-op sampler (stop() => null) for an undefined/invalid pid", () => {
		expect(startSpawnUsageSampler(undefined, 100, 60_000).stop()).toBeNull();
		expect(startSpawnUsageSampler(0, 100, 60_000).stop()).toBeNull();
		expect(startSpawnUsageSampler(-5, 100, 60_000).stop()).toBeNull();
	});

	it("waits one full interval before the first query and never queries at start (#6358)", async () => {
		let calls = 0;
		const spawn = vi.fn(() =>
			makeFakeChild({
				stdout: posixRows([
					{
						pid: 555,
						rssKb: 1000,
						cpuTime: calls++ === 0 ? "0:00.00" : "0:01.00",
					},
				]),
			}),
		);
		fakeSpawn = spawn;

		const sampler = startSpawnUsageSampler(555, 300, 60_000);
		await vi.advanceTimersByTimeAsync(0);
		expect(spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(299);
		expect(spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(spawn).toHaveBeenCalledTimes(1);

		const summary = sampler.stop();
		expect(summary).toMatchObject({
			sampleCount: 1,
			peakRssBytes: 1000 * 1024,
		});
	});

	it("samples on each lazy poll tick and aggregates into a summary", async () => {
		let calls = 0;
		fakeSpawn = () =>
			makeFakeChild({
				stdout: posixRows([
					{ pid: 555, rssKb: 1000, cpuTime: `0:0${calls++}.00` },
				]),
			});

		const sampler = startSpawnUsageSampler(555, 300, 60_000);
		await vi.advanceTimersByTimeAsync(950);

		const summary = sampler.stop();
		expect(summary).not.toBeNull();
		expect(
			summary && "sampleCount" in summary && summary.sampleCount,
		).toBeGreaterThanOrEqual(2);
		expect(summary).toMatchObject({ peakRssBytes: 1000 * 1024 });
	});

	it("stop() before any tick lands returns an explicit short-lived unsampled result (never zero CPU/RSS)", () => {
		const spawn = vi.fn(() => makeFakeChild({ holdOpen: true }));
		fakeSpawn = spawn;
		const sampler = startSpawnUsageSampler(555, 100, 60_000);
		expect(sampler.stop()).toEqual({ sampleCount: 0, reason: "short-lived" });
		expect(spawn).not.toHaveBeenCalled();
	});

	it("PI_LENS_SPAWN_USAGE=0 disables optional spawn sampling without touching heartbeat reads", async () => {
		process.env.PI_LENS_SPAWN_USAGE = "0";
		const spawn = vi.fn(() =>
			makeFakeChild({ stdout: posixRows([{ pid: 555, rssKb: 1000 }]) }),
		);
		fakeSpawn = spawn;
		const sampler = startSpawnUsageSampler(555, 300, 60_000);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(spawn).not.toHaveBeenCalled();
		expect(sampler.stop()).toEqual({ sampleCount: 0, reason: "disabled" });

		// Heartbeat usage keeps working with the optional spawn sampler off.
		const heartbeat = requireMap(await sampleProcesses([555]));
		expect(heartbeat.get(555)).toEqual({
			cpuPercent: 0,
			rssBytes: 1000 * 1024,
			cpuBaseline: true,
		});
	});

	it("a poll tick that rejects is silently skipped and stays explicitly unsampled", async () => {
		fakeSpawn = () => makeFakeChild({ emitError: true });

		const sampler = startSpawnUsageSampler(555, 300, 60_000);
		await vi.advanceTimersByTimeAsync(700);

		expect(sampler.stop()).toEqual({ sampleCount: 0, reason: "unavailable" });
	});

	it("stop() is idempotent — calling it twice returns the same result and doesn't throw", async () => {
		fakeSpawn = () =>
			makeFakeChild({ stdout: posixRows([{ pid: 555, rssKb: 500 }]) });
		const sampler = startSpawnUsageSampler(555, 300, 60_000);
		await vi.advanceTimersByTimeAsync(300);

		const first = sampler.stop();
		const second = sampler.stop();
		expect(second).toEqual(first);
	});
});

/**
 * #2968 (external report, Windows 11 24H2): the sampler had no backpressure of
 * any kind. `setInterval(() => void tick(), 750)` started a tick whether or not
 * the previous one had settled, and nothing ever expired the timer — only the
 * bracketed child's own settle (`exit`/`close`/`error` in safe-spawn) stopped
 * it. Three `opengrep.exe` and one `typos-lsp.exe` that hung for 5-6.4 hours
 * therefore kept polling, and because ONE Windows tick was two `powershell.exe`
 * CIM queries (descendant walk + usage read) plus a `taskkill.exe` whenever a
 * query blows `RESOURCE_SAMPLE_QUERY_TIMEOUT_MS`, the host ended up parenting
 * 234 live processes (~10GB). The reporter's own rate check: one child, 3.3s,
 * powershell/taskkill 1 -> 13 unpatched, 1 -> 1 with the sampler short-circuited.
 *
 * Each test below pins one of the three bounds. They run on the POSIX
 * (`pidusage`) path except where the assertion is about the spawned query
 * children, which only exist on the Windows path; the bounds themselves live
 * in platform-independent code, so a Linux CI lane genuinely exercises them.
 */
describe("#2968 startSpawnUsageSampler backpressure", () => {
	beforeEach(() => {
		setPlatform("darwin");
		__resetCpuHistoryForTests();
		resetDegradationLedger();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("skips a poll tick while the previous one is still in flight", async () => {
		const spawned: ReturnType<typeof makeFakeChild>[] = [];
		fakeSpawn = () => {
			const child = makeFakeChild({ holdOpen: true }); // query never answers
			spawned.push(child);
			return child;
		};
		const sampler = startSpawnUsageSampler(555, 100, 60_000);

		await vi.advanceTimersByTimeAsync(700);

		expect(spawned.length).toBe(1);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "resource-sampler-tick-overlapped",
			)?.count,
		).toBeGreaterThanOrEqual(4);
		expect(sampler.stop()).toEqual({ sampleCount: 0, reason: "unavailable" });
	});

	it("starts no second process-table query while the first is unsettled (Windows path)", async () => {
		setPlatform("win32");
		const spawned: ReturnType<typeof makeFakeChild>[] = [];
		fakeSpawn = () => {
			const child = makeFakeChild({ holdOpen: true }); // query never answers
			spawned.push(child);
			return child;
		};
		const sampler = startSpawnUsageSampler(999, 100, 60_000);

		await vi.advanceTimersByTimeAsync(1_500);

		expect(spawned.length).toBe(1);
		sampler.stop();
	});

	it("stops polling at its lifetime cap and still returns what it gathered", async () => {
		const spawn = vi.fn(() =>
			makeFakeChild({
				stdout: posixRows([{ pid: 555, rssKb: 2048, cpuTime: "0:00.00" }]),
			}),
		);
		fakeSpawn = spawn;
		const sampler = startSpawnUsageSampler(555, 300, 1_000);

		await vi.advanceTimersByTimeAsync(1_000);
		const callsAtCap = spawn.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000);

		expect(spawn.mock.calls.length).toBe(callsAtCap);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "resource-sampler-lifetime-capped",
			)?.count,
		).toBe(1);
		const summary = sampler.stop();
		expect(summary).toMatchObject({
			peakRssBytes: 2048 * 1024,
		});
	});

	it("backs the interval off to the ceiling once the child outlives the short-lived window", async () => {
		const spawnedAt: number[] = [];
		const spawn = vi.fn(() => {
			spawnedAt.push(Date.now());
			return makeFakeChild({ stdout: posixRows([{ pid: 555, rssKb: 10 }]) });
		});
		fakeSpawn = spawn;
		const sampler = startSpawnUsageSampler(555, 300, 60_000);

		await vi.advanceTimersByTimeAsync(12_000);
		sampler.stop();

		// Literal expectations, not the module's own constants: a test that
		// recomputes the interval from the values it is pinning would follow any
		// edit to them instead of catching it.
		const gaps = spawnedAt.slice(1).map((at, i) => at - spawnedAt[i]);
		expect(gaps.slice(0, 8)).toEqual([300, 300, 300, 300, 300, 300, 300, 300]);
		expect(gaps.slice(8)).toEqual([600, 1_200, 2_400, 4_800]);
		expect(Math.max(...gaps)).toBe(4_800);
		expect(spawnedAt.length).toBeLessThan(20);
	});
});
