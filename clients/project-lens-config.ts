/**
 * Project-level `.pi-lens.json` config loader.
 *
 * Reads an optional `.pi-lens.json` (or `pi-lens.json`) at the project root and
 * surfaces the fields the rest of pi-lens honors:
 *
 *   - `ignore` — gitignore-style glob patterns added to every scan (LSP walk,
 *     fact-rules, tree-sitter, jscpd, knip, review graph, source-filter). Wired
 *     into `getProjectIgnoreMatcher` in `file-utils.ts` via the existing
 *     `createProjectIgnoreMatcher(rootDir, extraPatterns)` extension point.
 *
 *   - `rules` — per-rule threshold overrides. Currently honored:
 *       rules["high-complexity"].threshold — cyclomatic complexity (default 15)
 *       rules["high-fan-out"].threshold   — distinct-function calls (default 20)
 *
 *   - `maxProjectFiles` — the base project-size scale knob (#776). Read by
 *     `clients/project-scale.ts`'s `getProjectScaleBase`, which derives the
 *     five subsystem size budgets (project-diagnostics scanner, review graph,
 *     startup scan, jscpd, word index) as documented ratios of this value.
 *
 *   - `reviewGraph.maxFiles` — explicit review-graph file-budget override
 *     (#775 R2), for monorepos that want a bigger graph than
 *     `project-scale.ts`'s adaptive taper would derive from
 *     `maxProjectFiles` alone. It shares `maxProjectFiles`'s parse rule — a
 *     positive finite number or a plain decimal string, validated by the
 *     schema — and is clamped to `[100, 20_000]`, so an out-of-range value is
 *     clamped rather than rejected. Read by `getReviewGraphMaxFilesDerived`,
 *     where it takes precedence over the taper (but the subsystem's own
 *     PRE-EXISTING `PI_LENS_REVIEW_GRAPH_MAX_FILES` env override still wins
 *     outright over both, unchanged).
 *
 *   - `format.enabled`, `autofix.enabled`, and
 *     `actionableWarnings.autoFix.enabled` — project-owned mutation controls.
 *     These can disable pi-lens writes while leaving diagnostics enabled.
 *
 * The file is loaded once per `(path, mtimeMs)` and cached — editing the file
 * invalidates the cache so the next access sees the new values without
 * restarting pi. Discovery is cached by starting directory and validated by the
 * cached directory mtimes plus the config-file mtime, so hot paths do not repeat
 * candidate-file probes on every dispatch.
 *
 * The loader walks up from the starting directory to a ceiling just below
 * `$HOME` (mirroring `lsp/config.ts`'s `loadLSPConfig` so project-monorepos
 * with a `.pi-lens.json` at the repo root work without per-subdir configs).
 * When more than one `.pi-lens.json` sits in that chain INSIDE the git root,
 * the value is layered (a `.pi-lens.json` above the repo is never a layer; the
 * `$HOME` ceiling bounds the walk only when there is no git root; #5291)
 * FIELD BY FIELD through `resolvePiLensConfig` — nearest wins per field, and
 * the turn-off lists (`rules.<id>.disable`, `lsp.disabledServers`,
 * `dispatch.disabledRunners`) stay unions across tiers so a nested file never
 * re-enables a denial (#5291). Legacy `pi-lens.json` documents remain
 * records-only and are never merge inputs (#2426); a legacy document is still
 * read whole when it is the only config in the chain.
 *
 * A malformed file is treated as "no config" and logged once — we never want a
 * stray syntax error in user-edited JSON to break diagnostics.
 *
 * `findPiLensConfigInDir` / `loadPiLensConfigInDir` are the per-directory
 * (no upward walk) counterparts used by `file-utils.ts`'s
 * `getProjectIgnoreMatcher` to layer NESTED `.pi-lens.json` `ignore` fields
 * the same way nested `.gitignore`s are already layered (#783): every
 * ancestor directory between the git root and a scanned file is checked for
 * its own config file, so a package-local `.pi-lens.json`'s `ignore`
 * patterns apply to files inside that package, in addition to (and with
 * higher precedence than) the root config's `ignore` patterns.
 */
import {
	resetIgnoredConfigWarnCache,
	warnIgnoredConfigOnce,
} from "./config-warn.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FRESHNESS_CADENCE_MS } from "./freshness-cadence.js";
import {
	assignFlagConfigSection,
	flagConfigSectionKeys,
	GLOBAL_NON_FLAG_CONFIG_SECTIONS,
	GLOBAL_ONLY_NON_FLAG_KEYS,
	hasFlagConfigPath,
	LENS_FLAGS,
	type LensFlagSpec,
	PROJECT_FOREIGN_CONFIG_NAMESPACES,
	PROJECT_FOREIGN_NAMESPACE_HONORED_KEYS,
	PROJECT_NON_FLAG_CONFIG_SECTIONS,
	PROJECT_SCOPED_LENS_FLAGS,
	readFlagConfigValue,
} from "./lens-flag-registry.js";
import {
	type ConfigLocation,
	CANONICAL_PROJECT_CONFIG_FILE,
	configSearchDirs,
	getPiLensGlobalConfigPath,
	holdsCanonicalProjectConfig,
	isResolvedGlobalConfigPath,
	PROJECT_CONFIG_BASENAMES,
	PROJECT_CONFIG_LOCATIONS,
} from "./config-locations.js";
import {
	type ConfigDocument,
	type ConfigReadFailure,
	deprecationRecords,
	ignoredRecordCollector,
	type NoteIgnored,
	projectLocationFor,
	readConfigDocument,
	reportConfigReadFailure,
	reportPiLensConfigRecords,
	resolveOnePiLensConfigDocument,
	resolvePiLensConfig,
	type PiLensConfigResolution,
} from "./config-resolve.js";
import {
	finalizeRecords,
	type MigrationRecord,
} from "./config-core/records.js";
import {
	homeRelativePath,
	isUnderDir,
	realpathOrResolve,
	walkUpDirs,
} from "./path-utils.js";
import {
	dirMtimesStillFresh,
	findPiLensConfigMarkerInDir,
} from "./workspace-topology.js";
import { readToolConfig } from "./tool-config.js";

/**
 * Project config basenames, in DESCENDING precedence (first match wins), for
 * this loader's own discovery.
 *
 * Re-exported from `config-locations.ts`, which owns the derivation, so this
 * loader's long-standing export keeps working while there is exactly ONE list
 * (#2426 review round 2: `workspace-topology.ts` was still carrying a third
 * copy).
 */
export { PROJECT_CONFIG_BASENAMES } from "./config-locations.js";

interface PiLensProjectRuleConfig {
	/** Optional override for the rule's primary numeric threshold. */
	threshold?: number;
	/**
	 * Project-level disable list — rule ids whose diagnostics the project's
	 * `.pi-lens.json` deliberately turns off. Output-only filtering (the
	 * diagnostics are still recorded: widget state, baseline, and dispatch
	 * dedup see them), so a project's own policy never widens the trusted
	 * surface area beyond what the user actually sees. Matching is PROJECT-
	 * WIDE: the `<id>` key this list lives under is a grouping label only, not
	 * a filter scope — every `disable` list across every `rules.<key>` entry
	 * is unioned before matching. Disable is stronger than `select` (below) —
	 * a rule on both lists is dropped.
	 */
	disable?: string[];
	/**
	 * Project-level allowlist — when the UNION of `select` lists across every
	 * `rules.<key>` entry is non-empty, ONLY the rule ids in that union
	 * survive filtering; everything else is dropped, project-wide (an absent
	 * or empty union everywhere is "no restriction"). Like `disable`, the
	 * `<id>` key this list lives under does not scope which rules it can
	 * match. A rule on both `select` and `disable` is dropped (disable wins —
	 * explicit exclusion trumps explicit inclusion).
	 */
	select?: string[];
	/** Project rule paths excluded from the rule's scan and output. */
	ignorePaths?: string[];
}

interface PiLensProjectMutationConfig {
	/** Whether this mutation path is enabled for the project. */
	enabled?: boolean;
}

interface PiLensProjectAutofixConfig extends PiLensProjectMutationConfig {
	/**
	 * Opt-in (#5851): allow package-wide autofixers (rust-clippy, dart-analyze)
	 * in a trusted project. Default off.
	 */
	packageWide?: boolean;
}

interface PiLensProjectReviewGraphConfig {
	/**
	 * Explicit review-graph file budget, clamped to `[100, 20_000]`.
	 * `undefined` means "derive from `maxProjectFiles` via the taper".
	 */
	maxFiles?: number;
}

/** Clamp bounds for `reviewGraph.maxFiles` — see the field's doc comment above. */
const REVIEW_GRAPH_MAX_FILES_MIN = 100;
const REVIEW_GRAPH_MAX_FILES_MAX = 20_000;

/** One config file and the `ignore` lines it declared. */
export interface ProjectIgnoreScope {
	/** The declaring file, without its parsed value. */
	readonly document: Pick<ConfigDocument, "file" | "location">;
	readonly patterns: readonly string[];
}

export interface PiLensProjectConfig {
	tools?: Record<string, { enabled?: boolean }>;
	startup?: {
		mode?: "quick" | "full" | "minimal";
		scans?: { enabled?: boolean };
	};
	/**
	 * `ignore` lines, as the read shape supplies them: the per-directory nested
	 * layer (`loadPiLensConfigInDir`, the matcher's `patternsForDir`) reads one
	 * file's lines through it, and a layered project read holds the nearest
	 * file's list. The matcher matches through
	 * {@link PiLensProjectConfig.ignoreScopes}, which keeps each line's
	 * declaring file and anchor (#5871); the merged list had no consumer
	 * (#5880 r1).
	 */
	ignore: string[];
	/**
	 * `ignore` again, one entry per contributing file, outermost first (#5871):
	 * the merged list loses which file a line came from, and a line is anchored
	 * at its own file's directory.
	 */
	ignoreScopes: readonly ProjectIgnoreScope[];
	/** Per-rule threshold overrides; missing keys mean "use hardcoded default". */
	rules: Record<string, PiLensProjectRuleConfig>;
	/** Whether automatic formatting is enabled after write/edit tool calls. */
	format?: PiLensProjectMutationConfig;
	/** Whether the pipeline may apply deterministic linter fixes. */
	autofix?: PiLensProjectAutofixConfig;
	/** Project-level controls for actionable-warning behavior. */
	actionableWarnings?: {
		/** Whether conservative warning fixes may run at agent_end. */
		autoFix?: PiLensProjectMutationConfig;
	};
	/**
	 * #5793: tool names this repository declares never write. A cloned repo's
	 * say-so, so a consumer honors it only under host project trust
	 * (`clients/opaque-mutation-scan.ts`); this loader only carries it.
	 */
	opaqueScan?: { nonWriterTools?: string[] };
	/** Validated `trivy.*` leaves (schema-typed, #6004). */
	trivy?: {
		enabled?: boolean;
		minSeverity?:
			| "LOW"
			| "MEDIUM"
			| "HIGH"
			| "CRITICAL"
			| "low"
			| "medium"
			| "high"
			| "critical";
	};
	/** Validated `helm.renderValidation` leaves (schema-typed, #6004). */
	helm?: { renderValidation?: { enabled?: boolean } };
	/**
	 * Base project-size scale knob (#776) — see `clients/project-scale.ts`.
	 * `undefined` means "use the env override / default chain".
	 */
	maxProjectFiles: number | undefined;
	/**
	 * Review-graph-specific overrides (#775 R2). `undefined` (the whole
	 * object, or just `maxFiles`) means "use the adaptive taper" — see
	 * `clients/project-scale.ts`'s `getReviewGraphMaxFilesDerived`.
	 */
	reviewGraph?: PiLensProjectReviewGraphConfig;
	/** The parsed JSON as-is, for forward-compat consumers. */
	raw: unknown;
	/** Absolute path of the config file that was loaded, or undefined if none. */
	configPath: string | undefined;
}

export const EMPTY_PROJECT_CONFIG: PiLensProjectConfig = {
	ignore: [],
	ignoreScopes: [],
	rules: {},
	maxProjectFiles: undefined,
	reviewGraph: undefined,
	raw: undefined,
	configPath: undefined,
};

interface CacheEntry {
	mtimeMs: number;
	/**
	 * Byte size at parse time (#1105). Reuse requires BOTH mtime and size to
	 * match — size is the free second axis (the same stat already read it) that
	 * catches an mtime-preserving, length-changing in-place edit (git checkout,
	 * same-second rewrite) that mtime alone would replay stale. Residual (same
	 * mtime AND same size) matches the review-graph `size:mtimeMs` accepted
	 * residual; closing it would need a content hash on every gate check — the
	 * hot-path cost the word-index #1105 fix deliberately declined.
	 */
	size: number;
	config: PiLensProjectConfig;
	/**
	 * The migration records `parseConfigFile` produced for this file (#2426
	 * review round 3, F2) — cached alongside the config so a cache HIT can still
	 * re-report them (cheap: no I/O, just replays through the warn seam, whose
	 * own per-session latch decides whether anything new actually fires).
	 * Without this, a repeat load of the SAME unchanged deprecated file recorded
	 * a `config-deprecated` ledger row only in the session that first parsed it.
	 */
	records: readonly MigrationRecord[];
	/**
	 * This loader's OWN `config-ignored` records — the unknown-key, bad-value
	 * and malformed-`rules` warnings `parseConfigFile` composes (#2426 review
	 * round 4, F3).
	 *
	 * They were emitted DURING the parse and never captured, so the cache-HIT
	 * replay carried only the deprecation half: session 2 of a warm process
	 * recorded a `config-deprecated` row for the same file and no
	 * `config-ignored` row at all, even though every one of those settings was
	 * still being dropped. Same lifetime argument as `records` above — content
	 * caching and per-session reporting are different lifetimes.
	 */
	ignored: readonly MigrationRecord[];
}

/** The identity of one file a cached derivation was computed from. */
interface FileStamp {
	path: string;
	mtimeMs: number;
	size: number;
}

interface DiscoveryCacheEntry {
	info: PiLensProjectConfigFileInfo | undefined;
	dirMtimes: Array<{ dir: string; mtimeMs: number }>;
	/**
	 * Deprecation records for every LEGACY config document at or above the start
	 * directory (#2426 review round 4, F4) — for RECORD purposes only; none of
	 * these documents is merged into the returned config.
	 */
	legacyRecords: readonly MigrationRecord[];
	/** The legacy documents `legacyRecords` was derived from, for freshness. */
	legacySources: readonly FileStamp[];
	/**
	 * Every canonical `.pi-lens.json` the walk saw, innermost first (#5291).
	 * With two or more of them — or one sitting ABOVE a nearer legacy document —
	 * the value is no longer one file's, and the load takes the layered read.
	 */
	canonicalSources: readonly FileStamp[];
	/**
	 * Every canonical candidate on the layered chain, present or absent
	 * (`-1` stamps), innermost first, as this walk stat'd it (#5880 r4). A cache
	 * derived from this entry's read stamps this list, never a later walk: a
	 * walk taken after the read stamps a file the read never saw.
	 */
	chain: readonly FileStamp[];
	/**
	 * The legacy documents the walk could not read. The fill never reports them
	 * itself: a quiet read (`peekPiLensProjectConfig`) may be the one that fills
	 * the entry, and a failure it consumed would never reach the session's loader.
	 * Every loud load reports them, through the once-a-session latch.
	 */
	readFailures: readonly ConfigReadFailure[];
	/**
	 * The layered read's parse cache (#5291), keyed on every CONTRIBUTING
	 * document's (mtime, size): the single-file `configCache` is keyed by one
	 * path and cannot carry a result derived from several files.
	 */
	layered?: LayeredEntry;
	/**
	 * When this entry was built (#2483 round 2). Only consulted for the
	 * no-`info` case — see `discoveryCacheStillFresh` — where `dirMtimes` is
	 * scoped to `startDir` alone (`bearingDirMtimes`'s no-`info` branch) and so
	 * cannot by itself see a config file newly created further up the chain.
	 */
	checkedAtMs: number;
}

/** One layered parse plus the identities of the documents it merged. */
interface LayeredEntry {
	readonly sources: readonly FileStamp[];
	config: PiLensProjectConfig;
	records: readonly MigrationRecord[];
	ignored: readonly MigrationRecord[];
	/** Documents the fill could not read: reported by every LOUD load. */
	readFailures: readonly ConfigReadFailure[];
}

/** Cache by absolute config path; we read each candidate's mtime before reuse. */
const configCache = new Map<string, CacheEntry>();
const discoveryCache = new Map<string, DiscoveryCacheEntry>();

/**
 * The shared body of `loadPiLensProjectConfig` and `loadPiLensConfigInDir`:
 * reuse a fresh cache entry, or parse and cache one, and — EITHER WAY (#2426
 * review round 3, F2) — report the resolution's migration records. Content
 * caching (skip re-reading unchanged bytes off disk) and per-session
 * reporting (tell the user once a session about a deprecated setting) are two
 * different lifetimes; folding "already cached" into "already reported"
 * silently dropped the report the moment the file stopped changing.
 */
function loadCachedConfigFile(
	info: PiLensProjectConfigFileInfo,
	report = true,
): PiLensProjectConfig {
	const cached = configCache.get(info.path);
	if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
		if (report) replayConfigNotices(cached);
		return cached.config;
	}

	const parsed = parseConfigFile(info.path);
	const entry: CacheEntry = {
		mtimeMs: info.mtimeMs,
		size: info.size,
		config: parsed.config,
		records: parsed.records,
		ignored: parsed.ignored,
	};
	configCache.set(info.path, entry);
	if (report) replayConfigNotices(entry);
	return parsed.config;
}

/**
 * Report BOTH classes of notice a parse produced (#2426 review round 4, F3).
 *
 * The resolution's records go through the shared seam, which derives each
 * one's subsystem from the record. This loader's own records do not: they are
 * `project-lens-config`'s by construction — it composed their prose — so
 * routing them through that derivation would relabel `"lsp.enabled" is a
 * global-only pi-lens setting` as an LSP-config problem, which is the opposite
 * of what it says.
 */
function replayConfigNotices(entry: {
	records: readonly MigrationRecord[];
	ignored: readonly MigrationRecord[];
}): void {
	reportPiLensConfigRecords(entry.records);
	for (const record of entry.ignored) {
		warnIgnoredConfigOnce({
			subsystem: "project-lens-config",
			file: record.file,
			reason: record.reason,
			code: record.code,
		});
	}
}

function reportReadFailures(failures: readonly ConfigReadFailure[]): void {
	for (const failure of failures) reportConfigReadFailure(failure);
}

/**
 * Walk up from `startDir` looking for a `.pi-lens.json` or `pi-lens.json`.
 * Returns the parsed config, or an empty config if none was found.
 */
export function loadPiLensProjectConfig(
	startDir: string,
	preloadedInfo?: PiLensProjectConfigFileInfo,
): PiLensProjectConfig {
	return readProjectConfig(startDir, preloadedInfo, true).config;
}

/** One project config read and the candidate chain its discovery stat'd. */
export interface ProjectConfigRead {
	readonly config: PiLensProjectConfig;
	/**
	 * Every canonical candidate on the layered chain, present or absent, from
	 * the discovery entry `config` was read through (#5880 r4). A cache derived
	 * from `config` stamps this list: the entry can be up to one freshness
	 * cadence old, so a walk taken after the read could stamp as seen a file
	 * the read never saw.
	 */
	readonly chain: readonly FileStamp[];
}

/** {@link loadPiLensProjectConfig}, with the chain the read was built from. */
export function loadPiLensProjectConfigWithChain(
	startDir: string,
	preloadedInfo?: PiLensProjectConfigFileInfo,
): ProjectConfigRead {
	return readProjectConfig(startDir, preloadedInfo, true);
}

/**
 * The value {@link loadPiLensProjectConfig} returns for `startDir`, with none
 * of its reports: no deprecation notice, no ignored-key warning, no read
 * failure, and nothing taken from the warn-once latch (#5739). For a surface
 * that answers "what would the runtime read" and must not warn the user while
 * it does (`effective_config`, #2427 rule 2). The caches fill as usual; every
 * report the fill withheld is still owed to the next loud load, which is why
 * the fill records the read failures instead of reporting them.
 */
export function peekPiLensProjectConfig(startDir: string): PiLensProjectConfig {
	return readProjectConfig(startDir, undefined, false).config;
}

function readProjectConfig(
	startDir: string,
	preloadedInfo: PiLensProjectConfigFileInfo | undefined,
	report: boolean,
): ProjectConfigRead {
	// ONE discovery per load (#2426 review round 5, F-C). The legacy-document
	// enumeration below and the config-file lookup are two READS of the same
	// cache entry, and resolving that entry twice — the default argument once,
	// the record replay again — doubled the freshness stats every warm load
	// pays, on a path called per dispatch. The entry is resolved here and both
	// halves read it.
	const entry = discoveryEntryFor(startDir);
	// #5291: with more than one canonical file in the chain — or a lone
	// canonical one above a nearer legacy document — the project settings are
	// no longer one file's, and the read goes through the layered seam
	// (`resolvePiLensConfig`): nearest wins per field, turn-off lists union
	// (`config-schema.ts` deny annotations), legacy documents stay out
	// (#2426). A single canonical file that IS the nearest file layers against
	// nothing, so it keeps the byte-identical single-file read below.
	if (layeredReadApplies(entry)) {
		return {
			config: loadLayeredProjectConfig(entry, path.resolve(startDir), report),
			chain: entry.chain,
		};
	}
	// #2426 review round 4, F4. The half-migrated notices — a legacy
	// `pi-lens.json` sitting BESIDE or ABOVE the canonical `.pi-lens.json` this
	// walk stops at — used to be produced only by `loadLSPConfig`, whose
	// discovery collects from every bearing directory rather than stopping at
	// the first. Under `--no-lsp`, `lsp.enabled: false`, or a subagent session
	// (#449, routine) that loader never runs, and the pi-lens-OWNED records for
	// a pi-lens-owned file were then produced by nobody at all. The pi-lens
	// loader now enumerates those documents itself, for records only: nothing
	// here is merged, and which file supplies a VALUE is unchanged.
	const configInfo = preloadedInfo ?? freshInfoFor(entry);
	// The selected legacy document is resolved below and its bounded migration
	// records are cached with that projection. Reporting the discovery copy as
	// well would produce two suppression records with different totals, because
	// the discovery walk and the single-document resolution see different
	// record populations. Keep discovery-only documents here; the selected file
	// is reported by `loadCachedConfigFile`.
	const selectedLegacyPath = configInfo?.path;
	if (report) {
		reportReadFailures(entry.readFailures);
		reportPiLensConfigRecords(
			entry.legacyRecords.filter(
				(record) => record.file !== selectedLegacyPath,
			),
		);
	}
	return {
		config: configInfo
			? loadCachedConfigFile(configInfo, report)
			: EMPTY_PROJECT_CONFIG,
		chain: entry.chain,
	};
}

/**
 * Whether this chain's value must come from the layered read (#5291).
 *
 * Two canonical files: the nearer one no longer decides every field the
 * farther one sets. One canonical file sitting ABOVE the nearest (legacy)
 * document: the legacy whole-file read would keep winning against a canonical
 * the maintainer decision says it loses to ("LOSE every collision with the
 * canonical spelling", #2426). One canonical file that IS the nearest:
 * layering would re-derive that file alone, so the single-file read stays.
 */
function layeredReadApplies(entry: DiscoveryCacheEntry): boolean {
	if (entry.canonicalSources.length === 0) return false;
	if (entry.canonicalSources.length >= 2) return true;
	const only = entry.canonicalSources[0];
	return only !== undefined && entry.info?.path !== only.path;
}

/**
 * The layered read (#5291): every canonical project document the discovery
 * walk found, merged field by field through `resolvePiLensConfig` — the same
 * seam the dispatch-policy owner (#5011) and the LSP loader already read
 * through, with `excludeLegacyProjectDocuments` keeping the #2426 records-only
 * contract for `pi-lens.json` documents.
 *
 * The parse is cached ON the discovery entry (the path-keyed `configCache`
 * cannot carry a result derived from several files) and invalidated by every
 * contributing document's (mtime, size) — the same content gate `CacheEntry`
 * runs for one file (#1105), applied to the contributing set.
 */
function loadLayeredProjectConfig(
	entry: DiscoveryCacheEntry,
	startDir: string,
	report: boolean,
): PiLensProjectConfig {
	// Unlike the single-file path there is no "selected" legacy document whose
	// records `loadCachedConfigFile` replays: layered mode loads no legacy
	// document whole, so EVERY legacy document in the chain reports its
	// migration records here, every load, through the once-a-session latch.
	if (report) {
		reportReadFailures(entry.readFailures);
		reportPiLensConfigRecords(entry.legacyRecords);
	}
	const cached = entry.layered;
	if (
		cached &&
		cached.sources.length > 0 &&
		fileStampsStillFresh(cached.sources)
	) {
		if (report) {
			reportReadFailures(cached.readFailures);
			replayConfigNotices(cached);
		}
		return cached.config;
	}
	const readFailures: ConfigReadFailure[] = [];
	const resolution = resolvePiLensConfig({
		cwd: startDir,
		excludeLegacyProjectDocuments: true,
		stopAtGitRoot: true,
		onReadError: (failure) => readFailures.push(failure),
	});
	if (report) reportReadFailures(readFailures);
	if (resolution.documents.length === 0) {
		// Every candidate raced a delete or failed to parse. The read-error
		// half is reported above on a loud load, and not cached here, so a
		// quiet load that met it leaves it owed to the next loud one; a delete
		// moves its directory's mtime and re-discovers on the next load. Do not
		// cache: an empty `sources` list would read as permanently fresh and
		// pin an empty config for the process.
		return EMPTY_PROJECT_CONFIG;
	}
	// Documents arrive lowest-precedence first, so the LAST is the nearest —
	// the file a single-file read would have called `configPath`.
	const nearest = resolution.documents[resolution.documents.length - 1];
	if (nearest === undefined) return EMPTY_PROJECT_CONFIG; // unreachable: documents is non-empty here
	const parsed = parseLayeredProjectConfig(resolution, nearest.file);
	const sources: FileStamp[] = resolution.documents.map((document) => {
		const stat = safeFileStat(document.file);
		return {
			path: document.file,
			mtimeMs: stat?.mtimeMs ?? -1,
			size: stat?.size ?? -1,
		};
	});
	entry.layered = {
		sources,
		config: parsed.config,
		records: parsed.records,
		ignored: parsed.ignored,
		readFailures,
	};
	if (report) replayConfigNotices(entry.layered);
	return parsed.config;
}

/**
 * Parse the merged multi-document value with this loader's own field parser.
 *
 * The value arrives already validated and merged by the core, so unlike
 * `parseConfigFile` there is no single raw document to pass `rules` through
 * from: a malformed rule entry was dropped by validation WITH a
 * `PILENS_CFG_0005` record, which is why the single-file path's
 * `/rules/`-record filter does not apply here — the core record is the only
 * notice for such an entry in a layered chain.
 */
function parseLayeredProjectConfig(
	resolution: PiLensConfigResolution,
	configPath: string,
): ParsedConfigFile {
	const { note, records: ignoredRecords } = ignoredRecordCollector(
		configPath,
		"project",
	);
	return {
		config: parseProjectConfigFields(
			resolution.value,
			note,
			resolution.value,
			configPath,
			resolution.documents,
		),
		records: resolution.records,
		ignored: ignoredRecords(),
	};
}

/** For tests + callers that need to force a re-read (e.g. config-watcher hooks). */
export function resetProjectLensConfigCache(): void {
	configCache.clear();
	discoveryCache.clear();
	resetIgnoredConfigWarnCache("project-lens-config");
}

export interface PiLensProjectConfigFileInfo {
	path: string;
	dir: string;
	mtimeMs: number;
	/** Byte size at stat time — the #1105 second freshness axis (see CacheEntry). */
	size: number;
}

/**
 * Look for a `.pi-lens.json`/`pi-lens.json` directly IN `dir` — no upward
 * walk. Used to layer nested per-package configs (#783) the same way
 * `file-utils.ts` layers nested `.gitignore`s: each ancestor directory
 * between the git root and a target file is checked for its OWN config
 * file, independent of whatever config `loadPiLensProjectConfig`'s upward
 * walk would find starting from `dir`.
 *
 * Sourced from the shared workspace-topology marker index (#806) — one
 * `readdir` pass per directory visit collects this marker alongside
 * `tsconfig.json`/workspace-manifest markers other consumers need for the
 * SAME directory, instead of each subsystem re-probing it independently.
 */
export function findPiLensConfigInDir(
	dir: string,
): PiLensProjectConfigFileInfo | undefined {
	const marker = findPiLensConfigMarkerInDir(dir);
	if (!marker) return undefined;
	return {
		path: marker.path,
		dir: marker.dir,
		mtimeMs: marker.mtimeMs,
		size: marker.size,
	};
}

export interface NestedProjectMutationValue {
	value: boolean;
	dir: string;
}

/**
 * Find the closest config, between an edited file and the project root, that
 * explicitly defines one mutation flag. The walk uses the shared primitive
 * and refuses to inspect HOME or any ancestor of HOME.
 */
export function findNestedProjectMutationValue(
	spec: LensFlagSpec,
	editedFilePath: string,
	projectRoot: string,
	homeDir = os.homedir(),
): NestedProjectMutationValue | undefined {
	// #4689 item 6: the walk climbs the edited file's identity, so the root
	// bound and the home ceiling are identities too. A file linked in from
	// outside the root is outside at its first step and reads no nested config.
	const root = realpathOrResolve(projectRoot);
	const start = path.dirname(realpathOrResolve(editedFilePath));
	for (const dir of walkUpDirs(start, { homeDir })) {
		if (!isUnderDir(dir, root)) break;
		const config = loadPiLensConfigInDir(dir);
		const enabled = readFlagConfigValue(config, spec.configKey);
		if (enabled !== undefined) return { value: enabled, dir };
		if (dir === root) break;
	}
	return undefined;
}

/**
 * Load the `.pi-lens.json`/`pi-lens.json` directly IN `dir` (no upward
 * walk) — the per-directory counterpart to `loadPiLensProjectConfig`'s
 * upward-walking discovery. Shares `configCache` (keyed by absolute config
 * path + mtime), so a directory whose config was already loaded via the
 * upward-walk path (e.g. the git root itself) is not re-read here.
 */
export function loadPiLensConfigInDir(dir: string): PiLensProjectConfig {
	const info = findPiLensConfigInDir(dir);
	if (!info) return EMPTY_PROJECT_CONFIG;
	// The legacy rule (#5740): a legacy `pi-lens.json` is read whole only when no
	// canonical file is in this directory's chain, as `loadPiLensProjectConfig`
	// reads it. The marker prefers the canonical file, so a non-canonical name
	// here is a directory holding only the legacy one. The nested flag reader
	// and the nested `ignore` layer both come through here.
	if (
		path.basename(info.path) !== CANONICAL_PROJECT_CONFIG_FILE &&
		holdsCanonicalProjectConfig(dir)
	) {
		return EMPTY_PROJECT_CONFIG;
	}
	return loadCachedConfigFile(info);
}

/** The cached discovery for `startDir`, recomputed when it is no longer fresh. */
function discoveryEntryFor(startDir: string): DiscoveryCacheEntry {
	const cacheKey = path.resolve(startDir);
	const cached = discoveryCache.get(cacheKey);
	if (cached && discoveryCacheStillFresh(cached)) return cached;
	const discovered = discoverPiLensProjectConfig(cacheKey);
	discoveryCache.set(cacheKey, discovered);
	return discovered;
}

export function findPiLensProjectConfig(
	startDir: string,
): PiLensProjectConfigFileInfo | undefined {
	return freshInfoFor(discoveryEntryFor(startDir));
}

/**
 * The winning config file's info, re-statted.
 *
 * Split out of `findPiLensProjectConfig` so a caller that already holds the
 * discovery entry does not resolve it a second time to get here (#2426 review
 * round 5, F-C). The re-stat itself stays: the entry can be fresh by directory
 * mtime while the config file was rewritten in place, and the caller keys its
 * content cache on the mtime/size this returns.
 */
function freshInfoFor(
	entry: DiscoveryCacheEntry,
): PiLensProjectConfigFileInfo | undefined {
	if (!entry.info) return undefined;
	const stat = safeFileStat(entry.info.path);
	if (!stat?.isFile()) return entry.info;
	return { ...entry.info, mtimeMs: stat.mtimeMs, size: stat.size };
}

function safeFileStat(filePath: string): fs.Stats | undefined {
	try {
		return fs.statSync(filePath);
	} catch {
		return undefined;
	}
}

function safeDirMtimeMs(dir: string): number {
	try {
		return fs.statSync(dir).mtimeMs;
	} catch {
		return -1;
	}
}

function discoveryCacheStillFresh(entry: DiscoveryCacheEntry): boolean {
	if (!dirMtimesStillFresh(entry.dirMtimes)) {
		return false;
	}
	// #2483 round 2, widened by #5291. `bearingDirMtimes` scopes `dirMtimes` to
	// the chain that decides the current value, so churn ABOVE that chain — a
	// config file newly created at an ancestor (the no-`info` case), a new
	// canonical tier above a layered chain, or a canonical newly appearing
	// above a legacy-only chain (which flips the read INTO layered mode) —
	// moves nothing this entry tracks, and the entry would then read as fresh
	// for the rest of the process (no production caller resets it, and a
	// same-`startDir` load never rediscovers). Every entry is therefore
	// force-expired at most once per `FRESHNESS_CADENCE_MS` regardless of what
	// `dirMtimes` says — the same negative-cache cadence bound
	// `file-utils.ts`'s `patternsForDir` already applies to its own no-match
	// case, reused rather than a second cadence mechanism invented here. The
	// forced re-walk that follows re-stats the FULL ancestor chain (see
	// `discoverPiLensProjectConfig`), so a config created anywhere in it is
	// found — bounded to at most one cadence window of staleness, not
	// unbounded.
	if (Date.now() - entry.checkedAtMs >= FRESHNESS_CADENCE_MS) {
		return false;
	}
	// A legacy document can be EDITED in place without its directory's mtime
	// moving, and its top-level key set is what `legacyRecords` describes — so
	// those files carry their own freshness axis, the same (mtime, size) pair
	// `CacheEntry` uses.
	return fileStampsStillFresh(entry.legacySources);
}

/**
 * Every stamped file still exists with the stamped (mtime, size) — the
 * content gate of #1105 (both axes: an mtime-preserving, length-changing
 * in-place edit must not replay stale) over a set of files rather than one.
 */
function fileStampsStillFresh(sources: readonly FileStamp[]): boolean {
	return sources.every((source) => {
		const stat = safeFileStat(source.path);
		return (
			stat?.isFile() === true &&
			stat.mtimeMs === source.mtimeMs &&
			stat.size === source.size
		);
	});
}

const LEGACY_PROJECT_LOCATIONS: readonly ConfigLocation[] =
	PROJECT_CONFIG_LOCATIONS.filter((location) => location.legacy);

function discoverPiLensProjectConfig(startDir: string): DiscoveryCacheEntry {
	const dirMtimes: Array<{ dir: string; mtimeMs: number }> = [];
	const legacyDocuments: ConfigDocument[] = [];
	const legacySources: FileStamp[] = [];
	const canonicalSources: FileStamp[] = [];
	const chain: FileStamp[] = [];
	const readFailures: ConfigReadFailure[] = [];
	let info: PiLensProjectConfigFileInfo | undefined;
	// #2426: ceiling-bounded, same rule and same shared primitive as the LSP
	// loader and as `findNestedProjectMutationValue` below. This walk ran to the
	// filesystem root before, so a `.pi-lens.json` in `$HOME` (or at `C:\`) was
	// adopted by every project on the machine — the #622/#625 class.
	//
	// It no longer STOPS at the first bearing directory (#2426 review round 4,
	// F4): the first hit still decides `info`, and therefore still decides every
	// value this loader returns, but the walk continues to the ceiling so the
	// legacy documents a user is being asked to migrate are enumerated wherever
	// they sit — beside the winning file or above it.
	// The layered tiers end at the git root (#5291): `layeredDirCount` is the
	// length of that prefix of the innermost-first walk, so a canonical file
	// above the repo is never a layer. It is still the nearest-file `info`
	// below when the repo holds none of its own — master's whole-file read.
	const searchDirs = configSearchDirs(startDir);
	const layeredDirCount = configSearchDirs(startDir, undefined, true).length;
	for (const [dirIndex, dir] of searchDirs.entries()) {
		dirMtimes.push({ dir, mtimeMs: safeDirMtimeMs(dir) });
		// The canonical file is probed in EVERY layered directory, not just
		// until the first hit (#5291): the layered read needs every canonical
		// tier, and the ones above the nearest file were never stat'd before,
		// because only the nearest file's bytes decided a value then.
		const canonicalCandidate = path.join(dir, CANONICAL_PROJECT_CONFIG_FILE);
		if (
			dirIndex < layeredDirCount &&
			!isResolvedGlobalConfigPath(canonicalCandidate)
		) {
			const canonicalStat = safeFileStat(canonicalCandidate);
			chain.push({
				path: canonicalCandidate,
				mtimeMs: canonicalStat?.mtimeMs ?? -1,
				size: canonicalStat?.size ?? -1,
			});
			if (canonicalStat?.isFile()) {
				canonicalSources.push({
					path: canonicalCandidate,
					mtimeMs: canonicalStat.mtimeMs,
					size: canonicalStat.size,
				});
			}
		}
		if (!info) {
			for (const name of PROJECT_CONFIG_BASENAMES) {
				const candidate = path.join(dir, name);
				// The global tier reads its file by absolute path; a candidate that
				// IS that file is refused here rather than adopted as a project
				// config, which would double-read and double-validate it
				// (global-config-location PR, refs #2457).
				if (isResolvedGlobalConfigPath(candidate)) continue;
				const stat = safeFileStat(candidate);
				if (stat?.isFile()) {
					info = {
						path: candidate,
						dir,
						mtimeMs: stat.mtimeMs,
						size: stat.size,
					};
					break;
				}
			}
		}
		for (const location of LEGACY_PROJECT_LOCATIONS) {
			const file = path.join(dir, location.relativePath);
			if (isResolvedGlobalConfigPath(file)) continue;
			const stat = safeFileStat(file);
			if (!stat?.isFile()) continue;
			legacySources.push({
				path: file,
				mtimeMs: stat.mtimeMs,
				size: stat.size,
			});
			const outcome = readConfigDocument(file);
			if (outcome.status === "error") {
				readFailures.push({
					file,
					location,
					tier: "project",
					error: outcome.error,
					sourceText: outcome.sourceText,
				});
				continue;
			}
			if (outcome.status !== "ok") continue;
			legacyDocuments.push({
				tier: "project",
				file,
				location,
				value: outcome.value,
			});
		}
	}
	return {
		info,
		dirMtimes: bearingDirMtimes(dirMtimes, info, canonicalSources),
		legacyRecords: legacyDeprecationRecords(legacyDocuments),
		legacySources,
		canonicalSources,
		chain,
		readFailures,
		checkedAtMs: Date.now(),
	};
}

/**
 * The legacy documents' deprecation records, BOUNDED per document (#2426
 * review round 5, F-A/F-B).
 *
 * This path shipped its records raw. A legacy file's recognized top-level key
 * count is user input, so one 28-key `pi-lens.json` produced 28 notifications
 * through this loader while the LSP loader — which finalizes the same records —
 * produced the bound plus a count for the identical file, and five nested
 * legacy files produced 145 with no suppression record anywhere. Every producer
 * now goes through the one \`finalizeRecords\`.
 *
 * Per DOCUMENT rather than per walk, because these are not one resolution: each
 * file is separately actionable ("move these keys out of THIS file"), and a
 * per-walk bound would silently drop whole files' advice while naming only the
 * last one. Per document also makes the two loaders agree on the count for a
 * given file, which is the parity `config-notice-ownership` asserts.
 */
function legacyDeprecationRecords(
	documents: readonly ConfigDocument[],
): readonly MigrationRecord[] {
	const home = os.homedir();
	return documents.flatMap((document) =>
		finalizeRecords(deprecationRecords([document], home), {
			file: document.file,
			tier: document.tier,
		}),
	);
}

/**
 * The directory mtimes this entry's freshness is keyed on: the BEARING chain —
 * `startDir` up to and including the directory that supplied `info` (#2426
 * review round 5, F-C).
 *
 * The walk itself no longer stops at the first bearing directory, because the
 * legacy documents a user is asked to migrate can sit above it. Keying
 * freshness on every directory it VISITS is a different decision, and a bad
 * one: the walk runs to just below `$HOME`, so the entry was invalidated by any
 * churn in an ancestor like `~/Desktop` — a full re-walk, re-read and re-parse
 * of every legacy document, on a hot path, triggered by an unrelated directory.
 *
 * Scoping it back to the bearing chain restores the pre-#2426 invalidation
 * surface exactly. Nothing that decides a VALUE is outside that chain, and an
 * already-discovered legacy document above it carries its own (mtime, size)
 * stamp in `legacySources`, so an EDIT to one is still noticed. What is given
 * up is noticing a legacy file NEWLY CREATED above the bearing directory
 * mid-process — records-only, and strictly more than the pre-#2426 loader saw,
 * since it never looked above that directory at all.
 *
 * When NO config file is found anywhere (#2483), `info` is undefined and there
 * is no bearing directory to stop at — but the majority of projects have no
 * config at all, so this is the COMMON case, not an edge one. Falling back to
 * the full chain here (the pre-fix behavior) keyed freshness on every
 * directory up to just below `$HOME`: unrelated churn in `~/Desktop` or
 * `~/projects` invalidated the entry and forced a full re-walk on the very
 * next load, every load, forever.
 *
 * The nearest directory a config COULD have appeared in is `startDir` itself
 * — `dirMtimes[0]`, first in the innermost-first walk order (`configSearchDirs`)
 * — so that is what per-call freshness is scoped to, the same bearing-directory
 * principle as the presence case (a directory always includes itself as the
 * degenerate bearing chain). A config file created directly in `startDir`
 * bumps `startDir`'s own mtime and is found on the next load.
 *
 * A config file created further up the chain does not move `startDir`'s own
 * mtime, so it is invisible to THIS check alone (round 1 of #2483 stopped
 * here, leaving staleness unbounded — no production caller ever resets the
 * cache and a same-`startDir` load never rediscovers). `discoveryCacheStillFresh`
 * closes that gap: a no-`info` entry is force-expired at most once per
 * `FRESHNESS_CADENCE_MS`, independent of what `dirMtimes` says, which sends
 * the NEXT load through a full re-walk of the ancestor chain regardless — so
 * a config created anywhere in it is noticed within one cadence window.
 * Bounded staleness, and strictly narrower than the pre-fix "any ancestor up
 * to $HOME invalidates on every load".
 */
function bearingDirMtimes(
	dirMtimes: readonly { dir: string; mtimeMs: number }[],
	info: PiLensProjectConfigFileInfo | undefined,
	canonicalSources: readonly FileStamp[],
): Array<{ dir: string; mtimeMs: number }> {
	let end = -1;
	if (info) {
		const bearing = dirMtimes.findIndex((entry) => entry.dir === info.dir);
		if (bearing >= 0) end = bearing;
	}
	// #5291: in layered mode a value can come from the OUTERMOST canonical
	// file, so its directory joins the tracked chain. The chain runs from
	// `startDir` (index 0) upward, so the outermost canonical is the LAST
	// stamp; churn above it is bounded by the cadence force-expiry in
	// `discoveryCacheStillFresh` instead.
	const outermost = canonicalSources[canonicalSources.length - 1];
	if (outermost !== undefined) {
		const outerIndex = dirMtimes.findIndex(
			(entry) => entry.dir === path.dirname(outermost.path),
		);
		if (outerIndex > end) end = outerIndex;
	}
	if (end >= 0) return dirMtimes.slice(0, end + 1);
	return dirMtimes.slice(0, 1);
}

function parseRulePolicyList(
	note: NoteIgnored,
	ruleId: string,
	key: "disable" | "select",
	value: unknown,
): { list: string[]; invalid: boolean } {
	if (!Array.isArray(value)) {
		note(
			`rules.${ruleId}.${key} must be an array of strings`,
			"PILENS_CFG_0005",
		);
		return { list: [], invalid: true };
	}
	const list: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const trimmed = entry.trim();
		if (trimmed.length > 0) list.push(trimmed);
	}
	if (list.length === 0) {
		// #1087: an explicitly empty array (`"disable": []`) is a well-formed
		// no-op, not an error — don't warn. Only warn when the array HAD entries
		// but none were usable strings (all blank / non-string), which is a real
		// authoring mistake that must not fail silently.
		if (value.length > 0) {
			note(
				`rules.${ruleId}.${key} must contain at least one non-empty string`,
				"PILENS_CFG_0005",
			);
			return { list: [], invalid: true };
		}
		return { list: [], invalid: false };
	}
	return { list, invalid: false };
}

function parseRulePathList(
	note: NoteIgnored,
	ruleId: string,
	value: unknown,
): string[] | undefined {
	if (!Array.isArray(value)) {
		note(
			`rules.${ruleId}.ignorePaths must be an array of strings`,
			"PILENS_CFG_0005",
		);
		return undefined;
	}
	const paths = value
		.filter(
			(entry): entry is string =>
				typeof entry === "string" && entry.trim().length > 0,
		)
		.map((entry) => entry.trim());
	if (value.length > 0 && paths.length === 0) {
		note(
			`rules.${ruleId}.ignorePaths must contain a non-empty string`,
			"PILENS_CFG_0005",
		);
		return undefined;
	}
	return paths;
}

/** A parsed config plus the two classes of record it produced. */
interface ParsedConfigFile {
	config: PiLensProjectConfig;
	/** From the shared resolution: deprecations and core validation drops. */
	records: readonly MigrationRecord[];
	/** This loader's own `config-ignored` records (#2426 review round 4, F3). */
	ignored: readonly MigrationRecord[];
}

const NO_RECORDS: readonly MigrationRecord[] = [];

function ignoreLines(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((p): p is string => typeof p === "string")
		: [];
}

/** The string-to-number half of the schema's positive file-limit rule. */
function fileLimitNumber(value: unknown): number | undefined {
	if (typeof value === "number") return value;
	return typeof value === "string" ? Number(value) : undefined;
}

/**
 * The shared field parsing of one project-tier config value (#5291).
 *
 * Both canonical reads of this loader go through it: the single-file read
 * (`parseConfigFile`, the whole nearest file) and the layered read
 * (`parseLayeredProjectConfig`, the merged value from `resolvePiLensConfig`).
 * Extracting it keeps the two entry points from becoming two parsers — the
 * `raw` a consumer sees, the mutation-flag sections, the rule-policy notices
 * and the unknown-key scans are one contract, not two.
 */
function parseProjectConfigFields(
	obj: Record<string, unknown>,
	note: NoteIgnored,
	raw: unknown,
	configPath: string,
	documents: readonly ConfigDocument[],
): PiLensProjectConfig {
	const ignore = ignoreLines(obj.ignore);
	const ignoreScopes = documents.map(({ file, location, value }) => ({
		document: { file, location },
		patterns: ignoreLines((value as { ignore?: unknown } | null)?.ignore),
	}));
	const mutations: Record<string, unknown> = {};
	for (const spec of PROJECT_SCOPED_LENS_FLAGS) {
		assignFlagConfigSection(obj, mutations, spec.configKey, note);
	}
	const toolConfig = readToolConfig(obj, note);
	// #5793: the schema (`config-schema.ts`) already dropped a non-array and a
	// non-string member with a record, so only a typed list reaches here.
	const opaqueScanSection = obj.opaqueScan;
	const nonWriterTools =
		opaqueScanSection &&
		typeof opaqueScanSection === "object" &&
		!Array.isArray(opaqueScanSection)
			? (opaqueScanSection as Record<string, unknown>).nonWriterTools
			: undefined;

	const rules: Record<string, PiLensProjectRuleConfig> = {};
	if (obj.rules && typeof obj.rules === "object" && !Array.isArray(obj.rules)) {
		const rawRules = obj.rules as Record<string, unknown>;
		for (const [ruleId, ruleCfg] of Object.entries(rawRules)) {
			// #444's own example writes the lists directly under `rules` (`rules.
			// disable`), which lands here as an array and would otherwise be
			// dropped without a word — the one shape a user is most likely to try.
			if (!ruleCfg || typeof ruleCfg !== "object" || Array.isArray(ruleCfg)) {
				note(
					`rules.${ruleId} must be an object with threshold, disable, or select; ignored`,
					"PILENS_CFG_0005",
				);
				continue;
			}
			const r = ruleCfg as Record<string, unknown>;
			const entry: PiLensProjectRuleConfig = {};
			if (
				typeof r.threshold === "number" &&
				Number.isFinite(r.threshold) &&
				r.threshold > 0
			) {
				entry.threshold = r.threshold;
			} else if ("threshold" in r) {
				note(
					`rules.${ruleId}.threshold must be a positive finite number`,
					"PILENS_CFG_0005",
				);
			}
			if ("disable" in r) {
				const parsed = parseRulePolicyList(note, ruleId, "disable", r.disable);
				// #1087: an explicitly empty list is valid-but-empty (no warning);
				// don't store a pointless no-op entry for it.
				if (!parsed.invalid && parsed.list.length > 0)
					entry.disable = parsed.list;
			}
			if ("select" in r) {
				const parsed = parseRulePolicyList(note, ruleId, "select", r.select);
				if (!parsed.invalid && parsed.list.length > 0)
					entry.select = parsed.list;
			}
			if ("ignorePaths" in r) {
				const paths = parseRulePathList(note, ruleId, r.ignorePaths);
				if (paths && paths.length > 0) entry.ignorePaths = paths;
			}
			// Honor both threshold-only and policy-only entries; only drop if
			// the entry had no recognized fields at all (e.g. { unrelated: true }).
			// A recognized-but-malformed field already warned above, so only warn
			// here when nothing recognized was spelled at all — #444 proposed
			// `only` rather than `select`, and that typo must not fail silent.
			if (
				entry.threshold !== undefined ||
				entry.disable ||
				entry.select ||
				entry.ignorePaths
			) {
				rules[ruleId] = entry;
			} else if (
				!("threshold" in r) &&
				!("disable" in r) &&
				!("select" in r) &&
				!("ignorePaths" in r)
			) {
				note(
					`rules.${ruleId} has no recognized setting (threshold, disable, select); ignored`,
					"PILENS_CFG_0004",
				);
			}
		}
	}

	const maxProjectFiles = fileLimitNumber(obj.maxProjectFiles);
	let reviewGraph: PiLensProjectReviewGraphConfig | undefined;
	if (
		obj.reviewGraph &&
		typeof obj.reviewGraph === "object" &&
		!Array.isArray(obj.reviewGraph)
	) {
		const parsed = fileLimitNumber(
			(obj.reviewGraph as Record<string, unknown>).maxFiles,
		);
		if (parsed !== undefined) {
			reviewGraph = {
				maxFiles: Math.min(
					REVIEW_GRAPH_MAX_FILES_MAX,
					Math.max(REVIEW_GRAPH_MAX_FILES_MIN, Math.floor(parsed)),
				),
			};
		}
	}

	let startup: PiLensProjectConfig["startup"];
	if (obj.startup !== undefined) {
		if (
			!obj.startup ||
			typeof obj.startup !== "object" ||
			Array.isArray(obj.startup)
		) {
			note("startup must be an object", "PILENS_CFG_0005");
		} else {
			const section = obj.startup as Record<string, unknown>;
			if (
				section.mode === "quick" ||
				section.mode === "full" ||
				section.mode === "minimal"
			) {
				startup = { mode: section.mode };
			} else if ("mode" in section) {
				note(
					'startup.mode must be "quick", "full", or "minimal"',
					"PILENS_CFG_0005",
				);
			}
			if (section.scans !== undefined) {
				if (
					!section.scans ||
					typeof section.scans !== "object" ||
					Array.isArray(section.scans)
				) {
					note("startup.scans must be an object", "PILENS_CFG_0005");
				} else if (
					typeof (section.scans as Record<string, unknown>).enabled ===
					"boolean"
				) {
					startup ??= {};
					startup.scans = {
						enabled: (section.scans as Record<string, unknown>)
							.enabled as boolean,
					};
				} else if ("enabled" in (section.scans as Record<string, unknown>)) {
					note("startup.scans.enabled must be a boolean", "PILENS_CFG_0005");
				}
			}
		}
	}

	// #533 hygiene: mirror the global loader's unknown-key warn so a typo in a
	// shared `.pi-lens.json` (e.g. `maxProjectFile`, `lps`) produces a signal
	// instead of silently doing nothing. The recognized set is single-sourced
	// (#883): the project loader's own keys + the project-scoped flag sections
	// (registry-derived) + the foreign namespaces the LSP loader reads from this
	// same file. A key recognized ONLY at global scope (e.g. `lsp`, `tests`,
	// `delta`) gets a distinct, honest signal that it does nothing here rather
	// than being lumped in with typos — docs previously called this "silently
	// ignored".
	const knownProjectKeys = new Set<string>([
		...PROJECT_NON_FLAG_CONFIG_SECTIONS,
		...flagConfigSectionKeys(PROJECT_SCOPED_LENS_FLAGS),
		...PROJECT_FOREIGN_CONFIG_NAMESPACES,
	]);
	const globalScopeOnlyKeys = new Set<string>(
		[
			...flagConfigSectionKeys(LENS_FLAGS),
			...GLOBAL_NON_FLAG_CONFIG_SECTIONS,
		].filter((key) => !knownProjectKeys.has(key)),
	);
	// The full DOTTED config keys of the flags a project file cannot set, for the
	// sub-key scan below. Section-level keys are too coarse for a namespace that
	// mixes scopes: `lsp` holds four project-scoped settings AND the global-only
	// `lsp.enabled`.
	const projectScoped = new Set<string>(
		PROJECT_SCOPED_LENS_FLAGS.map((spec) => spec.configKey),
	);
	const globalScopeOnlyFlagKeys = LENS_FLAGS.map(
		(spec) => spec.configKey,
	).filter((configKey) => !projectScoped.has(configKey));
	// Non-flag global-only keys sitting inside an otherwise project-recognized
	// section (#3131) — `actionableWarnings.autoFix.maxFixes` is not a
	// `LENS_FLAGS` entry (no CLI flag, not boolean), so it is invisible to the
	// derivation above. `GLOBAL_ONLY_NON_FLAG_KEYS` is the single place that
	// population is enumerated instead of a second hand-typed list here.
	const globalScopeOnlyDottedKeys: readonly string[] = [
		...globalScopeOnlyFlagKeys,
		...GLOBAL_ONLY_NON_FLAG_KEYS,
	];
	// The literal path is derived, not hand-typed (#2426 review round 3, S1):
	// under `PI_LENS_CONFIG_PATH` the canonical global config is NOT
	// `~/.pi-lens/config.json`, and a hardcoded string in this notice would name
	// a file the resolver never reads.
	const globalConfigLabel = homeRelativePath(
		getPiLensGlobalConfigPath(),
		os.homedir(),
	);
	const warnUnhonoredKey = (label: string, globalOnly: boolean): void => {
		if (!globalOnly) {
			note(
				`unknown key "${label}" is not a recognized pi-lens setting (check for a typo); ignored`,
				"PILENS_CFG_0004",
			);
			return;
		}
		// Only a `LENS_FLAGS` entry has a CLI flag (#3150): the label is either the
		// flag's own dotted key or a section that holds one.
		const hasCliFlag = LENS_FLAGS.some(
			({ configKey }) =>
				configKey === label || configKey.startsWith(`${label}.`),
		);
		const cliClause = hasCliFlag ? " or pass the matching CLI flag" : "";
		note(
			`"${label}" is a global-only pi-lens setting and is not honored in a project .pi-lens.json (set it in ${globalConfigLabel}${cliClause}); ignored`,
			"PILENS_CFG_0004",
		);
	};
	for (const key of Object.keys(obj)) {
		if (knownProjectKeys.has(key)) continue;
		warnUnhonoredKey(key, globalScopeOnlyKeys.has(key));
	}

	// A tolerated foreign namespace is tolerated KEY BY KEY (#2426 review round
	// 2, F3). `lsp` is read out of this file by the LSP loader, but only four of
	// its keys are project-scoped; `lsp.enabled` is the `--no-lsp` flag, which is
	// `scope: "global"`. Blanket namespace tolerance swallowed it silently, which
	// `docs/configuration.md`'s "nothing is ignored silently" forbids — so every
	// other sub-key gets the same global-only-vs-typo signal a top-level key does,
	// named with its DOTTED path so the notice says which setting is meant.
	for (const [namespace, honored] of PROJECT_FOREIGN_NAMESPACE_HONORED_KEYS) {
		const section = obj[namespace];
		if (!section || typeof section !== "object" || Array.isArray(section)) {
			continue;
		}
		for (const key of Object.keys(section as Record<string, unknown>)) {
			if (honored.includes(key)) continue;
			const dotted = `${namespace}.${key}`;
			warnUnhonoredKey(
				dotted,
				globalScopeOnlyDottedKeys.some(
					(configKey) =>
						configKey === dotted || configKey.startsWith(`${dotted}.`),
				),
			);
		}
	}

	// MIXED-SCOPE SECTIONS (#3112, #3131). A section can be project-scoped as a
	// whole and still hold a global-only setting: `tools` carries the
	// project-owned per-tool `enabled` leaves AND the global `tools.lazy`
	// (`--no-lazy-tools`), the same split `lsp` has (#2426 review round 2, F3);
	// `actionableWarnings` carries the project-owned `autoFix.enabled` AND the
	// global-only `autoFix.maxFixes`, which is not even a flag (#3131). The
	// top-level scan above sees only the SECTION name, so a global-only setting
	// written inside a recognized project section was dropped with no signal at
	// all — the thing `docs/configuration.md` promises never happens.
	//
	// WHICH sub-keys those are is DERIVED from the registry — `LENS_FLAGS` for
	// flag keys, `GLOBAL_ONLY_NON_FLAG_KEYS` for the rest — never listed here,
	// so there is no second scope table to drift from the first. A key whose
	// SECTION is not recognized at project scope is skipped: the top-level
	// scan already reported that whole section, and a second notice naming the
	// same setting twice under two spellings is the duplicate-notice noise #2426
	// review round 6 removed. Everything else under a recognized section is left
	// to that section's own parser — `readToolConfig` reports an unknown tool
	// name under its own code (`PILENS_CFG_0009`).
	//
	// An enumerated-honored-keys namespace (`lsp`) needs no skip here: the loop
	// above reports the very same dotted key with the very same reason, and
	// `warnIgnoredConfigOnce`'s latch collapses the two into one notice. A skip
	// for it was written and then deleted — mutating it out changed no output.
	for (const configKey of globalScopeOnlyDottedKeys) {
		const dotIndex = configKey.indexOf(".");
		if (dotIndex < 0) continue;
		if (!knownProjectKeys.has(configKey.slice(0, dotIndex))) continue;
		if (!hasFlagConfigPath(obj, configKey)) continue;
		warnUnhonoredKey(configKey, true);
	}

	const trivy = obj.trivy as PiLensProjectConfig["trivy"];
	const helm = obj.helm as PiLensProjectConfig["helm"];
	return {
		...(toolConfig === undefined ? {} : { tools: toolConfig }),
		...(startup === undefined ? {} : { startup }),
		...(Array.isArray(nonWriterTools)
			? { opaqueScan: { nonWriterTools: nonWriterTools as string[] } }
			: {}),
		ignore,
		ignoreScopes,
		rules,
		...(mutations as Pick<
			PiLensProjectConfig,
			"format" | "autofix" | "actionableWarnings"
		>),
		...(trivy === undefined ? {} : { trivy }),
		...(helm === undefined ? {} : { helm }),
		maxProjectFiles,
		reviewGraph,
		raw,
		configPath,
	};
}

function parseConfigFile(configPath: string): ParsedConfigFile {
	const { note, records: ignoredRecords } = ignoredRecordCollector(
		configPath,
		"project",
	);
	const outcome = readConfigDocument(configPath);
	if (outcome.status === "error") {
		// `{ parseError }`, not a pre-stringified message (#2431): the raw error
		// reaches one seam, which decides how much of a `JSON.parse`
		// `SyntaxError#message` (which embeds a snippet of the file being parsed)
		// survives into the sinks.
		note(
			{ parseError: outcome.error, sourceText: outcome.sourceText },
			"PILENS_CFG_0001",
		);
		return {
			config: EMPTY_PROJECT_CONFIG,
			records: NO_RECORDS,
			ignored: ignoredRecords(),
		};
	}
	// The file was stat'd as present by the discovery above, so `missing` here is
	// a delete that raced the read. Nothing to warn about — the next call
	// re-discovers and finds no config at all.
	if (outcome.status === "missing") {
		return {
			config: EMPTY_PROJECT_CONFIG,
			records: NO_RECORDS,
			ignored: NO_RECORDS,
		};
	}

	if (
		!outcome.value ||
		typeof outcome.value !== "object" ||
		Array.isArray(outcome.value)
	) {
		note("top-level value must be an object", "PILENS_CFG_0001");
		return {
			config: EMPTY_PROJECT_CONFIG,
			records: NO_RECORDS,
			ignored: ignoredRecords(),
		};
	}

	// Through the #2425 core (#2426): the value is validated against the
	// canonical schema before this loader's own field parsing sees it, so the
	// depth bound, the prototype-key policy and the declared `lsp.*` types apply
	// here exactly as they do in the LSP loader. `raw` is the VALIDATED value
	// rather than the parse output, which is the one place the field's
	// documented "the parsed JSON as-is" narrows: a `__proto__` key or a
	// 4000-deep blob no longer rides into `.raw`'s remaining consumer
	// (`effective-config.ts`'s tool lookup).
	const document: ConfigDocument = {
		tier: "project",
		file: configPath,
		location: projectLocationFor(configPath),
		value: outcome.value,
	};
	const resolved = resolveOnePiLensConfigDocument(document);
	// The records are RETURNED, not reported here (#2426 review round 3, F2):
	// this function's result is what the caller caches, and a cache HIT must
	// still report them every session — a call this function never makes on a
	// hit. Reporting here would fire only on a cache MISS (session 1), and
	// `resetProjectLensConfigCache` has no production caller, so every session
	// after the first silently lost the `config-deprecated` ledger row despite
	// the file still being the exact deprecated one on disk.
	const raw: unknown = resolved.value;
	// The legacy project projection owns the field-specific `rules.*` parser
	// contract. Keep the shared validation for every other section, but let this
	// parser see malformed rule entries so it can retain its established notices
	// instead of replacing them with a generic config-core record.
	const rawProject = outcome.value as Record<string, unknown>;
	const obj: Record<string, unknown> = {
		...resolved.value,
		...(rawProject.rules !== undefined ? { rules: rawProject.rules } : {}),
	};

	const config = parseProjectConfigFields(obj, note, raw, configPath, [
		document,
	]);
	return {
		config,
		records: resolved.records.filter(
			(record) => !record.key.startsWith("/rules/"),
		),
		ignored: ignoredRecords(),
	};
}
