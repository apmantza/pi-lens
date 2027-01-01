import * as fs from "node:fs";
import * as os from "node:os";
import { BoundedLruCache } from "../bounded-cache.js";
import * as path from "node:path";
import { realpathOrResolve, walkUpDirs } from "../path-utils.js";
import {
	findGoverningTsconfigDir,
	getDirectoryMarkers,
	registerWorkspaceTopologyReset,
} from "../workspace-topology.js";
import {
	currentResolverPass,
	observeResolverProjectFile,
	readResolverJson,
	resolverProjectFileSignature,
} from "./resolver-project-files.js";

export interface TsconfigPathMatcher {
	pattern: string;
	prefix: string;
	suffix: string;
	targets: string[];
}

interface TsconfigJson {
	extends?: string | string[];
	references?: Array<{ path?: string }>;
	include?: string[];
	compilerOptions?: {
		baseUrl?: string;
		paths?: Record<string, string[]>;
		rootDir?: string;
		outDir?: string;
		customConditions?: string[];
	};
}

interface ParsedConfig {
	/** The effective `baseUrl`, only when a config of the chain sets one. */
	baseUrl?: string | undefined;
	/** Targets as written, and the folder of the config that declares them. */
	paths?: Record<string, string[]>;
	pathsDir?: string | undefined;
	rootDir?: string;
	outDir?: string;
	customConditions?: string[];
	/** The folder each `include` entry starts in, from its declaring config. */
	includeRoots?: string[];
	references: string[];
}

const cache = new BoundedLruCache<string, TsconfigPathMatcher[]>(64);
const referencesCache = new BoundedLruCache<string, Map<string, string>>(64);
const packageImportOptionsCache = new BoundedLruCache<
	string,
	TsconfigPackageImportOptions
>(64);
registerWorkspaceTopologyReset(() => {
	cache.clear();
	referencesCache.clear();
	packageImportOptionsCache.clear();
});

/**
 * Strip the trailing commas JSONC allows (`[1, 2,]`), outside string literals so
 * a value like `"a, }"` survives. Input is already comment-free.
 */
function stripTrailingCommas(content: string): string {
	let output = "";
	let inString = false;
	for (let i = 0; i < content.length; i++) {
		const char = content[i];
		if (inString) {
			output += char;
			if (char === "\\") {
				output += content[i + 1] ?? "";
				i++;
			} else if (char === '"') {
				inString = false;
			}
			continue;
		}
		if (char === '"') {
			inString = true;
			output += char;
			continue;
		}
		if (char === ",") {
			let lookahead = i + 1;
			while (
				lookahead < content.length &&
				/\s/.test(content[lookahead] ?? "")
			) {
				lookahead++;
			}
			const next = content[lookahead];
			if (next === "}" || next === "]") continue;
		}
		output += char;
	}
	return output;
}

export function parseJsonc<T = TsconfigJson>(content: string): T {
	let output = "";
	let inString = false;
	let escaped = false;
	for (let i = 0; i < content.length; i++) {
		const char = content[i];
		const next = content[i + 1];
		if (inString) {
			output += char;
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			output += char;
		} else if (char === "/" && next === "/") {
			while (i < content.length && content[i] !== "\n") i++;
			output += "\n";
		} else if (char === "/" && next === "*") {
			i += 2;
			while (
				i < content.length &&
				!(content[i] === "*" && content[i + 1] === "/")
			)
				i++;
			i++;
		} else {
			output += char;
		}
	}
	// Text only: the reader decodes first (`readProjectJson` drops a BOM, #5980).
	return JSON.parse(stripTrailingCommas(output)) as T;
}

export function governingTsconfigDir(
	cwd: string,
	homeDir?: string,
): string | undefined {
	if (!currentResolverPass()) return findGoverningTsconfigDir(cwd, homeDir);
	return findGoverningTsconfigDir(cwd, homeDir, (dir) => {
		observeResolverProjectFile(path.join(dir, "tsconfig.json"));
	});
}

function configDependencyPaths(configPath: string): string[] {
	const paths = new Set<string>();
	const visit = (currentPath: string): void => {
		const normalized = path.resolve(currentPath);
		if (paths.has(normalized)) return;
		paths.add(normalized);
		const read = readResolverJson<TsconfigJson>(normalized, parseJsonc);
		if (read.kind !== "ok") return;
		const json = read.value;
		if (typeof json.extends === "string") {
			const parent = resolveExtends(normalized, json.extends);
			if (parent) visit(parent);
		}
		for (const reference of json.references ?? []) {
			if (typeof reference?.path !== "string") continue;
			const referenced = resolveReferenceConfig(normalized, reference.path);
			if (referenced) {
				visit(referenced);
				paths.add(path.join(path.dirname(referenced), "package.json"));
			}
		}
	};
	visit(configPath);
	return [...paths].sort((a, b) => a.localeCompare(b));
}

function dependencySignature(configPath: string): string {
	return configDependencyPaths(configPath)
		.map(
			(dependency) =>
				`${dependency}:${resolverProjectFileSignature(observeResolverProjectFile(dependency))}`,
		)
		.join("|");
}

function resolveExtends(configPath: string, value: string): string | undefined {
	if (!value.startsWith(".")) return undefined;
	const resolved = path.resolve(path.dirname(configPath), value);
	return resolved.toLowerCase().endsWith(".json")
		? resolved
		: `${resolved}.json`;
}

interface UnloadedExtends {
	configPath: string;
	/** The `extends` value as written. */
	target: string;
	/** Set when the target names a package with no install. */
	packageName?: string | undefined;
	/** Every config of the chain that did load, with its file signature. */
	loaded: ReadonlyMap<string, string>;
	/** The names of the compiler options those configs set. */
	options: ReadonlySet<string>;
}

/** The config the server uses for a file, and its `extends` that is missing. */
interface GoverningConfig {
	configPath: string;
	gap?: UnloadedExtends | undefined;
}

type InstalledLookup = (
	fromDir: string,
	packageName: string,
) => string | undefined | true;

function isFile(file: string): boolean {
	return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

/** The name in the nearest `package.json` at or above `dir`. */
function packageNameAbove(dir: string): string | undefined {
	for (const at of walkUpDirs(dir, { spelling: true })) {
		const manifest = path.join(at, "package.json");
		if (!isFile(manifest)) continue;
		const read = readResolverJson<{ name?: unknown }>(manifest, parseJsonc);
		const name = read.kind === "ok" ? read.value?.name : undefined;
		return typeof name === "string" ? name : undefined;
	}
	return undefined;
}

/**
 * Where one `extends` value leads: the config file to read next, `missing` when
 * TypeScript cannot load it (TS6053), or nothing when this cannot tell.
 */
function followExtends(
	configPath: string,
	target: string,
	installed: InstalledLookup,
): { next?: string | undefined; missing?: true; packageName?: string } {
	const fromDir = path.dirname(configPath);
	if (/^\.\.?\//.test(target)) {
		const exact = path.resolve(fromDir, target);
		const next = [exact, resolveExtends(configPath, target) ?? exact].find(
			isFile,
		);
		return next ? { next } : { missing: true };
	}
	const match = /^((?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*)(?:\/(.+))?$/.exec(
		target,
	);
	const packageName = match?.[1];
	// A package may name itself; its `exports` then resolve the target.
	if (!packageName || packageName === packageNameAbove(fromDir)) return {};
	const found = installed(fromDir, packageName);
	if (found === true) return {};
	if (!found) return { missing: true, packageName };
	const read = readResolverJson(path.join(found, "package.json"), parseJsonc);
	const known = read.kind === "ok" ? Object(read.value) : {};
	// Either field can name another file than the one looked for below.
	if (read.kind !== "missing" && read.kind !== "ok") return {};
	if ("exports" in known || "tsconfig" in known) return {};
	const base = path.join(found, match[2] ?? "tsconfig.json");
	const next = [base, `${base}.json`].find(isFile);
	return { next: next && realpathOrResolve(next) };
}

const NARROWING = ["files", "include", "exclude", "outDir", "declarationDir"];
const LEFT_OUT =
	/\.[cm]?jsx?$|[\\/](\.|\w+_(modules|components|packages)[\\/])/;

/**
 * Whether a config that sets none of those surely takes the file. Left out are
 * dot and package folders, one of two files that share a stem, and a script:
 * only `allowJs`, which a missing target may hold, adds it.
 */
function takenByDefault(configPath: string, filePath: string): boolean {
	const stem = (name: string) => name.replace(/(\.d)?\.[cm]?[jt]sx?$/, "");
	const own = stem(path.basename(filePath));
	const names = fs.readdirSync(path.dirname(filePath)).map(stem);
	const below = filePath.slice(path.dirname(configPath).length);
	return !LEFT_OUT.test(below) && names.filter((n) => n === own).length === 1;
}

/**
 * The config the server takes for one spelling of a file: the nearest
 * `tsconfig.json` or `jsconfig.json`. `gap` is set only when every config of its
 * chain is known, and the file is surely its own if another config is above it.
 */
function judgeChain(
	filePath: string,
	spelling: boolean,
	installed: InstalledLookup,
): GoverningConfig | undefined {
	const configs: string[] = [];
	const climb = { spelling, homeDir: os.homedir() };
	for (const dir of walkUpDirs(path.dirname(filePath), climb))
		for (const name of ["tsconfig.json", "jsconfig.json"])
			if (isFile(path.join(dir, name))) configs.push(path.join(dir, name));
	const [configPath, above] = configs;
	if (!configPath) return undefined;
	if (above && !takenByDefault(configPath, filePath)) return undefined;
	const loaded = new Map<string, string>();
	const options = new Set<string>();
	let gap: UnloadedExtends | undefined;
	const visit = (current: string): boolean => {
		if (loaded.has(current)) return true;
		loaded.set(current, resolverProjectFileSignature(current));
		const read = readResolverJson<TsconfigJson | null>(current, parseJsonc);
		const json = read.kind === "ok" ? read.value : undefined;
		// With references, another config may compile the file.
		if (!json || json.references?.length) return false;
		for (const name of Object.keys({ ...json, ...json.compilerOptions }))
			options.add(name);
		if (above && NARROWING.some((name) => options.has(name))) return false;
		return [json.extends ?? []].flat().every((target) => {
			if (typeof target !== "string") return false;
			const at = followExtends(current, target, installed);
			if (!at.missing) return at.next !== undefined && visit(at.next);
			const { packageName } = at;
			gap ??= { configPath, target, packageName, loaded, options };
			return true;
		});
	};
	return { configPath, gap: visit(configPath) ? gap : undefined };
}

/**
 * #6865: the config that governs `filePath`, and the first `extends` target of
 * its chain that does not load: a relative file that is absent, or a package
 * with no install. `installed` answers true when it cannot tell. The server
 * reads the path as it was opened, so the path and the real path must agree.
 */
export function governingExtends(
	filePath: string,
	installed: InstalledLookup,
): GoverningConfig | undefined {
	try {
		const opened = judgeChain(path.resolve(filePath), true, installed);
		const realPath = realpathOrResolve(filePath);
		if (!opened || realPath === path.resolve(filePath)) return opened;
		const real = judgeChain(realPath, false, installed);
		const configPath = opened.configPath;
		const other = real && realpathOrResolve(real.configPath);
		if (realpathOrResolve(configPath) !== other) return undefined;
		return opened.gap?.target === real?.gap?.target ? opened : { configPath };
	} catch {
		// none: a config that cannot be statted is unknown, not missing.
		return undefined;
	}
}

function readConfig(
	configPath: string,
	seen: Set<string>,
): ParsedConfig | undefined {
	const normalized = path.resolve(configPath);
	if (seen.has(normalized)) return undefined;
	seen.add(normalized);
	const read = readResolverJson<TsconfigJson>(normalized, parseJsonc);
	if (read.kind !== "ok") return undefined;
	const json = read.value;
	let inherited: ParsedConfig | undefined;
	if (typeof json.extends === "string") {
		const parentPath = resolveExtends(normalized, json.extends);
		if (parentPath) inherited = readConfig(parentPath, seen);
	}
	const options = json.compilerOptions;
	const baseUrl =
		typeof options?.baseUrl === "string"
			? path.resolve(path.dirname(normalized), options.baseUrl)
			: inherited?.baseUrl;
	const ownPaths =
		options?.paths && typeof options.paths === "object"
			? options.paths
			: undefined;
	const paths = ownPaths ?? inherited?.paths;
	const pathsDir = ownPaths ? path.dirname(normalized) : inherited?.pathsDir;
	const rootDir =
		typeof options?.rootDir === "string"
			? path.resolve(path.dirname(normalized), options.rootDir)
			: inherited?.rootDir;
	const outDir =
		typeof options?.outDir === "string"
			? path.resolve(path.dirname(normalized), options.outDir)
			: inherited?.outDir;
	const customConditions = Array.isArray(options?.customConditions)
		? options.customConditions
		: inherited?.customConditions;
	const includeRoots = Array.isArray(json.include)
		? json.include.flatMap((value) =>
				typeof value === "string"
					? (includeRoot(path.dirname(normalized), value) ?? [])
					: [],
			)
		: inherited?.includeRoots;
	const references = Array.isArray(json.references)
		? json.references
				.map((reference) => reference?.path)
				.filter(
					(value): value is string =>
						typeof value === "string" && value.startsWith("."),
				)
		: [];
	return {
		baseUrl,
		paths,
		pathsDir,
		rootDir,
		outDir,
		customConditions,
		includeRoots,
		references,
	};
}

function resolveReferenceConfig(
	configPath: string,
	value: string,
): string | undefined {
	const target = observeResolverProjectFile(
		path.resolve(path.dirname(configPath), value),
	);
	try {
		if (fs.statSync(target).isDirectory()) {
			observeResolverProjectFile(path.join(target, "tsconfig.json"));
			return getDirectoryMarkers(target).tsconfigPath;
		}
		if (fs.statSync(target).isFile()) return target;
	} catch {
		return undefined;
	}
	return undefined;
}

function includeRoot(configDir: string, pattern: string): string | undefined {
	const wildcard = pattern.search(/[*?]/);
	const prefix = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
	const trimmed = prefix.replace(/[\\/]+$/, ""); // NOSONAR S8786: a tsconfig include prefix, bounded only by the tsconfig file size; quadratic on a long slash run (#6253)
	if (!trimmed) return undefined;
	const resolved = path.resolve(configDir, trimmed);
	return path.extname(resolved) ? path.dirname(resolved) : resolved;
}

function firstSourceEntry(
	configPath: string,
	parsed: ParsedConfig,
): string | undefined {
	const configDir = path.dirname(configPath);
	const roots = [
		...(parsed.rootDir ? [parsed.rootDir] : []),
		...(parsed.includeRoots ?? []),
	];
	const candidates = [
		...roots.flatMap((root) => [
			path.join(root, "index.ts"),
			path.join(root, "index.tsx"),
		]),
		path.join(configDir, "src", "index.ts"),
		path.join(configDir, "src", "index.tsx"),
		path.join(configDir, "index.ts"),
		path.join(configDir, "index.tsx"),
	];
	for (const candidate of candidates) {
		try {
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch {
			// Try the next conventional entry.
		}
	}
	return undefined;
}

function collectReferencedProjects(
	configPath: string,
	result: Map<string, string>,
	visited: Set<string>,
): void {
	const normalized = path.resolve(configPath);
	if (visited.has(normalized)) return;
	visited.add(normalized);
	const parsed = readConfig(normalized, new Set());
	if (!parsed) return;
	for (const reference of parsed.references) {
		const referencedConfig = resolveReferenceConfig(normalized, reference);
		if (!referencedConfig) continue;
		const referenced = readConfig(referencedConfig, new Set());
		if (referenced) {
			const packageJsonPath = getDirectoryMarkers(
				path.dirname(referencedConfig),
			).packageJsonPath;
			const entry = firstSourceEntry(referencedConfig, referenced);
			if (packageJsonPath && entry) {
				// An unreadable adjacent package.json does not define a mapping.
				const pkg = readResolverJson<{ name?: unknown } | null>(
					packageJsonPath,
				);
				const name = pkg.kind === "ok" ? pkg.value?.name : undefined;
				if (typeof name === "string" && !result.has(name)) {
					result.set(name, entry);
				}
			}
		}
		collectReferencedProjects(referencedConfig, result, visited);
	}
}

/** Find and parse the nearest governing tsconfig, cached per importer directory. */
export function parseTsconfigPaths(
	cwd: string,
	homeDir = os.homedir(),
): TsconfigPathMatcher[] {
	const normalizedCwd = path.resolve(cwd);
	const configDir = governingTsconfigDir(normalizedCwd, homeDir);
	const configPath = configDir ? path.join(configDir, "tsconfig.json") : "";
	const signature = configPath ? dependencySignature(configPath) : "missing";
	const key = `${normalizedCwd}|${configPath}|${signature}`;
	const cached = cache.get(key);
	if (cached) return cached;
	// Home-guarding is enforced inside findGoverningTsconfigDir's walk itself
	// (via workspace-topology's shared isAtOrAboveHomeDir ceiling), so a hit
	// here is never at/above homeDir.
	if (!configDir) {
		cache.set(key, []);
		return [];
	}
	const parsed = readConfig(path.join(configDir, "tsconfig.json"), new Set());
	// `tsc`: targets start at `baseUrl`, else at the declaring config's folder.
	const targetBase = parsed?.baseUrl ?? parsed?.pathsDir ?? configDir;
	const matchers = Object.entries(parsed?.paths ?? {})
		.filter(
			(entry): entry is [string, string[]] =>
				Array.isArray(entry[1]) &&
				entry[1].every((target) => typeof target === "string"),
		)
		.map(([pattern, targets]) => {
			const star = pattern.indexOf("*");
			return {
				pattern,
				prefix: star === -1 ? pattern : pattern.slice(0, star),
				suffix: star === -1 ? "" : pattern.slice(star + 1),
				targets: targets.map((target) => path.resolve(targetBase, target)),
			};
		})
		.sort((a, b) => b.prefix.length - a.prefix.length);
	cache.set(key, matchers);
	return matchers;
}

/** Apply the longest matching paths pattern and substitute its single `*`. */
export function aliasedImportTargets(
	specifier: string,
	importerDir: string,
): string[] {
	for (const matcher of parseTsconfigPaths(importerDir)) {
		if (
			!specifier.startsWith(matcher.prefix) ||
			!specifier.endsWith(matcher.suffix)
		)
			continue;
		const wildcard = specifier.slice(
			matcher.prefix.length,
			specifier.length - matcher.suffix.length,
		);
		if (!matcher.pattern.includes("*") && wildcard) continue;
		return matcher.targets.map((target) => target.replaceAll("*", wildcard));
	}
	return [];
}

/** Resolve an exact package-name import through the governing config's project references. */
export function referencedProjectImportTarget(
	specifier: string,
	importerDir: string,
): string | undefined {
	const normalizedImporterDir = path.resolve(importerDir);
	const governingDir = governingTsconfigDir(normalizedImporterDir);
	const governingPath = governingDir
		? path.join(governingDir, "tsconfig.json")
		: "";
	const key = `${normalizedImporterDir}|${governingPath}|${governingPath ? dependencySignature(governingPath) : "missing"}`;
	let projects = referencesCache.get(key);
	if (!projects) {
		projects = new Map();
		const configDir = governingDir;
		if (configDir) {
			collectReferencedProjects(
				path.join(configDir, "tsconfig.json"),
				projects,
				new Set(),
			);
		}
		referencesCache.set(key, projects);
	}
	return projects.get(specifier);
}

export interface TsconfigPackageImportOptions {
	customConditions: readonly string[];
	rootDir?: string;
	outDir?: string;
}

/**
 * Package-import conditions and output-to-source mapping from the governing
 * tsconfig, using the same config reader and cache signature as the `paths`
 * resolver (#6444).
 */
export function tsconfigPackageImportOptions(
	importerDir: string,
	homeDir = os.homedir(),
): TsconfigPackageImportOptions {
	const normalizedDir = path.resolve(importerDir);
	const configDir = governingTsconfigDir(normalizedDir, homeDir);
	const configPath = configDir ? path.join(configDir, "tsconfig.json") : "";
	const signature = configPath ? dependencySignature(configPath) : "missing";
	const key = `${normalizedDir}|${configPath}|${signature}`;
	const cached = packageImportOptionsCache.get(key);
	if (cached) return cached;
	const options: TsconfigPackageImportOptions = configDir
		? (() => {
				const parsed = readConfig(configPath, new Set());
				return {
					customConditions: parsed?.customConditions ?? [],
					...(parsed?.rootDir ? { rootDir: parsed.rootDir } : {}),
					...(parsed?.outDir ? { outDir: parsed.outDir } : {}),
				};
			})()
		: { customConditions: [] };
	packageImportOptionsCache.set(key, options);
	return options;
}

export function clearTsconfigPathsCache(): void {
	cache.clear();
	referencesCache.clear();
	packageImportOptionsCache.clear();
}
