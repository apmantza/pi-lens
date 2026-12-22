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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withResidentBootstrap } from "../support/bootstrap-access.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import {
	appendProjectChange,
	appendProjectChangeAllocated,
	getProjectChangeLogPath,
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
	isProjectSnapshotMetaStale,
	persistProjectSequenceSnapshotMeta,
	readProjectSnapshotMeta,
	saveProjectSnapshot,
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
		"a 100k-row log keeps session_start under 250 ms on both sessions without rewriting the log",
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
				await handleSessionStart(makeDeps(cwd, runtime));
				const firstRows = await latencyRowsFrom(firstOffset);
				const sequenceRead = phaseRow(firstRows, "session_start_sequence_read");
				const total = phaseRow(firstRows, "session_start_total");
				expect(sequenceRead.metadata).toMatchObject({ timedOut: true });
				expect(Number(sequenceRead.durationMs)).toBeLessThan(250);
				expect(Number(total.durationMs)).toBeLessThan(250);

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
				const persisted = new Map(meta?.sequenceIndex?.fileSeqByPath ?? []);
				expect([...persisted.keys()].sort()).toEqual([liveA, liveB].sort());
				expect(persisted.get(liveA)).toBe(3);
				expect(persisted.get(liveB)).toBe(2);
				expect(fs.statSync(logPath).ino).toBe(firstInode);
				expect(fs.statSync(logPath).size).toBe(firstSize);
				const compacted = readProjectChanges(cwd);
				expect(compacted).toHaveLength(100_000);
				expect(compacted.some((entry) => entry.floorRow)).toBe(false);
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
				await handleSessionStart(makeDeps(cwd, next));
				const secondRows = await latencyRowsFrom(secondOffset);
				const secondRead = phaseRow(secondRows, "session_start_sequence_read");
				const secondTotal = phaseRow(secondRows, "session_start_total");
				expect(secondRead.metadata).toMatchObject({
					timedOut: false,
					entries: 2,
				});
				expect(Number(secondRead.durationMs)).toBeLessThan(250);
				expect(Number(secondTotal.durationMs)).toBeLessThan(250);
				expect(getSequenceFoldCountForTests()).toBe(1);
				expect(next.projectSeq).toBe(100_001);
				expect(next.getFileSeq(liveA)).toBe(4);
				expect(next.getFileSeq(liveB)).toBe(2);
				expect(next.getFileSeq(gone)).toBe(0);
				expect([...firstRows, ...secondRows]).not.toContainEqual(
					expect.objectContaining({ phase: "project_change_log_compaction" }),
				);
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
