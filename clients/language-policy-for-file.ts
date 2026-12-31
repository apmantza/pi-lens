/**
 * The `languages.<id>` policy (#195) for a seam with no dispatch context:
 * the formatter and autofix seams. They cannot import dispatch's resolver
 * (`rule-policy -> dispatch types -> dispatcher -> widget-state ->
 * formatters` is a cycle), so this resolves from the file's directory,
 * which layers the same config chain.
 *
 * CACHED like the formatter's detection cache (#1603): one resolved map
 * (#195's `ResolvedLanguagePolicyMap`) per directory, with NO filesystem
 * access on a hit. A config file pi writes clears it
 * (`invalidateLanguagePolicyCacheForPath`, from the write-result seam), and
 * so does session start. A config file edited outside pi is read at the
 * next session, the formatter cache's documented limitation.
 */

import * as path from "node:path";
import { basename, dirname, isAbsolute, join } from "node:path";
import { BoundedLruCache } from "./bounded-cache.js";
import { normalizeFilePath, normalizeMapKey } from "./path-utils.js";
import {
	GLOBAL_CONFIG_LOCATIONS,
	getPiLensGlobalConfigPath,
	holdsCanonicalProjectConfig,
	PROJECT_CONFIG_LOCATIONS,
} from "./config-locations.js";
import {
	type PiLensConfigResolution,
	resolvePiLensConfig,
} from "./config-resolve.js";
import { getGlobalPiLensDir } from "./file-utils.js";
import {
	type FileLanguagePolicy,
	type LanguageConfig,
	languageConfigOf,
	languagePolicyForFile,
} from "./language-config.js";

/** One cached resolution and its validated `languages` map. */
interface CachedLanguageConfig {
	readonly resolution: PiLensConfigResolution;
	readonly config: LanguageConfig | undefined;
}

/** Directories held at once. A miss re-resolves; nothing is ever stale. */
const LANGUAGE_CONFIG_CACHE_ENTRIES = 256;

const languageConfigCache = new BoundedLruCache<string, CachedLanguageConfig>(
	LANGUAGE_CONFIG_CACHE_ENTRIES,
);

/** Hits and misses since the last reset, for tests. */
const cacheCounters = { hits: 0, misses: 0 };

/** The cached (or freshly resolved) policy map for `filePath`'s directory. */
function cachedLanguageConfig(filePath: string): CachedLanguageConfig {
	const dir = dirname(path.resolve(filePath));
	// One entry per directory identity, however the path is spelled.
	const key = normalizeMapKey(dir);
	const cached = languageConfigCache.get(key);
	if (cached) {
		cacheCounters.hits += 1;
		return cached;
	}
	cacheCounters.misses += 1;
	const resolution = resolvePiLensConfig({
		cwd: dir,
		globalDir: getGlobalPiLensDir(),
		globalConfigPath: getPiLensGlobalConfigPath(),
		excludeLegacyProjectDocuments: holdsCanonicalProjectConfig(dir),
	});
	const entry: CachedLanguageConfig = {
		resolution,
		config: languageConfigOf(resolution).config,
	};
	languageConfigCache.set(key, entry);
	return entry;
}

/** A governing policy, with the resolution a consumer reports against. */
export interface FilePolicyResolution {
	readonly match: FileLanguagePolicy;
	readonly resolution: PiLensConfigResolution;
}

/**
 * The policy governing `filePath`, or undefined for the default path. A
 * consumer reports its own fields; malformed keys are the LSP loader's.
 */
export function languagePolicyForFilePath(
	filePath: string,
): FilePolicyResolution | undefined {
	const { resolution, config } = cachedLanguageConfig(filePath);
	const match = languagePolicyForFile(config, filePath);
	return match ? { match, resolution } : undefined;
}

/** File names a project config location can have (`.pi-lens.json`, ...). */
const PROJECT_CONFIG_BASENAMES: ReadonlySet<string> = new Set(
	PROJECT_CONFIG_LOCATIONS.map((location) => basename(location.relativePath)),
);

/** True when `filePath` is a location a resolution reads config from. */
function isConfigLocation(filePath: string): boolean {
	if (PROJECT_CONFIG_BASENAMES.has(basename(filePath))) return true;
	// Path identity, not a spelling compare: a write that names the global
	// config through a link, or on win32 with another drive-letter case, is
	// still that config (#2556). The written path's identity is derived once.
	// An absolute spelling reaches the key as written: a lexical fold first
	// would resolve a `..` after a link the way no kernel does.
	const keyOf = (spelled: string): string =>
		normalizeFilePath(isAbsolute(spelled) ? spelled : path.resolve(spelled));
	const written = keyOf(filePath);
	const isWritten = (candidate: string): boolean =>
		keyOf(candidate) === written;
	if (isWritten(getPiLensGlobalConfigPath())) return true;
	const globalDir = getGlobalPiLensDir();
	return GLOBAL_CONFIG_LOCATIONS.some((location) =>
		isWritten(join(globalDir, location.relativePath)),
	);
}

/**
 * Drop every cached policy when pi writes a config file. Called by the
 * write-result seam beside `invalidateFormatterCacheForPath`.
 */
export function invalidateLanguagePolicyCacheForPath(filePath: string): void {
	if (isConfigLocation(filePath)) languageConfigCache.clear();
}

/** Session start: drop every cached policy, so outside edits are read. */
export function resetLanguagePolicyCache(): void {
	languageConfigCache.clear();
}

/** Test seam: the cache's hit and miss counts since the last reset. */
export function _languagePolicyCacheCountsForTests(): {
	hits: number;
	misses: number;
} {
	return { ...cacheCounters };
}

/** Test seam: drop every cached policy and zero the counters. */
export function _resetLanguagePolicyCacheForTests(): void {
	languageConfigCache.clear();
	cacheCounters.hits = 0;
	cacheCounters.misses = 0;
}
