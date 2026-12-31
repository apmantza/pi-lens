/**
 * Internal-import resolution-to-file for tree-sitter languages (#249 follow-up).
 *
 * The review graph extracts import SOURCES per language (IMPORT_QUERIES), but a
 * raw source string ("os.path", "./foo", "github.com/me/p/pkg") isn't a graph
 * edge until it's resolved to an in-project FILE. jsts (localImportToFile) and
 * cxx (#include) already do this; these resolvers extend it to the tree-sitter
 * languages where an import maps cleanly to a file:
 *
 *   - relative file paths   : ruby (require_relative), zig (@import), bash
 *                             (source/.), dart (relative and own-package `import`)
 *   - package/module roots  : python (dotted → package file), java (package →
 *                             source-root file), go (import path → package DIR's
 *                             .go files)
 *
 * Languages whose imports are NOT a 1:1 file concept (rust mod-system,
 * c#/swift namespaces, kotlin/elixir multi-symbol files) are intentionally not
 * resolved — they stay honest `external:` nodes rather than misleading edges.
 *
 * Every resolver is pure + existence-checked + confined to `cwd`: an
 * unresolvable source returns `[]` and the caller keeps the unresolved node, so
 * a wrong guess can never fabricate an edge to a file that isn't there.
 */

import type {
	ImportRef,
	PythonBinding,
} from "../tree-sitter-symbol-extractor.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { load as loadYaml } from "../deps/js-yaml.js";
import { isJstsFactFile } from "../file-kinds.js";
import { isUnderDir, normalizeMapKey, walkUpDirs } from "../path-utils.js";
import {
	observeResolverProjectFile,
	readResolverJson,
	readResolverText,
} from "./resolver-project-files.js";
import {
	aliasedImportTargets,
	referencedProjectImportTarget,
	tsconfigPackageImportOptions,
} from "./tsconfig-paths.js";
import { buildModuleGraph, type WorkspaceModule } from "./workspace-modules.js";

/**
 * True when `p` is inside (or equal to) `cwd` — blocks resolution escaping the
 * workspace. `isUnderDir` canonicalizes both sides (#4101): `p` is often
 * derived from a canonical key (`normalizeMapKey`) while `cwd` is the caller's
 * spelling of the root, and a lexical compare of the two dropped every edge
 * when that spelling went through an 8.3 name, a junction or a subst drive.
 * It does filesystem work, so callers stat first and ask this last.
 */
function isWithin(cwd: string, p: string): boolean {
	return isUnderDir(path.resolve(p), path.resolve(cwd));
}

/**
 * #6541: files {@link importWouldResolveTo} asks about as if they were still
 * on disk, by key, and their names. Set only for the length of one synchronous
 * resolve.
 */
let assumed: { names: Set<string>; keys: Set<string> } | undefined;

function isFile(p: string): boolean {
	// The name first: the key costs a realpath.
	if (
		assumed?.names.has(path.basename(p).toLowerCase()) &&
		assumed.keys.has(normalizeMapKey(p))
	)
		return true;
	try {
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
}

function isDir(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** First candidate that exists as a file within cwd, normalized — or []. */
function firstExistingFile(cwd: string, candidates: string[]): string[] {
	for (const c of candidates) {
		if (isFile(c) && isWithin(cwd, c)) return [normalizeMapKey(c)];
	}
	return [];
}

/** All `ext` files directly in `dir` (non-recursive), normalized — or []. */
function sourceFilesIn(cwd: string, dir: string, ext: string): string[] {
	if (!isDir(dir) || !isWithin(cwd, dir)) return [];
	try {
		return fs
			.readdirSync(dir)
			.filter((n) => n.endsWith(ext))
			.map((n) => normalizeMapKey(path.join(dir, n)))
			.sort();
	} catch {
		return [];
	}
}

/** Resolve a path-ish source relative to the importing file's directory. */
function resolveRelative(
	cwd: string,
	filePath: string,
	source: string,
	exts: string[],
): string[] {
	const base = path.resolve(path.dirname(filePath), source);
	return firstExistingFile(cwd, [base, ...exts.map((e) => base + e)]);
}

/** The `name` of a pubspec.yaml, or undefined when it cannot be read. */
function pubspecName(manifestPath: string): string | undefined {
	try {
		const read = readResolverText(manifestPath);
		if (read.kind !== "ok") throw new Error(read.kind);
		return (loadYaml(read.text) as { name?: string } | null)?.name;
	} catch (err) {
		recordDegradationOnce({
			kind: "review-graph-manifest-unreadable",
			subject: manifestPath,
			reason: err instanceof Error ? err.message : String(err),
		});
		return undefined;
	}
}

/** #6706: `package:<own name>/x` is `lib/x` of the nearest pubspec.yaml. */
function resolveDartPackage(
	cwd: string,
	filePath: string,
	source: string,
): string[] {
	const [name, ...rest] = source.slice("package:".length).split("/");
	for (const dir of walkUpDirs(path.dirname(filePath))) {
		const manifest = observeResolverProjectFile(path.join(dir, "pubspec.yaml"));
		if (!isFile(manifest)) {
			// Only an absent manifest lets the walk go on (#6706); what is there
			// but is no file fails the read below, on the record.
			try {
				if (!fs.statSync(manifest, { throwIfNoEntry: false })) continue;
			} catch (err) {
				recordDegradationOnce({
					kind: "review-graph-manifest-unreadable",
					subject: manifest,
					reason: err instanceof Error ? err.message : String(err),
				});
				return [];
			}
		}
		return pubspecName(manifest) === name
			? firstExistingFile(cwd, [path.join(dir, "lib", ...rest)])
			: [];
	}
	return [];
}

function resolveDart(cwd: string, filePath: string, source: string): string[] {
	// dart: is the SDK; another package: is a pub dependency.
	if (source.startsWith("dart:")) return [];
	if (source.startsWith("package:"))
		return resolveDartPackage(cwd, filePath, source);
	return resolveRelative(cwd, filePath, source, [".dart"]);
}

// --- JS/TS -------------------------------------------------------------------

// TS-as-ESM sources commonly write `import { x } from "./service.js"` while
// the real file on disk is `service.ts` (Node's ESM resolver requires the
// RUNTIME extension in the specifier, which is `.js` even for a `.ts` source —
// this repo's own `clients/**/*.ts` does this throughout). Stripping a known
// JS/TS extension via `isJstsFactFile` before re-appending candidate extensions
// lets that universal pattern resolve to the real source file. Both the cold
// resolver and builder.ts's warm `localImportToFile` share `jsTsCandidatePaths`
// (#694).
const JSTS_TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"].filter((ext) =>
	isJstsFactFile(`a${ext}`),
);
const JSTS_JS_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs"].filter((ext) =>
	isJstsFactFile(`a${ext}`),
);
const JSTS_INDEX_FILES = [...JSTS_TS_EXTENSIONS, ...JSTS_JS_EXTENSIONS].map(
	(ext) => `index${ext}`,
);

function stripJstsExtension(specifier: string): string {
	return isJstsFactFile(specifier)
		? specifier.slice(0, -path.extname(specifier).toLowerCase().length)
		: specifier;
}

/**
 * Ordered candidate list for resolving a relative JS/TS import specifier
 * (already resolved to an absolute base path) to an on-disk file, with
 * SOURCE-TWIN PREFERENCE (#694): on a repo that compiles in place, `./foo.js`
 * commonly has BOTH the written `foo.js` (compiled artifact) and a `foo.ts`
 * source sitting next to it. Trying the `.ts`/`.tsx` (or `.mts`/`.cts` for an
 * `.mjs`/`.cjs` specifier) twin BEFORE the literal/compiled extension means
 * the edge lands on the file developers actually edit; the compiled artifact
 * is only used when no source twin exists on disk (pure-JS projects, vendored
 * `.js`, or a genuinely JS-only import). Every candidate is still
 * existence-checked by the caller — a wrong guess can never fabricate an edge
 * to a file that isn't there, it just tries the next candidate.
 *
 * Shared between the cold module_report path ({@link resolveJsTs} below) and
 * the warm review-graph builder's `localImportToFile` (builder.ts) so the two
 * resolution paths can never diverge on which twin wins (#694 — a divergent
 * second mapping was exactly the kind of thing to avoid).
 */
/**
 * Shared tail of {@link jsTsCandidatePaths} and the workspace-package subpath
 * resolver below (#775) — both need "given a base path (already stripped of
 * any known JS/TS extension) and the original extension (if any), produce the
 * source-twin-preferring candidate list." Only how `base`/`strippedBase` are
 * computed differs (relative-to-importing-file vs. relative-to-package-root).
 */
function jsTsExtensionCandidates(
	base: string,
	strippedBase: string,
	ext: string,
): string[] {
	const candidates: string[] = [];
	if (ext === ".mjs") candidates.push(`${strippedBase}.mts`);
	if (ext === ".cjs") candidates.push(`${strippedBase}.cts`);
	if (ext === ".mts") candidates.push(`${strippedBase}.mts`);
	if (ext === ".cts") candidates.push(`${strippedBase}.cts`);
	candidates.push(
		...JSTS_TS_EXTENSIONS.map((candidate) => `${strippedBase}${candidate}`),
	);
	// The literal specifier path (covers both "no extension in the specifier"
	// — base === strippedBase — and the compiled/as-written extension itself).
	candidates.push(
		base,
		...JSTS_JS_EXTENSIONS.map((candidate) => `${strippedBase}${candidate}`),
	);
	for (const index of JSTS_INDEX_FILES) {
		candidates.push(path.join(base, index));
	}
	return [...new Set(candidates)];
}

export function jsTsCandidatePaths(filePath: string, source: string): string[] {
	const base = path.resolve(path.dirname(filePath), source);
	const strippedSource = stripJstsExtension(source);
	const strippedBase =
		strippedSource === source
			? base
			: path.resolve(path.dirname(filePath), strippedSource);
	const ext = path.extname(source).toLowerCase();
	return jsTsExtensionCandidates(base, strippedBase, ext);
}

/**
 * Longest-name match of a bare specifier against known workspace package
 * names, handling `@scope/pkg/subpath` imports (subpath is everything after
 * the matched name + "/"). "Longest" only matters for the theoretical case of
 * two workspace packages whose names are string-prefixes of one another
 * (`@scope/pkg` vs `@scope/pkg-two`) — the required "/" boundary already
 * makes that case unambiguous, but longest-match is kept as a defensive tie
 * breaker rather than relying on Map iteration order.
 */
function findWorkspaceModuleForSpecifier(
	modules: Iterable<WorkspaceModule>,
	source: string,
): { mod: WorkspaceModule; subpath: string } | undefined {
	let best: { mod: WorkspaceModule; subpath: string } | undefined;
	for (const mod of modules) {
		let subpath: string | undefined;
		if (source === mod.name) subpath = "";
		else if (source.startsWith(`${mod.name}/`))
			subpath = source.slice(mod.name.length + 1);
		if (subpath === undefined) continue;
		if (!best || mod.name.length > best.mod.name.length)
			best = { mod, subpath };
	}
	return best;
}

/** First string found among `exports`'s "." condition (or the field itself if
 * it's a bare string) — covers the common `"exports": "./index.js"` and
 * `"exports": {".": {"import": "./index.js", ...}}` shapes. Anything more
 * exotic (subpath patterns, condition arrays) falls through to the
 * index.ts/js fallback below rather than guessing. */
function pickExportsMain(exportsField: unknown): string | undefined {
	if (typeof exportsField === "string") return exportsField;
	if (!exportsField || typeof exportsField !== "object") return undefined;
	const obj = exportsField as Record<string, unknown>;
	const dot = obj["."] ?? obj;
	if (typeof dot === "string") return dot;
	if (dot && typeof dot === "object") {
		for (const key of ["import", "require", "default"]) {
			const v = (dot as Record<string, unknown>)[key];
			if (typeof v === "string") return v;
		}
	}
	return undefined;
}

/** Candidate entry-file paths for a workspace package root: package.json's
 * `main`/`module`/`exports`-main first, then the conventional index files. */
function workspaceEntryCandidates(pkgRoot: string): string[] {
	let main: string | undefined;
	// A missing or unreadable package.json falls through to index candidates.
	const read = readResolverJson<{
		main?: string;
		module?: string;
		exports?: unknown;
	} | null>(path.join(pkgRoot, "package.json"));
	if (read.kind === "ok" && read.value) {
		const pkg = read.value;
		main = pickExportsMain(pkg.exports) ?? pkg.module ?? pkg.main;
	}
	const candidates: string[] = [];
	if (main) {
		const mainPath = path.resolve(pkgRoot, main);
		const ext = path.extname(mainPath).toLowerCase();
		const stripped = stripJstsExtension(mainPath);
		candidates.push(...jsTsExtensionCandidates(mainPath, stripped, ext));
	}
	for (const base of [pkgRoot, path.join(pkgRoot, "src")]) {
		for (const index of JSTS_INDEX_FILES) {
			candidates.push(path.join(base, index));
		}
	}
	return [...new Set(candidates)];
}

/** Candidate paths for a workspace-package SUBPATH import (`@scope/pkg/foo`)
 * — same source-twin-preferring extension probe as a relative import, rooted
 * at the package dir instead of the importing file's dir. */
function workspaceSubpathCandidates(
	pkgRoot: string,
	subpath: string,
): string[] {
	const base = path.join(pkgRoot, subpath);
	const strippedSubpath = stripJstsExtension(subpath);
	const strippedBase =
		strippedSubpath === subpath ? base : path.join(pkgRoot, strippedSubpath);
	const ext = path.extname(subpath).toLowerCase();
	return jsTsExtensionCandidates(base, strippedBase, ext);
}

/** Resolve tsconfig paths aliases before workspace-package matching. */
export function resolveAliasedImport(
	cwd: string,
	specifier: string,
	importerDir: string,
): string[] {
	for (const target of aliasedImportTargets(specifier, importerDir)) {
		const ext = path.extname(target).toLowerCase();
		const stripped = stripJstsExtension(target);
		const found = firstExistingFile(
			cwd,
			jsTsExtensionCandidates(target, stripped, ext),
		);
		if (found.length) return found;
	}
	return [];
}

/** Resolve an exact package name declared by a tsconfig project reference. */
export function resolveProjectReferenceImport(
	cwd: string,
	specifier: string,
	importerDir: string,
): string[] {
	const target = referencedProjectImportTarget(specifier, importerDir);
	return target ? firstExistingFile(cwd, [target]) : [];
}

/**
 * Conditions accepted while resolving a package.json `imports` target. Node
 * resolves `import` for ESM and `require` for CJS; the static graph resolves
 * both module kinds through one reader, so both are active, and the target
 * object's declared key order decides which matching condition wins. TypeScript
 * adds `types` and the governing tsconfig's `customConditions` (#6444); `browser`
 * and other non-Node conditions stay inactive unless configured, and `default`
 * always matches.
 */
const PACKAGE_IMPORT_CONDITIONS = new Set([
	"node",
	"import",
	"require",
	"types",
	"default",
]);

/** Bounds that keep a hostile `imports` map from throwing out of graph build. */
const PACKAGE_IMPORT_MAX_ALIAS_HOPS = 32;
const PACKAGE_IMPORT_MAX_SPECIFIER_LENGTH = 4096;
const PACKAGE_IMPORT_MAX_TARGET_DEPTH = 64;

interface PackageImportsScope {
	packageRoot: string;
	imports: Record<string, unknown>;
}

interface PackageImportResolution {
	cwd: string;
	importerDir: string;
	packageRoot: string;
	imports: Record<string, unknown>;
	conditions: ReadonlySet<string>;
	rootDir?: string;
	outDir?: string;
}

interface PackageImportState {
	aliasHops: number;
}

/**
 * A resolved package-import target: an existing file's candidate list,
 * `false` when the branch explicitly ends the search (null, empty array,
 * invalid target), or `undefined` when the candidate missed and the next
 * array item or condition may try.
 */
type ResolvedPackageImportTarget = string[] | false | undefined;

/**
 * The nearest package.json scope (#6444): Node resolves `#` specifiers from
 * the package.json nearest the importing file, never an outer workspace root
 * once a nearer package.json exists, and never outside `cwd`.
 */
function findPackageImportsScope(
	cwd: string,
	importerDir: string,
): PackageImportsScope | undefined {
	for (const dir of walkUpDirs(importerDir)) {
		if (!isWithin(cwd, dir)) break;
		const manifestPath = observeResolverProjectFile(
			path.join(dir, "package.json"),
		);
		if (!isFile(manifestPath)) continue;
		const read = readResolverJson<{ imports?: unknown } | null>(manifestPath);
		if (read.kind !== "ok" || !read.value) return undefined;
		const imports = read.value.imports;
		if (!imports || typeof imports !== "object") return undefined;
		return {
			packageRoot: dir,
			imports: imports as Record<string, unknown>,
		};
	}
	return undefined;
}

function validPackageImportTarget(target: string): boolean {
	return target
		.split(/[\\/]/)
		.every(
			(segment) =>
				segment !== "" &&
				segment !== "." &&
				segment !== ".." &&
				segment.toLowerCase() !== "node_modules",
		);
}

function validBarePackageTarget(target: string): boolean {
	return target
		.split(/[\\/]/)
		.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function matchPackageImportsKey(
	imports: Record<string, unknown>,
	specifier: string,
): { key: string; patternMatch: string | null } | undefined {
	if (Object.prototype.hasOwnProperty.call(imports, specifier)) {
		return { key: specifier, patternMatch: null };
	}
	let best:
		| {
				key: string;
				prefix: string;
				patternMatch: string;
		  }
		| undefined;
	for (const key of Object.keys(imports)) {
		const star = key.indexOf("*");
		if (star === -1) continue;
		const prefix = key.slice(0, star);
		const suffix = key.slice(star + 1);
		if (
			!specifier.startsWith(prefix) ||
			!specifier.endsWith(suffix) ||
			specifier.length < key.length
		) {
			continue;
		}
		if (
			!best ||
			prefix.length > best.prefix.length ||
			(prefix.length === best.prefix.length && key.length > best.key.length)
		) {
			best = {
				key,
				prefix,
				patternMatch: specifier.slice(
					prefix.length,
					specifier.length - suffix.length,
				),
			};
		}
	}
	return best ? { key: best.key, patternMatch: best.patternMatch } : undefined;
}

function mapOutDirTargetToRootDir(
	targetPath: string,
	resolution: PackageImportResolution,
): string {
	const { outDir, rootDir } = resolution;
	if (!outDir || !rootDir || !isUnderDir(targetPath, outDir)) return targetPath;
	return path.resolve(rootDir, path.relative(outDir, targetPath));
}

function resolvePackageImportsTarget(
	target: unknown,
	patternMatch: string | null,
	resolution: PackageImportResolution,
	state: PackageImportState,
	depth: number,
): ResolvedPackageImportTarget {
	if (depth > PACKAGE_IMPORT_MAX_TARGET_DEPTH) return false;
	if (target === null) return false;
	if (typeof target === "string") {
		if (target.startsWith("./")) {
			const substituted =
				patternMatch === null ? target : target.replaceAll("*", patternMatch);
			if (!validPackageImportTarget(substituted.slice(2))) return false;
			const literal = path.resolve(resolution.packageRoot, substituted);
			for (const file of [
				mapOutDirTargetToRootDir(literal, resolution),
				literal,
			]) {
				const ext = path.extname(file).toLowerCase();
				const found = firstExistingFile(
					resolution.cwd,
					jsTsExtensionCandidates(file, stripJstsExtension(file), ext),
				);
				if (found.length) return found;
			}
			return undefined;
		}
		if (target.startsWith("#")) {
			const specifier =
				patternMatch === null ? target : target.replaceAll("*", patternMatch);
			const aliased = resolveAliasedImport(
				resolution.cwd,
				specifier,
				resolution.importerDir,
			);
			if (aliased.length) return aliased;
			const referenced = resolveProjectReferenceImport(
				resolution.cwd,
				specifier,
				resolution.importerDir,
			);
			if (referenced.length) return referenced;
			return resolvePackageImportsSpecifier(
				resolution,
				specifier,
				state,
				depth + 1,
			);
		}
		const bare =
			patternMatch === null ? target : target.replaceAll("*", patternMatch);
		if (!validBarePackageTarget(bare)) return false;
		const hit = resolveWorkspacePackageImport(resolution.cwd, bare);
		return hit.length ? hit : undefined;
	}
	if (Array.isArray(target)) {
		for (const item of target) {
			if (item === null) continue;
			const resolved = resolvePackageImportsTarget(
				item,
				patternMatch,
				resolution,
				state,
				depth + 1,
			);
			if (resolved === undefined || resolved === false) continue;
			return resolved;
		}
		return false;
	}
	if (target && typeof target === "object") {
		for (const [condition, value] of Object.entries(
			target as Record<string, unknown>,
		)) {
			if (condition !== "default" && !resolution.conditions.has(condition)) {
				continue;
			}
			const resolved = resolvePackageImportsTarget(
				value,
				patternMatch,
				resolution,
				state,
				depth + 1,
			);
			if (resolved !== undefined) return resolved;
		}
		return undefined;
	}
	return false;
}

function resolvePackageImportsSpecifier(
	resolution: PackageImportResolution,
	specifier: string,
	state: PackageImportState,
	depth: number,
): ResolvedPackageImportTarget {
	if (
		specifier.length <= 1 ||
		specifier.length > PACKAGE_IMPORT_MAX_SPECIFIER_LENGTH ||
		state.aliasHops >= PACKAGE_IMPORT_MAX_ALIAS_HOPS
	) {
		return false;
	}
	const match = matchPackageImportsKey(resolution.imports, specifier);
	if (!match) return false;
	state.aliasHops += 1;
	return resolvePackageImportsTarget(
		resolution.imports[match.key],
		match.patternMatch,
		resolution,
		state,
		depth,
	);
}

/**
 * Resolve a package.json `imports` subpath specifier (`#internal`, `#lib/*`,
 * `#/*`) from the nearest package scope to an in-project file (#6444). The
 * target is package-root-relative (or a bare workspace package), resolved
 * through conditions, `*` patterns, `outDir`/`rootDir`, and `#` aliases per the
 * package imports map, then probed with the same source-twin candidate order
 * as relative and workspace-subpath imports.
 */
export function resolvePackageImports(
	cwd: string,
	source: string,
	importerDir: string,
): string[] {
	if (!source.startsWith("#")) return [];
	const scope = findPackageImportsScope(cwd, importerDir);
	if (!scope) return [];
	const options = tsconfigPackageImportOptions(importerDir);
	const conditions = new Set(PACKAGE_IMPORT_CONDITIONS);
	for (const condition of options.customConditions) conditions.add(condition);
	const resolution: PackageImportResolution = {
		cwd,
		importerDir,
		packageRoot: scope.packageRoot,
		imports: scope.imports,
		conditions,
		...(options.rootDir ? { rootDir: options.rootDir } : {}),
		...(options.outDir ? { outDir: options.outDir } : {}),
	};
	const target = resolvePackageImportsSpecifier(
		resolution,
		source,
		{ aliasHops: 0 },
		0,
	);
	return Array.isArray(target) ? target : [];
}

/**
 * Resolve a bare specifier that names a sibling workspace package (npm/pnpm
 * workspaces, cargo, go.work — detected by `workspace-modules.ts`) to that
 * package's entry file, or a file within it for a subpath import (#775). A
 * specifier that doesn't match any known workspace package name returns []
 * — an ordinary third-party dependency stays `external:`, unchanged.
 *
 * `buildModuleGraph` memoizes the workspace scan per cwd, so this costs a
 * real filesystem scan only once per graph build (first bare specifier hit),
 * not once per import edge.
 */
export function resolveWorkspacePackageImport(
	cwd: string,
	source: string,
): string[] {
	if (source.startsWith(".")) return [];
	const graph = buildModuleGraph(cwd);
	if (!graph) return [];
	const match = findWorkspaceModuleForSpecifier(graph.modules.values(), source);
	if (!match) return [];
	const candidates = match.subpath
		? workspaceSubpathCandidates(match.mod.root, match.subpath)
		: workspaceEntryCandidates(match.mod.root);
	return firstExistingFile(cwd, candidates);
}

/**
 * Resolve a relative ESM import (`./x`, `../y`) to an in-project file — see
 * {@link jsTsCandidatePaths} for the source-twin-preferring candidate order.
 * A bare specifier (`react`, `@scope/pkg`) is resolved against known
 * workspace package names (#775 — see {@link resolveWorkspacePackageImport});
 * anything that isn't a recognized workspace package stays an external dep,
 * returning []. Used only on the COLD module_report path: the warm jsts
 * builder resolves imports via `localImportToFile` (builder.ts), which shares
 * both candidate lists.
 */
function resolveJsTs(cwd: string, filePath: string, source: string): string[] {
	const importerDir = path.dirname(filePath);
	if (!source.startsWith(".")) {
		const aliased = resolveAliasedImport(cwd, source, importerDir);
		if (aliased.length) return aliased;
		const referenced = resolveProjectReferenceImport(cwd, source, importerDir);
		if (referenced.length) return referenced;
		return source.startsWith("#")
			? resolvePackageImports(cwd, source, importerDir)
			: resolveWorkspacePackageImport(cwd, source);
	}
	return firstExistingFile(cwd, jsTsCandidatePaths(filePath, source));
}

// --- C / C++ -----------------------------------------------------------------

/**
 * Resolve a C/C++ `#include` to an in-project header (#302). A system header
 * (`<stdio.h>`, captured with its angle brackets) is a toolchain/library dep →
 * external, so it returns []. A quoted local include (`#include "foo.h"` →
 * `foo.h` after quote-strip) resolves against the same candidate roots the warm
 * graph's `resolveCxxInclude` uses (the including file's dir, then cwd / include /
 * src), so cold and warm agree on which file a local include points to.
 */
function resolveCxx(cwd: string, filePath: string, source: string): string[] {
	if (source.startsWith("<")) return [];
	const dir = path.dirname(path.resolve(filePath));
	return firstExistingFile(cwd, [
		path.resolve(dir, source),
		path.resolve(cwd, source),
		path.resolve(cwd, "include", source),
		path.resolve(cwd, "src", source),
	]);
}

// --- Python -----------------------------------------------------------------

/** Candidate source roots for an absolute dotted import. */
function pythonRoots(cwd: string, fileDir: string): string[] {
	// The package root is the first ancestor of the importing file that is NOT
	// itself a package (no __init__.py) — that's where a top-level `import a.b`
	// is anchored. Add cwd and cwd/src as conventional fallbacks.
	let p = fileDir;
	const root = path.resolve(cwd);
	// The bound is `cwd` on the caller's spelling (graph keys are taken from
	// the spelled file), so the climb stays on the spelling.
	for (const dir of walkUpDirs(fileDir, { spelling: true })) {
		p = dir;
		if (!(isFile(path.join(dir, "__init__.py")) && isWithin(cwd, dir))) break;
	}
	const roots = new Set([p, root, path.join(root, "src")]);
	return [...roots].filter((r) => isDir(r));
}

function resolvePython(
	cwd: string,
	filePath: string,
	source: string,
): string[] {
	const fileDir = path.dirname(path.resolve(filePath));
	if (source.startsWith(".")) {
		// Relative import: leading dots = how far up, remainder = dotted subpath.
		const m = source.match(/^(\.+)(.*)$/); // NOSONAR S8786: one import specifier, bounded only by the file size; quadratic on a long dot run followed by a line break (#6253)
		if (!m) return [];
		const dots = m[1].length;
		let baseDir = fileDir;
		for (let i = 1; i < dots; i++) baseDir = path.dirname(baseDir);
		const rest = m[2] ? m[2].split(".") : [];
		const target = path.join(baseDir, ...rest);
		return firstExistingFile(cwd, [
			`${target}.py`,
			path.join(target, "__init__.py"),
		]);
	}
	const parts = source.split(".");
	for (const root of pythonRoots(cwd, fileDir)) {
		const target = path.join(root, ...parts);
		const found = firstExistingFile(cwd, [
			`${target}.py`,
			path.join(target, "__init__.py"),
		]);
		if (found.length) return found;
	}
	return [];
}

// --- Go ---------------------------------------------------------------------

/** Walk up from the importing file to a go.mod and read its `module` path. */
function findGoModule(
	cwd: string,
	filePath: string,
): { moduleDir: string; modulePath: string } | null {
	const start = path.dirname(path.resolve(filePath));
	const root = path.resolve(cwd);
	// Spelled climb, bounded by `cwd` on the same spelling (see `pythonRoots`).
	for (const dir of walkUpDirs(start, { spelling: true })) {
		if (dir !== start && !isWithin(cwd, dir)) break;
		// No go.mod here, or none that names a module: keep climbing.
		const m = readResolverText(path.join(dir, "go.mod")).text?.match(
			/^[^\S\n\r\u2028\u2029]*module\s+(\S+)/m,
		);
		if (m) return { moduleDir: dir, modulePath: m[1] };
		if (dir === root) break;
	}
	return null;
}

function resolveGo(cwd: string, filePath: string, source: string): string[] {
	const mod = findGoModule(cwd, filePath);
	if (!mod) return [];
	// Only same-module import paths map to a local package directory; stdlib and
	// third-party paths (no module prefix) stay external.
	if (source !== mod.modulePath && !source.startsWith(`${mod.modulePath}/`)) {
		return [];
	}
	const rel =
		source === mod.modulePath ? "" : source.slice(mod.modulePath.length + 1);
	// A Go package is a directory; edge to every .go file in it (who-imports
	// works at file granularity). Exclude nothing — _test.go files import too.
	return sourceFilesIn(cwd, path.join(mod.moduleDir, rel), ".go");
}

// --- Java -------------------------------------------------------------------

function javaSourceRoots(cwd: string, filePath: string): string[] {
	const root = path.resolve(cwd);
	const roots = new Set<string>();
	for (const c of ["src/main/java", "src/test/java", "src", ""]) {
		roots.add(path.join(root, c));
	}
	// The importing file's own source root is one of its ancestors, so a
	// same-project import resolves even on a non-conventional layout.
	const start = path.dirname(path.resolve(filePath));
	for (const dir of walkUpDirs(start, { spelling: true })) {
		if (dir !== start && !isWithin(cwd, dir)) break;
		roots.add(dir);
		if (dir === root) break;
	}
	return [...roots].filter((r) => isDir(r));
}

function resolveJava(cwd: string, filePath: string, source: string): string[] {
	const parts = source.split(".");
	for (const root of javaSourceRoots(cwd, filePath)) {
		// import a.b.Foo  → a/b/Foo.java
		const asFile = firstExistingFile(cwd, [
			`${path.join(root, ...parts)}.java`,
		]);
		if (asFile.length) return asFile;
		// import a.b.*  (captured as a.b) → every .java in the package dir
		const asPkg = sourceFilesIn(cwd, path.join(root, ...parts), ".java");
		if (asPkg.length) return asPkg;
		// static import a.b.Foo.bar → drop the member, resolve the class file
		if (parts.length > 1) {
			const dropLast = firstExistingFile(cwd, [
				`${path.join(root, ...parts.slice(0, -1))}.java`,
			]);
			if (dropLast.length) return dropLast;
		}
	}
	return [];
}

/**
 * #4346: the names an import source spells, the parts a created file can
 * answer by name. `"./gen/swept_gen"` gives `gen` and `swept_gen`.
 */
export function importSourceNameParts(source: string): string[] {
	return source.match(/[\w$-]+/g) ?? [];
}

/**
 * #4346: the names `file` answers when an unresolved import spells them: its
 * stem and its directory's name (`src/b.ts` answers `b` and `src`).
 */
export function fileAnswerNames(file: string): string[] {
	return [
		path.basename(file).split(".")[0] ?? "",
		path.basename(path.dirname(file)),
	].flatMap((name) => (name.length > 0 ? [name] : []));
}

/**
 * #6541: which of `gone`, files deleted from disk, the import `source` would
 * resolve to if it were back. The one proof that an import broke because of
 * that delete: the resolver's own rules (aliases, index files, package
 * entries) name the path, so a file that shares only a name is never it.
 */
export function importWouldResolveTo(
	cwd: string,
	filePath: string,
	languageId: string,
	source: string,
	gone: readonly string[],
): string | undefined {
	assumed = {
		names: new Set(gone.map((file) => path.basename(file).toLowerCase())),
		keys: new Set(gone.map(normalizeMapKey)),
	};
	try {
		const [target] = resolveImportToFiles(cwd, filePath, languageId, source);
		if (target === undefined) return undefined;
		return gone.find((file) => normalizeMapKey(file) === target);
	} finally {
		assumed = undefined;
	}
}

/**
 * Resolve a single tree-sitter import source to in-project file(s). Returns
 * normalized paths (possibly several — a Go/Java package is a directory) or `[]`
 * when the source isn't a resolvable in-project file (keep it as external).
 */
export function resolveImportToFiles(
	cwd: string,
	filePath: string,
	languageId: string,
	source: string,
): string[] {
	switch (languageId) {
		case "typescript":
		case "tsx":
		case "javascript":
		case "jsts":
			return resolveJsTs(cwd, filePath, source);
		case "c":
		case "cpp":
			return resolveCxx(cwd, filePath, source);
		case "ruby":
			return resolveRelative(cwd, filePath, source, [".rb"]);
		case "zig":
			return resolveRelative(cwd, filePath, source, [".zig"]);
		case "bash":
			return resolveRelative(cwd, filePath, source, [".sh", ".bash"]);
		case "dart":
			return resolveDart(cwd, filePath, source);
		case "python":
			return resolvePython(cwd, filePath, source);
		case "go":
			return resolveGo(cwd, filePath, source);
		case "java":
			return resolveJava(cwd, filePath, source);
		default:
			return [];
	}
}

/** One file, or set of files, an import statement refers to. */
export interface ImportPart {
	source: string;
	targets: string[];
	binds?: PythonBinding[];
}

/**
 * Python answers already found in one build pass, by folder and specifier:
 * that is all {@link resolvePython} reads besides the tree.
 */
export type ImportMemo = Map<string, string[]>;

/**
 * The files one import statement refers to; the module itself is first.
 * #6814: in Python, `from pkg import mod` also refers to `pkg/mod.py` (or
 * `pkg/mod/__init__.py`) when that file exists; a name with no file stays a
 * member of `pkg`.
 */
export function resolveImportRef(
	cwd: string,
	filePath: string,
	languageId: string,
	ref: Pick<ImportRef, "source" | "binds">,
	memo?: ImportMemo,
): [ImportPart, ...ImportPart[]] {
	const resolve = (source: string) => {
		if (!memo || languageId !== "python") {
			return resolveImportToFiles(cwd, filePath, languageId, source);
		}
		const key = `${path.dirname(filePath)}\0${source}`;
		let found = memo.get(key);
		if (!found) {
			found = resolveImportToFiles(cwd, filePath, languageId, source);
			memo.set(key, found);
		}
		return found;
	};
	const submodules: ImportPart[] = [];
	const members = ref.binds?.map((bind): PythonBinding => {
		if (!bind.name) return bind;
		const separator = ref.source.endsWith(".") ? "" : ".";
		const source = `${ref.source}${separator}${bind.name}`;
		const targets = resolve(source);
		if (targets.length === 0) return bind;
		submodules.push({ source, targets, binds: [{ local: bind.local }] });
		// `pkg` may bind the name itself (`from .mod import mod`): keep it for
		// a bare call; the module answers for `.name`.
		return { ...bind, hasModule: true };
	});
	return [
		{
			source: ref.source,
			targets: resolve(ref.source),
			...(members && { binds: members }),
		},
		...submodules,
	];
}

/**
 * #6814: a project that puts a subfolder on `sys.path` imports from it, which
 * {@link resolvePython} does not follow. Answers with the one project file
 * whose path ends in the dotted `source` below a folder that is no package
 * (Python imports nothing by that bare name from inside one); two such files,
 * or none, leave the import unresolved.
 */
export function pythonSysPathImports(files: ReadonlyMap<string, string>) {
	let byName: Map<string, [module: string, id: string][]> | undefined;
	return (source: string): string | undefined => {
		if (!byName) {
			byName = new Map();
			for (const [file, id] of files) {
				if (!file.endsWith(".py")) continue;
				const stem = file.slice(0, -".py".length);
				const module = stem.endsWith("/__init__")
					? stem.slice(0, -"/__init__".length)
					: stem;
				const name = module.slice(module.lastIndexOf("/") + 1);
				const list = byName.get(name) ?? [];
				byName.set(name, list);
				list.push([module, id]);
			}
		}
		const parts = source.split(".");
		const tail = `/${parts.join("/")}`;
		const found = (byName.get(parts[parts.length - 1] ?? "") ?? []).filter(
			([module]) =>
				module.endsWith(tail) &&
				!files.has(`${module.slice(0, -tail.length)}/__init__.py`),
		);
		return found.length === 1 ? found[0]?.[1] : undefined;
	};
}
