/**
 * Workspace / monorepo module scanner
 *
 * Detects monorepo structure from common manifest files and builds a
 * module-level dependency graph for cascade downstream analysis.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	hasCargoWorkspaceTable,
	readCargoDependencyNames,
	readCargoPackageName,
	readCargoWorkspaceMembers,
} from "../cargo-manifest.js";
import {
	getProjectIgnoreMatcher,
	isExcludedDirName,
	type ProjectIgnoreMatcher,
} from "../file-utils.js";
import { isWithinForm, normalizeMapKey, toPosix } from "../path-utils.js";
import { isJstsFactFile } from "../file-kinds.js";
import { getWorkspaceManifestMarkers } from "../workspace-topology.js";
import {
	currentResolverPass,
	hasWorkspaceManifest,
	includeResolverProjectFiles,
	observeResolverProjectFile,
	readResolverJson,
	readResolverText,
	readResolverWorkspaceMembers,
	type ResolverInputStamp,
	type ResolverProjectFiles,
	resolverProjectFilesFresh,
	withResolverProjectFiles,
} from "./resolver-project-files.js";

export interface WorkspaceModule {
	name: string;
	root: string;
	relativePath: string;
	entrypoints: string[];
	internalDeps: string[];
	externalDeps: string[];
}

export interface ModuleGraph {
	root: string;
	modules: Map<string, WorkspaceModule>;
	/** module name → dependent module names */
	dependents: Map<string, string[]>;
}

type WorkspaceType = "pnpm" | "npm" | "cargo" | "go";

type PackageJson = {
	name?: string;
	main?: string;
	workspaces?: string[] | { packages?: string[] };
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
};

// Non-JS/TS source extensions; the JS/TS family answers through the
// registry seam (`isJstsFactFile`, file-kinds.ts) (#5446: the hand-spelled
// `.ts/.tsx/.js/.jsx` entries left `.mts`/`.cts`/`.mjs`/`.cjs` out).
const SOURCE_EXTS = new Set([
	".py",
	".go",
	".rs",
	".rb",
	".cpp",
	".c",
	".cc",
	".h",
	".hpp",
]);

function readJsonSafe(filePath: string): PackageJson | undefined {
	const read = readResolverJson<PackageJson>(filePath);
	return read.kind === "ok" ? read.value : undefined;
}

/**
 * Presence checks for the four workspace-manifest markers are sourced from
 * the shared workspace-topology marker index (#806) — one `readdir` pass at
 * `cwd` collects them alongside `.pi-lens.json`/`tsconfig.json` other
 * consumers need for the SAME directory, instead of four independent
 * `existsSync` probes. Manifest CONTENT (workspace globs, the `[workspace]`
 * TOML section, the `workspaces` package.json field) is still read and
 * parsed here — the topology index only answers "is the marker present".
 */
function detectWorkspaceType(cwd: string): WorkspaceType | null {
	const markers = getWorkspaceManifestMarkers(cwd);
	if (markers.hasPnpmWorkspaceYaml) return "pnpm";
	if (markers.hasGoWork) return "go";
	if (markers.hasCargoToml) {
		const content = readResolverText(path.join(cwd, "Cargo.toml")).text;
		// The shared presence check (#2498) — see its own doc comment in
		// cargo-manifest.ts for why a bare `.includes`/regex reimplementation
		// of this test is wrong (comment/sentinel handling).
		if (content !== undefined && hasCargoWorkspaceTable(content)) {
			return "cargo";
		}
	}
	if (markers.hasPackageJson) {
		const pkgJson = readJsonSafe(path.join(cwd, "package.json"));
		const workspaces = normalizeWorkspacePatterns(pkgJson?.workspaces);
		if (workspaces.length > 0) return "npm";
	}
	return null;
}

function stripQuotes(value: string): string {
	return value.trim().replace(/^['"]|['"]$/g, "");
}

function normalizeWorkspacePatterns(
	value: PackageJson["workspaces"],
): string[] {
	if (Array.isArray(value)) return value.map(stripQuotes).filter(Boolean);
	if (value?.packages && Array.isArray(value.packages)) {
		return value.packages.map(stripQuotes).filter(Boolean);
	}
	return [];
}

function expandWorkspacePattern(cwd: string, pattern: string): string[] {
	const normalized = toPosix(stripQuotes(pattern.trim()));
	if (!normalized || normalized.startsWith("!")) return [];

	const starIndex = normalized.indexOf("*");
	if (starIndex === -1) {
		const root = path.resolve(cwd, normalized);
		return hasWorkspaceManifest(root) ? [root] : [];
	}

	// Support the common workspace forms: packages/* and apps/*.
	const prefix = normalized.slice(0, starIndex).replace(/\/$/, "");
	const baseDir = path.resolve(cwd, prefix || ".");
	return readResolverWorkspaceMembers(cwd, baseDir);
}

function depsFromPackageJson(pkgJson: PackageJson): string[] {
	return Object.keys({
		...pkgJson.dependencies,
		...pkgJson.devDependencies,
		...pkgJson.peerDependencies,
	});
}

function extractYamlList(content: string, key: string): string[] {
	const values: string[] = [];
	let inList = false;
	for (const rawLine of content.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		if (!inList) {
			if (trimmed === `${key}:`) inList = true;
			continue;
		}
		if (trimmed.startsWith("-")) {
			const value = stripQuotes(trimmed.slice(1).trim()).replace(/\/$/, "");
			if (value) values.push(value);
			continue;
		}
		// A new top-level key ends the list.
		if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t")) break;
	}
	return values;
}

function moduleFromPackageJson(
	cwd: string,
	pkgRoot: string,
): WorkspaceModule | null {
	const pkgJson = readJsonSafe(path.join(pkgRoot, "package.json")) as
		| PackageJson
		| undefined;
	if (!pkgJson?.name) return null;
	return {
		name: pkgJson.name,
		root: normalizeMapKey(pkgRoot),
		relativePath: toPosix(path.relative(cwd, pkgRoot)),
		entrypoints: pkgJson.main ? [pkgJson.main] : ["index.js"],
		internalDeps: [],
		externalDeps: depsFromPackageJson(pkgJson),
	};
}

function scanPnpmModules(cwd: string): WorkspaceModule[] {
	const content = readResolverText(path.join(cwd, "pnpm-workspace.yaml")).text;
	if (content === undefined) return [];
	return extractYamlList(content, "packages")
		.flatMap((pattern) => expandWorkspacePattern(cwd, pattern))
		.map((pkgRoot) => moduleFromPackageJson(cwd, pkgRoot))
		.filter((mod): mod is WorkspaceModule => mod !== null);
}

function scanNpmModules(cwd: string): WorkspaceModule[] {
	const pkgJson = readJsonSafe(path.join(cwd, "package.json")) as
		| PackageJson
		| undefined;
	const patterns = normalizeWorkspacePatterns(pkgJson?.workspaces);
	return patterns
		.flatMap((pattern) => expandWorkspacePattern(cwd, pattern))
		.map((pkgRoot) => moduleFromPackageJson(cwd, pkgRoot))
		.filter((mod): mod is WorkspaceModule => mod !== null);
}

function scanCargoModules(cwd: string): WorkspaceModule[] {
	const rootToml = readResolverText(path.join(cwd, "Cargo.toml")).text;
	if (rootToml === undefined) return [];

	const modules: WorkspaceModule[] = [];
	for (const member of readCargoWorkspaceMembers(rootToml)) {
		const pkgRoot = path.resolve(cwd, member);
		const memberToml = readResolverText(path.join(pkgRoot, "Cargo.toml")).text;
		if (memberToml === undefined) continue;
		const name = readCargoPackageName(memberToml);
		if (!name) continue;
		modules.push({
			name,
			root: normalizeMapKey(pkgRoot),
			relativePath: toPosix(path.relative(cwd, pkgRoot)),
			entrypoints: ["src/lib.rs", "src/main.rs"],
			internalDeps: [],
			externalDeps: readCargoDependencyNames(memberToml),
		});
	}
	return modules;
}

function scanGoModules(cwd: string): WorkspaceModule[] {
	const content = readResolverText(path.join(cwd, "go.work")).text;
	if (content === undefined) return [];
	const modules: WorkspaceModule[] = [];
	for (const [, dir] of content.matchAll(/(?:^|\s)(\.\/?[^\s)]+)/gm)) {
		if (!dir) continue;
		const pkgRoot = path.resolve(cwd, dir);
		const name = readResolverText(path.join(pkgRoot, "go.mod")).text?.match(
			/^module\s+(\S+)/m,
		)?.[1];
		if (!name) continue;
		modules.push({
			name,
			root: normalizeMapKey(pkgRoot),
			relativePath: toPosix(path.relative(cwd, pkgRoot)),
			entrypoints: ["."],
			internalDeps: [],
			externalDeps: [],
		});
	}
	return modules;
}

function resolveInternalDeps(modules: WorkspaceModule[]): void {
	const nameSet = new Set(modules.map((m) => m.name));
	for (const mod of modules) {
		const internal: string[] = [];
		const external: string[] = [];
		for (const dep of mod.externalDeps) {
			if (nameSet.has(dep)) internal.push(dep);
			else external.push(dep);
		}
		mod.internalDeps = internal;
		mod.externalDeps = external;
	}
}

function buildDependents(modules: WorkspaceModule[]): Map<string, string[]> {
	const dependents = new Map<string, string[]>();
	for (const mod of modules) {
		for (const dep of mod.internalDeps) {
			const list = dependents.get(dep) ?? [];
			list.push(mod.name);
			dependents.set(dep, list);
		}
	}
	return dependents;
}

interface ModuleGraphSnapshot {
	cwd: string;
	graph: ModuleGraph | null;
	files: ResolverProjectFiles;
}

let _moduleGraphCache: ModuleGraphSnapshot | null = null;
const moduleGraphsByResolverPass = new WeakMap<object, ModuleGraphSnapshot>();

function scanWorkspaceModules(
	cwd: string,
	type: WorkspaceType,
): WorkspaceModule[] {
	switch (type) {
		case "pnpm":
			return scanPnpmModules(cwd);
		case "npm":
			return scanNpmModules(cwd);
		case "cargo":
			return scanCargoModules(cwd);
		case "go":
			return scanGoModules(cwd);
	}
}

function readModuleGraph(cwd: string): ModuleGraphSnapshot {
	const files = new Map<string, ResolverInputStamp>();
	const graph = withResolverProjectFiles(files, () => {
		// An absent marker can become a higher-priority workspace manifest.
		for (const name of [
			"pnpm-workspace.yaml",
			"go.work",
			"Cargo.toml",
			"package.json",
		]) {
			observeResolverProjectFile(path.join(cwd, name));
		}
		const type = detectWorkspaceType(cwd);
		if (!type) return null;
		const modules = scanWorkspaceModules(cwd, type);
		if (modules.length === 0) return null;
		resolveInternalDeps(modules);
		return {
			root: cwd,
			modules: new Map(modules.map((m) => [m.name, m])),
			dependents: buildDependents(modules),
		};
	});
	return { cwd, graph, files };
}

/** Build or reuse the module-level dependency graph for this workspace. */
export function buildModuleGraph(cwd: string): ModuleGraph | null {
	const pass = currentResolverPass();
	const inPass = pass && moduleGraphsByResolverPass.get(pass);
	if (inPass?.cwd === cwd) return inPass.graph;

	const cached = _moduleGraphCache;
	// An impact query can warm this cache before the review graph has seen
	// any bare imports. Validate its root and member stamps before recording
	// those imports, then reuse the answer once per build, including misses.
	const entry =
		cached?.cwd === cwd && (!pass || resolverProjectFilesFresh(cached.files))
			? cached
			: readModuleGraph(cwd);
	if (entry.graph || cached?.cwd === cwd) {
		_moduleGraphCache = entry.graph ? entry : null;
	}
	if (pass) {
		includeResolverProjectFiles(entry.files);
		moduleGraphsByResolverPass.set(pass, entry);
	}
	return entry.graph;
}

export function clearModuleGraphCache(): void {
	_moduleGraphCache = null;
	_moduleSourceFilesMemo.clear();
}

/**
 * Find the module that owns a given file path.
 */
export function findModuleForPath(
	graph: ModuleGraph,
	filePath: string,
): WorkspaceModule | undefined {
	const normalized = normalizeMapKey(filePath);
	let best: WorkspaceModule | undefined;
	for (const mod of graph.modules.values()) {
		if (isWithinForm(normalized, mod.root)) {
			if (!best || mod.root.length > best.root.length) best = mod;
		}
	}
	return best;
}

/**
 * Get all transitive downstream dependent module names for a given module.
 */
export function getDownstreamModules(
	graph: ModuleGraph,
	moduleName: string,
): string[] {
	const downstream = new Set<string>();
	const queue = [moduleName];
	while (queue.length > 0) {
		const current = queue.shift()!;
		for (const dep of graph.dependents.get(current) ?? []) {
			if (!downstream.has(dep)) {
				downstream.add(dep);
				queue.push(dep);
			}
		}
	}
	return [...downstream];
}

/**
 * Memo for {@link getModuleSourceFiles} (#1137 remnant, #1318 slice 2). The
 * sole caller is the cascade's per-downstream-module loop
 * (`review-graph/query.ts`), which runs on EVERY edited file — so a monorepo
 * edit re-walked every downstream module's directory tree (recursive
 * `readdirSync`, depth ≤4) even though module file lists almost never change.
 * Keyed by normalized module root; bounded by the workspace's module count
 * (itself bounded by the glob-expansion caps above). Invalidation rides
 * existing freshness seams, no new scheme:
 * - every directory the walk VISITED is re-stat'd by mtimeMs (the repo's
 *   cheap freshness tier, same class as the ancestor-directory-mtime
 *   validation in project-config discovery) — a file add/remove/rename in any
 *   directory that contributed to the result changes that dir's mtime. Recent
 *   stamps are treated as unverifiable because filesystem mtime granularity
 *   can alias a write with the preceding walk;
 * - the ignore matcher is compared by object identity —
 *   `getProjectIgnoreMatcher` returns a fresh object whenever a
 *   `.gitignore`/`.pi-lens.json`/global-config input's size:mtimeMs changes,
 *   so ignore-rule edits re-walk too.
 * Cleared with the module-graph cache (`clearModuleGraphCache`).
 */
interface ModuleSourceFilesMemoEntry {
	files: string[];
	maxFiles: number;
	dirs: Array<{ dir: string; mtimeMs: number; stampedAt: number }>;
	matcher: ProjectIgnoreMatcher;
}
const _moduleSourceFilesMemo = new Map<string, ModuleSourceFilesMemoEntry>();
const MTIME_GRANULARITY_GUARD_MS = 2_000;

function isMemoEntryFresh(entry: ModuleSourceFilesMemoEntry): boolean {
	const validatedAt = Date.now();
	for (const { dir, mtimeMs, stampedAt } of entry.dirs) {
		if (validatedAt - stampedAt < MTIME_GRANULARITY_GUARD_MS) return false;
		try {
			if (fs.statSync(dir).mtimeMs !== mtimeMs) return false;
		} catch {
			return false;
		}
	}
	return true;
}

/**
 * Get representative source files in a module. Memoized per module root (see
 * above) — the returned array is a copy; mutating it does not affect the memo.
 */
export function getModuleSourceFiles(
	moduleRoot: string,
	maxFiles = 20,
): string[] {
	const root = normalizeMapKey(moduleRoot);
	const ignoreMatcher = getProjectIgnoreMatcher(root);
	const cached = _moduleSourceFilesMemo.get(root);
	if (
		cached &&
		cached.maxFiles === maxFiles &&
		cached.matcher === ignoreMatcher &&
		isMemoEntryFresh(cached)
	) {
		return [...cached.files];
	}

	const files: string[] = [];
	const dirs: Array<{ dir: string; mtimeMs: number; stampedAt: number }> = [];
	let allDirsStamped = true;
	const visit = (dir: string, depth: number): void => {
		if (files.length >= maxFiles || depth > 4) return;
		let entries: fs.Dirent[] = [];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		// Stamp AFTER the readdir: a change landing between readdir and stat
		// records the newer mtime, so validation re-walks (fail-safe direction).
		try {
			dirs.push({
				dir,
				mtimeMs: fs.statSync(dir).mtimeMs,
				stampedAt: Date.now(),
			});
		} catch {
			allDirsStamped = false;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (files.length >= maxFiles) break;
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (
					!isExcludedDirName(entry.name) &&
					!ignoreMatcher.isIgnored(fullPath, true)
				) {
					visit(fullPath, depth + 1);
				}
				continue;
			}
			if (!entry.isFile()) continue;
			// #1974: extension gate before isIgnored — isIgnored recompiles
			// minimatch patterns per ancestor dir per call, so it should only run
			// for files the cheap extension check already flags as source.
			if (
				!SOURCE_EXTS.has(path.extname(entry.name).toLowerCase()) &&
				!isJstsFactFile(entry.name)
			)
				continue;
			if (ignoreMatcher.isIgnored(fullPath, false)) continue;
			files.push(normalizeMapKey(fullPath));
		}
	};
	visit(root, 0);
	if (allDirsStamped) {
		_moduleSourceFilesMemo.set(root, {
			files: [...files],
			maxFiles,
			dirs,
			matcher: ignoreMatcher,
		});
	}
	return files;
}
