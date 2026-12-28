/**
 * #5310. The shared read-only linter check: one row per `AutofixToolName`,
 * flags rows placed where the tool accepts them, child rows located beside the
 * command or in pi-lens's managed tools tree, and `not-checked` instead of the
 * plain command when no package exists.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGlobalPiLensDir } from "../../../../../clients/file-utils.js";
import {
	READ_ONLY_CHECK_ROWS,
	readOnlyCheckInvocation,
	readOnlyChildInvocation,
} from "../../../../../clients/dispatch/runners/utils/read-only-check.js";
import { withUnadmittedRootSpawns } from "../../../../../clients/session-repository.js";
import { setupTestEnvironment } from "../../../test-utils.js";

const TOOL_NAMES = [
	"biome",
	"eslint",
	"ruff",
	"stylelint",
	"sqlfluff",
	"rubocop",
	"ktlint",
	"ktfmt",
	"rust-clippy",
	"dart-analyze",
	"golangci-lint",
	"detekt",
	"markdownlint",
	"oxlint",
] as const;

const FLAGS_ROWS = [
	{
		tool: "ruff",
		args: ["check", "--output-format", "json", "a.py"],
		expected: [
			"check",
			"--no-fix",
			"--no-fix-only",
			"--output-format",
			"json",
			"a.py",
		],
	},
	{
		tool: "golangci-lint",
		args: ["run", "--output.json.path=stdout", "a.go"],
		expected: ["run", "--fix=false", "--output.json.path=stdout", "a.go"],
	},
] as const;

const CANNOT_TOOLS = [
	"biome",
	"eslint",
	"sqlfluff",
	"ktlint",
	"ktfmt",
	"rust-clippy",
	"dart-analyze",
	"detekt",
	"oxlint",
] as const;

let env: ReturnType<typeof setupTestEnvironment>;
let root: string;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-ro-unit-");
	root = env.tmpDir;
});

afterEach(() => {
	env.cleanup();
	vi.unstubAllEnvs();
});

function writePackage(
	dir: string,
	name: string,
	exportsValue: unknown = { ".": "./entry.mjs" },
	entry = "entry.mjs",
): string {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "package.json"),
		JSON.stringify({ name, exports: exportsValue }),
	);
	fs.mkdirSync(path.dirname(path.join(dir, entry)), { recursive: true });
	fs.writeFileSync(path.join(dir, entry), "export {};\n");
	return path.join(dir, entry);
}

function writeShim(file: string): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	return file;
}

describe("read-only check table (#5310)", () => {
	it("has one row for every fixing tool, each with its evidence", () => {
		expect(Object.keys(READ_ONLY_CHECK_ROWS).sort()).toEqual(
			[...TOOL_NAMES].sort(),
		);
		for (const [tool, row] of Object.entries(READ_ONLY_CHECK_ROWS)) {
			if (row.mode === "cannot") {
				expect(row.reason.length, tool).toBeGreaterThan(20);
			} else {
				expect(row.evidence.length, tool).toBeGreaterThan(20);
			}
		}
	});

	it.each(FLAGS_ROWS)(
		"$tool inserts its flags where the tool's CLI accepts them",
		async (row) => {
			const result = await readOnlyCheckInvocation({
				tool: row.tool,
				command: "tool",
				cwd: root,
				args: [...row.args],
			});
			expect(result).toEqual({
				kind: "spawn",
				command: "tool",
				args: row.expected,
			});
		},
	);

	it.each([
		["empty", ""],
		["CRLF", "def greet\r\n  x=1\r\n  x\r\nend\r\n"],
		["non-ASCII", "# café\n  x=1\n"],
	])(
		"rubocop reads the %s file bytes for --stdin without touching disk",
		async (_name, content) => {
			const target = path.join(root, "target.rb");
			fs.writeFileSync(target, content);
			const result = await readOnlyCheckInvocation({
				tool: "rubocop",
				command: "rubocop",
				cwd: root,
				filePath: "target.rb",
				args: ["--format", "json", "--no-color"],
			});
			expect(result).toEqual({
				kind: "spawn",
				command: "rubocop",
				args: ["--format", "json", "--no-color", "--stdin", "target.rb"],
				input: Buffer.from(content),
			});
		},
	);

	it.each(CANNOT_TOOLS)(
		"%s has no config-driven write, so its args pass through unchanged",
		async (tool) => {
			const args = ["lint", "--format", "json", "a.txt"];
			const result = await readOnlyCheckInvocation({
				tool,
				command: "tool",
				cwd: root,
				args,
			});
			expect(result).toEqual({ kind: "spawn", command: "tool", args });
		},
	);

	it("resolves a nested import/require exports map to the import entry", async () => {
		const pkg = path.join(root, "node_modules", "stylelint");
		fs.mkdirSync(path.join(pkg, "lib"), { recursive: true });
		fs.writeFileSync(
			path.join(pkg, "package.json"),
			JSON.stringify({
				name: "stylelint",
				exports: {
					".": {
						import: { default: "./lib/index.mjs" },
						require: { default: "./lib/index.cjs" },
					},
				},
			}),
		);
		fs.writeFileSync(path.join(pkg, "lib", "index.mjs"), "export {};\n");
		fs.writeFileSync(
			path.join(pkg, "lib", "index.cjs"),
			"module.exports = {};\n",
		);
		const shim = writeShim(
			path.join(root, "node_modules", ".bin", "stylelint"),
		);
		const result = await readOnlyChildInvocation({
			tool: "stylelint",
			command: shim,
			cwd: root,
			args: ["a.css"],
		});
		expect(result.kind).toBe("spawn");
		if (result.kind !== "spawn") return;
		expect(result.args[2]).toBe(path.join(pkg, "lib", "index.mjs"));
	});

	it("locates a child package beside a plain node_modules/.bin shim", async () => {
		const entry = writePackage(
			path.join(root, "node_modules", "stylelint"),
			"stylelint",
			{ ".": { types: "./index.d.ts", default: "./lib/index.mjs" } },
			"lib/index.mjs",
		);
		const shim = writeShim(
			path.join(root, "node_modules", ".bin", "stylelint"),
		);

		const result = await readOnlyChildInvocation({
			tool: "stylelint",
			command: shim,
			cwd: root,
			args: ["--formatter", "json", "a.css"],
		});

		expect(result.kind).toBe("spawn");
		if (result.kind !== "spawn") return;
		expect(result.command).toBe(process.execPath);
		expect(result.args.slice(1, 4)).toEqual(["stylelint", entry, root]);
		expect(result.args.slice(4)).toEqual(["--formatter", "json", "a.css"]);
	});

	it("follows a POSIX/global symlink whose bin lives below the package root", async (ctx) => {
		if (process.platform === "win32") ctx.skip();
		const entry = writePackage(
			path.join(root, "lib", "node_modules", "stylelint"),
			"stylelint",
			{ ".": "./lib/index.mjs" },
			"lib/index.mjs",
		);
		const link = path.join(root, "bin", "stylelint");
		fs.mkdirSync(path.dirname(link), { recursive: true });
		fs.symlinkSync(entry, link);

		const result = await readOnlyChildInvocation({
			tool: "stylelint",
			command: link,
			cwd: root,
			args: ["a.css"],
		});

		expect(result.kind).toBe("spawn");
		if (result.kind !== "spawn") return;
		expect(result.args[2]).toBe(entry);
	});

	it("finds the package in the managed tools tree when the command is a version-manager wrapper", async () => {
		const wrapper = writeShim(
			path.join(root, "mise", "shims", "markdownlint-cli2"),
		);
		const managedRoot = path.join(getGlobalPiLensDir(), "tools");
		const managedBin = path.join(managedRoot, "node_modules", ".bin");
		const binary =
			process.platform === "win32"
				? "markdownlint-cli2.cmd"
				: "markdownlint-cli2";
		const pkgDir = path.join(managedRoot, "node_modules", "markdownlint-cli2");
		try {
			const entry = writePackage(
				pkgDir,
				"markdownlint-cli2",
				{ ".": "./markdownlint-cli2.mjs" },
				"markdownlint-cli2.mjs",
			);
			writeShim(path.join(managedBin, binary));

			const result = await readOnlyChildInvocation({
				tool: "markdownlint",
				command: wrapper,
				cwd: root,
				args: ["doc.md"],
			});

			expect(result.kind).toBe("spawn");
			if (result.kind !== "spawn") return;
			expect(result.command).toBe(process.execPath);
			expect(result.args[2]).toBe(entry);
		} finally {
			fs.rmSync(pkgDir, { recursive: true, force: true });
			fs.rmSync(path.join(managedBin, binary), { force: true });
		}
	});

	it("returns not-checked for a child row with no package beside the command or in the managed tree", async () => {
		const wrapper = writeShim(path.join(root, "shims", "markdownlint-cli2"));
		const result = await readOnlyChildInvocation({
			tool: "markdownlint",
			command: wrapper,
			cwd: root,
			args: ["doc.md"],
		});
		expect(result.kind).toBe("not-checked");
	});

	it("drops a refused local entry and uses its managed copy", async () => {
		const refusedRoot = path.join(root, "refused");
		const localEntry = writePackage(
			path.join(refusedRoot, "node_modules", "markdownlint-cli2"),
			"markdownlint-cli2",
		);
		const command = writeShim(
			path.join(refusedRoot, "node_modules", ".bin", "markdownlint-cli2"),
		);
		const managedRoot = path.join(getGlobalPiLensDir(), "tools");
		const managedPackage = path.join(
			managedRoot,
			"node_modules",
			"markdownlint-cli2",
		);
		const managedBin = path.join(
			managedRoot,
			"node_modules",
			".bin",
			process.platform === "win32"
				? "markdownlint-cli2.cmd"
				: "markdownlint-cli2",
		);
		const managedEntry = writePackage(managedPackage, "markdownlint-cli2");
		writeShim(managedBin);
		try {
			const result = await withUnadmittedRootSpawns(refusedRoot, () =>
				readOnlyChildInvocation({
					tool: "markdownlint",
					command,
					cwd: root,
					args: ["doc.md"],
				}),
			);

			expect(result.kind).toBe("spawn");
			if (result.kind !== "spawn") return;
			expect(result.args[2]).toBe(managedEntry);
			expect(result.args[2]).not.toBe(localEntry);
		} finally {
			fs.rmSync(managedPackage, { recursive: true, force: true });
			fs.rmSync(managedBin, { force: true });
		}
	});

	it("returns not-checked when the only child package entry is refused", async () => {
		const refusedRoot = path.join(root, "refused");
		writePackage(
			path.join(refusedRoot, "node_modules", "markdownlint-cli2"),
			"markdownlint-cli2",
		);
		const command = writeShim(
			path.join(refusedRoot, "node_modules", ".bin", "markdownlint-cli2"),
		);

		const result = await withUnadmittedRootSpawns(refusedRoot, () =>
			readOnlyChildInvocation({
				tool: "markdownlint",
				command,
				cwd: root,
				args: ["doc.md"],
			}),
		);
		expect(result.kind).toBe("not-checked");
	});

	it("still uses its own package outside a refused root", async () => {
		const refusedRoot = path.join(root, "refused");
		fs.mkdirSync(refusedRoot);
		const allowedRoot = path.join(root, "allowed");
		const entry = writePackage(
			path.join(allowedRoot, "node_modules", "markdownlint-cli2"),
			"markdownlint-cli2",
		);
		const command = writeShim(
			path.join(allowedRoot, "node_modules", ".bin", "markdownlint-cli2"),
		);

		const result = await withUnadmittedRootSpawns(refusedRoot, () =>
			readOnlyChildInvocation({
				tool: "markdownlint",
				command,
				cwd: root,
				args: ["doc.md"],
			}),
		);
		expect(result.kind).toBe("spawn");
		if (result.kind !== "spawn") return;
		expect(result.args[2]).toBe(entry);
	});

	it("refuses a package whose manifest names a different package", async () => {
		writePackage(
			path.join(root, "node_modules", "markdownlint-cli2"),
			"other-package",
		);
		const shim = writeShim(
			path.join(root, "node_modules", ".bin", "markdownlint-cli2"),
		);

		const result = await readOnlyChildInvocation({
			tool: "markdownlint",
			command: shim,
			cwd: root,
			args: ["doc.md"],
		});
		expect(result.kind).toBe("not-checked");
	});
});
