/**
 * Language server definitions with no discovery machinery of their own
 * (#277 step 1, split from server.ts).
 */

import { KIND_EXTENSIONS, LEAN_ROOT_MARKERS } from "../../file-kinds.js";
import { getGlobalPiLensDir } from "../../file-utils.js";
import { ensureTool } from "../../installer/index.js";
import { extensionsForLanguage } from "../../language-registry.js";
import { logSessionStart } from "../../sessionstart-logger.js";
import { isZshDialect, resolveShellFileDialect } from "../../shell-dialect.js";
import {
	createInteractiveServer,
	createTreeBinaryServer,
	goBinCandidates,
	nodeBinCandidates,
	resolveAndLaunch,
	resolveAndLaunchBundle,
	rubyBinCandidates,
	tryGemInstall,
	tryGoInstallGopls,
} from "../server-launch.js";
import {
	FileDirRoot,
	IgnoreHomeRoot,
	PriorityRoot,
	RootWithFallback,
	WorkspacePriorityRoot,
	createRootDetector,
} from "../server-roots.js";
import type { LSPServerInfo } from "../server.js";
import { findTsserverPath } from "./typescript.js";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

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
