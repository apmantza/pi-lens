import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./atomic-write.js";
import { BoundedFifoMap } from "./bounded-cache.js";
import { incrementDegradationCount } from "./degradation-ledger.js";
import { getProjectDataDir } from "./file-utils.js";
import { withGenerationLockSync } from "./generation-lock.js";
import { logLatency } from "./latency-logger.js";
import { normalizeMapKey } from "./path-utils.js";

export type ProjectChangeSource =
	| "agent-write"
	| "agent-edit"
	| "format"
	| "autofix"
	| "partial-apply"
	| "lsp-edit"
	/** An LSP `textDocument/rename` or `workspace/willRenameFiles` resource rename (#2450). */
	| "lsp-rename"
	/** A `workspace/executeCommand` (allowlisted) or the `workspace/applyEdit` it solicited (#2450). */
	| "lsp-execute-command"
	| "opaque-script"
	| "external"
	/**
	 * A mutation attributed to a named tool that is neither pi's `write`/`edit`
	 * nor one of pi-lens's own passes (#2423) — a third-party edit tool, or a
	 * producer recording through `clients/mutation-bridge.ts`. The tool name is
	 * carried in the member itself rather than collapsed onto `agent-edit`, so a
	 * change report can tell an extension's rewrite from the model's own edit.
	 */
	| `agent-tool:${string}`;

export interface ProjectChangeRange {
	start: number;
	end: number;
}

export interface ProjectChangeEntry {
	seq: number;
	timestamp: string;
	sessionId: string;
	turnIndex: number;
	source: ProjectChangeSource;
	filePath: string;
	fileSeq: number;
	changedRange?: ProjectChangeRange;
	/**
	 * #3511 review round 2 (R2-F1): appended without the change-log lock, so
	 * a lock holder may have logged the same seq. A snapshot whose runtime
	 * never folded this entry is not fresh (see `ProjectSequenceIndex`).
	 */
	unlocked?: true;
	/**
	 * Compaction's sequence floor row: it carries the log's max seq so the
	 * log's allocation floor survives folding to live paths, and folds no path.
	 */
	floorRow?: true;
}

/**
 * A `Map` whose keys the sequence fold already produced in
 * `normalizeMapKey(path.resolve(...))` form. `RuntimeCoordinator` recognizes
 * this marker so seeding/merging a folded index does not repeat a
 * `realpathSync.native()` per historical path (#5984). Plain maps keep the
 * normalizing behavior for tests and callers that pass raw spellings.
 */
class NormalizedSequenceMap extends Map<string, number> {}

export function isNormalizedProjectSequenceMap(
	value: Map<string, number>,
): boolean {
	return value instanceof NormalizedSequenceMap;
}

export function getProjectChangeLogPath(cwd: string): string {
	return path.join(getProjectDataDir(cwd), "change-log.jsonl");
}

function parseChangeLine(line: string): ProjectChangeEntry | undefined {
	try {
		const parsed = JSON.parse(line) as Partial<ProjectChangeEntry>;
		if (typeof parsed.seq !== "number") return undefined;
		const floor = parsed.floorRow === true;
		if (
			typeof parsed.fileSeq !== "number" ||
			typeof parsed.filePath !== "string" ||
			typeof parsed.source !== "string"
		) {
			return undefined;
		}
		return {
			seq: parsed.seq,
			timestamp: parsed.timestamp ?? new Date(0).toISOString(),
			sessionId: parsed.sessionId ?? "unknown",
			turnIndex: parsed.turnIndex ?? 0,
			source: parsed.source as ProjectChangeSource,
			filePath: parsed.filePath,
			fileSeq: parsed.fileSeq,
			changedRange: parsed.changedRange,
			...(parsed.unlocked === true ? { unlocked: true as const } : {}),
			...(floor ? { floorRow: true as const } : {}),
		};
	} catch {
		return undefined;
	}
}

// #3511: the log's max seq, read incrementally so each allocation costs only
// the bytes appended since this process last read the log. `bytes` is the
// offset of the first line not yet folded. Compaction replaces the file
// atomically, so the cursor remembers the inode identity too: a replaced file
// restarts the cursor at byte 0 instead of reading from a stale offset.
interface ChangeLogCursor {
	bytes: number;
	maxSeq: number;
	ino?: number;
	dev?: number;
}
const changeLogCursors = new BoundedFifoMap<string, ChangeLogCursor>(16);

function changeLogFileIdentity(pathForStat: string): {
	ino?: number;
	dev?: number;
} {
	try {
		const stat = fs.statSync(pathForStat);
		return { ino: stat.ino, dev: stat.dev };
	} catch {
		return {};
	}
}

function completeLogBytes(content: string): number {
	return Buffer.byteLength(content.slice(0, content.lastIndexOf("\n") + 1));
}

function splitLogLines(content: string): string[] {
	return content.split(/\r?\n/);
}

/**
 * Parse a whole read of the log. The read also seeds the #3511 allocation
 * cursor, so a process's first logged mutation after session_start reads
 * only the lines appended since, not the whole log again.
 */
function parseChangeLog(
	logPath: string,
	content: string,
): ProjectChangeEntry[] {
	const entries = splitLogLines(content)
		.map((line) => line.trim())
		.filter(Boolean)
		.map(parseChangeLine)
		.filter((entry): entry is ProjectChangeEntry => Boolean(entry));
	const bytes = completeLogBytes(content);
	let maxSeq = 0;
	for (const entry of entries) maxSeq = Math.max(maxSeq, entry.seq);
	changeLogCursors.set(logPath, {
		bytes,
		maxSeq,
		...changeLogFileIdentity(logPath),
	});
	return entries;
}

export function readProjectChanges(cwd: string): ProjectChangeEntry[] {
	const logPath = getProjectChangeLogPath(cwd);
	try {
		return parseChangeLog(logPath, fs.readFileSync(logPath, "utf-8"));
	} catch {
		return [];
	}
}

// #5984: the async session_start read yields between chunks so the existing
// 250 ms budget race can fire, and a log over either threshold is compacted
// (and its missing paths retired) after the fold. The thresholds are measured
// on our 100k-row fixture: parsing 100k lines is ~70 ms, but folding 100k
// uncached paths with realpath is seconds, so the slow work is the fold and
// the path walk, not the replay itself.
const CHANGE_LOG_COMPACT_MAX_BYTES = 1_000_000;
const CHANGE_LOG_COMPACT_MAX_ROWS = 10_000;
const CHANGE_LOG_COMPACTION_TAIL_MAX_BYTES = 1_000_000;
/** No usable snapshot base above this size replays on the background path. */
export const CHANGE_LOG_LARGE_REPLAY_BYTES = 256 * 1024;
const WORK_SLICE_MS = 8;

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function sliceExpired(sliceStartedAt: number): boolean {
	return Date.now() - sliceStartedAt >= WORK_SLICE_MS;
}

async function parseChangeLinesChunked(
	content: string,
): Promise<ProjectChangeEntry[]> {
	const lines = splitLogLines(content);
	const entries: ProjectChangeEntry[] = [];
	let sliceStartedAt = Date.now();
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!.trim();
		if (line) {
			const entry = parseChangeLine(line);
			if (entry) entries.push(entry);
		}
		if ((index & 127) === 127 && sliceExpired(sliceStartedAt)) {
			await yieldToEventLoop();
			sliceStartedAt = Date.now();
		}
	}
	return entries;
}

async function readLogContentAsync(
	logPath: string,
): Promise<{ content: string; stat: fs.Stats; bytes: number } | undefined> {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(logPath);
	} catch {
		return undefined;
	}
	try {
		const content = await fs.promises.readFile(logPath, "utf-8");
		return { content, stat, bytes: Buffer.byteLength(content) };
	} catch {
		return undefined;
	}
}

export function projectChangeLogReplayExceedsSyncBudget(
	cwd: string,
	base?: ProjectSequenceBase,
): boolean {
	let bytes = 0;
	try {
		bytes = fs.statSync(getProjectChangeLogPath(cwd)).size;
	} catch {
		return false;
	}
	if (bytes < CHANGE_LOG_LARGE_REPLAY_BYTES) return false;
	// A usable snapshot base folds only its tail (parsing the file still runs
	// in chunks, but the realpath fold is bounded). A missing base or one at
	// seq 0 folds the whole history: the session_start waiter must not hold
	// the interactive path for that.
	return !base || base.sinceSeq <= 0;
}

export function readChangesSince(
	cwd: string,
	seq: number,
	maxEntries = 200,
): ProjectChangeEntry[] {
	const limit = Math.max(1, maxEntries);
	return readProjectChanges(cwd)
		.filter((entry) => !entry.floorRow && entry.seq > seq)
		.sort((a, b) => a.seq - b.seq)
		.slice(-limit);
}

export interface ProjectSequenceIndex {
	projectSeq: number;
	fileSeqByPath: Map<string, number>;
	/** #3511 review round 2: the log entries this read folded. */
	logEntries?: number;
	/**
	 * #3511 review round 2 (R2-F1): the 1-based position of the log's last
	 * `unlocked` entry, 0 when there is none. A snapshot whose runtime folded
	 * fewer entries (`ProjectSnapshot.logEntries`) may have missed it, even at
	 * the log's max seq, so it is not fresh.
	 */
	unlockedThrough?: number;
}

/**
 * A snapshot-embedded sequence index used to BOUND the replay (#1019). It is
 * the derived `{ projectSeq, fileSeqByPath }` as of `sinceSeq` (the snapshot's
 * own `seq`), so `readLatestProjectSequence` can fold only the log entries with
 * `seq > sinceSeq` on top of it instead of replaying the entire append-only
 * log. Keys in `fileSeqByPath` are ALREADY in `normalizeMapKey(path.resolve())`
 * form (they come straight from the runtime's `_fileSeq`, produced by the exact
 * same normalization the full replay uses), so the partial path does NOT
 * re-normalize them — that is the whole point: the per-entry
 * `normalizeMapKey` calls `realpathSync.native()` (one filesystem syscall per
 * historical entry), and skipping the O(entire-log) history is what turns the
 * dominant session-start cost into O(changes-since-snapshot).
 */
export interface ProjectSequenceBase {
	projectSeq: number;
	fileSeqByPath: Iterable<readonly [string, number]>;
	/** The snapshot's `seq`: entries at or below this are covered by the base. */
	sinceSeq: number;
	/** The log entries the snapshot's runtime folded (#3511 review round 2). */
	logEntries?: number;
}

// Test-observable count of the EXPENSIVE per-entry folds (each one does a
// `path.resolve` + `normalizeMapKey`/`realpathSync.native` syscall). Lets the
// #1019 equivalence tests prove the partial path folds strictly FEWER entries
// than the full replay for the same log — i.e. that the bound actually holds —
// without a brittle spy on the path helpers.
let _sequenceFoldCountForTests = 0;
export function getSequenceFoldCountForTests(): number {
	return _sequenceFoldCountForTests;
}
export function resetSequenceFoldCountForTests(): void {
	_sequenceFoldCountForTests = 0;
}

function foldEntry(
	entry: ProjectChangeEntry,
	fileSeqByPath: Map<string, number>,
): void {
	if (entry.floorRow) return;
	_sequenceFoldCountForTests++;
	const key = normalizeMapKey(path.resolve(entry.filePath));
	fileSeqByPath.set(key, Math.max(fileSeqByPath.get(key) ?? 0, entry.fileSeq));
}

async function foldEntryChunked(
	entry: ProjectChangeEntry,
	fileSeqByPath: Map<string, number>,
	slice: { startedAt: number },
): Promise<void> {
	_sequenceFoldCountForTests++;
	const key = normalizeMapKey(path.resolve(entry.filePath));
	fileSeqByPath.set(key, Math.max(fileSeqByPath.get(key) ?? 0, entry.fileSeq));
	if (sliceExpired(slice.startedAt)) {
		await yieldToEventLoop();
		slice.startedAt = Date.now();
	}
}

function fullReplay(entries: ProjectChangeEntry[]): ProjectSequenceIndex {
	let projectSeq = 0;
	const fileSeqByPath = new NormalizedSequenceMap();
	for (const entry of entries) {
		projectSeq = Math.max(projectSeq, entry.seq);
		foldEntry(entry, fileSeqByPath);
	}
	return { projectSeq, fileSeqByPath };
}

/**
 * Attempt the bounded partial replay: hydrate `base` (pre-normalized keys, no
 * `realpath` cost) and fold ONLY entries with `seq > base.sinceSeq`. Returns
 * `null` — signalling the caller to fall back to a full replay — whenever the
 * base cannot be trusted to be byte-identical to a full replay:
 *
 *  - `base.sinceSeq` is AHEAD of the log's max seq (the log was truncated /
 *    rotated below the snapshot, or the snapshot seq is simply ahead). Serving
 *    the base would over-report the seq; the full replay reflects the real log.
 *
 * The result is provably equal to a full replay under the append-only,
 * single-writer invariant (`base` == fold of the log up to `sinceSeq`): every
 * historical file's seq is already in `base`, and folding the strictly-newer
 * entries with the SAME `Math.max` the full replay uses reproduces the max over
 * the whole log for both `projectSeq` and each file. `Math.max` makes the fold
 * order-independent, so gaps / out-of-order entries are handled exactly as the
 * full replay handles them.
 */
function partialReplay(
	entries: ProjectChangeEntry[],
	base: ProjectSequenceBase,
): ProjectSequenceIndex | null {
	let logMaxSeq = 0;
	for (const entry of entries) {
		if (entry.seq > logMaxSeq) logMaxSeq = entry.seq;
	}
	// Snapshot ahead of / newer than the log (truncation, rotation, or a stale
	// log): the base describes a state the log no longer backs — never serve it.
	if (base.sinceSeq > logMaxSeq) return null;

	const fileSeqByPath = new NormalizedSequenceMap(base.fileSeqByPath);
	let projectSeq = Math.max(0, base.projectSeq);
	for (const entry of entries) {
		if (entry.seq <= base.sinceSeq) continue; // covered by the base
		projectSeq = Math.max(projectSeq, entry.seq);
		foldEntry(entry, fileSeqByPath);
	}
	return { projectSeq, fileSeqByPath };
}

/**
 * Compute the current `{ projectSeq, fileSeqByPath }` from the append-only
 * change log. With no `base`, this is a full replay of the entire log. With a
 * snapshot-embedded `base` (#1019), it folds only entries newer than
 * `base.sinceSeq` on top of the base — O(changes since snapshot) instead of
 * O(entire log) — and transparently falls back to a full replay when the base
 * cannot be trusted (see `partialReplay`). A legacy/stale/missing snapshot
 * simply passes no `base` (or one the guard rejects), so correctness never
 * depends on the optimization being applicable.
 */
export function readLatestProjectSequence(
	cwd: string,
	base?: ProjectSequenceBase,
): ProjectSequenceIndex {
	return replay(readProjectChanges(cwd), base);
}

/**
 * The bounded replay when `base` can be trusted, else the full one, plus the
 * fold point and the last unlocked entry (#3511 review round 2). An unlocked
 * entry after the base's fold point may share a seq at or below `sinceSeq`
 * that the base never folded, so that base is not trusted.
 */
function replay(
	entries: ProjectChangeEntry[],
	base: ProjectSequenceBase | undefined,
): ProjectSequenceIndex {
	let unlockedThrough = 0;
	entries.forEach((entry, index) => {
		if (entry.unlocked) unlockedThrough = index + 1;
	});
	const index =
		(base &&
			unlockedThrough <= (base.logEntries ?? 0) &&
			partialReplay(entries, base)) ||
		fullReplay(entries);
	return { ...index, logEntries: entries.length, unlockedThrough };
}

async function liveFileSeqMapChunked(
	entries: Iterable<[string, number]>,
): Promise<{ live: NormalizedSequenceMap; retired: number }> {
	const live = new NormalizedSequenceMap();
	let retired = 0;
	let checked = 0;
	let sliceStartedAt = Date.now();
	for (const [key, seq] of entries) {
		if (fs.existsSync(key)) live.set(key, seq);
		else retired++;
		if ((++checked & 31) === 0 && sliceExpired(sliceStartedAt)) {
			await yieldToEventLoop();
			sliceStartedAt = Date.now();
		}
	}
	return { live, retired };
}

function buildCompactedLogContent(
	map: Map<string, number>,
	projectSeq: number,
): string {
	const timestamp = new Date().toISOString();
	const rows: ProjectChangeEntry[] = [
		{
			seq: projectSeq,
			timestamp,
			sessionId: "compaction",
			turnIndex: 0,
			source: "external",
			filePath: "",
			fileSeq: 0,
			floorRow: true,
		},
	];
	for (const [filePath, fileSeq] of map) {
		rows.push({
			seq: projectSeq,
			timestamp,
			sessionId: "compaction",
			turnIndex: 0,
			source: "external",
			filePath,
			fileSeq,
		});
	}
	return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

interface CompactionResult {
	status: "compacted" | "already-compact" | "skipped";
	reason?: string;
	projectSeq: number;
	fileSeqByPath: NormalizedSequenceMap;
	rows: number;
	unlockedThrough: number;
	bytesBefore: number;
	bytesAfter: number;
}

function compactChangeLog(args: {
	logPath: string;
	cwd: string;
	sourceStat: fs.Stats;
	sourceBytes: number;
	projectSeq: number;
	live: NormalizedSequenceMap;
	rowsBefore: number;
	unlockedThrough: number;
}): CompactionResult {
	const {
		logPath,
		cwd,
		sourceStat,
		sourceBytes,
		projectSeq,
		live,
		rowsBefore,
		unlockedThrough,
	} = args;
	const startedAt = Date.now();
	const result: CompactionResult = {
		status: "skipped",
		projectSeq,
		fileSeqByPath: live,
		rows: rowsBefore,
		unlockedThrough,
		bytesBefore: sourceBytes,
		bytesAfter: sourceBytes,
	};
	const finish = (
		outcome: CompactionResult,
		reason?: string,
	): CompactionResult => {
		if (reason) outcome.reason = reason;
		logLatency({
			type: "phase",
			phase: "project_change_log_compaction",
			filePath: cwd,
			startedAt: new Date(startedAt).toISOString(),
			durationMs: Date.now() - startedAt,
			metadata: {
				outcome: outcome.status,
				rowsBefore,
				rowsAfter: outcome.rows,
				livePaths: outcome.fileSeqByPath.size,
				bytesBefore: sourceBytes,
				bytesAfter: outcome.bytesAfter,
				...(reason ? { reason } : {}),
			},
		});
		return outcome;
	};
	const locked = withGenerationLockSync(
		`${logPath}.locks`,
		CHANGE_LOG_LOCK,
		(): CompactionResult => {
			let current: fs.Stats;
			try {
				current = fs.statSync(logPath);
			} catch {
				return { ...result, reason: "log-missing" };
			}
			if (
				current.ino !== sourceStat.ino ||
				current.dev !== sourceStat.dev ||
				current.size < sourceBytes
			) {
				return { ...result, reason: "log-replaced-or-shrank" };
			}
			let working = new NormalizedSequenceMap(live);
			let maxSeq = projectSeq;
			if (current.size > sourceBytes) {
				const tailBytes = current.size - sourceBytes;
				if (tailBytes > CHANGE_LOG_COMPACTION_TAIL_MAX_BYTES) {
					return { ...result, reason: "tail-too-large" };
				}
				let fd: number;
				try {
					fd = fs.openSync(logPath, "r");
				} catch {
					return { ...result, reason: "tail-unreadable" };
				}
				let tail: Buffer;
				try {
					tail = Buffer.alloc(tailBytes);
					const read = fs.readSync(fd, tail, 0, tailBytes, sourceBytes);
					if (read !== tailBytes) {
						return { ...result, reason: "tail-short-read" };
					}
				} finally {
					fs.closeSync(fd);
				}
				// A writer mid-line is not folded into a rewritten file: wait for
				// its newline and let the next session compact the complete tail.
				if (tail.length === 0 || tail[tail.length - 1] !== 0x0a) {
					return { ...result, reason: "tail-incomplete" };
				}
				for (const line of tail.toString("utf-8").split("\n")) {
					const entry = line.trim() ? parseChangeLine(line) : undefined;
					if (!entry) continue;
					maxSeq = Math.max(maxSeq, entry.seq);
					if (entry.floorRow) continue;
					const key = normalizeMapKey(path.resolve(entry.filePath));
					if (!fs.existsSync(key)) continue;
					working.set(key, Math.max(working.get(key) ?? 0, entry.fileSeq));
				}
			}
			const content = buildCompactedLogContent(working, maxSeq);
			writeFileAtomic(logPath, content, { bestEffort: false });
			const after = fs.statSync(logPath);
			changeLogCursors.set(logPath, {
				bytes: Buffer.byteLength(content),
				maxSeq,
				ino: after.ino,
				dev: after.dev,
			});
			return {
				status: "compacted",
				projectSeq: maxSeq,
				fileSeqByPath: working,
				rows: working.size + 1,
				unlockedThrough: 0,
				bytesBefore: sourceBytes,
				bytesAfter: Buffer.byteLength(content),
			};
		},
	);
	if (!locked.held) return finish(result, "lock-unavailable");
	const value = locked.value;
	if (value.status === "skipped") return finish(value, value.reason);
	return finish(value);
}

/**
 * Async twin of `readLatestProjectSequence` (#1162) — same fold logic, but
 * reads the log via `fs.promises.readFile` and yields through parse, fold and
 * path retirement so a caller can bound the wait with a `Promise.race`
 * timeout (#5984: the pre-fix async twin did all of that synchronously after
 * the read's await). The returned map is a `NormalizedSequenceMap` whose keys
 * the runtime reuses without re-normalizing, and only live paths survive.
 */
export async function readLatestProjectSequenceAsync(
	cwd: string,
	base?: ProjectSequenceBase,
): Promise<ProjectSequenceIndex> {
	const logPath = getProjectChangeLogPath(cwd);
	const read = await readLogContentAsync(logPath);
	if (!read)
		return { projectSeq: 0, fileSeqByPath: new NormalizedSequenceMap() };
	const entries = await parseChangeLinesChunked(read.content);
	let unlockedThrough = 0;
	let logMaxSeq = 0;
	let sliceStartedAt = Date.now();
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.unlocked) unlockedThrough = index + 1;
		if (entry.seq > logMaxSeq) logMaxSeq = entry.seq;
		if ((index & 1023) === 1023 && sliceExpired(sliceStartedAt)) {
			await yieldToEventLoop();
			sliceStartedAt = Date.now();
		}
	}
	changeLogCursors.set(logPath, {
		bytes: completeLogBytes(read.content),
		maxSeq: logMaxSeq,
		ino: read.stat.ino,
		dev: read.stat.dev,
	});
	const useBase =
		base !== undefined &&
		unlockedThrough <= (base.logEntries ?? 0) &&
		base.sinceSeq <= logMaxSeq;
	const fileSeqByPath = useBase
		? new NormalizedSequenceMap(base!.fileSeqByPath)
		: new NormalizedSequenceMap();
	let projectSeq = useBase ? Math.max(0, base!.projectSeq) : 0;
	const slice = { startedAt: Date.now() };
	for (const entry of entries) {
		if (entry.floorRow) {
			projectSeq = Math.max(projectSeq, entry.seq);
			continue;
		}
		if (useBase && entry.seq <= base!.sinceSeq) continue;
		projectSeq = Math.max(projectSeq, entry.seq);
		await foldEntryChunked(entry, fileSeqByPath, slice);
	}
	const liveResult = await liveFileSeqMapChunked(fileSeqByPath);
	const sizeThreshold =
		read.bytes >= CHANGE_LOG_COMPACT_MAX_BYTES ||
		entries.length >= CHANGE_LOG_COMPACT_MAX_ROWS;
	const floorRows = entries.filter((entry) => entry.floorRow).length;
	const alreadyCompact =
		floorRows === 1 && entries.length === liveResult.live.size + 1;
	if (sizeThreshold && !alreadyCompact) {
		const compacted = compactChangeLog({
			logPath,
			cwd,
			sourceStat: read.stat,
			sourceBytes: read.bytes,
			projectSeq,
			live: liveResult.live,
			rowsBefore: entries.length,
			unlockedThrough,
		});
		return {
			projectSeq: compacted.projectSeq,
			fileSeqByPath: compacted.fileSeqByPath,
			logEntries: compacted.rows,
			unlockedThrough: compacted.unlockedThrough,
		};
	}
	if (sizeThreshold && alreadyCompact) {
		const startedAt = Date.now();
		logLatency({
			type: "phase",
			phase: "project_change_log_compaction",
			filePath: cwd,
			startedAt: new Date(startedAt).toISOString(),
			durationMs: 0,
			metadata: {
				outcome: "already-compact",
				rowsBefore: entries.length,
				rowsAfter: entries.length,
				livePaths: liveResult.live.size,
				bytesBefore: read.bytes,
				bytesAfter: read.bytes,
				retiredPaths: liveResult.retired,
			},
		});
	}
	return {
		projectSeq,
		fileSeqByPath: liveResult.live,
		logEntries: entries.length,
		unlockedThrough,
	};
}

export function appendProjectChange(
	cwd: string,
	entry: ProjectChangeEntry,
): void {
	const logPath = getProjectChangeLogPath(cwd);
	fs.mkdirSync(path.dirname(logPath), { recursive: true });
	fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf-8");
}

function readChangeLogMaxSeq(logPath: string): number {
	let fd: number;
	try {
		fd = fs.openSync(logPath, "r");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw err;
	}
	try {
		const stat = fs.fstatSync(fd);
		let cursor = changeLogCursors.get(logPath) ?? {
			bytes: 0,
			maxSeq: 0,
			ino: stat.ino,
			dev: stat.dev,
		};
		if (
			(cursor.ino !== undefined &&
				(cursor.ino !== stat.ino || cursor.dev !== stat.dev)) ||
			stat.size < cursor.bytes
		) {
			// Compaction renamed a new file over the path: the old byte offset
			// names a different line in the new file, so restart from zero.
			cursor = { bytes: 0, maxSeq: 0, ino: stat.ino, dev: stat.dev };
		}
		const size = stat.size;
		if (size > cursor.bytes) {
			const tail = Buffer.alloc(size - cursor.bytes);
			const read = fs.readSync(fd, tail, 0, tail.length, cursor.bytes);
			// A line still being written by an unlocked writer is read next time.
			const complete = tail.subarray(0, read).lastIndexOf(0x0a) + 1;
			for (const line of tail
				.subarray(0, complete)
				.toString("utf-8")
				.split("\n")) {
				const entry = line.trim() ? parseChangeLine(line) : undefined;
				if (entry && entry.seq > cursor.maxSeq) cursor.maxSeq = entry.seq;
			}
			cursor.bytes += complete;
		}
		changeLogCursors.set(logPath, cursor);
		return cursor.maxSeq;
	} finally {
		fs.closeSync(fd);
	}
}

// Held for one incremental read and one append line: far inside the lease.
const CHANGE_LOG_LOCK = { staleMs: 5_000, waitMs: 500 };

/**
 * #3511: append one entry whose seq is allocated from the shared log, so two
 * processes never log the same seq. `build` receives the log's max seq and
 * returns the entry to append; both run under the change-log lock. When the
 * lock stays held past its wait (or fails), the entry is still appended,
 * unlocked and tagged `unlocked` (review round 2), and the degradation is
 * recorded.
 */
export function appendProjectChangeAllocated(
	cwd: string,
	build: (logMaxSeq: number) => ProjectChangeEntry,
): void {
	appendProjectChangesAllocated(cwd, (logMaxSeq) => [build(logMaxSeq)]);
}

/**
 * #4535: the bulk form. One lock acquisition and one file append for every
 * entry `buildAll` returns, so a publisher recording N paths (a HEAD move's
 * 400-file delta, a settled sweep's population) pays one lock round-trip and
 * one write instead of N. The single-entry writer above delegates here, so the
 * lock-failure semantics are the same code: when the lock is unavailable every
 * line is appended `unlocked` and ONE degradation is recorded for the append,
 * not one per line.
 */
export function appendProjectChangesAllocated(
	cwd: string,
	buildAll: (logMaxSeq: number) => ProjectChangeEntry[],
): void {
	const logPath = getProjectChangeLogPath(cwd);
	fs.mkdirSync(path.dirname(logPath), { recursive: true });
	// #3577: fold the log up to its current size before taking the lock, so the
	// read under it covers only the lines appended meanwhile. The first edit
	// after a timed-out session_start read has no cursor, and read the whole
	// log while holding the lock (0.9 s at 150 MB).
	readChangeLogMaxSeq(logPath);
	const append = (locked: boolean) => {
		const entries = buildAll(readChangeLogMaxSeq(logPath));
		if (entries.length === 0) return;
		// One write for the batch: the lines are the same bytes N single
		// appends would produce, and a reader never observes a half-batch.
		const payload = entries
			.map((entry) =>
				JSON.stringify(locked ? entry : { ...entry, unlocked: true as const }),
			)
			.join("\n");
		fs.appendFileSync(logPath, `${payload}\n`, "utf-8");
	};
	const result = withGenerationLockSync(
		`${logPath}.locks`,
		CHANGE_LOG_LOCK,
		() => append(true),
	);
	if (result.held) return;
	const code = (result.cause as NodeJS.ErrnoException | undefined)?.code;
	incrementDegradationCount({
		kind: "change-log-lock-unavailable",
		subject: logPath,
		reason: `appended unlocked: ${code ? `lock failed (${code})` : "lock wait ran out"}`,
	});
	append(false);
}
