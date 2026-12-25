/**
 * Effective-config introspection (#2427; the introspection addition to #2415).
 *
 * ONE query answers "why is X running / selected", which today costs log
 * forensics across `lsp/config.ts`, `language-policy.ts` and the trust state.
 * `LSPService.getCapabilitySnapshots` is the proven template: compute the
 * answer once in the engine, project it through every adapter unchanged.
 *
 * Three rules this module is built on, and none of them is negotiable at a
 * call site:
 *
 * 1. IT DECIDES NOTHING. Every answer is read back from the same production
 *    machinery the runtime uses — `resolvePiLensConfig` for the resolution,
 *    `explainServersForFile` for the LSP gates, `detectFileKind` +
 *    `getToolPlan` + `getAvailableRunners` for dispatch. A second evaluation
 *    that agreed with production today would disagree with it eventually, and
 *    an introspection surface that lies is worse than none.
 * 2. IT REPORTS NOTHING. `resolveConfig` is pure and `reportPiLensConfigRecords`
 *    is a separate, explicit step (`config-core/index.ts`) precisely so a
 *    caller decides when a user gets warned. Asking "what is my config" must
 *    not emit a deprecation notice, and must not consume the warn-once latch
 *    that the loader needs — so this module carries record CODES and counts,
 *    and never calls the reporter.
 * 3. THE REDACTED VIEW IS THE ONLY VIEW. There is no `redact: false`. Config
 *    file paths are rewritten home-relative, a custom server's argv is cut to
 *    `argv[0]`, and its environment is reduced to NAMES — the two places a
 *    secret actually lives (#2415 AC 4). The `redact` option exists only
 *    because the issue named it; it is `true` or absent, and both mean the
 *    same thing, so no future caller can spell an unredacted request.
 */

import * as os from "node:os";
import * as path from "node:path";
import { dirname } from "node:path";
import {
	compareKeys,
	type Provenance,
	provenanceFor,
	type ProvenanceViewEntry,
	provenanceView,
	type Resolved,
	type SourceTier,
} from "./config-core/provenance.js";
import {
	holdsCanonicalProjectConfig,
	LSP_NAMESPACE_KEY,
} from "./config-locations.js";
import {
	type ConfigDocumentSummary,
	type ConfigSourceDigest,
	lspSectionOf,
	type PiLensConfigResolution,
	resolveOnePiLensConfigDocument,
	resolvePiLensConfig,
	summarizeConfigResolution,
} from "./config-resolve.js";
import { getToolPlan } from "./dispatch/plan.js";
import { disabledRunnersOf } from "./dispatch/disabled-runners.js";
import {
	configuredLintForFile,
	isUnconfiguredLinter,
} from "./dispatch/language-lint.js";
import {
	getAvailableRunners,
	getRunnerPolicySkips,
} from "./dispatch/integration.js";
import type { PolicySkipReason } from "./dispatch/types.js";
import { detectFileKind } from "./file-kinds.js";
import { getGlobalPiLensDir } from "./file-utils.js";
import { type LanguageEntry, resolveLanguage } from "./language-registry.js";
import { getPiLensGlobalConfigPath } from "./lens-config.js";
import { peekPiLensProjectConfig } from "./project-lens-config.js";
import {
	customServerSpecsOf,
	disabledServerRecords,
	explainServersForFile,
	lspConfigOf,
	newLspConfigProblems,
	projectLspChoice,
	registerLSPConfig,
	type RegisteredLSPConfig,
	type ServerSelectionReason,
} from "./lsp/config.js";
// The shared path-shape-aware containment comparator (#1150/#1152 defect
// shape) — the SAME one the session-root registry
// (`clients/lsp/session-roots.ts`) gates enrollment with. A second
// hand-rolled `path.relative`/prefix check here is how the two would drift
// apart on a Windows-shaped path (AGENTS.md defect shape 2).
import { isSameOrWithin, LSP_SERVERS } from "./lsp/server.js";
import { getLspLaunchNotFound } from "./lsp/server-launch.js";
import {
	homeRelativePath,
	isUnderDir,
	realpathOrResolve,
} from "./path-utils.js";
import { resolveHostToolPath } from "./host-tool-path.js";
import { resolveToolCwd } from "./tool-cwd.js";
import { compareOrdinal } from "./string-utils.js";
import {
	configuredAutofixOf,
	type FileLanguagePolicy,
	languageConfigOf,
	LANGUAGE_DOMAINS,
	type LanguageDomain,
	type LanguageMatch,
	languagePointer,
	languagePolicyForFile,
	type LanguagePolicy,
	type ProjectChoice,
	TOOL_CHOICE_FIELD,
	yieldsToProject,
} from "./language-config.js";
import { projectFormatterChoice } from "./formatters.js";
import { projectAutofixChoice, projectLintChoice } from "./tool-policy.js";
import { LENS_TOOL_NAMES, resolveLensToolEnabled } from "./tool-config.js";

/** A tool's on/off switch as a provenance pointer (`/tools/<name>/enabled`). */
const TOOL_SWITCH_POINTER = /^\/tools\/[^/]+\/enabled$/;

export interface EffectiveConfigOptions {
	/** Workspace the resolution is performed for. Defaults to `process.cwd()`. */
	readonly cwd?: string;
	/** Add the per-file selection view for this path. */
	readonly file?: string;
	/**
	 * Accepted and ignored. Redaction is unconditional; see rule 3 in the module
	 * doc. The option exists so a caller that spells it is not an error, not so
	 * that omitting it means anything.
	 */
	readonly redact?: true;
	/** `$HOME` used for home-relative rewriting. Test seam only. */
	readonly homeDir?: string;
	readonly noTools?: string | readonly string[];
}

/**
 * One config document that contributed to the resolution.
 *
 * When a `file` is asked about AND it resolves inside `cwd`, the resolution —
 * and therefore this list — is taken at that file's own directory, so it
 * names the nested documents that decided the file half too (#2427 review
 * round 5, F-R4-1); the walk is upward and CONFINED to `cwd`, so the
 * workspace's own documents are always included too. A `file` outside `cwd`
 * is CONFINED, not answered from its own unrelated tree (#2520): it is
 * rejected (`file: { error: ... }`, see {@link effectiveConfig}) and this
 * list is taken at `cwd` itself, exactly as if no `file` had been asked
 * about at all.
 */
type EffectiveConfigDocument = ConfigDocumentSummary;

/** A custom server's definition, reduced to what cannot carry a secret. */
interface RedactedServerSpec {
	/** `argv[0]` only. */
	readonly command?: string;
	/** How many argv entries the definition carries, including `argv[0]`. */
	readonly argvCount: number;
	/** Env NAMES, sorted. Values never appear on this surface. */
	readonly envNames: readonly string[];
	/**
	 * The runner-ownership claim, as the resolved config carries it (#3968).
	 * Runner ids are not secret and do not name paths or env values: a covers
	 * value renders so `effective_config` answers "why did this runner defer"
	 * from the same view that renders the server. `command`/`args`/`env` keep
	 * their existing redaction untouched. Absent when the entry carries none;
	 * the runtime loader (`lspConfigOf`) has already dropped unknown runner-id
	 * members from the SESSION's copy, and the core's validation drops
	 * non-array values at the leaf, so this projects the resolved value's
	 * claim — a value the runtime will not act on would render only when the
	 * resolution this view was built from predates the drop (never: one
	 * resolution, two consumers).
	 */
	readonly covers?: readonly string[];
}

/**
 * What the view says about a server: the gate's reason, or `tool-not-found`
 * (#6051), a fact the launcher knows and the gate cannot: a launch this session
 * found no binary at any candidate path.
 */
export type ServerViewReason = ServerSelectionReason | "tool-not-found";

/** One server's answer for a file, with the reason and the tier that decided. */
export interface EffectiveServerDecision {
	readonly id: string;
	readonly selected: boolean;
	readonly reason: ServerViewReason;
	/**
	 * Only with `tool-not-found`: the launch paths tried, home-relative like
	 * every path here. The latest launch's record, the one `lsp_diagnostics`
	 * names; a server not yet launched this session carries none, so a missing
	 * record is not a claim that the binary exists.
	 */
	readonly tried?: readonly string[];
	/** `"auxiliary"` for cross-cutting scanners; absent for language servers. */
	readonly role?: string;
	/** The provenance of the config leaf that produced a config-made decision. */
	readonly decidedBy?: ProvenanceViewEntry;
	/** Present only for a server defined by configuration. */
	readonly spec?: RedactedServerSpec;
}

/** Why a runner did or did not make a file's dispatch plan. */
type ToolSelectionReason =
	| "selected"
	| "disabled-by-config"
	/** A linter the file's `languages.<id>.lint` policy does not list (#195). */
	| "not-configured-for-language"
	| "no-project-config"
	| PolicySkipReason
	| "not-registered-for-kind"
	| "no-dispatch-plan";

interface EffectiveToolDecision {
	readonly id: string;
	readonly selected: boolean;
	readonly reason: ToolSelectionReason;
	/**
	 * The tier and file that denied the runner (`dispatch.disabledRunners`).
	 * Present only for a `disabled-by-config` decision.
	 */
	readonly decidedBy?: ProvenanceViewEntry;
	readonly resolvedCwd: string;
}

/**
 * The `languages.<id>` policy (#195) that governs a file, when one does.
 * Absent = every domain takes the default path.
 */
export interface EffectiveLanguagePolicyView {
	/** The governing entry's language key (`typescript`, `zsh`). */
	readonly key: string;
	/** `files` (a pattern matched) or `language` (the file's language key). */
	readonly via: LanguageMatch;
	/**
	 * What decided the file's language, for a `language` match: `name`
	 * (extension or file name) or `shebang` (an extensionless script).
	 */
	readonly languageSource?: string;
	/** The resolved shell dialect and its evidence, when one decided the key. */
	readonly dialect?: { readonly dialect: string; readonly source: string };
	/**
	 * The domains the entry configures, as the runtime holds them (an
	 * `lsp.server` that names no registered language server carries
	 * `unusable: true`). A domain absent here takes the default path.
	 */
	readonly domains: Partial<Record<LanguageDomain, unknown>>;
	/**
	 * #5840: each domain whose `apply: "unconfigured"` choice stepped aside,
	 * with the project's own choice and the config file that shows it. That
	 * domain takes the default path.
	 */
	readonly yieldsTo?: Partial<Record<LanguageDomain, ProjectChoice>>;
	/**
	 * The project's own server choice that an `apply: "always"` server
	 * overrides, with the config file that shows it. The named server starts
	 * anyway, in a Deno project too (#5838 r4 F2).
	 */
	readonly overrides?: { readonly lsp: ProjectChoice };
	readonly decidedBy?: ProvenanceViewEntry;
}

/** The per-file half: language, servers, tools. */
export interface EffectiveFileView {
	/** Home-relative when the file is under `$HOME`. */
	readonly path: string;
	/** The canonical language id from `clients/language-registry.ts`. */
	readonly language?: string;
	/** The coarse dispatch kind, when `file-kinds.ts` classifies the file. */
	readonly kind?: string;
	/** The opt-in `languages.<id>` policy governing this file, if any (#195). */
	readonly languagePolicy?: EffectiveLanguagePolicyView;
	readonly servers: readonly EffectiveServerDecision[];
	readonly tools: readonly EffectiveToolDecision[];
}

/**
 * The per-file half's answer when `file` was named but does not resolve
 * inside `cwd`. `effectiveConfig` rejects rather than answers for a foreign
 * tree (#2520) — see the CONFINED note on {@link effectiveConfig}.
 */
export interface EffectiveFileViewError {
	readonly error: string;
}

/** True when a `file` half is the rejection shape, not a resolved view. */
export function isEffectiveFileViewError(
	file: EffectiveFileView | EffectiveFileViewError,
): file is EffectiveFileViewError {
	return "error" in file;
}

export interface EffectiveConfigView {
	/** Home-relative when the workspace is under `$HOME`. */
	readonly cwd: string;
	readonly documents: readonly EffectiveConfigDocument[];
	/** Read-time candidate source digests (home-relative when under `$HOME`). */
	readonly inspectedConfigSources: readonly ConfigSourceDigest[];
	/** Every resolved leaf's source. Sources only, never values. */
	readonly provenance: readonly ProvenanceViewEntry[];
	/** How many leaves each tier decided. The shape `pilens_health` embeds. */
	readonly provenanceCounts: Readonly<Record<SourceTier, number>>;
	/** The stable `PILENS_CFG_*` codes this resolution produced, with counts. */
	readonly recordCounts: Readonly<Record<string, number>>;
	readonly tools: readonly { name: string; enabled: boolean }[];
	/**
	 * Absent when no `file` was asked about. `{ error }` when one was named but
	 * lies outside `cwd` — never a view resolved against a tree unrelated to the
	 * workspace this answer is `cwd`-labelled as (#2520).
	 */
	readonly file?: EffectiveFileView | EffectiveFileViewError;
}

function countBy<T>(items: readonly T[], key: (item: T) => string) {
	const counts: Record<string, number> = {};
	for (const item of items) {
		const name = key(item);
		counts[name] = (counts[name] ?? 0) + 1;
	}
	return counts;
}

/**
 * Redact a `lsp.servers.<id>` entry.
 *
 * Deliberately NOT `redactProcessSpec`: that takes a built `ProcessSpec`, and
 * a custom server is still the pre-#2416 bare `{ command, args, env }` shape.
 * The INVARIANT is the same one and is spelled the same way — `argv[0]` and
 * env NAMES survive, everything else does not — so when #2416 replaces the
 * shape this projection is deleted rather than adapted.
 */
function redactServerSpec(entry: unknown): RedactedServerSpec | undefined {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		return undefined;
	}
	const record = entry as Record<string, unknown>;
	// The argv-array form (#5127): the head is the command token, and the
	// rest count toward `argvCount` like `args` do.
	const rawCommand: unknown = record.command;
	const commandArray = Array.isArray(rawCommand) ? rawCommand : undefined;
	const head = commandArray ? commandArray[0] : rawCommand;
	const command = typeof head === "string" ? head : undefined;
	const args = [
		...(commandArray?.slice(1) ?? []),
		...(Array.isArray(record.args) ? record.args : []),
	];
	const env =
		typeof record.env === "object" && record.env !== null
			? Object.keys(record.env as Record<string, unknown>).sort(compareOrdinal)
			: [];
	// The resolved value is validate()'s output, so a covers key present here
	// is an array; a defensive member check keeps a hand-built resolution (a
	// caller that skipped validate(), contract-citing merge.ts) from rendering
	// a non-string member as a runner id.
	const rawCovers = record.covers;
	let covers: string[] | undefined;
	if (Array.isArray(rawCovers)) {
		covers = [];
		for (const member of rawCovers as unknown[]) {
			if (typeof member === "string") covers.push(member);
		}
	}
	return {
		...(command === undefined ? {} : { command }),
		argvCount: (command === undefined ? 0 : 1) + args.length,
		envNames: env,
		...(covers === undefined || covers.length === 0 ? {} : { covers }),
	};
}

/**
 * The provenance of a SUBTREE — the entry at the pointer, else the nearest
 * ancestor's, else the lowest-sorting leaf beneath it.
 *
 * `provenanceFor` walks UP only, and that is correct for its question: a leaf
 * asks who decided it. An object node asks the opposite question. `merge()`
 * records provenance at the leaves, so `lsp.servers.<id>` — an object — has no
 * entry of its own and no ancestor with one either, and asking `provenanceFor`
 * about it answers `undefined` for a section a file demonstrably contributed.
 * Descending settles it: the entry sorts deterministically (`compareKeys`), so
 * the same config produces the same attribution on every machine.
 */
function provenanceOfSubtree(
	resolved: Resolved<Record<string, unknown>>,
	pointer: string,
): Provenance | undefined {
	const own = provenanceFor(resolved, pointer);
	if (own) return own;
	const prefix = `${pointer}/`;
	let best: Provenance | undefined;
	for (const entry of resolved.provenance.values()) {
		if (!entry.key.startsWith(prefix)) continue;
		if (!best || compareKeys(entry.key, best.key) < 0) best = entry;
	}
	return best;
}

/**
 * The provenance entry governing a pointer, projected and home-relative.
 *
 * Goes through `provenanceFor`, which walks to the nearest ancestor — and for
 * a deny union that ancestry now MATTERS (#2427 review round 2, F2).
 * `merge()` records an entry at the array's own pointer AND one per surviving
 * member, so `/lsp/disabledServers/0` and `/lsp/disabledServers`
 * deliberately give DIFFERENT answers: the array names the tier that denied
 * first, the member names the tier that contributed that member. Round 1 of
 * this PR asserted they were the same, read the array entry for every server,
 * and reported a project-tier denial as a global one. Asking about a member
 * that has no entry of its own still falls back to the array, which is the
 * walk doing its job rather than an accident.
 */
function homeRelativeWithRealFallback(
	filePath: string,
	homeDir: string,
	realHomeDir: string,
): string {
	const redacted = homeRelativePath(filePath, homeDir);
	if (redacted !== filePath || realHomeDir === homeDir) {
		return redacted;
	}
	return homeRelativePath(filePath, realHomeDir);
}

function viewOf(
	entry: Provenance | undefined,
	homeDir: string,
	realHomeDir: string,
): ProvenanceViewEntry | undefined {
	if (!entry) return undefined;
	return {
		key: entry.key,
		tier: entry.tier,
		...(entry.file === undefined
			? {}
			: {
					file: homeRelativeWithRealFallback(entry.file, homeDir, realHomeDir),
				}),
		...(entry.trust === undefined ? {} : { trust: entry.trust }),
	};
}

/**
 * `{ decidedBy }`, or nothing when there is no provenance to report.
 *
 * A named helper because the alternative at the call site is a ternary inside a
 * spread inside a ternary, which is the nesting SonarCloud flags and a reader
 * has to unpick to learn one fact.
 */
function decidedByOrNothing(entry: ProvenanceViewEntry | undefined): {
	decidedBy?: ProvenanceViewEntry;
} {
	return entry === undefined ? {} : { decidedBy: entry };
}

/**
 * The resolved model of pi-lens's configuration, with the provenance of every
 * decision — and, for one file, which servers and tools that configuration
 * selects or denies and why.
 *
 * ASKING CHANGES NOTHING (#2427 review round 3). The per-file half needs a
 * workspace's registered LSP config — `getConfigForFile` answers EMPTY for a
 * tree nothing initialized, which would report every server as selected — and
 * round 2 got it by calling `initLSPConfig(cwd, { report: false })`. That
 * inverted this surface's own guarantee: `initLSPConfig` is the session-root
 * registry's single writer and the per-root config store's only producer, so
 * a question about a foreign directory enrolled it as a served LSP root
 * (widening the #2052 access gate) and, after ~40 such questions, evicted a
 * live root's config from what was then a separate 32-entry LRU — silently
 * lifting the operator's `disabledServers` denial, which is precisely what
 * this surface promises cannot happen, and `shouldInitializeSessionRoot` never
 * repaired it because the 128-entry registry still reported the root served.
 * #2518 collapsed those two containers into one entry per root, so the second
 * half of that failure is gone; the first half — a read-only query enrolling a
 * foreign root at all — is still this surface's own to avoid
 *
 * So the query DERIVES the config instead: `lspConfigOf` (the projection
 * `loadLSPConfig` returns, minus the notices — rule 2) through the same
 * `registerLSPConfig` conversion, handed to `explainServersForFile` as an
 * explicit argument. Same gate, same answer, no write.
 *
 * ONE RESOLUTION ANSWERS THE WHOLE QUERY (#2427 review round 5, F-R4-1), taken
 * at the FILE's own directory whenever a file is asked about. The runtime
 * registers the nearest config owner (any `PROJECT_CONFIG_LOCATIONS` file) at or above the file
 * (`resolveSessionConfigRoot`, #2657), because a nested
 * `repo/sub/.pi-lens.json` layer (config.ts header point 3) reaches the
 * runtime's decision only through a registered root at or below it (round 4,
 * F1).
 *
 * Round 4 moved the GATES to that root and left the rest — the redacted spec,
 * every `decidedBy`, the `documents` list — reading a SECOND resolution taken
 * at the workspace root. Two roots, and they disagreed: the view named the
 * root's definition of a server the runtime spawns from the nested one,
 * attributed a nested denial to whichever tier denied first at the root, and
 * omitted the nested document. Deriving both halves from a single resolution
 * makes that class of disagreement unrepresentable rather than fixed.
 *
 * The file-directory root is a SUPERSET of the workspace's ONLY when `file`
 * resolves inside `cwd` — the project walk runs upward and is
 * ceiling-bounded, so a nested `file` naturally passes back through the
 * workspace's own document on its way up. A `file` outside `cwd` has no such
 * relationship: its own ancestry can omit the workspace's document entirely
 * while `cwd` above still names the workspace, mislabelling a foreign tree's
 * config as this workspace's own (#2520). So the containment is CONFINED, not
 * assumed: a `file` that does not resolve inside `cwd` is rejected — with
 * `file: { error }` naming the `cwd` it was measured against and the remedy
 * (re-query with `cwd` set to the file's own workspace) — rather than
 * answered from an unrelated root. This confinement is a trade the query
 * makes deliberately, not a limitation to route around: it also rejects a
 * SIBLING package in the SAME monorepo (`cwd` at `repo/packages/a`, `file`
 * under `repo/packages/b`) even though both share a repo root, because the
 * per-file half is only ever correct when it is a superset of the workspace
 * half — a caller who wants package `b`'s answer queries with `cwd` set to
 * `repo/packages/b`. When no `file` is asked about, or the confined one is
 * used, the root IS (or nests under) the workspace `cwd`, and the fileless
 * case is the view `pilens_health` takes on every call.
 *
 * The differentials are pinned in `tests/clients/effective-config.test.ts`.
 */
export async function effectiveConfig(
	options: EffectiveConfigOptions = {},
): Promise<EffectiveConfigView> {
	const cwd = options.cwd ?? process.cwd();
	const homeDir = options.homeDir ?? os.homedir();
	const realHomeDir = realpathOrResolve(homeDir);
	// The resolution, at whichever directory this query is answered FROM.
	//
	// `homeDir` is threaded, unlike `initLSPConfig`'s hard-wired `os.homedir()`:
	// this call answers for the workspace the CALLER named, so the project walk
	// must stop at the `$HOME` the rest of the view is resolved against.
	//
	// No `onReadError`: rule 2. An unreadable file still shows up as a
	// `PILENS_CFG_0001` record count below, so the answer is not silent — it
	// just is not a second user-facing warning fired by a question. Nothing
	// here reports at all, which is why the query no longer routes through
	// `loadLSPConfig`: that loader's whole difference from this call is the
	// notices, and the query wants the resolution, not the notices.
	const resolveAt = (
		dir: string,
		excludeLegacyProjectDocuments = false,
	): PiLensConfigResolution =>
		resolvePiLensConfig({
			cwd: dir,
			globalDir: getGlobalPiLensDir(),
			// Production resolution for the global tier — see loadLSPConfig's
			// comment (global-config-location PR, refs #2457).
			globalConfigPath: getPiLensGlobalConfigPath(),
			homeDir,
			excludeLegacyProjectDocuments,
		});

	// The queried path resolves HERE, beside the resolution root it selects, so
	// "is there a file half" is one condition rather than two a later edit could
	// disagree on. It is relative to the WORKSPACE, not to `process.cwd()`: a
	// caller that names a workspace and then a file inside it means that file,
	// and a bare `path.resolve` would silently answer for a same-named path
	// under the host process's own directory — a wrong answer wearing a
	// confident shape. The host spelling (`~`, `@`, `file://`) resolves first,
	// as pi opens it (shape 74, #4907).
	const requestedFile =
		options.file === undefined
			? undefined
			: resolveHostToolPath(options.file, cwd);

	// CONFINED, not assumed (#2520). A `file` that resolves outside `cwd` has
	// no containment relationship to the workspace this view is `cwd`-labelled
	// as: its own ancestor walk can reach a `.pi-lens.json` the workspace never
	// saw while omitting the workspace's own, and `resolveAt` below would
	// silently answer for that unrelated tree. `isSameOrWithin` is the shared
	// path-shape-aware comparator, not a hand-rolled prefix check, so a
	// Windows-shaped `cwd`/`file` pair is judged the same way on every host OS.
	const fileOutsideCwd =
		requestedFile !== undefined &&
		!isSameOrWithin(cwd, requestedFile) &&
		!isUnderDir(requestedFile, cwd);
	const absolute = fileOutsideCwd ? undefined : requestedFile;

	// ONE RESOLUTION ANSWERS THE WHOLE QUERY (#2427 review round 5, F-R4-1),
	// and its root is the FILE's own directory whenever a CONFINED file is
	// asked about.
	//
	// The runtime registers LSP config at the nearest config owner (any `PROJECT_CONFIG_LOCATIONS` file)
	// at or above the file (`resolveSessionConfigRoot` in
	// `runtime-tool-call.ts`, #2657), and `getConfigForFile` answers with the
	// deepest registered ancestor, so a nested `repo/sub/.pi-lens.json`
	// (config.ts header point 3) only reaches the runtime's decision through a
	// registered root at or below it. Round 4 fixed the GATES that way but left every other fact
	// — the redacted spec, every `decidedBy`, the `documents` list — read off a
	// second resolution taken at the workspace root, so the query had two
	// resolution roots and they disagreed: it reported the root's definition of
	// a server the runtime spawns from the nested one, attributed a nested deny
	// to whichever tier denied FIRST at the root (the round-2 F2
	// misattribution, reopened), and omitted the nested document entirely. One
	// resolution makes the two halves unable to disagree by construction.
	//
	// A rejected (outside-`cwd`) file falls back to `cwd` itself here, same as
	// no file at all — the walk never touches the foreign tree.
	const resolutionRoot = absolute === undefined ? cwd : path.dirname(absolute);
	const resolution = resolveAt(resolutionRoot);

	// THREE readers, one question each (#5739, #5740), each asked the way the
	// runtime asks it rather than from the wide resolution above, which mirrors
	// the LSP loader (past the git root, legacy documents merged for their
	// deprecation window):
	//  - the LSP half, the document list and the provenance: that wide
	//    resolution;
	//  - the dispatch policy (`dispatch.disabledRunners`): the same resolution
	//    without the legacy documents once a canonical file is in the chain,
	//    which is what `resolveDispatchPolicyConfig` reads;
	//  - `tools.<name>.enabled`: the layered project loader at the workspace
	//    root plus the global tier, which is what registration reads.
	const policyResolution =
		holdsCanonicalProjectConfig(resolutionRoot, homeDir) &&
		resolution.documents.some((document) => document.location.legacy)
			? resolveAt(resolutionRoot, true)
			: resolution;
	const globalDocument = resolution.documents.find(
		(document) => document.tier === "global" && !document.location.legacy,
	);
	const globalValue =
		globalDocument === undefined
			? undefined
			: resolveOnePiLensConfigDocument(globalDocument).value;
	// Quiet: asking must not warn (rule 2), and `peekPiLensProjectConfig` leaves
	// every report owed to the loader that owns it.
	const projectRaw = peekPiLensProjectConfig(cwd).raw;

	// The `tools.<name>.enabled` leaves of the wide resolution describe a
	// resolution that no longer decides the `tools` answer below, so they are
	// not reported as its provenance (#5739); neither are they counted.
	const reportedProvenance = new Map<string, Provenance>();
	for (const [pointer, entry] of resolution.provenance) {
		if (!TOOL_SWITCH_POINTER.test(entry.key)) {
			reportedProvenance.set(pointer, entry);
		}
	}
	const reportedResolution: PiLensConfigResolution = {
		...resolution,
		provenance: reportedProvenance,
	};
	const resolved = {
		value: resolution.value,
		provenance: reportedResolution.provenance,
	};

	// The redacted document list and the per-tier counts come from the SHARED
	// projection (#2526), not from a second copy of the mapping here: the
	// `config_resolved` latency phase writes the same summary at session start,
	// and a surface that answers "what is my config" must not be able to
	// disagree with the record that says what was resolved.
	const summary = summarizeConfigResolution(reportedResolution, homeDir);

	// Home-relative, like every path this module reports (rule 3) — including
	// the one named back in the rejection message below, so an agent reading
	// `file: { error }` sees the SAME `cwd` spelling the rest of the view
	// uses, not a second, raw-path rendering of it.
	const homeRelativeCwd = homeRelativeWithRealFallback(
		cwd,
		homeDir,
		realHomeDir,
	);

	// The unknown `lsp.disabledServers` ids (#5141) are collected by the same
	// projection the loader runs, into a problems list this query never reports.
	const lspProblems = newLspConfigProblems();
	lspConfigOf(resolution.value, lspProblems);

	const view: EffectiveConfigView = {
		cwd: homeRelativeCwd,
		documents: summary.documents.map((document) => ({
			...document,
			file: homeRelativeWithRealFallback(document.file, homeDir, realHomeDir),
		})),
		inspectedConfigSources: resolution.inspectedConfigSources.map((entry) => ({
			...entry,
			file: homeRelativeWithRealFallback(entry.file, homeDir, realHomeDir),
		})),
		provenance: provenanceView(resolved, homeDir).entries.map((entry) =>
			entry.file === undefined
				? entry
				: {
						...entry,
						file: homeRelativeWithRealFallback(
							entry.file,
							homeDir,
							realHomeDir,
						),
					},
		),
		provenanceCounts: summary.countsByTier,
		// The unknown `dispatch.disabledRunners` ids are records too: the pure
		// `disabledRunnersOf` derives them without reporting (this query is not a
		// dispatch), so a typo'd id shows here even where notifications are off.
		// The unknown `lsp.disabledServers` ids are the same, through the pure
		// `disabledServerRecords` (#5141).
		recordCounts: countBy(
			[
				...resolution.records,
				...disabledRunnersOf(policyResolution).records,
				...disabledServerRecords(resolution, lspProblems),
			],
			(record) => record.code,
		),
		tools: LENS_TOOL_NAMES.map((name) => ({
			name,
			enabled: resolveLensToolEnabled(
				name,
				globalValue,
				projectRaw,
				options.noTools,
			),
		})),
		...(fileOutsideCwd
			? {
					file: {
						error:
							`file is outside cwd (${homeRelativeCwd}); query with cwd set ` +
							"to the file's own workspace instead",
					},
				}
			: absolute === undefined
				? {}
				: {
						file: await fileView(
							absolute,
							policyResolution,
							resolved,
							homeDir,
							realHomeDir,
							cwd,
							// The gates read the LSP slice of that SAME resolution, through
							// the same `registerLSPConfig` conversion `initLSPConfig` uses —
							// no session-root registration, no per-root config-store write
							// (P11/P12). Computed here rather than hoisted into a
							// `{ absolute, lspConfig }` struct (#2520): `absolute` is already
							// this branch's narrowed local, so the struct's own field was
							// carrying the same fact twice.
							registerLSPConfig(
								lspConfigOf(resolution.value, undefined, resolution),
							),
						),
					}),
	};
	return view;
}

/**
 * Why a runner is or is not in the plan for a file.
 *
 * A named function rather than a nested ternary at the call site (#2427
 * review round 2, F3): the two-level conditional was one of the nesting
 * hits SonarCloud raises on this file, and the three answers read as a table
 * here.
 */
function toolReason(
	selected: boolean,
	disabled: boolean,
	lacksConfig: boolean,
	policySkip: PolicySkipReason | undefined,
	kind: ReturnType<typeof detectFileKind>,
	unconfigured = false,
): ToolSelectionReason {
	if (disabled) return "disabled-by-config";
	if (unconfigured) return "not-configured-for-language";
	if (selected && lacksConfig) return "no-project-config";
	if (selected && policySkip) return policySkip;
	if (selected) return "selected";
	return kind === undefined ? "no-dispatch-plan" : "not-registered-for-kind";
}

/**
 * The provenance of the field that decided a policy domain for a file:
 * `enabled` when it turned the domain off, else the domain's tool choice
 * (`server`, `tools`). Never the domain's first sorted leaf, which can be
 * `mode` or another tier's `apply` (#5838 r4 F6).
 */
function decidingFieldProvenance(
	match: FileLanguagePolicy | undefined,
	domain: LanguageDomain,
	resolved: Resolved<Record<string, unknown>>,
	homeDir: string,
	realHomeDir: string,
): ProvenanceViewEntry | undefined {
	if (match === undefined) return undefined;
	const field =
		match.policy[domain]?.enabled === false
			? "enabled"
			: TOOL_CHOICE_FIELD[domain];
	return viewOf(
		provenanceOfSubtree(
			resolved,
			languagePointer(match.policy.key, domain, field),
		),
		homeDir,
		realHomeDir,
	);
}

/** The provenance of a governing policy entry as a whole. */
function entryProvenance(
	match: FileLanguagePolicy | undefined,
	resolved: Resolved<Record<string, unknown>>,
	homeDir: string,
	realHomeDir: string,
): ProvenanceViewEntry | undefined {
	if (match === undefined) return undefined;
	return viewOf(
		provenanceOfSubtree(resolved, languagePointer(match.policy.key)),
		homeDir,
		realHomeDir,
	);
}

/** A project's choice as the view renders it: the file home-relative. */
function choiceView(
	choice: ProjectChoice,
	homeDir: string,
	realHomeDir: string,
): ProjectChoice {
	return {
		tool: choice.tool,
		...(choice.file === undefined
			? {}
			: {
					file: homeRelativeWithRealFallback(choice.file, homeDir, realHomeDir),
				}),
	};
}

/**
 * The domains that step aside for the project's own choice (#5840), asked
 * through the same probes the runtime gates use, from the edited file's
 * folder as the runtime asks them (#5838 r4 F4). The autofix domain follows
 * whichever domain chose its fixers (`configuredAutofixOf`).
 */
function yieldsView(
	match: FileLanguagePolicy,
	absolute: string,
	homeDir: string,
	realHomeDir: string,
): Partial<Record<LanguageDomain, ProjectChoice>> | undefined {
	const { policy } = match;
	const lint = () => projectLintChoice(absolute);
	const autofixFrom = configuredAutofixOf(policy)?.from;
	const found: Partial<Record<LanguageDomain, ProjectChoice | undefined>> = {
		lsp: yieldsToProject(policy.lsp, () =>
			projectLspChoice(absolute, policy.parsed.language),
		),
		lint: yieldsToProject(policy.lint, lint),
		format: yieldsToProject(policy.format, () =>
			projectFormatterChoice(absolute, dirname(absolute)),
		),
		autofix:
			autofixFrom === "lint"
				? yieldsToProject(policy.lint, lint)
				: yieldsToProject(policy.autofix, () => projectAutofixChoice(absolute)),
	};
	const out: Partial<Record<LanguageDomain, ProjectChoice>> = {};
	for (const domain of LANGUAGE_DOMAINS) {
		const choice = found[domain];
		if (choice !== undefined)
			out[domain] = choiceView(choice, homeDir, realHomeDir);
	}
	return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * The project's own server choice an `apply: "always"` server overrides
 * (#5838 r4 F2), when it names another server.
 */
function overridesView(
	match: FileLanguagePolicy,
	absolute: string,
	homeDir: string,
	realHomeDir: string,
): { lsp: ProjectChoice } | undefined {
	const { lsp, parsed } = match.policy;
	if (lsp?.server === undefined || lsp.enabled === false) return undefined;
	if (lsp.apply !== "always") return undefined;
	const choice = projectLspChoice(absolute, parsed.language);
	if (choice === undefined || choice.server === lsp.server) return undefined;
	return { lsp: choiceView(choice, homeDir, realHomeDir) };
}

/**
 * The entry the view renders: the `lsp` half from the loader's match
 * (`lsp`, its documented legacy exception) and the lint, format and autofix
 * halves from the dispatch-side match (`dispatch`, which drops a legacy
 * `pi-lens.json` beside a canonical `.pi-lens.json`), so a domain the
 * dispatch ignores is not shown as applied (#5838 r6 G3). The view is absent
 * when no domain is left to show.
 */
function dispatchSideMatch(
	lsp: FileLanguagePolicy | undefined,
	dispatch: FileLanguagePolicy | undefined,
): FileLanguagePolicy | undefined {
	if (lsp === undefined) return undefined;
	const {
		lint: _lint,
		format: _format,
		autofix: _autofix,
		...kept
	} = lsp.policy;
	const from = dispatch?.policy;
	const policy: LanguagePolicy = {
		...kept,
		...(from?.lint === undefined ? {} : { lint: from.lint }),
		...(from?.format === undefined ? {} : { format: from.format }),
		...(from?.autofix === undefined ? {} : { autofix: from.autofix }),
	};
	const shown = LANGUAGE_DOMAINS.some((domain) => policy[domain] !== undefined);
	const held = LANGUAGE_DOMAINS.some(
		(domain) => lsp.policy[domain] !== undefined,
	);
	return shown || !held ? { ...lsp, policy } : undefined;
}

/** The governing language policy as the view renders it. */
function languagePolicyView(
	match: FileLanguagePolicy | undefined,
	resolved: Resolved<Record<string, unknown>>,
	homeDir: string,
	realHomeDir: string,
	absolute: string,
): EffectiveLanguagePolicyView | undefined {
	if (match === undefined) return undefined;
	const { policy, via, language } = match;
	const domains: Partial<Record<LanguageDomain, unknown>> = {};
	for (const domain of LANGUAGE_DOMAINS) {
		const value = policy[domain];
		if (value !== undefined) domains[domain] = value;
	}
	const yieldsTo = yieldsView(match, absolute, homeDir, realHomeDir);
	const overrides = overridesView(match, absolute, homeDir, realHomeDir);
	return {
		key: policy.key,
		via,
		...(language?.languageSource === undefined
			? {}
			: { languageSource: language.languageSource }),
		...(language?.dialect === undefined ? {} : { dialect: language.dialect }),
		domains,
		...(yieldsTo === undefined ? {} : { yieldsTo }),
		...(overrides === undefined ? {} : { overrides }),
		...decidedByOrNothing(
			entryProvenance(match, resolved, homeDir, realHomeDir),
		),
	};
}

async function fileView(
	absolute: string,
	resolution: PiLensConfigResolution,
	resolved: Resolved<Record<string, unknown>>,
	homeDir: string,
	realHomeDir: string,
	workspaceCwd: string,
	lspConfig: RegisteredLSPConfig,
): Promise<EffectiveFileView> {
	const language: LanguageEntry | undefined = resolveLanguage(absolute);
	const kind = detectFileKind(absolute);
	const section = lspSectionOf(resolved.value);
	// The redacted spec reads the SAME validated projection the gates register
	// (`customServerSpecsOf`), not the raw section: the covers values rendered
	// here are the claim the runtime holds, and a member the loader dropped
	// cannot render as if it would defer anything (#3968).
	const customServers = customServerSpecsOf(resolved.value);

	// The provenance that answers "why can I not turn THIS one back on".
	//
	// Per MEMBER, not per array (#2427 review round 2, F2). The union is
	// assembled from several tiers, so the array's own entry names only the tier
	// that denied FIRST; stamping it on every disabled server reported a
	// project-tier denial as a global one. `merge()` records an entry at each
	// member's pointer, so the answer is a lookup at the member's index in the
	// resolved list.
	//
	// The legacy root spelling is no longer a fallback: `resolvePiLensConfig`
	// normalizes it into the namespace at source injection, so `/disabledServers`
	// is not a pointer any resolution produces any more (F1).
	const denied = Array.isArray(section.disabledServers)
		? (section.disabledServers as unknown[])
		: [];
	const denyPointer = `/${LSP_NAMESPACE_KEY}/disabledServers`;
	const decidedByDeny = (id: string): ProvenanceViewEntry | undefined => {
		const index = denied.indexOf(id);
		// `provenanceFor` walks UP, so a member with no entry of its own still
		// answers with the array's — the right degradation, not a silent gap.
		return viewOf(
			provenanceFor(
				resolved,
				index >= 0 ? `${denyPointer}/${index}` : denyPointer,
			),
			homeDir,
			realHomeDir,
		);
	};

	// The SAME lookup the gates make (`languagePolicyForFile` over the
	// registered policies), so the entry named here is the one that decided.
	const policyMatch = languagePolicyForFile(lspConfig.languages, absolute);
	// A linter's exclusion is credited from the resolution the dispatch read
	// (`resolution`, which drops a legacy `pi-lens.json` beside a canonical
	// `.pi-lens.json`), not from the LSP loader's wider one (#5838 r4 F7); the
	// lint, format and autofix domains of `languagePolicy` read it too (r6 G3).
	const lintMatch = languagePolicyForFile(
		languageConfigOf(resolution).config,
		absolute,
	);
	const languagePolicy = languagePolicyView(
		dispatchSideMatch(policyMatch, lintMatch),
		resolved,
		homeDir,
		realHomeDir,
		absolute,
	);
	const decidedByPolicy = (): ProvenanceViewEntry | undefined =>
		decidingFieldProvenance(policyMatch, "lsp", resolved, homeDir, realHomeDir);

	const servers: EffectiveServerDecision[] = explainServersForFile(
		absolute,
		lspConfig,
	).map((entry) => {
		const spec = redactServerSpec(customServers[entry.server.id]);
		const policyDecided =
			entry.reason === "configured-for-language" ||
			entry.reason === "not-configured-for-language";
		// #6051: a server the gate attaches, whose latest launch found no binary,
		// would not run: the launcher's record (the one `lsp_diagnostics` names)
		// replaces the green light. A denied or non-matching server keeps the
		// gate's own answer, which is the fact the asker can act on. The record
		// belongs to the catalog launcher, keyed by server id: a command override
		// (a trusted project's copy, `compileLspRegistry`) or a custom server runs
		// a launcher that never writes it, so only the catalog object itself is
		// read against it (#6066 review F4).
		const notFound =
			entry.selected && LSP_SERVERS.includes(entry.server)
				? getLspLaunchNotFound(entry.server.id)
				: undefined;
		return {
			id: entry.server.id,
			selected: entry.selected && notFound === undefined,
			reason: notFound === undefined ? entry.reason : "tool-not-found",
			...(notFound === undefined
				? {}
				: {
						tried: notFound.tried.map((tried) =>
							homeRelativeWithRealFallback(tried, homeDir, realHomeDir),
						),
					}),
			...(entry.server.role === undefined ? {} : { role: entry.server.role }),
			...(entry.reason === "disabled-by-config"
				? decidedByOrNothing(decidedByDeny(entry.server.id))
				: {}),
			...(policyDecided ? decidedByOrNothing(decidedByPolicy()) : {}),
			...(spec === undefined
				? {}
				: {
						spec,
						// The definition's provenance only when neither a denial nor
						// a language policy decided (#195 review).
						...(entry.reason === "disabled-by-config" || policyDecided
							? {}
							: {
									decidedBy: viewOf(
										provenanceOfSubtree(
											resolved,
											`/${LSP_NAMESPACE_KEY}/servers/${entry.server.id}`,
										) ??
											provenanceOfSubtree(
												resolved,
												`/servers/${entry.server.id}`,
											),
										homeDir,
										realHomeDir,
									),
								}),
					}),
		};
	});

	const available = new Set(await getAvailableRunners(absolute));
	const planned = kind
		? (getToolPlan(kind)?.groups.flatMap((group) => group.runnerIds) ?? [])
		: [];
	// A denied runner stays in the list, named, so the answer to "why did this
	// not run" is the denial and its provenance, not an absence. The same
	// `disabledRunnersOf` the dispatcher's context reads, over this query's own
	// resolution: one definition of which runners are denied.
	const disabledRunners = new Map(
		disabledRunnersOf(resolution).runners.map((runner) => [runner.id, runner]),
	);
	// Ordinal, not the default locale sort: this list is the ORDER of a payload
	// callers compare across machines, and a locale-sensitive comparator can
	// order the same ids differently under a different ICU build (#2427 review
	// round 2, F3; SonarCloud S2871).
	const ids = [...new Set([...planned, ...available])].sort(compareOrdinal);
	// The cwd a runner runs in: the one its `requiresConfig` gate is asked at.
	const runnerCwdOf = (id: string): string =>
		resolveToolCwd("runner", id, absolute, {
			cwd: workspaceCwd,
			suppressTelemetry: true,
		}).cwd;
	// Selected means the runner would run: in the plan, not denied, and not a
	// runner that skips for want of project config (#5408). The config check is
	// the runner's own declared predicate, so the answers cannot drift apart.
	const wouldRun = new Set(
		await getAvailableRunners(absolute, { configCwd: runnerCwdOf }),
	);
	// The SAME validated policy the dispatcher's context carries
	// (`configuredLintForFile` over this query's resolution), so a linter named
	// unconfigured here is the one the dispatch skips.
	const configuredLint = configuredLintForFile(resolution, absolute).lint;
	// A runner that skips through the project's lint policy (`not-preferred`,
	// `configured-non-biome-linter`) or an opt-in left off (`not-enabled`) is
	// not selected either, and is named with the reason its own `run()` returns
	// (#5830). Asked with the same `configuredLint` its `run()` reads, so an
	// explicit `lint.tools` choice holds here as it does in the dispatch, and
	// with the session's root as `projectRoot`, which dispatch carries and the
	// opt-in's consent is read from.
	const policySkips = getRunnerPolicySkips(absolute, {
		cwd: workspaceCwd,
		projectRoot: workspaceCwd,
		...(configuredLint !== undefined && { configuredLint }),
	});
	const tools: EffectiveToolDecision[] = ids.map((id) => {
		const denied = disabledRunners.has(id);
		const unconfigured = isUnconfiguredLinter(configuredLint, id);
		const lacksConfig = available.has(id) && !wouldRun.has(id);
		const policySkip = policySkips.get(id);
		return {
			id,
			selected:
				available.has(id) &&
				!denied &&
				!unconfigured &&
				!lacksConfig &&
				policySkip === undefined,
			reason: toolReason(
				available.has(id),
				denied,
				lacksConfig,
				policySkip,
				kind,
				unconfigured,
			),
			...decidedByOrNothing(
				denied
					? viewOf(disabledRunners.get(id)?.decidedBy, homeDir, realHomeDir)
					: unconfigured
						? decidingFieldProvenance(
								lintMatch,
								"lint",
								resolution,
								homeDir,
								realHomeDir,
							)
						: undefined,
			),
			resolvedCwd: homeRelativeWithRealFallback(
				runnerCwdOf(id),
				homeDir,
				realHomeDir,
			),
		};
	});

	return {
		path: homeRelativeWithRealFallback(absolute, homeDir, realHomeDir),
		...(language === undefined ? {} : { language: language.id }),
		...(kind === undefined ? {} : { kind }),
		...(languagePolicy === undefined ? {} : { languagePolicy }),
		servers,
		tools,
	};
}
