/**
 * The live word index of each root in this process, and the one way an edited
 * file gets into it (#6776). pi's edits, the after-edit hook's, an agent's
 * delete and `pilens_analyze` call `refreshWordIndexForFile`; searches read the
 * same object through `acquireWarmWordIndex`.
 */
import * as fs from "node:fs";

import { canWriteAnalysisRoot, resolveAnalysisRoot } from "./analysis-root.js";
import { emitBounded } from "./bounded-telemetry.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "./env-utils.js";
import { PathKeyedMap } from "./path-keyed-map.js";
import { normalizeMapKey, resolveUnfolded } from "./path-utils.js";
import { loadProjectSnapshot } from "./project-snapshot.js";
import { logWordIndex } from "./word-index-logger.js";
import {
	deserializeWordIndex,
	removeWordIndexDocumentAsync,
	scheduleWordIndexPersist,
	setWordIndexPublishedListener,
	updateWordIndexDocumentForEdit,
	WORD_INDEX_MAX_BYTES,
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

/**
 * Look up (loading from the persisted snapshot on first use per cwd) the live
 * in-memory word index of this process: edits change it in place and
 * `symbolSearch()` (clients/lens-engine.ts) reads it, so a query right after an
 * edit does not wait for the debounced persist.
 */
export function acquireWarmWordIndex(
	cwd: string,
	sessionIndex?: WordIndex | null,
): WarmWordIndexLease {
	const key = resolveUnfolded(cwd);
	let entry = warmWordIndexes.get(key);
	if (!entry) {
		const snapshot = loadProjectSnapshot(key);
		const index = usableWarmWordIndex(
			deserializeWordIndex(snapshot?.wordIndex) ?? undefined,
		);
		entry = {
			index,
			timer: undefined,
			leases: 0,
			lastUsedAt: Date.now(),
			generation: 0,
		};
		warmWordIndexes.set(key, entry);
	}
	entry.index = usableWarmWordIndex(sessionIndex ?? undefined) ?? entry.index;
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
 * #4583: adopt a just-published index into the warm entry that was created
 * while that build was still running. Two guards, both load-bearing:
 *  - only an entry with NO index changes. A live entry is the copy every
 *    `pilens_analyze` edit is applied to in place and re-persisted on a
 *    debounce, so replacing it would drop edits that have not landed yet.
 *  - only the entry for the publishing root changes (the map key), so a build
 *    for one project never fills another project's empty entry.
 */
function adoptPublishedWarmWordIndex(
	cwd: string,
	published: WordIndex,
	trigger: WordIndexPublishTrigger,
): void {
	const index = usableWarmWordIndex(published);
	if (!index) return;
	const key = resolveUnfolded(cwd);
	const entry = warmWordIndexes.get(key);
	if (!entry || entry.index) return;
	entry.index = index;
	entry.lastUsedAt = Date.now();
	scheduleWarmWordIndexIdleEviction(key, entry);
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
 * document, or drop it when the file is gone or over the size cap, and schedule
 * the persist. No index loaded and no snapshot to load: nothing to do, an edit
 * never builds one. `sessionIndex` is the index pi's session holds; it becomes
 * the live one, so pi's search and its edits never answer from two copies.
 */
export async function refreshWordIndexForFile(
	filePath: string,
	root: string,
	options: {
		sessionIndex?: WordIndex | null;
		dbg?: (msg: string) => void;
	} = {},
): Promise<void> {
	const absPath = resolveUnfolded(filePath);
	const lease = acquireWarmWordIndex(root, options.sessionIndex);
	try {
		const { index } = lease;
		if (!index) return;
		// Read and queued with no await between, so two updates of one file land
		// in the order they read it.
		let content: string | undefined;
		try {
			content = fs.readFileSync(absPath, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		// #4242: the index is session state, so only a file the session owns may
		// enter it. Asked once a write is otherwise due, so the record names a
		// real refusal.
		if (!canWriteAnalysisRoot(resolveAnalysisRoot(absPath, root))) {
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
		if (
			content === undefined ||
			Buffer.byteLength(content, "utf-8") > WORD_INDEX_MAX_BYTES
		)
			await removeWordIndexDocumentAsync(index, absPath);
		else
			await updateWordIndexDocumentForEdit(index, { path: absPath, content });
		scheduleWordIndexPersist(root, index, options.dbg);
	} catch (err) {
		// Best-effort: the edit's checks and its answer do not depend on search.
		recordDegradationOnce({
			kind: "word-index-refresh-failed",
			subject: absPath,
			reason: err instanceof Error ? err.message : String(err),
		});
	} finally {
		lease.release();
	}
}
