/**
 * LSP server root resolution (#277 step 1, split from server.ts): the shared
 * root primitives (ceiling, containment, fixture and git boundaries) and the
 * root combinators every server definition builds its `root` from.
 */

import { STAGE_TMP_PATTERN } from "../atomic-write-staging.js";
import { bounded } from "../deadline-utils.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { ephemeralStagingRoot } from "../ephemeral-root.js";
import {
	DOTNET_CSHARP_ROOT_MARKERS,
	DOTNET_FSHARP_ROOT_MARKERS,
	LEAN_ROOT_MARKERS,
} from "../file-kinds.js";
import {
	getProjectIgnoreGlobs,
	isExcludedDirName,
	isPathIgnoredByProject,
} from "../file-utils.js";
import { FRESHNESS_CADENCE_MS } from "../freshness-cadence.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import { extensionsForLanguage } from "../language-registry.js";
import {
	direntsHaveMarkerGlobMatch,
	isAtOrAboveHomeDir,
	isUnderDir,
	isWindowsPath,
	isWithinForm,
	normalizeEphemeralMapKey,
	realpathOrResolve,
	relativeInside,
	toPosix,
	walkUpDirs,
	toDisplayPath,
} from "../path-utils.js";
import { logSessionStart } from "../sessionstart-logger.js";
import { readDirEntriesSafeAsync } from "../source-walker.js";
import {
	lspRootRule,
	PYTHON_CHECKER_CONFIG_FILES,
	resolveToolCwd,
	type RootMarkerGroups,
} from "../tool-cwd.js";
import {
	dirMtimeIsRacy,
	dirMtimeRecordsAsync,
	dirMtimesStillFreshAsync,
	unknownDirMtimeRecords,
	type DirMtimeRecord,
} from "../workspace-topology.js";
import { normalizeMapKey } from "./path-utils.js";
import type { LSPServerInfo } from "./server.js";
import { existsSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// --- Types ---

export type RootFunction = ((file: string) => Promise<string | undefined>) & {
	/** Marker table projected into the shared tool-cwd resolver. */
	rootMarkers?: readonly string[];
};

/**
 * #5720: a root policy can refuse a file outright (a Deno project is not the
 * TypeScript server's), which is a verdict and not a missing root. A unique
 * symbol cannot be mistaken for a path: a consumer that joins, resolves or
 * logs the result fails to compile, and `RootFunction` (the path-only wrapper
 * input) cannot accept a declining root.
 */
export const LSP_ROOT_DECLINED: unique symbol = Symbol(
	"pi-lens.lsp-root-declined",
);

/** A server's root answer: a path, no root found, or an explicit decline. */
export type LspRootVerdict = string | undefined | typeof LSP_ROOT_DECLINED;

export type ServerRootFunction = ((file: string) => Promise<LspRootVerdict>) & {
	rootMarkers?: readonly string[];
};

export function withRootMarkers<R extends ServerRootFunction>(
	root: R,
	markers: readonly string[],
): R {
	root.rootMarkers = markers;
	return root;
}

/**
 * #3750: the server could not name a project root for a file, so its client is
 * hosted at the file's own directory (or at a marker the root policy refused).
 * For a server that needs a project (`requiresProjectRoot`) an empty answer
 * from that state is not evidence of clean: rust-analyzer answers an empty
 * result for a detached file.
 *
 * `failed`: the root function threw. `unselected`: a marker exists (`marker`)
 * but the root function returned nothing, e.g. a test-fixture or git-ignored
 * directory. `none`: no marker was found.
 */
export type LspRootFallback = {
	serverId: string;
	serverName: string;
	rootMarkers: readonly string[];
	requiresProjectRoot: boolean;
	cause: "failed" | "unselected" | "none";
	marker?: string;
	/**
	 * #4806: set for a server whose spawn is declined by a bounded search below
	 * its root ({@link declinesProjectlessRoot}); the directory bound that
	 * search stops at, so a reason about an absence can name the limit.
	 */
	searchBound?: number;
};

/**
 * The reason text for a root fallback, worded by what actually happened.
 * `hosted` is false when no client was acquired for the file (#4806: a
 * `spawnNeedsProjectFile` server declined at a project-less root), so the
 * "started at the file's directory" clause would be false.
 */
export function describeRootFallback(
	fallback: LspRootFallback,
	hosted = true,
): string {
	const tail = "so pi-lens cannot confirm the server analysed the file";
	if (fallback.cause === "failed") {
		return `${fallback.serverName}: resolving the project root for this file failed, ${tail}`;
	}
	if (fallback.cause === "unselected") {
		return `${fallback.serverName}: found ${fallback.marker} for this file but pi-lens did not select it as the project root (a test-fixture or git-ignored directory is never used as one), ${tail}`;
	}
	// #4806: only a declined spawn (`!hosted`) rests on the bounded search.
	const bound =
		!hosted && fallback.searchBound !== undefined
			? `, including a bounded search of ${fallback.searchBound} directories below it`
			: "";
	const none = `${fallback.serverName}: no project root found for this file (looked for ${fallback.rootMarkers.join(" / ")}${bound})`;
	return hosted
		? `${none}; the server was started at the file's directory and may not have analysed it`
		: none;
}

/** Resolve a server identity cwd through the shared tool-cwd seam. */
export async function resolveLspServerCwd(
	server: Pick<LSPServerInfo, "id" | "root" | "rootMarkers"> &
		Partial<
			Pick<
				LSPServerInfo,
				"name" | "requiresProjectRoot" | "spawnNeedsProjectFile"
			>
		>,
	filePath: string,
	sessionCwd: string,
	onRootFailure?: (reason: string) => void,
	onRootFallback?: (fallback: LspRootFallback) => void,
): Promise<string | undefined> {
	const stagingRoot = ephemeralStagingRoot(filePath);
	if (stagingRoot) {
		recordDegradationOnce({
			kind: "lsp-root-declined",
			subject: stagingRoot,
			reason: "LSP root declined for host pi-agent staging directory",
		});
		return undefined;
	}
	const rootMarkers = server.rootMarkers ?? server.root.rootMarkers;
	let serverRoot: string | undefined;
	let rootFailed = false;
	try {
		const verdict = await server.root(filePath);
		// #5720: a declined file gets no cwd at all, not the file-dir fallback
		// below, so the server stays unrooted and its `fallbackFor` alternate runs.
		if (verdict === LSP_ROOT_DECLINED) return undefined;
		serverRoot = verdict;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		rootFailed = true;
		onRootFailure?.(reason);
	}
	const isFileDirFallback =
		serverRoot !== undefined &&
		rootMarkers?.length &&
		path.resolve(serverRoot) === path.resolve(path.dirname(filePath));
	if (!serverRoot || isFileDirFallback) {
		// A marker the root policy refused (fixture / ignored directory) is worded
		// differently from no marker at all; `suppressTelemetry`: a wording probe.
		// The resolver's own `.git` fallback marker only counts when it is one of
		// this server's markers (#3750 F4); the probe runs only for a listener.
		const probedMarker =
			onRootFallback && !rootFailed && rootMarkers?.length
				? resolveToolCwd("lsp", server.id, filePath, {
						cwd: sessionCwd,
						rootMarkers,
						suppressTelemetry: true,
					}).marker
				: undefined;
		const refusedMarker =
			probedMarker !== undefined && rootMarkers?.includes(probedMarker)
				? probedMarker
				: undefined;
		const fallbackCwd = rootMarkers?.length
			? resolveToolCwd("lsp", server.id, filePath, {
					cwd: path.dirname(path.resolve(filePath)),
					rootMarkers,
				})
			: undefined;
		if (!serverRoot) {
			recordDegradationOnce({
				kind: "tool-cwd-resolution",
				subject: server.id,
				reason: `lsp:server-root-${rootFailed ? "failed" : "fallback"}:${toDisplayPath(filePath)}`,
			});
			// Not gated by the once-only record above: every caller that asks
			// learns the verdict, not only the first one per file.
			onRootFallback?.({
				serverId: server.id,
				serverName: server.name ?? server.id,
				rootMarkers: rootMarkers ?? [],
				requiresProjectRoot: server.requiresProjectRoot === true,
				cause: rootFailed
					? "failed"
					: refusedMarker !== undefined
						? "unselected"
						: "none",
				...(refusedMarker !== undefined && { marker: refusedMarker }),
				...(server.spawnNeedsProjectFile === true && {
					searchBound: PROJECT_FILE_SEARCH_MAX_DIRS,
				}),
			});
		}
		return fallbackCwd?.cwd;
	}
	const boundedServerRoot = enforceLspRootCeiling(
		serverRoot,
		sessionCwd,
		filePath,
	);
	return resolveToolCwd("lsp", server.id, filePath, {
		cwd: sessionCwd,
		rootMarkers,
		serverRoot: boundedServerRoot,
	}).cwd;
}

const FIXTURE_ROOT_SEGMENTS = new Set(["__fixtures__", "testdata"]);

const FALLBACK_PROJECT_MARKERS = [
	".git",
	"package.json",
	"go.work",
	"go.mod",
	"Cargo.toml",
	"pyproject.toml",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"mix.exs",
	"pubspec.yaml",
	"Package.swift",
] as const;

/**
 * Markers that make a nested root an independently hosted project rather than
 * a config-only directory that should share an ancestor's LSP client.
 */
const PROJECT_BOUNDARY_MARKERS = [
	"package.json",
	"package-lock.json",
	"pnpm-lock.yaml",
	"aube-lock.yaml",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
	"go.work",
	"go.mod",
	"Cargo.toml",
	"Cargo.lock",
	"pyproject.toml",
	"uv.lock",
	"poetry.lock",
	"Pipfile",
	"Pipfile.lock",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"settings.gradle",
	"settings.gradle.kts",
	"mix.exs",
	"pubspec.yaml",
	"Package.swift",
	"buildServer.json",
] as const;

/**
 * The checker's table or any dotted sub-table of it (`[tool.ty.rules]`,
 * `[tool.pyright.defineConstant]`). `tool.tyx` and `tool.pyrightx` stay out:
 * the optional suffix starts with a dot. The array-table form
 * (`[[tool.pyright.executionEnvironments]]`) is the same source in its own
 * brackets (`pyprojectDeclaresChecker`).
 */
export const PYTHON_CHECKER_PYPROJECT_TABLE = String.raw`tool\.(?:pyright|basedpyright|ty)(?:\.[^\]\n]+)?`;

/**
 * Markers that make a nested root a boundary only for the servers of one
 * language, keyed by language id. A `requirements.txt` or a `.csproj` marks a
 * Python or .NET project, while a TypeScript, YAML or Markdown client in the
 * same directory still shares its ancestor's client (#4548, #5937). A server
 * is in scope when it handles one of the language's extensions.
 *
 * A server whose project must root it (`requiresProjectRoot`) has every root
 * marker of its own here or in the generic list, or a nested project of that
 * language shares its ancestor's client (the Ruby `Gemfile`, F# and Lean
 * rows, #5964). `tests/clients/lsp/root-coalescing.test.ts` derives that
 * population from the server table.
 */
const LANGUAGE_BOUNDARY_MARKERS: ReadonlyArray<
	readonly [language: string, markers: readonly string[]]
> = [
	[
		"python",
		[
			"setup.py",
			"setup.cfg",
			"requirements.txt",
			...PYTHON_CHECKER_CONFIG_FILES,
		],
	],
	["csharp", DOTNET_CSHARP_ROOT_MARKERS],
	["fsharp", DOTNET_FSHARP_ROOT_MARKERS],
	["lean", LEAN_ROOT_MARKERS],
	["ruby", ["Gemfile"]],
];

// This is process-global state, so each candidate pair is logged once per
// process (not once per session). Keep the root-boundary marker below aligned
// with FALLBACK_PROJECT_MARKERS, the shared fallback root-policy marker set.
const loggedRootCeilingClamps = new Set<string>();

const posixCaseInsensitiveByPath = new Map<string, boolean>();

export type IsSameOrWithinDeps = {
	caseInsensitiveProbe?: (root: string) => boolean;
};

function posixFilesystemIsCaseInsensitive(root: string): boolean {
	const resolved = path.resolve(root);
	const cached = posixCaseInsensitiveByPath.get(resolved);
	if (cached !== undefined) return cached;
	if (!existsSync(resolved)) {
		return false;
	}
	const name = path.basename(resolved);
	const alternate =
		name.toLowerCase() === name ? name.toUpperCase() : name.toLowerCase();
	let insensitive = false;
	const alternatePath = path.join(path.dirname(resolved), alternate);
	if (alternate !== name && existsSync(alternatePath)) {
		try {
			const actual = statSync(resolved);
			const alternateStat = statSync(alternatePath);
			insensitive =
				actual.dev === alternateStat.dev && actual.ino === alternateStat.ino;
		} catch {
			insensitive = false;
		}
	}
	posixCaseInsensitiveByPath.set(resolved, insensitive);
	return insensitive;
}

export function resetLSPCaseSensitivityState(): void {
	posixCaseInsensitiveByPath.clear();
}

export function _getPosixCaseSensitivityCacheSizeForTests(): number {
	return posixCaseInsensitiveByPath.size;
}

/**
 * Path-shape-aware containment test: is `candidate` the same path as
 * `ancestor`, or inside it?
 *
 * Exported so the session-cwd registry (`clients/lsp/config.ts`) and the
 * foreign-root decline gate (`clients/lsp/index.ts`) test containment with the
 * SAME comparator the root ceiling uses. A second hand-rolled `path.relative`
 * helper alongside this one is how the two drift apart on Windows-shaped
 * paths (shape 2 / #1150): `path.isAbsolute("C:\\repo")` is false on POSIX, so
 * a host-default comparator silently mis-answers a win32 path on Linux CI.
 */
export function isSameOrWithin(
	ancestor: string,
	candidate: string,
	deps: IsSameOrWithinDeps = {},
): boolean {
	const windowsShaped = isWindowsPath(ancestor) || isWindowsPath(candidate);
	const pathApi = windowsShaped ? path.win32 : path;
	const resolvedAncestor = pathApi.resolve(ancestor);
	const resolvedCandidate = pathApi.resolve(candidate);
	let caseInsensitive = false;
	if (!windowsShaped) {
		if (deps.caseInsensitiveProbe) {
			const cached = posixCaseInsensitiveByPath.get(resolvedAncestor);
			caseInsensitive = cached ?? deps.caseInsensitiveProbe(resolvedAncestor);
			if (cached === undefined) {
				posixCaseInsensitiveByPath.set(resolvedAncestor, caseInsensitive);
			}
		} else {
			caseInsensitive = posixFilesystemIsCaseInsensitive(resolvedAncestor);
		}
	}
	// Win32 path semantics are case-insensitive; a POSIX path is folded only
	// when the probe says its filesystem is. Both operands reach the shared text
	// predicate in one form, which compares whole segments.
	const fold = windowsShaped || caseInsensitive;
	const form = (resolved: string): string => {
		const slashed = windowsShaped ? toPosix(resolved) : resolved;
		return fold ? slashed.toLowerCase() : slashed;
	};
	return isWithinForm(form(resolvedCandidate), form(resolvedAncestor));
}

/** Enforce the session cwd as the hard boundary for LSP client root selection. */
export function enforceLspRootCeiling(
	root: string,
	sessionCwd: string,
	filePath?: string,
): string {
	const windowsShaped = isWindowsPath(root) || isWindowsPath(sessionCwd);
	const pathApi = windowsShaped ? path.win32 : path;
	const resolvedRoot = pathApi.resolve(root);
	const resolvedCwd = pathApi.resolve(sessionCwd);
	// Callers may explicitly inspect an out-of-session file (notably isolated
	// tests and API consumers). The cwd ceiling governs roots for files that are
	// actually inside the declared session project. Compare both lexical
	// spelling and canonical identity so an 8.3/symlink sessionCwd matches a
	// normalizeMapKey filePath (#5954), mirroring the root check below (#4689).
	if (
		filePath &&
		!isSameOrWithin(resolvedCwd, pathApi.resolve(filePath)) &&
		!isUnderDir(filePath, resolvedCwd)
	) {
		return resolvedRoot;
	}
	// #4689: the root walks return the root's path identity, and a session cwd
	// may be spelled through a link, so a root outside the cwd's spelling can be
	// inside the cwd itself. The identity arm runs only after the spelling miss.
	if (
		isSameOrWithin(resolvedCwd, resolvedRoot) ||
		isUnderDir(resolvedRoot, resolvedCwd)
	)
		return resolvedRoot;

	const logKey = `${normalizeMapKey(resolvedCwd)}:${normalizeMapKey(resolvedRoot)}`;
	if (!loggedRootCeilingClamps.has(logKey)) {
		loggedRootCeilingClamps.add(logKey);
		logSessionStart(
			`lsp root clamped to session cwd: candidate=${resolvedRoot} cwd=${resolvedCwd}`,
		);
	}
	return resolvedCwd;
}

export async function hasProjectBoundaryMarker(
	dir: string,
	server: Pick<LSPServerInfo, "extensions">,
): Promise<boolean> {
	// A nested Git checkout is an independently hosted project even when it has
	// no language manifest. Keep this directory boundary aligned with the shared
	// FALLBACK_PROJECT_MARKERS policy used by nearestNonExcludedFallbackRoot.
	if (await markerExists(dir, ".git")) return true;
	const markers = [
		...PROJECT_BOUNDARY_MARKERS,
		...LANGUAGE_BOUNDARY_MARKERS.flatMap(([language, scoped]) => {
			const extensions = extensionsForLanguage(language);
			return server.extensions.some((extension) =>
				extensions.includes(extension),
			)
				? scoped
				: [];
		}),
	];
	for (const marker of markers) {
		if (await markerExists(dir, marker)) return true;
	}
	return false;
}

function pathSegments(dir: string): string[] {
	const parsed = path.parse(path.resolve(dir));
	return path
		.relative(parsed.root, path.resolve(dir))
		.split(path.sep)
		.filter(Boolean)
		.map((segment) => segment.toLowerCase());
}

function hasFixtureConvention(dir: string): boolean {
	const segments = pathSegments(dir);
	// Go treats any directory named testdata as fixture data by convention. The
	// exclusion is intentionally ancestor-wide so nested fixture projects cannot
	// become independent LSP roots, but the segment match itself stays exact.
	if (segments.some((segment) => FIXTURE_ROOT_SEGMENTS.has(segment)))
		return true;
	return segments.some(
		(segment, index) =>
			segment === "tests" && segments[index + 1] === "fixtures",
	);
}

function hasAtomicStageSegment(dir: string): boolean {
	return pathSegments(dir).some((segment) => STAGE_TMP_PATTERN.test(segment));
}

/**
 * `memo` is one walk's record of resolved boundaries (#4788 F2): every directory
 * a probe passes shares the boundary it finds, so an ascending caller probes each
 * ancestor once instead of re-walking to the boundary at every step.
 */
async function findGitBoundary(
	dir: string,
	memo?: Map<string, string | undefined>,
): Promise<string | undefined> {
	const visited: string[] = [];
	let found: string | undefined;
	// Spelled climb: the boundary is compared with the caller's spelling of the
	// candidate (`gitRoot === candidate`), so the two stay on one axis.
	for (const current of walkUpDirs(dir, { spelling: true })) {
		const key = normalizeMapKey(current);
		if (memo?.has(key)) {
			found = memo.get(key);
			break;
		}
		visited.push(key);
		if (await markerExists(current, ".git")) {
			found = current;
			break;
		}
	}
	for (const seen of visited) memo?.set(seen, found);
	return found;
}

export async function isExcludedLspRoot(
	dir: string,
	gitBoundaries?: Map<string, string | undefined>,
): Promise<boolean> {
	const candidate = path.resolve(dir);
	if (hasFixtureConvention(candidate) || hasAtomicStageSegment(candidate))
		return true;
	const gitRoot = await findGitBoundary(candidate, gitBoundaries);
	if (!gitRoot || gitRoot === candidate) return false;
	// Avoid constructing the matcher when the project has no positive ignore rules.
	// The matcher remains authoritative (including anchored rules and directory form).
	if (getProjectIgnoreGlobs(gitRoot).length === 0) return false;
	return isPathIgnoredByProject(candidate, gitRoot, true);
}

async function nearestNonExcludedFallbackRoot(
	candidate: string,
	stopDir?: string,
): Promise<string> {
	const startDir = path.resolve(candidate);
	const fsRoot = path.parse(startDir).root;
	let nearestAllowed: string | undefined;
	const gitBoundaries = new Map<string, string | undefined>();
	// Spelled climb, as in `findGitBoundary`: `stopDir` is the caller's key.
	for (const current of walkUpDirs(startDir, { spelling: true })) {
		if (!(await isExcludedLspRoot(current, gitBoundaries))) {
			nearestAllowed ??= current;
			if (await markerExists(current, ...FALLBACK_PROJECT_MARKERS))
				return current;
		}
		if (normalizeEphemeralMapKey(current) === stopDir) break;
	}
	// A walk bounded by `stopDir` that met no allowed directory keeps the file's
	// own directory: the filesystem root is above the boundary it was told to
	// respect (#4788 F1), and declining would drop TypeScript's diagnostics for
	// extension files (#123).
	if (stopDir !== undefined) return nearestAllowed ?? startDir;
	// No project marker was available. Keep the file attached to a stable,
	// non-excluded ancestor rather than minting a client inside the fixture/stage.
	return nearestAllowed ?? fsRoot;
}

export function piAgentExtensionsRootKey(file: string): string | undefined {
	// #1193 P3: `normalizeEphemeralMapKey` IS this module's former
	// `normalizeSlashKey` — slash-fold, then lowercase only on win32 — and these
	// directory keys are exactly what it is scoped for: process-local, same-run,
	// derived from this process's own `path.resolve`, never persisted and never
	// compared against an externally supplied spelling.
	const dirKey = normalizeEphemeralMapKey(path.dirname(path.resolve(file)));
	const marker = "/.pi/agent/extensions";
	const index = dirKey.indexOf(marker);
	if (index === -1) return undefined;
	return dirKey.slice(0, index + marker.length);
}

export function IgnoreHomeRoot(primary: RootFunction): RootFunction;
export function IgnoreHomeRoot(primary: ServerRootFunction): ServerRootFunction;
export function IgnoreHomeRoot(
	primary: ServerRootFunction,
): ServerRootFunction {
	// #4689/#5728: fold onto the shared `isAtOrAboveHomeDir` ceiling over path
	// identities on both sides so HOME (including a link-spelled home such as
	// `/home -> var/home`) and every ancestor of HOME are refused; read
	// `os.homedir()` per call so an environment change takes effect without a
	// module reload.
	return withRootMarkers(async (file: string): Promise<LspRootVerdict> => {
		const root = await primary(file);
		// #5720: a decline is a verdict, not a path to compare with the home.
		if (root === LSP_ROOT_DECLINED) return root;
		if (!root) return undefined;
		return isAtOrAboveHomeDir(
			realpathOrResolve(root),
			realpathOrResolve(os.homedir()),
		)
			? undefined
			: root;
	}, primary.rootMarkers ?? []);
}

export function PriorityRoot(
	markerGroups: string[][],
	excludePatterns?: string[],
	stopDir?: string,
): RootFunction {
	const resolvers = markerGroups.map((markers) =>
		NearestRoot(markers, excludePatterns, stopDir),
	);
	return withRootMarkers(async (file: string) => {
		for (const resolve of resolvers) {
			const root = await resolve(file);
			if (root) return root;
		}
		return undefined;
	}, markerGroups.flat());
}

export const FileDirRoot: RootFunction = async (file: string) => {
	const candidate = path.resolve(path.dirname(file));
	return nearestNonExcludedFallbackRoot(
		candidate,
		piAgentExtensionsRootKey(file),
	);
};

/**
 * #4760: does this server's root policy refuse the resolved `root`? It does
 * when the root is at or above `$HOME`, the walk that never finishes; a root
 * below home (a repo, or `~/bin`) stays eligible. The root, not the file's
 * directory, is the input: the root is always that directory or an ancestor
 * of it, so it is the one value that sees every route to `$HOME` (#4769
 * review F1). Both sides are real paths, so a `$HOME` reached through a
 * symlink is the same directory (review F3), as `clients/ephemeral-root.ts`
 * compares for the sibling `lsp-root-declined` writer.
 */
export function declinesLooseFileRoot(
	server: Pick<LSPServerInfo, "looseFileRoot">,
	root: string,
): boolean {
	if (server.looseFileRoot !== "decline") return false;
	return isAtOrAboveHomeDir(
		realpathOrResolve(root),
		realpathOrResolve(os.homedir()),
	);
}

/** Directories {@link declinesProjectlessRoot} reads before it gives up. */
const PROJECT_FILE_SEARCH_MAX_DIRS = 128;

/**
 * #4806: does this server's spawn policy refuse the resolved `root` because no
 * project file exists at it or below it? csharp-ls searches its cwd
 * recursively (`Directory.GetFiles(dir, "*.csproj", SearchOption.AllDirectories)`)
 * and aborts only when that finds nothing, so this mirrors the recursion
 * rather than reading the top level alone. The marker rule is the one root
 * resolution uses (`markerExists` over the server's own `rootMarkers`).
 *
 * Bounded: a breadth-first walk (nearest directories first) reads at most
 * {@link PROJECT_FILE_SEARCH_MAX_DIRS} directories, skipping the excluded
 * directory names (`isExcludedDirName`). A project deeper than that bound, or
 * only under an excluded name, reads as absent: a decline, never a spawn,
 * because the spawn is the process abort. The cost is up to
 * `1 + rootMarkers.length` directory reads per directory visited, paid only
 * when a spawn is attempted for a root with no project at its top level.
 */
export async function declinesProjectlessRoot(
	server: Pick<LSPServerInfo, "spawnNeedsProjectFile" | "root" | "rootMarkers">,
	root: string,
): Promise<boolean> {
	if (server.spawnNeedsProjectFile !== true) return false;
	const markers = server.rootMarkers ?? server.root.rootMarkers ?? [];
	const queue = [root];
	for (let visited = 0; visited < PROJECT_FILE_SEARCH_MAX_DIRS; visited++) {
		const dir = queue.shift();
		if (dir === undefined) break;
		if (await markerExists(dir, ...markers)) return false;
		for (const entry of await readDirEntriesSafeAsync(dir)) {
			if (visited + queue.length + 1 >= PROJECT_FILE_SEARCH_MAX_DIRS) break;
			if (entry.isDirectory() && !isExcludedDirName(entry.name)) {
				queue.push(path.join(dir, entry.name));
			}
		}
	}
	return true;
}

export function RootWithFallback(
	primary: RootFunction,
	fallback?: RootFunction,
): RootFunction;
export function RootWithFallback(
	primary: ServerRootFunction,
	fallback?: RootFunction,
): ServerRootFunction;
export function RootWithFallback(
	primary: ServerRootFunction,
	fallback: RootFunction = FileDirRoot,
): ServerRootFunction {
	return withRootMarkers(async (file: string): Promise<LspRootVerdict> => {
		// A decline (#5720) is an answer, so it never reaches the fallback.
		const primaryRoot = await primary(file);
		if (primaryRoot) return primaryRoot;
		return fallback(file);
	}, primary.rootMarkers ?? []);
}

export function WorkspacePriorityRoot(
	markerGroups: string[][],
	excludePatterns?: string[],
): RootFunction {
	return withRootMarkers(
		async (file: string) =>
			PriorityRoot(markerGroups, excludePatterns, process.cwd())(file),
		markerGroups.flat(),
	);
}

/**
 * A language server's root, built from its row in `ROOT_RULES`
 * (clients/tool-cwd.ts, #6086): the marker groups (one group is a plain
 * nearest-marker climb, more are tried strongest first), bounded by the
 * session's cwd when the row says so, refused at or above `$HOME` when it says
 * so, and falling back to the nearest `fallback.nearest` marker, else the file's own
 * directory. A row whose root a workspace manifest hoists passes the hoist,
 * which receives the row's markers and climbs from them; a row without a
 * hoist takes none, so the data and the code cannot disagree on which kind a
 * server is. Throws at module load on either mismatch.
 */
export function serverRoot(
	id: string,
	hoist?: (markers: RootMarkerGroups) => RootFunction,
): RootFunction;
export function serverRoot(
	id: string,
	hoist: (markers: RootMarkerGroups) => ServerRootFunction,
): ServerRootFunction;
export function serverRoot(
	id: string,
	hoist?: (markers: RootMarkerGroups) => ServerRootFunction,
): ServerRootFunction {
	const rule = lspRootRule(id);
	if (!rule) throw new Error(`no root rule for LSP server ${id}`);
	if ((rule.anchor === "workspace") !== (hoist !== undefined))
		throw new Error(
			`LSP server ${id}: a workspace row takes a hoist, and only it does`,
		);
	const groups = rule.markers.map((group) => [...group]);
	const climb: ServerRootFunction = hoist
		? hoist(rule.markers)
		: rule.bound === "session"
			? WorkspacePriorityRoot(groups)
			: groups.length === 1
				? NearestRoot(groups[0] as string[])
				: PriorityRoot(groups);
	const home = rule.home === "refuse" ? IgnoreHomeRoot(climb) : climb;
	if (!rule.fallback) return home;
	const nearest = rule.fallback.nearest;
	return RootWithFallback(
		home,
		nearest ? RootWithFallback(NearestRoot([...nearest])) : undefined,
	);
}

function isPermissionFsError(err: unknown): boolean {
	const code = (err as { code?: unknown })?.code;
	return code === "EACCES" || code === "EPERM";
}

/**
 * The directory `markerExists(dir, pattern)` reads to answer for `pattern`:
 * `dir` itself for a plain basename, and the named subdirectory for a pattern
 * that carries a path segment (`"prisma/schema.prisma"`). `NearestRoot`'s
 * freshness records are keyed on these directories, so the derivation lives
 * HERE, next to the probe it describes — a second copy could drift and silently
 * stop covering a pattern shape (#3412).
 */
function markerProbeDir(dir: string, pattern: string): string {
	const normalized = toPosix(pattern);
	const slash = normalized.lastIndexOf("/");
	const parentPattern = slash >= 0 ? normalized.slice(0, slash) : "";
	return parentPattern
		? path.join(dir, ...parentPattern.split("/").filter(Boolean))
		: dir;
}

/** One marker probe's answer; `denied` is the line to log when it is read. */
type MarkerProbe = { found: boolean; denied?: string };

/** Never rejects, so a probe nobody reads settles on its own. */
async function probeMarker(dir: string, pattern: string): Promise<MarkerProbe> {
	if (!pattern.includes("*")) {
		try {
			await stat(path.join(dir, pattern));
			return { found: true };
		} catch (err) {
			return {
				found: false,
				...(isPermissionFsError(err) && {
					denied: `lsp root marker skipped: permission error stat ${path.join(dir, pattern)}`,
				}),
			};
		}
	}

	const normalized = toPosix(pattern);
	const slash = normalized.lastIndexOf("/");
	const basenamePattern = slash >= 0 ? normalized.slice(slash + 1) : normalized;
	if (!basenamePattern) return { found: false };
	const targetDir = markerProbeDir(dir, normalized);
	try {
		const entries = await readdir(targetDir, { withFileTypes: true });
		// Match files/symlinks only — a directory named like the marker (e.g. a
		// `Foo.csproj/` dir) is not a project file. Case-insensitive on win32 to
		// match the filesystem (and the project ignore matcher), via the shared
		// marker-glob helper.
		return { found: direntsHaveMarkerGlobMatch(entries, basenamePattern) };
	} catch (err) {
		return {
			found: false,
			...(isPermissionFsError(err) && {
				denied: `lsp root marker skipped: permission error read ${targetDir}`,
			}),
		};
	}
}

/**
 * The `patterns` present in `dir`, in list order. All probes start together and
 * libuv's thread pool (4 by default) bounds how many run at once, so a slow
 * filesystem is waited on fewer times than one marker at a time (#5814: 2855 ms
 * for 130 serial stats on a stalled Windows runner). They are read in list
 * order: a hit never waits on a later marker, and only a marker that was read
 * logs its permission error.
 */
export async function* markerHits(
	dir: string,
	patterns: readonly string[],
): AsyncGenerator<string> {
	const probes = patterns.map((pattern) => ({
		pattern,
		probe: probeMarker(dir, pattern),
	}));
	for (const { pattern, probe } of probes) {
		const { found, denied } = await probe;
		if (denied) logSessionStart(denied);
		if (found) yield pattern;
	}
}

export async function markerExists(
	dir: string,
	...patterns: string[]
): Promise<boolean> {
	return !(await markerHits(dir, patterns).next()).done;
}

// --- Root Detection Helpers ---

// --- Interactive Install Helper ---

/**
 * A resolved root, the directories whose contents produced it, and when the walk
 * that produced it ran. The memo is only as good as those directories' mtimes —
 * and a directory mtime cannot see a change made inside the same timestamp tick
 * as the walk's own stat (1 s granularity on HFS+/FAT and on some network
 * mounts), so `walkedAt` bounds how long a hit may be served without a real
 * walk at all (#3412 review round 1, M-3421-01). A directory stamped inside
 * the tick before the walk is not memoized in the first place (#4756,
 * `dirMtimeIsRacy`), which leaves the cadence bounding only what a stamp
 * older than the tick can still hide.
 */
type RootMemoEntry = {
	root: string;
	probedDirs: DirMtimeRecord[];
	walkedAt: number;
};

/**
 * One bound for every directory-mtime read this detector awaits. `signal` is
 * `undefined` on purpose: `RootFunction` takes a file path and nothing else, so
 * no hook signal reaches this seam until #2523 AC4 threads one — the wall clock
 * is the live half, and the registry entry says so. The budget is the edit
 * `tool_result` one because that is the hook the per-file touch path runs under
 * and the only hook the contract lets block the host; a tighter number would
 * abandon a revalidation that is strictly CHEAPER than the walk it falls back
 * to, making the hook slower rather than safer.
 */
export const rootMtimeBound = (label: string) =>
	({
		ms: HOOK_WALL_BUDGET_MS.tool_result_edit,
		signal: undefined,
		hook: "tool_result_edit",
		label,
	}) as const;

/**
 * Walk up the directory tree looking for project root markers.
 *
 * NearestRoot(includePatterns, excludePatterns?) → RootFunction
 *
 * - includePatterns: file/dir names that signal the project root (e.g. ["package.json"])
 * - excludePatterns: if any of these exist in a directory, SKIP that directory and
 *   keep walking up toward stopDir — it does not abort resolution. A directory that
 *   matches an exclude pattern is simply never returned as a root; the walk still
 *   continues past it looking for an include-pattern hit higher up (#1671).
 * - stopDir: walk stops here (defaults to filesystem root; set to project cwd for safety)
 * - rank.outranks: says whether a hit outranks the others at ANY distance.
 *   A hit that does not is remembered and the walk goes on looking for one that
 *   does: the nearest outranking hit wins, else the remembered nearest hit. One
 *   walk, one memo entry (#5978: a project's own config above a nearer
 *   manifest). The answer may read the marker's bytes (a `pyproject.toml` that
 *   carries a checker's table); the memo revalidates directory mtimes, not file
 *   bytes, so an edit that flips it in place is served stale for one freshness
 *   cadence (2 s). Without `rank` the first hit wins, as before. A hit above
 *   the session cwd never outranks: the root ceiling would clamp it to the cwd
 *   and discard the nearer hit (#5978).
 * - rank.keepsOwnRoot: a veto, asked only once an outranking hit is found. The
 *   nearest remembered hit it answers `true` for keeps the root instead. It
 *   never outranks anything itself: with no outranking hit the nearest hit
 *   wins whatever it answers (#5978 review V2).
 *
 * Equivalent to createRootDetector; exported under both names for clarity.
 */
export function NearestRoot(
	includePatterns: string[],
	excludePatterns?: string[],
	stopDir?: string,
	rank?: {
		outranks: (dir: string, marker: string) => Promise<boolean>;
		keepsOwnRoot?: (dir: string) => Promise<boolean>;
	},
): RootFunction {
	// Per-instance caches — each NearestRoot(markers) call gets its own Map so
	// different servers (e.g. TypeScript vs Go) with different marker sets never
	// share entries. vi.resetModules() in tests resets module state between cases.
	const cache = new Map<string, RootMemoEntry>();
	// Only cache successful hits. Undefined results are NOT cached so that a
	// newly-created root marker (e.g. package.json or tsconfig.json scaffolded
	// mid-session by the agent) is detected on the next call — the absent →
	// present transition must work without a process restart. The uncached
	// re-walk cost for configless repos is a known trade-off; bounding the
	// walk with stopDir for in-cwd files is the tracked optimization (#1412).
	//
	// A HIT is revalidated instead of trusted for the session: it carries the
	// mtime of every directory the walk probed, and is served only while all of
	// them are unchanged. Without that, a nearer marker scaffolded below an
	// already-resolved root (`swift package init` in a subdirectory) — and a
	// marker REMOVED at the resolved root — stayed invisible for the whole
	// session, the other half of the very transition the paragraph above
	// handles (#3412; same shape as #2922 at the dispatch marker seam).
	const inFlight = new Map<string, Promise<string | undefined>>();
	// The patterns whose probe reads a subdirectory of the walked directory
	// instead of the walked directory itself: a pattern carrying a path segment
	// (`prisma/schema.prisma`) is answered from a subdirectory, so creating that
	// marker bumps the SUBDIRECTORY's mtime and the walked directory's own only
	// when the subdirectory had to be created too. Derived once from this
	// detector's pattern table, so a new pattern shape is covered on arrival
	// without a second list to maintain.
	const subdirPatterns: string[] = [];
	for (const pattern of [...includePatterns, ...(excludePatterns ?? [])]) {
		if (markerProbeDir("", pattern)) subdirPatterns.push(pattern);
	}

	return withRootMarkers(async (file: string): Promise<string | undefined> => {
		// #4689: the walk starts at the directory of the file's path identity,
		// the one the kernel opens, so a link spelling and its target climb the
		// same parents. That directory is also the cache key: every file in it
		// shares a root, and one identity is one key whatever the spelling. It is
		// already an identity, so the key needs only the syntactic fold.
		const identity = realpathOrResolve(file);
		const startDir = path.dirname(identity);
		const dirKey = normalizeEphemeralMapKey(startDir);

		// Fast path: already resolved for this directory, nothing the walk looked at
		// has changed since, and the entry is younger than the shared re-check
		// cadence. One stat per probed directory replaces the whole walk (markers x
		// directories, plus the hit directory's `isExcludedLspRoot` git-boundary
		// walk), so the memo still pays for itself; the cadence is what bounds the
		// axes a directory mtime cannot see — a same-tick create, and a `.gitignore`
		// above the hit changing the exclusion verdict — to one window instead of
		// the session (#3412 review round 1). A fired bound resolves `undefined`,
		// which is NOT freshness: it falls through to the walk.
		const cached = cache.get(dirKey);
		if (
			cached !== undefined &&
			Date.now() - cached.walkedAt < FRESHNESS_CADENCE_MS &&
			(await bounded(
				dirMtimesStillFreshAsync(cached.probedDirs),
				rootMtimeBound("lsp-root-memo-freshness"),
			)) === true
		)
			return cached.root;

		// In-flight deduplication: if N parallel pipelines edit files in the same
		// directory simultaneously, only one stat-walk runs; the rest await the same
		// promise. This is the main fix for parallel-turn LSP timeout spikes.
		const flying = inFlight.get(dirKey);
		if (flying) return flying;

		const probedDirs: DirMtimeRecord[] = [];
		// Stamped before the walk so the window also covers the walk's own duration
		// — the conservative direction, by the walk's runtime (~0.2 ms measured).
		const walkedAt = Date.now();
		const promise = (async (): Promise<string | undefined> => {
			// The hits that do not outrank the rest, nearest first, kept while the
			// walk looks for one that does: the first is the fallback, and each may
			// veto an outranking hit above it.
			const remembered: string[] = [];
			const fsRoot = path.parse(startDir).root;
			// #4689: the stop is the walk's other end, so it is an identity too; a
			// stop spelled through a link (a junction or subst cwd) never contains
			// an identity and the walk would break on its first step.
			const stop = stopDir ? realpathOrResolve(stopDir) : fsRoot;
			// The session cwd is the root ceiling (`enforceLspRootCeiling`): a root
			// above it is clamped to the cwd. A hit above the cwd therefore cannot
			// outrank a nearer one, whose answer the clamp would otherwise throw away
			// (#5978 review F3); it is remembered like any ordinary hit.
			let cwdIdentity: string | undefined;
			const strictlyAboveCwd = (dir: string): boolean => {
				cwdIdentity ??= realpathOrResolve(process.cwd());
				return (relativeInside(dir, cwdIdentity) ?? "") !== "";
			};

			for (const currentDir of walkUpDirs(startDir)) {
				if (stop !== fsRoot && relativeInside(stop, currentDir) === undefined) {
					break;
				}

				// Record every directory this step is about to read, BEFORE reading
				// it. Ordering is the invariant: a marker created between the stat
				// and the probe leaves the record STALE (the next call re-walks and
				// finds it), whereas recording afterwards would store the mtime that
				// already includes the creation and hide it for the session. Only
				// directories up to the hit are recorded — a marker created above a
				// hit cannot change which root is nearest.
				const stepDirs = [
					currentDir,
					...subdirPatterns.map((pattern) =>
						markerProbeDir(currentDir, pattern),
					),
				];
				const stepRecords = await bounded(
					dirMtimeRecordsAsync(stepDirs),
					rootMtimeBound("lsp-root-walk-dir-mtimes"),
				);
				probedDirs.push(...(stepRecords ?? unknownDirMtimeRecords(stepDirs)));

				// Check exclude patterns — skip this dir (but keep walking up)
				if (
					excludePatterns &&
					(await markerExists(currentDir, ...excludePatterns))
				)
					continue;

				// Check include patterns. Exact marker names stay cheap (`stat`), while
				// glob markers like `*.csproj` match real project filenames (#201).
				for await (const pattern of markerHits(currentDir, includePatterns)) {
					if (
						(pattern !== ".git" ||
							currentDir !== realpathOrResolve(os.tmpdir())) &&
						!(await isExcludedLspRoot(currentDir))
					) {
						if (
							rank &&
							(strictlyAboveCwd(currentDir) ||
								!(await rank.outranks(currentDir, pattern)))
						) {
							remembered.push(currentDir);
							continue;
						}
						let root = currentDir;
						for (const dir of remembered) {
							if (await rank?.keepsOwnRoot?.(dir)) {
								root = dir;
								break;
							}
						}
						// The identity, not the spelling: the memo stores this answer
						// under the identity's directory, so it may depend on nothing
						// the spelling adds.
						return enforceLspRootCeiling(root, process.cwd(), identity);
					}
				}

				if (currentDir === stop || currentDir === fsRoot) {
					break;
				}
			}

			return remembered[0] === undefined
				? undefined
				: enforceLspRootCeiling(remembered[0], process.cwd(), identity);
		})();

		inFlight.set(dirKey, promise);
		try {
			const result = await promise;
			// A record stamped inside the file system's timestamp tick before the
			// walk cannot show a later same-tick change (#4756): the answer is
			// returned, not memoized.
			if (
				result !== undefined &&
				!probedDirs.some((r) => dirMtimeIsRacy(r.mtimeMs, walkedAt))
			)
				cache.set(dirKey, { root: result, probedDirs, walkedAt });
			return result;
		} finally {
			inFlight.delete(dirKey);
		}
	}, includePatterns);
}

/**
 * Alias kept for backward compatibility.
 * @alias
 */
export const createRootDetector = NearestRoot;

/**
 * Bound a monorepo-hoist walk-up by the session ceiling: when `file` is inside
 * the session cwd, the walk must stop AT the cwd rather than climb past it —
 * matching enforceLspRootCeiling's clamp semantics but avoiding the wasted stat
 * calls of walking past a boundary we would clamp back down anyway. When
 * `file` is outside the session (isolated tests, out-of-session API callers),
 * enforceLspRootCeiling is a no-op, so the walk is left unbounded (`undefined`).
 */
export function sessionHoistCeiling(
	sessionCwd: string,
	file: string,
): string | undefined {
	// #5954: the file arrives as a key (its path identity) while the cwd can be
	// spelled through a link or an 8.3 short name, so containment asks both
	// axes. The ceiling is the cwd's identity: the walks it bounds climb from a
	// root the root detector returned as an identity, so a spelled ceiling is
	// never met and the walk runs past the session.
	return isSameOrWithin(path.resolve(sessionCwd), path.resolve(file)) ||
		isUnderDir(file, sessionCwd)
		? realpathOrResolve(sessionCwd)
		: undefined;
}

/**
 * Resolve whether `parentPomPath`'s <modules> block declares `childDir` as one
 * of its member modules. Maven multi-module hoisting must only chain through
 * poms that actually declare the child (an undeclared sibling directory that
 * merely happens to sit next to a parent pom stays independently rooted) —
 * this is the "Maven module-chain verification" #1671 asks for, as opposed to
 * rust-analyzer's simpler "any ancestor [workspace] wins" hoist.
 */
/**
 * Strip XML comments to a fixed point rather than in one pass: a single
 * `.replace()` can leave a residual `<!--` behind on adversarially-nested
 * input (CodeQL flags this class as "incomplete multi-character
 * sanitization" — the removal of one comment can expose a delimiter that
 * was itself inside another). Looping until nothing changes closes that gap.
 */
export function stripXmlComments(content: string): string {
	let result = content;
	let previous: string;
	do {
		previous = result;
		result = result.replace(/<!--[\s\S]*?-->/g, "");
	} while (result !== previous);
	return result;
}
