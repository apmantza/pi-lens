/** Python server definitions (#277 step 1, split from server.ts). */

import { readBoundedFileAsync } from "../../bounded-file-read.js";
import { hasTomlTable } from "../../cargo-manifest.js";
import { recordDegradationOnce } from "../../degradation-ledger.js";
import { KIND_EXTENSIONS } from "../../file-kinds.js";
import { getToolEnvironment } from "../../installer/index.js";
import {
	PYTHON_COMPILE_VERDICT_SERVER_ID,
	augmentPythonEnvironment,
	detectPythonEnvironment,
	hasProjectVenv,
	pythonEnvironmentToolCandidates,
} from "../../python-environment.js";
import {
	canInstall,
	lookupManagedTool,
	nodeBinLocalCandidates,
	resolveAndLaunch,
} from "../server-launch.js";
import {
	NearestRoot,
	PYTHON_CHECKER_PYPROJECT_TABLE,
	serverRoot,
	type RootFunction,
} from "../server-roots.js";
import type { RootMarkerGroups } from "../../tool-cwd.js";
import type { LSPServerInfo } from "../server.js";
import path from "node:path";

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

/** Does `dir/pyproject.toml` carry a table one of the Python checkers reads? */
async function pyprojectDeclaresChecker(dir: string): Promise<boolean> {
	const { text } = await readBoundedFileAsync(path.join(dir, "pyproject.toml"));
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
function pythonCheckerRoot(markers: RootMarkerGroups): RootFunction {
	// The row's first group is the checkers' own config files, the second the
	// generic project markers (`lsp:python` in clients/tool-cwd.ts).
	const [checkerConfigs = [], generic = []] = markers;
	return NearestRoot([...checkerConfigs, ...generic], undefined, undefined, {
		outranks: async (dir, marker) =>
			checkerConfigs.includes(marker) ||
			// `pyproject.toml` is a generic marker, and a checker's config only
			// when it carries one of the tables.
			(marker === "pyproject.toml" && (await pyprojectDeclaresChecker(dir))),
		keepsOwnRoot: hasProjectVenv,
	});
}

/** #6815: only a `pyright-langserver` launch answers for the `pyright` CLI. */
export function pyrightLaunchVariant(command: string | undefined) {
	const name = command ? path.basename(command).toLowerCase() : "";
	return [
		"pyright-langserver",
		"pyright-langserver.cmd",
		"pyright-langserver.exe",
	].includes(name)
		? { launchVariant: "pyright" as const }
		: {};
}

// One instance for both rows (`lsp:python-jedi` is the same rule), so the
// Jedi fallback reads the memo the primary server filled.
const PythonProjectRoot = serverRoot("python", pythonCheckerRoot);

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
		const pythonEnvironment = await detectPythonEnvironment(root, undefined, {
			projectCodeAllowed: options?.projectCodeAllowed,
		});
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
				...pyrightLaunchVariant(projectPyright.command),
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
				...pyrightLaunchVariant(pathPyright.command),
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
			...pyrightLaunchVariant(resolved.command),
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
		const pythonEnvironment = await detectPythonEnvironment(root, undefined, {
			projectCodeAllowed: options?.projectCodeAllowed,
		});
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
