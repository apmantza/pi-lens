/**
 * #6086 slice 1: the project-root agreement grid, through the real resolvers.
 *
 * One file per layout, and every resolver that picks a root for it: the
 * dispatch context (`resolveLanguageRootForFile`), the LSP server
 * (`resolveLspServerCwd`), each runner (`resolveRunnerCwdWithReason`), each
 * formatter (`resolveFormatterCwd`) and the config owner (`findToolConfig`).
 * A cell that differs from the layout's package root carries its reason in
 * the grid, either `deliberate` with the source that decides it or `defect`
 * with the issue that tracks it, so a moved cell is red and a new difference
 * must say why.
 *
 * The census half (below the grid) enumerates the resolvers themselves: every
 * LSP server, every formatter and every language kind. A server, formatter or
 * kind that is neither in a layout nor pinned in a census table is red, and so
 * is a pinned marker list that no longer matches the live one, so a new private
 * marker list cannot enter unseen. The sibling climbs (a new nearest-marker
 * walk anywhere in `clients/`) are the `project-root` row of the kernel
 * registry (`tests/support/kernel-registry.ts`).
 *
 * Recurrence: ten finders over seven marker lists answered one file with up
 * to four roots (the 2026-12-09 seam audit, probe 1). In the Python layout the
 * mypy runner ran below the `[tool.mypy]` it was gated on, and mypy 1.10 then
 * read no config and reported the file clean; the ruff runner and the ruff
 * formatter read two marker lists and picked two roots for one tool.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse } from "@ast-grep/napi";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	detectFileKind,
	KIND_EXTENSIONS,
	TERRAGRUNT_FILENAMES,
} from "../../clients/file-kinds.js";
import {
	ALL_FORMATTERS,
	resolveFormatterCwd,
} from "../../clients/formatters.js";
import { resolveLanguageRootForFile } from "../../clients/language-profile.js";
import {
	type LSPServerInfo,
	LSP_SERVERS,
	resolveLspServerCwd,
} from "../../clients/lsp/server.js";
import { serverRoot } from "../../clients/lsp/server-roots.js";
import { toPosix } from "../../clients/path-utils.js";
import {
	findToolConfig,
	type ToolConfigId,
} from "../../clients/tool-config-presence.js";
import {
	flatMarkers,
	lspRootRule,
	resolveRunnerCwdWithReason,
	ROOT_RULES,
	rootMarkersForFile,
} from "../../clients/tool-cwd.js";
import {
	cookedIdentifier,
	cookedString,
	lenient,
} from "../support/cooked-literal.js";
import {
	assertNonEmptyScan,
	listSourceFiles,
	readWalkedFile,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";
import {
	setupTestEnvironment,
	TEST_FIXTURE_ROOT_MARKER,
	useTrackedTempDirs,
} from "./test-utils.js";

useTrackedTempDirs("pi-lens-6086-");

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/**
 * Why a cell is off the package root: `deliberate` names the source that
 * decides it (an issue or the module), `defect` names the issue that tracks it
 * (written `{ defect: "#N: ..." }`; none is open since #6086 slice 2).
 */
type Reason = { deliberate: string } | { defect: string };

const deliberate = (text: string): Reason => ({ deliberate: text });

/** A cell's expected root, relative to the layout root; `why` when it is not the package. */
interface Cell {
	at: string;
	why?: Reason;
}

interface Layout {
	name: string;
	files: Record<string, string>;
	file: string;
	/** The directory the file's package marker names. */
	pkg: string;
	/** LSP server ids, resolved through the real registry. */
	servers: readonly string[];
	runners: readonly string[];
	formatters: readonly string[];
	configs: readonly ToolConfigId[];
	grid: Record<string, Cell>;
}

const SERVER_CONFIG_ROOT = deliberate(
	"#5978: the Python server reads its checker config only at its workspace root, so the config's directory roots it",
);
const CONFIG_OWNER = deliberate(
	"clients/tool-config-presence.ts: the config owner is where the tool's config lives, not a spawn root",
);
const MYPY_CONFIG_ANCHOR = deliberate(
	"#6086: mypy reads its config and resolves mypy_path from its cwd, so it runs where [tool.mypy] lives",
);
const ESLINT_CONFIG_ANCHOR = deliberate(
	"#5541: ESLint resolves its flat config from its cwd, so it runs where eslint.config.js lives",
);
const OXLINT_CONFIG_ANCHOR = deliberate(
	"#5541: oxlint resolves a plugin path in its config from its cwd, so it runs where the config lives",
);
const RUFF_MARKER_NOT_PYTHON = deliberate(
	"clients/tool-cwd.ts language:python: ruff.toml is the ruff tools' marker, not a Python project's, so the dispatch root stays the repository",
);
const FORMATTER_OWN_ROW = deliberate(
	"clients/tool-cwd.ts FORMATTER_MARKERS: the formatter's cwd is the nearest directory with its own config files, else the git root",
);

const LAYOUTS: readonly Layout[] = [
	{
		name: "python, checker config at the repo root",
		files: {
			"pyproject.toml":
				"[project]\nname = 'x'\n[tool.ruff]\nline-length = 100\n[tool.mypy]\nstrict = true\n",
			"pyrightconfig.json": "{}\n",
			"services/api/requirements.txt": "",
			"services/api/app/main.py": "import os\n",
		},
		file: "services/api/app/main.py",
		pkg: "services/api",
		servers: ["python", "python-jedi"],
		runners: ["pyright", "ruff", "mypy"],
		formatters: ["ruff", "black"],
		configs: ["pyright", "ruff", "mypy"],
		grid: {
			dispatch: { at: "services/api" },
			"lsp:python": { at: ".", why: SERVER_CONFIG_ROOT },
			"lsp:python-jedi": { at: ".", why: SERVER_CONFIG_ROOT },
			"runner:pyright": { at: "services/api" },
			"runner:ruff": { at: "services/api" },
			"runner:mypy": { at: ".", why: MYPY_CONFIG_ANCHOR },
			"formatter:ruff": { at: "services/api" },
			"formatter:black": { at: "services/api" },
			"config:pyright": { at: ".", why: CONFIG_OWNER },
			"config:ruff": { at: ".", why: CONFIG_OWNER },
			"config:mypy": { at: ".", why: CONFIG_OWNER },
		},
	},
	// #6287 r1 F1: the ruff formatter read only the Python row and lost the
	// ruff runner's `ruff.toml`, so a ruff.toml-only project's formatter ran at
	// the repository root while the runner ran in the project.
	{
		name: "python, ruff.toml is the only marker",
		files: {
			"proj/ruff.toml": "line-length = 100\n",
			"proj/src/pkg/a.py": "import os\n",
		},
		file: "proj/src/pkg/a.py",
		pkg: "proj",
		servers: [],
		runners: ["ruff"],
		formatters: ["ruff"],
		configs: ["ruff"],
		grid: {
			dispatch: { at: ".", why: RUFF_MARKER_NOT_PYTHON },
			"runner:ruff": { at: "proj" },
			"formatter:ruff": { at: "proj" },
			"config:ruff": { at: "proj" },
		},
	},
	{
		name: "python, no checker config",
		files: {
			"pyproject.toml": "[project]\nname = 'x'\n",
			"services/api/requirements.txt": "",
			"services/api/app/main.py": "import os\n",
		},
		file: "services/api/app/main.py",
		pkg: "services/api",
		servers: ["python"],
		runners: ["pyright", "ruff", "mypy"],
		formatters: ["ruff", "black"],
		configs: ["pyright", "ruff", "mypy"],
		grid: {
			dispatch: { at: "services/api" },
			"lsp:python": { at: "services/api" },
			"runner:pyright": { at: "services/api" },
			"runner:ruff": { at: "services/api" },
			"runner:mypy": { at: "services/api" },
			"formatter:ruff": { at: "services/api" },
			"formatter:black": { at: "services/api" },
			"config:pyright": { at: "none", why: CONFIG_OWNER },
			"config:ruff": { at: "none", why: CONFIG_OWNER },
			"config:mypy": { at: "none", why: CONFIG_OWNER },
		},
	},
	{
		name: "TypeScript monorepo, shared configs at the root",
		files: {
			"package.json": '{ "private": true }\n',
			"pnpm-workspace.yaml": "packages: ['packages/*']\n",
			"biome.json": "{}\n",
			"tsconfig.json": "{}\n",
			"eslint.config.js": "export default [];\n",
			".prettierrc": "{}\n",
			"packages/web/package.json": '{ "name": "web" }\n',
			"packages/web/src/a.ts": "export const a = 1;\n",
		},
		file: "packages/web/src/a.ts",
		pkg: "packages/web",
		servers: ["typescript"],
		runners: ["biome", "eslint", "oxlint"],
		formatters: ["biome", "prettier"],
		configs: ["eslint", "biome", "prettier"],
		grid: {
			dispatch: { at: "packages/web" },
			"lsp:typescript": { at: "packages/web" },
			"runner:biome": { at: "packages/web" },
			"runner:eslint": { at: ".", why: ESLINT_CONFIG_ANCHOR },
			"runner:oxlint": { at: "packages/web" },
			"formatter:biome": { at: "packages/web" },
			"formatter:prettier": { at: "packages/web" },
			"config:eslint": { at: ".", why: CONFIG_OWNER },
			"config:biome": { at: ".", why: CONFIG_OWNER },
			"config:prettier": { at: ".", why: CONFIG_OWNER },
		},
	},
	{
		name: "TypeScript workspace, oxlint and ESLint configs at the root, tsconfig nested",
		files: {
			"package.json": '{ "private": true, "workspaces": ["packages/*"] }\n',
			".oxlintrc.json": "{}\n",
			"eslint.config.js": "export default [];\n",
			"packages/web/package.json": '{ "name": "web" }\n',
			"packages/web/tsconfig.json": "{}\n",
			"packages/web/src/a.ts": "export const a = 1;\n",
		},
		file: "packages/web/src/a.ts",
		pkg: "packages/web",
		servers: ["typescript"],
		runners: ["eslint", "oxlint"],
		formatters: ["prettier"],
		configs: ["eslint", "oxlint"],
		grid: {
			dispatch: { at: "packages/web" },
			"lsp:typescript": { at: "packages/web" },
			"runner:eslint": { at: ".", why: ESLINT_CONFIG_ANCHOR },
			"runner:oxlint": { at: ".", why: OXLINT_CONFIG_ANCHOR },
			"formatter:prettier": { at: "packages/web" },
			"config:eslint": { at: ".", why: CONFIG_OWNER },
			"config:oxlint": { at: ".", why: CONFIG_OWNER },
		},
	},
	{
		name: "TypeScript workspace, nested package with its own tsconfig, ESLint and oxlint configs",
		files: {
			"package.json": '{ "private": true, "workspaces": ["packages/*"] }\n',
			"tsconfig.json": "{}\n",
			".oxlintrc.json": "{}\n",
			"eslint.config.js": "export default [];\n",
			"biome.json": "{}\n",
			"packages/web/package.json": '{ "name": "web" }\n',
			"packages/web/tsconfig.json": "{}\n",
			"packages/web/.oxlintrc.json": "{}\n",
			"packages/web/eslint.config.js": "export default [];\n",
			"packages/web/src/a.ts": "export const a = 1;\n",
		},
		file: "packages/web/src/a.ts",
		pkg: "packages/web",
		servers: ["typescript"],
		runners: ["biome", "eslint", "oxlint"],
		formatters: ["biome", "prettier"],
		configs: ["eslint", "oxlint", "biome"],
		grid: {
			dispatch: { at: "packages/web" },
			"lsp:typescript": { at: "packages/web" },
			"runner:biome": { at: "packages/web" },
			"runner:eslint": { at: "packages/web" },
			"runner:oxlint": { at: "packages/web" },
			"formatter:biome": { at: "packages/web" },
			"formatter:prettier": { at: "packages/web" },
			"config:eslint": { at: "packages/web" },
			"config:oxlint": { at: "packages/web" },
			"config:biome": { at: ".", why: CONFIG_OWNER },
		},
	},
	{
		// The config-versus-tooling arm of the TypeScript root: a tsconfig.json
		// below the nearest package.json governs its own files (#1412).
		name: "TypeScript package with a tsconfig below its package.json",
		files: {
			"package.json": '{ "private": true }\n',
			"packages/web/package.json": '{ "name": "web" }\n',
			"packages/web/src/feature/tsconfig.json": "{}\n",
			"packages/web/src/feature/a.ts": "export const a = 1;\n",
		},
		file: "packages/web/src/feature/a.ts",
		pkg: "packages/web/src/feature",
		servers: ["typescript"],
		runners: ["biome"],
		formatters: ["prettier"],
		configs: [],
		grid: {
			dispatch: { at: "packages/web/src/feature" },
			"lsp:typescript": { at: "packages/web/src/feature" },
			"runner:biome": { at: "packages/web/src/feature" },
			"formatter:prettier": { at: "packages/web", why: FORMATTER_OWN_ROW },
		},
	},
	{
		name: "Go workspace",
		files: {
			"go.work": "go 1.22\nuse ./services/x\n",
			".golangci.yml": "",
			"services/x/go.mod": "module x\n",
			"services/x/cmd/main.go": "package main\n",
		},
		file: "services/x/cmd/main.go",
		pkg: "services/x",
		servers: ["go"],
		runners: ["go-vet", "golangci-lint"],
		formatters: ["gofmt"],
		configs: ["golangci-lint"],
		grid: {
			dispatch: { at: "services/x" },
			"lsp:go": {
				at: ".",
				why: deliberate(
					"clients/lsp/servers/simple.ts: gopls roots at the go.work that declares the module, so one server sees the whole workspace",
				),
			},
			"runner:go-vet": { at: "services/x" },
			"runner:golangci-lint": { at: "services/x" },
			"formatter:gofmt": { at: "services/x" },
			"config:golangci-lint": { at: ".", why: CONFIG_OWNER },
		},
	},
	{
		name: "Go module nested in a module, no go.work",
		files: {
			"go.mod": "module root\n",
			".golangci.yml": "",
			"services/x/go.mod": "module x\n",
			"services/x/cmd/main.go": "package main\n",
		},
		file: "services/x/cmd/main.go",
		pkg: "services/x",
		servers: ["go"],
		runners: ["go-vet", "golangci-lint"],
		formatters: ["gofmt"],
		configs: ["golangci-lint"],
		grid: {
			dispatch: { at: "services/x" },
			"lsp:go": { at: "services/x" },
			"runner:go-vet": { at: "services/x" },
			"runner:golangci-lint": { at: "services/x" },
			"formatter:gofmt": { at: "services/x" },
			"config:golangci-lint": { at: ".", why: CONFIG_OWNER },
		},
	},
	{
		name: "Rust workspace",
		files: {
			"Cargo.toml": '[workspace]\nmembers = ["crates/a"]\n',
			"rustfmt.toml": "",
			"crates/a/Cargo.toml": "[package]\nname = 'a'\n",
			"crates/a/src/lib.rs": "\n",
		},
		file: "crates/a/src/lib.rs",
		pkg: "crates/a",
		servers: ["rust"],
		runners: ["rust-clippy"],
		formatters: ["rustfmt"],
		configs: [],
		grid: {
			dispatch: { at: "crates/a" },
			"lsp:rust": {
				at: ".",
				why: deliberate(
					"#1671: rust-analyzer hoists to the workspace manifest that lists the crate",
				),
			},
			"runner:rust-clippy": { at: "crates/a" },
			"formatter:rustfmt": { at: "crates/a" },
		},
	},
	{
		name: "Maven multi-module",
		files: {
			"pom.xml":
				"<project><modules><module>core</module></modules></project>\n",
			"core/pom.xml": "<project></project>\n",
			"core/src/main/java/App.java": "class App {}\n",
		},
		file: "core/src/main/java/App.java",
		pkg: "core",
		servers: ["java"],
		runners: ["javac", "spotbugs"],
		formatters: ["google-java-format"],
		configs: ["javaBuild"],
		grid: {
			dispatch: { at: "core" },
			"lsp:java": {
				at: ".",
				why: deliberate(
					"#1671: jdtls hoists through the parent pom whose <modules> declares the module (clients/lsp/servers/jvm.ts)",
				),
			},
			"runner:javac": { at: "core" },
			"runner:spotbugs": { at: "core" },
			"formatter:google-java-format": { at: ".", why: FORMATTER_OWN_ROW },
			"config:javaBuild": { at: "core" },
		},
	},
	{
		name: "Gradle multi-project, Groovy DSL",
		files: {
			"settings.gradle": "include 'app'\n",
			"build.gradle": "\n",
			"app/build.gradle": "\n",
			"app/src/main/java/App.java": "class App {}\n",
		},
		file: "app/src/main/java/App.java",
		pkg: "app",
		servers: ["java"],
		runners: ["javac", "spotbugs"],
		formatters: ["google-java-format"],
		configs: ["javaBuild"],
		grid: {
			dispatch: { at: "app" },
			"lsp:java": { at: "app" },
			"runner:javac": { at: "app" },
			"runner:spotbugs": { at: "app" },
			"formatter:google-java-format": { at: ".", why: FORMATTER_OWN_ROW },
			"config:javaBuild": { at: "app" },
		},
	},
	{
		name: "Gradle multi-project, Groovy root over a Kotlin-DSL subproject",
		files: {
			"settings.gradle": "include 'app'\n",
			"build.gradle": "\n",
			"app/build.gradle.kts": "\n",
			"app/src/main/java/App.java": "class App {}\n",
		},
		file: "app/src/main/java/App.java",
		pkg: "app",
		servers: ["java"],
		runners: ["javac", "spotbugs"],
		formatters: ["google-java-format"],
		configs: ["javaBuild"],
		grid: {
			dispatch: { at: "app" },
			// #6086 slice 2: jdtls reads the Java language row, which names
			// build.gradle.kts, so the subproject roots it as every runner does.
			"lsp:java": { at: "app" },
			"runner:javac": { at: "app" },
			"runner:spotbugs": { at: "app" },
			"formatter:google-java-format": { at: ".", why: FORMATTER_OWN_ROW },
			"config:javaBuild": { at: "app" },
		},
	},
	{
		// jdtls reads the Java language row, so the subproject's
		// build.gradle.kts roots it (#6086 slice 2).
		name: "Gradle multi-project, pure Kotlin DSL",
		files: {
			"settings.gradle.kts": 'include("app")\n',
			"build.gradle.kts": "\n",
			"app/build.gradle.kts": "\n",
			"app/src/main/java/App.java": "class App {}\n",
		},
		file: "app/src/main/java/App.java",
		pkg: "app",
		servers: ["java"],
		runners: ["javac", "spotbugs"],
		formatters: ["google-java-format"],
		configs: ["javaBuild"],
		grid: {
			dispatch: { at: "app" },
			"lsp:java": { at: "app" },
			"runner:javac": { at: "app" },
			"runner:spotbugs": { at: "app" },
			"formatter:google-java-format": { at: ".", why: FORMATTER_OWN_ROW },
			"config:javaBuild": { at: "app" },
		},
	},
	{
		name: "C# solution with a nested project",
		files: {
			"App.sln":
				'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Lib", "src\\Lib\\Lib.csproj", "{11111111-1111-1111-1111-111111111111}"\nEndProject\n',
			"src/Lib/Lib.csproj": "<Project />\n",
			"src/Lib/Class1.cs": "class Class1 {}\n",
		},
		file: "src/Lib/Class1.cs",
		pkg: "src/Lib",
		servers: ["csharp", "omnisharp"],
		runners: ["dotnet-build"],
		formatters: ["csharpier"],
		configs: ["csharpier"],
		grid: {
			dispatch: { at: "src/Lib" },
			"lsp:csharp": {
				at: ".",
				why: deliberate(
					"#5937: csharp-ls hoists to the solution folder whose .sln lists the project, so one server sees the solution",
				),
			},
			"lsp:omnisharp": {
				at: ".",
				why: deliberate(
					"#5937: OmniSharp shares CSharpWorkspaceRoot with csharp-ls (clients/lsp/servers/dotnet.ts)",
				),
			},
			"runner:dotnet-build": { at: "src/Lib" },
			"formatter:csharpier": { at: ".", why: FORMATTER_OWN_ROW },
			"config:csharpier": { at: "none", why: CONFIG_OWNER },
		},
	},
];

function build(layout: Layout): { root: string; home: string } {
	// `home` is the container and the project sits one level below it: the
	// ceiling every walk compares against is exclusive, so the project root
	// stays inside it, and nothing resolves a real home (`$HOME`, `PI_LENS_HOME`
	// and `PILENS_DATA_DIR` are stubbed to it below).
	const home = setupTestEnvironment("pi-lens-6086-", {
		rootMarker: false,
	}).tmpDir;
	const root = path.join(home, "project");
	// A repository root as production sees one: the walks accept a `.git` that
	// holds a HEAD, not an empty directory.
	fs.mkdirSync(path.join(root, TEST_FIXTURE_ROOT_MARKER), { recursive: true });
	fs.writeFileSync(
		path.join(root, TEST_FIXTURE_ROOT_MARKER, "HEAD"),
		"ref: refs/heads/main\n",
	);
	for (const [rel, text] of Object.entries(layout.files)) {
		const file = path.join(root, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
	return { root, home };
}

/** Every resolver's answer for the layout's file, relative to its root. */
async function liveGrid(
	layout: Layout,
	root: string,
	home: string,
): Promise<Record<string, string>> {
	// Posix spelling, so one table holds on a win32 runner too.
	const rel = (dir: string | undefined) =>
		dir === undefined ? "none" : toPosix(path.relative(root, dir)) || ".";
	const file = path.join(root, layout.file);
	// Production: the session cwd is the project root, and the LSP ceiling reads it.
	vi.spyOn(process, "cwd").mockReturnValue(root);
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("PI_LENS_HOME", path.join(home, ".pi-lens-home"));
	vi.stubEnv("PILENS_DATA_DIR", path.join(home, ".pi-lens-data"));
	const languageRoot = resolveLanguageRootForFile(file, root);
	const grid: Record<string, string> = { dispatch: rel(languageRoot) };
	for (const id of layout.servers) {
		const server = serverById(id);
		if (!server) throw new Error(`no LSP server ${id}`);
		grid[`lsp:${id}`] = rel(await resolveLspServerCwd(server, file, root));
	}
	for (const tool of layout.runners)
		grid[`runner:${tool}`] = rel(
			resolveRunnerCwdWithReason(
				{ cwd: languageRoot, filePath: file, projectRoot: root },
				tool,
			).cwd,
		);
	for (const tool of layout.formatters)
		grid[`formatter:${tool}`] = rel(resolveFormatterCwd(file, tool, home));
	for (const tool of layout.configs)
		grid[`config:${tool}`] = rel(
			findToolConfig(tool, path.dirname(file), { homeDir: home })?.dir,
		);
	return grid;
}

/** A reason names its source: an issue, or a module of this repository. */
const REASON_SOURCE = /#\d{3,}|\bclients\/[\w./-]+/;
const DEFECT_ISSUE = /#\d{3,}/;

function reasonText(reason: Reason): string {
	return "deliberate" in reason ? reason.deliberate : reason.defect;
}

describe("project-root agreement grid (#6086)", () => {
	it.each(LAYOUTS)(
		"$name: every resolver picks the grid's root",
		async (layout) => {
			const { root, home } = build(layout);
			const expected = Object.fromEntries(
				Object.entries(layout.grid).map(([cell, { at }]) => [cell, at]),
			);
			expect(await liveGrid(layout, root, home)).toEqual(expected);
		},
	);

	it.each(LAYOUTS)(
		"$name: every cell off the package root says why, and only those",
		(layout) => {
			const unexplained = Object.entries(layout.grid)
				.filter(([, cell]) => cell.at !== layout.pkg && !cell.why)
				.map(([name]) => name);
			expect(unexplained).toEqual([]);
			// A reason on a cell that agrees is a stale reason: the difference it
			// explained is gone, so the line must go with it.
			const stale = Object.entries(layout.grid)
				.filter(([, cell]) => cell.at === layout.pkg && cell.why)
				.map(([name]) => name);
			expect(stale).toEqual([]);
		},
	);

	it.each(LAYOUTS)("$name: every reason names its source", (layout) => {
		const unsourced = Object.entries(layout.grid)
			.filter(([, cell]) => {
				if (!cell.why) return false;
				const pattern = "defect" in cell.why ? DEFECT_ISSUE : REASON_SOURCE;
				return !pattern.test(reasonText(cell.why));
			})
			.map(([name]) => name);
		expect(unsourced).toEqual([]);
	});

	it("every layout's file is in its own tree", () => {
		for (const layout of LAYOUTS)
			expect(Object.keys(layout.files), layout.name).toContain(layout.file);
	});
});

// ── The census: every resolver and marker list the grid must know ───────────

/**
 * One LSP server's root rule as its row declares it: the marker list the
 * nearest-marker climb reads, and the traits that decide what an empty or
 * refused root means (`requiresProjectRoot`, `spawnNeedsProjectFile`,
 * `looseFileRoot`) and who answers when it declines (`fallbackFor`). The
 * workspace hoist (go.work, a cargo workspace, Maven modules, a solution, the
 * Python checker config) and the config anchor are code, not data: each is one
 * cell of a layout above, so a rule that changes shape moves a cell.
 */
interface ServerRootRule {
	markers: readonly string[];
	requiresProjectRoot?: true;
	spawnNeedsProjectFile?: true;
	looseFileRoot?: "decline";
	fallbackFor?: string;
}

/**
 * Every LSP server that declares a root marker list, gridded or not. A new
 * server, or any change to a list or a trait, is red until this line changes
 * with it, so a new private marker list is a reviewed line.
 */
const SERVER_ROOT_RULES: Readonly<Record<string, ServerRootRule>> = {
	typescript: {
		markers: [
			"tsconfig.json",
			"jsconfig.json",
			"package-lock.json",
			"bun.lockb",
			"bun.lock",
			"pnpm-lock.yaml",
			"aube-lock.yaml",
			"yarn.lock",
			"package.json",
		],
	},
	deno: { markers: ["deno.json", "deno.jsonc"], fallbackFor: "typescript" },
	python: {
		markers: [
			"pyrightconfig.json",
			"ty.toml",
			".git",
			"pyproject.toml",
			"setup.py",
			"setup.cfg",
			"requirements.txt",
			"Pipfile",
			"poetry.lock",
		],
	},
	"python-jedi": {
		markers: [
			"pyrightconfig.json",
			"ty.toml",
			".git",
			"pyproject.toml",
			"setup.py",
			"setup.cfg",
			"requirements.txt",
			"Pipfile",
			"poetry.lock",
		],
		fallbackFor: "python",
	},
	go: { markers: ["go.work", "go.mod", "go.sum", ".git"] },
	rust: { markers: ["Cargo.toml", "Cargo.lock"], requiresProjectRoot: true },
	ruby: { markers: ["Gemfile", ".ruby-version", ".git"] },
	php: { markers: ["composer.json", "composer.lock"] },
	powershell: { markers: [".git"] },
	csharp: {
		markers: ["*.csproj", "*.sln", "*.slnx"],
		requiresProjectRoot: true,
		spawnNeedsProjectFile: true,
	},
	omnisharp: {
		markers: ["*.csproj", "*.sln", "*.slnx"],
		requiresProjectRoot: true,
		fallbackFor: "csharp",
	},
	fsharp: {
		markers: ["*.fsproj", "*.sln", "*.slnx"],
		requiresProjectRoot: true,
	},
	java: {
		markers: ["pom.xml", "build.gradle", "build.gradle.kts", ".classpath"],
	},
	kotlin: { markers: ["build.gradle.kts", "build.gradle", "pom.xml"] },
	groovy: { markers: ["build.gradle", "settings.gradle"] },
	lean: {
		markers: ["lakefile.lean", "lakefile.toml", "lean-toolchain"],
		requiresProjectRoot: true,
	},
	swift: { markers: ["Package.swift", "buildServer.json"] },
	dart: { markers: ["pubspec.yaml"] },
	lua: { markers: [".luarc.json", ".luarc.jsonc", ".luacheckrc"] },
	cpp: {
		markers: ["compile_commands.json", ".clangd", "CMakeLists.txt", "Makefile"],
	},
	zig: { markers: ["build.zig"] },
	haskell: { markers: ["stack.yaml", "cabal.project", "*.cabal"] },
	elixir: { markers: ["mix.exs"] },
	expert: { markers: ["mix.exs"], fallbackFor: "elixir" },
	gleam: { markers: ["gleam.toml"] },
	tinymist: { markers: ["typst.toml", ".git"] },
	marksman: { markers: [".marksman.toml", ".git"] },
	ocaml: { markers: ["dune-project", "opam"] },
	clojure: { markers: ["deps.edn", "project.clj"] },
	cue: { markers: ["cue.mod", ".git"] },
	terraform: { markers: [".terraform.lock.hcl", ".terraform"] },
	nix: { markers: ["flake.nix"] },
	fish: { markers: [".git"] },
	cmake: { markers: ["CMakeLists.txt", ".git"] },
	docker: {
		markers: [
			"docker-compose.yml",
			"docker-compose.yaml",
			"compose.yml",
			"compose.yaml",
			".git",
		],
	},
	"docker-official": {
		markers: [
			"docker-compose.yml",
			"docker-compose.yaml",
			"compose.yml",
			"compose.yaml",
			".git",
		],
		fallbackFor: "docker",
	},
	yaml: {
		markers: [
			".yamllint",
			"yamllint.yml",
			"yamllint.yaml",
			"pyproject.toml",
			".git",
		],
	},
	json: { markers: ["package.json", "tsconfig.json", "jsconfig.json", ".git"] },
	html: { markers: ["package.json", "index.html", "vite.config.ts"] },
	toml: { markers: ["pyproject.toml", "Cargo.toml", "taplo.toml", ".git"] },
	prisma: { markers: ["prisma/schema.prisma", "schema.prisma"] },
	vue: {
		markers: [
			"package.json",
			"package-lock.json",
			"bun.lockb",
			"bun.lock",
			"pnpm-lock.yaml",
			"aube-lock.yaml",
			"yarn.lock",
		],
		fallbackFor: "typescript",
	},
	svelte: {
		markers: [
			"package.json",
			"package-lock.json",
			"bun.lockb",
			"bun.lock",
			"pnpm-lock.yaml",
			"aube-lock.yaml",
			"yarn.lock",
		],
	},
	css: {
		markers: [
			"package.json",
			"postcss.config.js",
			"tailwind.config.js",
			"vite.config.ts",
		],
	},
	opengrep: { markers: [".git"], looseFileRoot: "decline" },
	"ast-grep": {
		markers: ["sgconfig.yml", "sgconfig.yaml"],
		looseFileRoot: "decline",
	},
	zizmor: { markers: [".git"], looseFileRoot: "decline" },
	typos: { markers: [".git"], looseFileRoot: "decline" },
	fallow: { markers: [".git"], looseFileRoot: "decline" },
};

/**
 * The servers that declare no root marker list, so the root is the file's own
 * directory: no marker list to disagree with, and a new one is a new decision.
 */
const SERVERS_WITHOUT_MARKERS: ReadonlySet<string> = new Set(["bash", "shuck"]);

/**
 * Every `FORMATTER_MARKERS` row (`clients/tool-cwd.ts`): the files a
 * formatter's own cwd climb reads before it falls to the git root. A row that
 * gains or loses a file, or a new row, is red here.
 */
const FORMATTER_ROWS: Readonly<Record<string, readonly string[]>> = {
	biome: ["biome.json", "biome.jsonc", "package.json", ".gitignore"],
	prettier: [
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
	"php-cs-fixer": [".php-cs-fixer.php", ".php-cs-fixer.dist.php", ".gitignore"],
	sqlfluff: [".sqlfluff", "pyproject.toml", "setup.cfg", ".gitignore"],
	oxfmt: [
		"oxfmt.toml",
		".oxfmtrc.json",
		"vite-plus.json",
		"package.json",
		".gitignore",
	],
	rustfmt: ["rustfmt.toml", ".rustfmt.toml", "Cargo.toml", ".gitignore"],
	rubocop: [".rubocop.yml", ".rubocop.yaml", ".gitignore"],
	standardrb: [".standard.yml", ".standard.yaml", ".gitignore"],
	"clang-format": [".clang-format", "_clang-format", ".gitignore"],
	stylua: ["stylua.toml", ".stylua.toml", ".gitignore"],
	ocamlformat: [".ocamlformat", ".gitignore"],
	"google-java-format": [".google-java-format", ".editorconfig", ".gitignore"],
	cljfmt: [".cljfmt.edn", "cljfmt.edn", ".cljfmt", ".gitignore"],
	"cmake-format": [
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
	"psscriptanalyzer-format": [
		"PSScriptAnalyzerSettings.psd1",
		"ScriptAnalyzerSettings.psd1",
		".gitignore",
	],
	csharpier: [
		".csharpierrc",
		".csharpierrc.json",
		".csharpierrc.yaml",
		".csharpierrc.yml",
		".gitignore",
	],
	ormolu: [".ormolu", ".gitignore"],
	taplo: ["taplo.toml", ".taplo.toml", ".gitignore"],
	terraform: [".terraform.lock.hcl", ".gitignore"],
	swiftformat: [".swiftformat", ".gitignore"],
	fantomas: [".fantomasignore", ".editorconfig", ".gitignore"],
	mix: [".formatter.exs", ".gitignore"],
	shfmt: [".editorconfig", ".gitignore"],
	ktlint: [".editorconfig", ".gitignore"],
	ktfmt: [
		".editorconfig",
		".ktfmt",
		".ktfmt.kts",
		"build.gradle",
		"build.gradle.kts",
		"settings.gradle",
		"settings.gradle.kts",
		".gitignore",
	],
	typstyle: [".gitignore"],
};

/** A formatter that reads no row of its own reads the language table. */
const FORMATTERS_ON_LANGUAGE_TABLE: readonly string[] = [
	"ruff",
	"black",
	"gofmt",
	"zig",
	"dart",
	"nixfmt",
	"terragrunt-hcl",
	"gleam",
	"cue",
];

/**
 * The language table (the `language:<kind>` rows of `ROOT_RULES` in `clients/tool-cwd.ts`)
 * as `rootMarkersForFile` answers it, one row per file kind. `[]` is a kind the
 * table does not name: its dispatch root is the workspace.
 */
const LANGUAGE_TABLE: Readonly<Record<string, readonly string[]>> = {
	clojure: [],
	cmake: [],
	csharp: ["*.csproj", "*.sln", "*.slnx"],
	css: [],
	cue: ["cue.mod", ".git"],
	cxx: [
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
	dart: ["pubspec.yaml"],
	docker: [],
	elixir: ["mix.exs"],
	fish: [],
	fsharp: ["*.fsproj", "*.sln", "*.slnx"],
	gleam: ["gleam.toml"],
	go: ["go.work", "go.mod", "go.sum"],
	groovy: [],
	haskell: [],
	"helm-template": [],
	html: [],
	java: ["pom.xml", "build.gradle", "build.gradle.kts", ".classpath"],
	json: [],
	jsts: [
		"biome.json",
		"biome.jsonc",
		"package.json",
		"tsconfig.json",
		"jsconfig.json",
		"pnpm-workspace.yaml",
	],
	kotlin: ["build.gradle.kts", "build.gradle", "pom.xml"],
	lean: ["lakefile.lean", "lakefile.toml", "lean-toolchain"],
	lua: [],
	markdown: [],
	nix: ["flake.nix"],
	ocaml: [],
	php: ["composer.json", "composer.lock"],
	powershell: [],
	prisma: ["prisma/schema.prisma", "schema.prisma"],
	python: [
		"pyproject.toml",
		"requirements.txt",
		"setup.py",
		"setup.cfg",
		"Pipfile",
	],
	ruby: ["Gemfile", "Rakefile"],
	rust: ["Cargo.toml"],
	shell: [],
	sql: [".sqlfluff", "pyproject.toml", "setup.cfg", "tox.ini"],
	swift: ["Package.swift"],
	terraform: [".terraform.lock.hcl"],
	terragrunt: ["terragrunt.hcl", "root.hcl"],
	toml: ["pyproject.toml", "Cargo.toml", "taplo.toml"],
	yaml: [".yamllint", ".yamllint.yml", ".yamllint.yaml"],
	zig: [],
};

/**
 * The tool-owned rows that extend the language table for one tool
 * (its `runner:<tool>` row of `ROOT_RULES`): the files that tool reads its config from.
 */
const TOOL_MARKER_ROWS: Readonly<Record<string, readonly string[]>> = {
	oxlint: [".oxlintrc.json", "oxlint.config.js"],
	prettier: [".prettierignore"],
	ruff: ["ruff.toml", ".ruff.toml"],
	"spellcheck/typos": ["_typos.toml", "typos.toml"],
	yamllint: ["yamllint.yaml", "yamllint.yml"],
};

/** A file of `kind` that detects as it: the extension, else a named file. */
function sampleFileFor(kind: string): string | undefined {
	const candidates = [
		...(KIND_EXTENSIONS[kind as keyof typeof KIND_EXTENSIONS] ?? []).map(
			(ext) => `x${ext}`,
		),
		...(kind === "terragrunt" ? TERRAGRUNT_FILENAMES : []),
	];
	return candidates.find((file) => detectFileKind(file) === kind);
}

/**
 * The tool names any shipped module hands the root seam, read from comment-
 * blanked source (a comment that quotes a call is not one): the runner modules
 * and the clients that resolve a cwd for one tool (`ruff-client.ts`).
 */
function toolNamesAtTheSeam(): Set<string> {
	const names = new Set<string>();
	for (const file of listSourceFiles(path.join(REPO_ROOT, "clients"), {
		skipTests: true,
	})) {
		const code = stripSource(readWalkedFile(file) ?? "", { strings: "keep" });
		for (const call of code.matchAll(
			/resolve(?:Runner|Tool)Cwd\w*\(\s*(?:[\w.]+|"runner"|"formatter")\s*,\s*"([^"]+)"/g,
		))
			names.add(call[1] as string);
	}
	return names;
}

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/**
 * Does this source name `rootMarkers`, the field a caller-owned marker list
 * travels in to the seam (`ToolCwdContext.rootMarkers`,
 * `LSPServerInfo.rootMarkers`, a config's `rootMarkers`)? Two arms:
 *
 * - text: comments are blanked, so prose that quotes the name is not a
 *   carrier; strings are kept, so `ctx["rootMarkers"]` is one, and so is a key
 *   split across a few characters (`"root" + "Markers"`,
 *   `["root", "Markers"].join("")`);
 * - cooked: a name or string whose DECODED value is `rootMarkers` is one,
 *   whatever its spelling (`{ "root\u004darkers": [...] }` is the same key to
 *   the seam). Parsed only when the source holds an escape.
 *
 * A key built any other way is a named miss: no caller writes one, and
 * `ToolCwdContext` does not see a computed key either.
 */
function namesRootMarkers(source: string): boolean {
	const code = stripSource(source, { strings: "keep" });
	if (
		/(?<![A-Za-z0-9_])root[^A-Za-z0-9_]{0,6}Markers(?![A-Za-z0-9_])/.test(code)
	)
		return true;
	if (!/\\[ux0-9]/.test(code)) return false;
	const root = parse(Lang.TypeScript, source).root();
	const names = root.findAll({
		rule: {
			any: [
				{ kind: "identifier" },
				{ kind: "property_identifier" },
				{ kind: "shorthand_property_identifier" },
				{ kind: "shorthand_property_identifier_pattern" },
				{ kind: "string" },
			],
		},
	});
	return names.some((node) => {
		const text = node.text();
		const cooked =
			node.kind() === "string"
				? (cookedString(text) ?? cookedString(lenient(text)))
				: cookedIdentifier(text);
		return cooked === "rootMarkers";
	});
}

/** Every shipped module that {@link namesRootMarkers}. */
function rootMarkerCarriers(): string[] {
	const files = [
		...["clients", "tools", "mcp"].flatMap((tree) =>
			listSourceFiles(path.join(REPO_ROOT, tree), { skipTests: true }),
		),
		path.join(REPO_ROOT, "index.ts"),
	];
	return files
		.filter((file) => namesRootMarkers(readWalkedFile(file) ?? ""))
		.map((file) => relativePosix(REPO_ROOT, file))
		.sort();
}

/**
 * The modules that carry a marker list to the seam, each with the list it
 * carries. A new carrier is a new private marker list: red until it is a grid
 * row or a reviewed line here.
 */
const ROOT_MARKER_CARRIERS: Readonly<Record<string, string>> = {
	"clients/config-schema.ts": "the `lsp.servers.<id>.rootMarkers` config key",
	"clients/lsp/config.ts":
		"a user-configured server's rootMarkers, forwarded to the seam",
	"clients/lsp/resolved-config.ts":
		"validates and carries a user-configured server's rootMarkers",
	"clients/lsp/server-launch.ts":
		"copies a launched server's root markers onto its row",
	"clients/lsp/server-roots.ts":
		"`withRootMarkers` and `resolveLspServerCwd`, the server-side carriers",
	"clients/lsp/server.ts": "the `LSPServerInfo.rootMarkers` field",
	"clients/lsp/servers/dotnet.ts":
		"the solution-hoisting roots re-expose their detector's markers",
	"clients/lsp/servers/jvm.ts":
		"the Maven-hoisting root re-exposes its detector's markers",
	"clients/lsp/servers/rust.ts":
		"the workspace-hoisting root re-exposes its detector's markers",
	"clients/lsp/servers/typescript.ts": "the TypeScript row's markers",
	"clients/project-code-admission.ts":
		"`.madgerc`, the rc file madge itself looks for in every parent folder: it picks the root whose trust is asked, never where a tool runs",
	"clients/test-runner-client.ts":
		"a test runner's spawn cwd reads `spawnCwdMarkers ?? configFiles` (pytest.ini, gradlew, phpunit.xml): a marker list no layout runs, a named residual of this table",
	"clients/tool-cwd.ts": "the seam that reads them",
};

/** Every `formatter:<name>` row of `ROOT_RULES`, as its marker list. */
const FORMATTER_MARKERS: Readonly<Record<string, readonly string[]>> =
	Object.fromEntries(
		Object.entries(ROOT_RULES)
			.filter(([key]) => key.startsWith("formatter:"))
			.map(([key, rule]) => [
				key.slice("formatter:".length),
				flatMarkers(rule),
			]),
	);

/** The registry row for `id`: a read of the catalog, no server is started. */
function serverById(id: string): LSPServerInfo | undefined {
	return LSP_SERVERS.find((server) => server.id === id);
}

function liveServerMarkers(id: string): readonly string[] | undefined {
	const server = serverById(id);
	return server?.rootMarkers ?? server?.root.rootMarkers;
}

describe("root resolver census (#6086)", () => {
	it("every LSP server is pinned with its root rule or marker-less", () => {
		const ids = LSP_SERVERS.map((server) => server.id);
		assertNonEmptyScan("LSP servers", ids.length, 41);
		const known = [
			...Object.keys(SERVER_ROOT_RULES),
			...SERVERS_WITHOUT_MARKERS,
		];
		// New server: in the table and in no census list.
		expect(ids.filter((id) => !known.includes(id))).toEqual([]);
		// Stale row: names a server the table no longer holds.
		expect(known.filter((id) => !ids.includes(id))).toEqual([]);
		// One home per server.
		expect(known.length).toBe(new Set(known).size);
		// Every gridded server is in the table, so its rule is pinned too.
		expect(
			LAYOUTS.flatMap((layout) => layout.servers).filter(
				(id) => !(id in SERVER_ROOT_RULES),
			),
		).toEqual([]);
	});

	it("every pinned LSP root rule is the live one", () => {
		const live = Object.fromEntries(
			Object.keys(SERVER_ROOT_RULES).map((id) => {
				const server = serverById(id);
				const rule: ServerRootRule = { markers: liveServerMarkers(id) ?? [] };
				if (server?.requiresProjectRoot) rule.requiresProjectRoot = true;
				if (server?.spawnNeedsProjectFile) rule.spawnNeedsProjectFile = true;
				if (server?.looseFileRoot === "decline") rule.looseFileRoot = "decline";
				if (server?.fallbackFor !== undefined)
					rule.fallbackFor = server.fallbackFor;
				return [id, rule];
			}),
		);
		expect(live).toEqual(SERVER_ROOT_RULES);
	});

	it("a marker-less server declares no list", () => {
		for (const id of SERVERS_WITHOUT_MARKERS)
			expect(liveServerMarkers(id) ?? [], id).toEqual([]);
	});

	// Recurrence (#6086 slice 2): a server's markers were an inline list in
	// its own module, one of seven lists that answered one file with four
	// roots. Each server now reads its `lsp:<id>` row; a server that builds its
	// root from any other list reads markers its row does not hold.
	it("every LSP server reads its own row of ROOT_RULES", () => {
		const ids = LSP_SERVERS.map((server) => server.id);
		expect(ids.filter((id) => !lspRootRule(id))).toEqual([]);
		const live = Object.fromEntries(
			ids.map((id) => [id, liveServerMarkers(id) ?? []]),
		);
		const rows = Object.fromEntries(
			ids.map((id) => {
				const rule = lspRootRule(id);
				return [id, rule ? flatMarkers(rule) : []];
			}),
		);
		expect(live).toEqual(rows);
		// A row no server reads is a rule nothing applies.
		expect(
			Object.keys(ROOT_RULES)
				.filter((key) => key.startsWith("lsp:"))
				.map((key) => key.slice("lsp:".length))
				.filter((id) => !ids.includes(id)),
		).toEqual([]);
	});

	// Recurrence (#6086 slice 2): a workspace row's hoist (#1671 Cargo and
	// Maven, #5937 solutions) is code beside the row. Built without it, rust
	// would climb to the nearest Cargo.toml and split one workspace into one
	// client per crate; a hoist on a marker row would be code the row hides.
	it("builds a workspace row only with its hoist, and a marker row only without", () => {
		const hoist = () => async () => undefined;
		expect(() => serverRoot("rust")).toThrow(/workspace row takes a hoist/);
		expect(() => serverRoot("go", hoist)).toThrow(
			/workspace row takes a hoist/,
		);
		expect(() => serverRoot("no-such-server")).toThrow(/no root rule/);
	});

	it("every formatter has a row of its own or reads the language table", () => {
		const names = ALL_FORMATTERS.map((formatter) => formatter.name);
		assertNonEmptyScan("formatters", names.length, 28);
		expect(names.filter((name) => !(name in FORMATTER_MARKERS))).toEqual(
			FORMATTERS_ON_LANGUAGE_TABLE,
		);
		// A row for a formatter that no longer exists is a marker list nothing reads.
		expect(
			Object.keys(FORMATTER_MARKERS).filter((name) => !names.includes(name)),
		).toEqual([]);
	});

	it("every formatter's own marker row is the pinned one", () => {
		expect(FORMATTER_MARKERS).toEqual(FORMATTER_ROWS);
	});

	it("every language kind's marker list is the pinned one", () => {
		const live: Record<string, readonly string[]> = {};
		for (const kind of Object.keys(KIND_EXTENSIONS)) {
			const sample = sampleFileFor(kind);
			expect(sample, `no file of kind ${kind} detects as it`).toBeDefined();
			live[kind] = rootMarkersForFile(sample as string);
		}
		expect(live).toEqual(LANGUAGE_TABLE);
	});

	it(
		"every tool-owned marker row is the pinned one",
		() => {
			// The names a resolver is asked for: every tool a module hands the seam
			// (a runner's tool name is not its id: `helm-lint` asks for `helm`), and
			// every formatter name, which `formatFile` passes as a variable.
			const names = new Set([
				...toolNamesAtTheSeam(),
				...ALL_FORMATTERS.map((formatter) => formatter.name),
			]);
			// A kind-less file, so the answer is the tool's own markers alone.
			const live: Record<string, readonly string[]> = {};
			for (const name of [...names].sort()) {
				const markers = rootMarkersForFile("x.no-such-kind", name);
				if (markers.length) live[name] = markers;
			}
			expect(live).toEqual(TOOL_MARKER_ROWS);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"every module that carries a marker list to the seam is pinned",
		() => {
			const carriers = rootMarkerCarriers();
			assertNonEmptyScan("root marker carriers", carriers.length, 10);
			expect(carriers).toEqual(Object.keys(ROOT_MARKER_CARRIERS).sort());
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Spellings the scan's author did not design for (an alias, an indirect
	// read, a value reached through another binding): each must still read as a
	// carrier, and prose must not. Recurrence: a scan that blanked strings missed
	// `ctx["rootMarkers"]` and a key split as `"root" + "Markers"`, and a text
	// scan misses an escaped key the seam reads as `rootMarkers` (#6269 review).
	it("the carrier scan reads every planted spelling of the key", () => {
		const carriers = {
			property: `resolveToolCwd("runner", "x", f, { rootMarkers: ["a"] });`,
			destructuredAlias: `const { rootMarkers: own } = ctx; use(own);`,
			indexedRead: `const list = ctx["rootMarkers"];`,
			concatenatedKey: `const list = ctx["root" + "Markers"];`,
			joinedKey: `const list = ctx[["root", "Markers"].join("")];`,
			shorthandBinding: `const rootMarkers = table; call({ rootMarkers });`,
			escapedStringKey: `call({ "root\\u004darkers": ["a"] });`,
			escapedIdentifierKey: `call({ root\\u004darkers: ["a"] });`,
			hexEscapedKey: `call({ "root\\x4darkers": ["a"] });`,
		};
		expect(
			Object.entries(carriers)
				.filter(([, source]) => !namesRootMarkers(source))
				.map(([form]) => form),
		).toEqual([]);
	});

	it("the carrier scan does not read prose or a longer name", () => {
		const notCarriers = {
			lineComment: `// pass rootMarkers to the seam\nconst a = 1;`,
			blockComment: `/* rootMarkers: the field */ const a = 1;`,
			constantOfAnotherName: `const ROOT_MARKERS = ["a"]; use(ROOT_MARKERS);`,
			longerName: `rootMarkersForFile(file);`,
			escapedOtherName: `call({ "other\\u004darkers": ["a"] });`,
		};
		expect(
			Object.entries(notCarriers)
				.filter(([, source]) => namesRootMarkers(source))
				.map(([form]) => form),
		).toEqual([]);
	});

	it(
		"every resolver a layout names is a real runner tool or formatter",
		() => {
			// A misspelt name would read the language table and agree with itself:
			// a vacuous cell. A runner's tool name is the one its own module hands
			// the seam (`resolveRunnerCwd(ctx, "biome")`; its id is `biome-check`).
			const runnerTools = toolNamesAtTheSeam();
			assertNonEmptyScan("runner tool names at the seam", runnerTools.size, 30);
			const formatterNames = new Set(
				ALL_FORMATTERS.map((formatter) => formatter.name),
			);
			const unknown = LAYOUTS.flatMap((layout) => [
				...layout.runners
					.filter((tool) => !runnerTools.has(tool))
					.map((tool) => `${layout.name}: runner ${tool}`),
				...layout.formatters
					.filter((tool) => !formatterNames.has(tool))
					.map((tool) => `${layout.name}: formatter ${tool}`),
			]);
			expect(unknown).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);
});
