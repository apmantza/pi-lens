/**
 * Tests for clients/process-snapshot.ts (#2443) — the clients-side door onto
 * the shared process-table seam.
 *
 * The seam's query composition and row parsing are pinned in
 * tests/scripts/process-scan.test.ts. What is pinned HERE is the half this
 * module owns and the scripts-side `snapshotProcesses` deliberately does not:
 * the extension's spawn rails. `node:child_process` is mocked, so nothing
 * spawns; each test drives the fake child to exercise one path.
 *
 * The platform is forced per test because both branches ship — the Windows
 * CIM one to every Windows user, the POSIX `ps` one to everyone else — and
 * neither CI runner covers both.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { getEventListeners } from "node:events";
import { cimRow } from "../support/cim-row.js";
import { setPlatform } from "../support/platform-stub.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";

type SpawnFn = (...args: unknown[]) => unknown;
let fakeSpawn: SpawnFn = () => makeFakeChild({ stdout: "" });
const spawnCalls: Array<{ command: string; args: string[] }> = [];

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (...args: unknown[]) => {
			spawnCalls.push({
				command: args[0] as string,
				args: (args[1] as string[]) ?? [],
			});
			return fakeSpawn(...args);
		},
	};
});

// #3917 opt-in: the module under test. The setup's default scope answers the
// orphan backstop's `Name`-filtered query with an empty table; this suite pins
// that very query's rails (`node:child_process` is mocked above, so the real
// table is never read).
vi.unmock("../../clients/process-snapshot.js");

const {
	queryProcessTable,
	queryProcessIdentities,
	__resetProcessSnapshotForTests,
} = await import("../../clients/process-snapshot.js");

interface FakeChild {
	stdout: {
		on: (event: string, cb: (chunk: Buffer) => void) => void;
		unref: ReturnType<typeof vi.fn>;
	};
	once: (event: string, cb: (...a: unknown[]) => void) => void;
	unref: ReturnType<typeof vi.fn>;
	kill: ReturnType<typeof vi.fn>;
	pid: number;
	finish: () => void;
}

function makeFakeChild(opts: {
	stdout?: string;
	code?: number;
	holdOpen?: boolean;
}): FakeChild {
	const handlers = new Map<string, (...a: unknown[]) => void>();
	const dataCbs: Array<(chunk: Buffer) => void> = [];
	const finish = () => {
		if (opts.stdout) for (const cb of dataCbs) cb(Buffer.from(opts.stdout));
		handlers.get("close")?.(opts.code ?? 0, null);
	};
	const child: FakeChild = {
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
		kill: vi.fn(),
		pid: 4242,
		finish,
	};
	queueMicrotask(() => {
		if (opts.holdOpen) return;
		finish();
	});
	return child;
}

const realPlatform = process.platform;

afterEach(() => {
	__resetProcessSnapshotForTests();
	setPlatform(realPlatform);
	fakeSpawn = () => makeFakeChild({ stdout: "" });
	spawnCalls.length = 0;
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("queryProcessTable", () => {
	it("spawns the composed query and returns its parsed rows", async () => {
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: [
					cimRow([
						111,
						7,
						100,
						4096,
						0,
						0,
						"2026-08-30T00:00:00Z",
						"node a.js",
					]),
					cimRow([
						222,
						7,
						100,
						4096,
						0,
						0,
						"2026-08-30T00:00:00Z",
						"node b.js",
					]),
				].join("\r\n"),
			});

		const result = await queryProcessTable(
			{ fields: ["pid", "ppid", "command"] },
			{ timeoutMs: 2_000 },
		);

		expect(result.status).toBe("ok");
		expect(result.rows).toEqual([
			{ pid: 111, ppid: 7, command: "node a.js" },
			{ pid: 222, ppid: 7, command: "node b.js" },
		]);
		expect(spawnCalls).toHaveLength(1);
		expect(spawnCalls[0]?.command.toLowerCase()).toContain("powershell.exe");
	});

	it("reports whether the platform applied the filter itself", async () => {
		setPlatform("linux");
		fakeSpawn = () => makeFakeChild({ stdout: "  111 node a.js\n" });

		const filtered = await queryProcessTable(
			{
				fields: ["pid", "command"],
				filter: { column: "ProcessId", op: "eq", values: [111] },
			},
			{ timeoutMs: 2_000 },
		);
		expect(filtered.serverSideFiltered).toBe(true);
		expect(spawnCalls[0]?.args).toEqual(["-p", "111", "-o", "pid=,args="]);

		spawnCalls.length = 0;
		const unfiltered = await queryProcessTable(
			{
				fields: ["pid", "command"],
				// ps has no server-side name filter: the caller gets the whole
				// table and must narrow it, which is only safe if it is TOLD.
				filter: { column: "Name", op: "eq", values: ["node"] },
			},
			{ timeoutMs: 2_000 },
		);
		expect(unfiltered.serverSideFiltered).toBe(false);
		expect(spawnCalls[0]?.args).toEqual(["-eo", "pid=,args="]);
	});

	it("keeps a non-zero exit distinguishable from an empty table", async () => {
		// The #2438 S5 rule, carried into the clients-side runner: a listing
		// that printed a table and then died is not evidence of what is NOT
		// running, so those rows are dropped — and `status` is what tells the
		// caller that the resulting empty table means nothing.
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({ stdout: cimRow([111, 7, "node a.js"]), code: 1 });

		const result = await queryProcessTable(
			{ fields: ["pid", "ppid", "command"] },
			{ timeoutMs: 2_000 },
		);

		expect(result.status).toBe("exit-error");
		expect(result.exitCode).toBe(1);
		expect(result.rows).toEqual([]);
	});

	it("never spawns for a query the platform cannot answer", async () => {
		// A Windows-only column on POSIX would become a `ps` invocation with an
		// unknown column: usage text on stderr, an EMPTY table on stdout, which
		// reads exactly like "no such process".
		setPlatform("linux");

		const result = await queryProcessTable(
			{ fields: ["pid", "cpuKernel100ns"] },
			{ timeoutMs: 2_000 },
		);

		expect(result.status).toBe("spawn-error");
		expect(result.rows).toEqual([]);
		expect(result.serverSideFiltered).toBe(false);
		expect(spawnCalls).toHaveLength(0);
	});

	it("unrefs the child and its stdout pipe (#1155)", async () => {
		// A piped, data-listener-attached child re-references the libuv loop
		// even after child.unref() unless its stdout pipe is unref'd too, and a
		// settled `pi --print` must not wait on a best-effort process listing.
		setPlatform("win32");
		const spawned: FakeChild[] = [];
		fakeSpawn = () => {
			const child = makeFakeChild({ stdout: "" });
			spawned.push(child);
			return child;
		};

		await queryProcessTable({ fields: ["pid"] }, { timeoutMs: 2_000 });

		expect(spawned).toHaveLength(1);
		expect(spawned[0]?.unref).toHaveBeenCalled();
		expect(spawned[0]?.stdout.unref).toHaveBeenCalled();
	});

	it("answers unavailable when the waiter bound overflows", async () => {
		setPlatform("linux");
		resetDegradationLedger();
		fakeSpawn = () => makeFakeChild({ stdout: "111 node a.js\n" });
		const requests = Array.from({ length: 4_097 }, () =>
			queryProcessTable(
				{ fields: ["pid", "command"] },
				{ timeoutMs: 2_000, purpose: "signal" },
			),
		);
		const results = await Promise.all(requests);
		const overflow = results[4_096];
		expect(overflow).toMatchObject({
			status: "unavailable",
			rows: [],
			complete: false,
		});
		expect(results[0]?.status).toBe("ok");
		expect(spawnCalls).toHaveLength(1);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "process-snapshot-cap-reached",
			),
		).toMatchObject({
			count: 1,
			latestReasons: [{ subject: "waiters" }],
		});
	});

	it("does not publish a snapshot from a flight a reset retired", async () => {
		setPlatform("linux");
		let release: (() => void) | undefined;
		let firstSpawnedResolve: (() => void) | undefined;
		const firstSpawned = new Promise<void>((resolve) => {
			firstSpawnedResolve = resolve;
		});
		fakeSpawn = () => {
			if (release === undefined) {
				const child = makeFakeChild({
					stdout: "111 node a.js\n",
					holdOpen: true,
				});
				release = child.finish;
				firstSpawnedResolve?.();
				return child;
			}
			return makeFakeChild({ stdout: "222 node b.js\n" });
		};

		const first = queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 2_000, purpose: "discovery" },
		);
		await firstSpawned;
		__resetProcessSnapshotForTests();
		release?.();
		await first;
		const second = await queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 2_000, purpose: "discovery" },
		);

		expect(spawnCalls).toHaveLength(2);
		expect(second.rows).toMatchObject([{ pid: 222, command: "node b.js" }]);
	});

	it("hands a timed-out child to the caller's own terminator", async () => {
		// The reaper and the sampler both own tree-kill-and-verify machinery; a
		// scan that abandons its own scanner child is the defect the scan
		// exists to fix (#1864 F3), so the handler is INJECTED, not defaulted.
		setPlatform("win32");
		vi.useFakeTimers();
		fakeSpawn = () => makeFakeChild({ holdOpen: true });
		const onTimeout = vi.fn(async () => "gone" as const);

		const pending = queryProcessTable(
			{ fields: ["pid"] },
			{ timeoutMs: 1_000, onTimeout },
		);
		await vi.advanceTimersByTimeAsync(1_500);
		const result = await pending;

		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(result.status).toBe("timeout");
		expect(result.timeoutKill).toBe("gone");
		// A timed-out listing is bounded, not discarded: whatever it printed
		// before the deadline is parsed, and `status` carries the warning.
		expect(result.rows).toEqual([]);
	});
});

// PR #6405 review: compatibility and caller lifetimes are independent axes.
describe("shared snapshot review regressions", () => {
	it.each(["batch", "flight", "reuse"])(
		"keeps exclusion shapes separate at %s",
		async (phase) => {
			setPlatform("win32");
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(1000);
			let release: (() => void) | undefined;
			fakeSpawn = (_command, args) => {
				const excluding = String((args as string[]).at(-1)).includes("$PID");
				const child = makeFakeChild({
					stdout: `${cimRow([excluding ? 111 : 222, 1, 0, 0, 0, 0, "start", "node x"])}\n`,
					holdOpen: phase === "flight" && spawnCalls.length === 1,
				});
				release = child.finish;
				return child;
			};
			const narrow = queryProcessTable(
				{ fields: ["pid"], excludeSelfPid: true },
				{ timeoutMs: 2000, purpose: "usage" },
			);
			if (phase === "flight") await Promise.resolve();
			if (phase === "reuse") await narrow;
			const broad = queryProcessTable(
				{ fields: ["pid"] },
				{ timeoutMs: 2000, purpose: "usage" },
			);
			release?.();
			await narrow;
			const result = await broad;
			expect(spawnCalls).toHaveLength(2);
			expect(result.rows.map((row) => row.pid)).toEqual([222]);
		},
	);

	it("keeps extensionless Windows images in Name results", async () => {
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: [
					cimRow([111, 1, 0, 0, 0, 0, "start", "node x"]),
					cimRow([222, 1, 0, 0, 0, 0, "start", "node.exe x"]),
				].join("\n"),
			});
		const result = await queryProcessTable(
			{
				fields: ["pid"],
				filter: { column: "Name", op: "eq", values: ["node.exe"] },
			},
			{ timeoutMs: 2000 },
		);
		expect(result.rows.map((row) => row.pid)).toEqual([111, 222]);
	});

	it("preserves Windows image suffixes other than exe", async () => {
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: cimRow([111, 1, 0, 0, 0, 0, "start", "custom.com x"]),
			});
		const result = await queryProcessTable(
			{
				fields: ["pid"],
				filter: { column: "Name", op: "eq", values: ["custom.com"] },
			},
			{ timeoutMs: 2000 },
		);
		expect(result.rows.map((row) => row.pid)).toEqual([111]);
	});

	it("does not acquire for a signal already aborted at intake", async () => {
		const controller = new AbortController();
		controller.abort();
		expect(
			(
				await queryProcessTable(
					{ fields: ["pid"] },
					{ timeoutMs: 1000, signal: controller.signal },
				)
			).status,
		).toBe("unavailable");
		expect(spawnCalls).toHaveLength(0);
	});
	it.each([NaN, Infinity, -1, 0])(
		"keeps invalid caller budgets bounded by the scanner at %s",
		async (timeoutMs) => {
			setPlatform("linux");
			vi.useFakeTimers();
			let child: FakeChild | undefined;
			fakeSpawn = () =>
				(child = makeFakeChild({ stdout: "111\n", holdOpen: true }));
			let settled = false;
			const work = queryProcessTable({ fields: ["pid"] }, { timeoutMs }).then(
				(r) => {
					settled = true;
					return r;
				},
			);
			await Promise.resolve();
			expect(vi.getTimerCount()).toBe(1);
			await vi.advanceTimersByTimeAsync(1);
			const premature = settled;
			child?.finish();
			expect((await work).status).toBe("ok");
			expect(premature).toBe(false);
		},
	);
	it("keeps POSIX image names unchanged when narrowing a reused table", async () => {
		setPlatform("linux");
		fakeSpawn = () => makeFakeChild({ stdout: "111 node x\n" });
		await queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 1000 },
		);
		const result = await queryProcessTable(
			{
				fields: ["pid", "command"],
				filter: { column: "Name", op: "eq", values: ["node"] },
			},
			{ timeoutMs: 1000 },
		);
		expect(result.rows.map((row) => row.pid)).toEqual([111]);
		expect(spawnCalls).toHaveLength(1);
	});
	it("never reuses a narrower POSIX filter for a broader request", async () => {
		setPlatform("linux");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: spawnCalls.length === 1 ? "111 node x\n" : "222 node y\n",
			});
		await queryProcessTable(
			{
				fields: ["pid", "command"],
				filter: { column: "ProcessId", op: "eq", values: [111] },
			},
			{ timeoutMs: 1000 },
		);
		const result = await queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 1000 },
		);
		expect(result.rows.map((row) => row.pid)).toEqual([222]);
		expect(spawnCalls).toHaveLength(2);
	});
	it("never reuses a narrower POSIX projection", async () => {
		setPlatform("linux");
		fakeSpawn = () =>
			makeFakeChild({ stdout: spawnCalls.length === 1 ? "111\n" : "111 7\n" });
		await queryProcessTable({ fields: ["pid"] }, { timeoutMs: 1000 });
		const result = await queryProcessTable(
			{ fields: ["pid", "pgid"] },
			{ timeoutMs: 1000 },
		);
		expect(result.rows[0]?.pgid).toBe(7);
		expect(spawnCalls).toHaveLength(2);
	});

	it("launches a covered pending batch in one scheduler turn", async () => {
		setPlatform("linux");
		vi.useFakeTimers();
		const microtasks: Array<() => void> = [];
		vi.stubGlobal("queueMicrotask", (cb: () => void) => microtasks.push(cb));
		let child: FakeChild | undefined;
		fakeSpawn = () =>
			(child = makeFakeChild({ stdout: "111\n", holdOpen: true }));
		const work = queryProcessTable({ fields: ["pid"] }, { timeoutMs: 1000 });
		microtasks.shift()?.();
		expect(spawnCalls).toHaveLength(1);
		child?.finish();
		expect((await work).status).toBe("ok");
	});
	it("joins a covered caller to the running observation", async () => {
		setPlatform("linux");
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(1000);
		let child: FakeChild | undefined;
		fakeSpawn = () => {
			const next = makeFakeChild({
				stdout: spawnCalls.length === 1 ? "111\n" : "222\n",
				holdOpen: spawnCalls.length === 1,
			});
			if (spawnCalls.length === 1) child = next;
			return next;
		};
		const first = queryProcessTable({ fields: ["pid"] }, { timeoutMs: 1000 });
		await Promise.resolve();
		const second = queryProcessTable({ fields: ["pid"] }, { timeoutMs: 1000 });
		child?.finish();
		expect((await first).rows.map((row) => row.pid)).toEqual([111]);
		expect((await second).rows.map((row) => row.pid)).toEqual([111]);
		expect(spawnCalls).toHaveLength(1);
	});

	// #6405: untilAborted cannot release scheduler membership. The owner is
	// admitted in abort-listener-release-sweep; these host resources must leave
	// with the waiter, including when its scanner has not launched.
	it("aborts a pending waiter without launching a scanner", async () => {
		setPlatform("linux");
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const controller = new AbortController();

		const work = queryProcessTable(
			{ fields: ["pid"] },
			{ timeoutMs: 2000, signal: controller.signal },
		);
		controller.abort();
		expect(vi.getTimerCount()).toBe(0);
		expect((await work).status).toBe("unavailable");
		expect(spawnCalls).toHaveLength(0);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		const { flushLatencyLog, getLatencyLogPath } =
			await import("../../clients/latency-logger.js");
		const { readNdjsonRows } = await import("../support/ndjson-rows.js");
		await flushLatencyLog();
		const sink = readNdjsonRows(getLatencyLogPath());
		expect(sink.skipped).toBe(0);
		expect(sink.rows).toContainEqual(
			expect.objectContaining({
				phase: "process_snapshot_query",
				metadata: expect.objectContaining({
					outcome: "aborted",
					queried: false,
				}),
			}),
		);
	});

	it("starts a queued caller deadline before the preceding flight settles", async () => {
		setPlatform("linux");
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		vi.useFakeTimers();
		let child: FakeChild | undefined;
		fakeSpawn = () =>
			(child = makeFakeChild({ stdout: "111 node x\n", holdOpen: true }));
		const first = queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 2000 },
		);
		await Promise.resolve();
		vi.setSystemTime(Date.now() + 1);
		let settled = false;
		const queued = queryProcessTable(
			{ fields: ["pid"] },
			{ timeoutMs: 10, purpose: "signal" },
		).then((r) => {
			settled = true;
			return r;
		});
		await vi.advanceTimersByTimeAsync(11);
		const beforeRelease = settled;
		child?.finish();
		await first;
		await vi.runAllTimersAsync();
		expect((await queued).status).toBe("timeout");
		expect(beforeRelease).toBe(true);
		expect(spawnCalls).toHaveLength(1);
		const { flushLatencyLog, getLatencyLogPath } =
			await import("../../clients/latency-logger.js");
		const { readNdjsonRows } = await import("../support/ndjson-rows.js");
		await flushLatencyLog();
		const sink = readNdjsonRows(getLatencyLogPath());
		expect(sink.skipped).toBe(0);
		expect(sink.rows).toContainEqual(
			expect.objectContaining({
				phase: "process_snapshot_query",
				metadata: expect.objectContaining({ outcome: "ok", queried: true }),
			}),
		);
		expect(sink.rows).toContainEqual(
			expect.objectContaining({
				phase: "process_snapshot_query",
				metadata: expect.objectContaining({
					outcome: "timeout",
					queried: false,
				}),
			}),
		);
	});

	it.each(["abort", "timeout"])(
		"releases flight waiter capacity on %s",
		async (terminal) => {
			setPlatform("linux");
			vi.useFakeTimers();
			let child: FakeChild | undefined;
			fakeSpawn = () =>
				(child = makeFakeChild({ stdout: "111 node x\n", holdOpen: true }));
			const first = queryProcessTable(
				{ fields: ["pid", "command"] },
				{ timeoutMs: 2000 },
			);
			await Promise.resolve();
			const controller = new AbortController();

			const leaving = Array.from({ length: 4095 }, () =>
				queryProcessTable(
					{ fields: ["pid"] },
					{
						timeoutMs: terminal === "timeout" ? 10 : 2000,
						signal: controller.signal,
					},
				),
			);
			if (terminal === "abort") controller.abort();
			else await vi.advanceTimersByTimeAsync(11);
			await Promise.all(leaving);
			// The replacement's absolute deadline must fit the flight's
			// remaining window: the #6405 F10 join rule queues a caller whose
			// deadline outlives the flight's for the next acquisition.
			const replacement = queryProcessTable(
				{ fields: ["pid"] },
				{ timeoutMs: terminal === "timeout" ? 10 : 2000 },
			);
			child?.finish();
			await first;
			expect((await replacement).status).toBe("ok");
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		},
	);

	it("settles an uncovered Windows projection without scheduling a retry", async () => {
		setPlatform("win32");
		const microtasks: Array<() => void> = [];
		vi.stubGlobal("queueMicrotask", (cb: () => void) => microtasks.push(cb));
		let result: Awaited<ReturnType<typeof queryProcessTable>> | undefined;
		void queryProcessTable({ fields: ["pid", "pgid"] }, { timeoutMs: 10 }).then(
			(r) => (result = r),
		);
		// One scheduler turn is enough; capturing the host queue bounds the pre-fix spin.
		microtasks.shift()?.();
		await Promise.resolve();
		await Promise.resolve();
		expect(result?.status).toBe("unavailable");
		expect(microtasks).toHaveLength(0);
		expect(spawnCalls).toHaveLength(0);
	});
});

// PR #6405 review round 5: a timeout is one transition (kill, verify, report),
// and a caller joining a flight must not lose its own budget.
describe("review round 5: timeout ownership and caller budgets", () => {
	it("keeps the longest caller's timeout until the scanner reports its teardown", async () => {
		setPlatform("linux");
		vi.useFakeTimers();
		const microtasks: Array<() => void> = [];
		vi.stubGlobal("queueMicrotask", (cb: () => void) => microtasks.push(cb));
		let child: FakeChild | undefined;
		fakeSpawn = () =>
			(child = makeFakeChild({ stdout: "111 node x\n", holdOpen: true }));
		const onTimeout = vi.fn(async () => "gone" as const);
		const work = queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 1000, onTimeout },
		);
		// The scheduler's microtask starts the flight in the next millisecond.
		// Before the fix the caller's timer compared the later flight deadline
		// against admission and settled the caller without the teardown verdict.
		vi.setSystemTime(Date.now() + 1);
		microtasks.shift()?.();
		await vi.advanceTimersByTimeAsync(1001);
		const result = await work;
		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(result.status).toBe("timeout");
		expect(result.timeoutKill).toBe("gone");
		expect(child?.kill).not.toHaveBeenCalled();
	});

	it("does not join a larger-deadline caller to a shorter flight", async () => {
		setPlatform("linux");
		vi.useFakeTimers();
		let firstChild: FakeChild | undefined;
		fakeSpawn = () => {
			if (spawnCalls.length === 1) {
				firstChild = makeFakeChild({
					stdout: "111 node x\n",
					holdOpen: true,
				});
				return firstChild;
			}
			return makeFakeChild({ stdout: "222 node y\n" });
		};
		const first = queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 2000, onTimeout: async () => "gone" },
		);
		await Promise.resolve();
		const second = queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 5000, onTimeout: async () => "gone" },
		);
		expect(firstChild).toBeDefined();
		await vi.advanceTimersByTimeAsync(2000);
		const firstResult = await first;
		expect(firstResult.status).toBe("timeout");
		expect(firstResult.timeoutKill).toBe("gone");
		const secondResult = await second;
		expect(secondResult.status).toBe("ok");
		expect(secondResult.rows.map((row) => row.pid)).toEqual([222]);
		expect(spawnCalls).toHaveLength(2);
	});

	it("keeps percent signs literal in local Windows filters", async () => {
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: [
					cimRow([111, 1, 0, 0, 0, 0, "start", "C:\\Temp\\case%1\\sg.yml"]),
					cimRow([222, 1, 0, 0, 0, 0, "start", "C:\\Temp\\case1\\sg.yml"]),
					cimRow([333, 1, 0, 0, 0, 0, "start", "C:\\tools\\custom%1.exe --x"]),
					cimRow([444, 1, 0, 0, 0, 0, "start", "C:\\tools\\custom1.exe --y"]),
				].join("\n"),
			});
		const commandLine = await queryProcessTable(
			{
				fields: ["pid"],
				filter: {
					column: "CommandLine",
					op: "like",
					values: ["C:\\Temp\\case%1\\sg.yml"],
				},
			},
			{ timeoutMs: 2000 },
		);
		expect(commandLine.rows.map((row) => row.pid)).toEqual([111]);
		const name = await queryProcessTable(
			{
				fields: ["pid"],
				filter: { column: "Name", op: "like", values: ["custom%1.exe"] },
			},
			{ timeoutMs: 2000 },
		);
		expect(name.rows.map((row) => row.pid)).toEqual([333]);
	});

	it("treats a Windows table with the System Idle PID 0 row as complete", async () => {
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: [
					cimRow([0, 0, "", 0, 0, 0, "", ""]),
					cimRow([4, 0, "", 73728, 100, 200, "", "System"]),
					cimRow([
						111,
						4,
						8358000,
						40960,
						300,
						400,
						"2026-12-20T04:00:00.0000000Z",
						"node a.js",
					]),
				].join("\r\n"),
			});
		const result = await queryProcessTable(
			{ fields: ["pid", "ppid", "command"] },
			{ timeoutMs: 2000 },
		);
		expect(result.status).toBe("ok");
		expect(result.complete).toBe(true);
		expect(result.rows.map((row) => row.pid)).toEqual([4, 111]);
	});

	it("treats a scripts Windows listing with the PID 0 row as complete", async () => {
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: [
					cimRow([0, 0, ""]),
					cimRow([4, 0, "System"]),
					cimRow([111, 4, "node a.js"]),
				].join("\r\n"),
			});
		const { snapshotProcesses } =
			await import("../../scripts/lib/process-scan.mjs");
		const result = await snapshotProcesses(["pid", "ppid", "command"]);
		expect(result.ok).toBe(true);
		expect(result.rows.map((row) => row.pid)).toEqual([4, 111]);
	});
});

// PR #6405 review round 6: a caller joins a flight only if its ABSOLUTE
// deadline fits the flight's, and the flight is held until the timeout
// teardown verdict settles (F10/B9, B10).
describe("review round 6: absolute deadlines and the teardown verdict", () => {
	it("does not join an equal-budget late caller to a flight its deadline outlives", async () => {
		// A 300 ms caller admitted 200 ms into a 300 ms flight has an absolute
		// deadline 200 ms past the flight's: joining would cut it short. It
		// queues and gets its own fresh observation instead.
		setPlatform("linux");
		vi.useFakeTimers();
		let firstChild: FakeChild | undefined;
		fakeSpawn = () => {
			if (spawnCalls.length === 1) {
				firstChild = makeFakeChild({
					stdout: "111 node x\n",
					holdOpen: true,
				});
				return firstChild;
			}
			return makeFakeChild({ stdout: "222 node y\n" });
		};
		const first = queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 300, onTimeout: async () => "gone" },
		);
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(200);
		const second = queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 300, onTimeout: async () => "gone" },
		);
		await vi.advanceTimersByTimeAsync(100);
		const firstResult = await first;
		expect(firstResult.status).toBe("timeout");
		expect(firstResult.timeoutKill).toBe("gone");
		const secondResult = await second;
		expect(secondResult.status).toBe("ok");
		expect(secondResult.rows.map((row) => row.pid)).toEqual([222]);
		expect(spawnCalls).toHaveLength(2);
	});

	it("keeps the flight and its verdict while teardown verification runs", async () => {
		// The timed-out child closes with a signal while the injected
		// terminator still verifies: the close must not settle the collector,
		// drop the kill verdict, or clear the flight for a second scan.
		setPlatform("linux");
		vi.useFakeTimers();
		const onTimeout = vi.fn(async (child: { kill: () => void }) => {
			child.kill();
			await new Promise<void>((resolve) => setTimeout(resolve, 80));
			return "gone" as const;
		});
		fakeSpawn = () => {
			const handlers = new Map<string, (...args: unknown[]) => void>();
			const dataCbs: Array<(chunk: Buffer) => void> = [];
			const finish = (code: number | null, signal: string | null) => {
				for (const cb of dataCbs) cb(Buffer.from("111 node x\n"));
				(
					handlers.get("close") as
						| ((code: number | null, signal: string | null) => void)
						| undefined
				)?.(code, signal);
			};
			// The first child holds open until the terminator kills it; a
			// fresh acquisition's child answers on its own.
			queueMicrotask(() => {
				if (spawnCalls.length > 1) finish(0, null);
			});
			return {
				stdout: {
					on: (event: string, cb: (chunk: Buffer) => void) => {
						if (event === "data") dataCbs.push(cb);
					},
					unref: vi.fn(),
				},
				once: (event: string, cb: (...args: unknown[]) => void) => {
					handlers.set(event, cb);
				},
				unref: vi.fn(),
				kill: vi.fn(() => {
					// A killed child closes with a signal, before the
					// terminator's verification finishes.
					finish(null, "SIGTERM");
				}),
				pid: 4242,
			};
		};
		const first = queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 1000, onTimeout },
		);
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(1000);
		const second = queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 500 },
		);
		await vi.advanceTimersByTimeAsync(10);
		// The flight is held through the teardown window: no second scan.
		expect(spawnCalls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(80);
		const firstResult = await first;
		expect(firstResult.status).toBe("timeout");
		expect(firstResult.timeoutKill).toBe("gone");
		const secondResult = await second;
		expect(secondResult.status).toBe("ok");
		expect(spawnCalls).toHaveLength(2);
	});
});

// PR #6405 verify round 8 (B14): a Windows CIM row is base64-encoded per
// field so no CommandLine value can start a new row; a duplicate pid in one
// table is never last-writer-wins anywhere in the acquisition.
describe("review round 8: process-table row injection (B14)", () => {
	it("refuses a raw Windows table whose CommandLine forges a row for the queried pid", async () => {
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: [
					"111\t7\t100\t4096\t0\t0\t2026-12-20T00:00:00Z\tnode real.js",
					"222\t7\t100\t4096\t0\t0\t2026-12-20T00:00:00Z\tspoof\n111\t999\t999\t4096\t0\t0\t2026-12-20T09:00:00Z\tnode forged.js",
				].join("\r\n"),
			});
		const result = await queryProcessIdentities([111], {
			timeoutMs: 2000,
			observedAfter: 0,
		});
		expect(result.status).toBe("unavailable");
		expect(result.complete).toBe(false);
		expect(result.identities.size).toBe(0);
	});

	it("reads a base64-encoded multi-line CommandLine as one identity row", async () => {
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: cimRow([
					111,
					7,
					100,
					4096,
					0,
					0,
					"2026-12-20T00:00:00Z",
					"node real.js\n222\t7\tspoof",
				]),
			});
		const result = await queryProcessIdentities([111], {
			timeoutMs: 2000,
			observedAfter: 0,
		});
		expect(result.status).toBe("ok");
		expect(result.complete).toBe(true);
		expect(result.identities.get(111)).toEqual({
			command: "node real.js\n222\t7\tspoof",
			start: "2026-12-20T00:00:00Z",
		});
	});

	it("refuses a base64 table with a duplicate pid and records the degradation once", async () => {
		setPlatform("win32");
		resetDegradationLedger();
		fakeSpawn = () =>
			makeFakeChild({
				stdout: [
					cimRow([
						111,
						7,
						100,
						4096,
						0,
						0,
						"2026-12-20T00:00:00Z",
						"node real.js",
					]),
					cimRow([
						111,
						999,
						999,
						4096,
						0,
						0,
						"2026-12-20T09:00:00Z",
						"node forged.js",
					]),
				].join("\r\n"),
			});
		const result = await queryProcessIdentities([111], {
			timeoutMs: 2000,
			observedAfter: 0,
		});
		expect(result.status).toBe("unavailable");
		expect(result.complete).toBe(false);
		expect(result.identities.size).toBe(0);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "process-snapshot-duplicate-pid",
			),
		).toMatchObject({ count: 1 });
	});

	it("refuses a POSIX ps table with a duplicate pid", async () => {
		setPlatform("linux");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: "  111     7 node real.js\n  111   999 node forged.js\n",
			});
		const result = await queryProcessIdentities([111], {
			timeoutMs: 2000,
			observedAfter: 0,
		});
		expect(result.status).toBe("unavailable");
		expect(result.complete).toBe(false);
		expect(result.identities.size).toBe(0);
	});

	it("reports a scripts listing with a duplicate pid as not ok on both layouts", async () => {
		const { snapshotProcesses } =
			await import("../../scripts/lib/process-scan.mjs");
		setPlatform("linux");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: "  111     7 node real.js\n  111   999 node forged.js\n",
			});
		expect(await snapshotProcesses(["pid", "ppid", "command"])).toMatchObject({
			ok: false,
			rows: [],
		});
		__resetProcessSnapshotForTests();
		setPlatform("win32");
		fakeSpawn = () =>
			makeFakeChild({
				stdout: [
					cimRow([111, 7, "node real.js"]),
					cimRow([111, 999, "node forged.js"]),
				].join("\r\n"),
			});
		expect(await snapshotProcesses(["pid", "ppid", "command"])).toMatchObject({
			ok: false,
			rows: [],
		});
	});
});

// F7: the standalone script shares parsing, but owns its process boundary.
it("reports a malformed scripts listing as incomplete", async () => {
	setPlatform("linux");
	fakeSpawn = () => makeFakeChild({ stdout: "111 1 node x\nnot-a-row\n" });
	const { snapshotProcesses } =
		await import("../../scripts/lib/process-scan.mjs");
	expect(await snapshotProcesses(["pid", "ppid", "command"])).toMatchObject({
		ok: false,
	});
});
