/**
 * TypeScript and Deno server definitions (#277 step 1, split from
 * server.ts), with tsserver discovery, the native and effect-tsgo launches,
 * and the classic-TypeScript repair latch.
 */

import {
	getDegradationLedgerGeneration,
	recordDegradationOnce,
} from "../../degradation-ledger.js";
import { KIND_EXTENSIONS } from "../../file-kinds.js";
import {
	getManagedToolsDir,
	getToolEnvironment,
} from "../../installer/index.js";
import { readProjectJsonAsync } from "../../json-cache-read.js";
import { isTypeScriptFile } from "../../language-registry.js";
import {
	isAtOrAboveHomeDir,
	isUnderDir,
	normalizeEphemeralMapKey,
	normalizeMapKey,
	realpathOrResolve,
	walkUpDirs,
} from "../../path-utils.js";
import { getProcessSingleton } from "../../process-singletons.js";
import { findCommandAsync } from "../../safe-spawn.js";
import { logSessionStart } from "../../sessionstart-logger.js";
import { lspRootRule, type RootMarkerGroups } from "../../tool-cwd.js";
import {
	admitProjectSuppliedTsserver,
	launchLSP,
	launchViaNode,
	type LSPProcess,
} from "../launch.js";
import {
	canInstall,
	launchedServer,
	lookupManagedTool,
} from "../server-launch.js";
import {
	FileDirRoot,
	IgnoreHomeRoot,
	LSP_ROOT_DECLINED,
	createRootDetector,
	isSameOrWithin,
	markerExists,
	markerHits,
	piAgentExtensionsRootKey,
	serverRoot,
	withRootMarkers,
	type LspRootVerdict,
	type RootFunction,
	type ServerRootFunction,
} from "../server-roots.js";
import type {
	LSPServerInfo,
	LSPSpawnOptions,
	LSPSpawnResult,
} from "../server.js";
import { access, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path, { dirname, join } from "node:path";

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
export async function findTsserverPath(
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
	// The Deno server's own rule (`lsp:deno`), so the two rows cannot disagree
	// on what a Deno project is.
	const denoDetector = serverRoot("deno");
	return async (file: string): Promise<LspRootVerdict> => {
		const denoRoot = await denoDetector(file);
		if (denoRoot) {
			const { lspServerForcedForFile } = await import("../config.js");
			if (!lspServerForcedForFile(serverId, file)) return LSP_ROOT_DECLINED;
		}
		return primary(file);
	};
}

// --- Server Definitions ---

export const JS_TS_LSP_EXTENSIONS = KIND_EXTENSIONS["jsts"].filter(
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
//
// The two families are the `lsp:typescript` row's groups (clients/tool-cwd.ts):
// the configs first, the tooling markers second.
const [TS_CONFIG_MARKERS = [], TS_TOOLING_MARKERS = []] =
	lspRootRule("typescript")?.markers ?? [];
const TS_ONLY_CONFIG_MARKERS = TS_CONFIG_MARKERS.filter(
	(name) => name !== "jsconfig.json",
);

// #1412 M3: tsserver associates jsconfig.json with JS files only (its identity
// probe reports a jsconfig-governed .ts file as unassociated) — so a TS-family
// file under a jsconfig-only directory must NOT root there; keep walking up
// for a real tsconfig.json. A JS-family file accepts either: tsconfig also
// governs plain JS via `allowJs`, so accepting tsconfig for a .js file is
// correct, and jsconfig obviously is too.
function tsConfigMarkersForFile(file: string): readonly string[] {
	return isTypeScriptFile(file) ? TS_ONLY_CONFIG_MARKERS : TS_CONFIG_MARKERS;
}

// Two detector instances (not one parameterized by file) so each keeps its own
// per-directory NearestRoot cache valid for its fixed marker set — a shared
// cache keyed only by directory would conflate the TS-only and either-config
// answers for the same directory.
const TypeScriptConfigRootTsOnly = IgnoreHomeRoot(
	createRootDetector([...TS_ONLY_CONFIG_MARKERS]),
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
	const first = await markerHits(agentDir, [...markers]).next();
	if (first.done) return undefined;
	return configMarkers.includes(first.value) ? "config" : "other";
}

/** The `tsconfig` hoist of the `lsp:typescript` row. */
const typeScriptWorkspaceRoot = (
	markers: RootMarkerGroups,
): ServerRootFunction =>
	withRootMarkers(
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
		markers.flat(),
	);

const TypeScriptRoot = serverRoot("typescript", typeScriptWorkspaceRoot);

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

	// #5957: the Vue plugin also loads vueCompilerOptions.plugins from the
	// project, so even the managed copy requires project-code admission.
	let plugins: Record<string, unknown>[] = [];
	const vueManifest = await findAncestorFile(
		root,
		"node_modules",
		"vue",
		"package.json",
	);
	if (vueManifest) {
		await lookupManagedTool("@vue/language-server", root, undefined, {
			allowInstall: canInstall(options?.allowInstall),
		});
		const managedManifest = join(
			getManagedToolsDir(),
			"node_modules",
			"@vue",
			"typescript-plugin",
			"package.json",
		);
		let pluginManifest: string | undefined;
		try {
			await access(managedManifest);
			pluginManifest = managedManifest;
		} catch {
			/* none: a missing managed plugin falls back to an admitted local copy. */
		}
		pluginManifest ??= await findAncestorFile(
			root,
			"node_modules",
			"@vue",
			"typescript-plugin",
			"package.json",
		);
		const pluginDir =
			pluginManifest &&
			admitProjectSuppliedTsserver(
				dirname(pluginManifest),
				root,
				true,
				options?.projectCodeAllowed,
			);
		if (!pluginDir)
			recordDegradationOnce({
				kind: "lsp-registry-decision",
				subject: `document-declined:typescript:${normalizeMapKey(root)}`,
				reason: pluginManifest
					? "Vue plugin not admitted for project code"
					: "Vue plugin not installed",
			});
		if (pluginDir)
			plugins = [
				{
					name: "@vue/typescript-plugin",
					location: pluginDir,
					languages: ["vue"],
				},
			];
	}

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
		initialization: {
			tsserver: { path: tsserverPath },
			// Nothing admitted sends no key: an empty array would replace the
			// plugins the user configured (#5957 r2 F8).
			...(plugins.length > 0 ? { plugins } : {}),
		},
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
	extensions: [...JS_TS_LSP_EXTENSIONS, ".vue"],
	servesDocument(filePath, launch) {
		if (path.extname(filePath).toLowerCase() !== ".vue") return true;
		const plugins = launch.initialization?.plugins;
		return (
			launch.launchVariant === "classic" &&
			Array.isArray(plugins) &&
			plugins.some((plugin) => plugin?.name === "@vue/typescript-plugin")
		);
	},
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

export const DenoServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["deno"], images: ["deno.exe"] },
	id: "deno",
	idleEviction: "transparent",
	role: "language",
	deviations: {
		DIAGNOSTIC_REFRESH: {
			rule: "DIAGNOSTIC_REFRESH",
			observed:
				"deno-language-server 2.9.9 provides pull diagnostics (15 pulls in the capture) and sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "diagnostic-refresh",
				server: "deno-language-server 2.9.9",
				asOf: "2026-12-20",
				evidence:
					"tool-smoke runs 50539622719, 50560021636, 50617397712 and 50619295900: DIAGNOSTIC_REFRESH cell inconclusive with raw { refreshes: 0 }; 0 refresh rows in deno.jsonl",
			},
		},
	},
	name: "Deno Language Server",
	fallbackFor: "typescript",
	extensions: JS_TS_LSP_EXTENSIONS,
	autoPropagateDiagnostics: true,
	root: serverRoot("deno"),
	launch: {
		candidates: ["deno"],
		args: ["lsp"],
		managedToolId: "deno",
	},
});
