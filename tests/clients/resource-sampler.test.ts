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

const pidusageMock = vi.fn();
vi.mock("pidusage", () => ({
	default: (...args: unknown[]) => pidusageMock(...args),
}));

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
	queueMicrotask(() => {
		if (opts.holdOpen) return;
		if (opts.emitError) {
			handlers.get("error")?.(new Error("spawn failed (async)"));
			return;
		}
		if (opts.stdout) {
			for (const cb of dataCbs) cb(Buffer.from(opts.stdout));
		}
		handlers.get("close")?.(opts.code ?? 0, null);
	});
	return child;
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

describe("sampleProcesses (POSIX / pidusage path)", () => {
	beforeEach(() => {
		pidusageMock.mockReset();
		setPlatform("darwin");
	});

	it("returns an empty map and never calls pidusage for an empty pid list", async () => {
		const result = requireMap(await sampleProcesses([]));
		expect(result.size).toBe(0);
		expect(pidusageMock).not.toHaveBeenCalled();
	});

	it("maps resolved stats back onto their numeric pid", async () => {
		pidusageMock.mockResolvedValue({
			"111": { cpu: 12.5, memory: 1024 },
			"222": { cpu: 0, memory: 2048 },
		});

		const result = requireMap(await sampleProcesses([111, 222]));
		expect(result.get(111)).toEqual({ cpuPercent: 12.5, rssBytes: 1024 });
		expect(result.get(222)).toEqual({ cpuPercent: 0, rssBytes: 2048 });
	});

	it("leaves a pid absent from the result when pidusage can't resolve it", async () => {
		pidusageMock.mockResolvedValue({ "111": { cpu: 5, memory: 512 } });

		const result = requireMap(await sampleProcesses([111, 999]));
		expect(result.has(111)).toBe(true);
		expect(result.has(999)).toBe(false);
	});

	for (const [label, stats] of [
		["NaN CPU", { cpu: Number.NaN, memory: 512 }],
		["infinite CPU", { cpu: Number.POSITIVE_INFINITY, memory: 512 }],
		["negative CPU", { cpu: -1, memory: 512 }],
		["infinite memory", { cpu: 2, memory: Number.POSITIVE_INFINITY }],
		["negative memory", { cpu: 2, memory: -1 }],
	] as const) {
		it(`leaves ${label} usage unmeasured`, async () => {
			pidusageMock.mockResolvedValue({ "111": stats });
			expect(requireMap(await sampleProcesses([111])).has(111)).toBe(false);
		});
	}

	it("treats a rejected pidusage query as unknown, not an empty map", async () => {
		pidusageMock.mockRejectedValue(new Error("boom"));

		await expect(sampleProcesses([111])).resolves.toBeNull();
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "resource-sampler-query-failed",
			),
		).toMatchObject({
			latestReasons: [{ subject: "posix-pidusage-process-table" }],
		});
	});

	// #5261: the session-start global-bin-dir prime made a short-lived npm child
	// the only tracked pid; it exits before the first tick and pidusage rejects
	// with "No matching pid found" when EVERY pid is gone. That is the documented
	// "exited, so absent" outcome, not a failed process-table query, and it was
	// landing a resource-sampler-query-failed row in the degradation ledger (the
	// 1892 scanner-freshness witness went red on exactly that row).
	it("treats a batch whose every pid already exited as unsampled, not a query failure", async () => {
		pidusageMock.mockRejectedValue(new Error("No matching pid found"));

		const sampled = requireMap(await sampleProcesses([111]));
		expect(sampled.size).toBe(0);
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "resource-sampler-query-failed",
			),
		).toBeUndefined();
	});

	it("de-duplicates and drops invalid pids before sampling", async () => {
		pidusageMock.mockResolvedValue({ "111": { cpu: 1, memory: 1 } });

		await sampleProcesses([111, 111, -1, Number.NaN, 0]);
		expect(pidusageMock).toHaveBeenCalledWith([111]);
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
		pidusageMock.mockReset();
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
		expect(pidusageMock).not.toHaveBeenCalled();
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
			expect(pidusageMock).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("sampleProcesses (Windows / guarded CIM path)", () => {
	beforeEach(() => {
		pidusageMock.mockReset();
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
		expect(pidusageMock).not.toHaveBeenCalled();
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
		pidusageMock.mockReset();
		__resetCpuHistoryForTests();
		resetDegradationLedger();
	});

	it("POSIX: a process idle across the window is flat, whatever its history carries", async () => {
		setPlatform("darwin");
		// What real pidusage returns for the "burned, then wedged" child: the
		// baseline read averages in the burn since the heartbeat's observation,
		// the window read sees an idle process.
		pidusageMock
			.mockResolvedValueOnce({ "111": { cpu: 46.5, memory: 4096 } })
			.mockResolvedValueOnce({ "111": { cpu: 0, memory: 4096 } });
		vi.useFakeTimers();
		try {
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

	// #4907: Node arms a timer delay above 2^31-1 ms (24.8 days) as 1 ms, so a
	// 30-day PI_LENS_LSP_NOTIFY_STALL_CPU_SAMPLE_MS made the second read land at
	// once and the "window" no window: a busy server read flat and was torn down.
	it("POSIX: a thirty-day window is armed at the timer ceiling, not 1 ms", async () => {
		setPlatform("darwin");
		pidusageMock
			.mockResolvedValueOnce({ "111": { cpu: 0, memory: 4096 } })
			.mockResolvedValueOnce({ "111": { cpu: 95, memory: 4096 } });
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
		// The mirror case, and the one that keeps the fix honest: the baseline
		// read is the 0% a freshly-seeded pid reports, so a BUSY verdict can only
		// come from the window read.
		pidusageMock
			.mockResolvedValueOnce({ "111": { cpu: 0, memory: 4096 } })
			.mockResolvedValueOnce({ "111": { cpu: 95, memory: 4096 } });
		vi.useFakeTimers();
		try {
			const verdict = sampleProcessTreeCpuPercent(111, 1_000, 10);
			await vi.runAllTimersAsync();
			await expect(verdict).resolves.toEqual({
				busy: true,
				measured: true,
				cpuPercent: 95,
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
		pidusageMock.mockReset();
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
		pidusageMock.mockReset();
		// Force POSIX so the tick samples the bare pid via pidusage (no CIM
		// descendant lookup) — keeps these focused on the accumulate/bracket
		// logic; the Windows sampling path is covered above.
		setPlatform("darwin");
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
		pidusageMock.mockResolvedValue({ "555": { cpu: 10, memory: 1000 } });

		const sampler = startSpawnUsageSampler(555, 100, 60_000);
		await vi.advanceTimersByTimeAsync(0);
		expect(pidusageMock).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(99);
		expect(pidusageMock).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(pidusageMock).toHaveBeenCalledTimes(1);

		const summary = sampler.stop();
		expect(summary).toMatchObject({
			sampleCount: 1,
			peakCpuPercent: 10,
			peakRssBytes: 1000,
		});
	});

	it("samples on each lazy poll tick and aggregates into a summary", async () => {
		pidusageMock.mockResolvedValue({ "555": { cpu: 10, memory: 1000 } });

		const sampler = startSpawnUsageSampler(555, 100, 60_000);
		await vi.advanceTimersByTimeAsync(350); // first tick at 100ms + two more

		const summary = sampler.stop();
		expect(summary).not.toBeNull();
		expect(
			summary && "sampleCount" in summary && summary.sampleCount,
		).toBeGreaterThanOrEqual(2);
		expect(summary).toMatchObject({ peakCpuPercent: 10, peakRssBytes: 1000 });
	});

	it("stop() before any tick lands returns an explicit short-lived unsampled result (never zero CPU/RSS)", () => {
		pidusageMock.mockImplementation(() => new Promise(() => {})); // never resolves
		const sampler = startSpawnUsageSampler(555, 100, 60_000);
		expect(sampler.stop()).toEqual({ sampleCount: 0, reason: "short-lived" });
	});

	it("PI_LENS_SPAWN_USAGE=0 disables optional spawn sampling without touching heartbeat reads", async () => {
		process.env.PI_LENS_SPAWN_USAGE = "0";
		pidusageMock.mockResolvedValue({ "555": { cpu: 10, memory: 1000 } });
		const sampler = startSpawnUsageSampler(555, 100, 60_000);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(pidusageMock).not.toHaveBeenCalled();
		expect(sampler.stop()).toEqual({ sampleCount: 0, reason: "disabled" });

		// Heartbeat usage keeps working with the optional spawn sampler off.
		const heartbeat = requireMap(await sampleProcesses([555]));
		expect(heartbeat.get(555)).toEqual({ cpuPercent: 10, rssBytes: 1000 });
	});

	it("a poll tick that rejects is silently skipped and stays explicitly unsampled", async () => {
		pidusageMock.mockRejectedValue(new Error("pid gone"));

		const sampler = startSpawnUsageSampler(555, 100, 60_000);
		await vi.advanceTimersByTimeAsync(300);

		expect(sampler.stop()).toEqual({ sampleCount: 0, reason: "unavailable" });
	});

	it("stop() is idempotent — calling it twice returns the same result and doesn't throw", async () => {
		pidusageMock.mockResolvedValue({ "555": { cpu: 5, memory: 500 } });
		const sampler = startSpawnUsageSampler(555, 100, 60_000);
		await vi.advanceTimersByTimeAsync(100);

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
		pidusageMock.mockReset();
		setPlatform("darwin");
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("skips a poll tick while the previous one is still in flight", async () => {
		// Recurrence: a tick that starts while the previous one is still querying
		// the process table stacks a second set of children on the first — the
		// concurrency axis of #2968's pile-up.
		pidusageMock.mockImplementation(() => new Promise(() => {})); // never settles
		const sampler = startSpawnUsageSampler(555, 100, 60_000);

		await vi.advanceTimersByTimeAsync(5_000);

		expect(pidusageMock).toHaveBeenCalledTimes(1);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "resource-sampler-tick-overlapped",
			)?.count,
		).toBeGreaterThanOrEqual(5);
		expect(sampler.stop()).toEqual({ sampleCount: 0, reason: "unavailable" });
	});

	it("starts no second process-table query while the first is unsettled (Windows path)", async () => {
		// Recurrence: the same guard counted where the report counted it — in
		// spawned children. Every unguarded tick was one more `powershell.exe`
		// against a box already too slow to answer the previous one.
		setPlatform("win32");
		const spawned: ReturnType<typeof makeFakeChild>[] = [];
		fakeSpawn = () => {
			const child = makeFakeChild({ holdOpen: true }); // query never answers
			spawned.push(child);
			return child;
		};
		const sampler = startSpawnUsageSampler(999, 100, 60_000);

		await vi.advanceTimersByTimeAsync(1_500); // 15 unguarded ticks' worth

		expect(spawned.length).toBe(1);
		sampler.stop();
	});

	it("stops polling at its lifetime cap and still returns what it gathered", async () => {
		// Recurrence: the lifetime axis. The sampler's only stop was the child's
		// own settle, so a child that never exits polled forever (5-6.4 hours in
		// the report). Capping must not silently drop the reading already taken.
		pidusageMock.mockResolvedValue({ "555": { cpu: 4, memory: 2048 } });
		const sampler = startSpawnUsageSampler(555, 100, 1_000);

		await vi.advanceTimersByTimeAsync(1_000);
		const callsAtCap = pidusageMock.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000); // a minute past the cap

		expect(pidusageMock.mock.calls.length).toBe(callsAtCap);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "resource-sampler-lifetime-capped",
			)?.count,
		).toBe(1);
		const summary = sampler.stop();
		expect(summary).toMatchObject({
			sampleCount: callsAtCap,
			peakRssBytes: 2048,
		});
	});

	it("backs the interval off to the ceiling once the child outlives the short-lived window", async () => {
		// Recurrence: the rate axis. The 750ms interval exists to catch
		// short-lived children (the module's own comment says so); a child still
		// running minutes later was paying the same query cost every 750ms.
		const sampledAt: number[] = [];
		pidusageMock.mockImplementation(async () => {
			sampledAt.push(Date.now());
			return { "555": { cpu: 1, memory: 10 } };
		});
		const sampler = startSpawnUsageSampler(555, 100, 60_000);

		await vi.advanceTimersByTimeAsync(10_000);
		sampler.stop();

		// Literal expectations, not the module's own constants: a test that
		// recomputes the interval from the values it is pinning would follow any
		// edit to them instead of catching it.
		const gaps = sampledAt.slice(1).map((at, i) => at - sampledAt[i]);
		expect(gaps.slice(0, 7)).toEqual([100, 100, 100, 100, 100, 100, 100]);
		expect(Math.max(...gaps)).toBe(1_600); // 16 x the 100ms base interval
		// 10s at a flat 100ms interval is 101 ticks; the backoff makes it ~14.
		expect(sampledAt.length).toBeLessThan(20);
	});
});
