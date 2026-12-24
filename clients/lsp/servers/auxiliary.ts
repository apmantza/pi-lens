/**
 * Auxiliary (cross-cutting, diagnostic-only) server definitions: Opengrep,
 * ast-grep, zizmor, typos and fallow (#277 step 1, split from server.ts).
 */

import { statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { KIND_EXTENSIONS } from "../../file-kinds.js";
import { ensureTool } from "../../installer/index.js";
import { logLatency } from "../../latency-logger.js";
import {
	isRegistryOrAutoConfig,
	resolveOpengrepConfig,
} from "../../opengrep-config.js";
import { opengrepPrivateRoot } from "../opengrep-private-root.js";
import { resolvePackagePath } from "../../package-root.js";
import { logSessionStart } from "../../sessionstart-logger.js";
import { findLocalSgconfig, resolveBaselineSgconfig } from "../../sgconfig.js";
import { findLocalTyposConfig } from "../../typos-config.js";
import {
	isZizmorAuditTarget,
	resolveZizmorGitHubToken,
} from "../../zizmor-config.js";
import {
	launchedServer,
	resolveAndLaunch,
	resolveAndLaunchTreeBinary,
} from "../server-launch.js";
import { serverRoot } from "../server-roots.js";
import type { LSPServerInfo } from "../server.js";
// The leaf module, not the wait-policy barrel: the barrel reaches
// lsp/config.ts, which imports the registry, which imports this module (#277).
import { resolveAstGrepNativeExe } from "../wait-policy/strategies.js";
import { JS_TS_LSP_EXTENSIONS } from "./typescript.js";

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

/** When a rule file last changed. The change time, not the modification time:
 * `cp -p` or an archive replaces a file and keeps its older date. */
function ruleFileChangedAt(file: string): number {
	try {
		return statSync(file).ctimeMs;
	} catch {
		// none: the failure is the answer. A file that cannot be stat'd reads as
		// changed, so the stored answer stays unconfirmed and the outcome row
		// records that.
		return Number.POSITIVE_INFINITY;
	}
}

function opengrepInitialization(root: string) {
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

export const OpengrepServer: LSPServerInfo = launchedServer({
	orphanProcess: {
		names: ["opengrep", "opengrep-core"],
		images: ["opengrep.exe", "opengrep-core.exe"],
	},
	id: "opengrep",
	transportWrapper: opengrepPrivateRoot,
	idleEviction: "transparent",
	// #6495: `scan.configuration` is read once per server start. `Infinity`
	// (never covered) unless the server started with what resolves now and
	// every rule file it names can still be stat'd. A registry name has no file.
	rulesModifiedAt(root, initialization) {
		const loaded = (initialization?.scan as { configuration?: unknown })
			?.configuration;
		const now = opengrepInitialization(root).scan.configuration;
		if (!isDeepStrictEqual(loaded, now)) return Number.POSITIVE_INFINITY;
		const files = now.filter((entry) => !isRegistryOrAutoConfig(entry));
		// No file at all (a registry name) is older than any start.
		return Math.max(...files.map(ruleFileChangedAt));
	},
	role: "auxiliary",
	// #6230: a version-less publish binds to its send only by the bytes sent
	// (#6041's hash attribution), never by send order.
	deviations: {
		PUBLISH_VERSION: {
			rule: "PUBLISH_VERSION",
			observed:
				"opengrep 1.30.0 publishes with no version and runs scans in parallel, so an earlier send's answer can land after a later send's",
			measuredIn: {
				probe: "publish-version",
				server: "opengrep 1.30.0",
				asOf: "2026-12-11",
				evidence:
					"PR #6060: raw LSP driver and the pi-lens touch path, 34 runs; the nightly publish-version cell records the missing version, not the order",
			},
		},
	},
	name: "Opengrep Security Scanner",
	extensions: OPENGREP_EXTENSIONS,
	// Stable per-repo root so ONE warm server serves the whole project (a
	// per-directory root would spawn a fresh server — and re-pay rule load —
	// for every folder). A loose file needs no project config, so it is hosted
	// at its own directory (#4760): the `$HOME`-cwd fallback rooted the scanner
	// at the whole home tree, where its workspace walk never finished.
	root: serverRoot("opengrep"),
	looseFileRoot: "decline",
	availabilityKey: "opengrep",
	// Rule compilation can take a few seconds on the first scan of a session.
	initializeTimeoutMs: 15000,
	launch: {
		candidates: ["opengrep"],
		args: ["lsp", "--experimental"],
		managedToolId: "opengrep",
		initialization: opengrepInitialization,
	},
	autoInstall: async () => Boolean(await ensureTool("opengrep")),
});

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
	root: serverRoot("ast-grep"),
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
	root: serverRoot("zizmor"),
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

export const TyposServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["typos-lsp"], images: ["typos-lsp.exe"] },
	id: "typos",
	idleEviction: "unmeasured",
	role: "auxiliary",
	name: "typos Spell Checker",
	extensions: TYPOS_EXTENSIONS,
	// Stable per-repo root so ONE warm server serves the whole project (like the
	// other auxiliaries) — typos.toml discovery is repo-relative. A loose file is
	// hosted at its own directory (#4760), never at the session cwd.
	root: serverRoot("typos"),
	looseFileRoot: "decline",
	availabilityKey: "typos-lsp",
	launch: {
		candidates: ["typos-lsp"],
		args: [],
		managedToolId: "typos-lsp",
		initialization: typosInitialization,
	},
	autoInstall: async () => Boolean(await ensureTool("typos-lsp")),
});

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
	root: serverRoot("fallow"),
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
