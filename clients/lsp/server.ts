import type { LspOrphanProcess } from "./server-traits.js";
/**
 * LSP Server Definitions for pi-lens
 *
 * Defines 40+ language servers with:
 * - Root detection (monorepo support)
 * - Auto-installation strategies
 * - Platform-specific handling
 */

import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { access, readFile, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	getGlobalPiLensDir,
	getProjectIgnoreGlobs,
	isExcludedDirName,
	isPathIgnoredByProject,
} from "../file-utils.js";
import {
	augmentPythonEnvironment,
	detectPythonEnvironment,
	hasProjectVenv,
	PYTHON_COMPILE_VERDICT_SERVER_ID,
	pythonEnvironmentToolCandidates,
	readDeclarationFile,
} from "../python-environment.js";

// Re-exported for the callers that ask this module for the venv probe (#4638).
export { detectPythonVenv } from "../python-environment.js";
import { readProjectJsonAsync } from "../json-cache-read.js";
import { STAGE_TMP_PATTERN } from "../atomic-write-staging.js";
import {
	DOTNET_CSHARP_PROJECT_MARKERS,
	DOTNET_CSHARP_ROOT_MARKERS,
	DOTNET_CSHARP_SOLUTION_MARKERS,
	DOTNET_FSHARP_ROOT_MARKERS,
	KIND_EXTENSIONS,
	LEAN_ROOT_MARKERS,
} from "../file-kinds.js";
import {
	extensionsForLanguage,
	isTypeScriptFile,
} from "../language-registry.js";
import {
	CARGO_WORKSPACE_MEMBER_DIALECT,
	direntsHaveMarkerGlobMatch,
	isAbsoluteFilePath,
	isAtOrAboveHomeDir,
	isFullyQualified,
	isUnderDir,
	isWindowsPath,
	isWithinForm,
	matchesWorkspaceMemberPattern,
	normalizeEphemeralMapKey,
	pathsEqual,
	realpathOrResolve,
	relativeInside,
	toPosix,
	toProjectRelativePath,
	walkUpDirs,
} from "../path-utils.js";
import {
	ensureTool,
	findManagedToolBinary,
	getToolEnvironment,
	getToolPath,
} from "../installer/index.js";
import * as installer from "../installer/index.js";
import { commandSearchReachesProject } from "../package-manager.js";
import {
	classifyProbeFailure,
	describeInstallAttempt,
	logAvailabilityDecision,
} from "../dispatch/runners/utils/availability-policy.js";
import { resolveOpengrepConfig } from "../opengrep-config.js";
import { isZshDialect, resolveShellFileDialect } from "../shell-dialect.js";
import {
	isZizmorAuditTarget,
	resolveZizmorGitHubToken,
} from "../zizmor-config.js";
import { logLatency } from "../latency-logger.js";
import { isLspInstallDisabled } from "../env-utils.js";
import { logSessionStart } from "../sessionstart-logger.js";
import { readDirEntriesSafeAsync } from "../source-walker.js";
import { findLocalSgconfig, resolveBaselineSgconfig } from "../sgconfig.js";
import { findLocalTyposConfig } from "../typos-config.js";
import { resolvePackagePath } from "../package-root.js";
import { resolveToolCwd } from "../tool-cwd.js";
import {
	type DirMtimeRecord,
	dirMtimeIsRacy,
	dirMtimeRecordsAsync,
	dirMtimesStillFreshAsync,
	unknownDirMtimeRecords,
} from "../workspace-topology.js";
import { bounded } from "../deadline-utils.js";
import {
	DEFAULT_LSP_SERVER_ROLE,
	type LspLaunchVariant,
	type LspReplyOrdering,
	type LspResendRecheck,
	type LspServerRole,
} from "./server-traits.js";
import { FRESHNESS_CADENCE_MS } from "../freshness-cadence.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import {
	getDegradationLedgerGeneration,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import {
	hasCargoWorkspaceTable,
	hasTomlTable,
	readCargoWorkspaceExclude,
	readCargoWorkspaceMembers,
	readTextFileOrUndefined,
} from "../cargo-manifest.js";
import { resolveAstGrepNativeExe } from "./wait-policy/index.js";
import {
	findCommandAsync,
	hasSpawnFailureKind,
	isCommandAvailableAsync,
	safeSpawnAsync,
} from "../safe-spawn.js";
import {
	type LSPProcess,
	admitProjectSuppliedTsserver,
	isLspProjectCodeAdmitted,
	launchLSP,
	launchViaNode,
} from "./launch.js";
import { ephemeralStagingRoot } from "../ephemeral-root.js";
import { createLombokJdtlsArgs } from "./lombok.js";
import { resolveJavaRuntimeEnv } from "./jvm-runtime.js";
import { normalizeMapKey } from "./path-utils.js";
import { getRubyVersionDirNamesSync } from "./ruby-drive-dirs.js";
import { getProcessSingleton } from "../process-singletons.js";
import {
	createGenerationSource,
	type GenerationHandle,
} from "../generation-guard.js";
import {
	isUntrustedProjectPath,
	recordProjectCommandRefusal,
	withUnadmittedRootSpawns,
} from "../session-repository.js";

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

function withRootMarkers<R extends ServerRootFunction>(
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
				reason: `lsp:server-root-${rootFailed ? "failed" : "fallback"}:${filePath}`,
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
 * The config files the Python checkers read for themselves: pyright and
 * basedpyright share `pyrightconfig.json`, ty reads `ty.toml`. A directory that
 * holds one is the project the checker was configured for, so it outranks the
 * generic markers below it, and a nested one keeps its own client (#5978,
 * #4547). The same three checkers read a table of `pyproject.toml`, which
 * needs a content check (`pyprojectDeclaresChecker`).
 */
const PYTHON_CHECKER_CONFIG_FILES = ["pyrightconfig.json", "ty.toml"] as const;
/**
 * The checker's table or any dotted sub-table of it (`[tool.ty.rules]`,
 * `[tool.pyright.defineConstant]`). `tool.tyx` and `tool.pyrightx` stay out:
 * the optional suffix starts with a dot. The array-table form
 * (`[[tool.pyright.executionEnvironments]]`) is the same source in its own
 * brackets (`pyprojectDeclaresChecker`).
 */
const PYTHON_CHECKER_PYPROJECT_TABLE = String.raw`tool\.(?:pyright|basedpyright|ty)(?:\.[^\]\n]+)?`;

/**
 * Markers that make a nested root a boundary only for the servers of one
 * language, keyed by language id. A `requirements.txt` or a `.csproj` marks a
 * Python or .NET project, while a TypeScript, YAML or Markdown client in the
 * same directory still shares its ancestor's client (#4548, #5937). A server
 * is in scope when it handles one of the language's extensions.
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

async function isExcludedLspRoot(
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

export interface LSPSpawnResult {
	process: LSPProcess;
	initialization?: Record<string, unknown>;
	source?: "direct" | "managed" | "package-manager" | "interactive";
	/**
	 * Which concrete binary/protocol variant was launched for this server
	 * id, when a single `LSPServerInfo.id` can mean more than one actual
	 * server (e.g. "typescript" = classic typescript-language-server OR
	 * TS7's native `tsc --lsp --stdio`). Per-server behavioral knowledge
	 * keyed by server id (`wait-policy/strategies.ts`'s `silentOnClean` etc.)
	 * is only proven for the variant it was measured against — this lets
	 * such knowledge-consumers (the #458 cascade tier classifier) tell
	 * the variants apart. Undefined = single-variant server, or a
	 * variant-carrying server that hasn't been updated to report one yet;
	 * treat as the classic/default behavior (fail-safe).
	 */
	launchVariant?: LspLaunchVariant;
	/**
	 * A replacement launch the registry takes at most once when this process
	 * fails before `initialize` completes (`createLSPClient` throws). Only a
	 * launch with a known-good sibling sets it (#5504: effect-tsgo -> native).
	 * The callback writes its own record; a fallback result's own
	 * `initializeFallback` is ignored.
	 */
	initializeFallback?: (
		failure: unknown,
	) => Promise<LSPSpawnResult | undefined>;
}

export interface LSPSpawnOptions {
	allowInstall?: boolean;
	/** Session trust does not authorize adopted project code. */
	projectCodeAllowed?: boolean;
	sessionRoot?: string;
}

export interface LSPServerInfo {
	/** Command-line markers and OS images for the ownership-gated orphan scan. */
	orphanProcess?: LspOrphanProcess;

	id: string;
	name: string;
	extensions: readonly string[];
	/**
	 * Idle-eviction policy for this server's clients. #5700: every client is
	 * released after the shared idle window and rebuilds on the next request,
	 * unless the server is declared `resident` (the only opt-out; it needs a
	 * reason row in `tests/config/lsp-idle-eviction-reasons.json`).
	 * `transparent` = the nightly measured the release as safe (findings
	 * preserved after respawn). `unmeasured` = no such evidence yet; evicted
	 * all the same, and the nightly's drift check flags a measured veto.
	 */
	idleEviction: "transparent" | "resident" | "unmeasured";
	/** True for entries supplied through `lsp.servers.*`, not the built-in table. */
	custom?: boolean;
	/**
	 * True when the server recompiles an open document from disk on the client's
	 * own first-open `workspace/didChangeWatchedFiles` and publishes an empty set
	 * that erases the error it published first (#5131). The client then holds
	 * that one empty echo. A config-declared server gets the same hold through
	 * `custom`; a built-in row that shares the behaviour declares it here.
	 */
	echoesOwnNotice?: boolean;
	/** True when startup/indexing can execute project-owned build or plugin code. */
	executesProjectCode?: boolean;
	/** Set by compileLspRegistry after the source trust decision is admitted. */
	trustAllowed?: boolean;
	/**
	 * The server's own binary command token (args are a separate field, so
	 * the token IS what an availability probe would ask for). Present on
	 * custom rows — projected from `CustomServerConfig.command` at
	 * registration — and read by the runner-coverage seam as the availability
	 * gate for that row's config-declared `covers` claim: a custom command
	 * the probe cannot find fails the claim closed and the CLI runner runs.
	 * Builtin rows leave this undefined; their lane availability speaks
	 * through {@link BUILTIN_SERVER_RUNNER_COVERS}'s gate commands.
	 */
	command?: string;
	/**
	 * Dispatch runner ids this server subsumes (`#233` dormant-when-LSP-covers).
	 * Config-supplied for custom servers (`lsp.servers.<id>.covers`, the stacked
	 * PR); BUILTIN rows keep this undefined and declare the same fact through
	 * {@link BUILTIN_SERVER_RUNNER_COVERS}, which also carries the availability
	 * gates the runner must pass before honouring the fact. Undefined never
	 * means "covers nothing" — only the facts table may claim a builtin's reach,
	 * so a covers entry cannot be invented per row without review.
	 */
	covers?: readonly string[];
	root: ServerRootFunction;
	/** Marker table used by the shared LSP cwd/root seam. */
	rootMarkers?: readonly string[];
	/**
	 * #4760: this server's workspace walk is bounded by its ROOT, and it needs
	 * no project config, so a file with no marker ancestor is hosted at its own
	 * directory (the shared `FileDirRoot` fallback) rather than at
	 * `process.cwd()`. A `$HOME`-cwd session would otherwise hand the scanner
	 * the whole home tree; measured, opengrep's workspace-targets walk does not
	 * answer `initialize` inside 150 s there.
	 *
	 * `fileDir` (default) is the declared behaviour. `decline` refuses any
	 * file whose RESOLVED root is at or above `$HOME`, whatever route reached
	 * it: a file directly in the home directory, an excluded directory
	 * (`~/testdata`) that `FileDirRoot` walks up past, a `.git` at `$HOME`, or
	 * the session-cwd ceiling. No such root is small enough to walk, so the
	 * client is declined before any process starts, with one bounded record
	 * per session (#4769 review F1).
	 */
	looseFileRoot?: "fileDir" | "decline";
	/**
	 * The lifecycle-class trait (#1488, #1756 stage 1): "language" = the file's
	 * primary language server (one is chosen per file); "auxiliary" = a
	 * cross-cutting, diagnostic-only server (security, spelling, …) that
	 * attaches across many languages and runs ALONGSIDE the primary — never
	 * selected as primary, collected only on the with-auxiliary diagnostics
	 * path. See clients/dispatch/auxiliary-lsp.ts.
	 *
	 * NON-OPTIONAL. It was `role?:` before #1488 and 44 sites answered "is this
	 * an auxiliary?" with their own `role !== "auxiliary"` test, so an absent
	 * role read as a language server by negation: a third role would have been
	 * silently classified as a primary at every one of them, with no compile
	 * error and no failing test. Every registry row now declares it, and the
	 * two constructions that cannot — a custom server from `lsp.servers.<id>`,
	 * whose public `role` field stays reserved and inert until its catalog
	 * slice, and this file's two server factories — apply
	 * {@link DEFAULT_LSP_SERVER_ROLE} explicitly. Ask {@link isAuxiliary},
	 * never the literal.
	 */
	role: LspServerRole;
	/**
	 * #1722 reply-ordering trait: whether a reply proves the server processed
	 * the content notifications written before it. Consumed by the auxiliary
	 * notify barrier (`paceAuxNotify` in clients/lsp/index.ts), whose soundness
	 * rests on the answer — see {@link LspReplyOrdering} for the measured
	 * evidence and the fail-safe `unmeasured` default.
	 */
	replyOrdering?: LspReplyOrdering;
	/**
	 * #4782 unchanged-bytes re-check trait: whether a didChange carrying the
	 * bytes the server holds makes it check the document again. Consumed by the
	 * bash-write primary phase (`resyncHeldPrimaries` in clients/lsp/index.ts);
	 * see {@link LspResendRecheck} for the measured evidence and the fail-safe
	 * `unmeasured` default.
	 */
	resendRecheck?: LspResendRecheck;
	/**
	 * ID of the preferred language server this server backs up. Primary selection
	 * already tries language servers in registry order; this marker prevents an
	 * aggregate `clientScope: "all"` diagnostics pass from launching the fallback
	 * alongside a working preferred server.
	 */
	fallbackFor?: string;
	/**
	 * #3750: true when the server analyses nothing for a file outside a project
	 * (rust-analyzer: detached files; csharp-ls/OmniSharp/FSAutocomplete need a
	 * solution or project). Only then is an empty answer under a root fallback
	 * demoted to unconfirmed. Omitted/false for servers whose root markers are
	 * optional config (lua-language-server, nixd, deno, ...): they analyse
	 * standalone files, so their verdict is unchanged. Claim only measured or
	 * documented behaviour.
	 */
	requiresProjectRoot?: boolean;
	/**
	 * #4806: the server's own process aborts when its cwd has none of its root
	 * markers anywhere below it (csharp-ls throws "no .csproj/.fsproj or sln
	 * files found" on a thread-pool thread and the .NET runtime raises SIGABRT).
	 * Set, the registry declines the spawn before any process starts when
	 * {@link declinesProjectlessRoot} finds no marker in a bounded search of the
	 * root's subtree. Omitted (the default for every other server): spawn.
	 * `requiresProjectRoot` only words an empty answer; this trait gates a spawn.
	 */
	spawnNeedsProjectFile?: boolean;
	/** Simple command name whose absence disables spawn attempts briefly across roots. */
	availabilityKey?: string;
	/** Simple binary name whose project-local install must be refused for adopted roots. */
	projectLocalCommand?: string;
	/**
	 * Optional extra candidacy gate beyond `extensions`. When present, a file
	 * must ALSO satisfy this predicate to be a candidate server for it — for a
	 * server whose extension match is necessarily broader than what it can
	 * actually do useful work on (e.g. zizmor attaches to the "yaml" extension
	 * set but only ever reports on GitHub Actions workflow/action/dependabot
	 * paths, #636). Keeps a guaranteed-no-op file out of the candidate list
	 * entirely — no spawn, no notify, no diagnostics-wait budget spent.
	 * Runs on every candidate lookup, so keep it cheap; a content-reading
	 * filter (Bash's) does bounded file I/O per call, not an in-memory match.
	 */
	pathFilter?: (filePath: string) => boolean;
	/**
	 * Optional per-server initialize timeout.
	 * Useful for servers like Ruby LSP that do real project bootstrap work
	 * before they can answer initialize.
	 */
	initializeTimeoutMs?: number;
	/**
	 * Optional per-server wait budget for navigation requests that need a client
	 * to become ready first.
	 */
	clientWaitTimeoutMs?: number;
	/**
	 * #1714 backlog trait: how many document notifies this AUXILIARY server may
	 * hold unacknowledged before the next notify has to prove the server
	 * drained its input (`paceAuxNotify` and `auxNotifyBacklogAtCeiling`,
	 * clients/lsp/index.ts). Ignored for primaries — they serve one file per
	 * touch and are not the fan-out target a project sweep floods.
	 *
	 * Omit to take the shared auxiliary default. Set it only for a server class
	 * with evidence of a lower ceiling. Read through
	 * {@link serverTraits}, which is the one place the declaration, the
	 * `PI_LENS_LSP_AUX_NOTIFY_INFLIGHT` override and the default are ordered
	 * (#1756 stage 1).
	 */
	notifyInflightLimit?: number;
	/**
	 * Server recomputes/pushes dependent-file diagnostics after primary file changes.
	 * Cascade can read its passive snapshot instead of actively touching neighbors.
	 */
	autoPropagateDiagnostics?: boolean;
	/**
	 * The configuration section (one name) that this server's `initialization`
	 * blob IS the contents of, for a server that PULLS its settings under that
	 * name. rust-analyzer applies `initializationOptions` flat at startup and
	 * then pulls the `rust-analyzer` section; with no mapping that pull is
	 * answered `{}` (#4758), and an empty client config is a no-op it skips, so
	 * today the mapping only makes the pull answer repeat what startup already
	 * applied. The effect of the pull answer is unmeasured (#4512). The client
	 * answers the section from the blob (user `serverOverrides` included) and
	 * leaves `initializationOptions` unwrapped. A server whose settings already
	 * sit under their section names inside the blob (pyright:
	 * {@link pyrightInitialization}) omits it. It sits on the server, not the
	 * spawn result, so a user `command` override that replaces `spawn` keeps it.
	 */
	settingsSection?: string;
	spawn(
		root: string,
		options?: LSPSpawnOptions,
	): Promise<LSPSpawnResult | undefined>;
	autoInstall?: () => Promise<boolean>;
}

function canInstall(allowInstall?: boolean): boolean {
	return allowInstall !== false && !isLspInstallDisabled();
}

const DIRECT_LSP_NEGATIVE_TTL_MS = Math.max(
	30_000,
	Number.parseInt(
		process.env.PI_LENS_DIRECT_LSP_NEGATIVE_TTL_MS ?? "600000",
		10,
	) || 600_000,
);
const directLspCommandUnavailableUntil = new Map<string, number>();
const directLspCommandSkipLoggedUntil = new Map<string, number>();

// Availability rows are emitted from the same async launch path that owns the
// live LSP generation. A session reset can retire that generation while a
// managed lookup, install, or launch is still awaiting; stale work must not
// publish into the replacement session (#2351, shape 22).
//
// The LSP service is a process singleton, so this counter is one too: a source
// built per module evaluation would give a second evaluation a second counter
// for one service, and a handle captured through the first would stay current
// after the second's `resetLSPService` (#3733, N4 of #3609). The cell shares
// the `lsp.service` lifetime; it is a sibling family because `lsp/index.ts`,
// which owns that cell, imports this module.
const LSP_SERVICE_GENERATION_FAMILY = "lsp.service.generation";
/**
 * The counter name `generation` is frozen: a cell of another version hands it
 * over by name, so a renamed or nested counter would restart its sequence
 * within the process. Add a field beside it; never rename or move it.
 */
const LSP_SERVICE_GENERATION_VERSION = 1;

function lspServiceGenerationCell(): { generation: number } {
	let seed = 0;
	return getProcessSingleton(
		LSP_SERVICE_GENERATION_FAMILY,
		LSP_SERVICE_GENERATION_VERSION,
		() => ({ generation: seed }),
		(previous) => {
			// A cell from another build is replaced, but its count seeds the new
			// one: a generation never repeats within a process.
			const value = (previous as { generation?: unknown } | undefined)
				?.generation;
			seed =
				typeof value === "number" && Number.isSafeInteger(value) && value > 0
					? value
					: 0;
		},
	);
}

const lspLaunchAvailabilityGeneration = createGenerationSource(
	"lsp-launch-availability",
	lspServiceGenerationCell,
);

export function resetLspLaunchAvailabilityGeneration(): void {
	lspLaunchAvailabilityGeneration.bump();
}

/**
 * #3576: the LSP service generation, for work that outlives the hook that
 * started it. `resetLSPService` bumps it on every retire (session_start,
 * session_shutdown, the idle reset), including the two that do not bump the
 * runtime session; a stale handle means `getLSPService()` would now build,
 * and a touch spawn, a server for a service that was retired.
 */
export function captureLspServiceGeneration(): GenerationHandle {
	return lspLaunchAvailabilityGeneration.capture();
}

function staleLaunch(
	generation: GenerationHandle,
	subject: string,
	proc?: LSPProcess,
): boolean {
	if (generation.isCurrent()) return false;
	try {
		proc?.process?.kill();
	} catch {
		// Best-effort cleanup for a process returned after service retirement.
	}
	generation.guardedWrite(subject, () => undefined);
	return true;
}

async function installEvidenceForLaunch(
	toolId: string,
	installed: string,
	attempt: Parameters<typeof describeInstallAttempt>[0],
): Promise<Record<string, unknown>> {
	const evidence = describeInstallAttempt(attempt);
	const confirmedManagedPath = await findManagedToolBinary(toolId);
	return {
		...evidence,
		binary: path.basename(installed),
		...(confirmedManagedPath !== undefined &&
			pathsEqual(confirmedManagedPath, installed) && {
				source: "managed-dir",
			}),
	};
}

function captureInstallAttempt(
	toolId: string,
): Parameters<typeof describeInstallAttempt>[0] {
	try {
		// Capture synchronously after ensureTool resolves. Reading this later, after
		// launch/evidence awaits, can observe another concurrent ensure's outcome.
		return installer.getInstallAttempt?.(toolId);
	} catch {
		// Older test doubles do not expose this production export.
	}
	return undefined;
}

/** Re-arm direct-command availability for the next session. */
export function resetDirectLspCommandAvailability(): void {
	directLspCommandUnavailableUntil.clear();
	directLspCommandSkipLoggedUntil.clear();
}

/** Test seam for seeding the real negative-cache path. */
export function _markDirectLspCommandUnavailableForTests(
	command: string,
): void {
	markDirectLspCommandUnavailable(command);
}

function pruneExpiredDirectLspNegativeEntries(now = Date.now()): void {
	for (const [command, until] of directLspCommandUnavailableUntil) {
		if (until <= now) {
			directLspCommandUnavailableUntil.delete(command);
			directLspCommandSkipLoggedUntil.delete(command);
		}
	}
	for (const [command, until] of directLspCommandSkipLoggedUntil) {
		if (until <= now) directLspCommandSkipLoggedUntil.delete(command);
	}
}

function isSimpleCommand(command: string): boolean {
	return (
		!isFullyQualified(command) &&
		!command.includes("/") &&
		!command.includes("\\")
	);
}

export function isDirectLspCommandTemporarilyUnavailable(
	command: string,
): boolean {
	const now = Date.now();
	pruneExpiredDirectLspNegativeEntries(now);
	const until = directLspCommandUnavailableUntil.get(command);
	if (!until || until <= now) {
		directLspCommandUnavailableUntil.delete(command);
		return false;
	}
	const loggedUntil = directLspCommandSkipLoggedUntil.get(command) ?? 0;
	if (loggedUntil <= now) {
		logSessionStart(
			`lsp direct command ${command}: skipped by negative availability cache (${Math.max(0, until - now)}ms remaining)`,
		);
		directLspCommandSkipLoggedUntil.set(command, until);
	}
	return true;
}

function markDirectLspCommandUnavailable(command: string): void {
	if (!isSimpleCommand(command)) return;
	directLspCommandUnavailableUntil.set(
		command,
		Date.now() + DIRECT_LSP_NEGATIVE_TTL_MS,
	);
	directLspCommandSkipLoggedUntil.delete(command);
}

const PI_LENS_BIN_DIR = path.join(getGlobalPiLensDir(), "bin");

// ---------------------------------------------------------------------------
// Unified binary resolution + launch
// ---------------------------------------------------------------------------
//
// Replaces the four ad-hoc patterns (launchWithDirectOrPackageManager,
// spawnWithInteractiveInstall, manual ensureTool chains, installPolicy enum).
//
// Resolution chain (first match wins):
//   1. Explicit candidates (project node_modules, full paths)
//   2. System PATH (bare command name)
//   3. ensureTool() — managed npm/pip install via installer registry
//   4. runtimeInstall — language-native install (go install, gem install, …)
//   5. [future] github — platform binary download
//
// All steps are silent and gated by canInstall(). Returns undefined if no
// binary can be found or installed.

export interface ResolveAndLaunchSpec {
	/** Ordered list of full paths / bare commands to try first */
	candidates: string[];
	/** LSP args to pass on launch */
	args: string[];
	/** Working directory */
	cwd: string;
	/** Optional env overrides */
	env?: NodeJS.ProcessEnv;
	/** installer tool ID — checked/installed via ensureTool() */
	managedToolId?: string;
	/** Runtime install: check this command is on PATH, then run installer */
	runtimeInstall?: {
		runtimeCommand: string;
		install: () => Promise<boolean>;
		/** After a successful install, retry these candidates (defaults to spec.candidates) */
		retryCandidates?: string[];
	};
	/**
	 * #5674: the trust refusals of a spawn that tries several stages. The spawn
	 * passes one object to every stage; each call adds the refusals it met, so a
	 * later managed lookup obeys a refusal an earlier stage met (#4515).
	 */
	refusals?: { refused: boolean; bareRefused: boolean };
}

/**
 * #4515/#5674: whether a bare-name lookup this process starts (the installer's
 * PATH rung, its npm and Python probes, a runtime install) can reach a root the
 * spawn has not admitted for project code: a PATH entry reaches the root, or a
 * stage already refused a bare candidate that resolved into it. The launcher
 * drops those entries from its own child's PATH; these lookups read the
 * process PATH, so their callers skip the lookup instead.
 */
function bareLookupReachesUnadmittedRoot(
	cwd: string,
	refusals?: ResolveAndLaunchSpec["refusals"],
): boolean {
	return (
		!isLspProjectCodeAdmitted() &&
		(refusals?.bareRefused === true || commandSearchReachesProject(cwd))
	);
}

/**
 * #4515: the managed rung of a launch. The repair must not run project code,
 * so when a bare-name lookup can reach an unadmitted root, only pi-lens's own
 * store is read and nothing is installed. Every LSP managed lookup goes
 * through here: the resolver, Python's managed stage, and TypeScript's.
 */
async function lookupManagedTool(
	toolId: string,
	cwd: string,
	refusals: ResolveAndLaunchSpec["refusals"],
	...ensureOptions: [] | [{ allowInstall?: boolean; forceReinstall?: boolean }]
): Promise<{ found: string | undefined; storeOnly: boolean }> {
	const storeOnly = bareLookupReachesUnadmittedRoot(cwd, refusals);
	if (storeOnly) {
		// #5678 verify V3: the reason names the trigger that held.
		const trigger =
			refusals?.bareRefused === true
				? "a bare candidate resolved into the project and was refused"
				: "a PATH entry reaches a project not admitted for project code";
		recordDegradationOnce({
			kind: "lsp-registry-decision",
			subject: `store-only-repair:${toolId}`,
			reason: `LSP repair read only the pi-lens tool store: ${trigger}, so nothing was probed on PATH or installed`,
			metadata: { field: "store-only-repair", tool: toolId },
		});
	}
	logSessionStart(
		`lsp launch ensure-tool start tool=${toolId} cwd=${cwd} storeOnly=${storeOnly}`,
	);
	return {
		found: await (storeOnly
			? getToolPath(toolId, { storeOnly: true })
			: spawnsJudgedAgainstRoot(cwd, () =>
					ensureTool(toolId, ...ensureOptions),
				)),
		storeOnly,
	};
}

/**
 * #5674: run `lookup` so that, for a root not admitted for project code, every
 * bare name it spawns (the installer's PATH rung and probes, a runtime
 * install) is refused at the spawn seam when it resolves into the root: a
 * link in a global bin dir passes the PATH-entry test above, not this one.
 */
function spawnsJudgedAgainstRoot<T>(cwd: string, lookup: () => T): T {
	return isLspProjectCodeAdmitted()
		? lookup()
		: withUnadmittedRootSpawns(cwd, lookup);
}

export async function resolveAndLaunch(
	spec: ResolveAndLaunchSpec,
	allowInstall: boolean | undefined,
): Promise<
	| { process: LSPProcess; source: "direct" | "managed" | "package-manager" }
	| undefined
> {
	const generation = lspLaunchAvailabilityGeneration.capture();
	const toolLabel =
		spec.managedToolId ??
		spec.candidates[spec.candidates.length - 1] ??
		"unknown";
	let lastRuntimeFailure: Error | undefined;
	const trackRuntimeFailure = (err: unknown): void => {
		const message = err instanceof Error ? err.message : String(err);
		if (!hasSpawnFailureKind(err, "tool-not-found")) {
			lastRuntimeFailure = err instanceof Error ? err : new Error(message);
		}
	};

	// #2140: consult the release-managed binary directory (~/.pi-lens/bin)
	// BEFORE the bare-PATH candidates below. A bare `candidates: ["opengrep"]`
	// entry only ever resolves through the OS's own PATH lookup — never that
	// directory — so a github/maven/archive-strategy tool installed there with
	// no PATH entry ENOENTs every direct candidate first, only to have the
	// managed-install step further down find the very same binary a few
	// hundred ms later. `findManagedToolBinary` does a bare `fs.access`, no
	// spawn, so this costs at most a few stat calls per server launch attempt
	// (not per file/dispatch — launches are session-scoped). Mirrors
	// `findManagedNodeToolBinary`'s npm-managed fast path (runner-helpers.ts)
	// and `SecurityScanClient.probeVersion`'s equivalent fix for the CLI-scan
	// half of this same issue (#2140, landed in PR #2148/#2137).
	const managedProbeStartedAt = Date.now();
	const managedCandidate = spec.managedToolId
		? await findManagedToolBinary(spec.managedToolId)
		: undefined;
	if (staleLaunch(generation, `${toolLabel}:findManagedToolBinary`)) {
		return undefined;
	}
	const candidates =
		managedCandidate && !spec.candidates.includes(managedCandidate)
			? [managedCandidate, ...spec.candidates]
			: spec.candidates;

	// A candidate that fails while a LATER candidate (or managed install)
	// succeeds is just fallback, not a failure — logging each immediately floods
	// the logs with scary "candidate failed / npm shim failed / Run npm install"
	// lines that read as smells even though the launch succeeded. Collect them and
	// surface only if ALL direct candidates fail.
	const candidateFailures: Array<{
		index: number;
		command: string;
		message: string;
		err: unknown;
	}> = [];

	// Step 1 & 2 — try all explicit candidates (includes bare command = PATH lookup)
	for (const [index, command] of candidates.entries()) {
		logLatency({
			type: "phase",
			phase: "lsp_launch_candidate_attempt",
			filePath: spec.cwd,
			durationMs: 0,
			metadata: {
				tool: toolLabel,
				command,
				index,
				totalCandidates: candidates.length,
				allowInstall: canInstall(allowInstall),
			},
		});
		logSessionStart(
			`lsp launch candidate attempt tool=${toolLabel} idx=${index}/${candidates.length - 1} command=${command} cwd=${spec.cwd}`,
		);
		try {
			const proc = await launchLSP(command, spec.args, {
				cwd: spec.cwd,
				env: spec.env,
			});
			if (staleLaunch(generation, `${toolLabel}:launchLSP:${command}`, proc)) {
				return undefined;
			}
			logLatency({
				type: "phase",
				phase: "lsp_launch_candidate_success",
				filePath: spec.cwd,
				durationMs: 0,
				metadata: {
					tool: toolLabel,
					command,
					index,
					source: "direct",
				},
			});
			logSessionStart(
				`lsp launch candidate success tool=${toolLabel} idx=${index} command=${command} source=direct`,
			);
			// The managed-dir fast path (#2140) IS the availability probe for a
			// release-managed tool: a real spawn just confirmed the binary
			// findManagedToolBinary resolved actually launches. Gated on the exact
			// managed candidate (never a later bare-PATH fallback), so a session
			// start with the binary present emits exactly one decision and a
			// developer-PATH-resolved copy (no managed binary at all) emits none —
			// unchanged from before this fix.
			if (managedCandidate !== undefined && command === managedCandidate) {
				logAvailabilityDecision({
					tool: toolLabel,
					verdict: "available",
					outcome: "success",
					cause: "ok",
					elapsedMs: Date.now() - managedProbeStartedAt,
					latched: false,
					producer: "lsp-launch",
					classifiedBy: "probe",
					evidence: {
						binary: path.basename(managedCandidate),
						source: "managed-dir",
						correctsLatchedRow: false,
					},
				});
			}
			return { process: proc, source: "direct" };
		} catch (err) {
			if (staleLaunch(generation, `${toolLabel}:launchLSP:${command}`)) {
				return undefined;
			}
			const message = err instanceof Error ? err.message : String(err);
			// Defer logging: only a failure if no later candidate/install succeeds.
			candidateFailures.push({ index, command, message, err });
			// try next
		}
	}

	// All direct candidates failed (a successful one returns above). Surface the
	// deferred failures now so the all-failed case stays fully diagnosable.
	for (const failure of candidateFailures) {
		logLatency({
			type: "phase",
			phase: "lsp_launch_candidate_failed",
			filePath: spec.cwd,
			durationMs: 0,
			metadata: {
				tool: toolLabel,
				command: failure.command,
				index: failure.index,
				error: failure.message,
			},
		});
		logSessionStart(
			`lsp launch candidate failed tool=${toolLabel} idx=${failure.index} command=${failure.command} error=${failure.message}`,
		);
		trackRuntimeFailure(failure.err);
	}
	const refusals = spec.refusals ?? { refused: false, bareRefused: false };
	for (const failure of candidateFailures) {
		if (!hasSpawnFailureKind(failure.err, "trust-refused")) continue;
		refusals.refused = true;
		if (isSimpleCommand(failure.command)) refusals.bareRefused = true;
	}
	// #4515: a project-local candidate refused by trust is repairable too: the
	// managed install lives outside the project, so it needs no trust.
	const hasOnlyRepairableCandidateFailures = candidateFailures.every(
		(failure) =>
			hasSpawnFailureKind(failure.err, "tool-not-found") ||
			hasSpawnFailureKind(failure.err, "trust-refused"),
	);
	if (!hasOnlyRepairableCandidateFailures) {
		if (lastRuntimeFailure) throw lastRuntimeFailure;
		return undefined;
	}

	if (!canInstall(allowInstall)) {
		logSessionStart(
			`lsp launch install blocked tool=${toolLabel} cwd=${spec.cwd} allowInstall=${allowInstall !== false} globalDisabled=${isLspInstallDisabled()}`,
		);
		logLatency({
			type: "phase",
			phase: "lsp_launch_install_blocked",
			filePath: spec.cwd,
			durationMs: 0,
			metadata: {
				tool: toolLabel,
				allowInstall,
				globalInstallDisabled: isLspInstallDisabled(),
			},
		});
		// #5674: repairable candidates exhausted this stage, not the caller's
		// later stages. Refusals retain their decision and candidate records.
		return undefined;
	}

	// Step 3 — managed install via installer registry (#4515: store only after
	// a refusal that a bare-name lookup could reach; see lookupManagedTool)
	if (spec.managedToolId) {
		// Neither the managed-dir stat (#2140) nor any bare-PATH candidate
		// resolved this tool — the negative counterpart to the fast-path
		// "available" decision above, mirroring `SecurityScanClient.probeVersion`'s
		// failure record so the negative case is visible in latency.log rather
		// than swallowed by going straight to the install attempt.
		const failedCandidate = candidateFailures.at(-1);
		const classifiedFailure = classifyProbeFailure(
			{
				error:
					failedCandidate?.err instanceof Error
						? failedCandidate.err
						: undefined,
				spawnFailure: {
					kind: (["tool-not-found", "trust-refused"] as const).find((kind) =>
						hasSpawnFailureKind(failedCandidate?.err, kind),
					),
				},
			},
			{ command: failedCandidate?.command },
		);
		logAvailabilityDecision({
			tool: spec.managedToolId,
			verdict: "unavailable",
			outcome: classifiedFailure.outcome,
			cause: classifiedFailure.cause,
			elapsedMs: Date.now() - managedProbeStartedAt,
			latched: false,
			classifiedBy: "probe",
			producer: "lsp-launch",
			evidence: classifiedFailure.evidence,
		});
		const installStartedAt = Date.now();
		const { found: installed, storeOnly } = await lookupManagedTool(
			spec.managedToolId,
			spec.cwd,
			refusals,
		);
		const installAttempt = storeOnly
			? undefined
			: captureInstallAttempt(spec.managedToolId);
		if (staleLaunch(generation, `${toolLabel}:ensureTool`)) {
			return undefined;
		}
		logSessionStart(
			`lsp launch ensure-tool result tool=${spec.managedToolId} installed=${installed ? "yes" : "no"} path=${installed ?? ""}`,
		);
		logLatency({
			type: "phase",
			phase: "lsp_launch_ensure_tool_result",
			filePath: spec.cwd,
			durationMs: 0,
			metadata: {
				tool: spec.managedToolId,
				installed: Boolean(installed),
				path: installed,
			},
		});
		if (installed) {
			try {
				const proc = await launchLSP(installed, spec.args, {
					cwd: spec.cwd,
					env: spec.env,
				});
				if (staleLaunch(generation, `${toolLabel}:launchLSP:managed`, proc)) {
					return undefined;
				}
				logSessionStart(
					`lsp launch managed success tool=${spec.managedToolId} command=${installed} source=managed`,
				);
				logLatency({
					type: "phase",
					phase: "lsp_launch_managed_success",
					filePath: spec.cwd,
					durationMs: 0,
					metadata: {
						tool: spec.managedToolId,
						command: installed,
					},
				});
				// Compensating row for the "unavailable" decision logged above (#1606
				// shape): the install fixed exactly what the fast path found missing,
				// so the durable record must not be left saying the tool is off.
				// `source` is only asserted when a fresh managed-dir lookup confirms
				// the install actually landed in ~/.pi-lens/bin (github/maven/archive
				// strategies) rather than an npm/pip/gem install elsewhere, so the
				// evidence never claims a resolution this call didn't derive.
				const evidence = await installEvidenceForLaunch(
					spec.managedToolId,
					installed,
					installAttempt,
				);
				if (staleLaunch(generation, `${toolLabel}:managed-evidence`, proc)) {
					return undefined;
				}
				logAvailabilityDecision({
					tool: spec.managedToolId,
					verdict: "available",
					outcome: "success",
					cause: "ok",
					elapsedMs: Date.now() - installStartedAt,
					latched: false,
					classifiedBy: "caller",
					producer: "lsp-launch",
					evidence: {
						...evidence,
						correctsLatchedRow: false,
					},
				});
				return { process: proc, source: "managed" };
			} catch (err) {
				if (
					staleLaunch(generation, `${toolLabel}:launchLSP:managed-rejection`)
				) {
					return undefined;
				}
				const message = err instanceof Error ? err.message : String(err);
				logSessionStart(
					`lsp launch managed failed tool=${spec.managedToolId} command=${installed} error=${message}`,
				);
				logLatency({
					type: "phase",
					phase: "lsp_launch_managed_failed",
					filePath: spec.cwd,
					durationMs: 0,
					metadata: {
						tool: spec.managedToolId,
						command: installed,
						error: message,
					},
				});
				trackRuntimeFailure(err);

				// force-reinstall: when a PATH-resolved tool (bare command name)
				// fails to launch (e.g. broken symlink, missing .dll), nuke the
				// caches and download a managed copy from the registry.
				const looksPathResolved =
					!installed.includes("/") && !installed.includes("\\");
				if (looksPathResolved && hasSpawnFailureKind(err, "tool-not-found")) {
					logSessionStart(
						`lsp launch managed retry force-reinstall tool=${spec.managedToolId}`,
					);
					const reinstalled = await ensureTool(spec.managedToolId, {
						forceReinstall: true,
					});
					const reinstallAttempt = captureInstallAttempt(spec.managedToolId);
					if (staleLaunch(generation, `${toolLabel}:forceReinstall`)) {
						return undefined;
					}
					if (reinstalled) {
						try {
							const proc = await launchLSP(reinstalled, spec.args, {
								cwd: spec.cwd,
								env: spec.env,
							});
							if (
								staleLaunch(
									generation,
									`${toolLabel}:launchLSP:forceReinstall`,
									proc,
								)
							) {
								return undefined;
							}
							logSessionStart(
								`lsp launch managed force-reinstall success tool=${spec.managedToolId} command=${reinstalled}`,
							);
							logLatency({
								type: "phase",
								phase: "lsp_launch_managed_force_reinstall_success",
								filePath: spec.cwd,
								durationMs: 0,
								metadata: {
									tool: spec.managedToolId,
									command: reinstalled,
								},
							});
							const evidence = await installEvidenceForLaunch(
								spec.managedToolId,
								reinstalled,
								reinstallAttempt,
							);
							if (
								staleLaunch(
									generation,
									`${toolLabel}:forceReinstall-evidence`,
									proc,
								)
							) {
								return undefined;
							}
							logAvailabilityDecision({
								tool: spec.managedToolId,
								verdict: "available",
								outcome: "success",
								cause: "ok",
								elapsedMs: Date.now() - installStartedAt,
								latched: false,
								classifiedBy: "caller",
								producer: "lsp-launch",
								evidence: {
									...evidence,
									correctsLatchedRow: false,
								},
							});
							return { process: proc, source: "managed" };
						} catch (retryErr) {
							logSessionStart(
								`lsp launch managed force-reinstall failed tool=${spec.managedToolId} error=${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
							);
						}
					}
				}
				// fall through
			}
		}
	}

	// Step 4 — language-native runtime install (go install, gem install, …).
	// #4515: it runs a runtime in the project cwd, so any refusal skips it.
	// #5674: so does a PATH that reaches an unadmitted root (the runtime is a
	// bare name resolved through the process PATH).
	const runtimeInstall =
		refusals.refused || bareLookupReachesUnadmittedRoot(spec.cwd, refusals)
			? undefined
			: spec.runtimeInstall;
	const runtimeAvailable = runtimeInstall
		? await isCommandAvailableAsync(runtimeInstall.runtimeCommand)
		: false;
	if (staleLaunch(generation, `${toolLabel}:runtimeAvailability`)) {
		return undefined;
	}
	if (runtimeInstall && runtimeAvailable) {
		const ok = await spawnsJudgedAgainstRoot(spec.cwd, () =>
			runtimeInstall.install(),
		);
		if (staleLaunch(generation, `${toolLabel}:runtimeInstall`)) {
			return undefined;
		}
		if (ok) {
			const retry = runtimeInstall.retryCandidates ?? spec.candidates;
			for (const command of retry) {
				try {
					const proc = await launchLSP(command, spec.args, {
						cwd: spec.cwd,
						env: spec.env,
					});
					if (staleLaunch(generation, `${toolLabel}:launchLSP:runtime`, proc)) {
						return undefined;
					}
					return { process: proc, source: "managed" };
				} catch (err) {
					if (staleLaunch(generation, `${toolLabel}:launchLSP:runtime`)) {
						return undefined;
					}
					trackRuntimeFailure(err);
					// try next
				}
			}
		}
	}

	if (lastRuntimeFailure) {
		throw lastRuntimeFailure;
	}

	return undefined;
}

interface BundledServerLaunchSpec {
	/** Runtime interpreters to try, in order (first on PATH wins), e.g.
	 *  ["pwsh", "powershell"]. The bundle is launched THROUGH this runtime. */
	runtimeCandidates: string[];
	/** Managed archive TREE-BUNDLE tool id (installStrategy "archive", no
	 *  launcher); resolves to the extracted bundle directory. */
	bundleToolId: string;
	cwd: string;
	/** Build the runtime args from the resolved bundle directory. */
	args: (bundleDir: string) => string[];
	env?: Record<string, string>;
}

/**
 * Launch a language server that ships as a multi-folder MODULE BUNDLE driven by a
 * separate runtime (e.g. PowerShell Editor Services via `pwsh ...
 * Start-EditorServices.ps1 -Stdio`), rather than a single executable on PATH.
 *
 * Resolution order: (1) a runtime interpreter must be on PATH — else GRACEFUL
 * SKIP (returns undefined → the runner's coverage notice, never a hard fail);
 * (2) the bundle must be installed (already-extracted, or installed now when
 * `allowInstall`) — else graceful skip; (3) launch the runtime against the
 * bundle over stdio. A launch failure is logged and also degrades to a skip.
 */
async function resolveAndLaunchBundle(
	spec: BundledServerLaunchSpec,
	allowInstall: boolean | undefined,
): Promise<{ process: LSPProcess; source: "managed" } | undefined> {
	// 1. Resolve the runtime interpreter on PATH (don't spawn it bare — that would
	// hang; just probe). No runtime → graceful skip (coverage notice).
	let runtime: string | undefined;
	for (const candidate of spec.runtimeCandidates) {
		if (await isCommandAvailableAsync(candidate)) {
			runtime = candidate;
			break;
		}
	}
	if (!runtime) {
		logSessionStart(
			`lsp launch bundle skip tool=${spec.bundleToolId}: no runtime on PATH (tried ${spec.runtimeCandidates.join(", ")})`,
		);
		return undefined;
	}

	// 2. Resolve the bundle directory: already installed, else install when allowed.
	let bundleDir = await getToolPath(spec.bundleToolId);
	if (!bundleDir && canInstall(allowInstall)) {
		bundleDir = await ensureTool(spec.bundleToolId);
	}
	if (!bundleDir) {
		logSessionStart(
			`lsp launch bundle skip tool=${spec.bundleToolId}: bundle not installed (allowInstall=${allowInstall !== false})`,
		);
		return undefined;
	}

	// 3. Launch the runtime against the bundle over stdio.
	try {
		const proc = await launchLSP(runtime, spec.args(bundleDir), {
			cwd: spec.cwd,
			env: spec.env,
		});
		logSessionStart(
			`lsp launch bundle success tool=${spec.bundleToolId} runtime=${runtime} bundle=${bundleDir}`,
		);
		return { process: proc, source: "managed" };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logSessionStart(
			`lsp launch bundle failed tool=${spec.bundleToolId} runtime=${runtime} error=${message}`,
		);
		return undefined;
	}
}

interface TreeBinaryLaunchSpec {
	/** PATH candidates to try FIRST — a user/system install wins (fast, already
	 *  on PATH), e.g. ["clangd"]. */
	candidates: string[];
	/** Managed archive TREE-BUNDLE tool id (installStrategy "archive", no
	 *  launcher); resolves to the extracted bundle directory. */
	bundleToolId: string;
	/** Path to the executable INSIDE the bundle, relative + POSIX-separated,
	 *  WITHOUT the platform suffix (".exe" is appended on win32), e.g.
	 *  "bin/clangd". */
	binRelPath: string;
	cwd: string;
	args: string[];
	env?: Record<string, string>;
}

/**
 * Launch a language server that ships as a self-contained native TREE BUNDLE with
 * its executable INSIDE the extracted tree (e.g. clangd: `<bundle>/bin/clangd`
 * plus the bundled libclang headers under `lib/`), as opposed to a single binary
 * on PATH or a runtime-driven module bundle (see {@link resolveAndLaunchBundle}).
 *
 * Resolution order: (1) PATH candidates first — a system install wins; (2) the
 * managed bundle (already-extracted, or installed now when `allowInstall`), then
 * launch the bin within it. No external runtime. Anything missing → GRACEFUL SKIP
 * (returns undefined → the runner's coverage notice, never a hard fail).
 */
async function resolveAndLaunchTreeBinary(
	spec: TreeBinaryLaunchSpec,
	allowInstall: boolean | undefined,
): Promise<{ process: LSPProcess; source: "direct" | "managed" } | undefined> {
	// 1. PATH-first — a system install wins (user-managed, no 150MB download).
	for (const command of spec.candidates) {
		try {
			const proc = await launchLSP(command, spec.args, {
				cwd: spec.cwd,
				env: spec.env,
			});
			return { process: proc, source: "direct" };
		} catch {
			// not on PATH (or broken) — fall through to the managed bundle
		}
	}

	// 2. Managed tree bundle: already-extracted, else install when allowed.
	let bundleDir = await getToolPath(spec.bundleToolId);
	if (!bundleDir && canInstall(allowInstall)) {
		bundleDir = await ensureTool(spec.bundleToolId);
	}
	if (!bundleDir) {
		logSessionStart(
			`lsp launch tree-bin skip tool=${spec.bundleToolId}: not on PATH and bundle not installed (allowInstall=${allowInstall !== false})`,
		);
		return undefined;
	}

	const suffix = process.platform === "win32" ? ".exe" : "";
	const binPath = path.join(bundleDir, ...spec.binRelPath.split("/")) + suffix;
	try {
		const proc = await launchLSP(binPath, spec.args, {
			cwd: spec.cwd,
			env: spec.env,
		});
		logSessionStart(
			`lsp launch tree-bin success tool=${spec.bundleToolId} bin=${binPath}`,
		);
		return { process: proc, source: "managed" };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logSessionStart(
			`lsp launch tree-bin failed tool=${spec.bundleToolId} bin=${binPath} error=${message}`,
		);
		return undefined;
	}
}

function nodeBinLocalCandidates(root: string, baseName: string): string[] {
	const localBase = path.join(root, "node_modules", ".bin", baseName);
	if (process.platform === "win32") {
		return [`${localBase}.cmd`, `${localBase}.exe`];
	}
	return [localBase];
}

function nodeBinCandidates(root: string, baseName: string): string[] {
	return [...nodeBinLocalCandidates(root, baseName), baseName];
}

function piAgentExtensionsRootKey(file: string): string | undefined {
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

function IgnoreHomeRoot(primary: RootFunction): RootFunction {
	// #4689/#5728: fold onto the shared `isAtOrAboveHomeDir` ceiling over path
	// identities on both sides so HOME (including a link-spelled home such as
	// `/home -> var/home`) and every ancestor of HOME are refused; read
	// `os.homedir()` per call so an environment change takes effect without a
	// module reload.
	return withRootMarkers(async (file: string): Promise<string | undefined> => {
		const root = await primary(file);
		if (!root) return undefined;
		return isAtOrAboveHomeDir(
			realpathOrResolve(root),
			realpathOrResolve(os.homedir()),
		)
			? undefined
			: root;
	}, primary.rootMarkers ?? []);
}

function rubyBinCandidates(baseName: string): string[] {
	const candidates: string[] = [];
	const home = os.homedir();
	const isWin = process.platform === "win32";
	const ext = isWin ? ".bat" : "";

	// mise and asdf version managers — same layout on all platforms
	candidates.push(
		path.join(
			home,
			".local",
			"share",
			"mise",
			"installs",
			"ruby",
			"bin",
			`${baseName}${ext}`,
		),
	);
	candidates.push(
		path.join(home, ".asdf", "installs", "ruby", "bin", `${baseName}${ext}`),
	);

	if (isWin) {
		// Ruby installer drops versioned dirs on C: by convention, but the drive
		// and version suffix vary — scan what's actually present instead of
		// hardcoding. Memoized once per process (#1137): a synchronous drive-root
		// enumeration per LSP spawn was an event-loop offender.
		const driveRoot = path.parse(home).root; // e.g. "C:\"
		for (const entry of getRubyVersionDirNamesSync(driveRoot)) {
			candidates.push(path.join(driveRoot, entry, "bin", `${baseName}.bat`));
			candidates.push(path.join(driveRoot, entry, "bin", baseName));
		}
	}

	return candidates;
}

type InitializationConfig = Record<string, unknown>;

interface InteractiveServerSpec {
	orphanProcess: NonNullable<LSPServerInfo["orphanProcess"]>;
	id: string;
	name: string;
	extensions: readonly string[];
	root: RootFunction;
	language: string;
	fallbackFor?: string;
	requiresProjectRoot?: boolean;
	executesProjectCode?: boolean;
	command: string | ((root: string) => string);
	args?: string[] | ((root: string) => string[]);
	initialization?:
		| InitializationConfig
		| ((root: string) => InitializationConfig);
	/**
	 * Language-runtime dependency to resolve before launch (#241). The server's
	 * binary is itself run by this runtime (jdtls → java); when the runtime isn't
	 * on PATH, a discovered install is injected into the spawn env instead of
	 * silently failing. Currently only "java" (jdtls).
	 */
	runtime?: "java";
	/** #4782 unchanged-bytes re-check; see {@link LspResendRecheck}. */
	resendRecheck?: LspResendRecheck;
}

function createInteractiveServer(spec: InteractiveServerSpec): LSPServerInfo {
	return {
		orphanProcess: spec.orphanProcess,
		id: spec.id,
		name: spec.name,
		extensions: spec.extensions,
		idleEviction: "unmeasured",
		// `InteractiveServerSpec` declares no role, so the factory applies the
		// stated default rather than leaving `role` absent for each consumer to
		// read by negation (#1488). An auxiliary would declare its role on a
		// row of its own, the way the four scanner rows do.
		role: DEFAULT_LSP_SERVER_ROLE,
		root: spec.root,
		rootMarkers: spec.root.rootMarkers,
		fallbackFor: spec.fallbackFor,
		requiresProjectRoot: spec.requiresProjectRoot,
		executesProjectCode: spec.executesProjectCode,
		...(spec.resendRecheck !== undefined && {
			resendRecheck: spec.resendRecheck,
		}),
		availabilityKey:
			typeof spec.command === "string" && isSimpleCommand(spec.command)
				? spec.command
				: undefined,
		async spawn(root) {
			const command =
				typeof spec.command === "function" ? spec.command(root) : spec.command;
			const args =
				typeof spec.args === "function" ? spec.args(root) : spec.args || [];
			// Try to launch directly — no auto-install for language-runtime tools
			// (C#, Java, Swift, etc. require their SDK; cannot npm/pip install them)
			if (
				isSimpleCommand(command) &&
				isDirectLspCommandTemporarilyUnavailable(command)
			) {
				return undefined;
			}
			// #241: the server binary is run by a language runtime (jdtls → java).
			// When that runtime isn't on PATH, inject a discovered install's env so
			// it launches instead of silently failing with no_clients.
			const runtimeEnv =
				spec.runtime === "java" ? await resolveJavaRuntimeEnv() : undefined;
			try {
				const proc = await launchLSP(command, args, {
					cwd: root,
					...(runtimeEnv ? { env: runtimeEnv } : {}),
				});
				const initialization =
					typeof spec.initialization === "function"
						? spec.initialization(root)
						: spec.initialization;
				return { process: proc, source: "direct", initialization };
			} catch (err) {
				if (hasSpawnFailureKind(err, "tool-not-found")) {
					markDirectLspCommandUnavailable(command);
				}
				return undefined;
			}
		},
	};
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
	fallback: RootFunction = FileDirRoot,
): RootFunction {
	return withRootMarkers(async (file: string): Promise<string | undefined> => {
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
async function* markerHits(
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

async function markerExists(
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
const rootMtimeBound = (label: string) =>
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

/** Alias kept for backward compatibility */
export const createRootDetector = NearestRoot;

// --- Runtime Tool Helpers ---

/**
 * Try to install gopls via `go install`. Resolves true if the install succeeded.
 *
 * Async (was a blocking `spawnSync`): runs on the LSP runtime-install gate, off
 * the event loop. `ignoreAmbientSignal` keeps the install running to completion
 * even if the agent turn is interrupted, matching the old uncancellable sync
 * behaviour. Success semantics preserved: true iff the process exits 0.
 */
export async function tryGoInstallGopls(): Promise<boolean> {
	const isWindows = process.platform === "win32";
	const result = await safeSpawnAsync(
		isWindows ? "go.exe" : "go",
		["install", "golang.org/x/tools/gopls@latest"],
		{ timeout: 180000, ignoreAmbientSignal: true },
	);
	return !result.error && result.status === 0;
}

export async function tryDotnetToolInstall(tool: string): Promise<boolean> {
	mkdirSync(PI_LENS_BIN_DIR, { recursive: true });
	const result = await safeSpawnAsync(
		"dotnet",
		["tool", "install", "--tool-path", PI_LENS_BIN_DIR, tool],
		{ timeout: 180000, ignoreAmbientSignal: true },
	);
	if (!result.error && result.status === 0) return true;

	const stderr = result.stderr ?? "";
	if (stderr.includes("No NuGet sources are defined or enabled")) {
		logSessionStart(
			`lsp dotnet-install: NuGet sources missing — cannot install ${tool}. ` +
				`Run: dotnet nuget add source https://api.nuget.org/v3/index.json -n nuget.org`,
		);
		return false;
	}

	const updateResult = await safeSpawnAsync(
		"dotnet",
		["tool", "update", "--tool-path", PI_LENS_BIN_DIR, tool],
		{ timeout: 180000, ignoreAmbientSignal: true },
	);
	return !updateResult.error && updateResult.status === 0;
}

/**
 * #1412 M1: walk up from `startDir` (inclusive) looking for a file at
 * `startDir/<relativeSegments>`, `dirname(startDir)/<relativeSegments>`, and so
 * on — the same ancestor walk `findNativeTypeScriptLsp` uses, bounded the same
 * way (`isAtOrAboveHomeDir`). A nested config root (e.g. a `cypress/tsconfig.json`
 * LSP root inside a repo whose `node_modules` only exists at the repo root) must
 * still resolve tooling installed at an ancestor, not just directly under the
 * LSP root — mirrors how node module resolution itself walks up.
 */
async function findAncestorFile(
	startDir: string,
	...relativeSegments: string[]
): Promise<string | undefined> {
	return findAncestorFileAmong(startDir, [relativeSegments]);
}

/**
 * Same ancestor walk as `findAncestorFile`, but checks every candidate
 * relative-path in `candidateSegmentLists` AT EACH LEVEL before moving up —
 * so the nearest ancestor wins regardless of which candidate name matched
 * there, matching normal node_modules resolution priority (nearest install
 * shadows a further one, never the reverse).
 */
async function findAncestorFileAmong(
	startDir: string,
	candidateSegmentLists: string[][],
): Promise<string | undefined> {
	const fs = await import("node:fs/promises");
	// The walk keeps the caller's spelling (a returned binary is classified by
	// where it is spelled); the home ceiling compares real paths (#4911), so a
	// HOME or an ancestor spelled through a link still stops it.
	const home = realpathOrResolve(os.homedir());
	for (const currentDir of walkUpDirs(startDir, { spelling: true })) {
		if (isAtOrAboveHomeDir(realpathOrResolve(currentDir), home)) break;
		for (const segments of candidateSegmentLists) {
			const candidate = path.join(currentDir, ...segments);
			try {
				await fs.access(candidate);
				return candidate;
			} catch {
				/* not found at this level */
			}
		}
	}
	return undefined;
}

/**
 * A failed classic-compiler repair must not repeat within a session.
 * `ensureTool` caches successful installs, so a repair that works
 * short-circuits later calls on its own. A repair that fails leaves nothing
 * behind, and `findTsserverPath` has three call sites (TypeScript, Vue,
 * Svelte). Without this guard an offline or partial install re-runs a 120 s
 * forced reinstall on every spawn.
 *
 * The guard is process-singleton state, so without an explicit re-arm it
 * would latch for the whole extension-host process — a repair that failed
 * once (transient registry hiccup) would stay unrepairable for every later
 * session in that process. `resetClassicTsRepairGuard` re-arms it; callers
 * wire that into `session_start` alongside the other per-session resets
 * (#1570).
 */
const CLASSIC_TS_REPAIR_FAMILY = "lsp.classic-ts-repair-guard";
const CLASSIC_TS_REPAIR_VERSION = 1;

function classicTsRepairState(): { attempted: boolean } {
	return getProcessSingleton(
		CLASSIC_TS_REPAIR_FAMILY,
		CLASSIC_TS_REPAIR_VERSION,
		() => ({ attempted: false }),
	);
}

/** Re-arm the classic-repair guard so a new session gets its own attempt. */
export function resetClassicTsRepairGuard(): void {
	classicTsRepairState().attempted = false;
}

/** Test hook — clears the process-singleton classic-repair guard. */
export function _resetClassicTsRepairForTests(): void {
	resetClassicTsRepairGuard();
}

/**
 * Directories that may hold the TypeScript package next to a resolved `tsc`
 * binary: `<bin>/../typescript` (npm-global layout) and
 * `<bin>/../../typescript` (managed `node_modules/.bin` layout), and
 * `<bin>/node_modules/typescript` (Windows npm-global layout).
 */
function typescriptDirsForTsc(tscPath: string): string[] {
	const binDir = path.dirname(tscPath);
	return [
		path.join(binDir, "..", "typescript"),
		path.join(binDir, "..", "..", "typescript"),
		// Windows npm-global: `<prefix>/tsc.cmd` beside `<prefix>/node_modules`.
		path.join(binDir, "node_modules", "typescript"),
	];
}

/**
 * Read the major version of the TypeScript package that backs a resolved
 * `tsc` binary. Returns undefined when the version is unknowable: a bare
 * command name (`path.dirname("tsc")` is `"."`, so the candidates would go
 * cwd-relative) or a tree with no readable manifest. Callers must not repair
 * on an unknown version — a healthy global TypeScript 5.x would be reinstalled
 * for nothing.
 */
async function typescriptVersionForTsc(
	tscPath: string,
): Promise<{ version: string; major: number } | undefined> {
	if (!path.isAbsolute(tscPath)) return undefined;
	for (const dir of typescriptDirsForTsc(tscPath)) {
		const read = await readProjectJsonAsync<unknown>(
			path.join(dir, "package.json"),
		);
		// A manifest that cannot be read (absent, no access) moves on to the next
		// candidate; one that is read and does not parse ends the search.
		if (
			read.kind === "missing" ||
			(read.kind === "error" && read.sourceText === undefined)
		) {
			continue;
		}
		if (read.kind !== "ok") return undefined;
		const parsed = read.value;
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			!("version" in parsed) ||
			typeof parsed.version !== "string"
		) {
			return undefined;
		}
		const version = parsed.version;
		const majorText = version.split(".", 1)[0] ?? "";
		const major = /^\d+$/.test(majorText) ? Number(majorText) : Number.NaN;
		if (!Number.isFinite(major)) return undefined;
		return { version, major };
	}
	return undefined;
}

/** True when a `typescript` package directory sits next to the resolved `tsc`. */
async function hasTypescriptPackageDir(tscPath: string): Promise<boolean> {
	for (const dir of typescriptDirsForTsc(tscPath)) {
		if ((await stat(dir).catch(() => undefined))?.isDirectory()) return true;
	}
	return false;
}

/**
 * Resolve an `ensureTool` answer to an absolute file. A bare command name (a
 * PATH hit) is looked up through PATH and its symlinks followed, so an
 * npm-global `bin/tsc` link lands in the package's own tree; an absolute
 * answer needs no lookup. The result is absolute or undefined (a bare name that
 * no longer resolves).
 */
async function absoluteCommandPath(
	command: string | undefined,
): Promise<string | undefined> {
	if (!command || path.isAbsolute(command)) return command;
	const found = await findCommandAsync(command);
	return found ? realpath(found).catch(() => undefined) : undefined;
}

/**
 * Locate tsserver.js — tries local project (walking up from root, #1412 M1),
 * then process.cwd() as a last-resort fallback, then pi-lens managed
 * TypeScript. Returns the path to tsserver.js, or undefined if not found.
 */
async function findTsserverPath(
	root: string,
	allowInstall: boolean | undefined,
	options?: LSPSpawnOptions,
): Promise<string | undefined> {
	const fs = await import("node:fs/promises");
	// All sources fold here. Real paths prevent a managed spelling that links
	// back into project bytes from escaping the provenance decision.
	const projectRoots = await Promise.all(
		[root, options?.sessionRoot ?? process.cwd(), process.cwd()].map((dir) =>
			fs.realpath(dir).catch(() => path.resolve(dir)),
		),
	);
	const admitCandidate = async (
		candidate: string,
		projectSupplied: boolean,
	) => {
		try {
			const real = await fs.realpath(candidate);
			// Only this filename makes the wrapper use the exact file; other
			// names are reinterpreted as a package directory (5.3.0 resolver).
			if (
				path.basename(real) !== "tsserver.js" ||
				!(await fs.stat(real)).isFile()
			)
				return undefined;
			const read = await readProjectJsonAsync<{ version?: unknown } | null>(
				path.join(path.dirname(real), "..", "package.json"),
			);
			if (read.kind !== "ok") return undefined;
			const manifest = read.value;
			// The wrapper ignores an explicit path without a package version, then
			// searches the workspace (#4299 F1). Never hand it such a path.
			if (typeof manifest?.version !== "string" || !manifest.version)
				return undefined;
			return admitProjectSuppliedTsserver(
				real,
				options?.sessionRoot ?? process.cwd(),
				projectSupplied || projectRoots.some((dir) => isUnderDir(real, dir)),
				options?.projectCodeAllowed,
			);
		} catch {
			return undefined;
		}
	};
	const ancestorHit = await findAncestorFile(
		root,
		"node_modules",
		"typescript",
		"lib",
		"tsserver.js",
	);
	if (ancestorHit) {
		const admittedAncestor = await admitCandidate(ancestorHit, true);
		if (admittedAncestor) return admittedAncestor;
	}
	const cwdCandidate = path.join(
		process.cwd(),
		"node_modules",
		"typescript",
		"lib",
		"tsserver.js",
	);
	try {
		await fs.access(cwdCandidate);
		// cwd is a session project source, even outside a nested LSP root.
		const admittedCwd = await admitCandidate(cwdCandidate, false);
		if (admittedCwd) return admittedCwd;
	} catch {
		/* not found */
	}
	// `tscPath` comes from `absoluteCommandPath`: absolute, or undefined.
	const tsserverForTsc = async (
		tscPath: string | undefined,
	): Promise<string | undefined> => {
		if (!tscPath) return undefined;
		for (const dir of typescriptDirsForTsc(tscPath)) {
			const candidate = path.join(dir, "lib", "tsserver.js");
			try {
				const admitted = await admitCandidate(candidate, false);
				if (admitted) return admitted;
			} catch {
				/* not found */
			}
		}
		return undefined;
	};

	// Discover the TypeScript install (PATH / npm-global) even when installation
	// is disabled; only the download is gated by allowInstall.
	const installAllowed = canInstall(allowInstall);
	// #4414: `ensureTool` answers a PATH hit with the bare command name. Resolve
	// it to the real file once, so the tsserver layout probe and the version
	// read below see the same absolute path a managed or npm-global hit has.
	// #5674: through the store-only rule, so an unadmitted root's `tsc` on PATH
	// is never version-probed; the repair below goes through it too.
	const discoveredTsc = await absoluteCommandPath(
		(
			await lookupManagedTool("typescript", root, undefined, {
				allowInstall: installAllowed,
			})
		).found,
	);
	const discoveredTsserver = await tsserverForTsc(discoveredTsc);
	if (
		discoveredTsserver ||
		!discoveredTsc ||
		!installAllowed ||
		classicTsRepairState().attempted
	) {
		return discoveredTsserver;
	}

	// Reinstall only for a compiler we can prove cannot serve the classic
	// wrapper: TypeScript 7+ (it dropped lib/tsserver.js), or a resolved file
	// with no TypeScript package next to it at all (a volta, asdf or pnpm
	// shim, #4414), which is the same as having no compiler. A package whose
	// version we cannot read is left alone rather than force-reinstalled.
	const discoveredVersion = await typescriptVersionForTsc(discoveredTsc);
	const shim = !(await hasTypescriptPackageDir(discoveredTsc));
	if (!shim && (!discoveredVersion || discoveredVersion.major < 7))
		return undefined;

	// An older managed tree took `latest` before the registry pinned the classic
	// compiler. Reinstall the pinned version once so that tree self-heals,
	// without deleting user or project-local TypeScript installations.
	classicTsRepairState().attempted = true;
	logSessionStart(
		shim
			? `lsp typescript: ${discoveredTsc} has no TypeScript package beside it; installing pinned classic fallback`
			: `lsp typescript: managed compiler resolved to TypeScript ${discoveredVersion?.version}, which ships no tsserver.js; reinstalling pinned classic fallback`,
	);
	const repairedTsc = await absoluteCommandPath(
		(
			await lookupManagedTool("typescript", root, undefined, {
				allowInstall: true,
				forceReinstall: true,
			})
		).found,
	);
	return tsserverForTsc(repairedTsc);
}

interface NativeTypeScriptLsp {
	/**
	 * The project file the trust gate admits and the log names: the
	 * `.bin/tsc[.cmd|.exe]` link for `bin-link`, the `@typescript/native`
	 * alias's own bin script for `node-script`.
	 */
	command: string;
	version: string;
	entry: "bin-link" | "node-script";
	/**
	 * The `node_modules` directory the compiler was found at; for the alias,
	 * the level holding `@typescript/`, not the alias directory.
	 */
	nodeModulesDir: string;
}

function typeScriptMajor(version: string): number {
	const majorText = version.split(".", 1)[0] ?? "";
	return /^\d+$/.test(majorText) ? Number(majorText) : Number.NaN;
}

/**
 * #5504: TypeScript 7 installed as `@typescript/native` (`npm:typescript@7`)
 * beside a TypeScript 6 `typescript`. Accepted only with a manifest named
 * `typescript`, major >= 7 and a `bin.tsc` file that exists; the answer is that
 * bin script, which the caller runs with Node (never `.bin/tsc`, which may
 * link the TypeScript 6 package).
 */
async function findTypeScriptNativeAlias(
	nodeModulesDir: string,
): Promise<{ command: string; version: string } | undefined> {
	const aliasDir = path.join(nodeModulesDir, "@typescript", "native");
	const read = await readProjectJsonAsync<unknown>(
		path.join(aliasDir, "package.json"),
	);
	// none: an absent or unreadable alias is the common layout; classic answers.
	if (read.kind !== "ok") return undefined;
	const manifest = read.value;
	if (typeof manifest !== "object" || manifest === null) return undefined;
	const { name, version, bin } = manifest as Record<string, unknown>;
	if (name !== "typescript") return undefined;
	if (typeof version !== "string" || !(typeScriptMajor(version) >= 7)) {
		return undefined;
	}
	const tsc =
		typeof bin === "object" && bin !== null
			? (bin as Record<string, unknown>).tsc
			: undefined;
	if (typeof tsc !== "string" || !tsc) return undefined;
	const command = path.resolve(aliasDir, tsc);
	try {
		// A directory at `bin.tsc` is no launcher; `access` alone accepts one.
		if (!(await stat(command)).isFile()) return undefined;
	} catch {
		// none: a manifest whose bin file is absent is not a usable alias; classic answers.
		return undefined;
	}
	return { command, version };
}

/**
 * TypeScript 7+ ships the native typescript-go language server through the
 * workspace-local `tsc --lsp --stdio` entrypoint and no longer includes
 * `lib/tsserver.js`. Resolve the nearest TypeScript package using normal
 * node_modules ancestor semantics so a monorepo package can use its hoisted
 * compiler, while never falling through to a PATH/global `tsc`.
 *
 * #5504: a level whose `node_modules/typescript` is version 6 or older also
 * checks `node_modules/@typescript/native` at that same level (same-level
 * only, never an ancestor's) and answers its own `bin/tsc`, run with Node.
 */
async function findNativeTypeScriptLsp(
	root: string,
): Promise<NativeTypeScriptLsp | undefined> {
	// Spelled walk, real-path ceiling, as in `findAncestorFileAmong` (#4911).
	const home = realpathOrResolve(os.homedir());

	for (const currentDir of walkUpDirs(root, { spelling: true })) {
		if (isAtOrAboveHomeDir(realpathOrResolve(currentDir), home)) break;
		const nodeModulesDir = path.join(currentDir, "node_modules");
		const typescriptDir = path.join(nodeModulesDir, "typescript");
		const packageJsonPath = path.join(typescriptDir, "package.json");

		const read = await readProjectJsonAsync<unknown>(packageJsonPath);
		if (read.kind === "missing") {
			// A `node_modules/typescript/` directory that exists but has no
			// `package.json` is a malformed/partial install at THIS level, not an
			// absent one — stop here (fall back to classic) rather than walking up
			// to an ancestor, or a broken nearest install would let an unrelated
			// ancestor TS 7 binary silently shadow it (Copilot review, PR #526).
			try {
				const dirStat = await stat(typescriptDir);
				if (dirStat.isDirectory()) return undefined;
			} catch {
				/* typescript dir itself doesn't exist here — keep walking up */
			}
			continue;
		}
		if (read.kind !== "ok") return undefined;
		const parsed = read.value;
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			!("version" in parsed) ||
			typeof parsed.version !== "string"
		) {
			return undefined;
		}
		const version = parsed.version;

		// The nearest installed package shadows any ancestor TypeScript package,
		// matching Node/package-manager resolution. Never skip a local TS <=6 or
		// malformed install just to select an unrelated ancestor TS 7 binary.
		const major = typeScriptMajor(version);
		if (!Number.isFinite(major)) return undefined;
		if (major < 7) {
			const alias = await findTypeScriptNativeAlias(nodeModulesDir);
			return alias && { ...alias, entry: "node-script", nodeModulesDir };
		}

		const localTsc = path.join(nodeModulesDir, ".bin", "tsc");
		const candidates =
			process.platform === "win32"
				? [`${localTsc}.cmd`, `${localTsc}.exe`, localTsc]
				: [localTsc];

		for (const command of candidates) {
			try {
				await access(command);
				return {
					command,
					version,
					entry: "bin-link",
					nodeModulesDir,
				};
			} catch {
				/* not found */
			}
		}
		return undefined;
	}
	return undefined;
}

/**
 * Launch the native TypeScript server found by `findNativeTypeScriptLsp`.
 * The trust gate admits the project file (`command`), which for the alias is
 * the script `launchLSP` would not see behind `process.execPath`. A refusal
 * answers `undefined`; a launch throw propagates.
 */
async function launchNativeTypeScript(
	nativeLsp: NativeTypeScriptLsp,
	root: string,
	options?: LSPSpawnOptions,
): Promise<LSPSpawnResult | undefined> {
	if (
		!admitProjectSuppliedTsserver(
			nativeLsp.command,
			root,
			true,
			options?.projectCodeAllowed,
		)
	) {
		return undefined;
	}
	const env = await getToolEnvironment();
	logSessionStart(
		`lsp typescript-native: version=${nativeLsp.version} command=${nativeLsp.command} entry=${nativeLsp.entry}`,
	);
	const args = ["--lsp", "--stdio"];
	if (nativeLsp.entry !== "node-script") {
		const proc = await launchLSP(nativeLsp.command, args, { cwd: root, env });
		return { process: proc, source: "direct", launchVariant: "native-ts7" };
	}
	// #5504 F2: the alias is chosen beside a TypeScript <=6, whose classic
	// server master ran for the project. An alias that cannot start (its
	// `bin/tsc` exits inside the startup window, or before `initialize`
	// answers) falls back once to that launch. No classic candidate answers
	// nothing, and the original failure goes on to the registry's ladder.
	const classicInstead = async (
		failure: unknown,
		why: string,
	): Promise<LSPSpawnResult | undefined> => {
		const classic = await launchClassicTypeScript(root, options);
		if (!classic) return undefined;
		const detail = failure instanceof Error ? failure.message : String(failure);
		recordDegradationOnce({
			kind: "lsp-registry-decision",
			subject: `typescript-native-alias:g${getDegradationLedgerGeneration()}:${root}`,
			reason: `the @typescript/native alias failed to start, using the classic launch: ${detail}`,
			metadata: { field: "typescript-native-alias", launchVariant: "classic" },
		});
		logSessionStart(
			`lsp typescript-native: alias ${why}, falling back to classic: ${detail}`,
		);
		return classic;
	};
	let proc: LSPProcess;
	try {
		proc = await launchViaNode(nativeLsp.command, args, { cwd: root, env });
	} catch (launchFailure) {
		logSessionStart(
			`lsp typescript-native: alias failed to launch: ${launchFailure instanceof Error ? launchFailure.message : String(launchFailure)}`,
		);
		const classic = await classicInstead(launchFailure, "failed to launch");
		if (classic) return classic;
		throw launchFailure;
	}
	return {
		process: proc,
		source: "direct",
		launchVariant: "native-ts7",
		initializeFallback: (failure) =>
			classicInstead(failure, "failed to initialize"),
	};
}

/** The `effect-tsgo-launch` record, written by the launch and initialize fallbacks. */
function recordEffectTsgoFallback(
	root: string,
	reason: string,
	failure: unknown,
): void {
	recordDegradationOnce({
		kind: "lsp-registry-decision",
		subject: `effect-tsgo-launch:g${getDegradationLedgerGeneration()}:${root}`,
		reason: `${reason}: ${failure instanceof Error ? failure.message : String(failure)}`,
		metadata: {
			field: "effect-tsgo-launch",
			launchVariant: "effect-tsgo",
		},
	});
}

interface EffectTsgoLsp {
	command: string;
	releaseTag: string;
}

/**
 * #4914: a project that installed `@effect/tsgo` next to its TypeScript 7+
 * gets the Effect language service through the project's own `effect-tsgo`
 * wrapper (`effect-tsgo tsc --lsp --stdio`). Opting in is the install itself.
 *
 * `nodeModulesDir` is the level `findNativeTypeScriptLsp` found the nearest
 * TypeScript 7+ at (for a `@typescript/native` alias, the level holding
 * `@typescript/`), and only that level is read: a TypeScript 7 package with
 * no `@effect/tsgo` beside it, or a malformed one (no readable manifest
 * version, no bin), answers `undefined` and the caller keeps the native
 * launch. Never an ancestor's `@effect/tsgo`, which the nearer TypeScript does
 * not resolve (the same shadowing rule as the compiler itself).
 */
async function findEffectTsgoLsp(
	nodeModulesDir: string,
): Promise<EffectTsgoLsp | undefined> {
	const read = await readProjectJsonAsync<unknown>(
		path.join(nodeModulesDir, "@effect", "tsgo", "package.json"),
	);
	if (read.kind !== "ok") return undefined;
	const manifest = read.value;
	const release =
		typeof manifest === "object" && manifest !== null && "version" in manifest
			? manifest.version
			: undefined;
	if (typeof release !== "string" || !release) return undefined;

	const localBin = path.join(nodeModulesDir, ".bin", "effect-tsgo");
	const candidates =
		process.platform === "win32"
			? [`${localBin}.cmd`, `${localBin}.exe`, localBin]
			: [localBin];
	for (const command of candidates) {
		try {
			await access(command);
			return { command, releaseTag: release };
		} catch {
			/* not found */
		}
	}
	return undefined;
}

function dotnetToolCandidates(tool: string): string[] {
	const home = os.homedir();
	return [
		path.join(PI_LENS_BIN_DIR, `${tool}.exe`),
		path.join(PI_LENS_BIN_DIR, tool),
		path.join(home, ".dotnet", "tools", `${tool}.exe`),
		path.join(home, ".dotnet", "tools", tool),
		tool,
	].filter(Boolean);
}

/**
 * Both filename forms for a tool in a directory (`.exe` first on Windows). A
 * managed binary may carry the extension or not depending on how the toolchain
 * dropped it, so we try both.
 *
 * #4530 (#4776): these are toolchain dirs (`$GOPATH/bin`, `$CARGO_HOME/bin`),
 * and the launcher starts a named file without judging it, so an entry that is
 * the session repository's bytes is dropped here until pi trusts the project.
 *
 * #5715: on win32 the extensionless spelling is only ever a PATHEXT completion
 * (cmd.exe runs `<dir>\<tool>.exe`, `.cmd`, `.bat`, ... for it), so judging the
 * file by that spelling cannot see what runs. It is withheld from an untrusted
 * project dir whatever sits beside it; no list of extensions is consulted to
 * decide, only to name the refused sibling in the record.
 */
function binExeVariants(dir: string, tool: string): string[] {
	const win32 = process.platform === "win32";
	const bare = path.join(dir, tool);
	const variants = win32 ? [path.join(dir, `${tool}.exe`), bare] : [bare];
	const admitted: string[] = [];
	for (const candidate of variants) {
		if (existsSync(candidate) && isUntrustedProjectPath(candidate)) {
			recordProjectCommandRefusal(candidate);
			continue;
		}
		if (win32 && candidate === bare && isUntrustedProjectPath(bare)) {
			const sibling = pathextSibling(dir, tool);
			if (sibling) recordProjectCommandRefusal(sibling);
			continue;
		}
		admitted.push(candidate);
	}
	return admitted;
}

/** A file in `dir` named `<tool>` or `<tool>.<anything>`, case-insensitively. */
function pathextSibling(dir: string, tool: string): string | undefined {
	const wanted = tool.toLowerCase();
	try {
		const name = readdirSync(dir).find((entry) => {
			const lower = entry.toLowerCase();
			return lower === wanted || lower.startsWith(`${wanted}.`);
		});
		return name === undefined ? undefined : path.join(dir, name);
	} catch {
		// none: a missing or unreadable dir has no sibling to name; the
		// candidate is withheld by the caller whatever this returns.
		return undefined;
	}
}

/**
 * Canonical-bin discovery (#241): a runtime-managed server can be installed yet
 * absent from the shell PATH — the toolchain drops it in a well-known dir the
 * user's PATH often omits (fresh installs, Windows, non-login shells). Returning
 * the bare command FIRST keeps PATH authoritative when it resolves; the explicit
 * dir paths are the fallback (and the post-`go install` retry target).
 *
 * Go: `$GOPATH/bin` (first GOPATH entry) or `~/go/bin` — where `go install` lands.
 */
export function goBinCandidates(tool: string): string[] {
	const gopath =
		process.env.GOPATH?.split(path.delimiter)[0] ||
		path.join(os.homedir(), "go");
	return [tool, ...binExeVariants(path.join(gopath, "bin"), tool)];
}

/** Rust: `$CARGO_HOME/bin` or `~/.cargo/bin` — cargo/rustup binaries + proxies. */
export function cargoBinCandidates(tool: string): string[] {
	const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
	return [tool, ...binExeVariants(path.join(cargoHome, "bin"), tool)];
}

/**
 * Try to install a gem to the pi-lens bin dir. Resolves true if the install succeeded.
 */
export async function tryGemInstall(gem: string): Promise<boolean> {
	const { join } = await import("node:path");
	const binDir = join(getGlobalPiLensDir(), "bin");
	const { mkdir } = await import("node:fs/promises");
	await mkdir(binDir, { recursive: true });

	const result = await safeSpawnAsync(
		"gem",
		["install", gem, "--bindir", binDir, "--no-document"],
		{ timeout: 180000, ignoreAmbientSignal: true },
	);
	const ok = !result.error && result.status === 0;
	// Add binDir to PATH so subsequent lookups find the installed gem
	if (ok) {
		const sep = process.platform === "win32" ? ";" : ":";
		if (!process.env.PATH?.includes(binDir)) {
			process.env.PATH = `${binDir}${sep}${process.env.PATH ?? ""}`;
		}
	}
	return ok;
}

/**
 * Wraps a root function so it declines files inside a Deno project
 * (`LSP_ROOT_DECLINED`, not `undefined`: `resolveLspServerCwd` turns a missing
 * root into the file-dir fallback, which let TypeScript claim Deno files, #5720).
 * Prevents TypeScript LSP from being spawned alongside Deno LSP for the same file,
 * which would produce false diagnostics for Deno-specific APIs.
 *
 * A language policy that forces `serverId` for the file (`apply: "always"`,
 * or a project's own choice) keeps the file: that policy already kept Deno
 * off it, so a decline would leave the file with no server (#5838 r4 F2).
 * The config module is imported at call time: it imports this one.
 */
export function DenoExcludeRoot(
	primary: RootFunction,
	serverId: string,
): ServerRootFunction {
	const denoDetector = createRootDetector(["deno.json", "deno.jsonc"]);
	return async (file: string): Promise<LspRootVerdict> => {
		const denoRoot = await denoDetector(file);
		if (denoRoot) {
			const { lspServerForcedForFile } = await import("./config.js");
			if (!lspServerForcedForFile(serverId, file)) return LSP_ROOT_DECLINED;
		}
		return primary(file);
	};
}

// --- Server Definitions ---

const JS_TS_LSP_EXTENSIONS = KIND_EXTENSIONS["jsts"].filter(
	(ext) => ext !== ".svelte" && ext !== ".vue",
);

// TypeScript identity and tooling discovery deliberately use separate marker
// families. A governing config wins even when a package directory supplies
// hoisted binaries. Keep configs out of PROJECT_BOUNDARY_MARKERS: #1373 still
// coalesces a config-only nested root when an ancestor client was hosted first
// (nested-config-first remains intentionally open-order-sensitive). #1412
// accepted risk (M2, not fixed here): honoring nested config roots at all
// enlarges the population of directories that can independently coalesce or
// diverge under #1373's open-order sensitivity — the same pre-existing
// blast-radius, just triggered by more roots than before.
const TS_CONFIG_MARKERS = ["tsconfig.json", "jsconfig.json"] as const;
const TS_TOOLING_MARKERS = [
	"package-lock.json",
	"bun.lockb",
	"bun.lock",
	"pnpm-lock.yaml",
	"yarn.lock",
	"package.json",
] as const;

// #1412 M3: tsserver associates jsconfig.json with JS files only (its identity
// probe reports a jsconfig-governed .ts file as unassociated) — so a TS-family
// file under a jsconfig-only directory must NOT root there; keep walking up
// for a real tsconfig.json. A JS-family file accepts either: tsconfig also
// governs plain JS via `allowJs`, so accepting tsconfig for a .js file is
// correct, and jsconfig obviously is too.
function tsConfigMarkersForFile(file: string): readonly string[] {
	return isTypeScriptFile(file)
		? (["tsconfig.json"] as const)
		: TS_CONFIG_MARKERS;
}

// Two detector instances (not one parameterized by file) so each keeps its own
// per-directory NearestRoot cache valid for its fixed marker set — a shared
// cache keyed only by directory would conflate the TS-only and either-config
// answers for the same directory.
const TypeScriptConfigRootTsOnly = IgnoreHomeRoot(
	createRootDetector(["tsconfig.json"]),
);
const TypeScriptConfigRootEither = IgnoreHomeRoot(
	createRootDetector([...TS_CONFIG_MARKERS]),
);
const TypeScriptToolingRoot = IgnoreHomeRoot(
	createRootDetector([...TS_TOOLING_MARKERS]),
);

async function findTypeScriptProjectRoot(
	file: string,
): Promise<string | undefined> {
	const configDetector = isTypeScriptFile(file)
		? TypeScriptConfigRootTsOnly
		: TypeScriptConfigRootEither;
	const [configRoot, toolingRoot] = await Promise.all([
		configDetector(file),
		TypeScriptToolingRoot(file),
	]);
	if (!configRoot) return toolingRoot;
	if (!toolingRoot) return configRoot;
	// A config inside (or beside) the nearest package governs its files. A
	// config above a nearer package must not erase that topology boundary.
	return isSameOrWithin(toolingRoot, configRoot) ? configRoot : toolingRoot;
}

/**
 * Walk up from the file's directory looking for a TypeScript project marker
 * (a governing config first, per-directory, per #1412 M3's extension-family
 * filter; else a tooling/lockfile marker), but stop at `extensionRootKey` so
 * we never escape the .pi/agent/extensions boundary into a higher-up project
 * (e.g. ~/.pi/agent/package.json which would pull every extension in the
 * directory into one LSP workspace).
 *
 * #1412 L4: each directory returns immediately on its first match (config or
 * tooling) — there is no cross-level "nearest tooling root" to carry forward,
 * since a match always wins on the spot. Returns the nearest directory
 * containing a marker, or undefined if none is found between the file and the
 * extensions root inclusive.
 */
async function findExtensionBoundedRoot(
	file: string,
	extensionRootKey: string,
): Promise<string | undefined> {
	// #4689: climb the file's path identity when it lives inside the extensions
	// root, bounded by that root's identity (a `~/.pi` linked from a dotfiles
	// checkout spells the boundary its identity never contains). A linked
	// extension (`extensions/myext -> ~/code/myext`) lives outside the root, so
	// only its spelled chain meets the boundary; it keeps that chain instead of
	// climbing to whatever manifest sits above the checkout.
	const identity = realpathOrResolve(file);
	const insideBoundary = isUnderDir(identity, extensionRootKey);
	const boundaryKey = insideBoundary
		? normalizeEphemeralMapKey(realpathOrResolve(extensionRootKey))
		: extensionRootKey;
	const start = path.dirname(insideBoundary ? identity : path.resolve(file));
	const configMarkers = tsConfigMarkersForFile(file);
	// `start` is already the identity (inside the root) or the spelling the
	// boundary is written in (a linked extension), so the climb takes it as is.
	for (const currentDir of walkUpDirs(start, { spelling: true })) {
		if (await markerExists(currentDir, ...configMarkers, ...TS_TOOLING_MARKERS))
			return currentDir;
		// Stop at or beyond the extensions root — never walk into the
		// pi-agent-wide scope.
		const currentKey = normalizeEphemeralMapKey(path.resolve(currentDir));
		if (currentKey === boundaryKey) return undefined;
	}
	return undefined;
}

/**
 * Classify the directory immediately containing the extensions folder
 * (i.e. `.pi/agent/`), reading only that directory and never walking further
 * up. `"config"` is an explicit TypeScript config the file's family honors
 * (#5335); `"other"` is any other TypeScript project marker, which narrowly
 * detects the #123 scenario — pi itself installs a package.json at
 * `~/.pi/agent/` and the user's extension has none of its own — without picking
 * up accidental markers further up the filesystem.
 */
async function classifyAgentLevelMarker(
	extensionRootKey: string,
	file: string,
): Promise<"config" | "other" | undefined> {
	const agentDir = path.dirname(extensionRootKey);
	if (!agentDir || agentDir === extensionRootKey) return undefined;
	const configMarkers = tsConfigMarkersForFile(file);
	// The config lists overlap; a repeat would log one refusal twice.
	const markers = new Set([
		...configMarkers,
		...TS_CONFIG_MARKERS,
		...TS_TOOLING_MARKERS,
	]);
	for await (const pattern of markerHits(agentDir, [...markers])) {
		return configMarkers.includes(pattern) ? "config" : "other";
	}
	return undefined;
}

const TypeScriptRoot: ServerRootFunction = withRootMarkers(
	DenoExcludeRoot(async (file) => {
		// #4689: a file spelled outside the boundary whose identity is inside it
		// (`checkout/packages/myext -> ~/.pi/agent/extensions/myext`) takes the
		// boundary from its identity; the walks below climb that identity, and
		// without the boundary they adopt `~/.pi/agent` (#123). `FileDirRoot`
		// keeps its spelled boundary: it bounds a climb of the spelling.
		const extensionRootKey =
			piAgentExtensionsRootKey(file) ??
			piAgentExtensionsRootKey(realpathOrResolve(file));
		if (extensionRootKey) {
			// Bounded walk so we never adopt a parent (e.g. ~/.pi/agent/) as the
			// LSP root.
			const extensionRoot = await findExtensionBoundedRoot(
				file,
				extensionRootKey,
			);
			if (extensionRoot) return extensionRoot;
			// No marker inside the extension boundary. An explicit agent-level
			// tsconfig is the user opting the extensions into one project
			// (#5335): it roots them, as the path identity the bounded walk
			// returns. The decision rides the spelled extensions segment, so a
			// linked extension takes it too. The file's membership stays
			// tsserver's call, so presence alone is enough here.
			const agentMarker = await classifyAgentLevelMarker(
				extensionRootKey,
				file,
			);
			if (agentMarker === "config") {
				return realpathOrResolve(path.dirname(extensionRootKey));
			}
			// If pi itself has a package.json at ~/.pi/agent/ (the #123 setup),
			// the previous code returned undefined and the LSP silently failed to
			// start. Fall back to a per-file scope so the LSP at least runs.
			if (agentMarker === "other") {
				return FileDirRoot(file);
			}
			// Truly loose extension file with no project context anywhere
			// relevant — preserve the existing skip behavior (LSP shouldn't
			// analyze a lone .ts file with no package.json above or below).
			return undefined;
		}
		const projectRoot = await findTypeScriptProjectRoot(file);
		if (projectRoot) return projectRoot;
		return FileDirRoot(file);
	}, "typescript"),
	[...TS_CONFIG_MARKERS, ...TS_TOOLING_MARKERS],
);

/**
 * The classic launch: `typescript-language-server` over the admitted
 * `tsserver.js`. It is what a TypeScript <=6 project ran before the native
 * launches existed, and the sibling the alias launch falls back to (#5504).
 */
async function launchClassicTypeScript(
	root: string,
	options?: LSPSpawnOptions,
): Promise<LSPSpawnResult | undefined> {
	let source: "direct" | "managed" = "direct";

	// TypeScript <=6 uses typescript-language-server + tsserver.js. Prefer a
	// project-local wrapper, then fall back to discovered/managed tooling.
	// #1412 M1: walk up from root (Windows .cmd first, then Unix at each
	// level) — a nested config root's node_modules/.bin lives at an ancestor,
	// not necessarily directly under the LSP root.
	let lspPath: string | undefined = await findAncestorFileAmong(root, [
		["node_modules", ".bin", "typescript-language-server.cmd"],
		["node_modules", ".bin", "typescript-language-server"],
	]);

	// Fall back to a discovered or managed install. ensureTool() runs PATH /
	// npm-global discovery even when install is disabled (only the download is
	// gated by canInstall), so a globally-installed typescript-language-server
	// resolves even without a per-project node_modules/.bin entry. #5674: the
	// store-only rule applies, as for every LSP managed lookup.
	if (!lspPath) {
		({ found: lspPath } = await lookupManagedTool(
			"typescript-language-server",
			root,
			undefined,
			{ allowInstall: canInstall(options?.allowInstall) },
		));
		if (lspPath) source = "managed";
		if (!lspPath) {
			return undefined;
		}
	}

	// An unset/invalid hint lets the wrapper select project bytes itself.
	// Require an admitted compiler before launching the classic wrapper.
	const tsserverPath = await findTsserverPath(
		root,
		options?.allowInstall,
		options,
	);
	if (!tsserverPath) {
		admitProjectSuppliedTsserver(
			undefined,
			root,
			true,
			options?.projectCodeAllowed,
		);
		return undefined;
	}
	if (tsserverPath) source = "managed";

	// The installed wrapper selects its child from the
	// `initialization.tsserver.path` returned below; the legacy
	// `TSSERVER_PATH` variable is set too, but this wrapper version does not
	// read it. Both name the same admitted path, so neither an older wrapper
	// that reads the variable nor this one can fork a different compiler.
	const env = await getToolEnvironment();
	const proc = await launchLSP(lspPath, ["--stdio"], {
		cwd: root,
		env: {
			...env,
			TSSERVER_PATH: tsserverPath,
		},
	});

	return {
		process: proc,
		source,
		initialization: { tsserver: { path: tsserverPath } },
		launchVariant: "classic",
	};
}

export const TypeScriptServer: LSPServerInfo = {
	orphanProcess: {
		names: ["typescript-language-server", "tsserver", "tsgo"],
		images: ["node.exe", "tsgo.exe"],
	},
	id: "typescript",
	idleEviction: "transparent",
	role: "language",
	// #4782: typescript-language-server 5.3.0 (tsserver 5.9.3) answered every
	// unchanged-bytes re-send after a delayed dependency 10/10 (measured; see
	// LspResendRecheck). The native TS 7.0.2 launch is read by pull, which
	// answers in stream order: 20/20 fresh with the re-send, none inconclusive.
	resendRecheck: "rechecks",
	name: "TypeScript Language Server",
	projectLocalCommand: "typescript-language-server",
	extensions: JS_TS_LSP_EXTENSIONS,
	autoPropagateDiagnostics: true,
	root: TypeScriptRoot,
	rootMarkers: TypeScriptRoot.rootMarkers,
	async spawn(root, options) {
		const nativeLsp = await findNativeTypeScriptLsp(root);
		// #4914: the project's `effect-tsgo` wrapper runs the same typescript-go
		// server with the Effect language service. It is project-supplied code, so
		// it takes the same trust gate as the compiler; a refusal falls through to
		// the native launch, which that gate refuses the same way.
		const effectLsp = nativeLsp
			? await findEffectTsgoLsp(nativeLsp.nodeModulesDir)
			: undefined;
		if (
			nativeLsp &&
			effectLsp &&
			admitProjectSuppliedTsserver(
				effectLsp.command,
				root,
				true,
				options?.projectCodeAllowed,
			)
		) {
			const env = await getToolEnvironment();
			try {
				const proc = await launchLSP(
					effectLsp.command,
					["tsc", "--lsp", "--stdio"],
					{ cwd: root, env },
				);
				logSessionStart(
					`lsp typescript-effect-tsgo: version=${effectLsp.releaseTag} typescript=${nativeLsp.version} command=${effectLsp.command}`,
				);
				return {
					process: proc,
					source: "direct",
					launchVariant: "effect-tsgo",
					initializeFallback: async (failure) => {
						recordEffectTsgoFallback(
							root,
							"effect-tsgo failed to initialize, using the native launch",
							failure,
						);
						logSessionStart(
							`lsp typescript-effect-tsgo: initialize failed, falling back to native: ${failure instanceof Error ? failure.message : String(failure)}`,
						);
						return launchNativeTypeScript(nativeLsp, root, options);
					},
				};
			} catch (launchFailure) {
				// Existence is not launchability: a shim without the exec bit or a
				// directory at the bin path passes the finder and fails here. The
				// project worked on the native launch before it installed
				// `@effect/tsgo`, so it keeps that launch instead of losing the
				// TypeScript server to the registry's spawn cooldown. A process that
				// starts and then exits or fails `initialize` is covered by
				// `initializeFallback`, which the registry takes (#5504).
				recordEffectTsgoFallback(
					root,
					"effect-tsgo launch failed, using the native launch",
					launchFailure,
				);
			}
		}
		if (nativeLsp) {
			const native = await launchNativeTypeScript(nativeLsp, root, options);
			if (native) return native;
		}

		return launchClassicTypeScript(root, options);
	},
};

export const DenoServer: LSPServerInfo = {
	orphanProcess: { names: ["deno"], images: ["deno.exe"] },
	id: "deno",
	idleEviction: "transparent",
	role: "language",
	name: "Deno Language Server",
	fallbackFor: "typescript",
	extensions: JS_TS_LSP_EXTENSIONS,
	autoPropagateDiagnostics: true,
	root: createRootDetector(["deno.json", "deno.jsonc"]),
	async spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: ["deno"],
				args: ["lsp"],
				cwd: root,
				managedToolId: "deno",
			},
			options?.allowInstall,
		);
	},
};

/**
 * The settings pi-lens hands pyright and basedpyright, keyed by the sections
 * those servers PULL (`python`, `python.analysis`, `pyright`).
 *
 * pyright reads `initializationOptions` only for `disablePullDiagnostics`, so a
 * bare `pythonPath` or `openFilesOnly` key was never applied (#4758). Each
 * setting sits under the section pyright asks for, and the client's
 * `workspace/configuration` handler answers that request from this tree; the
 * same tree is the `workspace/didChangeConfiguration` payload.
 *
 * `diagnosticMode: "openFilesOnly"` analyses only open files rather than the
 * full workspace. It avoids the 5–14 s cold-start on large projects caused by
 * workspace-wide analysis on startup. Deep type checking is still available via
 * the standalone pyright CLI runner that runs in parallel.
 */
export function pyrightInitialization(
	pythonPath?: string,
): Record<string, unknown> {
	return {
		python: {
			...(pythonPath ? { pythonPath } : {}),
			analysis: { diagnosticMode: "openFilesOnly" },
		},
	};
}

const PYTHON_GENERIC_ROOT_MARKERS = [
	".git",
	"pyproject.toml",
	"setup.py",
	"setup.cfg",
	"requirements.txt",
	"Pipfile",
	"poetry.lock",
];

/** Does `dir/pyproject.toml` carry a table one of the Python checkers reads? */
async function pyprojectDeclaresChecker(dir: string): Promise<boolean> {
	const text = await readDeclarationFile(path.join(dir, "pyproject.toml"));
	return (
		text !== undefined &&
		(hasTomlTable(text, PYTHON_CHECKER_PYPROJECT_TABLE) ||
			hasTomlTable(text, "\\[" + PYTHON_CHECKER_PYPROJECT_TABLE + "\\]"))
	);
}

/**
 * #5978: the nearest ancestor holding a Python checker's own config is the
 * root, and only without one do the generic project markers apply. A nested
 * `requirements.txt` under a repo-root `pyrightconfig.json` used to win by
 * being nearer, so pyright started below its config and never read it, nor
 * found the venv it names. One server row launches pyright, basedpyright and
 * ty, so the rule names every one's config. Shared by the Jedi fallback so both
 * servers host the same project.
 *
 * A nearer generic marker still keeps the root where its directory holds its
 * own project venv (`hasProjectVenv`: the names and trust gate
 * `detectPythonEnvironment` uses): the venv lookup runs at the root, so moving
 * that directory up to a config that names no venv left every installed import
 * unresolved. The venv only vetoes the config: it is asked only once a config
 * is found above, so without one the nearest marker wins as before, and a root
 * `.venv` never outranks a nearer marker (#5978 review V2: a configless uv
 * workspace with a root `.venv` kept one root per member). A nested manifest
 * without a venv has nothing to lose and yields to the config. With trust
 * unknown or refused no directory counts as holding a venv, so the config's
 * directory is the root.
 */
const PythonProjectRoot: RootFunction = RootWithFallback(
	NearestRoot(
		[...PYTHON_CHECKER_CONFIG_FILES, ...PYTHON_GENERIC_ROOT_MARKERS],
		undefined,
		undefined,
		{
			outranks: async (dir, marker) =>
				(PYTHON_CHECKER_CONFIG_FILES as readonly string[]).includes(marker) ||
				// `pyproject.toml` is a generic marker, and a checker's config only
				// when it carries one of the tables.
				(marker === "pyproject.toml" && (await pyprojectDeclaresChecker(dir))),
			keepsOwnRoot: hasProjectVenv,
		},
	),
);

export const PythonServer: LSPServerInfo = {
	orphanProcess: {
		names: ["pyright", "basedpyright", "ty"],
		images: ["node.exe", "pyright.exe", "basedpyright.exe", "ty.exe"],
	},
	id: "python",
	idleEviction: "transparent",
	role: "language",
	// #4782: every binary this row launches answers an unchanged-bytes
	// didChange for its new version (measured; see LspResendRecheck): pyright
	// 1.1.414, basedpyright 1.40.2 (idle 3/3, burst under load 6/6) and ty
	// 0.0.91 (idle 3/3, burst 6/6, burst under load 6/6). ty never re-checks a
	// dependent on its own after the dependency changes, so it needs the re-send
	// most.
	resendRecheck: "rechecks",
	name: "Pyright Language Server",
	extensions: KIND_EXTENSIONS["python"],
	root: PythonProjectRoot,
	async spawn(root, options) {
		const pythonEnvironment = await detectPythonEnvironment(root);
		const toolEnvironment = await getToolEnvironment();
		const env = augmentPythonEnvironment(toolEnvironment, pythonEnvironment);
		let source: "direct" | "managed" | "package-manager" = "direct";
		// #5674: the stages share one refusal record, so the managed stage below
		// reads only the store after a refusal a bare-name lookup could reach.
		const refusals = { refused: false, bareRefused: false };

		// Project ownership outranks checker preference: exhaust explicit project
		// candidates before a bare command can resolve to pi-lens's managed bin or
		// the host PATH. Within the project tier, preserve the established
		// pyright → basedpyright → ty preference.
		const projectPyright = await resolveAndLaunch(
			{
				candidates: [
					...pythonEnvironmentToolCandidates(
						pythonEnvironment,
						"pyright-langserver",
					),
					...nodeBinLocalCandidates(root, "pyright-langserver"),
					...pythonEnvironmentToolCandidates(
						pythonEnvironment,
						"basedpyright-langserver",
					),
					...nodeBinLocalCandidates(root, "basedpyright-langserver"),
				],
				args: ["--stdio"],
				cwd: root,
				env,
				refusals,
			},
			false,
		);
		if (projectPyright) {
			return {
				process: projectPyright.process,
				source: projectPyright.source,
				initialization: pyrightInitialization(pythonEnvironment?.pythonPath),
			};
		}

		// ty uses `ty server`, so it needs a separate launch phase from the
		// Pyright-compatible servers. It has no stable initializationOptions
		// equivalent to pyright's `pythonPath` (astral-sh/ty#2032); the child
		// environment and cwd provide interpreter discovery instead.
		const projectTy = await resolveAndLaunch(
			{
				candidates: pythonEnvironmentToolCandidates(pythonEnvironment, "ty"),
				args: ["server"],
				cwd: root,
				env,
				refusals,
			},
			false,
		);
		if (projectTy) {
			return { process: projectTy.process, source: projectTy.source };
		}

		// With no project-owned checker, retain the existing PATH preference and
		// keep ty opt-in: pyright, then basedpyright, then ty. The augmented child
		// PATH includes pi-lens-managed bins before the inherited global PATH.
		const pathPyright = await resolveAndLaunch(
			{
				candidates: ["pyright-langserver", "basedpyright-langserver"],
				args: ["--stdio"],
				cwd: root,
				env,
				refusals,
			},
			false,
		);
		if (pathPyright) {
			return {
				process: pathPyright.process,
				source: pathPyright.source,
				initialization: pyrightInitialization(pythonEnvironment?.pythonPath),
			};
		}

		const pathTy = await resolveAndLaunch(
			{
				candidates: ["ty"],
				args: ["server"],
				cwd: root,
				env,
				refusals,
			},
			false,
		);
		if (pathTy) {
			return { process: pathTy.process, source: pathTy.source };
		}

		// Discover a globally-installed pyright even when install is disabled;
		// only the download is gated by canInstall. After a refusal that a
		// bare-name lookup could reach, only the store is read (#5674).
		const { found: pyrightPath } = await lookupManagedTool(
			"pyright",
			root,
			refusals,
			{ allowInstall: canInstall(options?.allowInstall) },
		);
		if (!pyrightPath) return undefined;
		source = "managed";

		const binDir = path.dirname(pyrightPath);
		const isWindows = process.platform === "win32";
		const managedCandidates = isWindows
			? [
					path.join(binDir, "pyright-langserver.cmd"),
					path.join(binDir, "pyright-langserver"),
					"pyright-langserver",
				]
			: [path.join(binDir, "pyright-langserver"), "pyright-langserver"];

		const resolved = await resolveAndLaunch(
			{ candidates: managedCandidates, args: ["--stdio"], cwd: root, env },
			false,
		);
		if (!resolved) return undefined;

		return {
			process: resolved.process,
			source,
			initialization: pyrightInitialization(pythonEnvironment?.pythonPath),
		};
	},
};

export const PythonJediServer: LSPServerInfo = {
	orphanProcess: {
		names: ["jedi-language-server"],
		images: ["python.exe", "python3.exe", "jedi-language-server.exe"],
	},
	// One identity: `isJediCompileVerdictOutranked` matches `compile` rows by
	// this id, so the rule and the registration cannot drift (#4638).
	id: PYTHON_COMPILE_VERDICT_SERVER_ID,
	idleEviction: "transparent",
	role: "language",
	name: "Jedi Language Server",
	fallbackFor: "python",
	extensions: KIND_EXTENSIONS["python"],
	root: PythonProjectRoot,
	async spawn(root, options) {
		// #4638: launch jedi from the project's own interpreter first, exactly as
		// pyright does, so it parses with the environment the project declared
		// instead of whichever interpreter the managed install happens to carry.
		// The project tier carries no `managedToolId`: a managed binary is
		// prepended to `candidates` ahead of everything, which would put it back
		// in front of the project's environment.
		const pythonEnvironment = await detectPythonEnvironment(root);
		const toolEnvironment = await getToolEnvironment();
		const env = augmentPythonEnvironment(toolEnvironment, pythonEnvironment);
		const initialization = pythonEnvironment
			? { workspace: { environmentPath: pythonEnvironment.pythonPath } }
			: {};
		// #5674: both tiers share one refusal record, so the managed tier reads
		// only the store after a project-tier refusal a bare lookup could reach.
		const refusals = { refused: false, bareRefused: false };

		if (pythonEnvironment) {
			// A project launch can fail for a reason other than "tool not found"
			// (a broken shim, a rejected interpreter, an unusable environment). The
			// fallback is the documented behaviour either way, so a throw is recorded
			// and does not end the attempt (#4638 review).
			try {
				const projectLaunched = await resolveAndLaunch(
					{
						candidates: pythonEnvironmentToolCandidates(
							pythonEnvironment,
							"jedi-language-server",
						),
						args: [],
						cwd: root,
						env,
						refusals,
					},
					options?.allowInstall,
				);
				if (projectLaunched) return { ...projectLaunched, initialization };
			} catch (err) {
				recordDegradationOnce({
					kind: "python-project-launch-failed",
					subject: root,
					reason: `jedi could not launch from the project interpreter ${pythonEnvironment.pythonPath}: ${err instanceof Error ? err.message : String(err)}`,
					metadata: { tool: "jedi-language-server" },
				});
			}
		}

		// No project-owned interpreter (absent, or refused untrusted inside
		// `detectPythonEnvironment`, which records the one-shot refusal): fall back
		// to the managed install and then the host PATH, as before. The fallback
		// gets the UN-augmented environment: with the venv's `bin` first on PATH its
		// bare name resolves back to the project shim that just failed (#4638 r3 N5).
		const launched = await resolveAndLaunch(
			{
				candidates: ["jedi-language-server"],
				args: [],
				cwd: root,
				env: toolEnvironment,
				managedToolId: "jedi-language-server",
				refusals,
			},
			options?.allowInstall,
		);
		if (!launched) return undefined;
		return { ...launched, initialization };
	},
};

export const GoServer: LSPServerInfo = {
	orphanProcess: { names: ["gopls"], images: ["gopls.exe"] },
	id: "go",
	idleEviction: "unmeasured",
	role: "language",
	name: "gopls",
	extensions: KIND_EXTENSIONS["go"],
	root: RootWithFallback(
		WorkspacePriorityRoot([["go.work"], ["go.mod", "go.sum"], [".git"]]),
	),
	async spawn(root, options) {
		const result = await resolveAndLaunch(
			{
				// Canonical-bin discovery (#241): include $GOPATH/bin so a gopls that
				// `go install` dropped there resolves even when it isn't on PATH —
				// which is also the retry target after the runtimeInstall below.
				candidates: goBinCandidates("gopls"),
				args: [],
				cwd: root,
				runtimeInstall: {
					runtimeCommand: "go",
					install: tryGoInstallGopls,
				},
			},
			options?.allowInstall,
		);
		if (!result) return undefined;
		return { ...result, initialization: { ui: { semanticTokens: true } } };
	},
};

/**
 * Given an ancestor Cargo.toml's raw contents that already contains a
 * `[workspace]` table, decide whether it actually claims `childDir` as a
 * member. Cargo's own default is that a bare `[workspace]` with no `members`
 * key claims only the manifest's own package — a nested crate is NOT
 * implicitly swept in just because it sits underneath the workspace root on
 * disk. Without this check any Cargo.toml with a `[workspace]` table would
 * hoist every crate below it, including ones the workspace never declared
 * (#1671) — the same defect shape as an undeclared Maven sibling module.
 *
 * KNOWN LIMITATION (#1671 F7, documented rather than implemented): cargo also
 * treats a crate as an implicit workspace member when the workspace root's
 * OWN `[package]` has a `path = "..."` dependency on it and no explicit
 * `members` key is present at all. That dependency-graph inference is not
 * evaluated here — a workspace relying on it alone (no `members` key) reads
 * as claiming nothing, so its crates stay independently rooted rather than
 * being (correctly, per cargo) swept in. An explicit `members` list — the
 * common case and the one #1671's fixtures exercise — is unaffected.
 */
function cargoWorkspaceDeclaresMember(
	workspaceContent: string,
	parentDir: string,
	childDir: string,
): boolean {
	// Relative (slash-joined) only when the child is strictly below the parent;
	// the parent itself and an outside path come back absolute.
	const relativePath = toProjectRelativePath(childDir, parentDir);
	if (isAbsoluteFilePath(relativePath)) return false;
	// Reuse the shared, `[workspace]`-scoped readers (review round 2, F4)
	// instead of hand-composing `extractTomlTableSection` +
	// `parseTomlStringArray` here — that hand-composition duplicated exactly
	// what `readCargoWorkspaceMembers`/`readCargoWorkspaceExclude` do, the
	// single-source-of-truth violation #2473 was filed to close for the OTHER
	// two Cargo.toml readers. Pattern matching goes through the ONE
	// workspace-member matcher for the same reason (#2591); cargo's dialect —
	// `**` never matches (#1671 F6), wildcards confined to one component, so
	// pattern and path must have the same component count — is
	// `CARGO_WORKSPACE_MEMBER_DIALECT`, not a private compiler here.
	const matches = (pattern: string): boolean =>
		matchesWorkspaceMemberPattern(
			pattern,
			relativePath,
			CARGO_WORKSPACE_MEMBER_DIALECT,
			() =>
				recordDegradationOnce({
					kind: "workspace-glob-cap",
					subject: String(pattern.length),
					reason: "workspace glob matcher exceeded its memo-table cell cap",
				}),
		);
	const excluded = readCargoWorkspaceExclude(workspaceContent);
	if (excluded.some(matches)) return false;
	return readCargoWorkspaceMembers(workspaceContent).some(matches);
}

/**
 * Bound a monorepo-hoist walk-up by the session ceiling: when `file` is inside
 * the session cwd, the walk must stop AT the cwd rather than climb past it —
 * matching enforceLspRootCeiling's clamp semantics but avoiding the wasted stat
 * calls of walking past a boundary we would clamp back down anyway. When
 * `file` is outside the session (isolated tests, out-of-session API callers),
 * enforceLspRootCeiling is a no-op, so the walk is left unbounded (`undefined`).
 */
function sessionHoistCeiling(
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

function RustWorkspaceRoot(): RootFunction {
	const crateRoot = createRootDetector(["Cargo.toml", "Cargo.lock"]);
	return withRootMarkers(async (file: string): Promise<string | undefined> => {
		const root = await crateRoot(file);
		if (!root) return undefined;

		const sessionCwd = process.cwd();
		// The walk-up for an ancestor Cargo.toml with a [workspace] table stays
		// bounded by the same session ceiling the crate-root lookup above already
		// enforces (enforceLspRootCeiling) — a monorepo hoist must never cross the
		// session boundary just because a workspace manifest happens to sit above
		// it (#1671).
		const stop = sessionHoistCeiling(sessionCwd, file);

		const fsRoot = path.parse(root).root;
		// `root` is the identity the crate-root walk returned, so the climb takes
		// it as is.
		for (const current of walkUpDirs(root, { spelling: true })) {
			if (stop !== undefined && current === stop) break;
			const parent = path.dirname(current);
			if (parent === current || parent === fsRoot) break;
			const parentCargoPath = path.join(parent, "Cargo.toml");
			const parentCargoContent = await readTextFileOrUndefined(parentCargoPath);
			if (
				parentCargoContent !== undefined &&
				hasCargoWorkspaceTable(parentCargoContent)
			) {
				// Test membership against the ORIGINAL crate dir (`root`), never the
				// walk cursor (`current`, which may already have climbed through
				// gap directories that have no Cargo.toml of their own) — a
				// `members = ["crates/foo"]` or `["crates/*"]` entry is relative to
				// the workspace root, spanning the whole gap in one hop (#1671 F1).
				if (cargoWorkspaceDeclaresMember(parentCargoContent, parent, root)) {
					return enforceLspRootCeiling(parent, sessionCwd, file);
				}
				// A workspace root exists here but its `members`/`exclude` tables do
				// not claim this crate — stop climbing; the crate stays independently
				// rooted rather than being swept into a workspace it opted out of.
				break;
			}
		}
		return root;
	}, crateRoot.rootMarkers ?? []);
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
function stripXmlComments(content: string): string {
	let result = content;
	let previous: string;
	do {
		previous = result;
		result = result.replace(/<!--[\s\S]*?-->/g, "");
	} while (result !== previous);
	return result;
}

async function declaresMavenModule(
	parentDir: string,
	parentPomPath: string,
	childDir: string,
): Promise<boolean> {
	try {
		const content = stripXmlComments(await readFile(parentPomPath, "utf-8"));
		const modulesBlock = content.match(/<modules>([\s\S]*?)<\/modules>/);
		if (!modulesBlock) return false;
		const resolvedChild = path.resolve(childDir);
		for (const match of modulesBlock[1].matchAll(
			/<module>\s*([^<]+?)\s*<\/module>/g,
		)) {
			// Case-insensitive / realpath-aware compare (#1671 F8): a declared
			// `<module>Foo</module>` must still match a directory actually named
			// `foo` on a case-insensitive filesystem, the same class of check the
			// rest of this codebase does via `pathsEqual` (#1139/#1150).
			if (pathsEqual(path.resolve(parentDir, match[1]), resolvedChild))
				return true;
		}
		return false;
	} catch {
		return false;
	}
}

function JavaWorkspaceRoot(): RootFunction {
	const moduleRoot = createRootDetector([
		"pom.xml",
		"build.gradle",
		".classpath",
	]);
	return withRootMarkers(async (file: string): Promise<string | undefined> => {
		const root = await moduleRoot(file);
		if (!root) return undefined;
		// Only a Maven (pom.xml) module chain-hoists here — Gradle/.classpath module
		// roots are returned as found; multi-module Gradle wiring (settings.gradle)
		// is a different shape and out of scope for #1671.
		if (!(await markerExists(root, "pom.xml"))) return root;

		const sessionCwd = process.cwd();
		const stop = sessionHoistCeiling(sessionCwd, file);

		// `current` is the walk CURSOR — it climbs over gap directories (ones
		// with no pom.xml of their own, e.g. a `<module>sub/dir</module>` entry
		// spanning more than one filesystem level). `lastHop` is the last
		// CONFIRMED module boundary; it is what the next ancestor pom's
		// <modules> must declare, and it is what actually gets returned — never
		// the cursor, which can land on a bare gap directory that is not itself
		// a valid module root (#1671 F2).
		let lastHop = root;
		const fsRoot = path.parse(root).root;
		for (const current of walkUpDirs(root, { spelling: true })) {
			if (stop !== undefined && current === stop) break;
			const parent = path.dirname(current);
			if (parent === current || parent === fsRoot) break;
			// No pom.xml at `parent` is a gap directory, not a module boundary:
			// keep climbing without advancing `lastHop`.
			if (!(await markerExists(parent, "pom.xml"))) continue;
			const parentPom = path.join(parent, "pom.xml");
			if (!(await declaresMavenModule(parent, parentPom, lastHop))) break;
			lastHop = parent;
		}
		return enforceLspRootCeiling(lastHop, sessionCwd, file);
	}, moduleRoot.rootMarkers ?? []);
}

export const RustServer: LSPServerInfo = {
	orphanProcess: { names: ["rust-analyzer"], images: ["rust-analyzer.exe"] },
	id: "rust",
	idleEviction: "resident",
	role: "language",
	// Measured (#3750): rust-analyzer answers an empty result for a detached file.
	requiresProjectRoot: true,
	name: "rust-analyzer",
	settingsSection: "rust-analyzer",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["rust"],
	// No FileDirRoot fallback (#201): rust-analyzer is a heavy workspace server
	// that is useless without a Cargo manifest. With the fallback, every .rs file
	// written before a Cargo.toml exists resolved to its OWN directory as the
	// root, and since clients dedup by `${serverId}:${root}`, each directory
	// spawned a separate rust-analyzer (one per file/dir during scaffolding).
	// Returning undefined here skips the spawn until a Cargo.toml gives a stable,
	// shared crate root — then all files share one server.
	root: RustWorkspaceRoot(),
	async spawn(root, options) {
		// Prefer rustup-installed rust-analyzer; fall back to GitHub-downloaded
		// managed copy. Canonical-bin discovery (#241): include ~/.cargo/bin so a
		// cargo/rustup-managed rust-analyzer resolves before paying for a download
		// even when ~/.cargo/bin isn't on PATH.
		const result = await resolveAndLaunch(
			{
				candidates: cargoBinCandidates("rust-analyzer"),
				args: [],
				cwd: root,
				managedToolId: "rust-analyzer",
			},
			options?.allowInstall,
		);
		if (!result) return undefined;
		return {
			...result,
			initialization: {
				cargo: { buildScripts: { enable: true } },
				procMacro: { enable: true },
				diagnostics: { enable: true },
			},
		};
	},
};

export const RubyServer: LSPServerInfo = {
	orphanProcess: {
		names: ["ruby-lsp", "solargraph", "rubocop"],
		images: ["ruby.exe"],
	},
	id: "ruby",
	idleEviction: "unmeasured",
	role: "language",
	name: "Ruby LSP",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["ruby"],
	root: RootWithFallback(
		PriorityRoot([["Gemfile", ".ruby-version"], [".git"]]),
	),
	// Ruby LSP may need extra time to finish composed-bundle setup before it can
	// answer initialize/documentSymbol on cold start.
	initializeTimeoutMs: 30_000,
	clientWaitTimeoutMs: 30_000,
	async spawn(root, options) {
		// Try ruby-lsp first, then solargraph, then rubocop --lsp
		// Each has different args so we can't use a single resolveAndLaunch call
		const rubylsp = await resolveAndLaunch(
			{
				candidates: ["ruby-lsp", ...rubyBinCandidates("ruby-lsp")],
				args: [],
				cwd: root,
				runtimeInstall: {
					runtimeCommand: "gem",
					install: () => tryGemInstall("ruby-lsp"),
					retryCandidates: ["ruby-lsp", ...rubyBinCandidates("ruby-lsp")],
				},
			},
			options?.allowInstall,
		);
		if (rubylsp) return rubylsp;

		// Solargraph fallback
		const solargraph = await resolveAndLaunch(
			{
				candidates: ["solargraph", ...rubyBinCandidates("solargraph")],
				args: ["stdio"],
				cwd: root,
			},
			false, // don't install solargraph — already tried gem install above
		);
		if (solargraph) return solargraph;

		// rubocop --lsp fallback
		return resolveAndLaunch(
			{
				candidates: ["rubocop", ...rubyBinCandidates("rubocop")],
				args: ["--lsp"],
				cwd: root,
			},
			false,
		);
	},
};

// NOTE: Ruby's Solargraph + RuboCop fallbacks live INSIDE RubyServer.spawn
// (ruby-lsp → solargraph → rubocop --lsp). Primary selection is first-success-
// wins (one server per file, see LSPService.getClientForFile), so a separate
// solargraph sibling server could never be reached — RubyServer only returns
// undefined when solargraph is also absent. A standalone RubySolargraphServer
// would therefore be dead code; it intentionally does not exist. If a future
// user-selectable preferred-server config lands, refactor RubyServer to a
// single binary and register the alternatives as siblings (cf. python/jedi).

export const PHPServer: LSPServerInfo = {
	orphanProcess: { names: ["intelephense"], images: ["node.exe"] },
	id: "php",
	idleEviction: "transparent",
	role: "language",
	name: "Intelephense",
	extensions: KIND_EXTENSIONS["php"],
	root: RootWithFallback(
		createRootDetector(["composer.json", "composer.lock"]),
	),
	async spawn(root, options) {
		const result = await resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "intelephense"),
				args: ["--stdio"],
				cwd: root,
				managedToolId: "intelephense",
			},
			options?.allowInstall,
		);
		if (!result) return undefined;
		return {
			...result,
			initialization: {
				storagePath: path.join(getGlobalPiLensDir(), "intelephense"),
			},
		};
	},
};

// PowerShell Editor Services bootstrap (#278). Builds the `pwsh`/`powershell`
// args that launch the bundled Start-EditorServices.ps1 over stdio. Param set
// verified against the PSES v4.6.0 bundle. Each spawn gets a private session dir
// for the required Log/SessionDetails paths.
function buildPsesArgs(bundleDir: string): string[] {
	const script = path.join(
		bundleDir,
		"PowerShellEditorServices",
		"Start-EditorServices.ps1",
	);
	const sessionDir = path.join(
		getGlobalPiLensDir(),
		"pses",
		`${process.pid}-${Date.now()}`,
	);
	mkdirSync(sessionDir, { recursive: true });
	const logPath = path.join(sessionDir, "pses.log");
	const sessionDetailsPath = path.join(sessionDir, "session.json");
	// Use -File with each PSES parameter as a SEPARATE argv element (the canonical
	// editor launch form). This deliberately avoids `-Command "& '...'"`: an
	// embedded `&`/quotes in a single -Command string is mangled by any cmd.exe
	// layer, and plain argv tokens need no escaping. pwsh.exe commonly lives under
	// "C:\Program Files\…" (a space); launchLSP spawns an .exe there directly,
	// never through cmd.exe, so the server ends with pi (#5694). -Stdio makes PSES speak LSP over this
	// process's stdin/stdout; -LanguageServiceOnly skips the debug adapter.
	return [
		"-NoLogo",
		"-NoProfile",
		"-NonInteractive",
		// Unsigned bundled script + mark-of-the-web on Windows — Bypass so it runs;
		// ignored by non-Windows pwsh.
		"-ExecutionPolicy",
		"Bypass",
		"-File",
		script,
		"-HostName",
		"pi-lens",
		"-HostProfileId",
		"pi-lens",
		"-HostVersion",
		"1.0.0",
		"-BundledModulesPath",
		bundleDir,
		"-LogPath",
		logPath,
		"-LogLevel",
		"Warning",
		"-SessionDetailsPath",
		sessionDetailsPath,
		"-Stdio",
		"-LanguageServiceOnly",
	];
}

export const PowerShellServer: LSPServerInfo = {
	orphanProcess: {
		names: ["PowerShellEditorServices", "Start-EditorServices.ps1"],
		images: ["pwsh.exe", "powershell.exe"],
	},
	id: "powershell",
	idleEviction: "resident",
	role: "language",
	name: "PowerShell Editor Services",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["powershell"],
	// Index at the workspace (script modules reference siblings); fall back to the
	// file dir.
	root: RootWithFallback(createRootDetector([".git"])),
	spawn(root, options) {
		// PSES is a module bundle launched via pwsh, not a binary on PATH. Resolve
		// pwsh/powershell + the managed bundle, then launch the bootstrap over
		// stdio. Graceful skip (→ coverage notice) when pwsh or the bundle is
		// unavailable; psscriptanalyzer remains the fallback in the dispatch group.
		return resolveAndLaunchBundle(
			{
				runtimeCandidates: ["pwsh", "powershell"],
				bundleToolId: "powershell-editor-services",
				cwd: root,
				args: buildPsesArgs,
			},
			options?.allowInstall,
		);
	},
};

/**
 * Extract relative project paths declared inside a `.sln` or `.slnx` file.
 *
 * - `.sln`: `Project("{type-guid}") = "Name", "Relative\Path.csproj", "{guid}"`
 * - `.slnx`: `<Project Path="Relative/Path.csproj" ... />` (after stripping XML
 *   comments so commented-out entries are ignored).
 */
function parseDotnetSolutionProjectPaths(
	solutionFileName: string,
	content: string,
): string[] {
	const results: string[] = [];
	if (solutionFileName.toLowerCase().endsWith(".slnx")) {
		const cleaned = stripXmlComments(content);
		for (const match of cleaned.matchAll(
			/<Project\b[^<>]*\bPath\s*=\s*(?:"([^"]+)"|'([^']+)')/gi,
		)) {
			const raw = (match[1] ?? match[2] ?? "").trim();
			if (raw) results.push(raw);
		}
		return results;
	}
	for (const line of content.split(/\r?\n/)) {
		const match = line.match(
			/^\s*Project\s*\(\s*"[^"]*"\s*\)\s*=\s*"[^"]*"\s*,\s*"([^"]+)"\s*,/,
		);
		const raw = match?.[1]?.trim();
		if (raw) results.push(raw);
	}
	return results;
}

async function solutionDeclaresAnyProject(
	solutionDir: string,
	solutionFileName: string,
	projectFiles: readonly string[],
): Promise<boolean | undefined> {
	const content = await readTextFileOrUndefined(
		path.join(solutionDir, solutionFileName),
	);
	if (content === undefined) return undefined;
	const declared = parseDotnetSolutionProjectPaths(solutionFileName, content);
	for (const rel of declared) {
		// `.sln` files commonly use Windows backslashes on every platform.
		const normalized = rel.replaceAll("\\", path.sep).replaceAll("/", path.sep);
		const resolved = path.resolve(solutionDir, normalized);
		if (projectFiles.some((projectFile) => pathsEqual(resolved, projectFile))) {
			return true;
		}
	}
	return false;
}

/**
 * The folder csharp-ls should open for the project in `root`, the nearest
 * project directory (#5937): the nearest folder, from `root` up to the session
 * cwd or the Git root, that holds exactly one solution file (`.sln` and
 * `.slnx` counted together) listing one of `root`'s projects. csharp-ls opens
 * its root with no arguments and loads one solution from it, so a folder with
 * two can load the one without the project (CR4): such a folder is climbed
 * past, as is one whose solution does not list the project. A solution that
 * cannot be read ends the climb at `root`.
 */
async function csharpSolutionRoot(root: string, file: string): Promise<string> {
	const sessionCwd = process.cwd();
	const stop = sessionHoistCeiling(sessionCwd, file);
	const fsRoot = path.parse(root).root;
	let projectFiles: string[] = [];
	for (const current of walkUpDirs(root, { spelling: true })) {
		if (current === fsRoot) break;
		const entries = await readDirEntriesSafeAsync(current);
		const named = (patterns: readonly string[]) =>
			entries.flatMap((entry) =>
				patterns.some((pattern) => direntsHaveMarkerGlobMatch([entry], pattern))
					? [entry.name]
					: [],
			);
		if (current === root) {
			projectFiles = named(DOTNET_CSHARP_PROJECT_MARKERS).map((name) =>
				path.join(root, name),
			);
			if (projectFiles.length === 0) return root;
		}
		const [solution, ...others] = named(DOTNET_CSHARP_SOLUTION_MARKERS);
		if (
			solution !== undefined &&
			others.length === 0 &&
			!(await isExcludedLspRoot(current))
		) {
			const declares = await solutionDeclaresAnyProject(
				current,
				solution,
				projectFiles,
			);
			if (declares === undefined) break;
			if (declares)
				return current === root
					? root
					: enforceLspRootCeiling(current, sessionCwd, file);
		}
		if (stop !== undefined && pathsEqual(current, stop)) break;
		if (await markerExists(current, ".git")) break;
	}
	return root;
}

/**
 * Resolve a C# file to its solution folder ({@link csharpSolutionRoot}),
 * falling back to the nearest `.csproj` (or solution) root (#5937).
 *
 * Without hoisting, each `.csproj` in a multi-project solution spawns its own
 * `csharp-ls` / OmniSharp instance, so edits in a referenced project never
 * reach referencing projects' servers and fixed errors stay stale.
 */
function CSharpWorkspaceRoot(): RootFunction {
	const nearestRoot = createRootDetector([...DOTNET_CSHARP_ROOT_MARKERS]);
	return withRootMarkers(async (file: string): Promise<string | undefined> => {
		const root = await bounded(
			nearestRoot(file),
			rootMtimeBound("lsp-csharp-nearest-root"),
		);
		if (!root) return undefined;
		// One bound for the whole climb. A climb it cuts short keeps the nearest
		// project root: an unanswered probe never extends the root upward.
		return (
			(await bounded(
				csharpSolutionRoot(root, file),
				rootMtimeBound("lsp-csharp-solution-root"),
			)) ?? root
		);
	}, nearestRoot.rootMarkers ?? []);
}

export const CSharpServer: LSPServerInfo = {
	orphanProcess: {
		names: ["csharp-ls"],
		images: ["csharp-ls.exe", "dotnet.exe"],
	},
	id: "csharp",
	idleEviction: "unmeasured",
	role: "language",
	// Documented (#3750): csharp-ls needs a solution or project.
	requiresProjectRoot: true,
	// Measured (#4806): with none below its cwd csharp-ls aborts the process.
	spawnNeedsProjectFile: true,
	name: "csharp-ls",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["csharp"],
	// No FileDirRoot fallback (#201): csharp-ls is a workspace server and should
	// not spawn once per source directory before a .sln/.csproj exists. Glob root
	// markers match real project filenames such as `App.csproj` / `App.sln`
	// (shared marker list — see file-kinds.ts, refs #895). Hoist to a containing
	// ancestor `.sln`/`.slnx` so multi-project solutions share one server (#5937).
	root: CSharpWorkspaceRoot(),
	async spawn(root, options) {
		const candidates = dotnetToolCandidates("csharp-ls");

		return resolveAndLaunch(
			{
				candidates,
				args: [],
				cwd: root,
				runtimeInstall: {
					runtimeCommand: "dotnet",
					install: () => tryDotnetToolInstall("csharp-ls"),
					retryCandidates: candidates,
				},
			},
			options?.allowInstall,
		);
	},
};

export const OmniSharpServer = createInteractiveServer({
	orphanProcess: {
		names: ["OmniSharp"],
		images: ["OmniSharp.exe", "dotnet.exe"],
	},
	id: "omnisharp",
	name: "OmniSharp",
	executesProjectCode: true,
	// Documented (#3750): OmniSharp needs a solution or project.
	requiresProjectRoot: true,
	fallbackFor: "csharp",
	extensions: KIND_EXTENSIONS["csharp"],
	root: CSharpWorkspaceRoot(),
	language: "csharp",
	command: "OmniSharp",
	args: ["--languageserver"],
});

export const FSharpServer: LSPServerInfo = {
	orphanProcess: {
		names: ["fsautocomplete"],
		images: ["fsautocomplete.exe", "dotnet.exe"],
	},
	id: "fsharp",
	idleEviction: "unmeasured",
	role: "language",
	// Documented (#3750): FSAutocomplete needs a project.
	requiresProjectRoot: true,
	name: "FSAutocomplete",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["fsharp"],
	root: createRootDetector([...DOTNET_FSHARP_ROOT_MARKERS]),
	async spawn(root, options) {
		// fsautocomplete is a `dotnet tool` (#241), exactly like csharp-ls: prefer a
		// managed/.dotnet-tools copy, else `dotnet tool install` when the .NET SDK
		// is on PATH. dotnetToolCandidates covers the install target so the retry
		// resolves it.
		const candidates = dotnetToolCandidates("fsautocomplete");
		const launched = await resolveAndLaunch(
			{
				candidates,
				args: [],
				cwd: root,
				runtimeInstall: {
					runtimeCommand: "dotnet",
					install: () => tryDotnetToolInstall("fsautocomplete"),
					retryCandidates: candidates,
				},
			},
			options?.allowInstall,
		);
		// #5904: fsautocomplete loads no project without `AutomaticWorkspaceInit`,
		// so a compilable project's `.fs` files type-check nowhere and the tool-smoke
		// fsharp row collects 0 diagnostics at every budget (the option is the
		// binding constraint, not the wait). Merged with the operator's
		// `serverOverrides.fsharp.initializationOptions` in `client-registry.ts`,
		// where an operator entry still wins.
		return launched
			? { ...launched, initialization: { AutomaticWorkspaceInit: true } }
			: undefined;
	},
};

export const JavaServer = createInteractiveServer({
	orphanProcess: {
		names: ["jdtls", "org.eclipse.equinox.launcher"],
		images: ["java.exe", "jdtls.exe"],
	},
	id: "java",
	name: "JDT Language Server",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["java"],
	root: RootWithFallback(JavaWorkspaceRoot()),
	language: "java",
	command: () => process.env.JDTLS_PATH || "jdtls",
	args: (root) => createLombokJdtlsArgs(root),
	runtime: "java",
	// #5675: jdtls 1.63.0 (Temurin 25.0.5+8) answers a didChange that carries
	// the bytes it already holds: the cascade's re-send of an importer at
	// 19.331 was published for the new version at 19.847 (+516 ms, docVersion 1)
	// and republished the other importer at 19.855, 3/3 on the real smoke row
	// (see LspResendRecheck; transcripts in the PR body).
	resendRecheck: "rechecks",
});

export const KotlinServer: LSPServerInfo = {
	orphanProcess: {
		names: ["kotlin-lsp", "kotlin-language-server"],
		images: ["java.exe"],
	},
	id: "kotlin",
	idleEviction: "resident",
	role: "language",
	name: "Kotlin Language Server",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["kotlin"],
	root: RootWithFallback(
		createRootDetector(["build.gradle.kts", "build.gradle", "pom.xml"]),
	),
	async spawn(root, options) {
		// Prefer the newer official Kotlin LSP CLI when available, but keep
		// compatibility with the older fwcd kotlin-language-server command.
		return resolveAndLaunch(
			{
				candidates: ["kotlin-lsp", "kotlin-language-server"],
				args: [],
				cwd: root,
				// #3400: a managed fwcd install when no PATH candidate launches. The
				// managed shim is consulted FIRST, but only exists once no PATH
				// candidate answered, so a PATH `kotlin-lsp` wins on a box that had
				// it before the managed install; one added afterwards does not.
				managedToolId: "kotlin-language-server",
			},
			options?.allowInstall,
		);
	},
};

/**
 * groovy-language-server (GroovyLanguageServer/groovy-language-server, #5123).
 * The project publishes no release, so nothing is downloaded or installed:
 * a `groovy-language-server` launcher on PATH (Mason builds one) wins, else
 * `java -jar $GROOVY_LANGUAGE_SERVER_JAR` (`./gradlew build` in the repo
 * produces the jar). Both run on a JDK >= 17 resolved the way jdtls resolves
 * it. `.gradle` and `Jenkinsfile` are left to `lsp.servers` config: without
 * the build classpath they only produce unresolved-class noise.
 */
export const GROOVY_LANGUAGE_SERVER_JAR_ENV = "GROOVY_LANGUAGE_SERVER_JAR";
export const GroovyServer: LSPServerInfo = {
	orphanProcess: {
		names: ["groovy-language-server", "groovy-language-server-all"],
		images: ["java.exe"],
	},
	id: "groovy",
	idleEviction: "unmeasured",
	role: "language",
	name: "Groovy Language Server",
	// The server imports the project through the Gradle Tooling API, which
	// evaluates the project's build scripts.
	executesProjectCode: true,
	// The server recompiles an open document from disk on pi-lens's own
	// first-open watched-files notice and publishes an empty set that erases
	// the error it just published (#5131).
	echoesOwnNotice: true,
	extensions: [".groovy", ".gvy", ".gy", ".gsh"],
	root: RootWithFallback(
		createRootDetector(["build.gradle", "settings.gradle"]),
	),
	async spawn(root, options) {
		const env = await resolveJavaRuntimeEnv();
		const viaLauncher = await resolveAndLaunch(
			{
				candidates: ["groovy-language-server"],
				args: [],
				cwd: root,
				...(env ? { env } : {}),
			},
			options?.allowInstall,
		);
		if (viaLauncher) return viaLauncher;
		const jar = process.env[GROOVY_LANGUAGE_SERVER_JAR_ENV];
		const resolvedJar = jar ? path.resolve(jar) : undefined;
		const jarIsFile = resolvedJar
			? (statSync(resolvedJar, { throwIfNoEntry: false })?.isFile() ?? false)
			: false;
		if (resolvedJar && jarIsFile) {
			try {
				const proc = await launchLSP("java", ["-jar", resolvedJar], {
					cwd: root,
					...(env ? { env } : {}),
				});
				return { process: proc, source: "direct" };
			} catch (err) {
				logSessionStart(
					`lsp launch groovy: java -jar ${jar} failed: ${err instanceof Error ? err.message : String(err)}`,
				);
				if (!hasSpawnFailureKind(err, "tool-not-found")) throw err;
			}
		}
		logSessionStart(
			`lsp launch groovy: not installed (no groovy-language-server on PATH; ${GROOVY_LANGUAGE_SERVER_JAR_ENV}=${jar ? `${jar} (${jarIsFile ? "java not found" : "no such file"})` : "unset"}). Run ./gradlew build in GroovyLanguageServer/groovy-language-server, then set ${GROOVY_LANGUAGE_SERVER_JAR_ENV} to build/libs/groovy-language-server-all.jar`,
		);
		return undefined;
	},
};

export const LeanServer = createInteractiveServer({
	orphanProcess: { names: ["lake", "lean"], images: ["lake.exe", "lean.exe"] },
	id: "lean",
	name: "Lean 4 Language Server",
	extensions: KIND_EXTENSIONS.lean,
	root: RootWithFallback(createRootDetector([...LEAN_ROOT_MARKERS])),
	language: "lean",
	// Documented (#3750): `lake serve` analyses a file only when a Lake project
	// roots it; a root-fallback empty answer is unconfirmed, not clean.
	requiresProjectRoot: true,
	// `lake serve` loads and interprets the project's `lakefile.lean` and its
	// imported build scripts, so it executes project-owned code: refuse it until
	// the host grants project trust (#4269).
	executesProjectCode: true,
	command: "lake",
	args: ["serve"],
});

export const SwiftServer = createInteractiveServer({
	orphanProcess: { names: ["sourcekit-lsp"], images: ["sourcekit-lsp.exe"] },
	id: "swift",
	name: "SourceKit-LSP",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["swift"],
	// buildServer.json: the BSP config sourcekit-lsp reads for Xcode projects
	// (xcode-build-server); without it as a root each file is checked alone (#4854).
	root: createRootDetector(["Package.swift", "buildServer.json"]),
	language: "swift",
	command: "sourcekit-lsp",
});

export const DartServer = createInteractiveServer({
	orphanProcess: { names: ["dart"], images: ["dart.exe"] },
	id: "dart",
	executesProjectCode: true,
	name: "Dart Analysis Server",
	extensions: KIND_EXTENSIONS["dart"],
	root: RootWithFallback(createRootDetector(["pubspec.yaml"])),
	language: "dart",
	command: "dart",
	args: ["language-server", "--protocol=lsp"],
});

/**
 * Build an {@link LSPServerInfo} for a language server that ships as a
 * self-contained native TREE BUNDLE (single archive, `bin/<binary>` inside,
 * no external runtime — clangd #241, lua-language-server #564, and the
 * kotlin-language-server/elixir-ls follow-on #565). Extracted once both
 * `CppServer` and `LuaServer` turned out to be a near-verbatim structural
 * copy of each other (same `resolveAndLaunchTreeBinary` call shape) —
 * flagged by SonarCloud's new-code duplication gate on PR #567 — so a third
 * and fourth server of this shape (#565) can call this instead of
 * copy-pasting a `spawn` again. Each server's own "why archive-tree, why
 * stripComponents differs, etc." explanation stays as a comment at its own
 * call site below, since that reasoning is genuinely per-server.
 */
function createTreeBinaryServer(spec: {
	id: string;
	name: string;
	extensions: readonly string[];
	root: RootFunction;
	/** PATH candidate + managed bundle tool id, e.g. "clangd", "lua-language-server". */
	binaryName: string;
	/** Path to the executable inside the extracted bundle, e.g. "bin/clangd". */
	binRelPath: string;
	args?: string[];
	/** Idle-eviction policy override; defaults to `unmeasured` (resident). */
	idleEviction?: "transparent" | "resident" | "unmeasured";
}): LSPServerInfo {
	return {
		orphanProcess: {
			names: [spec.binaryName],
			images: [`${spec.binaryName}.exe`],
		},
		id: spec.id,
		name: spec.name,
		extensions: spec.extensions,
		idleEviction: spec.idleEviction ?? "unmeasured",
		// The spec declares no role, so the factory applies the stated default
		// (#1488) — see `createInteractiveServer`.
		role: DEFAULT_LSP_SERVER_ROLE,
		root: spec.root,
		spawn(root, options) {
			return resolveAndLaunchTreeBinary(
				{
					candidates: [spec.binaryName],
					bundleToolId: spec.binaryName,
					binRelPath: spec.binRelPath,
					cwd: root,
					args: spec.args ?? [],
				},
				options?.allowInstall,
			);
		},
	};
}

// lua-language-server ships the same self-contained native TREE BUNDLE shape
// as clangd (#241/#564): bin/lua-language-server + bundled locale/meta files,
// no external runtime. Prefer a system install on PATH; else auto-install the
// managed bundle and launch bin/lua-language-server within it. Graceful skip
// when neither is available (→ coverage notice).
export const LuaServer: LSPServerInfo = createTreeBinaryServer({
	id: "lua",
	name: "Lua Language Server",
	extensions: KIND_EXTENSIONS["lua"],
	root: createRootDetector([".luarc.json", ".luacheckrc"]),
	binaryName: "lua-language-server",
	binRelPath: "bin/lua-language-server",
});

// clangd ships a self-contained native tree bundle (bin/clangd + bundled
// libclang headers). Prefer a system clangd on PATH; else auto-install the
// managed bundle (#241) and launch bin/clangd within it. Graceful skip when
// neither is available (→ coverage notice); cpp-check stays the fallback.
export const CppServer: LSPServerInfo = createTreeBinaryServer({
	id: "cpp",
	idleEviction: "transparent",
	name: "clangd",
	extensions: KIND_EXTENSIONS["cxx"],
	root: RootWithFallback(
		createRootDetector([
			"compile_commands.json",
			".clangd",
			"CMakeLists.txt",
			"Makefile",
		]),
	),
	binaryName: "clangd",
	binRelPath: "bin/clangd",
	args: ["--background-index"],
});

export const ZigServer: LSPServerInfo = {
	orphanProcess: { names: ["zls"], images: ["zls.exe"] },
	id: "zig",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	name: "ZLS",
	extensions: KIND_EXTENSIONS["zig"],
	root: RootWithFallback(createRootDetector(["build.zig"])),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: ["zls"],
				args: [],
				cwd: root,
				managedToolId: "zls",
			},
			options?.allowInstall,
		);
	},
};

export const HaskellServer = createInteractiveServer({
	orphanProcess: {
		names: ["haskell-language-server"],
		images: [
			"haskell-language-server-wrapper.exe",
			"haskell-language-server.exe",
		],
	},
	id: "haskell",
	name: "Haskell Language Server",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["haskell"],
	root: createRootDetector(["stack.yaml", "cabal.project", "*.cabal"]),
	language: "haskell",
	command: "haskell-language-server-wrapper",
	args: ["--lsp"],
});

export const ElixirServer = createInteractiveServer({
	orphanProcess: {
		names: ["elixir-ls", "language_server.sh", "ElixirLS"],
		images: ["erl.exe", "elixir.exe"],
	},
	id: "elixir",
	name: "ElixirLS",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["elixir"],
	root: RootWithFallback(createRootDetector(["mix.exs"])),
	language: "elixir",
	command: "elixir-ls",
});

export const ElixirExpertServer: LSPServerInfo = {
	orphanProcess: { names: ["expert"], images: ["expert.exe", "erl.exe"] },
	id: "expert",
	idleEviction: "resident",
	role: "language",
	name: "Expert",
	executesProjectCode: true,
	fallbackFor: "elixir",
	extensions: KIND_EXTENSIONS["elixir"],
	root: RootWithFallback(createRootDetector(["mix.exs"])),
	availabilityKey: "expert",
	async spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: ["expert"],
				args: ["--stdio"],
				cwd: root,
				managedToolId: "expert",
			},
			options?.allowInstall,
		);
	},
	autoInstall: async () => Boolean(await ensureTool("expert")),
};

export const GleamServer: LSPServerInfo = {
	orphanProcess: { names: ["gleam"], images: ["gleam.exe"] },
	id: "gleam",
	idleEviction: "unmeasured",
	role: "language",
	name: "Gleam LSP",
	extensions: KIND_EXTENSIONS["gleam"],
	root: RootWithFallback(createRootDetector(["gleam.toml"])),
	async spawn(root, options) {
		// Prefer a PATH `gleam` (full toolchain); fall back to the managed
		// GitHub-release binary. `gleam lsp` is the server entrypoint either way.
		return resolveAndLaunch(
			{
				candidates: ["gleam"],
				args: ["lsp"],
				cwd: root,
				managedToolId: "gleam",
			},
			options?.allowInstall,
		);
	},
};

export const TinymistServer: LSPServerInfo = {
	orphanProcess: { names: ["tinymist"], images: ["tinymist.exe"] },
	id: "tinymist",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	name: "Tinymist",
	extensions: extensionsForLanguage("typst"),
	root: RootWithFallback(createRootDetector(["typst.toml", ".git"])),
	availabilityKey: "tinymist",
	async spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: ["tinymist"],
				args: ["lsp"],
				cwd: root,
				managedToolId: "tinymist",
			},
			options?.allowInstall,
		);
	},
};

export const MarksmanServer: LSPServerInfo = {
	orphanProcess: { names: ["marksman"], images: ["marksman.exe"] },
	id: "marksman",
	idleEviction: "transparent",
	role: "language",
	name: "Marksman",
	extensions: KIND_EXTENSIONS["markdown"],
	// Index at the workspace root so cross-file checks (broken intra-repo links,
	// missing/renamed anchors, heading refs) see the whole tree; fall back to the
	// file's directory when there's no project marker.
	root: RootWithFallback(createRootDetector([".marksman.toml", ".git"])),
	spawn(root, options) {
		// Prefer a PATH `marksman`; fall back to the managed GitHub-release binary.
		// `marksman server` is the stdio LSP entrypoint either way.
		return resolveAndLaunch(
			{
				candidates: ["marksman"],
				args: ["server"],
				cwd: root,
				managedToolId: "marksman",
			},
			options?.allowInstall,
		);
	},
};

export const OCamlServer = createInteractiveServer({
	orphanProcess: { names: ["ocamllsp"], images: ["ocamllsp.exe"] },
	id: "ocaml",
	executesProjectCode: true,
	name: "ocamllsp",
	extensions: KIND_EXTENSIONS["ocaml"],
	root: createRootDetector(["dune-project", "opam"]),
	language: "ocaml",
	command: "ocamllsp",
});

export const ClojureServer: LSPServerInfo = {
	orphanProcess: { names: ["clojure-lsp"], images: ["clojure-lsp.exe"] },
	id: "clojure",
	executesProjectCode: true,
	idleEviction: "transparent",
	role: "language",
	name: "Clojure LSP",
	extensions: KIND_EXTENSIONS["clojure"],
	root: createRootDetector(["deps.edn", "project.clj"]),
	async spawn(root, options) {
		// Prefer a PATH `clojure-lsp`; fall back to the managed self-contained
		// native (GraalVM) GitHub-release binary — no JVM needed either way.
		return resolveAndLaunch(
			{
				candidates: ["clojure-lsp"],
				args: [],
				cwd: root,
				managedToolId: "clojure-lsp",
			},
			options?.allowInstall,
		);
	},
};

export const CueServer: LSPServerInfo = {
	orphanProcess: { names: ["cue"], images: ["cue.exe"] },
	id: "cue",
	idleEviction: "unmeasured",
	role: "language",
	name: "CUE Language Server",
	extensions: KIND_EXTENSIONS["cue"],
	root: RootWithFallback(createRootDetector(["cue.mod", ".git"])),
	async spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: ["cue"],
				args: ["lsp", "serve"],
				cwd: root,
				managedToolId: "cue",
			},
			options?.allowInstall,
		);
	},
};

export const TerraformServer: LSPServerInfo = {
	orphanProcess: { names: ["terraform-ls"], images: ["terraform-ls.exe"] },
	id: "terraform",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	name: "Terraform LSP",
	extensions: KIND_EXTENSIONS["terraform"],
	root: RootWithFallback(
		createRootDetector([".terraform.lock.hcl", ".terraform"]),
	),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: ["terraform-ls"],
				args: ["serve"],
				cwd: root,
				managedToolId: "terraform-ls",
			},
			options?.allowInstall,
		);
	},
};

export const NixServer = createInteractiveServer({
	orphanProcess: { names: ["nixd"], images: ["nixd.exe"] },
	id: "nix",
	executesProjectCode: true,
	name: "nixd",
	extensions: KIND_EXTENSIONS["nix"],
	root: createRootDetector(["flake.nix"]),
	language: "nix",
	command: "nixd",
});

export const BashServer: LSPServerInfo = {
	orphanProcess: { names: ["bash-language-server"], images: ["node.exe"] },
	id: "bash",
	idleEviction: "transparent",
	role: "language",
	name: "Bash Language Server",
	// #3968: narrowed from [".bash", ".sh", ".zsh"] — bash-language-server does
	// not support zsh (its own analyzer refuses the dialect), and its ≥5.7.0
	// lint flow even feeds shebang'd zsh to its embedded shellcheck, importing
	// SC1071-class noise through the LSP lane. `shuck` owns `.zsh` when
	// installed; when it is not, the shellcheck runner's dialect gate keeps
	// zsh quiet instead of falling back to a zsh-illiterate analyzer.
	extensions: [".bash", ".sh"],
	// #3969 also needs the content gate: .sh/.bash may declare zsh. Only zsh is
	// excluded; every other dialect keeps its pre-#3969 selection (#3968 AC1).
	// This reads up to 4 KB of the file from disk on each candidate lookup.
	pathFilter(filePath) {
		return !isZshDialect(resolveShellFileDialect(filePath).dialect);
	},
	root: FileDirRoot,
	// #2194 bounded the installer's own verification at 20s; the dispatch
	// touch's client-wait floor stayed at the shared 5s default, so a cold
	// spawn could still race that budget and read as unavailable even after
	// installer verification cleared it. Match the installer bound (#2169).
	// `initializeTimeoutMs` matches it too: the measured cold start
	// (9,667ms, #2194) has headroom under the unraised 15s default, but
	// leaving the two fields mismatched is the same latent shape that made
	// the Prisma/Vue raise a no-op (fix-round F1, #2233) — a slower host
	// than the one measured would still hit the 15s inner kill despite the
	// caller being willing to wait 20s. Equalizing costs nothing on the
	// success path and removes the mismatch outright.
	clientWaitTimeoutMs: 20_000,
	initializeTimeoutMs: 20_000,
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "bash-language-server"),
				args: ["start"],
				cwd: root,
				managedToolId: "bash-language-server",
			},
			options?.allowInstall,
		);
	},
};

/**
 * Builtin runner-cover facts live in `./server-covers.js` — the leaf the
 * dispatch seam (`clients/dispatch/runners/utils/runner-helpers.ts`) can
 * import without pulling this registry in (a registry import closes a cycle
 * through the installer's graph; `no-client-cycles`, #2125). Re-exported so
 * the {@link LSPServerInfo} consumers import covers facts from the registry
 * module like the rest of its surface. See {@link LSPServerInfo.covers}.
 */
export type { ServerRunnerCoverFact } from "./server-covers.js";
export { BUILTIN_SERVER_RUNNER_COVERS } from "./server-covers.js";

/**
 * Shuck — zsh-aware shell language server (#3968). The builtin primary for
 * `.zsh`: bash-language-server refuses the dialect outright, and its ≥5.7.0
 * lint flow even feeds shebang'd zsh to its embedded shellcheck, so the
 * `.zsh` extension claim moved here from {@link BashServer} (settled with the
 * maintainer: bash ≠ zsh, and the incumbent cannot parse it).
 *
 * Provenance pinned per defect shape 16 to `ewhauser/shuck@21e04198463a54be
 * 70aa7826acc4dcdbe7996b2b` (v0.2.3, MIT): `shuck server` is a plain stdio
 * LSP; `textDocumentSync` declares incremental change with `openClose` and
 * NO `save` capability (a didSave never follows — the capability check in
 * the shared sync machinery keeps that true); diagnostics carry source
 * `"shuck"` and native `C/S/P/X/K` codes; `# shellcheck disable=SC…`
 * directives in owned files are honored by the server itself (suppression
 * spec 006 maps SC codes through). The builtin covers fact — shuck subsumes
 * the `shellcheck` runner's lint — lives in the covers-fact leaf
 * (`clients/lsp/server-covers.ts`), not on the row, so the availability
 * gates can travel with it without giving the dispatch seam a reason to
 * import this registry (cycle boundary).
 *
 * No managed install and no `shuck check` CLI runner in this work:
 * distribution is brew/pip/cargo/npm-wasm/release binaries, and the #233
 * pair between a future shuck runner and this LSP is its own round.
 */
export const ShuckServer: LSPServerInfo = createInteractiveServer({
	orphanProcess: { names: ["shuck"], images: ["shuck.exe"] },
	id: "shuck",
	name: "Shuck",
	extensions: [".zsh"],
	root: FileDirRoot,
	language: "shell",
	command: "shuck",
	args: ["server"],
});

export const FishServer: LSPServerInfo = {
	orphanProcess: { names: ["fish-lsp"], images: ["node.exe"] },
	id: "fish",
	idleEviction: "transparent",
	role: "language",
	name: "Fish Language Server",
	extensions: KIND_EXTENSIONS["fish"],
	root: RootWithFallback(createRootDetector([".git"])),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "fish-lsp"),
				args: ["start", "--stdio"],
				cwd: root,
				managedToolId: "fish-lsp",
			},
			options?.allowInstall,
		);
	},
};

export const CMakeServer: LSPServerInfo = {
	orphanProcess: {
		names: ["cmake-language-server"],
		images: ["python.exe", "python3.exe", "cmake-language-server.exe"],
	},
	id: "cmake",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	name: "CMake Language Server",
	// CMake's canonical project file has no .cmake suffix. The configured-server
	// matcher supports exact basenames as well as extensions.
	extensions: [...KIND_EXTENSIONS["cmake"], "CMakeLists.txt"],
	root: RootWithFallback(createRootDetector(["CMakeLists.txt", ".git"])),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: ["cmake-language-server"],
				args: [],
				cwd: root,
				managedToolId: "cmake-language-server",
			},
			options?.allowInstall,
		);
	},
};

export const DockerServer: LSPServerInfo = {
	orphanProcess: { names: ["docker-langserver"], images: ["node.exe"] },
	id: "docker",
	idleEviction: "transparent",
	role: "language",
	name: "Dockerfile Language Server",
	extensions: [".dockerfile", "Dockerfile"],
	root: RootWithFallback(
		PriorityRoot([
			[
				"docker-compose.yml",
				"docker-compose.yaml",
				"compose.yml",
				"compose.yaml",
			],
			[".git"],
		]),
	),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "docker-langserver"),
				args: ["--stdio"],
				cwd: root,
				managedToolId: "dockerfile-language-server-nodejs",
			},
			options?.allowInstall,
		);
	},
};

/**
 * Official Docker Language Server (`docker-language-server start --stdio`,
 * docker/docker-language-server). It is a same-language alternate of
 * {@link DockerServer} whose binary name AND argv differ from the legacy
 * rcjsuen npm server, so it cannot be a candidate inside DockerServer's spec:
 * that spec's `args` are shared by every candidate and omit `start` (#3939).
 *
 * It is acquired only through the registry's `fallbackFor` owner when `docker`
 * declines (binary absent, spawn throws, or the id is denied). The argv vector
 * is a third-party CLI contract (AGENTS.md shape 16), pinned at upstream
 * docker/docker-language-server commit 5187ff578db630f5df5b5922a10d8415a5bb7d32
 * (main, 26 commits after tag v0.20.1 = cb62b8b3710e81988521238c89232e95ef728111;
 * `internal/pkg/cli/start.go` declares `Use: "start"` and the `--stdio` flag at
 * both commits). Its capabilities,
 * publish order, and idle cost are UNMEASURED: no official binary is installed
 * on CI, so the legacy row's measurements must not be attributed here, and it
 * declares no `managedToolId` (no installer entry and no automatic download).
 */
export const DockerOfficialServer: LSPServerInfo = {
	orphanProcess: {
		names: ["docker-language-server"],
		images: ["docker-language-server.exe"],
	},
	id: "docker-official",
	idleEviction: "transparent",
	role: "language",
	name: "Docker Language Server (official)",
	fallbackFor: "docker",
	extensions: [".dockerfile", "Dockerfile"],
	root: RootWithFallback(
		PriorityRoot([
			[
				"docker-compose.yml",
				"docker-compose.yaml",
				"compose.yml",
				"compose.yaml",
			],
			[".git"],
		]),
	),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "docker-language-server"),
				args: ["start", "--stdio"],
				cwd: root,
			},
			options?.allowInstall,
		);
	},
};

export const YamlServer: LSPServerInfo = {
	orphanProcess: { names: ["yaml-language-server"], images: ["node.exe"] },
	id: "yaml",
	idleEviction: "transparent",
	role: "language",
	name: "YAML Language Server",
	extensions: KIND_EXTENSIONS["yaml"],
	root: RootWithFallback(
		PriorityRoot([
			[".yamllint", "yamllint.yml", "yamllint.yaml", "pyproject.toml"],
			[".git"],
		]),
	),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "yaml-language-server"),
				args: ["--stdio"],
				cwd: root,
				managedToolId: "yaml-language-server",
			},
			options?.allowInstall,
		);
	},
};

export const JsonServer: LSPServerInfo = {
	orphanProcess: {
		names: ["vscode-json-language-server"],
		images: ["node.exe"],
	},
	id: "json",
	idleEviction: "transparent",
	role: "language",
	name: "VSCode JSON Language Server",
	extensions: KIND_EXTENSIONS["json"],
	root: RootWithFallback(
		WorkspacePriorityRoot([
			["package.json", "tsconfig.json", "jsconfig.json"],
			[".git"],
		]),
	),
	// See BashServer above: the installer's 20s verification bound (#2194)
	// does not, on its own, raise the dispatch touch's cold-spawn wait floor.
	// Mirror it here so a cold spawn cannot lose that race either (#2169).
	// `initializeTimeoutMs` matches it for the same reason as BashServer
	// above (fix-round F1, #2233).
	clientWaitTimeoutMs: 20_000,
	initializeTimeoutMs: 20_000,
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: ["vscode-json-language-server"],
				args: ["--stdio"],
				cwd: root,
				managedToolId: "vscode-json-language-server",
			},
			options?.allowInstall,
		);
	},
};

export const HtmlServer: LSPServerInfo = {
	orphanProcess: {
		names: ["vscode-html-language-server"],
		images: ["node.exe"],
	},
	id: "html",
	idleEviction: "transparent",
	role: "language",
	name: "VSCode HTML Language Server",
	extensions: KIND_EXTENSIONS["html"],
	root: RootWithFallback(
		IgnoreHomeRoot(
			PriorityRoot([["package.json", "index.html", "vite.config.ts"]]),
		),
	),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "vscode-html-language-server"),
				args: ["--stdio"],
				cwd: root,
				managedToolId: "vscode-html-languageserver-bin",
			},
			options?.allowInstall,
		);
	},
};

export const TomlServer: LSPServerInfo = {
	orphanProcess: { names: ["taplo"], images: ["taplo.exe"] },
	id: "toml",
	idleEviction: "unmeasured",
	role: "language",
	name: "Taplo",
	extensions: KIND_EXTENSIONS["toml"],
	root: RootWithFallback(
		PriorityRoot([["pyproject.toml", "Cargo.toml", "taplo.toml"], [".git"]]),
	),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: ["taplo"],
				args: ["lsp", "stdio"],
				cwd: root,
				managedToolId: "taplo",
			},
			options?.allowInstall,
		);
	},
};

export const PrismaServer: LSPServerInfo = {
	orphanProcess: { names: ["prisma-language-server"], images: ["node.exe"] },
	id: "prisma",
	idleEviction: "transparent",
	role: "language",
	name: "Prisma Language Server",
	extensions: KIND_EXTENSIONS["prisma"],
	root: RootWithFallback(
		createRootDetector(["prisma/schema.prisma", "schema.prisma"]),
	),
	// Matches the installer's 40s verification bound above (#2169): the
	// dispatch touch's cold-spawn wait floor defaults to 5s and would
	// otherwise time the client out well before the binary answers.
	// `initializeTimeoutMs` MUST be set alongside it (RubyServer's own
	// precedent below): unset, it falls back to the 15s
	// `INITIALIZE_TIMEOUT_MS` default in `clients/lsp/client.ts`, which
	// hard-kills the child mid-handshake — a real cold Prisma run measured
	// up to 27.3s, so the spawn would die there before this wait ever gets
	// a chance to matter (fix-round F1, #2233).
	clientWaitTimeoutMs: 40_000,
	initializeTimeoutMs: 40_000,
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "prisma-language-server"),
				args: ["--stdio"],
				cwd: root,
				managedToolId: "@prisma/language-server",
			},
			options?.allowInstall,
		);
	},
};

// --- Web Framework & Styling Servers ---

export const VueServer: LSPServerInfo = {
	orphanProcess: { names: ["vue-language-server"], images: ["node.exe"] },
	id: "vue",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	name: "Vue Language Server",
	extensions: [".vue"],
	root: RootWithFallback(
		IgnoreHomeRoot(
			createRootDetector([
				"package.json",
				"package-lock.json",
				"bun.lockb",
				"bun.lock",
				"pnpm-lock.yaml",
				"yarn.lock",
			]),
		),
	),
	// Vue's launcher loads the full language-service bundle before answering,
	// matching the installer's 30s verification bound (#2176). The dispatch
	// touch's cold-spawn wait floor defaults to 5s and needs the same raise so
	// a cold spawn cannot time out there instead. `initializeTimeoutMs` MUST
	// match: unset, it falls back to the 15s default in `clients/lsp/client.ts`
	// and hard-kills a cold spawn (measured up to 22.6s in #2188, 16.2s here)
	// mid-handshake before this wait can matter (fix-round F1, #2233).
	clientWaitTimeoutMs: 30_000,
	initializeTimeoutMs: 30_000,
	async spawn(root, options) {
		const tsserverPath = await findTsserverPath(
			root,
			options?.allowInstall,
			options,
		);

		// Vue Language Server needs Vue dependencies installed to resolve types.
		// Without node_modules, navigation requests will timeout or return empty.
		const hasPackageJson = existsSync(path.join(root, "package.json"));
		const hasNodeModules = existsSync(path.join(root, "node_modules"));
		if (hasPackageJson && !hasNodeModules) {
			logSessionStart(
				`lsp vue: node_modules missing in ${root} — Vue navigation may be limited. ` +
					`Run: npm install (or pnpm/yarn install) in this project.`,
			);
		}

		const proc = await resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "vue-language-server"),
				args: ["--stdio"],
				cwd: root,
				managedToolId: "@vue/language-server",
			},
			options?.allowInstall,
		);
		if (!proc) return undefined;
		return {
			process: proc.process,
			source: proc.source,
			initialization: tsserverPath
				? { typescript: { tsdk: path.dirname(tsserverPath) } }
				: undefined,
		};
	},
};

export const SvelteServer: LSPServerInfo = {
	orphanProcess: {
		names: ["svelteserver", "svelte-language-server"],
		images: ["node.exe"],
	},
	id: "svelte",
	executesProjectCode: true,
	idleEviction: "resident",
	role: "language",
	name: "Svelte Language Server",
	extensions: [".svelte"],
	root: RootWithFallback(
		IgnoreHomeRoot(
			createRootDetector([
				"package.json",
				"package-lock.json",
				"bun.lockb",
				"bun.lock",
				"pnpm-lock.yaml",
				"yarn.lock",
			]),
		),
	),
	// Matches the installer's 20s verification bound above (#2169): the
	// dispatch touch's cold-spawn wait floor defaults to 5s and would
	// otherwise time the client out well before the binary answers.
	// `initializeTimeoutMs` matches it for the same reason as BashServer
	// above (fix-round F1, #2233).
	clientWaitTimeoutMs: 20_000,
	initializeTimeoutMs: 20_000,
	async spawn(root, options) {
		const tsserverPath = await findTsserverPath(
			root,
			options?.allowInstall,
			options,
		);
		const proc = await resolveAndLaunch(
			{
				candidates: [
					...nodeBinCandidates(root, "svelteserver"),
					...nodeBinCandidates(root, "svelte-language-server"),
				],
				args: ["--stdio"],
				cwd: root,
				managedToolId: "svelte-language-server",
			},
			options?.allowInstall,
		);
		if (!proc) return undefined;
		return {
			process: proc.process,
			source: proc.source,
			initialization: tsserverPath
				? { typescript: { tsdk: path.dirname(tsserverPath) } }
				: undefined,
		};
	},
};

export const CssServer: LSPServerInfo = {
	orphanProcess: {
		names: ["vscode-css-language-server"],
		images: ["node.exe"],
	},
	id: "css",
	idleEviction: "transparent",
	role: "language",
	name: "CSS Language Server",
	extensions: KIND_EXTENSIONS["css"],
	root: RootWithFallback(
		IgnoreHomeRoot(
			PriorityRoot([
				[
					"package.json",
					"postcss.config.js",
					"tailwind.config.js",
					"vite.config.ts",
				],
			]),
		),
	),
	spawn(root, options) {
		return resolveAndLaunch(
			{
				candidates: nodeBinCandidates(root, "vscode-css-language-server"),
				args: ["--stdio"],
				cwd: root,
				managedToolId: "vscode-css-languageserver",
			},
			options?.allowInstall,
		);
	},
};

// --- Registry ---

// Opengrep — a cross-language security scanner that speaks LSP. Unlike the
// per-language servers it attaches to MANY file kinds (the aggregation layer
// merges its diagnostics with the file's real language server). Running it as a
// warm LSP server compiles the ruleset once per session instead of paying it on
// every file (the ~8s CLI-per-file cost #111), bringing per-file scans to ~1.3s.
// Rules load via `initializationOptions.scan.configuration`: a local rule file
// if the repo has one, else the registry pack pi-lens refreshed into its cache
// (no download at spawn, #4765), else Opengrep's login-free `auto` set until the
// first refresh lands.
const OPENGREP_KINDS = [
	"csharp",
	"css",
	"cxx",
	"dart",
	"docker",
	"go",
	"html",
	"java",
	"json",
	"jsts",
	"kotlin",
	"lua",
	"php",
	"python",
	"ruby",
	"rust",
	"shell",
	"swift",
	"terraform",
	"yaml",
] as const;
const OPENGREP_EXTENSIONS: readonly string[] = Array.from(
	new Set(
		OPENGREP_KINDS.flatMap(
			(k) => (KIND_EXTENSIONS as Record<string, readonly string[]>)[k] ?? [],
		),
	),
);

function opengrepInitialization(root: string): Record<string, unknown> {
	// As an always-on LSP server, enablement is structural (the server is
	// registered); resolveOpengrepConfig here only chooses WHICH rules — a local
	// rule file if present, else the refreshed pack, else `auto` (#4765).
	const resolved = resolveOpengrepConfig(root, { enabled: true });
	return {
		scan: {
			configuration: [resolved.configArg ?? "auto"],
			onlyGitDirty: false,
			jobs: 16,
		},
		metrics: { enabled: false },
		doHover: false,
	};
}

export const OpengrepServer: LSPServerInfo = {
	orphanProcess: {
		names: ["opengrep", "opengrep-core"],
		images: ["opengrep.exe", "opengrep-core.exe"],
	},
	id: "opengrep",
	idleEviction: "transparent",
	role: "auxiliary",
	name: "Opengrep Security Scanner",
	extensions: OPENGREP_EXTENSIONS,
	// Stable per-repo root so ONE warm server serves the whole project (a
	// per-directory root would spawn a fresh server — and re-pay rule load —
	// for every folder). A loose file needs no project config, so it is hosted
	// at its own directory (#4760): the `$HOME`-cwd fallback rooted the scanner
	// at the whole home tree, where its workspace walk never finished.
	root: RootWithFallback(NearestRoot([".git"])),
	looseFileRoot: "decline",
	availabilityKey: "opengrep",
	// Rule compilation can take a few seconds on the first scan of a session.
	initializeTimeoutMs: 15000,
	async spawn(root, options) {
		const launched = await resolveAndLaunch(
			{
				candidates: ["opengrep"],
				args: ["lsp", "--experimental"],
				cwd: root,
				managedToolId: "opengrep",
			},
			options?.allowInstall,
		);
		if (!launched) return undefined;
		return { ...launched, initialization: opengrepInitialization(root) };
	},
	autoInstall: async () => Boolean(await ensureTool("opengrep")),
};

// ast-grep — a polyglot structural linter that speaks LSP. Like Opengrep it is a
// cross-cutting, diagnostic-only auxiliary (never a file's primary language
// server). It attaches EVERYWHERE (#239 Phase 2): a project `sgconfig.y[a]ml`
// surfaces the team's OWN curated rules (auto-discovered), and absent one it
// launches with `--config <shipped baseline>` so pi-lens's bundled ruleset runs
// anyway — superseding the in-process napi runner, which steps aside when this
// server's binary is available (and resumes as the fallback when it isn't —
// Gate B). NOTE: the napi runner is NOT a subset — it delegates to napi's native
// engine via root.findAll({rule}) (#206), the SAME Rust core as this LSP and the
// ast-grep CLI, so rule semantics are identical across all three. The LSP's edge
// is engine-driven codeAction fixes, not faithfulness of matching. #2347 closed
// the one known divergence under Gate B: the LSP/CLI resolve embedded `<script>`
// bodies in HTML and run `language: JavaScript` rules inside them, and the napi
// fallback now mirrors that (each script body is reparsed as JS and findings are
// translated back to file coordinates). A future ast-grep embedded-content
// surface (for example `<style>` bodies, which 0.45.1 does NOT inject) must land
// on both routes together or be recorded here as an accepted divergence.
const AST_GREP_KINDS = [
	"csharp",
	"cxx",
	"css",
	"elixir",
	"go",
	"haskell",
	"html",
	"java",
	"json",
	"jsts",
	"kotlin",
	"lua",
	"nix",
	"php",
	"python",
	"ruby",
	"rust",
	"scala",
	"shell",
	"swift",
	"yaml",
] as const;
const AST_GREP_EXTENSIONS: readonly string[] = Array.from(
	new Set(
		AST_GREP_KINDS.flatMap(
			(k) => (KIND_EXTENSIONS as Record<string, readonly string[]>)[k] ?? [],
		),
	),
);

export const AstGrepServer: LSPServerInfo = {
	orphanProcess: { names: ["ast-grep"], images: ["ast-grep.exe"] },
	id: "ast-grep",
	idleEviction: "unmeasured",
	role: "auxiliary",
	name: "ast-grep structural linter",
	extensions: AST_GREP_EXTENSIONS,
	// Attaches everywhere (#239 Phase 2): prefer a project `sgconfig.y[a]ml` root,
	// else the repo root (.git) or cwd — like Opengrep. When there's no project
	// sgconfig the spawn launches with `--config <shipped baseline>` so the team's
	// rules still run; the napi runner steps aside when this server is available
	// (it falls back to napi when the ast-grep binary is absent — Gate B).
	root: RootWithFallback(
		createRootDetector(["sgconfig.yml", "sgconfig.yaml"]),
		RootWithFallback(NearestRoot([".git"])),
	),
	looseFileRoot: "decline",
	availabilityKey: "ast-grep",
	// #1714: the one auxiliary with a measured wedge ceiling. A `lens_diagnostics
	// mode=full` sweep of 225 files drove this server into an unrecoverable stall
	// twice in two exposures (writes outstanding 5.9 s and 9.4 s, then a forced
	// shutdown that timed out both the request and the exit notify). It re-parses
	// the whole file on every didOpen, so it absorbs a sweep more slowly than the
	// other scanners — hold it to half the shared default.
	notifyInflightLimit: 4,
	// #1722, measured against the real binary over 30 repository files rather
	// than assumed: ast-grep-lsp is tower-lsp-server and drains its message
	// stream in order on one task, so the notify barrier's round-trip proves
	// the backlog was scanned. Declared here because the barrier's soundness
	// rests on it (#1756 stage 1); the evidence table is on
	// `LspReplyOrdering`.
	replyOrdering: "single-task-ordered",
	// First scan of a session compiles the rules.
	initializeTimeoutMs: 15000,
	async spawn(root, options) {
		// A project sgconfig wins (the team's curated ruleset, auto-discovered from
		// cwd). Otherwise point `--config` at pi-lens's shipped baseline ruleset.
		const projectSgconfig = findLocalSgconfig(root);
		let args = ["lsp"];
		if (!projectSgconfig) {
			const baseline = resolveBaselineSgconfig(root);
			if (baseline) args = ["lsp", "--config", baseline];
		}
		// #472: prefer the platform-native exe directly (one less orphanable
		// node-bin-wrapper layer). Prepended as the first candidate; falls back
		// to the existing "ast-grep" PATH/global-bin resolution when the
		// optional native package isn't installed for this platform/arch.
		const nativeExe = resolveAstGrepNativeExe();
		const candidates = nativeExe ? [nativeExe, "ast-grep"] : ["ast-grep"];
		return resolveAndLaunch(
			{
				candidates,
				args,
				cwd: root,
				managedToolId: "ast-grep",
			},
			options?.allowInstall,
		);
	},
	autoInstall: async () => Boolean(await ensureTool("ast-grep")),
};

// zizmor — a GitHub Actions workflow-security scanner that speaks LSP (#272).
// Like Opengrep/ast-grep it is a cross-cutting, diagnostic-only auxiliary. Its
// extension match (any YAML) is intentionally broad — actual candidacy is
// narrowed by `pathFilter` (`isZizmorAuditTarget`, #636) to the exact paths
// zizmor's own input collection audits (`.github/workflows/*`, `action.yml`,
// `.github/dependabot.yaml`); every other YAML file is a guaranteed no-op —
// measured directly against a real `zizmor --lsp` process, a non-matching
// file gets NO `publishDiagnostics` at all, so without the path gate every
// edit of e.g. a `docker-compose.yml` would burn zizmor's full
// diagnostics-wait budget for zero signal. Its audit set ("regular" persona)
// is compiled-in and runs with NO config; a repo `zizmor.yml` only
// tunes/ignores rules (the blocking opt-in, see the auxiliary profile).
// Online audits (known-vulnerable-actions, unpinned-uses, …) need a GitHub
// token — resolveZizmorGitHubToken forwards one (env, else `gh auth token`);
// without it zizmor runs its offline audit subset.
const ZIZMOR_EXTENSIONS: readonly string[] = KIND_EXTENSIONS["yaml"];

export const ZizmorServer: LSPServerInfo = {
	orphanProcess: { names: ["zizmor"], images: ["zizmor.exe"] },
	id: "zizmor",
	idleEviction: "transparent",
	role: "auxiliary",
	name: "zizmor Actions Security Scanner",
	extensions: ZIZMOR_EXTENSIONS,
	pathFilter: isZizmorAuditTarget,
	// Stable per-repo root so ONE warm server serves the whole project (like
	// Opengrep) — config + workflow discovery is repo-relative. A loose file is
	// hosted at its own directory (#4760), never at the session cwd.
	root: RootWithFallback(NearestRoot([".git"])),
	looseFileRoot: "decline",
	availabilityKey: "zizmor",
	async spawn(root, options) {
		// Forward a token so the online audits run; absent one, zizmor self-selects
		// offline mode (the env vars + `gh auth token` are resolved once and merged
		// over process.env by launchLSP).
		const ghToken = await resolveZizmorGitHubToken();
		return resolveAndLaunch(
			{
				candidates: ["zizmor"],
				args: ["--lsp"],
				cwd: root,
				managedToolId: "zizmor",
				...(ghToken ? { env: { GH_TOKEN: ghToken } } : {}),
			},
			options?.allowInstall,
		);
	},
	autoInstall: async () => Boolean(await ensureTool("zizmor")),
};

// typos — a source-code spell checker that speaks LSP (#283). Cross-cutting,
// diagnostic-only auxiliary like Opengrep/ast-grep/zizmor: it attaches to many
// code kinds AND markdown/docs (option B — a spell checker that skips prose
// misses its highest-value target; typos is ALLOW-LIST based, so it only flags
// known misspellings with a known correction, keeping the false-positive rate on
// technical vocab low). Its built-in dictionary is compiled in — NO config needed
// to run; a repo `typos.toml`/`_typos.toml`/`.typos.toml` only tunes the
// dictionary/severity (and is the blocking opt-in, see the auxiliary profile).
// `typos-lsp` takes NO subcommand/flag — it wires stdin/stdout straight into the
// LSP server. Default severity is WARNING, so findings are advisory by default.
const TYPOS_EXTENSIONS: readonly string[] = Array.from(
	new Set([...OPENGREP_EXTENSIONS, ...KIND_EXTENSIONS["markdown"]]),
);

// #967: typos-lsp's `initializationOptions.config` is a filesystem PATH to a
// config file (confirmed against upstream source — crates/typos-lsp/src/lsp.rs
// reads `config` as a string and tilde-expands it into a PathBuf; it is never
// an inline TOML string nor a parsed table). typos-lsp then MERGES that config
// with any repo-local one it discovers itself, with the injected config
// taking precedence on key collisions — so a project's own config must never
// be injected alongside ours (see findLocalTyposConfig below): honoring an
// existing project config means injecting NOTHING, letting typos-lsp read the
// project's file untouched.
function typosInitialization(
	root: string,
): Record<string, unknown> | undefined {
	const localConfig = findLocalTyposConfig(root);
	if (localConfig) {
		logLatency({
			type: "phase",
			phase: "typos_config_resolved",
			filePath: root,
			durationMs: 0,
			metadata: { mode: "project_config", configPath: localConfig },
		});
		logSessionStart(
			`typos config resolved mode=project_config configPath=${localConfig}`,
		);
		return undefined;
	}
	const configPath = resolvePackagePath(
		import.meta.url,
		"rules",
		"typos",
		"_typos.toml",
	);
	logLatency({
		type: "phase",
		phase: "typos_config_resolved",
		filePath: root,
		durationMs: 0,
		metadata: { mode: "injected_default", configPath },
	});
	logSessionStart(
		`typos config resolved mode=injected_default configPath=${configPath}`,
	);
	return { config: configPath };
}

export const TyposServer: LSPServerInfo = {
	orphanProcess: { names: ["typos-lsp"], images: ["typos-lsp.exe"] },
	id: "typos",
	idleEviction: "unmeasured",
	role: "auxiliary",
	name: "typos Spell Checker",
	extensions: TYPOS_EXTENSIONS,
	// Stable per-repo root so ONE warm server serves the whole project (like the
	// other auxiliaries) — typos.toml discovery is repo-relative. A loose file is
	// hosted at its own directory (#4760), never at the session cwd.
	root: RootWithFallback(NearestRoot([".git"])),
	looseFileRoot: "decline",
	availabilityKey: "typos-lsp",
	async spawn(root, options) {
		const launched = await resolveAndLaunch(
			{
				candidates: ["typos-lsp"],
				args: [],
				cwd: root,
				managedToolId: "typos-lsp",
			},
			options?.allowInstall,
		);
		if (!launched) return undefined;
		const initialization = typosInitialization(root);
		return initialization ? { ...launched, initialization } : launched;
	},
	autoInstall: async () => Boolean(await ensureTool("typos-lsp")),
};

// fallow-lsp (#4929) — the TS/JS dead-code, duplication, cycle and complexity
// analyzer's LSP server. An OPT-IN, LANGUAGE-SCOPED auxiliary: `role:
// "auxiliary"` keeps it beside the primary server and never in its place, and
// `extensions` (the registry's one file gate, `fileMatchReason`) limits it to
// JS/TS files, so a Python, Markdown or YAML file never attaches it. Its
// profile (clients/dispatch/auxiliary-lsp.ts) is `enabledByDefault: false`
// behind `--lens-fallow`: with the flag off nothing here is installed or
// launched. It reads `.fallowrc.json`/`fallow.toml` as data and parses source
// statically, so it executes no project code (see the trust census). It
// analyses the whole project graph, so it is rooted at the repository, like
// the other auxiliaries. Findings are advisory in this cut.
export const FallowServer: LSPServerInfo = {
	orphanProcess: { names: ["fallow-lsp"], images: ["fallow-lsp.exe"] },
	id: "fallow",
	idleEviction: "unmeasured",
	role: "auxiliary",
	name: "fallow TS/JS Code Health",
	extensions: JS_TS_LSP_EXTENSIONS,
	root: RootWithFallback(NearestRoot([".git"])),
	looseFileRoot: "decline",
	availabilityKey: "fallow-lsp",
	spawn(root, options) {
		return resolveAndLaunchTreeBinary(
			{
				candidates: ["fallow-lsp"],
				bundleToolId: "fallow-lsp",
				binRelPath: "fallow-lsp",
				cwd: root,
				args: [],
			},
			options?.allowInstall,
		);
	},
};

export const LSP_SERVERS: LSPServerInfo[] = [
	TypeScriptServer,
	DenoServer,
	PythonServer, // pyright / basedpyright — preferred; openFilesOnly avoids cold-start; ty (#717) is a local-only opt-in fallback
	PythonJediServer, // fallback when neither pyright nor basedpyright is available
	GoServer,
	RustServer,
	RubyServer,
	PHPServer,
	PowerShellServer, // PowerShell Editor Services — pwsh-bootstrapped module bundle (#278)
	CSharpServer,
	OmniSharpServer,
	FSharpServer,
	JavaServer,
	KotlinServer,
	GroovyServer,
	LeanServer,
	SwiftServer,
	DartServer,
	LuaServer,
	CppServer,
	ZigServer,
	HaskellServer,
	ElixirServer,
	ElixirExpertServer,
	GleamServer,
	TinymistServer,
	MarksmanServer,
	OCamlServer,
	ClojureServer,
	CueServer,
	TerraformServer,
	NixServer,
	BashServer,
	ShuckServer,
	FishServer,
	CMakeServer,
	DockerServer,
	DockerOfficialServer, // alternate of docker; acquired only when docker declines (#3939)
	YamlServer,
	JsonServer,
	HtmlServer,
	TomlServer,
	PrismaServer,
	// Web frameworks & styling
	VueServer,
	SvelteServer,
	CssServer,
	// Auxiliary (cross-cutting, diagnostic-only) servers go last — never primary.
	OpengrepServer,
	AstGrepServer,
	ZizmorServer,
	TyposServer,
	FallowServer, // opt-in (--lens-fallow), JS/TS only
];

/**
 * Get server for a file extension
 */
export function getServerForExtension(ext: string): LSPServerInfo | undefined {
	return LSP_SERVERS.find((server) => server.extensions.includes(ext));
}

/**
 * Get server by ID
 */
export function getServerById(id: string): LSPServerInfo | undefined {
	return LSP_SERVERS.find((server) => server.id === id);
}

/**
 * Get all servers for a file (may have multiple matches)
 */
export function getServersForFile(filePath: string): LSPServerInfo[] {
	const ext = path.extname(filePath).toLowerCase();
	return LSP_SERVERS.filter((server) => server.extensions.includes(ext));
}
