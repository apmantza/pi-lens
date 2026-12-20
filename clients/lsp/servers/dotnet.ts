/** C#, OmniSharp and F# server definitions (#277 step 1). */

import { readTextFileOrUndefined } from "../../cargo-manifest.js";
import { bounded } from "../../deadline-utils.js";
import {
	DOTNET_CSHARP_PROJECT_MARKERS,
	DOTNET_CSHARP_SOLUTION_MARKERS,
	KIND_EXTENSIONS,
} from "../../file-kinds.js";
import {
	direntsHaveMarkerGlobMatch,
	pathsEqual,
	walkUpDirs,
} from "../../path-utils.js";
import { readDirEntriesSafeAsync } from "../../source-walker.js";
import {
	createInteractiveServer,
	dotnetToolCandidates,
	launchedServer,
	tryDotnetToolInstall,
} from "../server-launch.js";
import {
	createRootDetector,
	enforceLspRootCeiling,
	isExcludedLspRoot,
	markerExists,
	rootMtimeBound,
	serverRoot,
	sessionHoistCeiling,
	stripXmlComments,
	withRootMarkers,
	type RootFunction,
} from "../server-roots.js";
import type { RootMarkerGroups } from "../../tool-cwd.js";
import type { LSPServerInfo } from "../server.js";
import path from "node:path";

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
 * reach referencing projects' servers and fixed errors stay stale. The
 * `dotnet-solution` hoist of the `lsp:csharp` and `lsp:omnisharp` rows
 * (clients/tool-cwd.ts).
 */
function CSharpWorkspaceRoot(markers: RootMarkerGroups): RootFunction {
	const nearestRoot = createRootDetector(markers.flat());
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

export const CSharpServer: LSPServerInfo = launchedServer({
	orphanProcess: {
		names: ["csharp-ls"],
		images: ["csharp-ls.exe", "dotnet.exe"],
	},
	id: "csharp",
	idleEviction: "unmeasured",
	role: "language",
	deviations: {
		WORKDONE_PROGRESS_READY: {
			rule: "WORKDONE_PROGRESS_READY",
			observed:
				"csharp-ls 0.20.0 and 0.21.0 answer textDocument/diagnostic with an empty full report while the workspace is still loading, and announce the load through $/progress (begin ≈ the first answer + 250 ms) without the client advertising window.workDoneProgress; the empty pre-load answer is not the finished answer (0.22.0–0.28.0 hold the pull until loaded)",
			measuredIn: {
				probe: "workdone-progress",
				server: "csharp-ls 0.20.0",
				asOf: "2026-12-11",
				evidence:
					"issue #6077 and #6076 round 2: 20 cold runs (7+3 begins inside the 250 ms hold), first two pulls empty then the finding 7/7; designer probe /home/akis/.plegma/tmp/design-6077/probe-6077.mjs",
			},
		},
		DIAGNOSTIC_REFRESH: {
			rule: "DIAGNOSTIC_REFRESH",
			observed:
				"csharp-ls 0.30.0.0 provides pull diagnostics (14 pulls in the capture) and sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "diagnostic-refresh",
				server: "csharp-ls 0.30.0.0",
				asOf: "2026-12-20",
				evidence:
					"tool-smoke runs 50539622719, 50560021636, 50617397712 and 50619295900: DIAGNOSTIC_REFRESH cell inconclusive with raw { refreshes: 0 }; 0 refresh rows in csharp.jsonl",
			},
		},
	},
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
	root: serverRoot("csharp", CSharpWorkspaceRoot),
	launch: {
		candidates: () => dotnetToolCandidates("csharp-ls"),
		args: [],
		runtimeInstall: {
			runtimeCommand: "dotnet",
			install: () => tryDotnetToolInstall("csharp-ls"),
		},
	},
});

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
	root: serverRoot("omnisharp", CSharpWorkspaceRoot),
	language: "csharp",
	command: "OmniSharp",
	args: ["--languageserver"],
});

export const FSharpServer: LSPServerInfo = launchedServer({
	orphanProcess: {
		names: ["fsautocomplete"],
		images: ["fsautocomplete.exe", "dotnet.exe"],
	},
	id: "fsharp",
	idleEviction: "unmeasured",
	role: "language",
	// #6218, #4782: fsautocomplete 0.87.0 (.NET 10.0.100, Linux) answers a
	// didChange that carries the bytes it already holds: 3/3 with nothing
	// pending, each publication at the new version (raw JSON-RPC session). It
	// does not re-check a dependent once its dependency changed: Program.fs
	// stayed silent after Facts.fs was renamed, and an identical re-send of it
	// was answered at its new version. Two held documents rewritten in one
	// burst, dependent first: the dependent's last answer was a stale error 2/15,
	// and 0/15 when it was sent again after its dependency. See LspResendRecheck.
	// #6222 F2: read by a touch that asks for a re-send of unchanged bytes
	// (`resendUnchanged`, the cascade's dependent re-touch) and by
	// `resyncHeldPrimaries`. The per-edit runner and `lens_diagnostics` re-send
	// no unchanged bytes, so it does not change their answer.
	resendRecheck: "rechecks",
	// Documented (#3750): FSAutocomplete needs a project.
	requiresProjectRoot: true,
	name: "FSAutocomplete",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["fsharp"],
	root: serverRoot("fsharp"),
	// fsautocomplete is a `dotnet tool` (#241), exactly like csharp-ls: prefer a
	// managed/.dotnet-tools copy, else `dotnet tool install` when the .NET SDK
	// is on PATH. dotnetToolCandidates covers the install target so the retry
	// resolves it.
	// #5904: fsautocomplete loads no project without `AutomaticWorkspaceInit`,
	// so a compilable project's `.fs` files type-check nowhere and the tool-smoke
	// fsharp row collects 0 diagnostics at every budget (the option is the
	// binding constraint, not the wait). Merged with the operator's
	// `serverOverrides.fsharp.initializationOptions` in `client-registry.ts`,
	// where an operator entry still wins.
	launch: {
		candidates: () => dotnetToolCandidates("fsautocomplete"),
		args: [],
		runtimeInstall: {
			runtimeCommand: "dotnet",
			install: () => tryDotnetToolInstall("fsautocomplete"),
		},
		initialization: () => ({ AutomaticWorkspaceInit: true }),
	},
});
