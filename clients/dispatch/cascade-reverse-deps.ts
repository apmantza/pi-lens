/**
 * The cascade's warm reverse-dependency index, one per workspace.
 *
 * #459: the index is a pure function of the review graph. Rebuilding it (O(graph
 * edges)) and re-writing it to the project snapshot (disk write) on every cascade
 * run is wasted work whenever the graph build was a cache hit. Keyed per
 * workspace (normalized cwd, the key shape of builder.ts's _workspaceGraphCache)
 * so unrelated workspaces never share or clobber each other's index. Freshness is
 * keyed on the generation stamp the entry's index was built from
 * (ReviewGraph.buildGeneration).
 */

import { logCascade } from "../cascade-logger.js";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "../env-utils.js";
import { setIdleTimer } from "../module-copy-hooks.js";
import { normalizeMapKey } from "../path-utils.js";
import {
	buildReverseDependencyIndexFromGraph,
	patchReverseDependencyIndex,
	writeReverseDependencyIndexToSnapshot,
	type ReverseDependencyIndex,
} from "../reverse-deps.js";
import {
	type GraphBuildInfo,
	getGraphImportChanges,
} from "../review-graph/builder.js";
import type { ReviewGraph } from "../review-graph/types.js";

type ReverseDepsCacheEntry = {
	index: ReverseDependencyIndex;
	savedToSnapshot: boolean;
	/** buildGeneration of the graph this index was derived from. */
	generation: number | undefined;
	lastUsedAt: number;
	idleTimer?: ReturnType<typeof setTimeout>;
};
const reverseDepsIndexCache = new Map<string, ReverseDepsCacheEntry>();
const REVERSE_DEPS_MAX_WARM_ROOTS = 8;
const REVERSE_DEPS_IDLE_EVICT_MS_DEFAULT = 20 * 60_000;

function reverseDepsIdleEvictMs(): number {
	return positiveIntEnv(
		"PI_LENS_REVERSE_DEPS_IDLE_EVICT_MS",
		REVERSE_DEPS_IDLE_EVICT_MS_DEFAULT,
		MAX_TIMER_DELAY_MS,
	);
}

function clearIdleTimer(entry: ReverseDepsCacheEntry): void {
	if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
	entry.idleTimer = undefined;
}

function deleteReverseDepsEntry(key: string): void {
	const entry = reverseDepsIndexCache.get(key);
	if (entry) clearIdleTimer(entry);
	reverseDepsIndexCache.delete(key);
}

function touchReverseDepsEntry(
	key: string,
	entry: ReverseDepsCacheEntry,
	armIdleTimer: boolean,
): void {
	entry.lastUsedAt = Date.now();
	clearIdleTimer(entry);
	if (!armIdleTimer) return;
	const stamp = entry.lastUsedAt;
	entry.idleTimer = setIdleTimer(() => {
		if (reverseDepsIndexCache.get(key) !== entry || entry.lastUsedAt !== stamp)
			return;
		deleteReverseDepsEntry(key);
	}, reverseDepsIdleEvictMs());
}

function setReverseDepsEntry(
	key: string,
	entry: Omit<ReverseDepsCacheEntry, "lastUsedAt" | "idleTimer">,
	armIdleTimer: boolean,
): void {
	const previous = reverseDepsIndexCache.get(key);
	if (previous) clearIdleTimer(previous);
	const resident: ReverseDepsCacheEntry = { ...entry, lastUsedAt: Date.now() };
	reverseDepsIndexCache.set(key, resident);
	touchReverseDepsEntry(key, resident, armIdleTimer);
	while (reverseDepsIndexCache.size > REVERSE_DEPS_MAX_WARM_ROOTS) {
		const victim = [...reverseDepsIndexCache.entries()].sort(
			([, a], [, b]) => a.lastUsedAt - b.lastUsedAt,
		)[0];
		if (!victim) break;
		deleteReverseDepsEntry(victim[0]);
	}
}

/** Only the literal `"0"` turns reuse off (#5419); every other value is the default, on. */
export function reverseDepsReuseEnabled(): boolean {
	return process.env.PI_LENS_REVERSE_DEPS_REUSE !== "0";
}

/**
 * The index for `graph` in the workspace `cwd`: the warm one, a patched copy of
 * it, or a fresh build. Logs which, and saves a new index to the snapshot.
 */
export function reverseDepsFor(
	graph: ReviewGraph,
	cwd: string,
	run: {
		filePath: string;
		/** When the graph build began; the log rows time from here. */
		startedAt: number;
		graphBuildMode: GraphBuildInfo["mode"];
		dbg: ((msg: string) => void) | undefined;
	},
): ReverseDependencyIndex {
	const { filePath, startedAt, graphBuildMode, dbg } = run;
	const workspaceKey = normalizeMapKey(cwd);
	const cached = reverseDepsIndexCache.get(workspaceKey);
	if (cached) touchReverseDepsEntry(workspaceKey, cached, false);
	const delta = getGraphImportChanges(graph);
	// A one-step delta is only usable against an index cached at exactly the
	// delta's predecessor generation. Builds minted elsewhere (mcp analyze,
	// session warm) advance generations whose import changes this
	// delta does not cover — reusing/patching across that gap stamps a stale
	// index as current, and generation equality then hides the loss forever
	// (#939 review finding 1).
	const importChanges =
		delta?.fromGeneration !== undefined &&
		cached?.generation === delta.fromGeneration
			? delta.changes
			: undefined;
	const importsChanged = importChanges?.some(
		(change) =>
			change.existedBefore !== change.existsAfter ||
			change.priorTargets.length !== change.newTargets.length ||
			change.priorTargets.some(
				(target, index) => target !== change.newTargets[index],
			),
	);
	// #459: reuse keys on graph.buildGeneration — a stamp that travels WITH the
	// graph instance this cascade holds. Deliberately NOT the global
	// last-build-info slot: post-#450 cascades overlap, and another cascade's
	// cache-hit build can overwrite that slot (graphChanged:false) between the
	// build mutating the graph and this read — which would turn a changed graph
	// into a spurious reuse of a stale index that steady-state cache hits then
	// never heal. Generation equality can't be clobbered into a false positive: a
	// graph-mutating build always mints a new generation. An unstamped graph
	// (mode "skipped") always rebuilds.
	if (
		reverseDepsReuseEnabled() &&
		cached &&
		((graph.buildGeneration !== undefined &&
			cached.generation === graph.buildGeneration) ||
			(importChanges !== undefined && !importsChanged))
	) {
		cached.generation = graph.buildGeneration;
		logCascade({
			phase: "reverse_deps_cache",
			filePath,
			durationMs: Date.now() - startedAt,
			metadata: {
				action: "reused_unchanged",
				savedToSnapshot: cached.savedToSnapshot,
				importsFileCount: Object.keys(cached.index.imports).length,
				importedByFileCount: Object.keys(cached.index.importedBy).length,
			},
		});
		return cached.index;
	}

	const patched = cached && importChanges && importsChanged;
	const index = patched
		? patchReverseDependencyIndex(cached.index, importChanges)
		: buildReverseDependencyIndexFromGraph({ cwd, graph });
	// A skipped graph knows no imports, and saving its empty index would parse
	// the whole stored snapshot on every edit.
	const savedToSnapshot =
		(patched || graphBuildMode !== "skipped") &&
		writeReverseDependencyIndexToSnapshot({ cwd, index, dbg });
	setReverseDepsEntry(
		workspaceKey,
		{ index, savedToSnapshot, generation: graph.buildGeneration },
		false,
	);
	logCascade({
		phase: "reverse_deps_cache",
		filePath,
		durationMs: Date.now() - startedAt,
		metadata: patched
			? {
					action: "patched_import_changes",
					changedFileCount: importChanges.length,
					savedToSnapshot,
				}
			: {
					action: "refresh_from_review_graph",
					savedToSnapshot,
					importsFileCount: Object.keys(index.imports).length,
					importedByFileCount: Object.keys(index.importedBy).length,
					importEdgeCount: Object.values(index.imports).reduce(
						(total, imports) => total + imports.length,
						0,
					),
				},
	});
	return index;
}

/**
 * Keep every entry warm but leave no idle handle behind a one-shot cascade.
 * Today no production path arms one (`reverseDepsFor` never does), so only a
 * seeded entry has a timer to clear.
 */
export function releaseReverseDepsIdleTimers(): void {
	for (const entry of reverseDepsIndexCache.values()) clearIdleTimer(entry);
}

/** Test-reset hook — mirrors clearReviewGraphWorkspaceCache's scope. */
export function clearReverseDepsIndexCache(): void {
	for (const key of reverseDepsIndexCache.keys()) deleteReverseDepsEntry(key);
}

/** Test-only visibility for Tier-2 eviction/recovery tests. */
export function _getReverseDepsIndexCacheKeysForTests(): string[] {
	return [...reverseDepsIndexCache.entries()]
		.sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)
		.map(([key]) => key);
}

/** Test-only seed that still exercises the production timer/cap seam. */
export function _seedReverseDepsIndexCacheForTests(
	key: string,
	index: ReverseDependencyIndex,
	generation?: number,
): void {
	setReverseDepsEntry(key, { index, savedToSnapshot: false, generation }, true);
}
