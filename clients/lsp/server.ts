/**
 * LSP Server Definitions for pi-lens
 *
 * The registry (`LSP_SERVERS` and its lookups) and the `LSPServerInfo`
 * contract. Definitions live in `./servers/*`, root resolution in
 * `./server-roots.ts`, launch resolution in `./server-launch.ts` (#277);
 * this module re-exports their public surface so importers keep one path.
 */

import type { LSPProcess } from "./launch.js";
import type { ServerRootFunction } from "./server-roots.js";
import type { ServerDeviations } from "./spec-contract.js";
import type {
	LspLaunchVariant,
	LspOrphanProcess,
	LspReplyOrdering,
	LspCreatedFileNotice,
	LspTimedOutPull,
	LspResendRecheck,
	LspServerRole,
} from "./server-traits.js";
import {
	AstGrepServer,
	FallowServer,
	OpengrepServer,
	TyposServer,
	ZizmorServer,
} from "./servers/auxiliary.js";
import {
	CSharpServer,
	FSharpServer,
	OmniSharpServer,
} from "./servers/dotnet.js";
import { GroovyServer, JavaServer, KotlinServer } from "./servers/jvm.js";
import { PythonJediServer, PythonServer } from "./servers/python.js";
import { RustServer } from "./servers/rust.js";
import {
	BashServer,
	CMakeServer,
	ClojureServer,
	CppServer,
	CssServer,
	CueServer,
	DartServer,
	DockerOfficialServer,
	DockerServer,
	ElixirExpertServer,
	ElixirServer,
	FishServer,
	GleamServer,
	GoServer,
	HaskellServer,
	HtmlServer,
	JsonServer,
	LeanServer,
	LuaServer,
	MarksmanServer,
	NixServer,
	OCamlServer,
	PHPServer,
	PowerShellServer,
	PrismaServer,
	RubyServer,
	ShuckServer,
	SvelteServer,
	SwiftServer,
	TerraformServer,
	TinymistServer,
	TomlServer,
	VueServer,
	YamlServer,
	ZigServer,
} from "./servers/simple.js";
import { DenoServer, TypeScriptServer } from "./servers/typescript.js";
import path from "node:path";

// Re-exported for the callers that ask this module for the venv probe (#4638).
export { detectPythonVenv } from "../python-environment.js";

export {
	LSP_ROOT_DECLINED,
	describeRootFallback,
	resolveLspServerCwd,
	resetLSPCaseSensitivityState,
	_getPosixCaseSensitivityCacheSizeForTests,
	isSameOrWithin,
	enforceLspRootCeiling,
	hasProjectBoundaryMarker,
	PriorityRoot,
	FileDirRoot,
	declinesLooseFileRoot,
	declinesProjectlessRoot,
	RootWithFallback,
	WorkspacePriorityRoot,
	NearestRoot,
	createRootDetector,
} from "./server-roots.js";
export type {
	RootFunction,
	LspRootVerdict,
	ServerRootFunction,
	LspRootFallback,
	IsSameOrWithinDeps,
} from "./server-roots.js";
export {
	resetLspLaunchAvailabilityGeneration,
	captureLspServiceGeneration,
	resetDirectLspCommandAvailability,
	_markDirectLspCommandUnavailableForTests,
	isDirectLspCommandTemporarilyUnavailable,
	resolveAndLaunch,
	tryGoInstallGopls,
	tryDotnetToolInstall,
	goBinCandidates,
	cargoBinCandidates,
	tryGemInstall,
} from "./server-launch.js";
export type { ResolveAndLaunchSpec } from "./server-launch.js";
export {
	resetClassicTsRepairGuard,
	_resetClassicTsRepairForTests,
	DenoExcludeRoot,
	TypeScriptServer,
	DenoServer,
} from "./servers/typescript.js";
export {
	pyrightInitialization,
	PythonServer,
	PythonJediServer,
} from "./servers/python.js";
export { RustServer } from "./servers/rust.js";
export {
	JavaServer,
	KotlinServer,
	GROOVY_LANGUAGE_SERVER_JAR_ENV,
	GroovyServer,
} from "./servers/jvm.js";
export {
	CSharpServer,
	OmniSharpServer,
	FSharpServer,
} from "./servers/dotnet.js";
export {
	OpengrepServer,
	AstGrepServer,
	ZizmorServer,
	TyposServer,
	FallowServer,
} from "./servers/auxiliary.js";
export {
	GoServer,
	RubyServer,
	PHPServer,
	PowerShellServer,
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
	DockerOfficialServer,
	YamlServer,
	JsonServer,
	HtmlServer,
	TomlServer,
	PrismaServer,
	VueServer,
	SvelteServer,
	CssServer,
} from "./servers/simple.js";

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
	/** #6495: the change time of the local rule file the server loads only at
	 *  start; a stored answer from a server started before it does not cover. */
	/** #6506: wraps this server's JSON-RPC streams. */
	transportWrapper?: import("./opengrep-private-root.js").TransportWrapper;
	rulesModifiedAt?(
		root: string,
		initialization: Record<string, unknown> | undefined,
	): number;
	/** #5957: admission of a document depends on the concrete initialized launch. */
	servesDocument?(
		filePath: string,
		launch: Pick<LSPSpawnResult, "launchVariant" | "initialization">,
	): boolean;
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
	 * that erases the error it published first (#5131). The client then does not
	 * send that notice (#6524). A config-declared server is unmeasured: it gets
	 * the notice, and the client holds the one empty echo.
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
	 * notify barrier (`paceAuxNotify` in clients/lsp/aux-notify-pacer.ts), whose soundness
	 * rests on the answer — see {@link LspReplyOrdering} for the measured
	 * evidence and the fail-safe `unmeasured` default.
	 */
	replyOrdering?: LspReplyOrdering;
	/**
	 * #4782 unchanged-bytes re-check trait: whether a didChange carrying the
	 * bytes the server holds makes it check the document again. Consumed by the
	 * bash-write primary phase (`resyncHeldPrimaries` in clients/lsp/index.ts),
	 * and by `createdSince` there and the didChange send for #6574's two values;
	 * see {@link LspResendRecheck} for the measured evidence and the fail-safe
	 * `unmeasured` default.
	 */
	resendRecheck?: LspResendRecheck;
	/** #6712: see {@link LspCreatedFileNotice}. Absent means `send`. */
	createdFileNotice?: LspCreatedFileNotice;
	/** #6162: see {@link LspTimedOutPull}. Absent means `leave-open`. */
	timedOutPull?: LspTimedOutPull;
	/**
	 * Where this server departs from an LSP rule (`clients/lsp/spec-contract.ts`),
	 * keyed by rule id, each with what was observed and where it was measured.
	 * Read through `deviationFor`. Absent means the server follows every rule.
	 */
	deviations?: ServerDeviations;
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
	/** Simple command name whose absence at a root disables spawn attempts there briefly (#5410: per root, re-armed by a trust change). */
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
	 * clients/lsp/aux-notify-pacer.ts). Ignored for primaries — they serve one file per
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
