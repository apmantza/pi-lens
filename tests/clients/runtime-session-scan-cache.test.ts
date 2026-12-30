/**
 * #699 — `resolveStartupScanContextAsync()` re-walked the entire project on
 * EVERY `pi` process start even when the outcome (`canWarmCaches=false`,
 * reason `too-many-source-files`) is immediately discarded, because nothing
 * persisted that verdict. These tests drive the real `handleSessionStart`
 * full-mode path (the one that reaches `resolveStartupScanContext`
 * synchronously — see clients/runtime-session.ts around the
 * `startupScanSource` computation) and assert:
 *   - a fresh persisted verdict is reused WITHOUT calling
 *     `resolveStartupScanContext` again (the walk is actually skipped, not
 *     just cheap the second time);
 *   - an expired verdict triggers a fresh walk (TTL recovery);
 *   - the freshly computed verdict gets persisted for the next process,
 *     regardless of canWarmCaches outcome;
 *   - a corrupt cache file fails open (still resolves, doesn't throw).
 */

import { withResidentBootstrap } from "../support/bootstrap-access.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import {
	buildProjectSnapshotFromRuntime,
	getProjectSnapshotPath,
	saveProjectSnapshot,
} from "../../clients/project-snapshot.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	_resetStartupScanVerdictTtlForTests,
	getStartupScanMaxEntries,
} from "../../clients/startup-scan.js";
import { getStartupScanMaxSourceFilesDerived } from "../../clients/project-scale.js";
import {
	cleanupTestEnvironmentsDrained,
	createTempFile,
	setupTestEnvironment,
} from "./test-utils.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";

const resolveStartupScanContextSpy = vi.hoisted(() => vi.fn());
const resolveStartupScanContextAsyncSpy = vi.hoisted(() => vi.fn());
const logLatencySpy = vi.hoisted(() => vi.fn());

vi.mock("../../clients/latency-logger.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/latency-logger.js")>();
	return { ...actual, logLatency: logLatencySpy };
});

vi.mock("../../clients/startup-scan.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/startup-scan.js")>();
	resolveStartupScanContextSpy.mockImplementation(
		actual.resolveStartupScanContext,
	);
	resolveStartupScanContextAsyncSpy.mockImplementation(
		actual.resolveStartupScanContextAsync,
	);
	return {
		...actual,
		resolveStartupScanContext: resolveStartupScanContextSpy,
		resolveStartupScanContextAsync: resolveStartupScanContextAsyncSpy,
	};
});

import {
	handleSessionStart,
	STARTUP_TASK_DEFER_MS,
} from "../../clients/runtime-session.js";
import { resetLSPConfigStateForTests } from "../../clients/lsp/config.js";
import { pinFixtureHome } from "./test-utils.js";

function setStartupMode(mode: "full" | "quick"): () => void {
	const prev = process.env.PI_LENS_STARTUP_MODE;
	process.env.PI_LENS_STARTUP_MODE = mode;
	return () => {
		if (prev === undefined) delete process.env.PI_LENS_STARTUP_MODE;
		else process.env.PI_LENS_STARTUP_MODE = prev;
	};
}

function makeDeps(
	ctxCwd: string,
	dbg: (msg: string) => void = () => {},
	overrides: Record<string, unknown> = {},
) {
	return withResidentBootstrap({
		ctxCwd,
		getFlag: () => false,
		notify: vi.fn(),
		dbg,
		log: () => {},
		runtime: new RuntimeCoordinator(),
		cacheManager: { writeCache: () => {}, readCache: () => null },
		todoScanner: { scanDirectory: () => ({ items: [] }) },
		astGrepClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
			scanExports: async () => new Map(),
		},
		biomeClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
		},
		ruffClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
		},
		knipClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
		},
		jscpdClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
		},
		depChecker: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
		},
		testRunnerClient: {
			detectRunner: () => null,
			runTestFile: () => ({ failed: 0, error: false }),
		},
		goClient: { isGoAvailableAsync: async () => false },
		rustClient: { isAvailableAsync: async () => false },
		ensureTool: vi.fn(async () => null),
		cleanStaleTsBuildInfo: () => [],
		resetDispatchBaselines: () => {},
		resetLSPService: () => {},
		...overrides,
	}) as any;
}

describe("startup-scan verdict cache in session_start (#699)", () => {
	let restoreStartupMode: () => void;
	let previousDataDir: string | undefined;

	beforeEach(async () => {
		// The real config loader walks up from the session cwd to HOME (#4709);
		// a pinned fixture HOME keeps that read off the maintainer's home.
		pinFixtureHome("runtime-session-scan-cache");
		await installLspServiceDouble();
		restoreStartupMode = setStartupMode("full");
		previousDataDir = process.env.PILENS_DATA_DIR;
		// #958: force the synchronous snapshot body writer so the gz body a
		// session-start save produces is on disk immediately for the assertions
		// below (the worker offload is covered by project-snapshot.test.ts).
		process.env.PI_LENS_SNAPSHOT_PERSIST_SYNC = "1";
		resolveStartupScanContextSpy.mockClear();
		resolveStartupScanContextAsyncSpy.mockClear();
		logLatencySpy.mockClear();
		_resetStartupScanVerdictTtlForTests();
	});

	afterEach(() => {
		resetLSPConfigStateForTests();
		restoreStartupMode();
		if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = previousDataDir;
		delete process.env.PI_LENS_SNAPSHOT_PERSIST_SYNC;
		_resetStartupScanVerdictTtlForTests();
	});

	it("computes and persists the verdict on a cold snapshot, then reuses it on the next call without re-walking", async () => {
		const env = setupTestEnvironment("pi-lens-scan-cache-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			fs.mkdirSync(path.join(env.tmpDir, "project", ".git"), {
				recursive: true,
			});
			const cwd = path.join(env.tmpDir, "project");
			createTempFile(env.tmpDir, "project/index.ts", "export const x = 1;\n");

			const deps = makeDeps(cwd);
			await handleSessionStart(deps);
			expect(resolveStartupScanContextSpy).toHaveBeenCalledTimes(1);
			expect(logLatencySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "session_start_scan_context_compute",
					metadata: { mode: "full" },
				}),
			);
			expect(logLatencySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "session_start_total",
					metadata: { mode: "full", sameRoot: "unknown" },
				}),
			);
			const totalEntry = logLatencySpy.mock.calls
				.map(([entry]) => entry)
				.find((entry) => entry.phase === "session_start_total");
			expect(Date.parse(totalEntry.startedAt)).toBe(
				deps.runtime.sessionStartedAt,
			);

			const snapshotPath = getProjectSnapshotPath(cwd);
			expect(fs.existsSync(snapshotPath)).toBe(true);
			const snapshot = JSON.parse(
				gunzipSync(fs.readFileSync(snapshotPath)).toString("utf-8"),
			);
			expect(snapshot.startupScan).toBeDefined();
			expect(snapshot.startupScan.canWarmCaches).toBe(true);
			expect(typeof snapshot.startupScan.computedAt).toBe("number");

			// Second full session_start against the same (unchanged) project: the
			// persisted verdict is fresh — resolveStartupScanContext must NOT be
			// called again.
			resolveStartupScanContextSpy.mockClear();
			logLatencySpy.mockClear();
			const dbgLog: string[] = [];
			await handleSessionStart(makeDeps(cwd, (msg) => dbgLog.push(msg)));
			expect(resolveStartupScanContextSpy).not.toHaveBeenCalled();
			expect(logLatencySpy).not.toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "session_start_scan_context_compute",
				}),
			);
			expect(logLatencySpy).toHaveBeenCalledWith(
				expect.objectContaining({ phase: "session_start_total" }),
			);
			expect(dbgLog).toContainEqual(
				expect.stringContaining("session_start scan-context source=snapshot"),
			);
		} finally {
			env.cleanup();
		}
	});

	it("persists a negative (too-many-source-files) verdict and reuses it within the TTL", async () => {
		const env = setupTestEnvironment("pi-lens-scan-cache-neg-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		process.env.PI_LENS_STARTUP_SCAN_VERDICT_TTL_MS = "60000";
		try {
			const cwd = path.join(env.tmpDir, "project");
			fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });

			// Pre-seed a fresh negative verdict directly into the snapshot the way
			// a prior process would have (avoids creating an over-cap real tree here).
			const seedRuntime = new RuntimeCoordinator();
			seedRuntime.seedProjectSequence(0);
			const seedSnapshot = buildProjectSnapshotFromRuntime({
				cwd,
				runtime: seedRuntime,
				startupScan: {
					cwd,
					scanRoot: cwd,
					projectRoot: cwd,
					canWarmCaches: false,
					reason: "too-many-source-files",
					sourceFileCount: 5000,
					maxProjectFiles: getStartupScanMaxSourceFilesDerived(cwd),
					maxScanEntries: getStartupScanMaxEntries(),
					computedAt: Date.now(),
				},
			});
			saveProjectSnapshot(cwd, seedSnapshot);

			await handleSessionStart(makeDeps(cwd));
			expect(resolveStartupScanContextSpy).not.toHaveBeenCalled();
		} finally {
			delete process.env.PI_LENS_STARTUP_SCAN_VERDICT_TTL_MS;
			env.cleanup();
		}
	});

	it("re-walks once the persisted negative verdict has expired past its TTL", async () => {
		const env = setupTestEnvironment("pi-lens-scan-cache-expired-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		process.env.PI_LENS_STARTUP_SCAN_VERDICT_TTL_MS = "1000";
		try {
			const cwd = path.join(env.tmpDir, "project");
			fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
			createTempFile(env.tmpDir, "project/index.ts", "export const x = 1;\n");

			const seedRuntime = new RuntimeCoordinator();
			seedRuntime.seedProjectSequence(0);
			const seedSnapshot = buildProjectSnapshotFromRuntime({
				cwd,
				runtime: seedRuntime,
				startupScan: {
					cwd,
					scanRoot: cwd,
					projectRoot: cwd,
					canWarmCaches: false,
					reason: "too-many-source-files",
					sourceFileCount: 5000,
					// Current bounds, so the TTL is the only thing that expires here.
					maxProjectFiles: getStartupScanMaxSourceFilesDerived(cwd),
					maxScanEntries: getStartupScanMaxEntries(),
					computedAt: Date.now() - 10_000, // well past the 1s TTL
				},
			});
			saveProjectSnapshot(cwd, seedSnapshot);

			await handleSessionStart(makeDeps(cwd));
			expect(resolveStartupScanContextSpy).toHaveBeenCalledTimes(1);
		} finally {
			delete process.env.PI_LENS_STARTUP_SCAN_VERDICT_TTL_MS;
			env.cleanup();
		}
	});

	it("logs total latency on the quick startup path", async () => {
		restoreStartupMode();
		restoreStartupMode = setStartupMode("quick");
		const env = setupTestEnvironment("pi-lens-scan-cache-quick-");
		const globals = globalThis as unknown as {
			__piLensWarmupScheduled?: boolean;
		};
		const previousWarmup = globals.__piLensWarmupScheduled;
		globals.__piLensWarmupScheduled = true;
		try {
			await handleSessionStart(makeDeps(env.tmpDir));
			expect(logLatencySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "session_start_total",
					metadata: { mode: "quick", sameRoot: "unknown" },
				}),
			);
		} finally {
			globals.__piLensWarmupScheduled = previousWarmup;
			env.cleanup();
		}
	});

	it("logs the deferred quick-mode scan-context computation", async () => {
		restoreStartupMode();
		restoreStartupMode = setStartupMode("quick");
		const env = setupTestEnvironment("pi-lens-scan-cache-quick-warmup-");
		const globals = globalThis as unknown as {
			__piLensWarmupScheduled?: boolean;
		};
		const previousWarmup = globals.__piLensWarmupScheduled;
		const previousDelay = process.env.PI_LENS_WARMUP_DELAY_MS;
		globals.__piLensWarmupScheduled = false;
		process.env.PI_LENS_WARMUP_DELAY_MS = "1";
		resolveStartupScanContextAsyncSpy.mockResolvedValueOnce({
			cwd: env.tmpDir,
			scanRoot: env.tmpDir,
			canWarmCaches: false,
			reason: "no-project-root",
			sourceFileCount: 0,
			computedAt: Date.now(),
		});
		vi.useFakeTimers();
		try {
			await handleSessionStart(makeDeps(env.tmpDir));
			await vi.advanceTimersByTimeAsync(1);
			expect(resolveStartupScanContextAsyncSpy).toHaveBeenCalledTimes(1);
			expect(logLatencySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "session_start_scan_context_compute",
					metadata: { mode: "quick-background" },
				}),
			);
		} finally {
			vi.useRealTimers();
			globals.__piLensWarmupScheduled = previousWarmup;
			if (previousDelay === undefined)
				delete process.env.PI_LENS_WARMUP_DELAY_MS;
			else process.env.PI_LENS_WARMUP_DELAY_MS = previousDelay;
			env.cleanup();
		}
	});

	it("fails open (re-walks, does not throw) when project-snapshot.json is corrupt", async () => {
		const env = setupTestEnvironment("pi-lens-scan-cache-corrupt-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const cwd = path.join(env.tmpDir, "project");
			fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
			createTempFile(env.tmpDir, "project/index.ts", "export const x = 1;\n");

			const snapshotPath = getProjectSnapshotPath(cwd);
			fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
			fs.writeFileSync(snapshotPath, "{ not valid json");

			await expect(handleSessionStart(makeDeps(cwd))).resolves.not.toThrow();
			expect(resolveStartupScanContextSpy).toHaveBeenCalledTimes(1);
		} finally {
			env.cleanup();
		}
	});
});

// #6733: a failed madge run was cached, so every later session read "no
// cycles" from a scan that never ran.
describe("session_start caches only a madge scan that ran (#6733)", () => {
	let restoreStartupMode: () => void;
	let previousDataDir: string | undefined;
	const deferMs = { ...STARTUP_TASK_DEFER_MS };

	beforeEach(async () => {
		pinFixtureHome("runtime-session-madge-cache");
		setProjectTrustState("trusted");
		await installLspServiceDouble();
		restoreStartupMode = setStartupMode("full");
		previousDataDir = process.env.PILENS_DATA_DIR;
		// Each cell waits for every task; none is about their deferral.
		for (const task of Object.keys(deferMs))
			STARTUP_TASK_DEFER_MS[task as keyof typeof deferMs] = 0;
	});

	afterEach(() => {
		Object.assign(STARTUP_TASK_DEFER_MS, deferMs);
		resetProjectTrust();
		resetLSPConfigStateForTests();
		restoreStartupMode();
		if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = previousDataDir;
	});

	it.each([
		["a failed scan", { circular: [], count: 0 }, 0],
		["a completed scan", { circular: [], count: 0, analyzed: true }, 1],
	])("%s is written %s times", async (_name, scan, writes) => {
		const env = setupTestEnvironment("pi-lens-madge-cache-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const cwd = path.join(env.tmpDir, "project");
			fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
			createTempFile(env.tmpDir, "project/index.ts", "export const x = 1;\n");
			createTempFile(env.tmpDir, "project/package.json", "{}\n");
			createTempFile(env.tmpDir, "project/tsconfig.json", "{}\n");
			const writeCache = vi.fn();
			const scanProject = vi.fn(async () => scan);
			// Every startup task, not only madge: the others write the project
			// data dir too, and recreated the fixture after its removal.
			const running = new Set<string>();
			let madgeEnded = false;
			let settle!: () => void;
			const settled = new Promise<void>((resolve) => {
				settle = resolve;
			});
			const dbg = vi.fn((message: string) => {
				const task = message.match(/^session_start task (\S+): (\w+)/);
				if (task?.[2] === "scheduled") running.add(task[1]!);
				if (task?.[2] !== "end") return;
				running.delete(task[1]!);
				madgeEnded ||= task[1] === "madge";
				if (madgeEnded && running.size === 0) settle();
			});
			const deps = makeDeps(cwd, dbg, {
				cacheManager: { writeCache, readCache: () => null },
				depChecker: {
					isAvailable: () => true,
					ensureAvailable: async () => true,
					scanProject,
				},
			});
			await handleSessionStart(deps);
			await settled;
			expect(scanProject).toHaveBeenCalled();
			expect(
				writeCache.mock.calls.filter(([key]) => key === "madge"),
			).toHaveLength(writes);
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-madge-cache-");
		}
	});
});
