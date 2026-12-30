/**
 * Language server definitions with no discovery machinery of their own
 * (#277 step 1, split from server.ts).
 */

import { KIND_EXTENSIONS } from "../../file-kinds.js";
import { getGlobalPiLensDir } from "../../file-utils.js";
import { ensureTool } from "../../installer/index.js";
import { extensionsForLanguage } from "../../language-registry.js";
import { logSessionStart } from "../../sessionstart-logger.js";
import { isZshDialect, resolveShellFileDialect } from "../../shell-dialect.js";
import {
	createInteractiveServer,
	createTreeBinaryServer,
	goBinCandidates,
	launchedServer,
	nodeBinCandidates,
	resolveAndLaunch,
	resolveAndLaunchBundle,
	rubyBinCandidates,
	tryGemInstall,
	tryGoInstallGopls,
} from "../server-launch.js";
import { serverRoot } from "../server-roots.js";
import type { LSPServerInfo } from "../server.js";
import { findTsserverPath } from "./typescript.js";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

export const GoServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["gopls"], images: ["gopls.exe"] },
	id: "go",
	idleEviction: "unmeasured",
	role: "language",
	// #6712: gopls 0.25.0 registers didCreate, and after the message never
	// publishes a fresh answer for a file that uses the new one (through
	// pi-lens: stale 2 of 2 with it, clean 5 of 5 without).
	createdFileNotice: "leaves-stale",
	name: "gopls",
	extensions: KIND_EXTENSIONS["go"],
	root: serverRoot("go"),
	// Canonical-bin discovery (#241): include $GOPATH/bin so a gopls that
	// `go install` dropped there resolves even when it isn't on PATH —
	// which is also the retry target after the runtimeInstall below.
	launch: {
		candidates: (_root, refusals) => goBinCandidates("gopls", refusals),
		args: [],
		runtimeInstall: { runtimeCommand: "go", install: tryGoInstallGopls },
		initialization: () => ({ ui: { semanticTokens: true } }),
	},
});

export const RubyServer: LSPServerInfo = {
	orphanProcess: {
		names: ["ruby-lsp", "solargraph", "rubocop"],
		images: ["ruby.exe"],
	},
	id: "ruby",
	// #6162: ruby-lsp 0.26.11 parses on receipt and applies didChange later, so
	// a pull read together with the edit answers 0 items and caches them. Left
	// open past our limit, the next pull stayed empty; cancelled, it returned
	// the 3 errors (server stopped while both were sent).
	timedOutPull: "cancel",
	idleEviction: "unmeasured",
	role: "language",
	deviations: {
		DIAGNOSTIC_REFRESH: {
			rule: "DIAGNOSTIC_REFRESH",
			observed:
				"Ruby LSP 0.26.11 provides pull diagnostics (11 pulls in the capture) and sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "diagnostic-refresh",
				server: "Ruby LSP 0.26.11",
				asOf: "2026-12-20",
				evidence:
					"tool-smoke runs 50539622719, 50560021636, 50617397712 and 50619295900: DIAGNOSTIC_REFRESH cell inconclusive with raw { refreshes: 0 }; 0 refresh rows in ruby.jsonl",
			},
		},
	},
	name: "Ruby LSP",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["ruby"],
	root: serverRoot("ruby"),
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

export const PHPServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["intelephense"], images: ["node.exe"] },
	id: "php",
	idleEviction: "transparent",
	role: "language",
	name: "Intelephense",
	extensions: KIND_EXTENSIONS["php"],
	root: serverRoot("php"),
	launch: {
		candidates: (root) => nodeBinCandidates(root, "intelephense"),
		args: ["--stdio"],
		managedToolId: "intelephense",
		initialization: () => ({
			storagePath: path.join(getGlobalPiLensDir(), "intelephense"),
		}),
	},
});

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
	root: serverRoot("powershell"),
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

export const LeanServer = createInteractiveServer({
	orphanProcess: { names: ["lake", "lean"], images: ["lake.exe", "lean.exe"] },
	id: "lean",
	name: "Lean 4 Language Server",
	extensions: KIND_EXTENSIONS.lean,
	root: serverRoot("lean"),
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
	root: serverRoot("swift"),
	language: "swift",
	command: "sourcekit-lsp",
});

export const DartServer = createInteractiveServer({
	orphanProcess: { names: ["dart"], images: ["dart.exe"] },
	id: "dart",
	executesProjectCode: true,
	name: "Dart Analysis Server",
	extensions: KIND_EXTENSIONS["dart"],
	root: serverRoot("dart"),
	language: "dart",
	command: "dart",
	args: ["language-server", "--protocol=lsp"],
});

// lua-language-server ships the same self-contained native TREE BUNDLE shape
// as clangd (#241/#564): bin/lua-language-server + bundled locale/meta files,
// no external runtime. Prefer a system install on PATH; else auto-install the
// managed bundle and launch bin/lua-language-server within it. Graceful skip
// when neither is available (→ coverage notice).
export const LuaServer: LSPServerInfo = createTreeBinaryServer({
	id: "lua",
	name: "Lua Language Server",
	extensions: KIND_EXTENSIONS["lua"],
	root: serverRoot("lua"),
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
	// #6574: clangd 22.1.0 over raw JSON-RPC, a didChange of the same text and a
	// didSave: no publish 4/4 with no header changed, a publish 2/2 with one
	// changed. With both fields: a publish 6/6, about 120 ms after the send.
	resendRecheck: "when-forced",
	name: "clangd",
	extensions: KIND_EXTENSIONS["cxx"],
	root: serverRoot("cpp"),
	binaryName: "clangd",
	binRelPath: "bin/clangd",
	args: ["--background-index"],
});

export const ZigServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["zls"], images: ["zls.exe"] },
	id: "zig",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	name: "ZLS",
	extensions: KIND_EXTENSIONS["zig"],
	root: serverRoot("zig"),
	launch: {
		candidates: ["zls"],
		args: [],
		managedToolId: "zls",
	},
});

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
	root: serverRoot("haskell"),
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
	root: serverRoot("elixir"),
	language: "elixir",
	command: "elixir-ls",
});

export const ElixirExpertServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["expert"], images: ["expert.exe", "erl.exe"] },
	id: "expert",
	idleEviction: "resident",
	role: "language",
	name: "Expert",
	executesProjectCode: true,
	fallbackFor: "elixir",
	extensions: KIND_EXTENSIONS["elixir"],
	root: serverRoot("expert"),
	availabilityKey: "expert",
	launch: {
		candidates: ["expert"],
		args: ["--stdio"],
		managedToolId: "expert",
	},
	autoInstall: async () => Boolean(await ensureTool("expert")),
});

export const GleamServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["gleam"], images: ["gleam.exe"] },
	id: "gleam",
	idleEviction: "unmeasured",
	role: "language",
	name: "Gleam LSP",
	extensions: KIND_EXTENSIONS["gleam"],
	root: serverRoot("gleam"),
	// Prefer a PATH `gleam` (full toolchain); fall back to the managed
	// GitHub-release binary. `gleam lsp` is the server entrypoint either way.
	launch: {
		candidates: ["gleam"],
		args: ["lsp"],
		managedToolId: "gleam",
	},
});

export const TinymistServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["tinymist"], images: ["tinymist.exe"] },
	id: "tinymist",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	name: "Tinymist",
	extensions: extensionsForLanguage("typst"),
	root: serverRoot("tinymist"),
	availabilityKey: "tinymist",
	launch: {
		candidates: ["tinymist"],
		args: ["lsp"],
		managedToolId: "tinymist",
	},
});

export const MarksmanServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["marksman"], images: ["marksman.exe"] },
	id: "marksman",
	idleEviction: "transparent",
	role: "language",
	deviations: {
		REPUBLISH_ON_CHANGE: {
			rule: "REPUBLISH_ON_CHANGE",
			observed:
				"marksman 2026-02-08 publishes nothing for a changed text whose diagnostics equal the last set",
			measuredIn: {
				probe: "republish-on-change",
				server: "marksman 2026-02-08",
				asOf: "2026-12-16",
				evidence:
					"tests/fixtures/lsp-conformance/marksman-2026-02-08.jsonl: v2 sent at 6946 ms and silent for 6 s, v3 answered in 209 ms",
			},
		},
	},
	name: "Marksman",
	extensions: KIND_EXTENSIONS["markdown"],
	// Index at the workspace root so cross-file checks (broken intra-repo links,
	// missing/renamed anchors, heading refs) see the whole tree; fall back to the
	// file's directory when there's no project marker.
	root: serverRoot("marksman"),
	// Prefer a PATH `marksman`; fall back to the managed GitHub-release binary.
	// `marksman server` is the stdio LSP entrypoint either way.
	launch: {
		candidates: ["marksman"],
		args: ["server"],
		managedToolId: "marksman",
	},
});

export const OCamlServer = createInteractiveServer({
	orphanProcess: { names: ["ocamllsp"], images: ["ocamllsp.exe"] },
	id: "ocaml",
	executesProjectCode: true,
	name: "ocamllsp",
	extensions: KIND_EXTENSIONS["ocaml"],
	root: serverRoot("ocaml"),
	language: "ocaml",
	command: "ocamllsp",
});

export const ClojureServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["clojure-lsp"], images: ["clojure-lsp.exe"] },
	id: "clojure",
	executesProjectCode: true,
	idleEviction: "transparent",
	role: "language",
	name: "Clojure LSP",
	extensions: KIND_EXTENSIONS["clojure"],
	root: serverRoot("clojure"),
	// Prefer a PATH `clojure-lsp`; fall back to the managed self-contained
	// native (GraalVM) GitHub-release binary — no JVM needed either way.
	launch: {
		candidates: ["clojure-lsp"],
		args: [],
		managedToolId: "clojure-lsp",
	},
});

export const CueServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["cue"], images: ["cue.exe"] },
	id: "cue",
	idleEviction: "unmeasured",
	// #6574: cue 0.18.1 over raw JSON-RPC: a clean text sent again got no publish
	// in 38 of 38 sends. A change of the module's language version was published
	// for the open file after the watched-file event: a new finding after 600 ms,
	// a cleared one after 2 ms.
	resendRecheck: "silent",
	role: "language",
	name: "CUE Language Server",
	extensions: KIND_EXTENSIONS["cue"],
	root: serverRoot("cue"),
	launch: {
		candidates: ["cue"],
		args: ["lsp", "serve"],
		managedToolId: "cue",
	},
});

export const TerraformServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["terraform-ls"], images: ["terraform-ls.exe"] },
	id: "terraform",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	name: "Terraform LSP",
	extensions: KIND_EXTENSIONS["terraform"],
	root: serverRoot("terraform"),
	launch: {
		candidates: ["terraform-ls"],
		args: ["serve"],
		managedToolId: "terraform-ls",
	},
});

export const NixServer = createInteractiveServer({
	orphanProcess: { names: ["nixd"], images: ["nixd.exe"] },
	id: "nix",
	executesProjectCode: true,
	name: "nixd",
	extensions: KIND_EXTENSIONS["nix"],
	root: serverRoot("nix"),
	language: "nix",
	command: "nixd",
});

export const BashServer: LSPServerInfo = launchedServer({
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
	root: serverRoot("bash"),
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
	launch: {
		candidates: (root) => nodeBinCandidates(root, "bash-language-server"),
		args: ["start"],
		managedToolId: "bash-language-server",
	},
});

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
	deviations: {
		DIAGNOSTIC_REFRESH: {
			rule: "DIAGNOSTIC_REFRESH",
			observed:
				"shuck 0.2.13 provides pull diagnostics (11 pulls in the capture) and sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "diagnostic-refresh",
				server: "shuck 0.2.13",
				asOf: "2026-12-20",
				evidence:
					"tool-smoke runs 50539622719, 50560021636, 50617397712 and 50619295900: DIAGNOSTIC_REFRESH cell inconclusive with raw { refreshes: 0 }; 0 refresh rows in shuck.jsonl",
			},
		},
	},
	name: "Shuck",
	extensions: [".zsh"],
	root: serverRoot("shuck"),
	language: "shell",
	command: "shuck",
	args: ["server"],
});

export const FishServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["fish-lsp"], images: ["node.exe"] },
	id: "fish",
	idleEviction: "transparent",
	role: "language",
	name: "Fish Language Server",
	extensions: KIND_EXTENSIONS["fish"],
	root: serverRoot("fish"),
	launch: {
		candidates: (root) => nodeBinCandidates(root, "fish-lsp"),
		args: ["start", "--stdio"],
		managedToolId: "fish-lsp",
	},
});

export const CMakeServer: LSPServerInfo = launchedServer({
	orphanProcess: {
		names: ["cmake-language-server"],
		images: ["python.exe", "python3.exe", "cmake-language-server.exe"],
	},
	id: "cmake",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	deviations: {
		noDiagnostics: {
			rule: "REPUBLISH_ON_CHANGE",
			observed:
				"cmake-language-server 0.1.11 announces no diagnostics provider and publishes no textDocument/publishDiagnostics",
			measuredIn: {
				probe: "republish-on-change",
				server: "cmake-language-server 0.1.11",
				asOf: "2026-12-20",
				evidence:
					"tool-smoke run 50619295900 (94bcecb791, schema 18): cmake.jsonl INITIALIZE_RAW.raw.diagnosticProvider: null and 0 textDocument/publishDiagnostics rows",
			},
		},
	},
	name: "CMake Language Server",
	// CMake's canonical project file has no .cmake suffix. The configured-server
	// matcher supports exact basenames as well as extensions.
	extensions: [...KIND_EXTENSIONS["cmake"], "CMakeLists.txt"],
	root: serverRoot("cmake"),
	launch: {
		candidates: ["cmake-language-server"],
		args: [],
		managedToolId: "cmake-language-server",
	},
});

export const DockerServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["docker-langserver"], images: ["node.exe"] },
	id: "docker",
	idleEviction: "transparent",
	role: "language",
	name: "Dockerfile Language Server",
	extensions: [".dockerfile", "Dockerfile"],
	root: serverRoot("docker"),
	launch: {
		candidates: (root) => nodeBinCandidates(root, "docker-langserver"),
		args: ["--stdio"],
		managedToolId: "dockerfile-language-server-nodejs",
	},
});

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
export const DockerOfficialServer: LSPServerInfo = launchedServer({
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
	root: serverRoot("docker-official"),
	launch: {
		candidates: (root) => nodeBinCandidates(root, "docker-language-server"),
		args: ["start", "--stdio"],
	},
});

export const YamlServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["yaml-language-server"], images: ["node.exe"] },
	id: "yaml",
	idleEviction: "transparent",
	role: "language",
	name: "YAML Language Server",
	extensions: KIND_EXTENSIONS["yaml"],
	root: serverRoot("yaml"),
	launch: {
		candidates: (root) => nodeBinCandidates(root, "yaml-language-server"),
		args: ["--stdio"],
		managedToolId: "yaml-language-server",
	},
});

export const JsonServer: LSPServerInfo = launchedServer({
	orphanProcess: {
		names: ["vscode-json-language-server"],
		images: ["node.exe"],
	},
	id: "json",
	idleEviction: "transparent",
	role: "language",
	deviations: {
		DIAGNOSTIC_REFRESH: {
			rule: "DIAGNOSTIC_REFRESH",
			observed:
				"vscode-json-language-server provides pull diagnostics (11 pulls in the capture) and sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "diagnostic-refresh",
				server: "vscode-json-language-server (serverInfo absent)",
				asOf: "2026-12-20",
				evidence:
					"tool-smoke runs 50539622719, 50560021636, 50617397712 and 50619295900: DIAGNOSTIC_REFRESH cell inconclusive with raw { refreshes: 0 }; 0 refresh rows in json.jsonl",
			},
		},
	},
	name: "VSCode JSON Language Server",
	extensions: KIND_EXTENSIONS["json"],
	root: serverRoot("json"),
	// See BashServer above: the installer's 20s verification bound (#2194)
	// does not, on its own, raise the dispatch touch's cold-spawn wait floor.
	// Mirror it here so a cold spawn cannot lose that race either (#2169).
	// `initializeTimeoutMs` matches it for the same reason as BashServer
	// above (fix-round F1, #2233).
	clientWaitTimeoutMs: 20_000,
	initializeTimeoutMs: 20_000,
	launch: {
		candidates: ["vscode-json-language-server"],
		args: ["--stdio"],
		managedToolId: "vscode-json-language-server",
	},
});

export const HtmlServer: LSPServerInfo = launchedServer({
	orphanProcess: {
		names: ["vscode-html-language-server"],
		images: ["node.exe"],
	},
	id: "html",
	idleEviction: "transparent",
	role: "language",
	deviations: {
		DIAGNOSTIC_REFRESH: {
			rule: "DIAGNOSTIC_REFRESH",
			observed:
				"vscode-html-language-server provides pull diagnostics (11 pulls in the capture) and sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "diagnostic-refresh",
				server: "vscode-html-language-server (serverInfo absent)",
				asOf: "2026-12-20",
				evidence:
					"tool-smoke runs 50539622719, 50560021636, 50617397712 and 50619295900: DIAGNOSTIC_REFRESH cell inconclusive with raw { refreshes: 0 }; 0 refresh rows in html.jsonl",
			},
		},
	},
	name: "VSCode HTML Language Server",
	extensions: KIND_EXTENSIONS["html"],
	root: serverRoot("html"),
	launch: {
		candidates: (root) =>
			nodeBinCandidates(root, "vscode-html-language-server"),
		args: ["--stdio"],
		managedToolId: "vscode-html-languageserver-bin",
	},
});

export const TomlServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["taplo"], images: ["taplo.exe"] },
	id: "toml",
	idleEviction: "unmeasured",
	role: "language",
	name: "Taplo",
	extensions: KIND_EXTENSIONS["toml"],
	root: serverRoot("toml"),
	launch: {
		// #5410 CR4: never the project's `node_modules/.bin/taplo`. That is npm
		// `@taplo/cli`, a build without the LSP (`taplo lsp` exits 1): the taplo
		// runner runs it as a CLI, and the server cannot.
		candidates: ["taplo"],
		args: ["lsp", "stdio"],
		managedToolId: "taplo",
	},
});

export const PrismaServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["prisma-language-server"], images: ["node.exe"] },
	id: "prisma",
	idleEviction: "transparent",
	role: "language",
	name: "Prisma Language Server",
	extensions: KIND_EXTENSIONS["prisma"],
	root: serverRoot("prisma"),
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
	launch: {
		candidates: (root) => nodeBinCandidates(root, "prisma-language-server"),
		args: ["--stdio"],
		managedToolId: "@prisma/language-server",
	},
});

// --- Web Framework & Styling Servers ---

export const VueServer: LSPServerInfo = {
	orphanProcess: { names: ["vue-language-server"], images: ["node.exe"] },
	id: "vue",
	fallbackFor: "typescript",
	executesProjectCode: true,
	idleEviction: "unmeasured",
	role: "language",
	name: "Vue Language Server",
	extensions: [".vue"],
	root: serverRoot("vue"),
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
	root: serverRoot("svelte"),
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

export const CssServer: LSPServerInfo = launchedServer({
	orphanProcess: {
		names: ["vscode-css-language-server"],
		images: ["node.exe"],
	},
	id: "css",
	idleEviction: "transparent",
	role: "language",
	deviations: {
		DIAGNOSTIC_REFRESH: {
			rule: "DIAGNOSTIC_REFRESH",
			observed:
				"vscode-css-language-server provides pull diagnostics (11 pulls in the capture) and sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "diagnostic-refresh",
				server: "vscode-css-language-server (serverInfo absent)",
				asOf: "2026-12-20",
				evidence:
					"tool-smoke runs 50539622719, 50560021636, 50617397712 and 50619295900: DIAGNOSTIC_REFRESH cell inconclusive with raw { refreshes: 0 }; 0 refresh rows in css.jsonl",
			},
		},
	},
	name: "CSS Language Server",
	extensions: KIND_EXTENSIONS["css"],
	root: serverRoot("css"),
	launch: {
		candidates: (root) => nodeBinCandidates(root, "vscode-css-language-server"),
		args: ["--stdio"],
		managedToolId: "vscode-css-languageserver",
	},
});
