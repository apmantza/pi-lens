/**
 * Source File Filter — Deduplicates source files by detecting build artifacts.
 *
 * Problem: When scanning a codebase, we encounter both source files and their
 * compiled/transpiled outputs (TypeScript → JavaScript, Vue → JavaScript, etc.).
 * Scanning both wastes time and produces duplicate findings.
 *
 * Solution: For each file, check if a "higher precedence" source sibling exists.
 * If yes, skip the file as a build artifact. If no, keep it as hand-written source.
 *
 * Supported ecosystems:
 * - TypeScript: .ts shadows .js, .tsx shadows .jsx
 * - Vue/Svelte: .vue/.svelte shadows .js
 * - CoffeeScript: .coffee shadows .js
 *
 * Files without higher-precedence siblings are kept only when they do not look
 * generated/codegen-produced (hand-written JS, Python, Go, Rust, etc.).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectIgnoreMatcher } from "./file-utils.js";
import {
	probeSourceGeneratedArtifact,
	SourceAttributeBatch,
} from "./generated-artifacts.js";
import {
	isCodeKindFile,
	KIND_EXTENSIONS,
	SPECIAL_FILENAMES,
} from "./file-kinds.js";
import { logLatency } from "./latency-logger.js";
import { normalizeEphemeralMapKey, relativeInside } from "./path-utils.js";
import { isSlowFs, SLOW_FS_REDUCED_MAX_FILES } from "./slow-fs.js";
import {
	type DirectoryListing,
	shouldRecurseIntoDir,
	walkTreeRecursiveSync,
	type WalkVisitor,
	walkTreeStackAsync,
} from "./source-walker.js";

/**
 * Per-walk memo of sibling-existence probe results (refs #191, item 1).
 *
 * `findSourceSibling` / `isBuildArtifact` probe for a "higher precedence"
 * source sibling (e.g. does `foo.ts` exist next to `foo.js`?) via
 * `fs.existsSync`. Enumerating a directory with many files of the same
 * basename family (e.g. `foo.js`, `foo.test.js`, `foo.spec.js` all probing for
 * `foo.ts`) or many files that all fail the same probe re-issues identical
 * `existsSync` calls.
 *
 * This cache is intentionally scoped to a single walk (created at the start of
 * one `collectSourceFiles`/`collectSourceFilesAsync` call and discarded when
 * it returns). A walk is a point-in-time filesystem snapshot, so caching
 * within it needs no invalidation by construction — there is no persistent,
 * module-global cache here, and none should be added: siblings can change
 * between walks, and a stale persistent cache risks silently misclassifying a
 * file (lost detection), which is exactly why issue #191 deferred a
 * persistent version. Callers that don't pass a cache get exactly today's
 * behavior (fail-safe default of "probe every time").
 *
 * Keyed via {@link normalizeEphemeralMapKey} — the cheap, syntactic-only
 * sibling of `normalizeMapKey` (no `realpathSync`) — so lookups are
 * separator/case-consistent on Windows without paying a filesystem round
 * trip just to compute the key. Using the full `normalizeMapKey` here would
 * be actively counterproductive: for a candidate sibling path that does not
 * exist (the common case), it resolves the nearest existing ancestor via its
 * own `existsSync` walk, which measured ~11x slower than the single
 * `existsSync` probe this cache exists to avoid (refs #191). This cache's
 * keys are produced by this process's own `path.join` calls within a single
 * walk, so the cheap fold is safe here — see `normalizeEphemeralMapKey`'s
 * docstring for when it is NOT safe to reuse elsewhere.
 */
export type ArtifactProbeCache = Map<string, boolean>;

/**
 * Create a fresh, empty per-walk probe cache. Callers that enumerate many
 * files (a single `collectSourceFiles`/`collectSourceFilesAsync` invocation)
 * should create one of these at the start of the walk and pass it through;
 * it must not be reused across separate walks.
 */
export function createArtifactProbeCache(): ArtifactProbeCache {
	return new Map();
}

function probeExists(
	filePath: string,
	cache?: ArtifactProbeCache,
	siblings?: DirectoryListing,
): boolean {
	// Only a miss in the walk's own listing short-circuits (#1979); a hit still
	// asks the filesystem, which keeps its exact verdict.
	const exists = (): boolean =>
		(!siblings || siblings.mayContain(filePath)) && fs.existsSync(filePath);
	if (!cache) return exists();
	const key = normalizeEphemeralMapKey(filePath);
	const cached = cache.get(key);
	if (cached !== undefined) return cached;
	const result = exists();
	cache.set(key, result);
	return result;
}

/**
 * Mapping of file extension to the extensions it shadows (build artifacts).
 * Order matters: first entry has highest precedence.
 */
export const SOURCE_PRECEDENCE: Record<string, string[]> = {
	".ts": [".js", ".jsx", ".mjs", ".cjs"],
	".tsx": [".jsx", ".js", ".mjs", ".cjs"],
	".mts": [".mjs", ".js", ".jsx", ".cjs"],
	".cts": [".cjs", ".js", ".jsx", ".mjs"],
	".vue": [".js", ".mjs"],
	".svelte": [".js", ".mjs"],
	".coffee": [".js"],
};

/**
 * Return source-twin candidates in the policy order for a compiled path.
 * This is the pure counterpart to {@link findSourceSibling}: callers that
 * already have a complete file identity set must not probe the filesystem or
 * reimplement the extension matrix.
 */
export function sourceTwinCandidates(filePath: string): string[] {
	const ext = path.extname(filePath).toLowerCase();
	const stem = filePath.slice(0, filePath.length - ext.length);
	const sourceExts =
		ext === ".mjs"
			? [".mts", ".ts", ".tsx", ".cts"]
			: ext === ".cjs"
				? [".cts", ".ts", ".tsx", ".mts"]
				: ext === ".jsx"
					? // Deliberately retain the broad fallback: a .jsx next to a .ts
						// is treated as a build artifact even without a .tsx sibling.
						[".tsx", ".ts", ".mts", ".cts"]
					: ext === ".js"
						? [".ts", ".tsx", ".mts", ".cts"]
						: [];
	return sourceExts.map((sourceExt) => `${stem}${sourceExt}`);
}

/**
 * Every extension belonging to a supported file kind. KIND_EXTENSIONS is the
 * single language-extension authority; deriving here makes a newly registered
 * kind project-scannable without a second hand-maintained list (#894).
 *
 * SOURCE_PRECEDENCE contributes `.coffee`, the one legacy shadowing source that
 * is intentionally not a supported FileKind. Generated files and declarations
 * are narrowed by generated-artifacts.ts after this extension gate.
 */
export const ALL_SCANNABLE_EXTENSIONS = [
	...new Set([
		...Object.values(KIND_EXTENSIONS).flat(),
		...Object.keys(SOURCE_PRECEDENCE),
	]),
];

/**
 * Structural safety net for the source-file walk (#250/#747 escape class).
 *
 * `maxFiles` is optional, and historically an omitted cap meant an UNBOUNDED
 * traversal — so any caller that forgot to pass one could, from a misrooted cwd
 * (e.g. one that climbed to $HOME), enumerate the entire home tree before it
 * ever decided to bail. This finite default caps that walk regardless of what
 * the caller asked for: no caller can trigger an unbounded collection just by
 * omitting `maxFiles`. Deliberately generous — real projects are far under it,
 * so it never trims a legitimate scan; it only exists to bound the pathological
 * misrooted case. A caller that genuinely needs more must pass an explicit
 * larger `maxFiles`.
 */
export const DEFAULT_MAX_SOURCE_FILES = 20000;

/**
 * Entry-visit budget for the collect walks (#760, the #758 escape class).
 *
 * `maxFiles` caps results FOUND, not entries VISITED — so a mixed tree with
 * few source files but a huge pile of non-source files (reporter's case: ~300
 * scripts among ~84k game-mod data files) never trips it and still gets a
 * full-tree walk, dominated by one `ignoreMatcher.isIgnored()` call per entry.
 * This budget counts every directory entry the walk touches — including
 * ignored/skipped ones, because the per-entry ignore probe IS the dominant
 * cost — and stops the walk when exhausted, returning the best-effort list
 * collected so far.
 *
 * 200k is deliberately generous: at the ~25µs/entry ignore-probe cost that
 * motivated #758 it bounds the worst case to a few seconds instead of an
 * unbounded multi-minute walk over a misrooted ($HOME-scale) or
 * data-dominated tree, while staying an order of magnitude above any healthy
 * project's entry count — so real repos never see a truncated list. Callers
 * that need a tighter bound pass `maxScanEntries` explicitly.
 *
 * #776 note: deliberately NOT derived from `project-scale.ts`'s
 * `maxProjectFiles` knob, unlike the five file-count budgets it unifies. This
 * is a directory-ENTRIES-visited safety valve, not a source-files-kept
 * budget — the two units don't scale together (a repo with a huge
 * non-source data/asset tree needs a much larger entries budget than its
 * file count would suggest), so coupling them risks changing behavior on
 * exactly the pathological-tree shapes this ceiling protects. See
 * `project-scale.ts`'s file header for the full rationale.
 */
export const DEFAULT_MAX_SCAN_ENTRIES = 200_000;

export interface SourceCollectionOptions {
	/** Additional directory names to exclude (merged with defaults) */
	excludeDirs?: string[];
	/** File extensions to consider (defaults to ALL_SCANNABLE_EXTENSIONS) */
	extensions?: string[];
	/** Whether to follow symlinks (default: false) */
	followSymlinks?: boolean;
	/**
	 * Also keep a file whose kind comes from its NAME rather than its extension
	 * (`Jenkinsfile`, `build.gradle`, `Dockerfile`, `Makefile`, ...: the names
	 * `SPECIAL_FILENAMES` classifies), after the same ignore, build-artifact and
	 * generated checks as an extension match (default: false, #5273).
	 *
	 * Opt-in because the other walk consumers key their analyzers on the
	 * extension (review graph, project diagnostics, language profile, TODO
	 * baseline) and have no parser or fact provider for these names; only the
	 * word index, which is lexical, takes them.
	 */
	includeNamedFiles?: boolean;
	/** Keep generated/codegen files instead of filtering them (default: false) */
	includeGenerated?: boolean;
	/**
	 * Keep a compiled file that has a source twin (`a.mjs` beside `a.mts`), for
	 * a caller whose tool reads the compiled one (default: false).
	 */
	includeBuildArtifacts?: boolean;
	/** Keep declaration stubs such as .d.ts (default: false) */
	includeDeclarationFiles?: boolean;
	/** Inspect a small header prefix for generated-code banners (default: true) */
	inspectGeneratedHeaders?: boolean;
	/**
	 * The caller's own keep rule, asked last, for a file every other check
	 * kept. A rejected file is not returned and does not count toward
	 * `maxFiles`, so the cap counts what the caller will use (#6620). It runs
	 * inside the walk, so it must stay cheap: the async walk yields only
	 * between entries. `maxScanEntries` still bounds the walk.
	 */
	includeFile?: (filePath: string) => boolean;
	/**
	 * Hard cap on the number of source files collected. When set, the walk stops
	 * as soon as this many files are kept — so an over-broad root (e.g. one that
	 * climbed to $HOME) can't enumerate the whole tree before a caller decides to
	 * bail on count. Callers that only need "are there more than N?" should pass
	 * `N + 1`. Unset = {@link DEFAULT_MAX_SOURCE_FILES} (a finite structural cap,
	 * never unbounded). Refs #250/#747.
	 */
	maxFiles?: number;
	/**
	 * Budget on directory entries VISITED (including ignored/skipped ones) —
	 * independent of the `maxFiles` results cap, exactly as in #758: `maxFiles`
	 * bounds what the walk keeps, this bounds the work it does to find it. When
	 * exhausted the walk stops and returns the files collected so far. Unset =
	 * {@link DEFAULT_MAX_SCAN_ENTRIES} (finite, never unbounded). Named
	 * consistently with startup-scan's entry budget. Refs #760.
	 */
	maxScanEntries?: number;
	/** Test-only traversal counter; called once for each directory entry visited. */
	onEntryVisited?: () => void;
	/**
	 * Give CODE_KINDS files priority within the `maxFiles` cap (#894 review).
	 * With broadened enumeration, a walk-order pile of data/doc files
	 * (json/yaml/markdown/…) ahead of the code dirs could exhaust `maxFiles`
	 * and evict real source files from a capped collection entirely (e.g. the
	 * word index). When set, the walk keeps filling until `maxFiles` CODE
	 * files are found (non-code files are buffered up to the remaining
	 * budget), and the returned list is code files first, then non-code files
	 * up to `maxFiles` total. Total work stays bounded by `maxScanEntries`
	 * exactly as before. Default false — unprioritized walk order.
	 */
	prioritizeCodeKinds?: boolean;
}

/**
 * Kept-files accumulator shared by the sync/async collectors, so the
 * `prioritizeCodeKinds` policy (#894 review) lives in one place. In the
 * default mode it is a plain array with the pre-existing `maxFiles` stop
 * check; in prioritized mode code-kind files alone satisfy the cap and
 * non-code files only fill whatever budget the code files leave unused.
 */
function createKeptFilesAccumulator(
	maxFiles: number,
	prioritizeCodeKinds: boolean,
): {
	push(file: string): void;
	isFull(): boolean;
	remaining(): number;
	list(): string[];
} {
	if (!prioritizeCodeKinds) {
		const files: string[] = [];
		const remaining = () => Math.max(0, maxFiles - files.length);
		return {
			push(file) {
				if (remaining() > 0) files.push(file);
			},
			isFull: () => remaining() === 0,
			remaining,
			list: () => files,
		};
	}
	const codeFiles: string[] = [];
	const otherFiles: string[] = [];
	const remaining = () => Math.max(0, maxFiles - codeFiles.length);
	return {
		push(file) {
			if (isCodeKindFile(file)) {
				if (remaining() > 0) codeFiles.push(file);
			} else if (otherFiles.length < maxFiles) otherFiles.push(file);
		},
		isFull: () => remaining() === 0,
		remaining,
		list: () => [...codeFiles, ...otherFiles].slice(0, maxFiles),
	};
}

/**
 * Result of a budget-aware collect walk (#760). `files` is the same list the
 * plain collectors return; `entryBudgetExceeded` is true when the walk stopped
 * because it visited `maxScanEntries` directory entries — the list is then a
 * truncated best-effort view of the tree, not a complete enumeration.
 */
export interface SourceCollectionResult {
	files: string[];
	entryBudgetExceeded: boolean;
	/**
	 * A directory could not be read, so `files` proves nothing about what is
	 * absent (#6772).
	 */
	directoryUnreadable?: true;
	/**
	 * Observability counters for #1107 (phase 1 — counting only, no behavior
	 * change; the content-probe escape hatch for name-only matches is phase 2).
	 * Both are additive/optional so existing manual `SourceCollectionResult`
	 * literals (e.g. the caller-supplied-`files` branch in
	 * `project-diagnostics/scanner.ts`, which never walks) keep compiling
	 * unchanged — `undefined` there correctly means "no walk happened, so
	 * nothing was counted," not "zero skips."
	 *
	 * `generatedOrArtifactSkips`: files a directory entry classified out via
	 * `shouldSkipGeneratedOrArtifact` — the generated/artifact NAME heuristics
	 * (`isGeneratedOrArtifact`'s path patterns + lockfile names + declaration
	 * files) plus, when enabled, the generated-header content probe.
	 *
	 * `buildArtifactSkips`: files classified out via `isBuildArtifact` — the
	 * sibling-source probe (`findSourceSibling`/`ArtifactProbeCache`) deciding a
	 * compiled output has a higher-precedence hand-written source twin.
	 *
	 * These are separate from (and do not include) extension-filter skips
	 * (`!extensions.has(ext)`) or ignore-matcher skips
	 * (`ignoreMatcher.isIgnored`) in `classifyEntry` — those are policy/config
	 * driven, not name/content heuristics, and are not part of the #1107
	 * invisible-coverage-hole class.
	 *
	 * `generatedDirSkips` (#1107 phase 2): whole DIRECTORIES pruned by
	 * `shouldRecurseIntoDir`'s `isGeneratedArtifactDirectoryName` branch
	 * (`generated/`, `codegen/`, `__generated__/`, …) — one count per
	 * directory pruned, NOT per file inside it. The directory's contents are
	 * never enumerated (that is the entire point of pruning at the directory
	 * level instead of walking in and skipping each file), so a per-file count
	 * is not obtainable without defeating the optimization; a caller that
	 * needs to know "how many real files might be hiding in there" cannot get
	 * that number from this counter and must inspect the directory directly.
	 *
	 * `generatedNameOverrides` (#1107 phase 2): files that MATCHED a
	 * generated-artifact NAME pattern but were KEPT anyway because the
	 * content-probe escape hatch (`classifyGeneratedOrArtifactDetailed`'s
	 * `"override"` verdict) found no corroborating evidence — no source
	 * sibling (checked upstream via `isBuildArtifact`) and no generated-code
	 * header in the first 4 KB. Counted so the heuristic's RESCUES are as
	 * observable as its skips: a large `generatedNameOverrides` on one repo
	 * signals its naming conventions collide with the generated-file regexes
	 * often enough to be worth a closer look, same motivation as the skip
	 * counters above.
	 *
	 * `generatedNameOnlySkips` (#1107 phase 2, review round 2): a SUBSET of
	 * `generatedOrArtifactSkips` — the files within it whose `"generated"`
	 * verdict came from `GeneratedArtifactEvidence: "name-only"` (a WEAK name
	 * match trusted with NO corroborating evidence check at all, because the
	 * caller opted out of the header probe). This is the residual "at risk"
	 * bucket the escape hatch could not evaluate. It deliberately EXCLUDES
	 * lockfiles, declaration files, minified/bundle/chunk output, and
	 * generated-dir-segment matches (all `"strong"` evidence — expected on
	 * every real repo, e.g. `package-lock.json`) and header/content-CONFIRMED
	 * matches (`"content"` evidence — the escape hatch checked and confirmed
	 * it). A tool-facing "N excluded by generated-name heuristics" notice
	 * must key off THIS counter, not `generatedOrArtifactSkips` — the raw
	 * total fires on virtually every repo (any lockfile alone trips it)
	 * forever, drowning the signal on day one.
	 */
	generatedOrArtifactSkips?: number;
	buildArtifactSkips?: number;
	generatedDirSkips?: number;
	generatedNameOverrides?: number;
	generatedNameOnlySkips?: number;
	/**
	 * Files classified generated ONLY by the repository's
	 * `linguist-generated` attribute (#6647). They leave `files`, while the
	 * project scan runs secret checks over them; absent when none.
	 */
	attributeGeneratedFiles?: string[];
	/**
	 * True when attribute-generated secret files were left out of the one
	 * `maxFiles` budget (ordinary files take their slots first) (#6647 CR8b).
	 */
	attributeGeneratedFilesTruncated?: boolean;
	/**
	 * Directory entries the walk touched (#1979), ignored and skipped ones
	 * included: the unit the entry budget counts. With the walk's wall time it
	 * separates a cold filesystem (many ms per entry) from a big tree.
	 */
	entriesVisited?: number;
}

/**
 * Mutable per-walk skip counters (#1107). Shared verbatim by the sync and
 * async collectors, exactly like {@link EntryBudget} — created once at the
 * start of a walk, threaded through `classifyEntry` by closure, and folded
 * into the returned {@link SourceCollectionResult} plus a rollup log line
 * when nonzero.
 */
interface SourceWalkSkipCounters {
	generatedOrArtifactSkips: number;
	buildArtifactSkips: number;
	generatedDirSkips: number;
	generatedNameOverrides: number;
	generatedNameOnlySkips: number;
}

function createSourceWalkSkipCounters(): SourceWalkSkipCounters {
	return {
		generatedOrArtifactSkips: 0,
		buildArtifactSkips: 0,
		generatedDirSkips: 0,
		generatedNameOverrides: 0,
		generatedNameOnlySkips: 0,
	};
}

/**
 * Log a one-line rollup for a walk's skip counters through the existing
 * latency/scan logging channel (`logLatency`, ndjson `latency.log`) — mirrors
 * how `getGraphSourceFiles` logs `review_graph_source_walk_entry_budget`.
 * Silent (no log line) when both counters are zero, so a healthy walk with no
 * name/artifact-probe skips produces no new log noise.
 *
 * Logged once per walk call, at the walk layer itself
 * (`collectSourceFilesWithBudget`/`collectSourceFilesWithBudgetAsync`) rather
 * than at each of its several consumers (review-graph builder, project-
 * diagnostics scanner, word-index, …): every one of those consumers funnels
 * through these two functions (directly or via the plain `collectSourceFiles`/
 * `collectSourceFilesAsync` wrappers), so logging here is a single choke point
 * that covers all of them — the smaller diff versus exporting the counters and
 * wiring a log call into each consumer separately.
 */
function logSourceWalkSkipsIfAny(
	rootDir: string,
	counters: SourceWalkSkipCounters,
): void {
	if (
		counters.generatedOrArtifactSkips === 0 &&
		counters.buildArtifactSkips === 0 &&
		counters.generatedDirSkips === 0 &&
		counters.generatedNameOverrides === 0
	) {
		return;
	}
	logLatency({
		type: "phase",
		phase: "source_walk_skip_summary",
		filePath: rootDir,
		durationMs: 0,
		metadata: {
			generatedOrArtifactSkips: counters.generatedOrArtifactSkips,
			buildArtifactSkips: counters.buildArtifactSkips,
			generatedDirSkips: counters.generatedDirSkips,
			generatedNameOverrides: counters.generatedNameOverrides,
			generatedNameOnlySkips: counters.generatedNameOnlySkips,
		},
	});
}

/**
 * Extract the basename (filename without extension) from a path.
 */
function getBasename(filePath: string): string {
	const ext = path.extname(filePath);
	return path.basename(filePath, ext);
}

/**
 * Get the directory of a file path.
 */
function getDir(filePath: string): string {
	return path.dirname(filePath);
}

/**
 * Check if a file has a higher-precedence source sibling.
 * Returns the shadowing source file path if found, null otherwise.
 */
export function findSourceSibling(
	filePath: string,
	probeCache?: ArtifactProbeCache,
	siblings?: DirectoryListing,
): string | null {
	for (const candidate of sourceTwinCandidates(filePath)) {
		if (probeExists(candidate, probeCache, siblings)) return candidate;
	}

	// Keep the legacy non-JS source policies (Vue/Svelte/CoffeeScript) on the
	// same seam without making them part of the JS/TS twin matrix above.
	const ext = path.extname(filePath).toLowerCase();
	const dir = getDir(filePath);
	const base = getBasename(filePath);
	for (const [sourceExt, shadowedExts] of Object.entries(SOURCE_PRECEDENCE)) {
		if (
			!sourceExtsForCompiledExt(sourceExt).length &&
			shadowedExts.includes(ext)
		) {
			const siblingPath = path.join(dir, base + sourceExt);
			if (probeExists(siblingPath, probeCache, siblings)) return siblingPath;
		}
	}
	return null;
}

/**
 * Check if a file is a build artifact (has a source sibling).
 *
 * @param probeCache - Optional per-walk memo (see {@link ArtifactProbeCache}).
 * Omit for the original, uncached behavior.
 * @param siblings - Optional listing of `path.dirname(filePath)` the caller
 * already read (the directory walk's own `readdir`, #1979). A twin absent from
 * it is answered without a filesystem probe; omit to probe every candidate.
 */
function sourceExtsForCompiledExt(sourceExt: string): string[] {
	return sourceExt === ".ts" ||
		sourceExt === ".tsx" ||
		sourceExt === ".mts" ||
		sourceExt === ".cts"
		? [sourceExt]
		: [];
}

export function isBuildArtifact(
	filePath: string,
	probeCache?: ArtifactProbeCache,
	siblings?: DirectoryListing,
): boolean {
	return findSourceSibling(filePath, probeCache, siblings) !== null;
}

/**
 * Filter a list of files, removing build artifacts that have source siblings
 * plus likely generated/codegen artifacts.
 * Returns de-duplicated list keeping only highest-precedence source files.
 */
export function filterSourceFiles(
	filePaths: string[],
	options?: Pick<
		SourceCollectionOptions,
		"includeGenerated" | "includeDeclarationFiles" | "inspectGeneratedHeaders"
	>,
): string[] {
	const keep: string[] = [];
	// This is itself one enumeration over `filePaths`, so per-call memos and the
	// per-call attribute batch are safe by the same point-in-time-snapshot
	// reasoning as the directory walkers below (refs #191).
	const probeCache = createArtifactProbeCache();
	const attributeBatch = new SourceAttributeBatch();

	for (const filePath of filePaths) {
		if (findSourceSibling(filePath, probeCache)) continue;
		const probe = probeSourceGeneratedArtifact(
			filePath,
			options,
			attributeBatch.memo,
		);
		if ("pending" in probe) {
			attributeBatch.push(filePath, probe.pending, options);
			continue;
		}
		// Generated/codegen outputs are not hand-written source.
		if (probe.classification.verdict === "generated") continue;
		attributeBatch.pushResolved(filePath);
	}
	attributeBatch.flush({
		maxFiles: filePaths.length,
		pushKept(filePath) {
			keep.push(filePath);
		},
		counters: {
			generatedOrArtifactSkips: 0,
			generatedNameOnlySkips: 0,
			generatedNameOverrides: 0,
		},
	});
	return keep;
}

/**
 * Recursively collect all source files in a directory, excluding build artifacts
 * and likely generated/codegen artifacts.
 *
 * @param dir - Directory to scan
 * @param options - Optional configuration
 * @returns Array of absolute file paths that are source files (not artifacts)
 */
interface ResolvedCollectionConfig {
	ignoreMatcher: ReturnType<typeof getProjectIgnoreMatcher>;
	extraExcludePatterns: string[];
	extensions: Set<string>;
	maxFiles: number;
	maxScanEntries: number;
	options?: SourceCollectionOptions;
}

/**
 * Coerce a caller-supplied cap to a finite positive integer, falling back to
 * the module default — omitted / non-finite / non-positive means the FINITE
 * default, never `Infinity` (#250/#747/#760: an unbounded walk was the bug).
 */
function resolveFiniteCap(raw: number | undefined, fallback: number): number {
	return typeof raw === "number" && Number.isFinite(raw) && raw > 0
		? Math.floor(raw)
		: fallback;
}

function resolveCollectionConfig(
	rootDir: string,
	options?: SourceCollectionOptions,
	config?: { clampForSlowFsSyncWalk?: boolean },
): ResolvedCollectionConfig {
	const requestedMax = resolveFiniteCap(
		options?.maxFiles,
		DEFAULT_MAX_SOURCE_FILES,
	);
	// Slow-FS mode (#462): the sync collector can't yield to the event loop, so
	// on a measured-slow filesystem (9p/drvfs/NFS) clamp its walk to a much
	// smaller cap regardless of what the caller asked for. The async twin
	// (`collectSourceFilesAsync`) yields every N entries and keeps its normal
	// cap — callers that can go async should prefer it instead of relying on
	// this clamp.
	const maxFiles =
		config?.clampForSlowFsSyncWalk === true && isSlowFs(rootDir)
			? Math.min(requestedMax, SLOW_FS_REDUCED_MAX_FILES)
			: requestedMax;
	return {
		ignoreMatcher: getProjectIgnoreMatcher(rootDir),
		extraExcludePatterns: options?.excludeDirs ?? [],
		extensions: new Set(options?.extensions || ALL_SCANNABLE_EXTENSIONS),
		maxFiles,
		maxScanEntries: resolveFiniteCap(
			options?.maxScanEntries,
			DEFAULT_MAX_SCAN_ENTRIES,
		),
		options,
	};
}

/**
 * Decide how to handle a single directory entry. Returns the subdirectory to
 * recurse into (`recurseInto`), the source file to keep (`keepFile`), or
 * neither (skip). Shared verbatim by the sync and async collectors so they
 * produce identical results — the only difference between the two is that the
 * async variant yields to the event loop every N entries.
 */
function classifyEntry(
	entry: fs.Dirent,
	fullPath: string,
	cfg: ResolvedCollectionConfig,
	probeCache?: ArtifactProbeCache,
	skipCounters?: SourceWalkSkipCounters,
	siblings?: DirectoryListing,
	attributeBatch?: SourceAttributeBatch,
	folderPath?: string,
): { recurseInto?: string; keepFile?: string } {
	const { ignoreMatcher, extraExcludePatterns, extensions, options } = cfg;
	if (entry.isDirectory()) {
		const canRecurse = shouldRecurseIntoDir(
			entry,
			fullPath,
			{
				ignoreMatcher,
				extraExcludeDirs: extraExcludePatterns,
				skipGeneratedArtifactDirs: options?.includeGenerated !== true,
				followSymlinks: options?.followSymlinks === true,
			},
			// #1107 phase 2: counts one event per PRUNED DIRECTORY, not per file
			// inside it — see `generatedDirSkips`'s doc on `SourceCollectionResult`.
			skipCounters
				? () => {
						skipCounters.generatedDirSkips += 1;
					}
				: undefined,
		);
		if (!canRecurse) return {};
		return { recurseInto: fullPath };
	}
	if (entry.isFile()) {
		// #1974: extension gate before isIgnored — isIgnored recompiles minimatch
		// patterns per ancestor dir per call, so a large ignored-but-not-dir-
		// prunable pile (e.g. wal/*.log) should never pay that cost for files
		// the extension gate would have dropped anyway.
		const ext = path.extname(entry.name).toLowerCase();
		// #5273: a named file (`Jenkinsfile`) has no extension the set holds. The
		// name test is anchored regexes over the basename, so it stays as cheap as
		// the extension gate and still runs before isIgnored.
		if (
			!extensions.has(ext) &&
			!(
				options?.includeNamedFiles === true &&
				SPECIAL_FILENAMES.some(({ pattern }) => pattern.test(entry.name))
			)
		) {
			return {};
		}
		if (ignoreMatcher.isIgnored(fullPath, false)) return {};
		// Skip if this is a build artifact or generated/codegen output.
		// #1107: counted separately (both are observability-only — neither
		// changes what gets skipped) so an invisible coverage hole (a real
		// `src/gen.ts` silently dropped by the name heuristic) is at least
		// visible via `SourceCollectionResult` and the walk's rollup log line.
		if (
			options?.includeBuildArtifacts !== true &&
			isBuildArtifact(fullPath, probeCache, siblings)
		) {
			if (skipCounters) skipCounters.buildArtifactSkips += 1;
			return {};
		}
		// #1107 phase 2: the content-probe escape hatch can rescue a WEAK
		// name-only match ("override") instead of skipping it — see
		// `classifyGeneratedOrArtifactDetailed`'s doc for the evidence
		// order/tradeoff. `evidence` additionally distinguishes a STRONG/
		// content-CONFIRMED skip (expected, not a coverage-hole signal) from
		// the residual "name-only" skip (unconfirmed — the one bucket a
		// tool-facing notice should actually key off).
		const probe = probeSourceGeneratedArtifact(
			fullPath,
			options,
			attributeBatch?.memo,
			folderPath,
		);
		if ("pending" in probe) {
			if (!attributeBatch) return {};
			attributeBatch.push(fullPath, probe.pending, options);
			return {};
		}
		const classification = probe.classification;
		if (classification.verdict === "generated") {
			if (skipCounters) {
				skipCounters.generatedOrArtifactSkips += 1;
				if (classification.evidence === "name-only") {
					skipCounters.generatedNameOnlySkips += 1;
				}
			}
			return {};
		}
		if (classification.verdict === "override" && skipCounters) {
			skipCounters.generatedNameOverrides += 1;
		}
		if (options?.includeFile?.(fullPath) === false) return {};
		if (attributeBatch && attributeBatch.pendingCount > 0) {
			attributeBatch.pushResolved(fullPath);
			return {};
		}
		return { keepFile: fullPath };
	}
	return {};
}

/**
 * Mutable per-walk visited-entry counter (#760). Shared verbatim by the sync
 * and async collectors (like `classifyEntry`) so both charge the budget
 * identically: one tick per directory entry TOUCHED — before the entry is
 * classified, so ignored/skipped entries count too (the per-entry ignore probe
 * is the dominant cost the budget exists to bound).
 */
interface EntryBudget {
	visited: number;
	limit: number;
	exceeded: boolean;
}

function createEntryBudget(limit: number): EntryBudget {
	return { visited: 0, limit, exceeded: false };
}

/**
 * Charge one visited entry against the budget. Returns false — permanently,
 * once tripped — when the walk must stop.
 */
function chargeEntryBudget(budget: EntryBudget): boolean {
	if (budget.exceeded) return false;
	budget.visited += 1;
	if (budget.visited > budget.limit) budget.exceeded = true;
	return !budget.exceeded;
}

/**
 * Budget-aware core of {@link collectSourceFiles} (#760). Same walk, same
 * list — plus `entryBudgetExceeded` so callers can tell a complete
 * enumeration from a truncated best-effort one. The plain collector wraps
 * this, keeping the existing `string[]` return contract intact.
 */
export function collectSourceFilesWithBudget(
	dir: string,
	options?: SourceCollectionOptions,
): SourceCollectionResult {
	const rootDir = path.resolve(dir);
	const cfg = resolveCollectionConfig(rootDir, options, {
		clampForSlowFsSyncWalk: true,
	});
	const kept = createKeptFilesAccumulator(
		cfg.maxFiles,
		options?.prioritizeCodeKinds === true,
	);
	// Per-walk sibling-probe memo (refs #191, item 1). Created here, discarded
	// on return — never persisted across calls.
	const probeCache = createArtifactProbeCache();
	const budget = createEntryBudget(cfg.maxScanEntries);
	// #1107: per-walk skip counters, discarded on return like the probe cache.
	const skipCounters = createSourceWalkSkipCounters();
	const attributeBatch = new SourceAttributeBatch();
	const attributeHost = {
		maxFiles: cfg.maxFiles,
		includeFile: cfg.options?.includeFile,
		counters: skipCounters,
		pushKept(filePath: string): void {
			kept.push(filePath);
		},
	};

	// #761: immediate-descent recursion driver (result-array order preserved),
	// with both caps kept as this walker's own per-entry policy: the hard
	// `maxFiles` results cap (#250) is checked BEFORE charging the entry budget
	// (#760), and a file that reaches `maxFiles` is the last one kept — the cap
	// then trips on the following entry, matching the pre-#761 loop exactly.
	let lastSiblings: DirectoryListing | undefined;
	let lastFolder = rootDir;
	let directoryUnreadable = false;
	const onUnreadable = (): void => {
		directoryUnreadable = true;
	};
	const visit: WalkVisitor = (entry, fullPath, siblings) => {
		if (kept.isFull()) return "stop"; // hard cap (#250)
		if (!chargeEntryBudget(budget)) return "stop"; // entry budget (#760)
		const folder =
			siblings === lastSiblings
				? lastFolder
				: (lastFolder = path.dirname(fullPath));
		lastSiblings = siblings;
		const { recurseInto, keepFile } = classifyEntry(
			entry,
			fullPath,
			cfg,
			probeCache,
			skipCounters,
			siblings,
			attributeBatch,
			folder,
		);
		if (recurseInto) return "recurse";
		if (keepFile) kept.push(keepFile);
		if (
			attributeBatch.pendingCount >= 256 ||
			(attributeBatch.pendingCount >= 32 &&
				attributeBatch.pendingCount >= kept.remaining())
		) {
			attributeBatch.flush(attributeHost);
			if (kept.isFull()) return "stop";
		}
		return "skip";
	};
	walkTreeRecursiveSync(rootDir, visit, onUnreadable);
	attributeBatch.flush(attributeHost);
	const attributeResult = attributeBatch.attributeResult(
		kept.list().length,
		cfg.maxFiles,
	);
	logSourceWalkSkipsIfAny(rootDir, skipCounters);
	return {
		files: kept.list(),
		entryBudgetExceeded: budget.exceeded,
		...(directoryUnreadable ? { directoryUnreadable: true as const } : {}),
		generatedOrArtifactSkips: skipCounters.generatedOrArtifactSkips,
		buildArtifactSkips: skipCounters.buildArtifactSkips,
		generatedDirSkips: skipCounters.generatedDirSkips,
		generatedNameOverrides: skipCounters.generatedNameOverrides,
		generatedNameOnlySkips: skipCounters.generatedNameOnlySkips,
		...(attributeResult.attributeGeneratedFiles.length > 0 && {
			attributeGeneratedFiles: attributeResult.attributeGeneratedFiles,
		}),
		...(attributeResult.attributeGeneratedFilesTruncated && {
			attributeGeneratedFilesTruncated: true,
		}),
		entriesVisited: budget.visited,
	};
}

export function collectSourceFiles(
	dir: string,
	options?: SourceCollectionOptions,
): string[] {
	return collectSourceFilesWithBudget(dir, options).files;
}

/**
 * Async, chunked-yield twin of {@link collectSourceFiles}. Returns the exact
 * same file list (it shares `classifyEntry`), but yields to the event loop
 * on a monotonic time budget so a large tree never holds the loop in
 * one synchronous burst.
 *
 * Why this exists: on a ~2k-file project the synchronous `collectSourceFiles`
 * blocks the loop for ~1.5s on a cold scan (≈70% of that is the per-file
 * generated-header read inside `shouldSkipGeneratedOrArtifact`). When that runs
 * on a hook tick — even a deferred background one — pi's TUI input stalls for
 * the whole burst. Background / deferred callers should prefer this variant;
 * the sync version is kept for synchronous call sites and tests.
 */
export async function collectSourceFilesAsync(
	dir: string,
	options?: SourceCollectionOptions & { budgetMs?: number },
): Promise<string[]> {
	return (await collectSourceFilesWithBudgetAsync(dir, options)).files;
}

/**
 * Budget-aware core of {@link collectSourceFilesAsync} (#760) — the async twin
 * of {@link collectSourceFilesWithBudget}, with the same
 * `entryBudgetExceeded` contract.
 */
export async function collectSourceFilesWithBudgetAsync(
	dir: string,
	options?: SourceCollectionOptions & { budgetMs?: number },
): Promise<SourceCollectionResult> {
	const rootDir = path.resolve(dir);
	const cfg = resolveCollectionConfig(rootDir, options);
	const kept = createKeptFilesAccumulator(
		cfg.maxFiles,
		options?.prioritizeCodeKinds === true,
	);
	// Per-walk sibling-probe memo (refs #191, item 1). A single async walk is
	// still one point-in-time snapshot despite yielding between chunks, so
	// caching across the whole call remains invalidation-free.
	const probeCache = createArtifactProbeCache();
	const budget = createEntryBudget(cfg.maxScanEntries);
	// #1107: per-walk skip counters, discarded on return like the probe cache.
	const skipCounters = createSourceWalkSkipCounters();
	const attributeBatch = new SourceAttributeBatch();
	const attributeHost = {
		maxFiles: cfg.maxFiles,
		includeFile: cfg.options?.includeFile,
		counters: skipCounters,
		pushKept(filePath: string): void {
			kept.push(filePath);
		},
	};

	// #761: shared depth-first stack driver (its reverse-push mirrors the sync
	// collector's left-to-right recursion). The async collector charges the
	// entry budget (#760) FIRST, then checks the `maxFiles` cap immediately
	// after keeping a file — subtly different from the sync collector's ordering
	// but preserved verbatim, so both stay byte-identical to their pre-#761 form.
	let lastSiblings: DirectoryListing | undefined;
	let lastFolder = rootDir;
	let directoryUnreadable = false;
	await walkTreeStackAsync(
		rootDir,
		(entry, fullPath, siblings) => {
			options?.onEntryVisited?.();
			if (!chargeEntryBudget(budget)) return "stop"; // entry budget (#760)
			const folder =
				siblings === lastSiblings
					? lastFolder
					: (lastFolder = path.dirname(fullPath));
			lastSiblings = siblings;
			const { recurseInto, keepFile } = classifyEntry(
				entry,
				fullPath,
				cfg,
				probeCache,
				skipCounters,
				siblings,
				attributeBatch,
				folder,
			);
			if (recurseInto) return "recurse";
			if (keepFile) {
				kept.push(keepFile);
				if (kept.isFull()) return "stop"; // hard cap (#250)
			}
			if (
				attributeBatch.pendingCount >= 256 ||
				(attributeBatch.pendingCount >= 32 &&
					attributeBatch.pendingCount >= kept.remaining())
			) {
				attributeBatch.flush(attributeHost);
				if (kept.isFull()) return "stop";
			}
			return "skip";
		},
		{
			onUnreadable: () => {
				directoryUnreadable = true;
			},
			// 50 entries/chunk keeps the worst-case synchronous burst under ~40ms
			// even on a cold scan where every kept file pays the 4 KB generated-
			// header read (measured on a 2k-file fixture). Larger values regress
			// past the ~50ms event-loop budget; see PERF-AUDIT.md.
			budgetMs: Math.max(1, options?.budgetMs ?? 8),
			// #703: prime the tracked-files set once before the walk so a tracked
			// file matching a `.gitignore`/global pattern still surfaces. Fail-open
			// on no-git/spawn failure.
			beforeWalk: () => cfg.ignoreMatcher.ensureTrackedIndex(),
		},
	);
	attributeBatch.flush(attributeHost);
	const attributeResult = attributeBatch.attributeResult(
		kept.list().length,
		cfg.maxFiles,
	);

	logSourceWalkSkipsIfAny(rootDir, skipCounters);
	return {
		files: kept.list(),
		entryBudgetExceeded: budget.exceeded,
		...(directoryUnreadable ? { directoryUnreadable: true as const } : {}),
		generatedOrArtifactSkips: skipCounters.generatedOrArtifactSkips,
		buildArtifactSkips: skipCounters.buildArtifactSkips,
		generatedDirSkips: skipCounters.generatedDirSkips,
		generatedNameOverrides: skipCounters.generatedNameOverrides,
		generatedNameOnlySkips: skipCounters.generatedNameOnlySkips,
		...(attributeResult.attributeGeneratedFiles.length > 0 && {
			attributeGeneratedFiles: attributeResult.attributeGeneratedFiles,
		}),
		...(attributeResult.attributeGeneratedFilesTruncated && {
			attributeGeneratedFilesTruncated: true,
		}),
		entriesVisited: budget.visited,
	};
}

/**
 * Would a walk of `dir` with `options` keep `file`? The walk's own per-entry
 * verdict, asked of each folder on the way and then of the file (#6776). Sync:
 * the caller primes the tracked-file set (`ensureTrackedIndex`) if it must
 * match a walk on a tracked file an ignore pattern names.
 */
export function isSourceWalkFile(
	dir: string,
	file: string,
	options?: SourceCollectionOptions,
): boolean {
	const rootDir = path.resolve(dir);
	const below = relativeInside(rootDir, file);
	if (below === undefined) return false;
	const segments = below.split("/");
	const cfg = resolveCollectionConfig(rootDir, options);
	const attributeBatch = new SourceAttributeBatch();
	let parent = rootDir;
	for (const [index, name] of segments.entries()) {
		const fullPath = path.join(parent, name);
		const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
		if (!stat) return false;
		const { recurseInto, keepFile } = classifyEntry(
			// SAFETY: classifyEntry reads only `name` and the kind predicates.
			Object.assign(stat, { name }) as unknown as fs.Dirent,
			fullPath,
			cfg,
			undefined,
			undefined,
			undefined,
			attributeBatch,
			parent,
		);
		if (index === segments.length - 1 && keepFile) return true;
		if (index < segments.length - 1 && !recurseInto) return false;
		parent = fullPath;
	}
	// A file whose generated verdict waits on its git attributes.
	let kept = false;
	attributeBatch.flush({
		maxFiles: 1,
		includeFile: cfg.options?.includeFile,
		counters: createSourceWalkSkipCounters(),
		pushKept: () => {
			kept = true;
		},
	});
	return kept;
}

/**
 * Get statistics about source file filtering for debugging/monitoring.
 */
export function getFilterStats(
	allFiles: string[],
	filteredFiles: string[],
): {
	total: number;
	kept: number;
	skipped: number;
	byType: Record<string, number>;
} {
	const skipped = allFiles.length - filteredFiles.length;
	const byType: Record<string, number> = {};

	// Count what we skipped
	for (const file of allFiles) {
		if (!filteredFiles.includes(file)) {
			const ext = path.extname(file).toLowerCase();
			byType[ext] = (byType[ext] || 0) + 1;
		}
	}

	return {
		total: allFiles.length,
		kept: filteredFiles.length,
		skipped,
		byType,
	};
}
