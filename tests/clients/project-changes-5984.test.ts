/**
 * #5984: change-log replay, reader-side floor row and cursor reset, and
 * snapshot sequence meta.
 *
 * Recurrence: a 100k-row append-only log made session_start fold every line
 * and re-realpath every key synchronously (12.5 s + 12.6 s on the reporter's
 * machine), and the snapshot meta persisted seq 0 so the #1019 partial replay
 * never bounded the next session. The fixture below builds 100k rows through
 * the real `handleSessionStart` path and reads the production latency record,
 * not a test-clock delta. No compaction runs: the log is append-only and the
 * reader side (cursor reset, floor row, missing-path retirement) is what this
 * PR keeps.
 */
import fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withResidentBootstrap } from "../support/bootstrap-access.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import {
	appendProjectChange,
	appendProjectChangeAllocated,
	getProjectChangeLogPath,
	type ProjectSequenceBase,
	getSequenceFoldCountForTests,
	isNormalizedProjectSequenceMap,
	readChangesSince,
	readLatestProjectSequence,
	readLatestProjectSequenceAsync,
	readProjectChanges,
	resetSequenceFoldCountForTests,
} from "../../clients/project-changes.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../../clients/latency-logger.js";
import {
	buildProjectSnapshotFromRuntime,
	getProjectSnapshotMetaPath,
	isProjectSnapshotFresh,
	loadProjectSnapshot,
	isProjectSnapshotMetaStale,
	persistProjectSequenceSnapshotMeta,
	readProjectSnapshotMeta,
	saveProjectSnapshot,
	saveRuntimeProjectSnapshot,
	waitForProjectSnapshotPersistsForTests,
} from "../../clients/project-snapshot.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleSessionStart } from "../../clients/runtime-session.js";
import { resetLSPConfigStateForTests } from "../../clients/lsp/config.js";
import { _resetSubagentModeForTests } from "../../clients/subagent-mode.js";
import { waitFor } from "./interleaving-kit.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";
import {
	createTempFile,
	pinFixtureHome,
	setupTestEnvironment,
	useTrackedTempDirs,
} from "./test-utils.js";

useTrackedTempDirs("pi-lens-changes-5984-");

const LEGACY_FIXTURE = path.resolve(
	__dirname,
	"../fixtures/change-log/legacy-4.3.0.jsonl",
);

function makeDeps(ctxCwd: string, runtime: RuntimeCoordinator) {
	return withResidentBootstrap({
		ctxCwd,
		getFlag: () => false,
		notify: vi.fn(),
		dbg: () => {},
		log: () => {},
		runtime,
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
	}) as any;
}

function makeProject(env: { tmpDir: string }): string {
	const cwd = path.join(env.tmpDir, "project");
	fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
	createTempFile(env.tmpDir, "project/index.ts", "export const x = 1;\n");
	createTempFile(env.tmpDir, "project/src/live-a.ts", "export const a = 1;\n");
	createTempFile(env.tmpDir, "project/src/live-b.ts", "export const b = 1;\n");
	return cwd;
}

function row(
	seq: number,
	filePath: string,
	fileSeq: number,
	extra: Record<string, unknown> = {},
) {
	return {
		seq,
		timestamp: new Date(seq * 1000).toISOString(),
		sessionId: "seeded",
		turnIndex: 0,
		source: "agent-edit" as const,
		filePath,
		fileSeq,
		...extra,
	};
}

function writeLargeLog(args: {
	cwd: string;
	rows: number;
	liveA: string;
	liveB: string;
	uniqueGone: boolean;
}): void {
	const logPath = getProjectChangeLogPath(args.cwd);
	fs.mkdirSync(path.dirname(logPath), { recursive: true });
	const fd = fs.openSync(logPath, "w");
	let buffer = "";
	const flush = () => {
		if (buffer.length > 0) {
			fs.writeSync(fd, buffer);
			buffer = "";
		}
	};
	try {
		for (let seq = 1; seq <= args.rows; seq++) {
			const isA = seq === 1;
			const isB = seq === 2;
			const filePath = args.uniqueGone
				? isA
					? args.liveA
					: isB
						? args.liveB
						: path.join(
								"/nonexistent/pi-lens-5984",
								`d${seq}`,
								`file-${seq}.ts`,
							)
				: args.liveA;
			const fileSeq = args.uniqueGone ? (isA ? 3 : isB ? 2 : seq) : seq;
			buffer += `${JSON.stringify({
				seq,
				timestamp: new Date(seq * 1000).toISOString(),
				sessionId: "seeded",
				turnIndex: 0,
				source: seq > 2 ? "opaque-script" : "agent-edit",
				filePath,
				fileSeq,
			})}\n`;
			if ((seq & 1023) === 0) {
				fs.writeSync(fd, buffer);
				buffer = "";
			}
		}
		flush();
	} finally {
		fs.closeSync(fd);
	}
}

/** Counts the change rows parsed and the paths stat'ed while `run` runs. */
async function counted<T>(run: () => Promise<T>) {
	const realParse = JSON.parse;
	const realStat = nodeFs.statSync;
	let parsed = 0;
	const statted: string[] = [];
	JSON.parse = ((
		text: string,
		reviver?: (k: string, v: unknown) => unknown,
	) => {
		if (text.startsWith("{") && text.includes('"fileSeq":')) parsed++;
		return realParse(text, reviver);
	}) as typeof JSON.parse;
	nodeFs.statSync = ((file: fs.PathLike, options?: unknown) => {
		statted.push(String(file));
		return (realStat as (...args: unknown[]) => fs.Stats)(file, options);
	}) as typeof nodeFs.statSync;
	syncBuiltinESMExports();
	try {
		const result = await run();
		return { result, parsed, statted };
	} finally {
		JSON.parse = realParse;
		nodeFs.statSync = realStat;
		syncBuiltinESMExports();
	}
}

async function latencyRowsFrom(offset: number) {
	await flushLatencyLog();
	const read = readNdjsonRows<Record<string, unknown>>(
		getLatencyLogPath(),
		offset,
	);
	expect(read.skipped).toBe(0);
	return read.rows;
}

function latencyOffset(): number {
	try {
		return fs.statSync(getLatencyLogPath()).size;
	} catch {
		return 0;
	}
}

function phaseRow(
	rows: Array<Record<string, unknown>>,
	phase: string,
): Record<string, unknown> {
	const found = rows.find((row) => row.phase === phase);
	if (!found) throw new Error(`latency phase ${phase} not recorded`);
	return found;
}

describe("#5984 change-log replay, reader side and snapshot seq meta", () => {
	const globals = globalThis as unknown as {
		__piLensFirstSessionDone?: boolean;
		__piLensWarmupScheduled?: boolean;
	};
	let prevFirst: boolean | undefined;
	let prevWarmup: boolean | undefined;
	let prevStartupMode: string | undefined;
	let prevDataDir: string | undefined;
	let prevSync: string | undefined;
	let prevBudget: string | undefined;

	beforeEach(async () => {
		pinFixtureHome("project-changes-5984");
		await installLspServiceDouble();
		prevFirst = globals.__piLensFirstSessionDone;
		prevWarmup = globals.__piLensWarmupScheduled;
		prevStartupMode = process.env.PI_LENS_STARTUP_MODE;
		prevDataDir = process.env.PILENS_DATA_DIR;
		prevSync = process.env.PI_LENS_SNAPSHOT_PERSIST_SYNC;
		prevBudget = process.env.PI_LENS_SEQUENCE_READ_BUDGET_MS;
		globals.__piLensFirstSessionDone = true;
		globals.__piLensWarmupScheduled = true;
		process.env.PI_LENS_STARTUP_MODE = "quick";
		delete process.env.PI_LENS_SEQUENCE_READ_BUDGET_MS;
		process.env.PI_LENS_SNAPSHOT_PERSIST_SYNC = "1";
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		resetSequenceFoldCountForTests();
		resetDegradationLedger();
		_resetSubagentModeForTests();
	});

	afterEach(async () => {
		await waitForProjectSnapshotPersistsForTests();
		vi.unstubAllEnvs();
		resetLSPConfigStateForTests();
		globals.__piLensFirstSessionDone = prevFirst;
		globals.__piLensWarmupScheduled = prevWarmup;
		if (prevStartupMode === undefined) delete process.env.PI_LENS_STARTUP_MODE;
		else process.env.PI_LENS_STARTUP_MODE = prevStartupMode;
		if (prevDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = prevDataDir;
		if (prevSync === undefined)
			delete process.env.PI_LENS_SNAPSHOT_PERSIST_SYNC;
		else process.env.PI_LENS_SNAPSHOT_PERSIST_SYNC = prevSync;
		if (prevBudget === undefined)
			delete process.env.PI_LENS_SEQUENCE_READ_BUDGET_MS;
		else process.env.PI_LENS_SEQUENCE_READ_BUDGET_MS = prevBudget;
		vi.restoreAllMocks();
		_resetSubagentModeForTests();
	});

	it(
		"a 100k-row log replays behind the first session_start and only its tail on the second, without rewriting the log",
		async () => {
			const env = setupTestEnvironment("pi-lens-changes-5984-100k-");
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			try {
				const cwd = makeProject(env);
				const liveA = path.join(cwd, "src", "live-a.ts");
				const liveB = path.join(cwd, "src", "live-b.ts");
				const gone = path.join(
					"/nonexistent/pi-lens-5984",
					"d99999",
					"file-99999.ts",
				);
				writeLargeLog({ cwd, rows: 100_000, liveA, liveB, uniqueGone: true });
				const logPath = getProjectChangeLogPath(cwd);
				const firstInode = fs.statSync(logPath).ino;
				const firstSize = fs.statSync(logPath).size;
				expect(firstSize).toBeGreaterThan(1_000_000);
				await flushLatencyLog();
				const firstOffset = latencyOffset();
				const runtime = new RuntimeCoordinator();
				const said: string[] = [];
				await handleSessionStart({
					...makeDeps(cwd, runtime),
					dbg: (message: string) => said.push(message),
				});
				const firstRows = await latencyRowsFrom(firstOffset);
				const sequenceRead = phaseRow(firstRows, "session_start_sequence_read");
				expect(sequenceRead.metadata).toMatchObject({ timedOut: true });
				// It did not wait for the replay at all.
				expect(said).toContainEqual(
					expect.stringContaining("replaying in the background"),
				);

				// The background replay folds, retires missing paths, seeds runtime
				// and persists the folded meta seq. It does not rewrite the log.
				await waitFor(
					() => readProjectSnapshotMeta(cwd)?.seq ?? -1,
					(metaSeq) => metaSeq === 100_000,
					{ timeoutMs: 30_000 },
				);
				const meta = readProjectSnapshotMeta(cwd);
				expect(meta?.seq).toBe(100_000);
				expect(meta?.logEntries).toBe(100_000);
				const keyA = normalizeMapKey(path.resolve(liveA));
				const keyB = normalizeMapKey(path.resolve(liveB));
				const persisted = new Map(meta?.sequenceIndex?.fileSeqByPath ?? []);
				expect([...persisted.keys()].sort()).toEqual([keyA, keyB].sort());
				expect(persisted.get(keyA)).toBe(3);
				expect(persisted.get(keyB)).toBe(2);
				expect(fs.statSync(logPath).ino).toBe(firstInode);
				expect(fs.statSync(logPath).size).toBe(firstSize);
				const logged = readProjectChanges(cwd);
				expect(logged).toHaveLength(100_000);
				expect(logged.some((entry) => entry.floorRow)).toBe(false);
				expect(runtime.projectSeq).toBe(100_000);
				expect(runtime.getFileSeq(liveA)).toBe(3);
				expect(runtime.getFileSeq(gone)).toBe(0);
				expect(runtime.getFilesChangedSince(0)).toEqual([]);
				const fullReplay = readLatestProjectSequence(cwd);
				expect(fullReplay.projectSeq).toBe(100_000);
				expect(
					readChangesSince(cwd, 0, 10).some((entry) => entry.floorRow),
				).toBe(false);

				const tail = runtime.recordProjectMutation({
					filePath: liveA,
					source: "agent-write",
					cwd,
				});
				expect(tail).toMatchObject({ projectSeq: 100_001, fileSeq: 4 });
				await flushLatencyLog();
				const secondOffset = latencyOffset();
				resetSequenceFoldCountForTests();
				const next = new RuntimeCoordinator();
				const second = await counted(() =>
					handleSessionStart(makeDeps(cwd, next)),
				);
				// The bound: line 100_000 and the one row after it are parsed, and
				// only that row's path is checked. liveB is in the base alone.
				expect(second.parsed).toBe(2);
				const keyOf = (file: string) => normalizeMapKey(path.resolve(file));
				expect(second.statted).toContain(keyOf(liveA));
				expect(second.statted).not.toContain(keyOf(liveB));
				const secondRows = await latencyRowsFrom(secondOffset);
				const secondRead = phaseRow(secondRows, "session_start_sequence_read");
				expect(secondRead.metadata).toMatchObject({
					timedOut: false,
					entries: 2,
				});
				expect(getSequenceFoldCountForTests()).toBe(1);
				expect(next.projectSeq).toBe(100_001);
				expect(next.getFileSeq(liveA)).toBe(4);
				expect(next.getFileSeq(liveB)).toBe(2);
				expect(next.getFileSeq(gone)).toBe(0);
				expect(fs.statSync(logPath).ino).toBe(firstInode);
				expect(readProjectChanges(cwd)).toHaveLength(100_001);
			} finally {
				env.cleanup();
			}
		},
		scaledTestTimeout(45_000),
	);

	it("seeds and merges a folded normalized map without re-running realpath per key", () => {
		const env = setupTestEnvironment("pi-lens-changes-5984-seed-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const cwd = makeProject(env);
			const liveA = path.join(cwd, "src", "live-a.ts");
			appendProjectChange(cwd, row(1, liveA, 1));
			const latest = readLatestProjectSequence(cwd);
			expect(isNormalizedProjectSequenceMap(latest.fileSeqByPath)).toBe(true);
			const runtime = new RuntimeCoordinator();
			const merging = new RuntimeCoordinator();
			merging.seedProjectSequence(0);
			const realNative = nodeFs.realpathSync.native;
			let calls = 0;
			nodeFs.realpathSync.native = ((
				...args: Parameters<typeof realNative>
			) => {
				calls++;
				return realNative(...args);
			}) as typeof nodeFs.realpathSync.native;
			try {
				runtime.seedProjectSequence(
					latest.projectSeq,
					latest.fileSeqByPath,
					latest.logEntries,
				);
				merging.mergeProjectSequence(
					latest.projectSeq,
					latest.fileSeqByPath,
					latest.logEntries,
				);
				expect(calls).toBe(0);
				nodeFs.realpathSync.native = realNative;
				expect(runtime.getFileSeq(liveA)).toBe(1);
				expect(merging.getFileSeq(liveA)).toBe(1);
			} finally {
				nodeFs.realpathSync.native = realNative;
			}
		} finally {
			env.cleanup();
		}
	});

	it(
		"the async parse yields so a concurrent budget timer can win before parsing finishes",
		async () => {
			const env = setupTestEnvironment("pi-lens-changes-5984-parse-yield-");
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			try {
				const cwd = makeProject(env);
				const liveA = path.join(cwd, "src", "live-a.ts");
				const liveB = path.join(cwd, "src", "live-b.ts");
				writeLargeLog({ cwd, rows: 100_000, liveA, liveB, uniqueGone: false });
				const logPath = getProjectChangeLogPath(cwd);
				const realReadFile = nodeFs.promises.readFile;
				let resolveTimer!: (value: string) => void;
				const timer = new Promise<string>((resolve) => {
					resolveTimer = resolve;
				});
				nodeFs.promises.readFile = (async (file: string, options?: unknown) => {
					const result = await realReadFile.call(
						nodeFs.promises,
						file,
						options as never,
					);
					if (String(file) === logPath) {
						setImmediate(() => resolveTimer("timer"));
					}
					return result;
				}) as unknown as typeof nodeFs.promises.readFile;
				let readPromise: Promise<unknown> | undefined;
				try {
					readPromise = readLatestProjectSequenceAsync(cwd, {
						projectSeq: 100_000,
						fileSeqByPath: [],
						sinceSeq: 100_000,
						logEntries: 200_000,
					});
					const winner = await Promise.race([
						readPromise.then(() => "read"),
						timer,
					]);
					expect(winner).toBe("timer");
				} finally {
					await readPromise;
					nodeFs.promises.readFile = realReadFile;
				}
			} finally {
				env.cleanup();
			}
		},
		scaledTestTimeout(15_000),
	);

	it(
		"the async fold yields so a concurrent budget timer can win before the fold finishes",
		async () => {
			const env = setupTestEnvironment("pi-lens-changes-5984-yield-");
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			try {
				const cwd = makeProject(env);
				const liveA = path.join(cwd, "src", "live-a.ts");
				const liveB = path.join(cwd, "src", "live-b.ts");
				writeLargeLog({ cwd, rows: 3_000, liveA, liveB, uniqueGone: true });
				const logPath = getProjectChangeLogPath(cwd);
				const realReadFile = nodeFs.promises.readFile;
				let resolveTimer!: (value: string) => void;
				const timer = new Promise<string>((resolve) => {
					resolveTimer = resolve;
				});
				nodeFs.promises.readFile = (async (file: string, options?: unknown) => {
					const result = await realReadFile.call(
						nodeFs.promises,
						file,
						options as never,
					);
					if (String(file) === logPath) {
						setImmediate(() => resolveTimer("timer"));
					}
					return result;
				}) as unknown as typeof nodeFs.promises.readFile;
				let readPromise: Promise<unknown> | undefined;
				try {
					readPromise = readLatestProjectSequenceAsync(cwd);
					const winner = await Promise.race([
						readPromise.then(() => "read"),
						timer,
					]);
					expect(winner).toBe("timer");
				} finally {
					await readPromise;
					nodeFs.promises.readFile = realReadFile;
				}
			} finally {
				env.cleanup();
			}
		},
		scaledTestTimeout(15_000),
	);

	it("a floor row raises the project seq and folds no path", async () => {
		const env = setupTestEnvironment("pi-lens-changes-5984-floor-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const cwd = makeProject(env);
			const liveA = path.join(cwd, "src", "live-a.ts");
			const liveB = path.join(cwd, "src", "live-b.ts");
			const logPath = getProjectChangeLogPath(cwd);
			fs.mkdirSync(path.dirname(logPath), { recursive: true });
			const floor = row(50, liveA, 9, {
				sessionId: "future",
				source: "external",
				floorRow: true,
			});
			fs.writeFileSync(
				logPath,
				`${JSON.stringify(floor)}\n${JSON.stringify(row(3, liveB, 2))}\n`,
			);
			const keyA = normalizeMapKey(path.resolve(liveA));
			const keyB = normalizeMapKey(path.resolve(liveB));
			resetSequenceFoldCountForTests();
			const syncIndex = readLatestProjectSequence(cwd);
			expect(syncIndex.projectSeq).toBe(50);
			expect([...syncIndex.fileSeqByPath.keys()]).toEqual([keyB]);
			expect(syncIndex.fileSeqByPath.has(keyA)).toBe(false);
			expect(syncIndex.fileSeqByPath.get(keyB)).toBe(2);
			expect(getSequenceFoldCountForTests()).toBe(1);
			expect(readChangesSince(cwd, 0).map((entry) => entry.seq)).toEqual([3]);
			resetSequenceFoldCountForTests();
			const asyncIndex = await readLatestProjectSequenceAsync(cwd);
			expect(asyncIndex.projectSeq).toBe(50);
			expect([...asyncIndex.fileSeqByPath.keys()]).toEqual([keyB]);
			expect(asyncIndex.fileSeqByPath.has(keyA)).toBe(false);
			expect(getSequenceFoldCountForTests()).toBe(1);
			let seenMax = -1;
			appendProjectChangeAllocated(cwd, (maxSeq) => {
				seenMax = maxSeq;
				return row(maxSeq + 1, liveB, 3);
			});
			expect(seenMax).toBe(50);
		} finally {
			env.cleanup();
		}
	});

	it("retires a missing path but keeps a path whose stat fails with another error", async () => {
		const env = setupTestEnvironment("pi-lens-changes-5984-stat-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const realStat = nodeFs.statSync;
		const realExists = nodeFs.existsSync;
		try {
			const cwd = makeProject(env);
			const liveA = path.join(cwd, "src", "live-a.ts");
			const gone = path.join(cwd, "src", "gone.ts");
			const eacces = path.join(cwd, "src", "unreadable.ts");
			const enotdir = path.join(cwd, "src", "not-a-dir", "child.ts");
			appendProjectChange(cwd, row(1, liveA, 1));
			appendProjectChange(cwd, row(2, gone, 2));
			appendProjectChange(cwd, row(3, eacces, 3));
			appendProjectChange(cwd, row(4, enotdir, 4));
			const keyEacces = normalizeMapKey(path.resolve(eacces));
			const keyEnotdir = normalizeMapKey(path.resolve(enotdir));
			const codeError = (code: string) =>
				Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;
			nodeFs.statSync = ((file: fs.PathLike, options?: unknown) => {
				const target = String(file);
				if (target === keyEacces) throw codeError("EACCES");
				if (target === keyEnotdir) throw codeError("ENOTDIR");
				return (realStat as (...args: unknown[]) => fs.Stats)(file, options);
			}) as typeof nodeFs.statSync;
			// Simulate existsSync's old error-hiding answer so the pre-fix code
			// retires the EACCES path.
			nodeFs.existsSync = ((file: fs.PathLike) => {
				const target = String(file);
				if (target === keyEacces || target === keyEnotdir) return false;
				return realExists(file);
			}) as typeof nodeFs.existsSync;
			syncBuiltinESMExports();
			const index = await readLatestProjectSequenceAsync(cwd);
			const keys = [...index.fileSeqByPath.keys()];
			expect(keys).toContain(normalizeMapKey(path.resolve(liveA)));
			expect(keys).toContain(keyEacces);
			expect(index.fileSeqByPath.get(keyEacces)).toBe(3);
			expect(keys).not.toContain(keyEnotdir);
			expect(keys).not.toContain(normalizeMapKey(path.resolve(gone)));
		} finally {
			nodeFs.statSync = realStat;
			nodeFs.existsSync = realExists;
			syncBuiltinESMExports();
			env.cleanup();
		}
	});

	it("the async read resolves cold rather than rejecting when a write leaves the log unreadable", async () => {
		const env = setupTestEnvironment("pi-lens-changes-5984-read-fail-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const realReadFile = nodeFs.promises.readFile;
		try {
			const cwd = makeProject(env);
			const liveA = path.join(cwd, "src", "live-a.ts");
			appendProjectChange(cwd, row(1, liveA, 1));
			nodeFs.promises.readFile = (async () => {
				throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			}) as unknown as typeof nodeFs.promises.readFile;
			try {
				const index = await readLatestProjectSequenceAsync(cwd);
				expect(index.projectSeq).toBe(0);
				expect([...index.fileSeqByPath.keys()]).toEqual([]);
			} finally {
				nodeFs.promises.readFile = realReadFile;
			}
		} finally {
			nodeFs.promises.readFile = realReadFile;
			env.cleanup();
		}
	});

	it("restarts the allocation cursor when a second process replaces the log with a new inode", () => {
		const env = setupTestEnvironment("pi-lens-changes-5984-inode-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const cwd = makeProject(env);
			const liveA = path.join(cwd, "src", "live-a.ts");
			const logPath = getProjectChangeLogPath(cwd);
			for (let seq = 1; seq <= 5; seq++) {
				appendProjectChange(cwd, row(seq, liveA, seq));
			}
			expect(readLatestProjectSequence(cwd).projectSeq).toBe(5);
			const oldSize = fs.statSync(logPath).size;
			const replacement = `${logPath}.next`;
			fs.writeFileSync(
				replacement,
				`${JSON.stringify(row(100, liveA, 99))}\n${"\n".repeat(oldSize + 10)}`,
			);
			fs.renameSync(replacement, logPath);
			expect(fs.statSync(logPath).size).toBeGreaterThan(oldSize);
			let seenMax = -1;
			let allocated = -1;
			appendProjectChangeAllocated(cwd, (maxSeq) => {
				seenMax = maxSeq;
				allocated = maxSeq + 1;
				return row(allocated, liveA, maxSeq + 1);
			});
			expect(seenMax).toBe(100);
			expect(allocated).toBe(101);
		} finally {
			env.cleanup();
		}
	});

	it("restarts the allocation cursor when the file's device identity changes", () => {
		const env = setupTestEnvironment("pi-lens-changes-5984-dev-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const realFstat = nodeFs.fstatSync;
		try {
			const cwd = makeProject(env);
			const liveA = path.join(cwd, "src", "live-a.ts");
			const logPath = getProjectChangeLogPath(cwd);
			for (let seq = 1; seq <= 5; seq++) {
				appendProjectChange(cwd, row(seq, liveA, seq));
			}
			expect(readLatestProjectSequence(cwd).projectSeq).toBe(5);
			const oldSize = fs.statSync(logPath).size;
			fs.writeFileSync(
				logPath,
				`${JSON.stringify(row(100, liveA, 99))}\n${"\n".repeat(oldSize + 10)}`,
			);
			expect(fs.statSync(logPath).size).toBeGreaterThan(oldSize);
			nodeFs.fstatSync = ((fd: number) => {
				const stat = realFstat(fd);
				return Object.assign(Object.create(stat), stat, {
					dev: stat.dev + 1,
				}) as fs.Stats;
			}) as typeof nodeFs.fstatSync;
			syncBuiltinESMExports();
			let seenMax = -1;
			let allocated = -1;
			appendProjectChangeAllocated(cwd, (maxSeq) => {
				seenMax = maxSeq;
				allocated = maxSeq + 1;
				return row(allocated, liveA, maxSeq + 1);
			});
			expect(seenMax).toBe(100);
			expect(allocated).toBe(101);
		} finally {
			nodeFs.fstatSync = realFstat;
			syncBuiltinESMExports();
			env.cleanup();
		}
	});

	it("restarts the allocation cursor when the log shrinks in place", () => {
		const env = setupTestEnvironment("pi-lens-changes-5984-shrink-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const cwd = makeProject(env);
			const liveA = path.join(cwd, "src", "live-a.ts");
			const logPath = getProjectChangeLogPath(cwd);
			for (let seq = 1; seq <= 5; seq++) {
				appendProjectChange(cwd, row(seq, liveA, seq));
			}
			expect(readLatestProjectSequence(cwd).projectSeq).toBe(5);
			const oldSize = fs.statSync(logPath).size;
			const inode = fs.statSync(logPath).ino;
			fs.writeFileSync(logPath, `${JSON.stringify(row(10, liveA, 10))}\n`);
			expect(fs.statSync(logPath).ino).toBe(inode);
			expect(fs.statSync(logPath).size).toBeLessThan(oldSize);
			let seenMax = -1;
			let allocated = -1;
			appendProjectChangeAllocated(cwd, (maxSeq) => {
				seenMax = maxSeq;
				allocated = maxSeq + 1;
				return row(allocated, liveA, maxSeq + 1);
			});
			expect(seenMax).toBe(10);
			expect(allocated).toBe(11);
		} finally {
			env.cleanup();
		}
	});

	it("persists a stale meta at the folded seq without regressing newer, incomplete or foreign meta", () => {
		const env = setupTestEnvironment("pi-lens-changes-5984-meta-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const cwd = makeProject(env);
			const liveA = path.join(cwd, "src", "live-a.ts");
			const runtime = new RuntimeCoordinator();
			runtime.seedProjectSequence(5);
			saveProjectSnapshot(
				cwd,
				buildProjectSnapshotFromRuntime({ cwd, runtime }),
			);
			expect(
				persistProjectSequenceSnapshotMeta({
					cwd,
					projectSeq: 3,
					fileSeqByPath: [[liveA, 1]],
					fileSeqCount: 1,
					logEntries: 1,
				}),
			).toMatchObject({ persisted: false, reason: "newer-meta" });
			expect(readProjectSnapshotMeta(cwd)?.seq).toBe(5);

			const metaPath = getProjectSnapshotMetaPath(cwd);
			fs.writeFileSync(
				metaPath,
				JSON.stringify({
					timestamp: new Date().toISOString(),
					version: 2,
					seq: 2,
					incompleteSeq: 2,
					incomplete: true,
				}),
			);
			expect(
				persistProjectSequenceSnapshotMeta({
					cwd,
					projectSeq: 7,
					fileSeqByPath: [[liveA, 2]],
					fileSeqCount: 1,
					logEntries: 2,
				}),
			).toMatchObject({ persisted: false, reason: "incomplete" });
			expect(readProjectSnapshotMeta(cwd)?.incomplete).toBe(true);

			fs.writeFileSync(
				metaPath,
				JSON.stringify({
					timestamp: new Date().toISOString(),
					version: 999,
					seq: 2,
				}),
			);
			expect(
				persistProjectSequenceSnapshotMeta({
					cwd,
					projectSeq: 7,
					fileSeqByPath: [[liveA, 2]],
					fileSeqCount: 1,
					logEntries: 2,
				}),
			).toMatchObject({ persisted: false, reason: "foreign-version" });

			fs.writeFileSync(
				metaPath,
				JSON.stringify({
					timestamp: new Date().toISOString(),
					version: 2,
					seq: 0,
				}),
			);
			expect(
				persistProjectSequenceSnapshotMeta({
					cwd,
					projectSeq: 7,
					fileSeqByPath: [[liveA, 2]],
					fileSeqCount: 1,
					logEntries: 2,
				}),
			).toMatchObject({ persisted: true });
			const meta = readProjectSnapshotMeta(cwd);
			expect(meta).toMatchObject({
				seq: 7,
				bodySeq: 0,
				logEntries: 2,
				sequenceIndex: { projectSeq: 7, fileSeqByPath: [[liveA, 2]] },
			});
			expect(isProjectSnapshotMetaStale(meta!, 7)).toBe(true);
			expect(
				persistProjectSequenceSnapshotMeta({
					cwd,
					projectSeq: 7,
					fileSeqByPath: [[liveA, 2]],
					fileSeqCount: 1,
					logEntries: 2,
				}),
			).toMatchObject({ persisted: false, reason: "unchanged" });
			fs.rmSync(metaPath, { force: true });
			expect(
				persistProjectSequenceSnapshotMeta({
					cwd,
					projectSeq: 0,
					fileSeqByPath: [],
					fileSeqCount: 0,
					logEntries: 0,
				}),
			).toMatchObject({ persisted: false, reason: "no-sequence" });
		} finally {
			env.cleanup();
		}
	});

	it(
		"a failed meta persist leaves the read result standing and records one bounded degradation",
		async () => {
			const env = setupTestEnvironment("pi-lens-changes-5984-meta-fail-");
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			try {
				const cwd = makeProject(env);
				const liveA = path.join(cwd, "src", "live-a.ts");
				appendProjectChange(cwd, row(5, liveA, 2));
				const metaPath = getProjectSnapshotMetaPath(cwd);
				// A directory at the meta path makes the atomic rename fail with
				// EISDIR/ENOTEMPTY instead of writing the meta sidecar.
				fs.mkdirSync(metaPath, { recursive: true });
				const runtime = new RuntimeCoordinator();
				await handleSessionStart(makeDeps(cwd, runtime));
				expect(runtime.projectSeq).toBe(5);
				expect(runtime.getFileSeq(liveA)).toBe(2);
				expect(runtime.getFileSeqEntries()).toHaveLength(1);
				const group = getDegradationSummary().find(
					(entry) => entry.kind === "snapshot-sequence-meta-write-failed",
				);
				expect(group?.count).toBe(1);
				expect(group?.latestReasons[0]?.subject).toBe(cwd);
			} finally {
				env.cleanup();
			}
		},
		scaledTestTimeout(15_000),
	);

	it("still parses an old-format change-log fixture", () => {
		const env = setupTestEnvironment("pi-lens-changes-5984-legacy-");
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const cwd = makeProject(env);
			const logPath = getProjectChangeLogPath(cwd);
			fs.mkdirSync(path.dirname(logPath), { recursive: true });
			fs.copyFileSync(LEGACY_FIXTURE, logPath);
			const entries = readProjectChanges(cwd);
			expect(entries.map((entry) => entry.seq)).toEqual([1, 2]);
			expect(entries[0]).toMatchObject({
				source: "agent-edit",
				filePath: "/legacy/project/src/a.ts",
				fileSeq: 2,
				changedRange: { start: 1, end: 3 },
				timestamp: new Date(0).toISOString(),
				sessionId: "unknown",
			});
			expect(entries[1]?.unlocked).toBe(true);
			const latest = readLatestProjectSequence(cwd);
			expect(latest.projectSeq).toBe(2);
			expect([...latest.fileSeqByPath.values()].sort()).toEqual([1, 2]);
		} finally {
			env.cleanup();
		}
	});
});

/**
 * #5984 V1: a session start with a saved index parsed the whole log and
 * stat'ed every saved path inside its 250 ms budget. It now steps over the
 * `logEntries` lines the index folded. `readLatestProjectSequence` still reads
 * the whole log, so it is the oracle for every case here.
 */
describe("#5984 bounded session-start read", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let cwd: string;
	let files: { a: string; b: string; c: string };
	let prevDataDir: string | undefined;

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-changes-5984-tail-");
		prevDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		cwd = makeProject(env);
		const make = (name: string) => {
			createTempFile(env.tmpDir, `project/${name}`, "x\n");
			return path.join(cwd, name);
		};
		// A multi-byte name before the fold point: the step is over bytes.
		files = { a: make("é-ü.ts"), b: make("b.ts"), c: make("c.ts") };
		resetSequenceFoldCountForTests();
	});

	afterEach(() => {
		env.cleanup();
		if (prevDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = prevDataDir;
	});

	const key = (file: string) => normalizeMapKey(path.resolve(file));
	const line = (value: Record<string, unknown>) => `${JSON.stringify(value)}\n`;
	const writeLog = (content: string) => {
		const logPath = getProjectChangeLogPath(cwd);
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.writeFileSync(logPath, content);
	};
	/** Three rows, folded by the base: S = 3, N = 3. */
	const head = () =>
		line(row(1, files.a, 1)) +
		line(row(2, files.b, 1)) +
		line(row(3, files.a, 2));
	const base = (
		logEntries: number | undefined = 3,
		sinceSeq = 3,
	): ProjectSequenceBase => ({
		projectSeq: sinceSeq,
		fileSeqByPath: [
			[key(files.a), 2],
			[key(files.b), 1],
		] as Array<[string, number]>,
		sinceSeq,
		logEntries,
	});

	/** Reads, and holds the result against the whole-log reader's. */
	async function read(from: ProjectSequenceBase | undefined) {
		resetSequenceFoldCountForTests();
		const run = await counted(() => readLatestProjectSequenceAsync(cwd, from));
		const folds = getSequenceFoldCountForTests();
		const whole = readLatestProjectSequence(cwd, from);
		expect(run.result.projectSeq).toBe(whole.projectSeq);
		expect(new Map(run.result.fileSeqByPath)).toEqual(
			new Map(whole.fileSeqByPath),
		);
		expect(run.result.logEntries ?? 0).toBe(whole.logEntries);
		const checked = [files.a, files.b, files.c]
			.map(key)
			.filter((file) => run.statted.includes(file));
		return { ...run, folds, checked, whole };
	}

	it("missing log: the empty sequence", async () => {
		const run = await counted(() =>
			readLatestProjectSequenceAsync(cwd, base()),
		);
		expect(run.result.projectSeq).toBe(0);
		expect(run.result.fileSeqByPath.size).toBe(0);
	});

	it.each<[string, () => ProjectSequenceBase | undefined]>([
		["no base", () => undefined],
		["S = 0", () => base(3, 0)],
		["N = 0", () => base(0)],
		["N absent", () => ({ ...base(), logEntries: undefined })],
	])("%s: reads the whole log", async (_name, from) => {
		writeLog(head());
		expect((await read(from())).parsed).toBe(3);
	});

	it("exactly N lines: parses line N alone, folds nothing, checks no path", async () => {
		writeLog(head());
		const run = await read(base());
		expect([run.parsed, run.folds, run.checked]).toEqual([1, 0, []]);
		expect(run.result.unlockedThrough).toBe(3);
	});

	it("line N itself unlocked was folded by the base, which stands", async () => {
		writeLog(
			line(row(1, files.a, 1)) +
				line(row(2, files.b, 1)) +
				line(row(3, files.a, 2, { unlocked: true })),
		);
		const run = await read(base());
		expect([run.parsed, run.folds]).toEqual([1, 0]);
	});

	it("a whole read on a legacy base checks the base paths too", async () => {
		writeLog(head());
		fs.rmSync(files.b);
		const result = await readLatestProjectSequenceAsync(cwd, base(0));
		expect([...result.fileSeqByPath.keys()]).toEqual([key(files.a)]);
	});

	it("locked rows after N: base plus tail, own rows at or below S add nothing", async () => {
		writeLog(head() + line(row(4, files.c, 1)));
		const run = await read(base());
		expect([run.parsed, run.folds, run.checked]).toEqual([
			2,
			1,
			[key(files.c)],
		]);
		expect(run.result.logEntries).toBe(4);
		// The same lines with a base that already holds row 4 (an own bump).
		const own = await read(base(3, 4));
		expect([own.parsed, own.folds, own.checked]).toEqual([2, 0, []]);
	});

	// `folds` is every row of the log: the base is not used.
	it.each<[string, () => string, number]>([
		[
			"an unlocked row in the tail",
			() => head() + line(row(3, files.c, 1, { unlocked: true })),
			4,
		],
		["fewer than N lines", () => line(row(1, files.a, 1)), 1],
		[
			"a replaced log whose seqs stop below S",
			() => line(row(1, files.c, 1)).repeat(4),
			4,
		],
		[
			"line N does not parse and the tail does not reach S",
			() => `${line(row(1, files.c, 1)).repeat(2)}not json\n`,
			2,
		],
	])("%s: replays the whole log", async (_name, content, rows) => {
		writeLog(content());
		const run = await read(base());
		expect(run.folds).toBe(rows);
		expect(run.result.unlockedThrough).toBe(run.whole.unlockedThrough);
		expect(run.checked.length).toBeGreaterThan(0);
	});

	it("line N does not parse and the tail reaches S: the base stands", async () => {
		writeLog(
			`${line(row(1, files.a, 1))}${line(row(2, files.b, 1))}not json\n${line(row(4, files.c, 1))}`,
		);
		const run = await read(base());
		expect([run.parsed, run.folds, run.checked]).toEqual([
			1,
			1,
			[key(files.c)],
		]);
	});

	it("a last line with no newline is folded and not counted", async () => {
		writeLog(head() + JSON.stringify(row(4, files.c, 1)));
		const run = await read(base());
		expect(run.folds).toBe(1);
		expect(run.result.logEntries).toBe(3);
		let max = -1;
		appendProjectChangeAllocated(cwd, (logMaxSeq) => {
			max = logMaxSeq;
			return row(logMaxSeq + 1, files.c, 2);
		});
		// The cursor stopped before the unterminated line and read it again.
		expect(max).toBe(4);
	});

	it("a half-written row is left for the cursor to read whole", async () => {
		const written = JSON.stringify(row(9, files.c, 1));
		writeLog(head() + written.slice(0, 20));
		await readLatestProjectSequenceAsync(cwd, base());
		fs.appendFileSync(
			getProjectChangeLogPath(cwd),
			written.slice(20).concat("\n"),
		);
		let max = -1;
		appendProjectChangeAllocated(cwd, (logMaxSeq) => {
			max = logMaxSeq;
			return row(logMaxSeq + 1, files.c, 2);
		});
		expect(max).toBe(9);
	});

	it("a bad line in the tail is skipped and counted", async () => {
		writeLog(`${head()}not json\n\n${line(row(4, files.c, 1))}`);
		const run = await read(base());
		expect(run.folds).toBe(1);
		expect(run.result.logEntries).toBe(6);
	});

	it("a floor row in the tail raises the project seq and folds no path", async () => {
		writeLog(head() + line(row(50, files.c, 9, { floorRow: true })));
		const run = await read(base());
		expect([run.result.projectSeq, run.folds]).toEqual([50, 0]);
		expect(run.result.fileSeqByPath.has(key(files.c))).toBe(false);
	});

	it("retires a gone path the tail folded", async () => {
		writeLog(head() + line(row(4, path.join(cwd, "gone.ts"), 1)));
		const result = await readLatestProjectSequenceAsync(cwd, base());
		expect([...result.fileSeqByPath.keys()]).toEqual([
			key(files.a),
			key(files.b),
		]);
	});

	it("a body and meta saved together stay fresh on the next tail read", async () => {
		const runtime = new RuntimeCoordinator();
		writeLog(head());
		const first = await readLatestProjectSequenceAsync(cwd);
		runtime.seedProjectSequence(
			first.projectSeq,
			first.fileSeqByPath,
			first.logEntries,
		);
		runtime.recordProjectMutation({
			filePath: files.c,
			source: "agent-edit",
			cwd,
		});
		saveRuntimeProjectSnapshot({ cwd, runtime });
		await waitForProjectSnapshotPersistsForTests();
		const meta = readProjectSnapshotMeta(cwd)!;
		const next = await counted(() =>
			readLatestProjectSequenceAsync(cwd, {
				projectSeq: meta.sequenceIndex!.projectSeq,
				fileSeqByPath: meta.sequenceIndex!.fileSeqByPath,
				sinceSeq: meta.seq,
				logEntries: meta.logEntries,
			}),
		);
		expect(next.parsed).toBe(2);
		expect(
			isProjectSnapshotFresh(
				loadProjectSnapshot(cwd),
				next.result.projectSeq,
				next.result.unlockedThrough,
			),
		).toBe(true);
	});

	// The two orders that refuted a stop row found by seq: B's lock wait runs
	// out, so it appends `unlocked` between A's max read and A's append.
	it.each([
		["one own edit", 1],
		["two own edits", 2],
	])(
		"another writer's unlocked row under A's lock, %s",
		async (_name, edits) => {
			const runtime = new RuntimeCoordinator();
			for (let i = 0; i < 6; i++) {
				runtime.recordProjectMutation({
					filePath: files.a,
					source: "agent-edit",
					cwd,
				});
			}
			const start = await readLatestProjectSequenceAsync(cwd);
			runtime.seedProjectSequence(
				start.projectSeq,
				start.fileSeqByPath,
				start.logEntries,
			);
			const bump = runtime.bumpFileSeq.bind(runtime);
			runtime.bumpFileSeq = (...args) => {
				const own = bump(...args);
				runtime.bumpFileSeq = bump;
				appendProjectChangeAllocated(cwd, (max) => row(max + 1, files.c, 1));
				return own;
			};
			for (let i = 0; i < edits; i++) {
				runtime.recordProjectMutation({
					filePath: files.a,
					source: "agent-edit",
					cwd,
				});
			}
			expect(readProjectChanges(cwd)[6]).toMatchObject({
				seq: 7,
				unlocked: true,
			});
			saveRuntimeProjectSnapshot({ cwd, runtime });
			await waitForProjectSnapshotPersistsForTests();
			const meta = readProjectSnapshotMeta(cwd)!;
			expect([meta.seq, meta.logEntries]).toEqual([6 + edits, 6]);
			const run = await read({
				projectSeq: meta.sequenceIndex!.projectSeq,
				fileSeqByPath: meta.sequenceIndex!.fileSeqByPath,
				sinceSeq: meta.seq,
				logEntries: meta.logEntries,
			});
			expect(run.result.fileSeqByPath.get(key(files.c))).toBe(1);
			expect(run.result.unlockedThrough).toBe(7);
		},
	);

	it("equals the whole-log read over generated logs, old and new logEntries", async () => {
		const kinds = fc.constantFrom(
			"locked",
			"locked",
			"locked",
			"unlocked",
			"bad",
			"blank",
			"floor",
		);
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.tuple(kinds, fc.nat(2)), { maxLength: 14 }),
				fc.nat(14),
				fc.boolean(),
				fc.boolean(),
				async (specs, cut, countedRows, unterminated) => {
					const names = [files.a, files.b, files.c];
					const fold = new Map<string, number>();
					const at = Math.min(cut, specs.length);
					let content = "";
					let seq = 0;
					let sinceSeq = 0;
					let parsedBefore = 0;
					specs.forEach(([kind, file], index) => {
						if (kind === "bad") content += "not json\n";
						else if (kind === "blank") content += "\n";
						else {
							// An unlocked writer may take a seq again.
							if (kind !== "unlocked" || seq === 0) seq++;
							content += line(
								row(seq, names[file]!, seq, {
									...(kind === "unlocked" ? { unlocked: true } : {}),
									...(kind === "floor" ? { floorRow: true } : {}),
								}),
							);
							if (index >= at) return;
							parsedBefore++;
							sinceSeq = Math.max(sinceSeq, seq);
							if (kind !== "floor") fold.set(key(names[file]!), seq);
						}
					});
					writeLog(unterminated ? content.slice(0, -1) : content);
					const run = await read({
						projectSeq: sinceSeq,
						fileSeqByPath: [...fold],
						sinceSeq,
						// A meta written before #5984 counted parsed rows.
						logEntries: countedRows ? parsedBefore : at,
					});
					expect(run.result.unlockedThrough ?? 0).toBeGreaterThanOrEqual(
						run.whole.unlockedThrough!,
					);
				},
			),
			{ seed: 5984, numRuns: 300 },
		);
	});
});
