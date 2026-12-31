/**
 * File Kind Detection for pi-lens
 *
 * Centralized file type detection to avoid duplication across clients.
 * Maps file extensions and paths to semantic file kinds.
 */

import { extname, win32 } from "node:path";
import * as path from "node:path";
import { basenameForShape, isWindowsPath } from "./path-utils.js";
import { findNearestDirWithMarker } from "./workspace-topology.js";

// --- Types ---

export type FileKind =
	| "clojure" // Clojure
	| "cmake" // CMake
	| "csharp" // C#
	| "css" // CSS
	| "cue" // CUE
	| "cxx" // C/C++
	| "dart" // Dart
	| "docker" // Dockerfile
	| "elixir" // Elixir
	| "fish" // Fish shell
	| "fsharp" // F#
	| "gleam" // Gleam
	| "go" // Go
	| "groovy" // Groovy
	| "haskell" // Haskell
	| "helm-template" // Helm Go-template helper
	| "html" // HTML
	| "java" // Java
	| "json" // JSON
	| "jsts" // JavaScript/TypeScript/frameworks
	| "kotlin" // Kotlin
	| "lean" // Lean 4
	| "lua" // Lua
	| "markdown" // Markdown
	| "nix" // Nix
	| "ocaml" // OCaml
	| "php" // PHP
	| "powershell" // PowerShell
	| "prisma" // Prisma schema
	| "python" // Python
	| "ruby" // Ruby
	| "rust" // Rust
	| "shell" // Shell
	| "sql" // SQL
	| "swift" // Swift
	| "terraform" // Terraform
	| "terragrunt" // Terragrunt
	| "toml" // TOML
	| "yaml" // YAML
	| "zig"; // Zig

// --- Extension Maps ---

export const KIND_EXTENSIONS: Record<FileKind, readonly string[]> = {
	clojure: [".clj", ".cljc", ".cljs", ".edn"],
	cmake: [".cmake"],
	csharp: [".cs"],
	css: [".css", ".less", ".sass", ".scss"],
	cue: [".cue"],
	// From llvm-project/clang/lib/Driver/Types.cpp clang::driver::types::lookupTypeForExtension:
	cxx: [
		// C
		".c",
		".h",
		// C++
		".c++",
		".cc",
		".cp",
		".cpp",
		".cxx",
		".hh",
		".hpp",
		".hxx",
		// C++ include files
		".inl",
		".ipp",
		".tpp",
		".txx",
		// C++20 module interface files
		".c++m",
		".cppm",
		".cxxm",
		".ixx",
		// CUDA
		".cu",
		// HIP
		".hip",
		// CUDA/HIP header convention; clang's driver table omits `.cuh`, but
		// projects use it for C++ headers that must remain in the cxx kind (#2986).
		".cuh",
		// Objective-C
		".m",
		".mm",
		// OpenCL
		".cl",
		".clcpp",
	],
	dart: [".dart"],
	docker: [".dockerfile"],
	elixir: [".ex", ".exs"],
	fish: [".fish"],
	fsharp: [".fs", ".fsi", ".fsx"],
	gleam: [".gleam"],
	go: [".go"],
	groovy: [".groovy", ".gvy", ".gy", ".gsh"],
	haskell: [".hs", ".lhs"],
	"helm-template": [".tpl"],
	html: [".htm", ".html"],
	java: [".java"],
	json: [".json", ".json5", ".jsonc"],
	jsts: [
		".cjs",
		".cts",
		".js",
		".jsx",
		".mjs",
		".mts",
		".svelte",
		".ts",
		".tsx",
		".vue",
	],
	kotlin: [".kt", ".kts"],
	lean: [".lean"],
	lua: [".lua"],
	markdown: [".md", ".mdx"],
	nix: [".nix"],
	ocaml: [".ml", ".mli"],
	php: [".php"],
	powershell: [".ps1", ".psm1", ".psd1"],
	prisma: [".prisma"],
	python: [".py", ".pyi"],
	ruby: [".gemspec", ".rake", ".rb", ".ru"],
	rust: [".rs"],
	shell: [".bash", ".sh", ".zsh"],
	sql: [".sql"],
	swift: [".swift"],
	terraform: [".tf", ".tfvars"],
	terragrunt: [],
	toml: [".toml"],
	yaml: [".yaml", ".yml"],
	zig: [".zig", ".zon"],
};

/**
 * Whether a path has an extension registered for the given file kind. Unlike
 * `isFileKind` it ignores special file names, so `dockerfile.go` is still Go
 * to a compiler-facing check (#6376).
 */
export function hasKindExtension(filePath: string, kind: FileKind): boolean {
	const extension = extname(filePath).toLowerCase();
	return KIND_EXTENSIONS[kind].some((candidate) => candidate === extension);
}

// The ordinary JS/TS source family: the jsts kinds minus Vue/Svelte.
// Vue/Svelte files are classified as jsts for project-wide discovery, but
// their embedded-language contents are neither valid inputs for the
// tree-sitter fact providers nor source for the bulk scanners (jscpd and the
// startup count). madge keeps its own list
// (`MADGE_EXTENSIONS`, dependency-checker.ts): it reads what madge reads. #5446: this is the ONE
// answer to "is this a JS/TS source file" — a scanner that spells
// `ts|tsx|js|jsx` by hand leaves `.mts`/`.cts` (and `.mjs`/`.cjs`) out.
// Keep that one policy decision here so every provider and scanner agrees.
const JSTS_FACT_EXTENSIONS = new Set(
	KIND_EXTENSIONS.jsts.filter(
		(extension) => ![".vue", ".svelte"].includes(extension),
	),
);

/** Whether `filePath` is JS/TS source, by the registry's jsts extensions. */
export function isJstsFactFile(filePath: string): boolean {
	return JSTS_FACT_EXTENSIONS.has(extname(filePath).toLowerCase());
}

// Bash access tracking also accepts common text/config files which do not have
// a semantic FileKind. Every source extension is derived from KIND_EXTENSIONS;
// only this explicit legacy text/config allowlist lives outside that registry.
const NON_KIND_READABLE_EXTENSIONS = new Set([
	".txt",
	".env",
	".cfg",
	".conf",
	".ini",
	".xml",
]);

/** Whether bash file-access parsing should treat a path as source-like. */
export function isReadableSourceFile(filePath: string): boolean {
	const extension = extname(filePath).toLowerCase();
	return (
		Object.keys(KIND_EXTENSIONS).some((kind) =>
			hasKindExtension(filePath, kind as FileKind),
		) || NON_KIND_READABLE_EXTENSIONS.has(extension)
	);
}

// --- Shared Project Root Markers ---

/** Lake project markers shared by language-root and LSP-root discovery. */
export const LEAN_ROOT_MARKERS: readonly string[] = [
	"lakefile.lean",
	"lakefile.toml",
	"lean-toolchain",
];

/**
 * .NET project/solution root-marker globs (refs #895). Single source of truth
 * consumed by BOTH root-resolution subsystems — language-profile.ts
 * (PROJECT_MARKERS_BY_KIND), the language:<kind> rows of ROOT_RULES in
 * clients/tool-cwd.ts, and lsp/server.ts
 * (CSharpServer / OmniSharpServer / FSharpServer root detectors), plus the
 * dotnet test runner's detection and `dotnet-build`'s target pick (#4806) —
 * following the KIND_EXTENSIONS pattern: never hand-copy these lists, or a
 * private glob matcher for them, at a call site.
 * tests/clients/dotnet-root-markers.test.ts asserts both subsystems recognize
 * every marker here, so a call site drifting from this list fails CI.
 */
// The split a consumer that must prefer a solution over a lone project reads
// (`dispatch/runners/dotnet-build.ts`); the root markers are the two together.
export const DOTNET_CSHARP_PROJECT_MARKERS: readonly string[] = ["*.csproj"];
export const DOTNET_CSHARP_SOLUTION_MARKERS: readonly string[] = [
	"*.sln",
	"*.slnx",
];
export const DOTNET_CSHARP_ROOT_MARKERS: readonly string[] = [
	...DOTNET_CSHARP_PROJECT_MARKERS,
	...DOTNET_CSHARP_SOLUTION_MARKERS,
];
// A solution names projects of either language, so F# reads the C# solution
// list instead of its own copy (#6051: the copy held only `*.sln`). With
// `AutomaticWorkspaceInit` (#5904) fsautocomplete peeks its root through
// Ionide.ProjInfo's `WorkspacePeek`, which reads `.slnx` as it reads `.sln`.
export const DOTNET_FSHARP_ROOT_MARKERS: readonly string[] = [
	"*.fsproj",
	...DOTNET_CSHARP_SOLUTION_MARKERS,
];

// Groovy files that are named, not suffixed (#5235): the Jenkins pipeline
// entrypoint and the Gradle build scripts. Exact basenames: `build.gradle.kts`
// is Kotlin (`.kts`) and other `.gradle` names are not claimed. The registry's
// `groovy` entry takes its filenames from this list, so detection and language
// lookup share one declaration.
export const GROOVY_FILENAMES: readonly string[] = [
	"Jenkinsfile",
	"build.gradle",
	"settings.gradle",
];

/**
 * Terragrunt's unit/root entrypoint filenames, lowercase. Single source of truth
 * for every subsystem that has to agree on what counts as a terragrunt file —
 * SPECIAL_FILENAMES below, tool-policy.ts's linter and formatter policies,
 * formatters.ts's terragruntHclFormatter, and language-profile.ts's project/root
 * markers. Same rule as the .NET markers above: never hand-copy this list at a
 * call site. tests/clients/terragrunt-filenames.test.ts asserts every consumer
 * honors every name here, so a drifting call site fails CI.
 */
export const TERRAGRUNT_FILENAMES: readonly string[] = [
	"terragrunt.hcl",
	"root.hcl",
];

// Reverse map: extension → file kind (for fast lookup)
const EXT_TO_KIND = new Map<string, FileKind>();
for (const [kind, exts] of Object.entries(KIND_EXTENSIONS)) {
	for (const ext of exts) {
		EXT_TO_KIND.set(ext.toLowerCase(), kind as FileKind);
	}
	// Also register without leading dot
	for (const ext of exts) {
		if (ext.startsWith(".")) {
			EXT_TO_KIND.set(ext.slice(1).toLowerCase(), kind as FileKind);
		}
	}
}

// Special filenames that indicate a file kind. Exported so other seams that
// classify by basename (e.g. lsp/language.ts's language-id resolution) derive
// from this list instead of hand-keeping their own basename literals (#1594).
export const SPECIAL_FILENAMES: Array<{ pattern: RegExp; kind: FileKind }> = [
	{ pattern: /^CMakeLists\.txt$/i, kind: "cmake" },
	{ pattern: /^Makefile$/i, kind: "shell" },
	{ pattern: /^Dockerfile(\.\w+)?$/i, kind: "docker" },
	...TERRAGRUNT_FILENAMES.map((name) => ({
		pattern: new RegExp(`^${name.replaceAll(".", "\\.")}$`, "i"),
		kind: "terragrunt" as FileKind,
	})),
	...GROOVY_FILENAMES.map((name) => ({
		pattern: new RegExp(`^${name.replaceAll(".", "\\.")}$`, "i"),
		kind: "groovy" as FileKind,
	})),
];

// --- Detection Functions ---

/**
 * Helm renders YAML-looking files as Go templates before they become YAML.
 * Require the shared chart-root marker before promoting a YAML template, so
 * ordinary repositories can use a `templates/` directory without entering
 * Helm dispatch. `.tpl` remains extension-classified below.
 */
export function isHelmYamlTemplatePath(filePath: string): boolean {
	const templatesSegment = isWindowsPath(filePath)
		? /[\\/]templates[\\/]/i
		: /\/templates\//i;
	if (!templatesSegment.test(filePath) || !/\.ya?ml$/i.test(filePath)) {
		return false;
	}

	const pathApi = isWindowsPath(filePath) ? win32 : path;
	return Boolean(
		findNearestDirWithMarker(pathApi.dirname(filePath), "chartYamlPath"),
	);
}

/**
 * Detect the file kind from a file path.
 * Returns the semantic file kind or undefined if unknown.
 */
export function detectFileKind(filePath: string): FileKind | undefined {
	if (!filePath || typeof filePath !== "string") {
		return undefined;
	}

	if (isHelmYamlTemplatePath(filePath)) {
		return "helm-template";
	}

	// Check special filenames first
	const base = basenameForShape(filePath);
	for (const { pattern, kind } of SPECIAL_FILENAMES) {
		if (pattern.test(base)) {
			return kind;
		}
	}

	// Check by extension
	const ext = extname(filePath).toLowerCase();
	return EXT_TO_KIND.get(ext);
}

/**
 * Check if a file kind is supported by a specific tool or capability.
 *
 * @example
 * // Check if TypeScript file
 * if (isFileKind(filePath, "jsts")) { ... }
 *
 * // Check for multiple kinds
 * if (isFileKind(filePath, ["jsts", "python"])) { ... }
 */
export function isFileKind(
	filePath: string,
	kind: FileKind | FileKind[],
): boolean {
	const detected = detectFileKind(filePath);
	if (!detected) return false;

	if (Array.isArray(kind)) {
		return kind.includes(detected);
	}

	return detected === kind;
}

/**
 * Get all file kinds that match a given file extension.
 * Useful for listing which tools might handle a file.
 */
export function getFileKindsForExtension(ext: string): FileKind[] {
	const normalizedExt = ext.startsWith(".") ? ext : `.${ext}`;
	const kind = EXT_TO_KIND.get(normalizedExt.toLowerCase());
	return kind ? [kind] : [];
}

// --- Code vs non-code kind classification (#894 review) ---------------------
//
// Broadened enumeration made data/doc/markup kinds (json/yaml/markdown/…)
// visible to every project-wide walk. Those kinds must not outrank real
// program source wherever a capped budget or a "dominant language" ranking is
// involved: a TS repo with more .json/.yml than .ts files must still warm
// tsserver first (#203), and 2000 locale/fixture JSON files ahead of the code
// dirs must not exhaust a walk's file budget before any source file is seen.
// This partition is the single authority for that distinction — every FileKind
// MUST appear in exactly one of the two sets
// (tests/clients/scannable-extension-coverage.test.ts enforces it, so a newly
// registered kind cannot be silently unclassified).

/** Kinds that are hand-written program source — prioritized in capped walks
 * and in the dominant-language LSP warm ranking. */
export const CODE_KINDS: ReadonlySet<FileKind> = new Set<FileKind>([
	"clojure",
	"cmake",
	"csharp",
	"cue",
	"cxx",
	"dart",
	"docker",
	"elixir",
	"fish",
	"fsharp",
	"gleam",
	"go",
	"groovy",
	"haskell",
	"helm-template",
	"java",
	"jsts",
	"kotlin",
	"lean",
	"lua",
	"nix",
	"ocaml",
	"php",
	"powershell",
	"prisma",
	"python",
	"ruby",
	"rust",
	"shell",
	"sql",
	"swift",
	"terraform",
	"terragrunt",
	"zig",
]);

/** Code kinds whose files run or configure things but import no package. */
const NON_IMPORTING_KINDS: ReadonlySet<FileKind> = new Set<FileKind>([
	"cmake",
	"cue",
	"docker",
	"fish",
	"helm-template",
	"nix",
	"powershell",
	"prisma",
	"shell",
	"sql",
	"terraform",
	"terragrunt",
]);

/**
 * Whether a file can import another package, by extension. A capped walk for
 * dependents asks this, not `isCodeKindFile`: 20 SQL files would otherwise use
 * up the cap before the first source file (#6376).
 */
export function isImportingSourceFile(filePath: string): boolean {
	const kind = EXT_TO_KIND.get(extname(filePath).toLowerCase());
	return (
		kind !== undefined && CODE_KINDS.has(kind) && !NON_IMPORTING_KINDS.has(kind)
	);
}

/** Data/doc/markup/config kinds — still enumerated (that's #894's point), but
 * deprioritized against {@link CODE_KINDS} in budgeted walks and rankings. */
export const NON_CODE_KINDS: ReadonlySet<FileKind> = new Set<FileKind>([
	"css",
	"html",
	"json",
	"markdown",
	"toml",
	"yaml",
]);

/**
 * Check if a file path resolves to a {@link CODE_KINDS} kind. Undetectable
 * files (unknown extension, e.g. `.coffee` from SOURCE_PRECEDENCE) are
 * non-code.
 */
export function isCodeKindFile(filePath: string): boolean {
	const kind = detectFileKind(filePath);
	return kind !== undefined && CODE_KINDS.has(kind);
}

/**
 * Get human-readable description of a file kind.
 */
export function getFileKindLabel(kind: FileKind): string {
	const labels: Record<FileKind, string> = {
		jsts: "JavaScript/TypeScript",
		python: "Python",
		go: "Go",
		groovy: "Groovy",
		rust: "Rust",
		cxx: "C/C++",
		cmake: "CMake",
		shell: "Shell",
		json: "JSON",
		markdown: "Markdown",
		css: "CSS",
		yaml: "YAML",
		sql: "SQL",
		ruby: "Ruby",
		html: "HTML",
		docker: "Dockerfile",
		php: "PHP",
		powershell: "PowerShell",
		prisma: "Prisma",
		csharp: "C#",
		fish: "Fish shell",
		fsharp: "F#",
		java: "Java",
		kotlin: "Kotlin",
		lean: "Lean 4",
		swift: "Swift",
		dart: "Dart",
		lua: "Lua",
		zig: "Zig",
		haskell: "Haskell",
		"helm-template": "Helm template",
		elixir: "Elixir",
		gleam: "Gleam",
		ocaml: "OCaml",
		clojure: "Clojure",
		cue: "CUE",
		terraform: "Terraform",
		terragrunt: "Terragrunt",
		nix: "Nix",
		toml: "TOML",
	};
	return labels[kind] ?? kind;
}

/**
 * Get the language identifier for LSP/tools that use language IDs.
 */
export function getLanguageId(kind: FileKind): string {
	const languageIds: Record<FileKind, string> = {
		jsts: "typescript",
		python: "python",
		go: "go",
		groovy: "groovy",
		rust: "rust",
		cxx: "cpp",
		cmake: "cmake",
		shell: "shell",
		json: "json",
		markdown: "markdown",
		css: "css",
		yaml: "yaml",
		sql: "sql",
		ruby: "ruby",
		html: "html",
		docker: "dockerfile",
		php: "php",
		powershell: "powershell",
		prisma: "prisma",
		csharp: "csharp",
		fish: "fish",
		fsharp: "fsharp",
		java: "java",
		kotlin: "kotlin",
		lean: "lean",
		swift: "swift",
		dart: "dart",
		lua: "lua",
		zig: "zig",
		haskell: "haskell",
		"helm-template": "helm",
		elixir: "elixir",
		gleam: "gleam",
		ocaml: "ocaml",
		clojure: "clojure",
		cue: "cue",
		terraform: "terraform",
		terragrunt: "terragrunt",
		nix: "nix",
		toml: "toml",
	};
	return languageIds[kind] ?? "plaintext";
}
