/**
 * Periodic memory-attribution sample (#1123 item 2, expanded on top of item 1's
 * loop_block windowing — the #1126 sizing study's "instrumentation the next
 * report should add" list is this module's requirements).
 *
 * The #1126 sizing study diagnosed a 1.37 GB instance from code + serialized
 * artifacts alone, because nothing recorded a per-subsystem trajectory over
 * time — the same detection-without-attribution gap loop_block had before
 * #1122/#1125. This module answers "what is resident right now, broken down
 * by subsystem" as a single ndjson `memory_sample` `latency.log` line, emitted
 * every `MEMORY_SAMPLE_TURN_INTERVAL` turns (cheap enough not to need finer
 * throttling).
 *
 * HARD CONSTRAINT: every field here is an O(1) `Map`/array `.size`/`.length`
 * read, or a `process.memoryUsage()` call — nothing here iterates a large
 * structure's contents, and nothing takes a heap snapshot. `PI_LENS_DEBUG_HEAP`
 * (item 4's memory sibling) is a SEPARATE, explicitly opt-in mechanism, out of
 * scope here.
 *
 * WASM linear-memory byte length gap (documented, not silently dropped): the
 * #1126 spec asked for `Module.wasmMemory.buffer.byteLength` off the
 * web-tree-sitter parser runtime. Inspecting the installed web-tree-sitter
 * 0.25.10 package (see `clients/tree-sitter-client.ts#getRuntimeStats`'s
 * docstring) confirmed that value is not reachable through any public export
 * — only through package-internal reflection or by overriding Emscripten's
 * `wasmMemory` module option with a hand-built `WebAssembly.Memory` (a
 * stability risk for an observability-only feature, given a memory-import
 * mismatch would break structural analysis entirely). `process.memoryUsage()`
 * `external - arrayBuffers` is used as the process-wide WASM proxy; observed
 * runtime growth is not reliably reflected in `arrayBuffers`.
 */

import { PerformanceObserver, constants, performance } from "node:perf_hooks";
import { getWordIndexWireBytes, type WordIndex } from "./word-index.js";
import {
	countPostingEntries,
	estimateWordIndexStoreBytes,
} from "./word-index-store.js";
import { getSharedTreeSitterClient } from "./tree-sitter-shared.js";
import {
	getReviewGraphPersistWorkerHeapStatistics,
	getReviewGraphWorkspaceCacheSnapshot,
	refreshReviewGraphPersistWorkerHeapStatistics,
} from "./review-graph/builder.js";
import {
	getProjectSnapshotPersistWorkerHeapStatistics,
	refreshProjectSnapshotPersistWorkerHeapStatistics,
} from "./project-snapshot.js";
import { getDispatchCascadeCacheStats } from "./dispatch/integration.js";
import { getLspDocumentTextRetentionSnapshot } from "./lsp/client.js";
import type { PersistWorkerHeapStatistics } from "./persist-worker-stats.js";
import { getLspIdleEvictMs } from "./lsp/client-registry.js";
import { getProcessSingleton } from "./process-singletons.js";
import { sessionCell } from "./session-scope.js";

/** Every N turns, emit one `memory_sample` latency.log line (#1123 item 2). */
export const MEMORY_SAMPLE_TURN_INTERVAL = 10;

const MAJOR_GC_KIND = constants.NODE_PERFORMANCE_GC_MAJOR;

interface SettledHeap {
	usedBytes: number | null;
	majorGcCount: number;
}

/**
 * The heap right after the process's last major GC, and how many there were.
 * One observer per process (#6749): an observer keeps its module copy alive, so
 * one per evaluation kept every copy a `/reload` replaced. Later copies read
 * the figures the first copy's observer records.
 */
const settledHeap = getProcessSingleton(
	"memory-sampler-settled-heap",
	1,
	(): SettledHeap => {
		const heap: SettledHeap = { usedBytes: null, majorGcCount: 0 };
		try {
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) {
					const detail = (
						entry as PerformanceEntry & { detail?: { kind?: number } }
					).detail;
					if (detail?.kind !== MAJOR_GC_KIND) continue;
					heap.usedBytes = process.memoryUsage().heapUsed;
					heap.majorGcCount += 1;
				}
			}).observe({ entryTypes: ["gc"] });
		} catch {
			// Embedded hosts may not expose GC performance entries.
		}
		return heap;
	},
);

/** True on turn 10, 20, 30, ... — never on turn 0 (nothing meaningful is
 *  resident yet at session start). Pure so the cadence is unit-testable
 *  without driving a real turn loop. */
export function shouldEmitMemorySample(turnIndex: number): boolean {
	return turnIndex > 0 && turnIndex % MEMORY_SAMPLE_TURN_INTERVAL === 0;
}

/**
 * Rising-edge cadence (#1999): when heapUsed grows more than
 * {@link HEAP_GROWTH_TIGHTEN_RATIO} between two sampled turns, sampling
 * tightens from every {@link MEMORY_SAMPLE_TURN_INTERVAL} turns to every turn
 * until growth stabilizes. The state below is module-scoped SESSION state —
 * reset it at every primary `session_start` via
 * {@link resetMemorySamplerCadence} (defect shape 17: a process-lifetime latch
 * holding a session-scoped signal).
 */
export const HEAP_GROWTH_TIGHTEN_RATIO = 1.2;

let _lastSampledHeapUsedBytes = 0;
let _tightenThroughTurn = 0;
/**
 * #1332: epoch ms of a session's turn end not yet matched by that session's
 * turn start. One process-global slot let a coexisting session consume
 * another's marker (AGENTS.md shape 72); #4965 keeps it in a cell on the
 * session's scope, so each session owns its own and it ends with the scope (a
 * new primary's `session_start` begins a fresh scope, so no reset clears it,
 * and a live secondary's marker is not the primary's to clear).
 */
const MEMORY_TURN_END_CELL = "memory-turn-end";

interface MemoryTurnEndCell {
	endedAt: number | undefined;
}

/** Clear the rising-edge cadence state. Called on primary session_start. */
export function resetMemorySamplerCadence(): void {
	_lastSampledHeapUsedBytes = 0;
	_tightenThroughTurn = 0;
}

/**
 * #1332: record that a session's turn ended at `now` (epoch ms). Called at
 * turn_end. `sessionKey` is the session's lookup key (`sessionLookupKey`); a
 * session with no live scope keeps no marker.
 */
export function recordMemoryTurnEnd(sessionKey: string, now: number): void {
	const cell = sessionCell<MemoryTurnEndCell>(
		sessionKey,
		MEMORY_TURN_END_CELL,
		() => ({ endedAt: undefined }),
	);
	if (cell) cell.endedAt = now;
}

/**
 * #1332 (post-idle heap reading): called once per turn start. Returns the idle
 * gap in ms when the turn start is the session's first after its own turn end
 * and that gap is strictly greater than `windowMs` (the TS idle-evict window),
 * otherwise null. Consumes only that session's pending turn end, so at most one
 * idle sample is taken per idle period, however many turns start after it, and
 * another session's turn never reads it.
 */
export function takeMemoryIdleGapMs(
	sessionKey: string,
	now: number,
	windowMs: number = getLspIdleEvictMs(),
): number | null {
	const cell = sessionCell<MemoryTurnEndCell>(sessionKey, MEMORY_TURN_END_CELL);
	const endedAt = cell?.endedAt;
	if (cell) cell.endedAt = undefined;
	if (endedAt === undefined) return null;
	const gap = now - endedAt;
	return gap > windowMs ? gap : null;
}

/** PURE: >20% heap growth between two sampled readings warrants tightening. */
export function isRapidHeapGrowth(
	previousHeapUsedBytes: number,
	currentHeapUsedBytes: number,
): boolean {
	return (
		previousHeapUsedBytes > 0 &&
		currentHeapUsedBytes > previousHeapUsedBytes * HEAP_GROWTH_TIGHTEN_RATIO
	);
}

/** Record the heap reading of a sample just emitted at `turnIndex`. A rapid
 *  growth edge extends the tightened window through the NEXT turn; each
 *  subsequent still-growing sample (including one taken inside an already
 *  tightened window) extends it again, so the window naturally expires once
 *  growth stabilizes. Monotonic max so an out-of-order turn can never shrink
 *  the window. O(1). */
export function recordMemorySampleOutcome(
	heapUsedBytes: number,
	turnIndex: number,
): void {
	if (isRapidHeapGrowth(_lastSampledHeapUsedBytes, heapUsedBytes)) {
		_tightenThroughTurn = Math.max(_tightenThroughTurn, turnIndex + 1);
	}
	_lastSampledHeapUsedBytes = heapUsedBytes;
}

/** Adaptive gate used by turn_end: base every-10 cadence OR an open tightened
 *  window. Pure w.r.t. its argument; the window itself is session state owned
 *  by {@link recordMemorySampleOutcome}. */
export function shouldEmitMemorySampleAdaptive(turnIndex: number): boolean {
	if (turnIndex <= 0) return false;
	return (
		turnIndex % MEMORY_SAMPLE_TURN_INTERVAL === 0 ||
		turnIndex <= _tightenThroughTurn
	);
}

export interface MemoryProcessUsage {
	rssBytes: number;
	heapUsedBytes: number;
	heapTotalBytes: number;
	externalBytes: number;
	arrayBuffersBytes: number;
	/** Heap used after the most recent major GC performance entry, or null before one. */
	heapSettledBytes: number | null;
	/** Number of major GC entries represented by heapSettledBytes. */
	heapSettledMajorGcCount: number;
	/** External memory excluding ArrayBuffer-backed memory (WASM proxy). */
	externalNonBufferBytes: number;
	/** OS high-water mark (#1999): `process.resourceUsage().maxRSS` × 1024.
	 *  On Windows libuv backs BOTH this and `rssBytes` with the same
	 *  `GetProcessMemoryInfo()` call — rss reads `WorkingSetSize` (current),
	 *  maxRSS reads `PeakWorkingSetSize` (high-water) — see libuv
	 *  src/win/util.c `uv_resident_set_memory`. So `rss` IS the OS current
	 *  working set at sample time (tasklist's "Mem Usage" column); there is no
	 *  second live counter to cross-check it against, hence no separate OS call
	 *  here. The #1999 "327MB sample vs 1767MB tasklist" gap is TEMPORAL, not
	 *  counter divergence: the sampler fired at an idle/trimmed moment while
	 *  tasklist observed a peak. `peakWorkingSetBytes` makes that distinguishable
	 *  from logs alone: rss ≪ peak ⇒ samples are catching valleys, not missing
	 *  growth. `null` when the reading is unavailable. */
	peakWorkingSetBytes: number | null;
}

/** PURE: reshape Node's `process.memoryUsage()` (+ optional
 *  `process.resourceUsage()`) into this module's field names — testable
 *  without touching the real process. */
export function toMemoryProcessUsage(
	mem: NodeJS.MemoryUsage,
	resourceUsage?: Partial<NodeJS.ResourceUsage>,
): MemoryProcessUsage {
	const maxKb = resourceUsage?.maxRSS;
	return {
		rssBytes: mem.rss,
		heapUsedBytes: mem.heapUsed,
		heapTotalBytes: mem.heapTotal,
		externalBytes: mem.external,
		arrayBuffersBytes: mem.arrayBuffers,
		heapSettledBytes: settledHeap.usedBytes,
		heapSettledMajorGcCount: settledHeap.majorGcCount,
		externalNonBufferBytes: Math.max(0, mem.external - mem.arrayBuffers),
		peakWorkingSetBytes:
			typeof maxKb === "number" && Number.isFinite(maxKb) && maxKb > 0
				? maxKb * 1024
				: null,
	};
}

export interface MemorySampleSubsystems {
	lsp: {
		clients: number;
		/** #2130: distinct project roots the live clients span. See
		 *  `getLspDocumentTextRetentionSnapshot` for why a bare client count
		 *  cannot be reconciled against `instances.json` without this. */
		clientRoots: number;
		incrementalTextEntries: number;
		incrementalTextBytes: number;
	};
	reviewGraph: {
		cacheEntries: number;
		totalNodes: number;
		totalEdges: number;
		residentBytes: number;
	};
	/** `null` when no word index has been built yet this session. */
	wordIndex: {
		docs: number;
		fileTable: number;
		/** Distinct token count. Breadth, NOT memory — see `residentBytes`. */
		postings: number;
		/**
		 * Total posting entries across every token (#2069). #1999 read
		 * `postings` as this number and under-counted the subsystem by a factor
		 * of sixty; both are reported now so the two can never be confused.
		 */
		postingEntries: number;
		/** Estimated resident bytes of the index’s packed stores (#2069). */
		residentBytes: number;
		forwardEntries: number;
		/** UTF-8 bytes of the index's JSON as last persisted; null until the
		 *  current serialized form has been persisted (#4129). */
		wireBytes: number | null;
	} | null;
	/** `null` when the shared tree-sitter client hasn't been created yet
	 *  (WASM runtime never touched this session) or has aborted. */
	treeSitter: {
		languagesLoaded: number;
		parsersLoaded: number;
		queryCacheSize: number;
		queryBatchCacheSize: number;
		treeCacheSize: number;
		treeCacheMaxSize: number;
		treeCacheTotalBytes: number;
	} | null;
	persistWorkers: {
		reviewGraph: PersistWorkerHeapStatistics | null;
		projectSnapshot: PersistWorkerHeapStatistics | null;
	};
	dispatchCaches: {
		/** #4487: entries in the pending cascade neighbour-error record
		 *  (clients/cascade-format.ts), capped at 256. */
		pendingNeighborCount: number;
		/** Dispatch `FactStore`'s `sessionFacts` entry count — fixed vocabulary
		 *  plus the bounded per-file map (#2282). */
		sessionFactEntries: number;
		/** Measured retained bytes of both, see `estimateDispatchCacheBytes`. */
		estimatedBytes: number;
	};
}

/** Session-age ridealong (#1999): lets growth-vs-age curves be plotted from
 *  latency.log alone. */
export interface MemorySampleSessionContext {
	sessionAgeMs: number;
	sessionStartedAt: number;
	turnCount: number;
	/**
	 * #2130: the project root this sample belongs to — the registered primary
	 * session's root (`getActivePrimaryRoot`, `clients/session-lifecycle.ts`).
	 *
	 * `turnIndex` is per-runtime and restarts at 0 on every session reset, so a
	 * multi-root host emitted `turnIndex: 10` twice with nothing to tell the two
	 * apart. This field is that discriminator. `undefined` when no primary has
	 * registered a root yet (an early sample, or a host that never ran
	 * session_start) — never guessed from `process.cwd()`, which is what made
	 * the pre-fix `sameCwd` field read `true` for every record.
	 */
	root?: string;
}

export interface MemorySample {
	process: MemoryProcessUsage;
	subsystems: MemorySampleSubsystems;
	/** Measured wall-clock cost of assembling this record, in milliseconds. */
	samplerDurationMs: number;
	/** Present only when the caller supplies session context. */
	session?: MemorySampleSessionContext;
}

/**
 * Live O(1)/O(bounded-cache-size) subsystem counters. Impure (reads
 * process-global singletons) but every individual read is a `.size`/`.length`
 * access — see the module docstring's hard constraint.
 */
/** Byte attribution for `dispatchCaches`, from measured per-entry costs: seven
 *  isolated-store runs of 256 entries put a pending neighbour entry holding
 *  two errors at 613-679 bytes (#4487, `PENDING_NEIGHBOR_BYTES`), and #2282
 *  measured a 500-file batch's 1,000 session-fact entries at 439,560 bytes
 *  (~440 each). O(1) — the key and Map bookkeeping are included. */
export function estimateDispatchCacheBytes(stats: {
	pendingNeighborCount: number;
	sessionFactEntries: number;
}): number {
	return (
		stats.pendingNeighborCount * PENDING_NEIGHBOR_BYTES +
		stats.sessionFactEntries * 440
	);
}

const PENDING_NEIGHBOR_BYTES = 615;

export function collectMemorySampleSubsystems(
	wordIndex: WordIndex | null,
): MemorySampleSubsystems {
	void refreshReviewGraphPersistWorkerHeapStatistics();
	void refreshProjectSnapshotPersistWorkerHeapStatistics();
	const reviewGraph = getReviewGraphWorkspaceCacheSnapshot();
	const reviewGraphWorker = getReviewGraphPersistWorkerHeapStatistics();
	const projectSnapshotWorker = getProjectSnapshotPersistWorkerHeapStatistics();

	const treeSitterClient = getSharedTreeSitterClient();
	const treeSitter = treeSitterClient
		? (() => {
				const runtimeStats = treeSitterClient.getRuntimeStats();
				const cacheStats = treeSitterClient.getParseCacheStats();
				return {
					...runtimeStats,
					treeCacheSize: cacheStats.size,
					treeCacheMaxSize: cacheStats.maxSize,
					treeCacheTotalBytes: cacheStats.totalBytes,
				};
			})()
		: null;

	const dispatchCaches = getDispatchCascadeCacheStats();

	return {
		lsp: (() => {
			const retention = getLspDocumentTextRetentionSnapshot();
			return {
				clients: retention.clients,
				clientRoots: retention.roots,
				incrementalTextEntries: retention.entries,
				incrementalTextBytes: retention.bytes,
			};
		})(),
		reviewGraph,
		persistWorkers: {
			reviewGraph: reviewGraphWorker,
			projectSnapshot: projectSnapshotWorker,
		},
		wordIndex: wordIndex
			? {
					docs: wordIndex.docLengths.size,
					fileTable: wordIndex.fileTable.size,
					postings: wordIndex.postings.size,
					// O(distinct tokens), reading only `.length`/`.byteLength` per
					// list — no posting ELEMENT is touched, so this stays inside the
					// module docstring’s bounded-read constraint.
					postingEntries: countPostingEntries(wordIndex),
					residentBytes: estimateWordIndexStoreBytes(wordIndex),
					forwardEntries: wordIndex.forward?.size ?? 0,
					wireBytes: getWordIndexWireBytes(wordIndex),
				}
			: null,
		treeSitter,
		dispatchCaches: {
			...dispatchCaches,
			estimatedBytes: estimateDispatchCacheBytes(dispatchCaches),
		},
	};
}

/** Assemble one full sample. `mem` is injectable for tests; defaults to a
 *  live `process.memoryUsage()` read. `resourceUsage` (peak working set) and
 *  `session` are optional ridealongs (#1999); when `resourceUsage` is omitted
 *  a live `process.resourceUsage()` read supplies the peak. */
export function buildMemorySample(
	wordIndex: WordIndex | null,
	mem: NodeJS.MemoryUsage = process.memoryUsage(),
	resourceUsage?: Partial<NodeJS.ResourceUsage>,
	session?: MemorySampleSessionContext,
): MemorySample {
	const startedAt = performance.now();
	let resolvedResourceUsage = resourceUsage;
	if (!resolvedResourceUsage) {
		try {
			resolvedResourceUsage = process.resourceUsage();
		} catch {
			resolvedResourceUsage = undefined;
		}
	}
	const sample = {
		process: toMemoryProcessUsage(mem, resolvedResourceUsage),
		subsystems: collectMemorySampleSubsystems(wordIndex),
		session,
	};
	return {
		...sample,
		/** Sampler work only; excludes the surrounding turn_end phase. */
		samplerDurationMs: Math.max(0, performance.now() - startedAt),
	};
}

const toMb = (bytes: number): number => Math.round(bytes / (1024 * 1024));

/**
 * PURE: one compact `/lens-health` line reusing the same sample the periodic
 * latency.log emitter builds — RSS + heap/external, plus the two subsystem
 * numbers most useful for spotting an attribution outlier at a glance: the
 * tree-sitter tree-cache byte total (the only subsystem counter here that is
 * ALREADY in bytes, so it's directly comparable to RSS) and the review-graph
 * node/edge counts (the multiple-graph-copies question #1126 called out).
 * Follows #1125's health-line style (a single summary line, no per-subsystem
 * breakdown table — that's what latency.log's `memory_sample` is for).
 */
export function formatMemoryHealthLine(sample: MemorySample): string {
	const { process: proc, subsystems } = sample;
	const treeCache = subsystems.treeSitter
		? `${toMb(subsystems.treeSitter.treeCacheTotalBytes)}MB (${subsystems.treeSitter.treeCacheSize} trees)`
		: "n/a";
	const graph = `${subsystems.reviewGraph.totalNodes}n/${subsystems.reviewGraph.totalEdges}e (${subsystems.reviewGraph.cacheEntries} cwd)`;
	// #1999: peak WS rides along when known — rss far below peak means the
	// periodic samples are catching idle valleys, not the true high-water mark.
	const peak =
		proc.peakWorkingSetBytes !== null
			? ` · peak WS ${toMb(proc.peakWorkingSetBytes)}MB`
			: "";
	return (
		`Memory: RSS ${toMb(proc.rssBytes)}MB · heap ${toMb(proc.heapUsedBytes)}/${toMb(proc.heapTotalBytes)}MB` +
		` · external ${toMb(proc.externalBytes)}MB${peak}` +
		` · tree-sitter cache ${treeCache} · review-graph ${graph}`
	);
}
