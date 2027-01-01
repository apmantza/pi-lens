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
 *
 * #6865 adds the second config gap. A `tsconfig.json` can take its settings
 * from a package (`"extends": "@scope/pkg/tsconfig.base.json"`); when that
 * package is not installed the server falls back to its default compiler
 * options and reports follow-on errors on correct code. The gate reads the
 * governing config with the shared JSONC reader, resolves its `extends` chain
 * through `node_modules`, names the config, the file it could not load and the
 * remedy once, and demotes only the closed list of error codes that list was
 * measured to cause (`TSCONFIG_EXTENDS_GAP_CODES`). A real error — including
 * "Cannot find module" for an undeclared package — keeps blocking. The missing
 * verdict is remembered after the package is installed so the label stays on
 * the running server's stale errors until a fresh tsconfig-reading server
 * starts.
 */

import * as fs from "node:fs";
import { isBuiltin } from "node:module";
import * as path from "node:path";
import { BoundedFifoMap } from "../bounded-cache.js";
import { readProjectJson } from "../json-cache-read.js";
import type { LSPDiagnostic } from "./client.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import { logLatency } from "../latency-logger.js";
import {
	isUnderDir,
	normalizeMapKey,
	realpathOrResolve,
	toPosix,
	walkUpDirs,
} from "../path-utils.js";
import { parseJsonc } from "../review-graph/tsconfig-paths.js";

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
 * The stable, greppable half of the missing-tsconfig-extends label (#6865).
 * A tsconfig can inherit its compiler settings from a package that is not
 * installed; the server then falls back to its defaults and reports errors on
 * correct code. The label names the config, the file it could not load and the
 * remedy, and the finding keeps its line at warning authority.
 */
export const TSCONFIG_EXTENDS_GAP_MARKER =
	"tsconfig extends a config file that could not be loaded";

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

/**
 * The registered ids of the servers whose checker reads the project's
 * tsconfig. Svelte joins TypeScript because the real server was measured
 * producing the same false errors (#6865 round 1). Vue and Astro are named
 * here as unproven and stay out until a run with the real server proves them,
 * so their diagnostic stays blocking.
 */
const TSCONFIG_READING_SERVER_IDS: ReadonlySet<string> = new Set([
	"typescript",
	"svelte",
]);

/** The owner key for a legacy TypeScript row that carries no serverId. */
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

/**
 * The closed list of follow-on error codes a tsconfig that could not load an
 * extended config causes when the server falls back to its default settings
 * (#6865). Each code was proven by running the TypeScript checker with the
 * package absent and present: TS5097 (`allowImportingTsExtensions`), TS1259
 * (`esModuleInterop`), TS1343 (`module` / `import.meta`), TS17004 (`jsx`) and
 * TS2732 (`resolveJsonModule`). TS2307 is deliberately NOT here: a real
 * "Cannot find module" for an undeclared package stays blocking. Everything
 * outside this list keeps its published severity.
 */
export const TSCONFIG_EXTENDS_GAP_CODES: ReadonlySet<number> = new Set([
	1259, 1343, 2732, 5097, 17004,
]);

/** Config file names TypeScript reads for a project, in its lookup order. */
const TSCONFIG_FILE = "tsconfig.json";
const JSCONFIG_FILE = "jsconfig.json";
const TSCONFIG_NAMES = [TSCONFIG_FILE, JSCONFIG_FILE] as const;
const TSCONFIG_ONLY_NAMES = [TSCONFIG_FILE] as const;
/** Extensions whose compiler project is governed only by tsconfig.json. */
const TS_FAMILY_EXTENSIONS: ReadonlySet<string> = new Set([
	".ts",
	".tsx",
	".mts",
	".cts",
]);

/** Maximum remembered missing-extends verdicts kept until server restart. */
const MAX_TSCONFIG_EXTENDS_GAPS = 64;

/**
 * A tsconfig `extends` entry that could not be loaded. `resolvedSinceGap` is
 * true after the missing package is installed while the running server has not
 * reloaded its project yet: the label stays until the client is retired, so
 * the server's stale default-settings errors never turn back into blockers.
 */
export interface TsconfigExtendsGap {
	configPath: string;
	extendsValue: string;
	packageName?: string;
	resolvedSinceGap?: boolean;
}

const tsconfigExtendsGaps = new BoundedFifoMap<string, TsconfigExtendsGap>(
	MAX_TSCONFIG_EXTENDS_GAPS,
);

function tsconfigGapKey(
	serverId: string,
	configPath: string,
	extendsValue: string,
): string {
	return `${serverId}\0${normalizeMapKey(configPath)}\0${extendsValue}`;
}

/** Reset the process-held missing-extends history on real LSP teardown. */
export function resetEnvironmentGapState(): void {
	tsconfigExtendsGaps.clear();
}

/**
 * Drop every remembered gap owned by a tsconfig-reading server when a new
 * client generation of that server starts (#6865). Ownership is by serverId,
 * not by root: a monorepo config outside the client's root still belongs to the
 * server that read it, and another server's gaps (Svelte's vs TypeScript's)
 * survive this server's reload. A server outside the closed list changes
 * nothing. The root parameter is kept for the spawn-seam signature.
 */
export function clearEnvironmentGapStateForServerStart(
	serverId: string,
	_root: string,
): void {
	if (!TSCONFIG_READING_SERVER_IDS.has(serverId)) return;
	if (tsconfigExtendsGaps.size === 0) return;
	const prefix = `${serverId}\0`;
	for (const [key] of tsconfigExtendsGaps.entriesArray()) {
		if (key.startsWith(prefix)) tsconfigExtendsGaps.delete(key);
	}
}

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

type StatKind = "file" | "dir" | "none" | "unknown";

/** Stat one candidate, answering absence and unreadability differently. */
function statKind(candidate: string): StatKind {
	try {
		const stat = fs.statSync(candidate);
		if (stat.isFile()) return "file";
		if (stat.isDirectory()) return "dir";
		return "none";
	} catch (err) {
		// none: ENOENT/ENOTDIR maps to "none"; other failures return "unknown" so unreadable configs are not treated as missing.
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		return code === "ENOENT" || code === "ENOTDIR" ? "none" : "unknown";
	}
}

type ConfigRead =
	| { kind: "ok"; value: Record<string, unknown> }
	| { kind: "missing" }
	| { kind: "unknown" };

/** Read one JSONC config object, fail-closed on anything but a clean parse. */
function readConfigObject(configPath: string): ConfigRead {
	const read = readProjectJson<unknown>(configPath, parseJsonc);
	if (read.kind === "missing") return { kind: "missing" };
	if (read.kind !== "ok") return { kind: "unknown" };
	const value = read.value;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { kind: "unknown" };
	}
	return { kind: "ok", value: value as Record<string, unknown> };
}

/**
 * The `extends` entries of a tsconfig, or `undefined` when the field is a
 * shape the gate refuses. An absent field is `[]` (no gap to report).
 */
function tsconfigExtendsValues(
	value: Record<string, unknown>,
): string[] | undefined {
	const raw = value.extends;
	if (raw === undefined) return [];
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		return trimmed.length > 0 && !trimmed.includes("\0")
			? [trimmed]
			: undefined;
	}
	if (!Array.isArray(raw)) return undefined;
	const values: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string") return undefined;
		const trimmed = entry.trim();
		if (trimmed.length === 0 || trimmed.includes("\0")) return undefined;
		values.push(trimmed);
	}
	return values;
}

/**
 * The nearest governing config, bounded like the install walk. A TS-family
 * file is governed only by tsconfig.json, so a nearer jsconfig.json can never
 * mask an ancestor tsconfig.json (or lend it a gap it does not own); JS-family
 * files accept either name in the directory's lookup order.
 */
function readNearestTsconfig(
	startDir: string,
	filePath: string,
): { configPath: string; value: Record<string, unknown> } | undefined {
	const names = TS_FAMILY_EXTENSIONS.has(path.extname(filePath).toLowerCase())
		? TSCONFIG_ONLY_NAMES
		: TSCONFIG_NAMES;
	for (const dir of walkUpDirs(startDir, {
		maxDepth: ENV_NODE_MODULES_WALK_MAX_LEVELS,
	})) {
		for (const name of names) {
			const configPath = path.join(dir, name);
			const read = readConfigObject(configPath);
			if (read.kind === "missing") continue;
			if (read.kind === "unknown") return undefined;
			return { configPath, value: read.value };
		}
	}
	return undefined;
}

function isRelativeExtends(value: string): boolean {
	return value.startsWith(".") || path.isAbsolute(value);
}

function parsePackageSpecifier(
	value: string,
): { name: string; subpath: string } | undefined {
	const segments = toPosix(value).split("/");
	const scoped = value.startsWith("@");
	if (scoped && segments.length < 2) return undefined;
	const name = scoped ? `${segments[0]}/${segments[1]}` : segments[0];
	if (name === undefined || name.length === 0) return undefined;
	const rest = scoped ? segments.slice(2) : segments.slice(1);
	if (
		rest.some(
			(segment) => segment === "" || segment === "." || segment === "..",
		)
	)
		return undefined;
	return { name, subpath: rest.join("/") };
}

type ExtendsResolution =
	| { kind: "ok"; configPath: string }
	| { kind: "missing"; packageName?: string }
	| { kind: "unknown" };

function resolveRelativeConfig(
	fromConfigPath: string,
	value: string,
): ExtendsResolution {
	const base = path.isAbsolute(value)
		? value
		: path.join(path.dirname(fromConfigPath), value);
	const candidates = base.toLowerCase().endsWith(".json")
		? [base]
		: [base, `${base}.json`];
	for (const candidate of candidates) {
		const kind = statKind(candidate);
		if (kind === "file") return { kind: "ok", configPath: candidate };
		if (kind === "unknown") return { kind: "unknown" };
	}
	return { kind: "missing" };
}

/** Resolve a package `extends` through the node_modules chain above the config. */
function resolvePackageConfig(
	fromConfigPath: string,
	value: string,
): ExtendsResolution {
	const parsed = parsePackageSpecifier(value);
	if (parsed === undefined) return { kind: "missing" };
	for (const dir of walkUpDirs(path.dirname(fromConfigPath), {
		maxDepth: ENV_NODE_MODULES_WALK_MAX_LEVELS,
	})) {
		const pkgRoot = path.join(dir, "node_modules", ...parsed.name.split("/"));
		const rootKind = statKind(pkgRoot);
		if (rootKind === "none") continue;
		if (rootKind === "unknown") return { kind: "unknown" };
		if (rootKind !== "dir") continue;
		let base: string;
		if (parsed.subpath.length > 0) {
			base = path.join(pkgRoot, ...parsed.subpath.split("/"));
		} else {
			const manifest = readConfigObject(path.join(pkgRoot, "package.json"));
			if (manifest.kind === "unknown") return { kind: "unknown" };
			const configured =
				manifest.kind === "ok" && typeof manifest.value.tsconfig === "string"
					? manifest.value.tsconfig.trim()
					: "";
			base =
				configured.length > 0
					? path.isAbsolute(configured)
						? configured
						: path.join(pkgRoot, configured)
					: path.join(pkgRoot, "tsconfig.json");
		}
		if (!isUnderDir(base, pkgRoot)) return { kind: "unknown" };
		const candidates = base.toLowerCase().endsWith(".json")
			? [base]
			: [base, `${base}.json`, path.join(base, "tsconfig.json")];
		for (const candidate of candidates) {
			const kind = statKind(candidate);
			if (kind === "file") return { kind: "ok", configPath: candidate };
			if (kind === "unknown") return { kind: "unknown" };
		}
	}
	return { kind: "missing", packageName: parsed.name };
}

function resolveExtendsTarget(
	fromConfigPath: string,
	value: string,
): ExtendsResolution {
	return isRelativeExtends(value)
		? resolveRelativeConfig(fromConfigPath, value)
		: resolvePackageConfig(fromConfigPath, value);
}

const MAX_TSCONFIG_EXTENDS_DEPTH = 16;

/**
 * Walk one config's `extends` chain and return the first entry that cannot be
 * loaded. A target remembered missing before but resolving now returns the
 * remembered gap with `resolvedSinceGap: true` until a client restart clears
 * the history. Unreadable or malformed inputs answer `unknown` (fail closed,
 * no demotion).
 */
function searchExtendsGaps(
	serverId: string,
	configPath: string,
	value: Record<string, unknown>,
	visited: Set<string>,
	depth: number,
): TsconfigExtendsGap | "unknown" | undefined {
	if (depth > MAX_TSCONFIG_EXTENDS_DEPTH) return "unknown";
	const configKey = normalizeMapKey(configPath);
	if (visited.has(configKey)) return undefined;
	visited.add(configKey);
	const extendsValues = tsconfigExtendsValues(value);
	if (extendsValues === undefined) return "unknown";
	for (const extendsValue of extendsValues) {
		const key = tsconfigGapKey(serverId, configPath, extendsValue);
		const remembered = tsconfigExtendsGaps.get(key);
		const resolved = resolveExtendsTarget(configPath, extendsValue);
		if (resolved.kind === "unknown") return "unknown";
		if (resolved.kind === "missing") {
			const gap: TsconfigExtendsGap = {
				configPath,
				extendsValue,
				...(resolved.packageName !== undefined && {
					packageName: resolved.packageName,
				}),
			};
			tsconfigExtendsGaps.set(key, gap);
			return gap;
		}
		if (remembered !== undefined) {
			// Installed while the server is still running: the server keeps
			// publishing errors from its default-settings fallback until restart.
			return { ...remembered, resolvedSinceGap: true };
		}
		const base = readConfigObject(resolved.configPath);
		if (base.kind === "missing") {
			const packageName = isRelativeExtends(extendsValue)
				? undefined
				: parsePackageSpecifier(extendsValue)?.name;
			const gap: TsconfigExtendsGap = {
				configPath,
				extendsValue,
				...(packageName !== undefined && { packageName }),
			};
			tsconfigExtendsGaps.set(key, gap);
			return gap;
		}
		if (base.kind === "unknown") return "unknown";
		const nested = searchExtendsGaps(
			serverId,
			resolved.configPath,
			base.value,
			visited,
			depth + 1,
		);
		if (nested !== undefined) return nested;
	}
	return undefined;
}

/**
 * The governing tsconfig's missing `extends` target, if any, for the server
 * that produced the diagnostic. Returns `undefined` when there is no config,
 * no missing entry, the server does not read tsconfig, or the filesystem
 * answer is unknown (fail closed).
 */
export function findTsconfigExtendsGap(
	startDir: string,
	filePath: string,
	serverId: string,
): TsconfigExtendsGap | undefined {
	if (!TSCONFIG_READING_SERVER_IDS.has(serverId)) return undefined;
	const nearest = readNearestTsconfig(startDir, filePath);
	if (nearest === undefined) return undefined;
	const found = searchExtendsGaps(
		serverId,
		nearest.configPath,
		nearest.value,
		new Set(),
		0,
	);
	return found === "unknown" ? undefined : found;
}

function tsconfigExtendsGapRemedy(gap: TsconfigExtendsGap): string {
	const packageRemedy =
		gap.packageName !== undefined || !isRelativeExtends(gap.extendsValue)
			? "install the package that provides it (npm install)"
			: `restore ${gap.extendsValue}`;
	const base = `${packageRemedy} or fix "extends" in ${gap.configPath}`;
	return gap.resolvedSinceGap
		? `${base}; the running server still reports errors from the old default settings, so restart the language server`
		: base;
}

/** The label appended to a diagnostic caused by an unloaded tsconfig `extends`. */
export function tsconfigExtendsGapNotice(gap: TsconfigExtendsGap): string {
	return `[${TSCONFIG_EXTENDS_GAP_MARKER}: ${gap.configPath} could not load ${gap.extendsValue}; ${tsconfigExtendsGapRemedy(gap)}]`;
}

/** What `environmentGapKind` admits: the code, owner server and module specifier. */
interface EnvironmentGapCandidate {
	code: number;
	/** Registered server that owns this diagnostic (legacy rows default to TS). */
	serverId: string;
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
		!TSCONFIG_READING_SERVER_IDS.has(diagnostic.serverId)
	)
		return undefined;
	const serverId = diagnostic.serverId ?? TYPESCRIPT_SERVER_ID;
	const code = Number(diagnostic.code);
	if (TSCONFIG_EXTENDS_GAP_CODES.has(code)) return { code, serverId };
	if (!ENVIRONMENT_GAP_CODES.has(code)) return undefined;
	const message = diagnostic.message.trim();
	if (code === 2307) {
		const specifier = MISSING_MODULE.exec(message)?.[1];
		return specifier === undefined ? undefined : { code, serverId, specifier };
	}
	if (code === 2503) {
		return MISSING_NAMESPACE.exec(message)?.[1] === NODE_NAMESPACE
			? { code, serverId }
			: undefined;
	}
	const name = MISSING_NAME.exec(message)?.[1];
	return name !== undefined && NODE_GLOBALS.has(name)
		? { code: code as MissingNameCode, serverId }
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
	let last: string | undefined;
	for (const dir of walkUpDirs(startDir, {
		maxDepth: ENV_NODE_MODULES_WALK_MAX_LEVELS,
	})) {
		last = dir;
		try {
			stat(path.join(dir, "node_modules"));
			return true;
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
	return last === undefined || path.dirname(last) !== last;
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
	diagnostics: LSPDiagnostic[],
	options: EnvironmentGapOptions,
): LSPDiagnostic[] {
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
	const hasInstall = hasResolvableNodeModules(startDir, options.stat);
	const tsconfigCandidates = [...candidates.values()].filter(({ code }) =>
		TSCONFIG_EXTENDS_GAP_CODES.has(code),
	);
	if (hasInstall && tsconfigCandidates.length === 0) return diagnostics;
	// The tsconfig question is asked once per owning server, only when a code
	// from its closed list is present; a root with an install still has a
	// config gap when the extended package is the missing piece (#6865).
	const tsconfigGaps = new Map<string, TsconfigExtendsGap | undefined>();
	for (const { serverId } of tsconfigCandidates) {
		if (tsconfigGaps.has(serverId)) continue;
		tsconfigGaps.set(
			serverId,
			findTsconfigExtendsGap(startDir, options.filePath, serverId),
		);
	}
	if (hasInstall && ![...tsconfigGaps.values()].some(Boolean)) {
		return diagnostics;
	}
	// A missing module is an install gap only in the two known-good forms; the
	// manifests are read once, and only when a non-built-in candidate asks.
	let declared: Set<string> | undefined;
	const admitted = new Map<
		LSPDiagnostic,
		{ code: number; notice: string; gap?: TsconfigExtendsGap }
	>();
	for (const [diagnostic, { code, serverId, specifier }] of candidates) {
		if (TSCONFIG_EXTENDS_GAP_CODES.has(code)) {
			const gap = tsconfigGaps.get(serverId);
			if (gap === undefined) continue;
			admitted.set(diagnostic, {
				code,
				notice: tsconfigExtendsGapNotice(gap),
				gap,
			});
			continue;
		}
		if (hasInstall) continue;
		if (specifier !== undefined && !isBuiltin(specifier)) {
			declared ??= declaredPackageNames(startDir);
			const name = packageNameOf(specifier);
			if (name === undefined || !declared.has(name)) continue;
		}
		admitted.set(diagnostic, {
			code,
			notice: ENVIRONMENT_GAP_NOTICE,
		});
	}
	if (admitted.size === 0) return diagnostics;
	const usedGaps = new Map<string, TsconfigExtendsGap>();
	for (const [diagnostic, entry] of admitted) {
		const gap = entry.gap;
		if (gap === undefined) continue;
		const serverId = candidates.get(diagnostic)?.serverId;
		if (serverId === undefined) continue;
		usedGaps.set(
			tsconfigGapKey(serverId, gap.configPath, gap.extendsValue),
			gap,
		);
	}
	for (const gap of usedGaps.values()) {
		// The gap is named once per config and missing file per session, with
		// the remedy, while every demoted row carries its short label.
		recordDegradationOnce({
			kind: "lsp-environment-gap-demoted",
			subject: `tsconfig\0${normalizeMapKey(gap.configPath)}\0${gap.extendsValue}`,
			reason: `tsconfig ${gap.configPath} could not load ${gap.extendsValue}: ${tsconfigExtendsGapRemedy(gap)}; errors that only the missing settings cause keep their line at warning authority`,
			metadata: {
				configPath: gap.configPath,
				extendsValue: gap.extendsValue,
				filePath: options.filePath,
			},
		});
	}
	const startedAt = Date.now();
	const counts = new Map<
		string,
		{ code: number; count: number; gap?: TsconfigExtendsGap }
	>();
	const demoted = diagnostics.map((diagnostic) => {
		const entry = admitted.get(diagnostic);
		if (entry === undefined) return diagnostic;
		const countKey =
			entry.gap === undefined
				? String(entry.code)
				: `${entry.code}\0${normalizeMapKey(entry.gap.configPath)}\0${entry.gap.extendsValue}`;
		const count = counts.get(countKey);
		if (count === undefined) {
			counts.set(countKey, {
				code: entry.code,
				count: 1,
				...(entry.gap !== undefined && { gap: entry.gap }),
			});
		} else {
			count.count += 1;
		}
		return {
			...diagnostic,
			severity: 2 as const,
			message: `${diagnostic.message} ${entry.notice}`,
		};
	});
	for (const { code, count, gap } of counts.values()) {
		// One record per admitted code per session: the count carries the repeat,
		// as every bounded degradation does.
		incrementDegradationCount({
			kind: "lsp-environment-gap-demoted",
			subject: String(code),
			reason:
				gap !== undefined
					? `TS${code} caused by tsconfig ${gap.configPath} that could not load ${gap.extendsValue}: the finding keeps its line and loses blocking authority while the server reads its default settings`
					: `TS${code} from a root with no resolvable node_modules: the finding keeps its line and loses blocking authority while the dependencies are absent`,
			metadata: {
				code,
				count,
				filePath: options.filePath,
				...(gap !== undefined && {
					configPath: gap.configPath,
					extendsValue: gap.extendsValue,
				}),
			},
		});
	}
	const firstGap = usedGaps.values().next().value;
	logLatency({
		type: "phase",
		phase: "lsp_environment_gap_demote",
		filePath: options.filePath,
		durationMs: Date.now() - startedAt,
		metadata: {
			demoted: demoted.length - (diagnostics.length - admitted.size),
			considered: diagnostics.length,
			codes: [...new Set([...counts.values()].map(({ code }) => code))]
				.sort((a, b) => a - b)
				.join(","),
			...(firstGap !== undefined && {
				configPath: firstGap.configPath,
				extendsValue: firstGap.extendsValue,
			}),
		},
	});
	return demoted;
}
