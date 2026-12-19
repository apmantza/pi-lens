/**
 * CacheManager for pi-lens.
 *
 * Manages persistent cache for scanner results and turn state.
 * Provides read/write/freshness checks for:
 * - Scanner cache: <project-data-dir>/cache/{scanner}.json
 * - Turn state: <project-data-dir>/turn-state.json
 *
 * `<project-data-dir>` is `getProjectDataDir(cwd)` (clients/file-utils.ts) --
 * `<cwd>/.pi-lens` only when that legacy directory already exists, otherwise
 * `~/.pi-lens/projects/<slug>` or a `PILENS_DATA_DIR` location. Never assume
 * the legacy spelling, and never show it to an agent: build a displayed path
 * with `displayProjectDataPath` (#2521).
 */

import { createSubsystemLogger } from "./extension-log.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectDataDir } from "./file-utils.js";
import { writeFileAtomic } from "./atomic-write.js";
import {
	commitDurableStore,
	DURABLE_STORE_SKIP,
	jsonObjectStore,
} from "./durable-store.js";
import {
	type OwnJsonFault,
	readJsonCache,
	readJsonCacheAsync,
	readOwnJson,
	recordOwnJsonFault,
} from "./json-cache-read.js";
import { isUnderDir, normalizeMapKey, relativeInside } from "./path-utils.js";
import { realIsPidAlive } from "./pid-liveness.js";
import type { AnalysisRootMode } from "./analysis-root.js";
import { isJstsFactFile } from "./file-kinds.js";

// Non-JS/TS source extensions jscpd can re-scan; the JS/TS family answers
// through the registry seam (`isJstsFactFile`) (#5446).
const JSCPD_RESCAN_OTHER_EXTENSIONS =
	/\.(py|go|rs|rb|java|cs|php|cpp|c|h|hpp|swift|kt)$/i;

// --- Types ---

export interface CacheMeta {
	timestamp: string; // ISO timestamp
	scanDurationMs?: number;
	fileCount?: number;
}

export interface CacheEntry<T> {
	data: T;
	meta: CacheMeta;
}

export type CacheInspection =
	| "missing"
	| "fresh"
	| "stale"
	| "malformed"
	| "unreadable";

/**
 * What {@link CacheManager.inspectCacheDetail} found. `dataFault` is the data
 * file's own fault, whatever the meta says: `unreadable` (EACCES, a directory
 * in its place, UTF-16 text) or `unparseable` (not JSON, or no content). Absent
 * when the data parses (whatever its shape), or the entry is missing.
 */
export interface CacheInspectionDetail {
	inspection: CacheInspection;
	dataFault?: OwnJsonFault;
}

export interface ModifiedRange {
	start: number;
	end: number;
}

export interface TurnFileState {
	modifiedRanges: ModifiedRange[];
	importsChanged: boolean;
	lastEdit: string; // ISO timestamp
}

export type TurnStateOwnerKind = "pi" | "mcp";

export interface TurnStateOwner {
	kind: TurnStateOwnerKind;
	id: string;
	pid: number;
	lastSeen: string;
	/**
	 * #2504: epoch ms this writer's SESSION began. Read by
	 * `getTurnStateAccess` to date an ownerless persisted worklist against the
	 * asking session — a worklist last written before this session started
	 * cannot be this session's work, however recently the file was touched.
	 * Optional: a caller that cannot supply it keeps the pre-#2504 gate.
	 */
	sessionStartedAt?: number;
}

export type TurnStateAccess = "owned" | "available" | "foreign-live";

export interface TurnState {
	files: Record<string, TurnFileState>;
	turnCycles: number;
	maxCycles: number;
	lastUpdated: string;
	/** Legacy session id retained for old consumers and persisted snapshots. */
	sessionId?: string;
	/** Explicit writer identity; unlike sessionId this distinguishes pi/MCP. */
	owner?: TurnStateOwner;
	/** #3613 R2: durable worklists for concurrent same-process sessions. */
	sessions?: Record<string, TurnStatePartition>;
	/**
	 * #5987 r2, on a partition only: its primary left with this worklist
	 * pending, for its in-process successor to take at turn_start
	 * (`claimPrimaryTurnState`). Only a primary's shutdown sets it, and the
	 * owner's next write drops it (`writeTurnStatePartition`), so a successor
	 * cannot take a partition its owner wrote after leaving. It says nothing
	 * about liveness: the prune judges the owner's pid.
	 */
	departed?: true;
}

export type TurnStatePartition = Omit<TurnState, "sessions">;

// --- Defaults ---

/**
 * The freshness window every scanner cache read applies by default (30
 * minutes). The commit gate trusts the `turn-end-findings` record only inside
 * it, and a carried section no file owns expires by it (#4750).
 */
export const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
const DEFAULT_TURN_STATE: TurnState = {
	files: {},
	turnCycles: 0,
	maxCycles: 3,
	lastUpdated: "",
};

const TURN_STATE_STORE = {
	empty: (): TurnState => ({
		...DEFAULT_TURN_STATE,
		files: {},
		lastUpdated: new Date().toISOString(),
	}),
	validate: jsonObjectStore<TurnState>(["files", "sessions"]).validate,
	recoverFaults: ["unparseable", "wrong-shape"] as const,
};

export const MCP_TURN_STATE_OWNER_ID = `mcp-${process.pid}`;
const TURN_OWNER_STALE_MS = 30 * 60 * 1000;
const TURN_SESSION_PARTITION_TTL_MS = 30 * 60 * 1000;
const MAX_TURN_SESSION_PARTITIONS = 16;

// --- Helpers ---

function getLensDir(cwd: string): string {
	return getProjectDataDir(cwd);
}

function getCacheDir(cwd: string): string {
	return path.join(getLensDir(cwd), "cache");
}

function getTurnStatePath(cwd: string): string {
	return path.join(getLensDir(cwd), "turn-state.json");
}

// --- Cache Manager ---

export class CacheManager {
	private log: (msg: string) => void;

	constructor(verbose = false) {
		this.log = verbose ? createSubsystemLogger("cache") : () => {};
	}

	/**
	 * Convert a file path to a stable turn-state key.
	 * Uses normalized absolute paths first, then stores cwd-relative keys when possible.
	 */
	toTurnStateKey(filePath: string, cwd: string): string {
		const cwdNorm = normalizeMapKey(path.resolve(cwd));
		const fileNorm = normalizeMapKey(path.resolve(cwd, filePath));
		return relativeInside(cwdNorm, fileNorm) || fileNorm;
	}

	/**
	 * Get turn-state entry for a file path using normalized lookup.
	 */
	/**
	 * #2504: is this path inside the PROJECT the worklist belongs to?
	 *
	 * Routed through `isUnderDir` (which normalises via `normalizeFilePath`) so
	 * the answer is separator- and case-form independent, the same key rule
	 * every other turn-state map obeys.
	 *
	 * The root is the PROJECT root, not the caller's `cwd` (#2504 review round
	 * 2, F1). The two coincide for every producer whose `cwd` IS the session
	 * root, but not for `clients/lsp-mutation.ts`: `tools/lsp-navigation.ts`
	 * threads a `cwd`-scoped context for a call issued from a sub-package
	 * directory, so a monorepo-wide server's edit on a SIBLING package is
	 * inside the project and outside that `cwd`. Judging it against `cwd`
	 * dropped exactly the server-initiated edits #2450/#2479 exist to record.
	 * This is the same root `isRecordableProjectPath` (clients/file-utils.ts)
	 * is given at that call site — one predicate root, taken from
	 * `runtime.projectRoot`, not two that can disagree.
	 */
	isTurnStatePathWithinRoot(filePath: string, projectRoot: string): boolean {
		const root = path.resolve(projectRoot);
		const abs = path.resolve(root, filePath);
		if (normalizeMapKey(abs) === normalizeMapKey(root)) return false;
		return isUnderDir(abs, root);
	}

	getTurnFileState(filePath: string, cwd: string): TurnFileState | undefined {
		const state = this.readTurnState(cwd);
		const key = this.toTurnStateKey(filePath, cwd);
		return state.files[key];
	}

	// ---- Scanner Cache ----

	/**
	 * The ONE staleness rule both scanner reads apply (#3274): the envelope's
	 * age in ms when it is inside `maxAgeMs`, or `null` — having logged the
	 * stale verdict — when it is not.
	 *
	 * Extracted rather than copied into {@link readCacheAsync} because the TTL
	 * boundary is exactly what the two seams must not disagree about while
	 * #3300 migrates callers across: a delivery that read one store through
	 * each method would otherwise be able to see it fresh and stale at once.
	 */
	private freshAgeMs(
		scanner: string,
		meta: CacheMeta,
		maxAgeMs: number,
	): number | null {
		const age = Date.now() - new Date(meta.timestamp).getTime();
		if (age > maxAgeMs) {
			this.log(
				`Cache stale: ${scanner} (age: ${Math.round(age / 1000)}s, max: ${maxAgeMs / 1000}s)`,
			);
			return null;
		}
		return age;
	}

	/**
	 * Read a scanner cache entry WITHOUT blocking the event loop (#3274).
	 *
	 * `readCache` below is synchronous: two `existsSync` plus two
	 * `readFileSync`+`JSON.parse`, all of which complete during ARGUMENT
	 * EVALUATION. `bounded()` (`clients/deadline-utils.ts`) takes a promise, so
	 * a hook that wrapped the sync read registered a budget that could never be
	 * spent — probed on #3274 with an already-aborted signal and `ms: 0`:
	 * `bounded()` returned `undefined` and the read had already parsed its JSON.
	 * This sibling suspends on `fs.promises`, so the turn_end budget and the
	 * hook's `ctx.signal` can actually abandon it.
	 *
	 * Same outcomes as the sync seam — an envelope, or `null` for missing,
	 * stale, corrupt or unreadable — and the same parser
	 * (`readJsonCacheAsync`, the async sibling in `clients/json-cache-read.ts`;
	 * there is no second parser). ONE deliberate difference, in the verbose log
	 * only: a missing store is reported as `Cache miss: <scanner> — <err>` from
	 * the read's own ENOENT instead of a preceding `existsSync` pair, because
	 * the pair is half the blocking cost this method exists to remove.
	 */
	async readCacheAsync<T>(
		scanner: string,
		cwd: string,
		maxAgeMs = DEFAULT_MAX_AGE_MS,
	): Promise<CacheEntry<T> | null> {
		const cachePath = path.join(getCacheDir(cwd), `${scanner}.json`);
		const metaPath = path.join(getCacheDir(cwd), `${scanner}.meta.json`);
		const onReadError = (err: unknown) => {
			this.log(`Cache miss: ${scanner} — ${err}`);
		};

		const meta = await readJsonCacheAsync<CacheMeta>(
			metaPath,
			(parsed) => parsed as CacheMeta,
			onReadError,
		);
		if (meta === undefined) return null;

		const age = this.freshAgeMs(scanner, meta, maxAgeMs);
		if (age === null) return null;

		const data = await readJsonCacheAsync<T>(
			cachePath,
			(parsed) => parsed as T,
			onReadError,
		);
		if (data === undefined) return null;

		this.log(`Cache hit: ${scanner} (age: ${Math.round(age / 1000)}s)`);
		return { data, meta };
	}

	/**
	 * Read a scanner cache entry. Returns null if not found or stale.
	 *
	 * Synchronous, and therefore unboundable on a hook path — see
	 * {@link readCacheAsync}, and the `sync-hook-read` population in
	 * `tests/config/hook-await-bounds.test.ts` that counts the callers still
	 * on it. #3300 migrates them and deletes this method in its last slice.
	 */
	readCache<T>(
		scanner: string,
		cwd: string,
		maxAgeMs = DEFAULT_MAX_AGE_MS,
	): CacheEntry<T> | null {
		const cachePath = path.join(getCacheDir(cwd), `${scanner}.json`);
		const metaPath = path.join(getCacheDir(cwd), `${scanner}.meta.json`);

		if (!fs.existsSync(cachePath) || !fs.existsSync(metaPath)) {
			this.log(`Cache miss: ${scanner} (files don't exist)`);
			return null;
		}

		try {
			const onReadError = (err: unknown) => {
				this.log(`Cache read error: ${scanner} — ${err}`);
			};

			const meta = readJsonCache<CacheMeta>(
				metaPath,
				(parsed) => parsed as CacheMeta,
				onReadError,
			);
			if (meta === undefined) return null;

			const age = this.freshAgeMs(scanner, meta, maxAgeMs);
			if (age === null) return null;

			const data = readJsonCache<T>(
				cachePath,
				(parsed) => parsed as T,
				onReadError,
			);
			if (data === undefined) return null;

			this.log(`Cache hit: ${scanner} (age: ${Math.round(age / 1000)}s)`);
			return { data, meta };
		} catch (err) {
			this.log(`Cache read error: ${scanner} — ${err}`);
			return null;
		}
	}

	/**
	 * Write a scanner cache entry.
	 */
	writeCache<T>(
		scanner: string,
		data: T,
		cwd: string,
		extraMeta?: Partial<CacheMeta>,
	): void {
		const cacheDir = getCacheDir(cwd);
		fs.mkdirSync(cacheDir, { recursive: true });

		const cachePath = path.join(cacheDir, `${scanner}.json`);
		const metaPath = path.join(cacheDir, `${scanner}.meta.json`);

		const meta: CacheMeta = {
			timestamp: new Date().toISOString(),
			...extraMeta,
		};

		writeFileAtomic(cachePath, JSON.stringify(data, null, 2), {
			bestEffort: false,
		});
		writeFileAtomic(metaPath, JSON.stringify(meta, null, 2), {
			bestEffort: false,
		});
		this.log(`Cache written: ${scanner}`);
	}

	/** Inspect a cache without changing the behavior of readCache consumers. */
	inspectCache(
		scanner: string,
		cwd: string,
		maxAgeMs = DEFAULT_MAX_AGE_MS,
	): CacheInspection {
		return this.inspectCacheDetail(scanner, cwd, maxAgeMs).inspection;
	}

	/**
	 * {@link inspectCache} with the data file's own fault (#5997), for a caller
	 * that may replace a record nothing can read. Both files read through
	 * `readOwnJson`, so an unreadable file (EACCES) is `unreadable`, apart from
	 * one that does not parse (`malformed`), and each fault leaves one
	 * `own-store-unreadable` row per file per session, ending in `consequence`.
	 * The data file is read whatever the meta says, so its fault is known for a
	 * stale or meta-damaged entry too.
	 */
	inspectCacheDetail(
		scanner: string,
		cwd: string,
		maxAgeMs = DEFAULT_MAX_AGE_MS,
		consequence = "the entry is read as absent",
	): CacheInspectionDetail {
		const dataPath = path.join(getCacheDir(cwd), `${scanner}.json`);
		const metaPath = path.join(getCacheDir(cwd), `${scanner}.meta.json`);
		const answer = (
			inspection: CacheInspection,
			dataFault?: OwnJsonFault,
		): CacheInspectionDetail => ({
			inspection,
			...(dataFault ? { dataFault } : {}),
		});
		for (const cachePathname of [dataPath, metaPath]) {
			try {
				fs.statSync(cachePathname);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT")
					return answer("missing");
				// A data file that cannot be stat'd is the data file's own fault (EACCES,
				// or a file in the cache directory's place), as readOwnJson reports it.
				return answer(
					"unreadable",
					cachePathname === dataPath ? "unreadable" : undefined,
				);
			}
		}
		const meta = readOwnJson<CacheMeta>(
			metaPath,
			(parsed) =>
				typeof (parsed as CacheMeta | null)?.timestamp === "string"
					? (parsed as CacheMeta)
					: undefined,
			consequence,
		);
		const data = readOwnJson<unknown>(
			dataPath,
			(parsed) => parsed,
			consequence,
		);
		let dataFault: OwnJsonFault | undefined;
		if (data.kind === "missing") {
			// Both files stat, so the data holds no content: a write cut short.
			recordOwnJsonFault(
				dataPath,
				"unparseable",
				new Error("no content"),
				consequence,
			);
			dataFault = "unparseable";
		} else if (data.kind !== "ok") {
			dataFault = data.kind;
		}
		if (meta.kind === "unreadable") return answer("unreadable", dataFault);
		if (meta.kind !== "ok") return answer("malformed", dataFault);
		const timestamp = new Date(meta.value.timestamp).getTime();
		if (!Number.isFinite(timestamp)) return answer("malformed", dataFault);
		const age = Date.now() - timestamp;
		if (age < 0) return answer("malformed", dataFault);
		if (age > maxAgeMs) return answer("stale", dataFault);
		if (data.kind === "unreadable") return answer("unreadable", dataFault);
		return answer(data.kind === "ok" ? "fresh" : "malformed", dataFault);
	}

	/**
	 * Check if a cache entry is fresh (exists and not expired).
	 */
	isCacheFresh(
		scanner: string,
		cwd: string,
		maxAgeMs = DEFAULT_MAX_AGE_MS,
	): boolean {
		const metaPath = path.join(getCacheDir(cwd), `${scanner}.meta.json`);
		if (!fs.existsSync(metaPath)) return false;

		try {
			const meta = readJsonCache<CacheMeta>(
				metaPath,
				(parsed) => parsed as CacheMeta,
			);
			if (meta === undefined) return false;
			const age = Date.now() - new Date(meta.timestamp).getTime();
			return age <= maxAgeMs;
		} catch {
			return false;
		}
	}

	/**
	 * Clear a specific cache entry.
	 */
	clearCache(scanner: string, cwd: string): void {
		const cachePath = path.join(getCacheDir(cwd), `${scanner}.json`);
		const metaPath = path.join(getCacheDir(cwd), `${scanner}.meta.json`);
		for (const p of [cachePath, metaPath]) {
			try {
				fs.unlinkSync(p);
			} catch (err) {
				// ENOENT: file doesn't exist, other errors logged
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
					this.log(`Failed to delete ${p}: ${err}`);
				}
			}
		}
	}

	// ---- Turn State ----

	/**
	 * Read turn state. Returns default if not found.
	 */
	readTurnState(cwd: string, sessionId?: string): TurnState {
		return this.resolveTurnStatePartition(cwd, sessionId).state;
	}

	/**
	 * Reserve a secondary's durable partition at turn start. The legacy
	 * envelope may still be ownerless before the first write, so the write
	 * itself cannot infer that this session is concurrent from persisted state.
	 */
	ensureSecondaryTurnStatePartition(cwd: string, sessionId: string): void {
		const dir = getLensDir(cwd);
		fs.mkdirSync(dir, { recursive: true });
		commitDurableStore<TurnState>({
			path: getTurnStatePath(cwd),
			shape: TURN_STATE_STORE,
			merge: (envelope) => {
				if (envelope.sessions?.[sessionId]) return DURABLE_STORE_SKIP;
				const secondary: TurnState = {
					...DEFAULT_TURN_STATE,
					files: {},
					lastUpdated: new Date().toISOString(),
					sessionId,
					owner: {
						kind: "pi",
						id: sessionId,
						pid: process.pid,
						lastSeen: new Date().toISOString(),
					},
				};
				return {
					...envelope,
					lastUpdated: new Date().toISOString(),
					sessions: { ...envelope.sessions, [sessionId]: secondary },
				};
			},
			serialize: (value) => JSON.stringify(value, null, 2),
			waitMs: 2_000,
			retryMs: 10,
			timeoutMessage: "timed out acquiring turn-state lock",
			onContention: "throw",
		});
	}

	/**
	 * #4751: the primary's half of the turn_start role mirror above. The
	 * envelope's owner is the identity `resolveTurnStatePartition` reads the
	 * role from, so it must name the live primary. A departing primary keeps
	 * its worklist for successor replay, which left its id there: its
	 * in-process successor (pi's newSession, fork, clone, a resume of another
	 * session) was read as a secondary, wrote a partition no turn end of its
	 * own reads, and its turn end found no files. The claim admits two forms
	 * and refuses every other: a pi owner of THIS process with another id (an
	 * in-process predecessor, whose files the successor's turn end replays),
	 * and an envelope with no owner and no files. A predecessor past the
	 * #2504 stale bound (`isTurnStateOwnerStale`) is still claimed, or the
	 * successor's write would be stranded again, but its files are evicted
	 * here, as the turn end would evict them: they are not this turn's work.
	 * Files under another process's owner, or under no owner, stay for the
	 * liveness rule and the #2504 eviction at turn end.
	 *
	 * #5987 r2: a predecessor that wrote beside another process's envelope
	 * left its files in its own partition (`departTurnStatePartition`). The
	 * successor takes them: into the envelope when it claims it, else into its
	 * own partition (arm `partition`), never into a foreign envelope.
	 */
	claimPrimaryTurnState(
		cwd: string,
		sessionId: string,
	):
		| {
				from: string | undefined;
				arm: "predecessor" | "empty" | "partition";
				filesKept: number;
				/** #5987 r2: files taken from a departed primary's partition. */
				partitionFilesKept?: number;
		  }
		| {
				from: string | undefined;
				arm: "evicted";
				filesKept: 0;
				filesDropped: number;
				partitionFilesKept?: number;
		  }
		| undefined {
		let result:
			| {
					from: string | undefined;
					arm: "predecessor" | "empty" | "partition";
					filesKept: number;
					partitionFilesKept?: number;
			  }
			| {
					from: string | undefined;
					arm: "evicted";
					filesKept: 0;
					filesDropped: number;
					partitionFilesKept?: number;
			  }
			| undefined;
		const dir = getLensDir(cwd);
		fs.mkdirSync(dir, { recursive: true });
		commitDurableStore<TurnState>({
			path: getTurnStatePath(cwd),
			shape: TURN_STATE_STORE,
			merge: (envelope) => {
				const adopted = this.takeDepartedPartitions(envelope, sessionId);
				const owner = envelope.owner;
				const filesKept = Object.keys(envelope.files ?? {}).length;
				const predecessor =
					owner?.kind === "pi" &&
					owner.pid === process.pid &&
					owner.id !== sessionId;
				const arm = predecessor
					? this.isTurnStateOwnerStale(owner)
						? "evicted"
						: "predecessor"
					: owner === undefined && filesKept === 0
						? "empty"
						: undefined;
				if (arm === undefined) {
					if (adopted === undefined) return DURABLE_STORE_SKIP;
					const own = adopted.sessions[sessionId];
					const now = new Date().toISOString();
					const partition: TurnState = {
						...DEFAULT_TURN_STATE,
						...own,
						files: this.mergeTurnFiles(adopted.files, own?.files),
						lastUpdated: now,
						sessionId,
						owner: {
							kind: "pi",
							id: sessionId,
							pid: process.pid,
							lastSeen: now,
						},
					};
					const { departed: _departed, ...live } = partition;
					result = {
						from: adopted.from,
						arm: "partition",
						filesKept: Object.keys(adopted.files).length,
					};
					return {
						...envelope,
						lastUpdated: now,
						sessions: {
							...adopted.sessions,
							[sessionId]: { ...live, lastUpdated: now },
						},
					};
				}
				const kept =
					arm === "evicted"
						? { ...envelope, ...DEFAULT_TURN_STATE, files: {} }
						: envelope;
				const { [sessionId]: own, ...others } =
					adopted?.sessions ?? envelope.sessions ?? {};
				const base = {
					...kept,
					files: this.mergeTurnFiles(
						this.mergeTurnFiles(adopted?.files, own?.files),
						kept.files,
					),
					...(envelope.sessions === undefined ? {} : { sessions: others }),
				};
				const now = new Date().toISOString();
				const partitionFiles =
					adopted === undefined
						? {}
						: { partitionFilesKept: Object.keys(adopted.files).length };
				result =
					arm === "evicted"
						? {
								from: owner?.id,
								arm,
								filesKept: 0,
								filesDropped: filesKept,
								...partitionFiles,
							}
						: { from: owner?.id, arm, filesKept, ...partitionFiles };
				return {
					...base,
					lastUpdated: now,
					sessionId,
					owner: {
						kind: "pi",
						id: sessionId,
						pid: process.pid,
						lastSeen: now,
					},
				};
			},
			serialize: (value) => JSON.stringify(value, null, 2),
			waitMs: 2_000,
			retryMs: 10,
			timeoutMessage: "timed out acquiring turn-state lock",
			onContention: "throw",
		});
		return result;
	}

	/**
	 * #5987 r2: the pending files of this process's departed primaries
	 * (`departTurnStatePartition`), for the successor `sessionId`, and the
	 * partitions left once theirs are taken. One past the #2504 stale bound is
	 * dropped, as the envelope's `evicted` arm drops a stale predecessor's
	 * files. Undefined when there is none.
	 */
	private takeDepartedPartitions(
		envelope: TurnState,
		sessionId: string,
	):
		| {
				from: string;
				files: Record<string, TurnFileState>;
				sessions: Record<string, TurnStatePartition>;
		  }
		| undefined {
		let from: string | undefined;
		let files: Record<string, TurnFileState> = {};
		const sessions: Record<string, TurnStatePartition> = {};
		for (const [id, partition] of Object.entries(envelope.sessions ?? {})) {
			const departed =
				id !== sessionId &&
				partition.departed === true &&
				partition.owner?.kind === "pi" &&
				partition.owner.pid === process.pid;
			if (!departed) {
				sessions[id] = partition;
				continue;
			}
			from ??= id;
			if (!this.isTurnStateOwnerStale(partition.owner!))
				files = this.mergeTurnFiles(files, partition.files);
		}
		return from === undefined ? undefined : { from, files, sessions };
	}

	/**
	 * #5994 r4 (T-CB5ya): two worklists as one. A path both hold keeps every
	 * range and the import flag of either side, as `addModifiedRange` merges
	 * a second edit of one path.
	 */
	private mergeTurnFiles(
		left: Record<string, TurnFileState> | undefined,
		right: Record<string, TurnFileState> | undefined,
	): Record<string, TurnFileState> {
		const merged = { ...left };
		for (const [file, entry] of Object.entries(right ?? {})) {
			const prior = merged[file];
			merged[file] =
				prior === undefined
					? entry
					: {
							...entry,
							modifiedRanges: this.mergeRanges([
								...prior.modifiedRanges,
								...entry.modifiedRanges,
							]),
							importsChanged: prior.importsChanged || entry.importsChanged,
						};
		}
		return merged;
	}

	/**
	 * #5987 r2: a primary leaving with its own partition (another live process
	 * held the envelope) marks it for its in-process successor; an empty one
	 * is removed. A no-op when it has none: its envelope is kept for successor
	 * replay as before (#4751).
	 */
	departTurnStatePartition(cwd: string, sessionId: string): void {
		const dir = getLensDir(cwd);
		fs.mkdirSync(dir, { recursive: true });
		commitDurableStore<TurnState>({
			path: getTurnStatePath(cwd),
			shape: TURN_STATE_STORE,
			merge: (envelope) => {
				const partition = envelope.sessions?.[sessionId];
				if (partition === undefined) return DURABLE_STORE_SKIP;
				const { [sessionId]: _left, ...others } = envelope.sessions ?? {};
				return {
					...envelope,
					lastUpdated: new Date().toISOString(),
					sessions:
						Object.keys(partition.files).length === 0
							? others
							: { ...others, [sessionId]: { ...partition, departed: true } },
				};
			},
			serialize: (value) => JSON.stringify(value, null, 2),
			waitMs: 2_000,
			retryMs: 10,
			timeoutMessage: "timed out acquiring turn-state lock",
			onContention: "throw",
		});
	}

	/** Resolve the persisted primary/secondary turn-state partition. */
	private resolveTurnStatePartition(
		cwd: string,
		sessionId?: string,
	): {
		envelope: TurnState;
		state: TurnState;
		isSecondary: boolean;
		persist: (state: TurnState) => void;
		remove: () => void;
	} {
		const envelope = this.readTurnStateEnvelope(cwd);
		const persistedSecondary =
			sessionId === undefined ? undefined : envelope.sessions?.[sessionId];
		const primary =
			sessionId === undefined ||
			(envelope.owner === undefined && persistedSecondary === undefined) ||
			(envelope.owner?.kind === "pi" && envelope.owner.id === sessionId);
		const isSecondary =
			!primary &&
			(persistedSecondary !== undefined ||
				(envelope.owner?.kind === "pi" && envelope.owner.pid === process.pid));
		const state = primary
			? envelope
			: (persistedSecondary ?? {
					...DEFAULT_TURN_STATE,
					files: {},
					lastUpdated: new Date().toISOString(),
				});
		return {
			envelope,
			state,
			isSecondary,
			persist: (next) => {
				if (isSecondary && sessionId !== undefined) {
					this.writeTurnStatePartition(cwd, envelope, sessionId, next);
				} else {
					const dir = getLensDir(cwd);
					fs.mkdirSync(dir, { recursive: true });
					commitDurableStore<TurnState>({
						path: getTurnStatePath(cwd),
						shape: TURN_STATE_STORE,
						merge: (current) => {
							const merged: TurnState = {
								...current,
								...next,
								files: this.mergeTurnFiles(current.files, next.files),
								turnCycles: Math.max(
									current.turnCycles ?? 0,
									next.turnCycles ?? 0,
								),
								lastUpdated: new Date().toISOString(),
							};
							// Sibling partitions stay exactly as the locked read found them.
							const sessions = { ...current.sessions };
							if (Object.keys(sessions).length > 0) merged.sessions = sessions;
							else delete merged.sessions;
							return merged;
						},
						serialize: (value) => JSON.stringify(value, null, 2),
						waitMs: 2_000,
						retryMs: 10,
						timeoutMessage: "timed out acquiring turn-state lock",
						onContention: "throw",
					});
				}
			},
			remove: () => {
				if (!isSecondary || sessionId === undefined) return;
				const dir = getLensDir(cwd);
				fs.mkdirSync(dir, { recursive: true });
				commitDurableStore<TurnState>({
					path: getTurnStatePath(cwd),
					shape: TURN_STATE_STORE,
					merge: (current) => {
						if (!current.sessions?.[sessionId]) return DURABLE_STORE_SKIP;
						const { [sessionId]: _retired, ...remaining } =
							current.sessions ?? {};
						return {
							...current,
							lastUpdated: new Date().toISOString(),
							sessions: remaining,
						};
					},
					serialize: (value) => JSON.stringify(value, null, 2),
					waitMs: 2_000,
					retryMs: 10,
					timeoutMessage: "timed out acquiring turn-state lock",
					onContention: "throw",
				});
			},
		};
	}

	private writeTurnStatePartition(
		cwd: string,
		_envelope: TurnState,
		sessionId: string,
		partition: TurnState,
	): void {
		// #5994 r2 V4: a write is its owner's, so the owner has not departed:
		// a successor's claim must not take the partition after it.
		const { departed: _departed, ...live } = partition;
		const dir = getLensDir(cwd);
		fs.mkdirSync(dir, { recursive: true });
		commitDurableStore<TurnState>({
			path: getTurnStatePath(cwd),
			shape: TURN_STATE_STORE,
			merge: (current) => {
				const now = new Date().toISOString();
				const prior = current.sessions?.[sessionId];
				const mergedPartition: TurnStatePartition = {
					...prior,
					...live,
					files: this.mergeTurnFiles(prior?.files, live.files),
					lastUpdated: now,
				};
				delete mergedPartition.departed;
				return {
					...current,
					lastUpdated: now,
					sessions: {
						...current.sessions,
						[sessionId]: mergedPartition,
					},
				};
			},
			serialize: (value) => JSON.stringify(value, null, 2),
			waitMs: 2_000,
			retryMs: 10,
			timeoutMessage: "timed out acquiring turn-state lock",
			onContention: "throw",
		});
	}

	/**
	 * #5987: a turn end's worklist selection, from ONE read of the file. The
	 * worklist is the envelope while `owner` holds it, and its own
	 * `sessions[<id>]` partition otherwise: once it has one, or while another
	 * live owner holds a non-empty envelope (`partition` names it then). Its
	 * turn end reads and clears only that worklist. One read, so a clear by
	 * another process between reads cannot hand this turn end the holder's
	 * files (#5994 C3).
	 */
	selectTurnStateWorklist(
		cwd: string,
		owner: Pick<TurnStateOwner, "kind" | "id"> & { sessionStartedAt?: number },
	): {
		envelope: TurnState;
		access: TurnStateAccess;
		partition?: string;
		worklist: TurnState;
	} {
		const envelope = this.readTurnStateEnvelope(cwd);
		const access = this.turnStateAccessOf(envelope, owner);
		const own = envelope.sessions?.[owner.id];
		if (own === undefined && access !== "foreign-live")
			return { envelope, access, worklist: envelope };
		// As `readTurnState(cwd, id)` resolves it: a pi id that holds the
		// envelope reads the envelope, the partition key notwithstanding.
		if (envelope.owner?.kind === "pi" && envelope.owner.id === owner.id)
			return { envelope, access, partition: owner.id, worklist: envelope };
		return {
			envelope,
			access,
			partition: owner.id,
			worklist: own ?? {
				...DEFAULT_TURN_STATE,
				files: {},
				lastUpdated: new Date().toISOString(),
			},
		};
	}

	private readTurnStateEnvelope(cwd: string): TurnState {
		const statePath = getTurnStatePath(cwd);
		if (!fs.existsSync(statePath)) {
			return {
				...DEFAULT_TURN_STATE,
				files: {},
				lastUpdated: new Date().toISOString(),
			};
		}

		const state = readJsonCache<TurnState>(
			statePath,
			(parsed) => parsed as TurnState,
		);
		const envelope = state ?? {
			...DEFAULT_TURN_STATE,
			files: {},
			lastUpdated: new Date().toISOString(),
		};
		if (!envelope.sessions) return envelope;
		const now = Date.now();
		// #5987 r2: a partition goes only when its owner has ended AND its last
		// write is past the TTL. A live owner's idle partition is still owed to
		// its turn end; an ended owner's recent one waits for a resume under
		// the same id.
		const liveEntries = Object.entries(envelope.sessions).filter(
			([, partition]) => {
				const updated = Date.parse(partition.lastUpdated ?? "");
				const aged =
					!Number.isFinite(updated) ||
					now - updated > TURN_SESSION_PARTITION_TTL_MS;
				// #5987 r3: an owner lives while its process does, of any kind
				// (this process probes alive too). Its last write never judges it
				// (#5994 r2 V2: a pi session's partition went after 30 minutes
				// without an edit).
				const ended =
					partition.owner === undefined || !realIsPidAlive(partition.owner.pid);
				return !(aged && ended);
			},
		);
		liveEntries.sort(
			([, left], [, right]) =>
				(Date.parse(right.lastUpdated) || 0) -
				(Date.parse(left.lastUpdated) || 0),
		);
		const sessions = Object.fromEntries(
			liveEntries.slice(0, MAX_TURN_SESSION_PARTITIONS),
		);
		const prune = (value: TurnState): TurnState => {
			const entries = Object.entries(value.sessions ?? {}).filter(
				([, partition]) => {
					const updated = Date.parse(partition.lastUpdated ?? "");
					const aged =
						!Number.isFinite(updated) ||
						now - updated > TURN_SESSION_PARTITION_TTL_MS;
					const ended =
						partition.owner === undefined ||
						!realIsPidAlive(partition.owner.pid);
					return !(aged && ended);
				},
			);
			entries.sort(
				([, left], [, right]) =>
					(Date.parse(right.lastUpdated) || 0) -
					(Date.parse(left.lastUpdated) || 0),
			);
			const kept = Object.fromEntries(
				entries.slice(0, MAX_TURN_SESSION_PARTITIONS),
			);
			return { ...value, sessions: kept };
		};
		if (
			Object.keys(sessions).length !== Object.keys(envelope.sessions).length
		) {
			try {
				return commitDurableStore<TurnState>({
					path: statePath,
					shape: TURN_STATE_STORE,
					merge: (locked) => prune(locked),
					serialize: (value) => JSON.stringify(value, null, 2),
					waitMs: 2_000,
					retryMs: 10,
					timeoutMessage: "timed out acquiring turn-state lock",
					onContention: "throw",
				});
			} catch {
				// none: pruning is cleanup; a lock timeout or unreadable store
				// leaves the file as-is and the caller gets the filtered view.
				return { ...envelope, sessions };
			}
		}
		return envelope;
	}

	/**
	 * Write turn state.
	 */
	writeTurnState(state: TurnState, cwd: string): void {
		const lensDir = getLensDir(cwd);
		fs.mkdirSync(lensDir, { recursive: true });

		const statePath = getTurnStatePath(cwd);
		state.lastUpdated = new Date().toISOString();
		commitDurableStore<TurnState>({
			path: statePath,
			shape: TURN_STATE_STORE,
			merge: () => state,
			serialize: (value) => JSON.stringify(value, null, 2),
			waitMs: 2_000,
			retryMs: 10,
			timeoutMessage: "timed out acquiring turn-state lock",
			onContention: "throw",
		});
	}

	/** Return whether a writer may read/write this workspace worklist. */
	getTurnStateAccess(
		cwd: string,
		owner: Pick<TurnStateOwner, "kind" | "id"> & { sessionStartedAt?: number },
	): TurnStateAccess {
		return this.turnStateAccessOf(this.readTurnState(cwd), owner);
	}

	private turnStateAccessOf(
		state: TurnState,
		owner: Pick<TurnStateOwner, "kind" | "id"> & { sessionStartedAt?: number },
	): TurnStateAccess {
		const hasFiles = Object.keys(state.files ?? {}).length > 0;
		if (!state.owner) {
			if (!state.sessionId || state.sessionId === owner.id) {
				// #2504: an OWNERLESS state was unconditionally "owned" here, and
				// ownerless was the resting shape (pre-#2504 `clearTurnState`
				// dropped the owner and `addModifiedRange` only stamps one when a
				// sessionId is supplied). A worklist persisted by a session that
				// has since exited was therefore adopted wholesale by the next
				// session — 154 historical paths reported as "modified this turn"
				// on a turn that made no tool calls at all. A worklist whose last
				// write predates this session's start is not this session's work.
				if (hasFiles && this.turnStatePredatesSession(state, owner)) {
					return "available";
				}
				return "owned";
			}
			// Pre-owner files have no liveness information. Preserve the existing
			// stale-session eviction behavior for this legacy shape.
			return "available";
		}
		if (state.owner.kind === owner.kind && state.owner.id === owner.id) {
			return "owned";
		}
		// #2504: an EMPTY worklist carries nothing to protect, so it never
		// latches a foreign writer out. This keeps the new `clearTurnState`
		// owner stamp from turning a cleared worklist into a cross-process lock:
		// an MCP writer in another process must still be able to register work
		// against a worklist a pi session just cleared, exactly as it could when
		// clearing left the state ownerless.
		if (!hasFiles) return "owned";
		return this.isTurnStateOwnerStale(state.owner)
			? "available"
			: "foreign-live";
	}

	/**
	 * #2504: true when this worklist was last written before the asking
	 * session began. `lastUpdated` is restamped by `writeTurnState` on EVERY
	 * write (add/clear/cycle), so a live session's own worklist is always
	 * newer than its start; only a carried-over file can be older. An
	 * unparseable stamp is treated as stale — a worklist we cannot date is
	 * exactly the legacy shape this gate exists to evict.
	 */
	private turnStatePredatesSession(
		state: TurnState,
		owner: { sessionStartedAt?: number },
	): boolean {
		const startedAt = owner.sessionStartedAt;
		if (startedAt === undefined || !Number.isFinite(startedAt)) return false;
		const lastUpdated = Date.parse(state.lastUpdated ?? "");
		if (!Number.isFinite(lastUpdated)) return true;
		return lastUpdated < startedAt;
	}

	private isTurnStateOwnerStale(owner: TurnStateOwner): boolean {
		if (owner.pid > 0 && owner.pid !== process.pid) {
			return !realIsPidAlive(owner.pid);
		}
		const lastSeen = Date.parse(owner.lastSeen);
		return (
			!Number.isFinite(lastSeen) || Date.now() - lastSeen > TURN_OWNER_STALE_MS
		);
	}

	/**
	 * Add or update a file's modified ranges in turn state.
	 * Merges overlapping ranges. `sessionId:null` deliberately preserves the
	 * current owner; callers must provide an explicit owner id to claim a stale
	 * worklist.
	 */
	addModifiedRange(
		filePath: string,
		range: ModifiedRange,
		importsChanged: boolean,
		cwd: string,
		sessionId?: string | null,
		ownerKind: TurnStateOwnerKind = "pi",
		projectRoot?: string,
		analysisRootMode?: AnalysisRootMode,
	): TurnState {
		if (
			analysisRootMode !== undefined &&
			analysisRootMode !== "session" &&
			analysisRootMode !== "linked-worktree"
		)
			return this.readTurnState(cwd);
		// #2504: the worklist is a PROJECT worklist. A path outside the project
		// was accepted and keyed by its absolute path, so a prior session's
		// scratchpad, `~/.claude/plans/*.md` and `~/.plegma/work/.../TASK.md`
		// all became "modified files" that turn_end then fed to the test runner
		// and opened in an LSP client. Reject before the owner stamp below, so
		// an out-of-project write cannot claim the worklist either.
		//
		// `projectRoot` defaults to `cwd` — true for every producer whose cwd
		// IS the session root. A caller whose `cwd` is NARROWER than the
		// project (an LSP call issued from a sub-package directory) passes the
		// real root explicitly; `cwd` still selects which `turn-state.json`
		// the entry lands in, exactly as before (#2504 review round 2, F1).
		const containmentRoot = projectRoot ?? cwd;
		if (!this.isTurnStatePathWithinRoot(filePath, containmentRoot)) {
			this.log(
				`turn-state: rejected out-of-project path ${filePath} (project root ${containmentRoot})`,
			);
			return this.readTurnState(cwd);
		}
		const targetSessionId = sessionId;
		const effectiveSessionId = targetSessionId ?? undefined;
		const normalizedPath = this.toTurnStateKey(filePath, cwd);
		const dir = getLensDir(cwd);
		fs.mkdirSync(dir, { recursive: true });
		// Keep the read's expired-partition prune side effect; which worklist this
		// edit belongs to is decided from the locked envelope inside the commit.
		this.readTurnStateEnvelope(cwd);
		let updated: TurnState | undefined;
		commitDurableStore<TurnState>({
			path: getTurnStatePath(cwd),
			shape: TURN_STATE_STORE,
			merge: (current) => {
				const persistedSecondary =
					effectiveSessionId === undefined
						? undefined
						: current.sessions?.[effectiveSessionId];
				const primary =
					effectiveSessionId === undefined ||
					(current.owner === undefined && persistedSecondary === undefined) ||
					(current.owner?.kind === "pi" &&
						current.owner.id === effectiveSessionId);
				const isSecondary =
					!primary &&
					(persistedSecondary !== undefined ||
						(current.owner?.kind === "pi" &&
							current.owner.pid === process.pid));
				let useSessionPartition =
					isSecondary && ownerKind === "pi" && targetSessionId != null;
				let state: TurnState;
				if (useSessionPartition) {
					state = persistedSecondary
						? { ...persistedSecondary, files: { ...persistedSecondary.files } }
						: {
								...DEFAULT_TURN_STATE,
								files: {},
								lastUpdated: new Date().toISOString(),
							};
				} else {
					state = { ...current, files: { ...current.files } };
				}
				if (targetSessionId) {
					const owner: TurnStateOwner = {
						kind: ownerKind,
						id: targetSessionId,
						pid: process.pid,
						lastSeen: new Date().toISOString(),
					};
					if (!useSessionPartition) {
						const own = current.sessions?.[targetSessionId];
						const access = this.turnStateAccessOf(current, owner);
						// #5994 r4 (T-CB5yt): a pi id that holds the envelope writes it,
						// as its turn end selects and clears it, even with a partition on
						// file (a pre-PR claim left one beside the envelope it took).
						const holds =
							current.owner?.kind === "pi" &&
							current.owner.id === targetSessionId;
						if ((own !== undefined && !holds) || access === "foreign-live") {
							// #5987: another live owner holds the envelope, so this writer's
							// edit goes to its own partition, which its own turn end reads.
							// The envelope refused it outright before, and that turn end
							// returned early over nothing.
							useSessionPartition = true;
							state = own
								? { ...own, files: { ...own.files } }
								: {
										...DEFAULT_TURN_STATE,
										files: {},
										lastUpdated: new Date().toISOString(),
									};
						} else if (access === "available") {
							// #5987: an ended or stale owner's files are not this writer's
							// work. Claiming the envelope used to keep them, so the next turn
							// end ran them as its own; the turn end itself evicts them too.
							state = { ...current, ...DEFAULT_TURN_STATE, files: {} };
						}
					}
					state.sessionId = targetSessionId;
					state.owner = owner;
				}
				const existing = state.files[normalizedPath];
				if (existing) {
					// Merge ranges
					state.files[normalizedPath] = {
						...existing,
						modifiedRanges: this.mergeRanges([
							...existing.modifiedRanges,
							range,
						]),
						importsChanged: existing.importsChanged || importsChanged,
						lastEdit: new Date().toISOString(),
					};
				} else {
					state.files[normalizedPath] = {
						modifiedRanges: [range],
						importsChanged,
						lastEdit: new Date().toISOString(),
					};
				}
				const now = new Date().toISOString();
				if (useSessionPartition && targetSessionId) {
					const { departed: _departed, ...live } = state;
					const prior = current.sessions?.[targetSessionId];
					const { departed: _priorDeparted, ...priorLive } = prior ?? {};
					const mergedPartition: TurnStatePartition = {
						...priorLive,
						...live,
						files: this.mergeTurnFiles(prior?.files, live.files),
						lastUpdated: now,
					};
					updated = state;
					return {
						...current,
						lastUpdated: now,
						sessions: {
							...current.sessions,
							[targetSessionId]: mergedPartition,
						},
					};
				}
				const merged: TurnState = {
					...current,
					...state,
					files: state.files,
					lastUpdated: now,
				};
				// Sibling partitions stay exactly as the locked read found them.
				const sessions = { ...current.sessions };
				if (Object.keys(sessions).length > 0) merged.sessions = sessions;
				else delete merged.sessions;
				updated = state;
				return merged;
			},
			serialize: (value) => JSON.stringify(value, null, 2),
			waitMs: 2_000,
			retryMs: 10,
			timeoutMessage: "timed out acquiring turn-state lock",
			onContention: "throw",
		});
		return updated ?? this.readTurnState(cwd);
	}

	/**
	 * Clear turn state (after turn_end processes it).
	 */
	clearTurnState(
		cwd: string,
		owner: Pick<TurnStateOwner, "kind" | "id"> & { sessionStartedAt?: number },
		sessionId?: string,
	): boolean {
		const partition = this.resolveTurnStatePartition(cwd, sessionId);
		if (sessionId !== undefined && partition.isSecondary) {
			if (partition.envelope.sessions?.[sessionId]) partition.remove();
			return true;
		}
		const currentState = partition.envelope;
		const isCurrentOwner =
			this.getTurnStateAccess(cwd, owner) !== "foreign-live";
		if (!isCurrentOwner && process.pid !== currentState.owner?.pid)
			return false;
		// #2504: stamp the CLEARING owner. Dropping `owner`/`sessionId` here made
		// ownerless the resting shape of turn-state.json, which is what let the
		// next session read a carried-over worklist as its own. A cleared state
		// now says who cleared it and when, so `getTurnStateAccess` can judge it
		// by liveness like any other owned state — and, since the worklist is
		// empty, the stamp never latches another writer out (see the
		// empty-worklist branch there).
		const state: TurnState = {
			...DEFAULT_TURN_STATE,
			files: {}, // fresh object — DEFAULT_TURN_STATE.files can be polluted by addModifiedRange
			lastUpdated: new Date().toISOString(),
			sessionId: owner.id,
			owner: {
				kind: owner.kind,
				id: owner.id,
				pid: process.pid,
				lastSeen: new Date().toISOString(),
				sessionStartedAt: owner.sessionStartedAt,
			},
		};
		const dir = getLensDir(cwd);
		fs.mkdirSync(dir, { recursive: true });
		let cleared = false;
		commitDurableStore<TurnState>({
			path: getTurnStatePath(cwd),
			shape: TURN_STATE_STORE,
			merge: (current) => {
				// Recheck clear authority against the locked envelope: a foreign
				// live owner that acquired the envelope after our read is not cleared.
				if (
					this.turnStateAccessOf(current, owner) === "foreign-live" &&
					process.pid !== current.owner?.pid
				)
					return DURABLE_STORE_SKIP;
				cleared = true;
				// #5987: the envelope owner's clear leaves every other session's
				// partition exactly as the locked read found it.
				const sessions = { ...current.sessions };
				return {
					...state,
					...(Object.keys(sessions).length > 0 ? { sessions } : {}),
				};
			},
			serialize: (value) => JSON.stringify(value, null, 2),
			waitMs: 2_000,
			retryMs: 10,
			timeoutMessage: "timed out acquiring turn-state lock",
			onContention: "throw",
		});
		return cleared;
	}

	/**
	 * Increment turn cycle counter.
	 */
	incrementTurnCycle(
		cwd: string,
		owner: Pick<TurnStateOwner, "kind" | "id">,
		sessionId?: string,
	): TurnState {
		const partition = this.resolveTurnStatePartition(cwd, sessionId);
		const state = partition.state;
		if (sessionId !== undefined && state.owner?.id !== sessionId) return state;
		const isCurrentOwner =
			this.getTurnStateAccess(cwd, owner) !== "foreign-live";
		if (!isCurrentOwner && process.pid !== state.owner?.pid) return state;
		state.turnCycles++;
		partition.persist(state);
		return state;
	}

	/**
	 * Check if max cycles exceeded.
	 */
	isMaxCyclesExceeded(cwd: string, sessionId?: string): boolean {
		const state = this.readTurnState(cwd, sessionId);
		return state.turnCycles >= state.maxCycles;
	}

	/**
	 * Get files that need jscpd re-scan (any edit).
	 * Only returns source code files jscpd can meaningfully analyse.
	 */
	getFilesForJscpd(cwd: string, sessionId?: string): string[] {
		const state = this.readTurnState(cwd, sessionId);
		return Object.keys(state.files).filter(
			(f) => isJstsFactFile(f) || JSCPD_RESCAN_OTHER_EXTENSIONS.test(f),
		);
	}

	/**
	 * Get files that need madge re-scan (imports changed).
	 */
	getFilesForMadge(cwd: string, sessionId?: string): string[] {
		const state = this.readTurnState(cwd, sessionId);
		return Object.entries(state.files)
			.filter(([, f]) => f.importsChanged)
			.map(([p]) => p);
	}

	// ---- Utilities ----

	/**
	 * Merge overlapping or adjacent ranges.
	 */
	mergeRanges(ranges: ModifiedRange[]): ModifiedRange[] {
		if (ranges.length === 0) return [];

		const sorted = [...ranges].sort((a, b) => a.start - b.start);
		const merged: ModifiedRange[] = [sorted[0]];

		for (const current of sorted.slice(1)) {
			const last = merged[merged.length - 1];
			if (current.start <= last.end + 1) {
				last.end = Math.max(last.end, current.end);
			} else {
				merged.push({ ...current });
			}
		}

		return merged;
	}

	/**
	 * Check if a line falls within any modified range.
	 */
	isLineInModifiedRange(line: number, ranges: ModifiedRange[]): boolean {
		return ranges.some((r) => r.start <= line && line <= r.end);
	}
}
