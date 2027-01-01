/**
 * #4532: honest rendering for TypeScript diagnostics produced by a root whose
 * dependency install does not resolve.
 *
 * A pi session edited a file in a linked worktree that had no `node_modules`.
 * The `typescript` server rooted there published seven severity-1 rows: TS2307
 * on `node:crypto`, TS2503 on `NodeJS`, and TS2304 for the four `node` timer
 * globals. Every one of them is an AMBIENT-DECLARATION gap — `@types/node` is
 * not installed, so the server has no `NodeJS` namespace, no `node:` module
 * types and no timer globals — and none is a defect in the edited file. pi-lens
 * rendered them as `🔴 STOP — 7 issue(s) must be fixed`, four times over ten
 * minutes; the agent cannot fix a missing install by editing code, and the
 * blockers starved the cascade (`cascade_skip reason=primary_has_blockers`).
 *
 * DEMOTE-WITH-LABEL, never suppress, exactly as #1640's inferred-project rule
 * does for its own config gap: the finding keeps its line, its code and its
 * evidence, and its text names the environment it needs. The difference is what
 * proves the demotion. #1640 asks the server which project a file belongs to;
 * this asks the filesystem whether any dependency install could be resolved for
 * it, which costs a bounded walk-up of `stat` calls and no server request.
 *
 * FAIL CLOSED (AGENTS shape 69). The gate admits a closed list of (code,
 * operand) pairs from the TypeScript server and refuses every other form:
 * another code (a real type error), another server (an auxiliary sharing the
 * same result), a missing name that is not one of `node`'s globals, and any
 * root that resolves a `node_modules` at all. A missing MODULE is admitted only
 * in two known-good forms: a Node built-in (`node:crypto`, `fs/promises`), or a
 * package some `package.json` on the file's walk-up DECLARES. Every other
 * specifier stays blocking without being named: a relative or absolute path, a
 * `#` import, and every tsconfig `paths`/`baseUrl` alias (`@/x`, `@app/x`,
 * `~/x`, `src/x`), because no manifest declares them (#4532 round 5: the
 * enumerated form this replaced refused the spellings it listed and demoted
 * every alias it did not, two rounds running). The cost is named: an
 * undeclared or misspelled import stays blocking in an uninstalled worktree,
 * which is the truth, since installing would not fix it.
 *
 * The one "we do not know" path changes nothing: an unreadable directory in the
 * walk-up, an absent, unreadable or malformed `package.json`, a message the
 * admitted parse cannot read, or a diagnostic whose producer cannot be named
 * leaves the finding at its published severity. An unanswered question is not
 * a verdict (AGENTS shape 10).
 */

import * as fs from "node:fs";
import { isBuiltin } from "node:module";
import * as path from "node:path";
import { BoundedFifoMap } from "../bounded-cache.js";
import { readProjectJson } from "../json-cache-read.js";
import { resolverProjectFileSignature } from "../review-graph/resolver-project-files.js";
import { governingExtends } from "../review-graph/tsconfig-paths.js";
import { noteWorkspaceDependenciesChanged } from "./workspace-diagnostics-session.js";
import type { LSPDiagnostic } from "./client.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import { logLatency } from "../latency-logger.js";
import {
	decodeFileUri,
	normalizeMapKey,
	realpathOrResolve,
	walkUpDirs,
} from "../path-utils.js";

/**
 * The stable, greppable half of the label. A finding that survives at reduced
 * authority says so in its own text, so no downstream renderer has to be taught
 * about the demotion separately (the same contract `INFERRED_PROJECT_MARKER`
 * carries).
 */
export const ENVIRONMENT_GAP_MARKER =
	"no dependency install resolved for this workspace";

/** The full label appended to a demoted diagnostic's message. */
export const ENVIRONMENT_GAP_NOTICE = `[${ENVIRONMENT_GAP_MARKER}; install the project's dependencies (npm ci, pnpm install, …) and the server picks them up on its next restart]`;

/**
 * `source` values the classic typescript-language-server stamps on its own
 * diagnostics. Auxiliary servers sharing the same result (opengrep, typos,
 * zizmor, ast-grep) carry their own source and are NOT affected by a tsconfig
 * or install gap, so they keep their severity.
 */
const TYPESCRIPT_DIAGNOSTIC_SOURCES = new Set(["typescript", "ts", "tsserver"]);

/**
 * Whether a diagnostic came from the TypeScript server. Both demotions in
 * `demoteLanguageServerRows` (`inferred-project.ts`) refuse every other
 * producer's findings through this one predicate.
 */
export function isTypeScriptSourcedDiagnostic(d: LSPDiagnostic): boolean {
	return TYPESCRIPT_DIAGNOSTIC_SOURCES.has((d.source ?? "").toLowerCase());
}

/** The registered id of the server whose ambient declarations are at stake. */
const TYPESCRIPT_SERVER_ID = "typescript";

/** Walk-up levels one environment question may stat (fail closed past it). */
export const ENV_NODE_MODULES_WALK_MAX_LEVELS = 32;

/**
 * `node`'s own global declarations, all of which live in `@types/node`. A
 * missing name is only an environment gap when it is one of these; every other
 * name is a real reference error. Kept as one closed list rather than a regex
 * so an unlisted spelling stays blocking.
 */
export const NODE_GLOBALS: ReadonlySet<string> = new Set([
	"process",
	"Buffer",
	"require",
	"module",
	"exports",
	"__dirname",
	"__filename",
	"global",
	"setTimeout",
	"clearTimeout",
	"setInterval",
	"clearInterval",
	"setImmediate",
	"clearImmediate",
	"queueMicrotask",
	"structuredClone",
	"URL",
	"URLSearchParams",
	"TextEncoder",
	"TextDecoder",
	"AbortController",
	"AbortSignal",
	"fetch",
	"performance",
]);

/** `Cannot find module '<specifier>' or its corresponding type declarations.` */
const MISSING_MODULE = /^Cannot find module '([^']+)'/;
/** `Cannot find namespace '<name>'.` */
const MISSING_NAMESPACE = /^Cannot find namespace '([^']+)'/;
/** `Cannot find name '<name>'.` */
const MISSING_NAME = /^Cannot find name '([^']+)'/;

/** The namespace `@types/node` declares and nothing else in a TS project does. */
const NODE_NAMESPACE = "NodeJS";

/**
 * Codes this gate can demote at all; every other code stays blocking.
 *
 * 2580/2591 are TypeScript's own "do you need to install type definitions for
 * node?" forms of 2304 for the main Node globals (`process`, `require`,
 * `Buffer`, `module`): the checker reports those four with 2580, or 2591 when
 * `compilerOptions.types` is set, never with 2304 (#4532 round 3, CodeRabbit).
 */
const ENVIRONMENT_GAP_CODES = new Set([2307, 2503, 2304, 2580, 2591]);

/** The codes whose message is `Cannot find name '<name>'.` */
type MissingNameCode = 2304 | 2580 | 2591;

/** The manifest fields whose names a dependency install provides. */
const DECLARING_FIELDS = [
	"dependencies",
	"devDependencies",
	"peerDependencies",
	"optionalDependencies",
] as const;

/**
 * The package a module specifier names: `@scope/name` for a scoped one, its
 * first segment otherwise. A project path yields a name no manifest declares
 * (`.`, an empty segment, `#internal`, `~`, `src`), so it needs no case of its
 * own; `@/x` (an empty scope) yields none at all.
 */
function packageNameOf(specifier: string): string | undefined {
	if (specifier.startsWith("@")) return /^@[^/]+\/[^/]+/.exec(specifier)?.[0];
	return specifier.split("/")[0];
}

/**
 * A package-name spelling: an optional `@scope/` and a name, neither empty nor
 * led by `.` or `_`, over npm's URL-safe characters. Capitals stay admitted
 * for legacy names (`JSONStream`), and `~` for yarn's `"~": "link:./src"`.
 * Everything else (`""`, `"."`, `"C:"`, an empty `@types/` stem) is a key no
 * install creates, and admitting it would demote a project path.
 */
const PACKAGE_NAME = /^(?:@[A-Za-z0-9~-][\w.~-]*\/)?[A-Za-z0-9~-][\w.~-]*$/;

function admitPackageName(names: Set<string>, name: string): void {
	if (PACKAGE_NAME.test(name)) names.add(name);
}

/**
 * Every package name declared by a `package.json` at or above `startDir`, over
 * the same bounded walk the install lookup uses: an install at any level
 * resolves upward, so a name an ancestor manifest declares (a monorepo root's
 * hoisted devDependency) is one the install would provide. A declared
 * `@types/foo` also declares `foo`, and `@types/scope__bar` declares
 * `@scope/bar`: the types package is what an absent install leaves missing.
 */
function declaredPackageNames(startDir: string): Set<string> {
	const names = new Set<string>();
	for (const dir of walkUpDirs(startDir, {
		maxDepth: ENV_NODE_MODULES_WALK_MAX_LEVELS,
	})) {
		try {
			const read = readProjectJson<
				Record<string, Record<string, unknown> | null | undefined>
			>(path.join(dir, "package.json"));
			if (read.kind !== "ok") continue;
			const manifest = read.value;
			for (const field of DECLARING_FIELDS) {
				const declared = manifest[field];
				// A field declares names only as an object; an array or a string
				// would hand its index keys in as names.
				if (typeof declared !== "object" || declared === null) continue;
				if (Array.isArray(declared)) continue;
				for (const name of Object.keys(declared)) {
					admitPackageName(names, name);
					if (!name.startsWith("@types/")) continue;
					const stem = name.slice("@types/".length);
					admitPackageName(
						names,
						stem.includes("__") ? `@${stem.replace("__", "/")}` : stem,
					);
				}
			}
		} catch {
			// none: an absent, unreadable or malformed manifest declares nothing,
			// so a specifier only it could have admitted stays blocking (fail
			// closed). The demotion's own record is `lsp-environment-gap-demoted`.
		}
	}
	return names;
}

/** What `environmentGapKind` admits: the code, and a missing module's specifier. */
interface EnvironmentGapCandidate {
	code: 2307 | 2503 | MissingNameCode;
	/** TS2307 only: the specifier, admitted later against the root's manifests. */
	specifier?: string;
}

/**
 * Whether this diagnostic has an environment gap's (code, operand) shape.
 * Returns what it admitted, `undefined` otherwise, so the caller records what
 * fired rather than re-deriving it. A TS2307 is only a CANDIDATE here: its
 * specifier is admitted against the root's manifests once the install lookup
 * has answered (see `demoteEnvironmentGapDiagnostics`).
 */
export function environmentGapKind(
	diagnostic: LSPDiagnostic,
): EnvironmentGapCandidate | undefined {
	if (diagnostic.severity !== 1) return undefined;
	if (!isTypeScriptSourcedDiagnostic(diagnostic)) return undefined;
	if (
		diagnostic.serverId !== undefined &&
		diagnostic.serverId !== TYPESCRIPT_SERVER_ID
	)
		return undefined;
	const code = Number(diagnostic.code);
	if (!ENVIRONMENT_GAP_CODES.has(code)) return undefined;
	const message = diagnostic.message.trim();
	if (code === 2307) {
		const specifier = MISSING_MODULE.exec(message)?.[1];
		return specifier === undefined ? undefined : { code, specifier };
	}
	if (code === 2503) {
		return MISSING_NAMESPACE.exec(message)?.[1] === NODE_NAMESPACE
			? { code }
			: undefined;
	}
	const name = MISSING_NAME.exec(message)?.[1];
	return name !== undefined && NODE_GLOBALS.has(name)
		? { code: code as MissingNameCode }
		: undefined;
}

/**
 * Whether some directory at or above `startDir` holds a `node_modules` entry.
 *
 * The walk starts at the file's own directory and continues ABOVE the client
 * root, because `node` and tsserver both resolve upward past it: an install one
 * level above the server's root still resolves the file's imports, so demoting
 * there would hide a real blocker. A symlink that does not resolve stats as
 * absent, which is the reported case — the worktree's `node_modules` was
 * dangling or missing, and a dangling link is no install.
 *
 * Fail-closed direction: a directory that cannot be statted for a reason other
 * than absence (permissions, I/O) answers "resolvable", so the finding keeps its
 * published severity.
 */
export function hasResolvableNodeModules(
	startDir: string,
	stat: (candidate: string) => fs.Stats = (candidate) => fs.statSync(candidate),
): boolean {
	return lookUpward(startDir, "node_modules", stat) !== undefined;
}

/**
 * The first `relative` entry at or above `startDir`; `true` when the walk
 * cannot tell, `undefined` when it is certainly absent.
 */
function lookUpward(
	startDir: string,
	relative: string,
	stat: (candidate: string) => fs.Stats,
	spelling = false,
): string | true | undefined {
	let last: string | undefined;
	for (const dir of walkUpDirs(startDir, {
		maxDepth: ENV_NODE_MODULES_WALK_MAX_LEVELS,
		spelling,
	})) {
		last = dir;
		try {
			const found = path.join(dir, relative);
			stat(found);
			return found;
		} catch (err) {
			// none: this catch answers the walk's own question (absent vs
			// unreadable) instead of swallowing a failure — an unreadable ancestor
			// returns true, so the finding keeps its published severity. The
			// demotion's own record is `lsp-environment-gap-demoted`.
			// Unreadable is not absent: keep the finding blocking. Only ENOENT is
			// absence; ENOTDIR (a walk level that is not a directory) is a path no
			// diagnostic names, so it gets the unanswered verdict too (#4532 r5).
			if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
				return true;
			}
		}
	}
	// The filesystem root ends the walk with the answer "absent". The cap is a
	// depth bound, not a verdict: an unbounded ancestry could still hold an
	// install, so past it the question is unanswered and the finding stays
	// blocking.
	return last === undefined || path.dirname(last) !== last ? true : undefined;
}

/**
 * #6865: the codes that the TypeScript default options produce, each with the
 * options that cause it. Each one was measured with typescript-language-server
 * 5.3.0 and TypeScript 5.9.3: present with the `extends` package absent, gone
 * with it installed. A project that sets one of the options itself owns the
 * error. TS2307 is admitted apart, only for the missing package's own modules.
 */
const DEFAULT_OPTION_CODES: ReadonlyMap<number, readonly string[]> = new Map([
	[1259, ["esModuleInterop", "allowSyntheticDefaultImports"]],
	[1343, ["module"]],
	[1378, ["module", "target"]],
	[1432, ["module", "target"]],
	[2550, ["target", "lib"]],
	[2583, ["target", "lib"]],
	[2585, ["target", "lib"]],
	[2732, ["resolveJsonModule"]],
	[2737, ["target"]],
	[5097, ["allowImportingTsExtensions"]],
	[17004, ["jsx"]],
	[18028, ["target"]],
]);

/** Config path to the one file whose rows state the whole cause this session. */
const causeCarriers = new BoundedFifoMap<string, string>(64);

/** Servers proven on the real binary to answer on default options (#6865). */
const EXTENDS_GAP_SERVERS: ReadonlySet<string> = Object.freeze(
	new Set([TYPESCRIPT_SERVER_ID, "svelte"]),
);

function isTypeScriptServerError(d: LSPDiagnostic): boolean {
	return (
		d.severity === 1 &&
		isTypeScriptSourcedDiagnostic(d) &&
		(d.serverId === undefined || EXTENDS_GAP_SERVERS.has(d.serverId))
	);
}

/** What a server held when it gave an answer; `restart`: it cannot reload. */
type Governing = NonNullable<ReturnType<typeof governingExtends>>;
type HeldGap = NonNullable<Governing["gap"]> & { restart?: boolean };
/**
 * A symbol: it follows a copied row, and never reaches the wire or the disk.
 * Null: the answer was judged, and nothing was missing.
 */
const EXTENDS_GAP = Symbol("extendsGap");
type HeldDiagnostic = LSPDiagnostic & { [EXTENDS_GAP]?: HeldGap | null };

/**
 * #6865: which `extends` breaks one server instance has answered under. Its
 * answers stay labelled after the target is back, until the server accepts one
 * `reloadProjects`; what it answers after that is unlabelled.
 */
export class ServerExtendsGaps {
	private readonly held = new BoundedFifoMap<string, HeldGap>(64);
	private reloading = false;

	constructor(
		private readonly host: {
			readonly serverId: string;
			uri(filePath: string, normalizedPath: string): string;
			canReloadProjects(): boolean;
			reloadProjects(): Promise<boolean>;
		},
	) {}

	/** Mark one answer, before it is stored. */
	note(filePath: string, diagnostics: HeldDiagnostic[]): void {
		if (!EXTENDS_GAP_SERVERS.has(this.host.serverId)) return;
		if (!diagnostics.length && !this.held.size) return;
		// The address as opened: it decides which config the server finds.
		const uri = this.host.uri(filePath, normalizeMapKey(filePath));
		const config = governingExtends(
			decodeFileUri(uri) ?? filePath,
			installedPackage,
		);
		if (config?.gap) {
			const restart = !this.host.canReloadProjects();
			this.held.set(config.configPath, { ...config.gap, restart });
		}
		const gap = config && this.held.get(config.configPath);
		// The server reads an edited config itself, so its old gap is over.
		const edited = [...(gap?.loaded ?? [])].some(
			([file, signature]) => resolverProjectFileSignature(file) !== signature,
		);
		for (const diagnostic of diagnostics)
			diagnostic[EXTENDS_GAP] = (!edited && gap) || null;
		if (gap && !config.gap && !gap.restart)
			void this.reload(config.configPath, gap);
	}

	private async reload(configPath: string, gap: HeldGap): Promise<void> {
		if (this.reloading) return;
		this.reloading = true;
		const ok = await this.host.reloadProjects().catch(() => {
			// none: a failure keeps the label and asks for a restart, as a refusal does.
			return false;
		});
		this.reloading = false;
		if (!ok) {
			gap.restart = true;
			return;
		}
		// A target that went missing again during the reload has its own record.
		if (this.held.get(configPath) === gap) this.held.delete(configPath);
		// The server republishes nothing itself: refuse the cached answers.
		noteWorkspaceDependenciesChanged();
	}
}

/** Present as `node_modules/<name>` above the spelled path; PnP has no such tree. */
function installedPackage(
	fromDir: string,
	packageName: string,
): string | true | undefined {
	const stat = (candidate: string) => fs.statSync(candidate);
	return lookUpward(fromDir, ".pnp.cjs", stat, true) === undefined
		? lookUpward(fromDir, path.join("node_modules", packageName), stat, true)
		: true;
}

/**
 * #6865: a config whose `extends` does not load leaves TypeScript on default
 * options. Demote the rows those defaults produce, and name the cause: once per
 * config per session, on one file's rows (a replay of that file says it again).
 */
function demoteUnloadedExtendsDiagnostics(
	diagnostics: LSPDiagnostic[],
	filePath: string,
): LSPDiagnostic[] {
	if (!diagnostics.some(isTypeScriptServerError)) return diagnostics;
	const judged = diagnostics
		.map((d: HeldDiagnostic) => d[EXTENDS_GAP])
		.find((held) => held !== undefined);
	const gap: HeldGap | null | undefined =
		judged === undefined
			? governingExtends(filePath, installedPackage)?.gap
			: judged;
	if (!gap) return diagnostics;
	const { configPath, target, packageName, restart } = gap;
	const named = `${configPath} extends "${target}", which ${packageName ? "is not installed: install it" : "does not exist: restore or generate it"}${restart ? ", then restart the language server" : ""}`;
	const first = recordDegradationOnce({
		kind: "lsp-tsconfig-extends-unloaded",
		subject: configPath,
		reason: `${named}; TypeScript is on default options`,
		metadata: { filePath },
	});
	if (first) causeCarriers.set(configPath, filePath);
	const admitted = diagnostics.map((d) => {
		if (!isTypeScriptServerError(d)) return false;
		const causes = DEFAULT_OPTION_CODES.get(Number(d.code));
		if (causes) return !causes.some((name) => gap.options.has(name));
		const missing = MISSING_MODULE.exec(d.message.trim())?.[1];
		return (
			Number(d.code) === 2307 &&
			missing !== undefined &&
			packageName !== undefined &&
			packageNameOf(missing) === packageName
		);
	});
	// A row that stays blocking is the one the agent is sure to read.
	const kept = diagnostics.findIndex(
		(d, i) => !admitted[i] && isTypeScriptServerError(d),
	);
	const cause =
		causeCarriers.get(configPath) !== filePath
			? -1
			: kept < 0
				? admitted.indexOf(true)
				: kept;
	if (cause < 0 && !admitted.includes(true)) return diagnostics;
	return diagnostics.map((d, i) => {
		if (!admitted[i] && i !== cause) return d;
		const label =
			i === cause
				? `[${named}. Errors that depend on its settings may be false]`
				: `[may be false: tsconfig extends "${target}" did not load]`;
		return {
			...d,
			...(admitted[i] && { severity: 2 as const }),
			message: `${d.message} ${label}`,
		};
	});
}

export interface EnvironmentGapOptions {
	filePath: string;
	/**
	 * Test seam: the directory the walk-up starts from. Defaults to the file's
	 * own directory, which is where `node`'s own resolution starts.
	 */
	startDir?: string;
	/** Test seam: the `stat` the walk-up uses. */
	stat?: (candidate: string) => fs.Stats;
}

/**
 * Pure transform: demote every admitted environment gap to a warning and append
 * the label. Warnings, hints, auxiliary-sourced findings and every refused form
 * are returned untouched.
 *
 * Returns the SAME array reference when nothing changed, so callers can cheaply
 * skip rebuilding their result objects (the contract
 * `demoteInferredProjectDiagnostics` already follows).
 */
export function demoteEnvironmentGapDiagnostics(
	published: LSPDiagnostic[],
	options: EnvironmentGapOptions,
): LSPDiagnostic[] {
	const diagnostics = demoteUnloadedExtendsDiagnostics(
		published,
		options.filePath,
	);
	const candidates = new Map<LSPDiagnostic, EnvironmentGapCandidate>();
	for (const diagnostic of diagnostics) {
		const kind = environmentGapKind(diagnostic);
		if (kind !== undefined) candidates.set(diagnostic, kind);
	}
	if (candidates.size === 0) return diagnostics;
	// One filesystem question per file, asked only when a demotion could act.
	// Node resolves modules from the file's real directory, so a file reached
	// through a link looks for `node_modules` where its target lives.
	const startDir =
		options.startDir ?? path.dirname(realpathOrResolve(options.filePath));
	if (hasResolvableNodeModules(startDir, options.stat)) return diagnostics;
	// A missing module is an install gap only in the two known-good forms; the
	// manifests are read once, and only when a non-built-in candidate asks.
	let declared: Set<string> | undefined;
	const admitted = new Map<LSPDiagnostic, EnvironmentGapCandidate["code"]>();
	for (const [diagnostic, { code, specifier }] of candidates) {
		if (specifier !== undefined && !isBuiltin(specifier)) {
			declared ??= declaredPackageNames(startDir);
			const name = packageNameOf(specifier);
			if (name === undefined || !declared.has(name)) continue;
		}
		admitted.set(diagnostic, code);
	}
	if (admitted.size === 0) return diagnostics;
	const startedAt = Date.now();
	const counts = new Map<number, number>();
	const demoted = diagnostics.map((diagnostic) => {
		const kind = admitted.get(diagnostic);
		if (kind === undefined) return diagnostic;
		counts.set(kind, (counts.get(kind) ?? 0) + 1);
		return {
			...diagnostic,
			severity: 2 as const,
			message: `${diagnostic.message} ${ENVIRONMENT_GAP_NOTICE}`,
		};
	});
	for (const [code, count] of counts) {
		// One record per admitted code per session: the count carries the repeat,
		// as every bounded degradation does.
		incrementDegradationCount({
			kind: "lsp-environment-gap-demoted",
			subject: String(code),
			reason: `TS${code} from a root with no resolvable node_modules: the finding keeps its line and loses blocking authority while the dependencies are absent`,
			metadata: { code, count, filePath: options.filePath },
		});
	}
	logLatency({
		type: "phase",
		phase: "lsp_environment_gap_demote",
		filePath: options.filePath,
		durationMs: Date.now() - startedAt,
		metadata: {
			demoted: demoted.length - (diagnostics.length - admitted.size),
			considered: diagnostics.length,
			codes: [...counts.keys()].sort((a, b) => a - b).join(","),
		},
	});
	return demoted;
}
