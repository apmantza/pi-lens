/**
 * The live word index of each root in this process, and the one way an edited
 * file gets into it (#6776). pi's edits, the after-edit hook's, an agent's
 * delete and `pilens_analyze` call `refreshWordIndexForFile`; searches read the
 * same object through `acquireWarmWordIndex`. A session_start publish makes the
 * session's own index that object, so a root never has two.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { canWriteAnalysisRoot, resolveAnalysisRoot } from "./analysis-root.js";
import { emitBounded } from "./bounded-telemetry.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "./env-utils.js";
import { getProjectIgnoreMatcher } from "./file-utils.js";
import { PathKeyedMap } from "./path-keyed-map.js";
import {
	normalizeMapKey,
	realpathOrResolve,
	relativeInside,
	resolveUnfolded,
} from "./path-utils.js";
import { loadProjectSnapshot } from "./project-snapshot.js";
import { isSourceWalkFile } from "./source-filter.js";
import { logWordIndex } from "./word-index-logger.js";
import {
	deserializeWordIndex,
	removeWordIndexDocument,
	removeWordIndexDocumentAsync,
	scheduleWordIndexPersist,
	setWordIndexPublishedListener,
	updateWordIndexDocument,
	updateWordIndexDocumentForEdit,
	WORD_INDEX_MAX_BYTES,
	WORD_INDEX_WALK,
	type WordIndex,
	type WordIndexPublishTrigger,
} from "./word-index.js";

const DEFAULT_WORD_INDEX_IDLE_EVICT_MS = 20 * 60_000;
const DEFAULT_WORD_INDEX_MAX_WARM_ROOTS = 8;

interface WarmWordIndexEntry {
	index: WordIndex | undefined;
	timer: ReturnType<typeof setTimeout> | undefined;
	leases: number;
	lastUsedAt: number;
	generation: number;
	/** The stored copy has been read, or a publish made it moot. */
	loaded: boolean;
	/** A session holds this index in memory, so idle time frees nothing. */
	held: boolean;
	/**
	 * Files refreshed since the last publish, which may have read older text.
	 * One per distinct path; cleared by a session's publish, dropped with the entry.
	 */
	noted: PathKeyedMap<true>;
}

const warmWordIndexes = new PathKeyedMap<WarmWordIndexEntry>(normalizeMapKey);

function idleEvictMs(): number {
	return positiveIntEnv(
		"PI_LENS_WORD_INDEX_IDLE_EVICT_MS",
		DEFAULT_WORD_INDEX_IDLE_EVICT_MS,
		MAX_TIMER_DELAY_MS,
	);
}

function maxWarmRoots(): number {
	return positiveIntEnv(
		"PI_LENS_WORD_INDEX_MAX_WARM_ROOTS",
		DEFAULT_WORD_INDEX_MAX_WARM_ROOTS,
	);
}

function clearWarmWordIndexTimer(entry: WarmWordIndexEntry): void {
	if (entry.timer) clearTimeout(entry.timer);
	entry.timer = undefined;
}

function evictWarmWordIndex(
	key: string,
	entry: WarmWordIndexEntry,
	reason: "idle" | "lru",
): boolean {
	if (entry.leases > 0 || warmWordIndexes.get(key) !== entry) return false;
	clearWarmWordIndexTimer(entry);
	warmWordIndexes.delete(key);
	logWordIndex({
		phase: "warm_cache_evicted",
		cwd: key,
		trigger: "mcp",
		reason,
	});
	return true;
}

function scheduleWarmWordIndexIdleEviction(
	key: string,
	entry: WarmWordIndexEntry,
): void {
	clearWarmWordIndexTimer(entry);
	// Notes that no index has taken are the only record of their edits.
	if (entry.held || (!entry.loaded && entry.noted.size > 0)) return;
	const generation = ++entry.generation;
	const timer = setTimeout(() => {
		entry.timer = undefined;
		if (warmWordIndexes.get(key) !== entry || entry.generation !== generation)
			return;
		if (!evictWarmWordIndex(key, entry, "idle"))
			scheduleWarmWordIndexIdleEviction(key, entry);
	}, idleEvictMs());
	timer.unref?.();
	entry.timer = timer;
}

function enforceWarmWordIndexLruCap(): void {
	while (warmWordIndexes.size > maxWarmRoots()) {
		const victim = [...warmWordIndexes.entries()]
			.filter(([, entry]) => entry.leases === 0)
			.sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)[0];
		if (!victim || !evictWarmWordIndex(victim[0], victim[1], "lru")) return;
	}
}

export interface WarmWordIndexLease {
	index: WordIndex | undefined;
	release(): void;
}

/**
 * The predicate an entry caches: a queryable index needs the forward map the
 * per-edit seam replaces postings through. Shared by creation and by the
 * post-build adoption below so both admit exactly the same shape.
 */
function usableWarmWordIndex(
	index: WordIndex | undefined,
): WordIndex | undefined {
	return index?.forward ? index : undefined;
}

function entryFor(key: string): WarmWordIndexEntry {
	let entry = warmWordIndexes.get(key);
	if (!entry) {
		entry = {
			index: undefined,
			timer: undefined,
			leases: 0,
			lastUsedAt: Date.now(),
			generation: 0,
			loaded: false,
			held: false,
			noted: new PathKeyedMap<true>(normalizeMapKey),
		};
		warmWordIndexes.set(key, entry);
	}
	return entry;
}

/** `filePath` as a walk of `root` spells it, also when a link names the root. */
function spelledUnder(root: string, filePath: string): string {
	const absPath = resolveUnfolded(filePath);
	if (relativeInside(root, absPath) !== undefined) return absPath;
	const below = relativeInside(
		realpathOrResolve(root),
		realpathOrResolve(absPath),
	);
	return below === undefined ? absPath : path.join(root, below);
}

/** What the index must do to match `absPath` on disk now. */
function planRefresh(
	index: WordIndex,
	root: string,
	absPath: string,
): { drop: string[]; content?: string } {
	if (!fs.existsSync(absPath)) {
		if (index.docLengths.has(absPath)) return { drop: [absPath] };
		// A folder: its documents are only known to the index.
		return {
			drop: [...index.docLengths.keys()].filter(
				(file) => relativeInside(absPath, file) !== undefined,
			),
		};
	}
	if (!isSourceWalkFile(root, absPath, WORD_INDEX_WALK))
		return { drop: [absPath] };
	const content = fs.readFileSync(absPath, "utf8");
	return Buffer.byteLength(content, "utf-8") > WORD_INDEX_MAX_BYTES
		? { drop: [absPath] }
		: { drop: [], content };
}

function recordRefreshFailure(absPath: string, err: unknown): void {
	// Best-effort: the edit's checks and its answer do not depend on search.
	recordDegradationOnce({
		kind: "word-index-refresh-failed",
		subject: absPath,
		reason: err instanceof Error ? err.message : String(err),
	});
}

/**
 * Did whoever built `index` read `absPath` as it is on disk now? The stamp is
 * taken before the read, so a stamp that still holds vouches for the text. An
 * edit's entry carries no time and never matches.
 */
function builtFromDisk(index: WordIndex, absPath: string): boolean {
	const stat = fs.statSync(absPath, { throwIfNoEntry: false });
	return (
		stat !== undefined &&
		index.fileMtimes.get(absPath) === stat.mtimeMs &&
		index.fileSizes.get(absPath) === stat.size
	);
}

/** Bring a just-loaded or just-published index up to the noted files, now. */
function applyNoted(key: string, entry: WarmWordIndexEntry): void {
	const { index } = entry;
	if (!index || entry.noted.size === 0) return;
	for (const noted of entry.noted.keys()) {
		const absPath = spelledUnder(key, noted);
		try {
			if (builtFromDisk(index, absPath)) continue;
			const { drop, content } = planRefresh(index, key, absPath);
			for (const file of drop) removeWordIndexDocument(index, file);
			if (content !== undefined)
				updateWordIndexDocument(index, { path: absPath, content });
		} catch (err) {
			recordRefreshFailure(absPath, err);
		}
	}
	scheduleWordIndexPersist(key, index);
}

/**
 * The live index of this process for `cwd`: edits change it in place and
 * `symbolSearch()` (clients/lens-engine.ts) reads it. With `load`, a root that
 * has none reads the stored copy, once.
 */
export function acquireWarmWordIndex(
	cwd: string,
	{ load = true }: { load?: boolean } = {},
): WarmWordIndexLease {
	const key = resolveUnfolded(cwd);
	const entry = entryFor(key);
	if (load && !entry.loaded) {
		entry.loaded = true;
		entry.index = usableWarmWordIndex(
			deserializeWordIndex(loadProjectSnapshot(key)?.wordIndex) ?? undefined,
		);
		applyNoted(key, entry);
	}
	entry.leases++;
	entry.lastUsedAt = Date.now();
	scheduleWarmWordIndexIdleEviction(key, entry);
	enforceWarmWordIndexLruCap();
	let released = false;
	return {
		index: entry.index,
		release() {
			if (released) return;
			released = true;
			entry.leases = Math.max(0, entry.leases - 1);
			entry.lastUsedAt = Date.now();
			if (warmWordIndexes.get(key) === entry) {
				scheduleWarmWordIndexIdleEviction(key, entry);
				enforceWarmWordIndexLruCap();
			}
		},
	};
}

/**
 * A session_start publish IS the live index of its root from here on. A
 * cold_query build (#4583) only fills an entry that holds none: a live one has
 * edits the build may not have read.
 */
function adoptPublishedWarmWordIndex(
	cwd: string,
	published: WordIndex,
	trigger: WordIndexPublishTrigger,
): void {
	const index = usableWarmWordIndex(published);
	if (!index) return;
	const key = resolveUnfolded(cwd);
	const session = trigger === "session_start";
	const entry = session ? entryFor(key) : warmWordIndexes.get(key);
	if (!entry || (!session && entry.index)) return;
	entry.index = index;
	entry.loaded = true;
	entry.held = session;
	entry.lastUsedAt = Date.now();
	applyNoted(key, entry);
	// Any other build leaves them for the session's, which may be older.
	if (session) entry.noted.clear();
	scheduleWarmWordIndexIdleEviction(key, entry);
	enforceWarmWordIndexLruCap();
	logWordIndex({
		phase: "warm_cache_adopted",
		cwd: key,
		trigger,
		indexedFileCount: index.docCount,
		tokens: index.postings.size,
	});
}

// #4583: the cache owner subscribes to the builders' publish seam at module
// load, mirroring the NDJSON loggers' own self-registration. A process that
// never loads this module holds no warm entry, so it has nothing to adopt.
setWordIndexPublishedListener(adoptPublishedWarmWordIndex);

/**
 * Test-only reset — the module-level warm cache otherwise survives across
 * unrelated test cases in the same vitest worker.
 */
export function _resetWarmWordIndexCacheForTests(): void {
	for (const entry of warmWordIndexes.values()) clearWarmWordIndexTimer(entry);
	warmWordIndexes.clear();
}

export function _getWarmWordIndexCacheStateForTests(): {
	size: number;
	keys: string[];
	timers: Array<ReturnType<typeof setTimeout>>;
} {
	return {
		size: warmWordIndexes.size,
		keys: [...warmWordIndexes.keys()],
		timers: [...warmWordIndexes.values()].flatMap((entry) =>
			entry.timer ? [entry.timer] : [],
		),
	};
}

/**
 * Bring the index of `root` up to `filePath` as it is on disk: replace the
 * document, or drop it (and what was under it) when the path is gone, over the
 * size cap or not what a build admits. An edit never builds an index. With no
 * live one the path is noted for the next publish or load; `load` asks for the
 * stored copy now, for a process no session publishes into.
 */
export async function refreshWordIndexForFile(
	filePath: string,
	root: string,
	options: { load?: boolean; dbg?: (msg: string) => void } = {},
): Promise<void> {
	const absPath = spelledUnder(resolveUnfolded(root), filePath);
	try {
		const lease = acquireWarmWordIndex(root, { load: options.load === true });
		try {
			const { index } = lease;
			// #4242: the index is session state, so only a file the session owns
			// may enter it. Only a refusal an index would have taken is recorded.
			if (!canWriteAnalysisRoot(resolveAnalysisRoot(absPath, root))) {
				if (!index) return;
				emitBounded(
					"adopted_root_writer_skipped",
					`${absPath}:word-index`,
					{
						filePath: absPath,
						durationMs: 0,
						metadata: { writer: "word-index" },
					},
					{
						ledgerKind: "adopted-root-writer-skipped",
						risingEdgePer: "identity",
					},
				);
				return;
			}
			entryFor(resolveUnfolded(root)).noted.set(absPath, true);
			if (!index) return;
			// A walk keeps a tracked file that an ignore pattern names.
			await getProjectIgnoreMatcher(resolveUnfolded(root)).ensureTrackedIndex();
			// Read and queued with no await between, so two updates of one file
			// land in the order they read it.
			const { drop, content } = planRefresh(index, root, absPath);
			await Promise.all(
				drop.map((file) => removeWordIndexDocumentAsync(index, file)),
			);
			if (content !== undefined)
				await updateWordIndexDocumentForEdit(index, { path: absPath, content });
			scheduleWordIndexPersist(root, index, options.dbg);
		} finally {
			lease.release();
		}
	} catch (err) {
		recordRefreshFailure(absPath, err);
	}
}
