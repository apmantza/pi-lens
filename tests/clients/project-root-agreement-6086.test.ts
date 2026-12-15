/**
 * #6086 slice 1: the project-root agreement grid, through the real resolvers.
 *
 * One file per layout, and every resolver that picks a root for it: the
 * dispatch context (`resolveLanguageRootForFile`), the LSP server
 * (`resolveLspServerCwd`), each runner (`resolveRunnerCwdWithReason`), each
 * formatter (`resolveFormatterCwd`) and the config owner (`findToolConfig`).
 * A cell that differs from the layout's package root carries its reason in
 * the grid, so a moved cell is red and a new difference must say why.
 *
 * Recurrence: ten finders over seven marker lists answered one file with up
 * to four roots (the 2026-12-09 seam audit, probe 1). In the Python layout the
 * mypy runner ran below the `[tool.mypy]` it was gated on, and mypy 1.10 then
 * read no config and reported the file clean; the ruff runner and the ruff
 * formatter read two marker lists and picked two roots for one tool.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveFormatterCwd } from "../../clients/formatters.js";
import { resolveLanguageRootForFile } from "../../clients/language-profile.js";
import {
	GoServer,
	type LSPServerInfo,
	PythonJediServer,
	PythonServer,
	RustServer,
	TypeScriptServer,
	resolveLspServerCwd,
} from "../../clients/lsp/server.js";
import {
	findToolConfig,
	type ToolConfigId,
} from "../../clients/tool-config-presence.js";
import { resolveRunnerCwdWithReason } from "../../clients/tool-cwd.js";
import { setupTestEnvironment, useTrackedTempDirs } from "./test-utils.js";

useTrackedTempDirs("pi-lens-6086-");

afterEach(() => {
	vi.restoreAllMocks();
});

/** A cell's expected root, relative to the layout root; `why` when it is not the package. */
interface Cell {
	at: string;
	why?: string;
}

interface Layout {
	name: string;
	files: Record<string, string>;
	file: string;
	/** The directory the file's package marker names. */
	pkg: string;
	servers: Record<string, LSPServerInfo>;
	runners: readonly string[];
	formatters: readonly string[];
	configs: readonly ToolConfigId[];
	grid: Record<string, Cell>;
}

const SERVER_CONFIG_ROOT =
	"#5978: the Python server reads its checker config only at its workspace root, so the config's directory roots it";
const CONFIG_OWNER =
	"the config owner is where the tool's config lives, not a spawn root";
const MYPY_CONFIG_ANCHOR =
	"#6086: mypy reads its config and resolves mypy_path from its cwd, so it runs where [tool.mypy] lives";
const ESLINT_CONFIG_ANCHOR =
	"#5541: ESLint resolves its flat config from its cwd, so it runs where eslint.config.js lives";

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
		servers: { python: PythonServer, "python-jedi": PythonJediServer },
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
	{
		name: "python, no checker config",
		files: {
			"pyproject.toml": "[project]\nname = 'x'\n",
			"services/api/requirements.txt": "",
			"services/api/app/main.py": "import os\n",
		},
		file: "services/api/app/main.py",
		pkg: "services/api",
		servers: { python: PythonServer },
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
		servers: { typescript: TypeScriptServer },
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
		name: "Go workspace",
		files: {
			"go.work": "go 1.22\nuse ./services/x\n",
			".golangci.yml": "",
			"services/x/go.mod": "module x\n",
			"services/x/cmd/main.go": "package main\n",
		},
		file: "services/x/cmd/main.go",
		pkg: "services/x",
		servers: { go: GoServer },
		runners: ["go-vet", "golangci-lint"],
		formatters: ["gofmt"],
		configs: ["golangci-lint"],
		grid: {
			dispatch: { at: "services/x" },
			"lsp:go": {
				at: ".",
				why: "gopls roots at the go.work that declares the module, so one server sees the whole workspace",
			},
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
		servers: { rust: RustServer },
		runners: ["rust-clippy"],
		formatters: ["rustfmt"],
		configs: [],
		grid: {
			dispatch: { at: "crates/a" },
			"lsp:rust": {
				at: ".",
				why: "#1671: rust-analyzer hoists to the workspace manifest that lists the crate",
			},
			"runner:rust-clippy": { at: "crates/a" },
			"formatter:rustfmt": { at: "crates/a" },
		},
	},
];

function build(layout: Layout): string {
	const root = setupTestEnvironment("pi-lens-6086-").tmpDir;
	for (const [rel, text] of Object.entries(layout.files)) {
		const file = path.join(root, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
	return root;
}

/** Every resolver's answer for the layout's file, relative to its root. */
async function liveGrid(
	layout: Layout,
	root: string,
): Promise<Record<string, string>> {
	const rel = (dir: string | undefined) =>
		dir === undefined ? "none" : path.relative(root, dir) || ".";
	const file = path.join(root, layout.file);
	// Production: the session cwd is the project root, and the LSP ceiling reads it.
	vi.spyOn(process, "cwd").mockReturnValue(root);
	// The home ceiling is exclusive, so it sits one level above the layout root.
	const home = path.dirname(root);
	const languageRoot = resolveLanguageRootForFile(file, root);
	const grid: Record<string, string> = { dispatch: rel(languageRoot) };
	for (const [id, server] of Object.entries(layout.servers))
		grid[`lsp:${id}`] = rel(await resolveLspServerCwd(server, file, root));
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

describe("project-root agreement grid (#6086)", () => {
	it.each(LAYOUTS)(
		"$name: every resolver picks the grid's root",
		async (layout) => {
			const root = build(layout);
			const expected = Object.fromEntries(
				Object.entries(layout.grid).map(([cell, { at }]) => [cell, at]),
			);
			expect(await liveGrid(layout, root)).toEqual(expected);
		},
	);

	it.each(LAYOUTS)(
		"$name: every cell off the package root says why",
		(layout) => {
			const unexplained = Object.entries(layout.grid)
				.filter(([, cell]) => cell.at !== layout.pkg && !cell.why)
				.map(([name]) => name);
			expect(unexplained).toEqual([]);
		},
	);
});
