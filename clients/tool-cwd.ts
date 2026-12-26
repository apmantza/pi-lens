import * as os from "node:os";
import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { basename } from "node:path";
import { type ExtensionLogLevel, logExtension } from "./extension-log.js";
import {
	isRealGitMarker,
	isUnderDir,
	isWindowsPath,
	nameMatchesMarkerGlob,
	normalizeEphemeralMapKey,
	pathsEqual,
	realpathOrResolve,
	toPosix,
	walkUpDirs,
} from "./path-utils.js";
import {
	getDegradationLedgerGeneration,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import {
	createGenerationMap,
	createGenerationSource,
} from "./generation-guard.js";
import {
	detectFileKind,
	DOTNET_CSHARP_ROOT_MARKERS,
	DOTNET_FSHARP_ROOT_MARKERS,
	type FileKind,
	LEAN_ROOT_MARKERS,
	TERRAGRUNT_FILENAMES,
} from "./file-kinds.js";
import { findToolConfig, type ToolConfigId } from "./tool-config-presence.js";

export type ToolCwdKind = "runner" | "formatter" | "lsp";

export interface ToolCwdContext {
	cwd?: string;
	/**
	 * The session's workspace root, when `cwd` is the file's own nested package:
	 * `createDispatchContext` sets `cwd` to the file's language root and keeps the
	 * workspace here (#5631).
	 */
	projectRoot?: string;
	rootMarkers?: readonly string[];
	/** Root already computed by a caller-owned resolver. */
	serverRoot?: string;
	homeDir?: string;
	/** Legacy config-carriage callers may inspect the home-level config itself. */
	allowHomeMarker?: boolean;
	suppressTelemetry?: boolean;
	/** One synchronous dispatch's reusable `.git` fallback result. */
	toolCwdMemo?: { gitRoot?: string | null };
}

export interface ToolCwdResolution {
	cwd: string;
	marker?: string;
	/**
	 * Set only when a config anchor moved `cwd` away from the directory the file's
	 * marker climb found (#5541): that directory. `cwd` is where the child
	 * starts and what its reported paths are relative to; every package-scoped
	 * question (lint policy, Vite+ detection, which install is found) still asks
	 * here, as it did before the anchor moved the spawn (#5543 review F1/F2).
	 */
	packageDir?: string;
}

// ── Root rules (#6086) ──────────────────────────────────────────────────────
//
// Every tool, formatter and language server names its project root here, as
// data, and nowhere else: a marker list outside this module is refused by the
// `project-root` row of the kernel registry, and
// tests/clients/project-root-agreement-6086.test.ts compares the answers of
// every resolver that reads these rows. Ten finders over seven private lists
// answered one file with up to four roots before this table existed.

/**
 * A root that a workspace manifest may move above the nearest marker. The
 * manifest is read by code that lives with its subject (the language server
 * row in clients/lsp/servers), named here so the rule says it hoists:
 *
 * - `python-checker`: a Python checker's own config outranks the generic
 *   markers below it, unless the nearer directory holds its own venv (#5978);
 * - `cargo-workspace`: the crate hoists to the `[workspace]` that lists it
 *   (#1671);
 * - `maven-modules`: the module hoists through every parent pom whose
 *   `<modules>` declares it (#1671);
 * - `dotnet-solution`: the project hoists to the solution folder whose `.sln`
 *   lists it (#5937);
 * - `tsconfig`: a governing config at or below the nearest package roots its
 *   files, and a Deno project declines the file (#1412, #5720).
 */
export type WorkspaceKind =
	| "python-checker"
	| "cargo-workspace"
	| "maven-modules"
	| "dotnet-solution"
	| "tsconfig";

/**
 * Marker groups, strongest first. The nearest directory that holds a marker
 * of the first group is the root; only when no directory does, the second
 * group is asked, and so on. One group is a plain nearest-marker climb. A
 * marker may name a subdirectory (`prisma/schema.prisma`) or a basename glob
 * (`*.csproj`).
 */
export type RootMarkerGroups = readonly (readonly string[])[];

interface RootRuleShape {
	readonly markers: RootMarkerGroups;
	/**
	 * Read the language row before the row's own markers: `true` for the
	 * file's own kind, or a named kind for a subject that starts at a directory.
	 */
	readonly language?: true | FileKind;
	/** A directory holding one of these ends the climb with no root. */
	readonly stopAt?: readonly string[];
	/** Language-server engine: the climb stops at the session's cwd. */
	readonly bound?: "session";
	/** Language-server engine: a root at or above `$HOME` is no root. */
	readonly home?: "refuse";
	/**
	 * Language-server engine: with no root, the nearest directory holding one
	 * of `nearest` (when given), else the file's own directory.
	 */
	readonly fallback?: { readonly nearest?: readonly string[] };
}

/**
 * One subject's root rule: its markers, and which of them anchors the root.
 * `marker` is the nearest marker; `config` is the directory of the tool's
 * config when it sits above that marker (the tool resolves a path in its
 * config from its cwd, #5541); `workspace` is the hoist its kind names.
 */
export type RootRule = RootRuleShape &
	(
		| { readonly anchor: "marker" }
		| { readonly anchor: "config"; readonly config: ToolConfigId }
		| { readonly anchor: "workspace"; readonly workspace: WorkspaceKind }
	);

const marker = (
	markers: RootMarkerGroups,
	extra: Omit<RootRuleShape, "markers"> = {},
): RootRule => ({ markers, anchor: "marker", ...extra });

/** A language-server row whose answer falls back to the file's directory. */
const lsp = (
	markers: RootMarkerGroups,
	extra: Omit<RootRuleShape, "markers" | "fallback"> = {},
): RootRule => ({ markers, anchor: "marker", fallback: {}, ...extra });

const JS_PACKAGE_MARKERS = [
	"package.json",
	"package-lock.json",
	"bun.lockb",
	"bun.lock",
	"pnpm-lock.yaml",
	"aube-lock.yaml",
	"yarn.lock",
] as const;

/**
 * A Java module: the language root and jdtls's module root. #2870:
 * `build.gradle.kts` is the Kotlin-DSL spelling of `build.gradle` and marks a
 * Java module just as well; without it a `.java` file in a Kotlin-DSL Gradle
 * module resolved to the workspace root.
 */
const JAVA_MODULE_MARKERS = [
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	".classpath",
] as const;

const COMPOSE_MARKERS = [
	"docker-compose.yml",
	"docker-compose.yaml",
	"compose.yml",
	"compose.yaml",
] as const;

/**
 * The config files the Python checkers read for themselves: pyright and
 * basedpyright share `pyrightconfig.json`, ty reads `ty.toml`. A directory that
 * holds one is the project the checker was configured for, so it outranks the
 * generic markers below it, and a nested one keeps its own client (#5978,
 * #4547). The same three checkers read a table of `pyproject.toml`, which
 * needs a content check (`pyprojectDeclaresChecker` in servers/python.ts).
 */
export const PYTHON_CHECKER_CONFIG_FILES = [
	"pyrightconfig.json",
	"ty.toml",
] as const;

const PYTHON_SERVER: RootRule = {
	markers: [
		PYTHON_CHECKER_CONFIG_FILES,
		[
			".git",
			"pyproject.toml",
			"setup.py",
			"setup.cfg",
			"requirements.txt",
			"Pipfile",
			"poetry.lock",
		],
	],
	anchor: "workspace",
	workspace: "python-checker",
	fallback: {},
};

const CSHARP_SERVER: RootRule = {
	markers: [DOTNET_CSHARP_ROOT_MARKERS],
	anchor: "workspace",
	workspace: "dotnet-solution",
};

const COMPOSE_SERVER = lsp([COMPOSE_MARKERS, [".git"]]);
const GIT_ONLY_SERVER = lsp([[".git"]]);
const JS_PACKAGE_SERVER = lsp([JS_PACKAGE_MARKERS], { home: "refuse" });

/**
 * Every subject's rule, keyed `<kind>:<id>`:
 *
 * - `language:<kind>`: the file kind's package markers. The dispatch context's
 *   root (`resolveLanguageRootForFile`), and the rule of any runner or
 *   formatter with no row of its own.
 * - `runner:<tool>`: a runner's own markers on top of its file's language row,
 *   and the config anchor of a runner that resolves its config from its cwd
 *   (oxlint and ESLint by plugin path, #5541; mypy by `mypy_path` and because
 *   1.10 finds no `[tool.mypy]` above its cwd, #6086). Biome, ruff and pyright
 *   are not anchored: each finds a config above its cwd itself.
 * - `formatter:<name>`: the formatter's own config files, then `.gitignore`.
 * - `tool:<name>`: a whole-project scan (knip, vulture) that stops at a VCS
 *   boundary instead of climbing into an unrelated parent.
 * - `lsp:<id>`: a language server's rule; `serverRoot` in
 *   clients/lsp/server-roots.ts builds its async root from the row.
 */
export const ROOT_RULES: Readonly<Record<string, RootRule>> = {
	"language:jsts": marker([
		[
			"biome.json",
			"biome.jsonc",
			"package.json",
			"tsconfig.json",
			"jsconfig.json",
			"pnpm-workspace.yaml",
		],
	]),
	"language:python": marker([
		["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"],
	]),
	"language:go": marker([["go.work", "go.mod", "go.sum"]]),
	"language:rust": marker([["Cargo.toml"]]),
	"language:cxx": marker([
		[
			"compile_commands.json",
			"compile_flags.txt",
			".clangd",
			"CMakeLists.txt",
			"Makefile",
			"makefile",
			"meson.build",
			"build.ninja",
			".git",
		],
	]),
	"language:ruby": marker([["Gemfile", "Rakefile"]]),
	"language:yaml": marker([[".yamllint", ".yamllint.yml", ".yamllint.yaml"]]),
	"language:sql": marker([
		[".sqlfluff", "pyproject.toml", "setup.cfg", "tox.ini"],
	]),
	"language:php": marker([["composer.json", "composer.lock"]]),
	"language:prisma": marker([["prisma/schema.prisma", "schema.prisma"]]),
	"language:java": marker([JAVA_MODULE_MARKERS]),
	"language:kotlin": marker([["build.gradle.kts", "build.gradle", "pom.xml"]]),
	"language:lean": marker([LEAN_ROOT_MARKERS]),
	"language:swift": marker([["Package.swift"]]),
	"language:dart": marker([["pubspec.yaml"]]),
	"language:elixir": marker([["mix.exs"]]),
	"language:cue": marker([["cue.mod", ".git"]]),
	"language:gleam": marker([["gleam.toml"]]),
	"language:terraform": marker([[".terraform.lock.hcl"]]),
	"language:terragrunt": marker([TERRAGRUNT_FILENAMES]),
	"language:nix": marker([["flake.nix"]]),
	"language:toml": marker([["pyproject.toml", "Cargo.toml", "taplo.toml"]]),
	"language:csharp": marker([DOTNET_CSHARP_ROOT_MARKERS]),
	"language:fsharp": marker([DOTNET_FSHARP_ROOT_MARKERS]),

	"runner:ruff": marker([["ruff.toml", ".ruff.toml"]], { language: true }),
	"runner:oxlint": {
		markers: [[".oxlintrc.json", "oxlint.config.js"]],
		language: true,
		anchor: "config",
		config: "oxlint",
	},
	"runner:eslint": {
		markers: [],
		language: true,
		anchor: "config",
		config: "eslint",
	},
	"runner:mypy": {
		markers: [],
		language: true,
		anchor: "config",
		config: "mypy",
	},
	"runner:spellcheck/typos": marker([["_typos.toml", "typos.toml"]], {
		language: true,
	}),
	"runner:yamllint": marker([["yamllint.yaml", "yamllint.yml"]], {
		language: true,
	}),
	"runner:prettier": marker([[".prettierignore"]], { language: true }),

	"formatter:biome": marker([
		["biome.json", "biome.jsonc", "package.json", ".gitignore"],
	]),
	"formatter:prettier": marker([
		[
			".prettierrc",
			".prettierrc.json",
			".prettierrc.yaml",
			".prettierrc.yml",
			".prettierrc.js",
			".prettierrc.cjs",
			".prettierrc.mjs",
			"prettier.config.js",
			"prettier.config.cjs",
			"prettier.config.mjs",
			".prettierignore",
			"package.json",
			".gitignore",
		],
	]),
	"formatter:php-cs-fixer": marker([
		[".php-cs-fixer.php", ".php-cs-fixer.dist.php", ".gitignore"],
	]),
	"formatter:sqlfluff": marker([
		[".sqlfluff", "pyproject.toml", "setup.cfg", ".gitignore"],
	]),
	"formatter:oxfmt": marker([
		[
			"oxfmt.toml",
			".oxfmtrc.json",
			"vite-plus.json",
			"package.json",
			".gitignore",
		],
	]),
	"formatter:rustfmt": marker([
		["rustfmt.toml", ".rustfmt.toml", "Cargo.toml", ".gitignore"],
	]),
	"formatter:rubocop": marker([
		[".rubocop.yml", ".rubocop.yaml", ".gitignore"],
	]),
	"formatter:standardrb": marker([
		[".standard.yml", ".standard.yaml", ".gitignore"],
	]),
	"formatter:clang-format": marker([
		[".clang-format", "_clang-format", ".gitignore"],
	]),
	"formatter:stylua": marker([["stylua.toml", ".stylua.toml", ".gitignore"]]),
	"formatter:ocamlformat": marker([[".ocamlformat", ".gitignore"]]),
	"formatter:google-java-format": marker([
		[".google-java-format", ".editorconfig", ".gitignore"],
	]),
	"formatter:cljfmt": marker([
		[".cljfmt.edn", "cljfmt.edn", ".cljfmt", ".gitignore"],
	]),
	"formatter:cmake-format": marker([
		[
			".cmake-format",
			".cmake-format.yaml",
			".cmake-format.yml",
			".cmake-format.json",
			".cmake-format.py",
			"cmake-format.yaml",
			"cmake-format.yml",
			".editorconfig",
			".gitignore",
		],
	]),
	"formatter:psscriptanalyzer-format": marker([
		[
			"PSScriptAnalyzerSettings.psd1",
			"ScriptAnalyzerSettings.psd1",
			".gitignore",
		],
	]),
	"formatter:csharpier": marker([
		[
			".csharpierrc",
			".csharpierrc.json",
			".csharpierrc.yaml",
			".csharpierrc.yml",
			".gitignore",
		],
	]),
	"formatter:ormolu": marker([[".ormolu", ".gitignore"]]),
	"formatter:taplo": marker([["taplo.toml", ".taplo.toml", ".gitignore"]]),
	"formatter:terraform": marker([[".terraform.lock.hcl", ".gitignore"]]),
	"formatter:swiftformat": marker([[".swiftformat", ".gitignore"]]),
	"formatter:fantomas": marker([
		[".fantomasignore", ".editorconfig", ".gitignore"],
	]),
	"formatter:mix": marker([[".formatter.exs", ".gitignore"]]),
	"formatter:shfmt": marker([[".editorconfig", ".gitignore"]]),
	"formatter:ktlint": marker([[".editorconfig", ".gitignore"]]),
	"formatter:ktfmt": marker([
		[
			".editorconfig",
			".ktfmt",
			".ktfmt.kts",
			"build.gradle",
			"build.gradle.kts",
			"settings.gradle",
			"settings.gradle.kts",
			".gitignore",
		],
	]),
	"formatter:typstyle": marker([[".gitignore"]]),

	// #296/#250: a scan launched from a bare cwd never recurses an unrelated
	// parent, and never one at or above `$HOME`.
	"tool:knip": marker(
		[
			[
				"package.json",
				"knip.json",
				"knip.ts",
				"knip.config.js",
				"knip.config.ts",
			],
		],
		{ stopAt: [".git", ".hg", ".svn"] },
	),
	"tool:vulture": marker([["tox.ini"]], {
		language: "python",
		stopAt: [".git", ".hg", ".svn"],
	}),

	"lsp:typescript": {
		markers: [
			["tsconfig.json", "jsconfig.json"],
			[
				"package-lock.json",
				"bun.lockb",
				"bun.lock",
				"pnpm-lock.yaml",
				"aube-lock.yaml",
				"yarn.lock",
				"package.json",
			],
		],
		anchor: "workspace",
		workspace: "tsconfig",
	},
	"lsp:deno": marker([["deno.json", "deno.jsonc"]]),
	"lsp:python": PYTHON_SERVER,
	"lsp:python-jedi": PYTHON_SERVER,
	// gopls roots at the go.work that declares the module, so one server sees
	// the whole workspace; the climb stops at the session's cwd.
	"lsp:go": lsp([["go.work"], ["go.mod", "go.sum"], [".git"]], {
		bound: "session",
	}),
	"lsp:rust": {
		markers: [["Cargo.toml", "Cargo.lock"]],
		anchor: "workspace",
		workspace: "cargo-workspace",
	},
	"lsp:ruby": lsp([["Gemfile", ".ruby-version"], [".git"]]),
	"lsp:php": lsp([["composer.json", "composer.lock"]]),
	"lsp:powershell": GIT_ONLY_SERVER,
	"lsp:csharp": CSHARP_SERVER,
	"lsp:omnisharp": CSHARP_SERVER,
	"lsp:fsharp": marker([DOTNET_FSHARP_ROOT_MARKERS]),
	// The Java language row (#6086): jdtls read no `build.gradle.kts`, so a
	// Kotlin-DSL subproject under a Groovy root rooted at the root.
	"lsp:java": {
		markers: [JAVA_MODULE_MARKERS],
		anchor: "workspace",
		workspace: "maven-modules",
		fallback: {},
	},
	"lsp:kotlin": lsp([["build.gradle.kts", "build.gradle", "pom.xml"]]),
	"lsp:groovy": lsp([["build.gradle", "settings.gradle"]]),
	"lsp:lean": lsp([LEAN_ROOT_MARKERS]),
	"lsp:swift": marker([["Package.swift", "buildServer.json"]]),
	"lsp:dart": lsp([["pubspec.yaml"]]),
	"lsp:lua": marker([[".luarc.json", ".luarc.jsonc", ".luacheckrc"]]),
	"lsp:cpp": lsp([
		["compile_commands.json", ".clangd", "CMakeLists.txt", "Makefile"],
	]),
	"lsp:zig": lsp([["build.zig"]]),
	"lsp:haskell": marker([["stack.yaml", "cabal.project", "*.cabal"]]),
	"lsp:elixir": lsp([["mix.exs"]]),
	"lsp:expert": lsp([["mix.exs"]]),
	"lsp:gleam": lsp([["gleam.toml"]]),
	"lsp:tinymist": lsp([["typst.toml", ".git"]]),
	"lsp:marksman": lsp([[".marksman.toml", ".git"]]),
	"lsp:ocaml": marker([["dune-project", "opam"]]),
	"lsp:clojure": marker([["deps.edn", "project.clj"]]),
	"lsp:cue": lsp([["cue.mod", ".git"]]),
	"lsp:terraform": lsp([[".terraform.lock.hcl", ".terraform"]]),
	"lsp:nix": marker([["flake.nix"]]),
	"lsp:fish": GIT_ONLY_SERVER,
	"lsp:cmake": lsp([["CMakeLists.txt", ".git"]]),
	"lsp:docker": COMPOSE_SERVER,
	"lsp:docker-official": COMPOSE_SERVER,
	"lsp:yaml": lsp([
		[".yamllint", "yamllint.yml", "yamllint.yaml", "pyproject.toml"],
		[".git"],
	]),
	"lsp:json": lsp(
		[["package.json", "tsconfig.json", "jsconfig.json"], [".git"]],
		{
			bound: "session",
		},
	),
	"lsp:html": lsp([["package.json", "index.html", "vite.config.ts"]], {
		home: "refuse",
	}),
	"lsp:toml": lsp([["pyproject.toml", "Cargo.toml", "taplo.toml"], [".git"]]),
	"lsp:prisma": lsp([["prisma/schema.prisma", "schema.prisma"]]),
	"lsp:vue": JS_PACKAGE_SERVER,
	"lsp:svelte": JS_PACKAGE_SERVER,
	"lsp:css": lsp(
		[
			[
				"package.json",
				"postcss.config.js",
				"tailwind.config.js",
				"vite.config.ts",
			],
		],
		{ home: "refuse" },
	),
	"lsp:opengrep": GIT_ONLY_SERVER,
	"lsp:zizmor": GIT_ONLY_SERVER,
	"lsp:typos": GIT_ONLY_SERVER,
	"lsp:fallow": GIT_ONLY_SERVER,
	// A single-file server: no marker, so every file is hosted at its own
	// directory.
	"lsp:bash": lsp([]),
	"lsp:shuck": lsp([]),
	"lsp:ast-grep": marker([["sgconfig.yml", "sgconfig.yaml"]], {
		fallback: { nearest: [".git"] },
	}),
};

/** The subject kinds a rule key starts with. */
export type RootSubject =
	| `language:${string}`
	| `runner:${string}`
	| `formatter:${string}`
	| `tool:${string}`
	| `lsp:${string}`;

/** A formatter whose kind has no language row still stops at a `.gitignore`. */
const FORMATTER_DEFAULT: RootRule = marker([[".gitignore"]]);

const NO_RULE: RootRule = marker([]);

/** The language row of `file`'s kind, or of a named kind. */
function languageRule(kind: FileKind | undefined): RootRule | undefined {
	return kind ? ROOT_RULES[`language:${kind}`] : undefined;
}

/**
 * The rule `subject` reads for `file`: its own row, with the language row in
 * front when the row asks for it. A runner or formatter without a row reads
 * its file's language row; a formatter whose kind has none, `.gitignore`.
 */
export function rootRuleFor(subject: RootSubject, file?: string): RootRule {
	const own = ROOT_RULES[subject];
	const fileKind = file ? detectFileKind(path.resolve(file)) : undefined;
	if (own) {
		if (own.language === undefined) return own;
		const language = languageRule(
			own.language === true ? fileKind : own.language,
		);
		if (!language) return own;
		// Within one directory the language's markers are read first; one
		// group, so the nearest directory holding either list wins.
		const merged = [
			...new Set([...flatMarkers(language), ...flatMarkers(own)]),
		];
		return { ...own, markers: merged.length ? [merged] : [] };
	}
	if (subject.startsWith("language:")) return NO_RULE;
	if (subject.startsWith("runner:")) return languageRule(fileKind) ?? NO_RULE;
	if (subject.startsWith("formatter:")) {
		// A formatter with no row of its own reads the marker row of the runner
		// of the same name (ruff's `ruff.toml`), as the runner does, so the two
		// agree (#6287 r1 F1). A config-anchored runner row is not a formatter's
		// rule: the formatter keeps its marker climb.
		const runnerSubject: RootSubject = `runner:${subject.slice("formatter:".length)}`;
		if (ROOT_RULES[runnerSubject]?.anchor === "marker")
			return rootRuleFor(runnerSubject, file);
		const language = languageRule(fileKind);
		return language && flatMarkers(language).length
			? language
			: FORMATTER_DEFAULT;
	}
	return NO_RULE;
}

/** Every marker of a rule, strongest group first. */
export function flatMarkers(rule: RootRule): readonly string[] {
	return rule.markers.flat();
}

/** One shared marker vocabulary for `filePath`'s kind, extended by `runner`'s row. */
export function rootMarkersForFile(
	filePath: string,
	runner?: string,
): readonly string[] {
	if (!runner) {
		const kind = detectFileKind(path.resolve(filePath));
		const language = languageRule(kind);
		return language ? flatMarkers(language) : [];
	}
	return flatMarkers(rootRuleFor(`runner:${runner}`, filePath));
}

/** A language server's row; a server with no row has no rule to build. */
export function lspRootRule(id: string): RootRule | undefined {
	return ROOT_RULES[`lsp:${id}`];
}

const toolCwdGeneration = createGenerationSource("tool-cwd");
const logged = createGenerationMap("tool-cwd-resolution-log");

/** Pure key seam for resolution-log and runner-advisory identity. */
export function _toolCwdEphemeralKey(parts: readonly string[]): string {
	return parts.map(normalizeEphemeralMapKey).join("\0");
}

function syncGeneration(): void {
	if (toolCwdGeneration.current() === getDegradationLedgerGeneration()) return;
	logged.clear();
	while (toolCwdGeneration.current() < getDegradationLedgerGeneration()) {
		toolCwdGeneration.bump();
	}
}

/**
 * `walkUpDirs` resolves `startDir` and `homeDir` to path identities itself, so
 * the climb names the parents the kernel opens and a caller may pass a
 * spelling (#4689 item 6, #4966). `resolveToolCwd` hands over the directory
 * of the file's resolved target.
 */
function walkMarkerRoot(
	startDir: string,
	markers: readonly string[],
	homeDir: string,
	stopAt: readonly string[] = [],
): { root: string | null; marker?: string } {
	for (const current of walkUpDirs(startDir, { homeDir, maxDepth: 64 })) {
		for (const marker of markers) {
			const slash = toPosix(marker).lastIndexOf("/");
			const parent = slash >= 0 ? marker.slice(0, slash) : "";
			const basename = slash >= 0 ? marker.slice(slash + 1) : marker;
			const target = parent
				? path.join(current, ...parent.split("/").filter(Boolean))
				: current;
			let found = false;
			if (basename.includes("*")) {
				try {
					found = readdirSync(target, { withFileTypes: true }).some(
						(entry) =>
							(entry.isFile() || entry.isSymbolicLink()) &&
							nameMatchesMarkerGlob(entry.name, basename),
					);
				} catch {
					found = false;
				}
			} else {
				found = existsSync(path.join(target, basename));
			}
			if (found) return { root: current, marker };
		}
		if (stopAt.some((name) => existsSync(path.join(current, name))))
			return { root: null };
	}
	return { root: null };
}

function findMarkerRoot(
	startDir: string,
	markers: readonly string[],
	homeDir: string,
	stopAt?: readonly string[],
): { root: string | null; marker?: string } {
	syncGeneration();
	return walkMarkerRoot(startDir, markers, homeDir, stopAt);
}

function emitResolution(
	kind: ToolCwdKind,
	tool: string,
	cwd: string,
	reason: string,
): void {
	syncGeneration();
	const key = _toolCwdEphemeralKey([kind, tool, cwd, reason]);
	if (logged.current(key) !== 0) return;
	logged.bump(key);
	logExtension({
		subsystem: "tool-cwd",
		level: "debug",
		message: `cwd ${kind} ${tool} cwd=${cwd} reason=${reason}`,
	});
}

/**
 * Emit a constant runner advisory once per (tool, resolved root) per session
 * (#2811): the yamllint/stylelint/sqlfluff "no config detected" lines and
 * markdownlint's spawn-timeout cooldown notice logged once PER FILE at error
 * level — 17 lines in one session for one tool. The throttle shares the
 * resolution-log map and its ledger-generation reset, so `session_start`
 * re-arms it like every once-latch in this module. The message rides
 * `ctx.log` at debug level so the dispatch seam stays the one sink for
 * runner lines, with its own filePath/kind metadata.
 */
export function logRunnerAdvisoryOnce(
	ctx: { log(message: string, level?: ExtensionLogLevel): void },
	tool: string,
	root: string,
	message: string,
): void {
	syncGeneration();
	const key = _toolCwdEphemeralKey(["runner-advisory", tool, root]);
	if (logged.current(key) !== 0) return;
	logged.bump(key);
	ctx.log(message, "debug");
}

/**
 * Where the config climb stops (#5631). `cwd` is the file's language root, so a
 * root config above a nested package sits outside it; the session's root is
 * `projectRoot`. A project root that does not contain `cwd` says nothing about
 * this file's session, so the ceiling stays at `cwd`. One rule for every config
 * climb that bounds by the session (oxlint, ESLint, javac).
 */
export function configCeiling(cwd: string, projectRoot?: string): string {
	if (!projectRoot) return cwd;
	return isUnderDir(cwd, projectRoot) ? projectRoot : cwd;
}

/** Where a caller asks {@link resolveProjectRoot} to look, and what bounds it. */
export interface ProjectRootContext {
	/**
	 * The dispatch root: when the start lies inside it, a root outside it is
	 * no root. Unset, the climb is bounded by `$HOME` alone.
	 */
	cwd?: string;
	/** The session's root, the config climb's ceiling (#5631). */
	projectRoot?: string;
	homeDir?: string;
	/** Climb through `$HOME` up to the filesystem root (legacy config carriage). */
	allowHomeMarker?: boolean;
	/**
	 * A caller-owned marker list (a user-configured server, a test runner's
	 * spawn markers): it replaces the subject's row, and with it the anchor.
	 */
	rootMarkers?: readonly string[];
	/** `start` is a directory, and the climb starts at it, not its parent. */
	fromDir?: boolean;
}

/** A subject's project root, and the marker that named it. */
export interface ProjectRoot {
	root: string;
	marker: string;
	/** Set when a config anchor moved `root` off the marker's directory. */
	packageDir?: string;
}

/**
 * The project root of `start` for `subject`, by the subject's row in
 * {@link ROOT_RULES}: the nearest directory holding one of its markers
 * (strongest group first), moved to the tool's config directory when the row
 * is config-anchored. `undefined` when no marker names one inside the bounds;
 * the fallback (a `.git`, the dispatch root, the file's directory) is the
 * caller's: {@link resolveToolCwd} owns the spawn fallback. A `workspace` row's
 * hoist is code in its language server's module; this answer is the root its
 * hoist starts from.
 */
export function resolveProjectRoot(
	start: string,
	subject: RootSubject,
	ctx: ProjectRootContext = {},
): ProjectRoot | undefined {
	// #4689 item 6: the project is the one the file LIVES in, so the climb
	// starts at its identity's directory, and the home ceiling it compares
	// against is resolved on the same axis.
	const identity = realpathOrResolve(start);
	const startDir = ctx.fromDir ? identity : path.dirname(identity);
	const homeDir = ctx.homeDir ?? os.homedir();
	const homeCeiling = realpathOrResolve(homeDir);
	const dispatchRoot =
		ctx.cwd === undefined ? undefined : path.resolve(ctx.cwd);
	const insideDispatch =
		dispatchRoot !== undefined && isUnderDir(identity, dispatchRoot);
	const rule = ctx.rootMarkers
		? marker([ctx.rootMarkers])
		: rootRuleFor(subject, identity);
	const ceiling = ctx.allowHomeMarker
		? path.parse(homeCeiling).root
		: homeCeiling;
	for (const group of rule.markers) {
		if (!group.length) continue;
		const hit = findMarkerRoot(startDir, group, ceiling, rule.stopAt);
		if (!hit.root) continue;
		// A root outside the dispatch root is not this dispatch's project.
		if (insideDispatch && !isUnderDir(hit.root, dispatchRoot)) return undefined;
		const found: ProjectRoot = {
			root: hit.root,
			marker: hit.marker ?? (group[0] as string),
		};
		if (rule.anchor !== "config") return found;
		// #5541: a config outside the session is not the project's, so the
		// climb stops at the session's root (#5631: the project root, not the
		// package `ctx.cwd` names). The config seam climbs through `$HOME`, but
		// the ceiling here is exclusive: a home-level config is the user's,
		// never this project's.
		const anchor = findToolConfig(rule.config, hit.root, {
			homeDir,
			...(insideDispatch && dispatchRoot !== undefined
				? { ceiling: configCeiling(dispatchRoot, ctx.projectRoot) }
				: {}),
		});
		if (
			!anchor ||
			pathsEqual(anchor.dir, hit.root) ||
			pathsEqual(anchor.dir, homeCeiling)
		)
			return found;
		return {
			root: anchor.dir,
			marker: basename(anchor.file),
			packageDir: hit.root,
		};
	}
	return undefined;
}

/** Resolve every child process cwd/root through one bounded, synchronous seam. */
export function resolveToolCwd(
	kind: ToolCwdKind,
	tool: string,
	file: string,
	ctx: ToolCwdContext,
): ToolCwdResolution {
	if (ctx.serverRoot) {
		const rootPath = isWindowsPath(ctx.serverRoot) ? path.win32 : path;
		const serverRoot = rootPath.resolve(ctx.serverRoot);
		if (!ctx.suppressTelemetry)
			emitResolution(kind, tool, serverRoot, "server-root");
		return { cwd: serverRoot };
	}
	const dispatchRoot = path.resolve(ctx.cwd ?? process.cwd());
	const absoluteFile = realpathOrResolve(file);
	const fileDir = path.dirname(absoluteFile);
	const homeDir = ctx.homeDir ?? os.homedir();
	const homeCeiling = realpathOrResolve(homeDir);
	const insideDispatch = isUnderDir(absoluteFile, dispatchRoot);
	// A language server's sync answer reads the markers its caller carries
	// (its row's, or a user-configured server's own); its row is read by the
	// async engine (`serverRoot` in clients/lsp/server-roots.ts).
	const found = resolveProjectRoot(absoluteFile, `${kind}:${tool}`, {
		cwd: dispatchRoot,
		homeDir,
		...(ctx.projectRoot !== undefined && { projectRoot: ctx.projectRoot }),
		...(ctx.allowHomeMarker && { allowHomeMarker: true }),
		...(kind === "lsp"
			? { rootMarkers: ctx.rootMarkers ?? [] }
			: ctx.rootMarkers && { rootMarkers: ctx.rootMarkers }),
	});
	if (found) {
		if (!ctx.suppressTelemetry)
			emitResolution(kind, tool, found.root, `marker:${found.marker}`);
		return {
			cwd: found.root,
			marker: found.marker,
			...(found.packageDir !== undefined && { packageDir: found.packageDir }),
		};
	}
	const memo = ctx.toolCwdMemo;
	if (memo && memo.gitRoot === undefined) {
		const gitResult = findMarkerRoot(fileDir, [".git"], homeCeiling);
		memo.gitRoot =
			gitResult.root && isRealGitMarker(path.join(gitResult.root, ".git"))
				? gitResult.root
				: null;
	}
	const gitRoot =
		memo && memo.gitRoot !== undefined
			? memo.gitRoot
			: (() => {
					const gitResult = findMarkerRoot(fileDir, [".git"], homeCeiling);
					return gitResult.root &&
						isRealGitMarker(path.join(gitResult.root, ".git"))
						? gitResult.root
						: null;
				})();
	if (gitRoot && (insideDispatch ? isUnderDir(gitRoot, dispatchRoot) : true)) {
		if (!ctx.suppressTelemetry) emitResolution(kind, tool, gitRoot, "git-root");
		return { cwd: gitRoot, marker: ".git" };
	}
	if (insideDispatch) {
		if (kind === "formatter") {
			if (!ctx.suppressTelemetry)
				emitResolution(kind, tool, fileDir, "file-dir-fallback");
			if (!ctx.suppressTelemetry && !isUnderDir(fileDir, homeDir)) {
				recordDegradationOnce({
					kind: "tool-cwd-resolution",
					subject: tool,
					reason: `${kind}:home-cap:${absoluteFile}`,
				});
			}
			return { cwd: fileDir };
		}
		if (!ctx.suppressTelemetry)
			emitResolution(kind, tool, dispatchRoot, "dispatch-root");
		return { cwd: dispatchRoot };
	}
	const reason = isUnderDir(fileDir, homeDir)
		? "file-dir-fallback"
		: "home-cap";
	const fallback = isUnderDir(fileDir, homeDir) ? fileDir : homeDir;
	if (!ctx.suppressTelemetry)
		recordDegradationOnce({
			kind: "tool-cwd-resolution",
			subject: tool,
			reason: `${kind}:${reason}:${absoluteFile}`,
		});
	if (!ctx.suppressTelemetry) emitResolution(kind, tool, fallback, reason);
	return { cwd: fallback };
}

/** Runner-shaped adapter kept at the same seam for every runner consumer. */
export function resolveRunnerCwd(
	ctx: { cwd: string; filePath: string; projectRoot?: string },
	tool: string,
): string {
	return resolveToolCwd("runner", tool, ctx.filePath, ctx).cwd;
}

export function resolveRunnerCwdWithReason(
	ctx: { cwd: string; filePath: string; projectRoot?: string },
	tool: string,
): ToolCwdResolution {
	return resolveToolCwd("runner", tool, ctx.filePath, ctx);
}
