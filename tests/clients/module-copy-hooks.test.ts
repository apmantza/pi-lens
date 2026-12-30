/**
 * Recurrence this prevents (#6749): every pi `/reload` evaluates pi-lens again,
 * and the process kept each replaced copy through a hook that copy had made for
 * itself: a console wrapper, a GC observer, an exit listener, an idle timer. A
 * user's pi grew by 23 MB per reload until it ran out of memory.
 *
 * Copies are counted through a `WeakRef` after a forced collection. No case
 * asserts a heap size: that moves with the machine and the test order.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as v8 from "node:v8";
import * as vm from "node:vm";
import { Worker } from "node:worker_threads";
import { buildSync } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ModuleCopyHooks from "../../clients/module-copy-hooks.js";
import {
	_resetProcessSingletonsForTests,
	_seedProcessSingletonCellForTests,
} from "../../clients/process-singletons.js";
import { setupTestEnvironment } from "./test-utils.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const distCore = path.join(repoRoot, "dist", "core.cjs");
const LOADS = 6;

describe("the built extension", () => {
	// A worker isolate, so the copies share a process-wide state no other case
	// touches and the console they patch is not vitest's.
	it.runIf(fs.existsSync(distCore))(
		"keeps at most the first and the latest copy after six loads",
		async () => {
			const source = `
				const { parentPort, workerData } = require("node:worker_threads");
				const v8 = require("node:v8");
				const vm = require("node:vm");
				(async () => {
					const { file, loads } = workerData;
					const copies = [];
					const load = () => {
						delete require.cache[file];
						// The bundle is one function; whatever keeps its scope keeps its argument.
						const host = { typebox: require("typebox"), "@earendil-works/pi-tui": {} };
						require(file)(host);
						copies.push(new WeakRef(host));
					};
					v8.setFlagsFromString("--expose-gc");
					const collect = vm.runInNewContext("gc");
					for (let i = 0; i < loads; i += 1) {
						load();
						await new Promise((resolve) => setImmediate(resolve));
					}
					delete require.cache[file];
					for (let i = 0; i < 10; i += 1) {
						collect();
						await new Promise((resolve) => setImmediate(resolve));
					}
					parentPort.postMessage({
						live: copies.flatMap((ref, i) => (ref.deref() ? [i] : [])),
					});
				})().catch((error) => parentPort.postMessage({ error: String(error) }));
			`;
			const worker = new Worker(source, {
				eval: true,
				workerData: { file: distCore, loads: LOADS },
				env: { ...process.env, VITEST: "", PI_LENS_TEST_MODE: "0" },
			});
			try {
				const result = await new Promise<{ live?: number[]; error?: string }>(
					(resolve, reject) => {
						worker.once("message", resolve);
						worker.once("error", reject);
					},
				);
				expect(result.error).toBeUndefined();
				// The first copy owns the shared hooks, which also proves that a kept
				// copy is seen here. The latest may still have a timer of its own.
				expect(result.live).toContain(0);
				expect(result.live?.filter((i) => i !== 0 && i !== LOADS - 1)).toEqual(
					[],
				);
			} finally {
				await worker.terminate();
			}
		},
		60_000,
	);
});

describe("process hooks shared by every module copy", () => {
	type Copy = typeof ModuleCopyHooks;
	let bundle: string | undefined;
	const bundled = () =>
		(bundle ??= buildSync({
			entryPoints: [path.join(repoRoot, "clients/module-copy-hooks.ts")],
			bundle: true,
			format: "cjs",
			platform: "node",
			write: false,
		}).outputFiles[0].text);
	const require = createRequire(import.meta.url);
	let listenersBefore: NodeJS.ExitListener[];

	/** Evaluate the module again, as `/reload` does with the whole bundle. */
	function loadCopy(): Copy {
		const module = { exports: {} as Copy };
		new Function("module", "exports", "require", bundled())(
			module,
			module.exports,
			require,
		);
		return module.exports;
	}

	function addedExitListeners(): NodeJS.ExitListener[] {
		return process
			.listeners("exit")
			.filter((listener) => !listenersBefore.includes(listener));
	}

	async function collect(): Promise<void> {
		v8.setFlagsFromString("--expose-gc");
		const gc = vm.runInNewContext("gc") as () => void;
		v8.setFlagsFromString("--no-expose-gc");
		for (let i = 0; i < 5; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			gc();
		}
	}

	beforeEach(() => {
		_resetProcessSingletonsForTests();
		listenersBefore = process.listeners("exit");
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		for (const listener of addedExitListeners())
			process.removeListener("exit", listener);
		_resetProcessSingletonsForTests();
	});

	it("frees a replaced copy that left an exit callback and an idle timer behind", async () => {
		const replaced: WeakRef<Copy>[] = [];
		const timers: ReturnType<typeof setTimeout>[] = [];
		const first = loadCopy();
		first.onProcessExit(() => {});
		for (let i = 0; i < LOADS; i += 1) {
			const copy = loadCopy();
			replaced.push(new WeakRef(copy));
			copy.onProcessExit(() => void copy);
			timers.push(copy.setIdleTimer(() => void copy, 20 * 60_000));
		}
		await collect();
		timers.forEach((timer) => clearTimeout(timer));

		expect(replaced.filter((ref) => ref.deref())).toHaveLength(0);
		expect(addedExitListeners()).toHaveLength(1);
	});

	it("adds no exit listener when a second copy of the snapshot store saves", async () => {
		const { tmpDir } = setupTestEnvironment("module-copies-");
		vi.stubEnv("PILENS_DATA_DIR", path.join(tmpDir, "data"));
		vi.stubEnv("PI_LENS_SNAPSHOT_PERSIST_SYNC", "1");
		const counts: number[] = [];
		for (let i = 0; i < 2; i += 1) {
			vi.resetModules();
			const store = await import("../../clients/project-snapshot.js");
			store.saveProjectSnapshot(path.join(tmpDir, "project"), {
				version: store.PROJECT_SNAPSHOT_VERSION,
				projectRoot: path.join(tmpDir, "project"),
				generatedAt: new Date().toISOString(),
				seq: i,
				files: {},
				symbols: {},
				reverseDeps: {},
				cachedExports: [],
			});
			counts.push(process.listenerCount("exit"));
		}
		expect(counts[0]).toBeGreaterThan(listenersBefore.length);
		expect(counts[1]).toBe(counts[0]);
	});

	it("runs the exit callbacks of every copy still alive, once each and in order", () => {
		const ran: string[] = [];
		const parent = loadCopy();
		const child = loadCopy();
		const flushParent = () => void ran.push("parent");
		parent.onProcessExit(flushParent);
		child.onProcessExit(() => void ran.push("child"));
		parent.onProcessExit(flushParent);

		for (const listener of addedExitListeners()) listener(0);

		expect(ran).toEqual(["parent", "child"]);
	});

	it("runs the remaining exit callbacks after one throws", () => {
		const ran: string[] = [];
		const copy = loadCopy();
		copy.onProcessExit(() => {
			throw new Error("disk full");
		});
		copy.onProcessExit(() => void ran.push("second"));

		expect(() => addedExitListeners()[0]?.(0)).toThrow("disk full");
		expect(ran).toEqual(["second"]);
	});

	it("fires the idle timer of a live copy after another copy loaded, and not a cleared one", () => {
		vi.useFakeTimers();
		const ran: string[] = [];
		const parent = loadCopy();
		parent.setIdleTimer(() => void ran.push("parent"), 1_000);
		clearTimeout(parent.setIdleTimer(() => void ran.push("cleared"), 1_000));
		loadCopy().setIdleTimer(() => void ran.push("child"), 2_000);

		vi.advanceTimersByTime(1_000);
		expect(ran).toEqual(["parent"]);
		vi.advanceTimersByTime(1_000);
		expect(ran).toEqual(["parent", "child"]);
	});

	it("does not keep the process alive for an idle timer", () => {
		const timer = loadCopy().setIdleTimer(() => {}, 1_000);
		expect(timer.hasRef()).toBe(false);
		clearTimeout(timer);
	});

	it("still flushes when an older build left its own shape in the slot", () => {
		_seedProcessSingletonCellForTests("module-copy-hooks", {
			schema: "pi-lens.process-singletons",
			version: 0,
			value: { shapedByAnOlderBuild: true },
		});
		const ran: string[] = [];
		const copy = loadCopy();
		copy.onProcessExit(() => void ran.push("flushed"));
		for (const listener of addedExitListeners()) listener(0);
		expect(ran).toEqual(["flushed"]);
	});
});
