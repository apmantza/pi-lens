// flake-shape: real-process-spawn — the defect is a tool's own config-driven
// fixer writing the file during a diagnostics pass; only the real tool and its
// config loader show whether the bytes moved.
/**
 * #5310. Every linter that can fix runs a diagnostics check that must stay
 * read-only under a project config, and still report its findings. One row per
 * `AutofixToolName`; a tool absent on this host skips, never claims the row.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import biomeCheckRunner from "../../../../clients/dispatch/runners/biome-check.js";
import dartAnalyzeRunner from "../../../../clients/dispatch/runners/dart-analyze.js";
import detektRunner from "../../../../clients/dispatch/runners/detekt.js";
import eslintRunner from "../../../../clients/dispatch/runners/eslint.js";
import golangciRunner from "../../../../clients/dispatch/runners/golangci-lint.js";
import ktlintRunner from "../../../../clients/dispatch/runners/ktlint.js";
import markdownlintRunner from "../../../../clients/dispatch/runners/markdownlint.js";
import oxlintRunner from "../../../../clients/dispatch/runners/oxlint.js";
import rubocopRunner from "../../../../clients/dispatch/runners/rubocop.js";
import ruffRunner from "../../../../clients/dispatch/runners/ruff.js";
import rustClippyRunner from "../../../../clients/dispatch/runners/rust-clippy.js";
import sqlfluffRunner from "../../../../clients/dispatch/runners/sqlfluff.js";
import stylelintRunner from "../../../../clients/dispatch/runners/stylelint.js";
import type { RunnerResult } from "../../../../clients/dispatch/types.js";
import { setProjectTrustState } from "../../../../clients/project-trust.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

/** Every file under `dir`, path -> bytes, so a stray write or cache file reds. */
function snapshotTree(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (current: string) => {
		const handle = fs.opendirSync(current);
		try {
			let entry: fs.Dirent | null;
			while ((entry = handle.readSync()) !== null) {
				const absolute = path.join(current, entry.name);
				const relative = path.relative(dir, absolute);
				if (entry.isDirectory()) {
					out[`${relative}/`] = "";
					walk(absolute);
				} else if (entry.isFile()) {
					out[relative] = fs.readFileSync(absolute, "utf8");
				}
			}
		} finally {
			handle.closeSync();
		}
	};
	walk(dir);
	return out;
}

function findOnPath(binary: string): string | null {
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		for (const name of [binary, `${binary}.cmd`]) {
			const candidate = path.join(dir, name);
			if (fs.existsSync(candidate)) return candidate;
		}
	}
	return null;
}

/** A package directory and manifest near a command, without spawning it. */
function packageNear(
	command: string,
	packageName: string,
): { dir: string; manifest: Record<string, unknown> } | null {
	let dir = path.dirname(fs.realpathSync(command));
	for (let depth = 0; depth < 6; depth += 1) {
		for (const candidate of [
			dir,
			path.join(dir, packageName),
			path.join(dir, "node_modules", packageName),
		]) {
			try {
				const manifest = JSON.parse(
					fs.readFileSync(path.join(candidate, "package.json"), "utf8"),
				) as Record<string, unknown>;
				if (manifest.name === packageName) return { dir: candidate, manifest };
			} catch {
				// none: keep walking to the package root
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

/** The package version near a command, without spawning it. */
function packageVersionNear(
	command: string,
	packageName: string,
): string | null {
	const pkg = packageNear(command, packageName);
	return typeof pkg?.manifest.version === "string"
		? pkg.manifest.version
		: null;
}

/** Resolve a package's ESM entry from its manifest, with a known fallback. */
function packageEntryPath(
	dir: string,
	manifest: Record<string, unknown>,
	fallback: string,
): string {
	let relative: string | null = null;
	const exportsField = manifest.exports;
	if (typeof exportsField === "string") {
		relative = exportsField;
	} else if (
		exportsField &&
		typeof exportsField === "object" &&
		!Array.isArray(exportsField)
	) {
		const map = exportsField as Record<string, unknown>;
		const root = "." in map ? map["."] : map;
		if (typeof root === "string") {
			relative = root;
		} else if (root && typeof root === "object" && !Array.isArray(root)) {
			const conditions = root as Record<string, unknown>;
			for (const value of [
				conditions.default,
				conditions.import,
				conditions.require,
				conditions.node,
			]) {
				if (typeof value === "string") {
					relative = value;
					break;
				}
			}
		}
	}
	if (!relative) {
		if (typeof manifest.main === "string") relative = manifest.main;
		else if (typeof manifest.module === "string") relative = manifest.module;
	}
	return path.resolve(dir, relative ?? fallback);
}

/** A command stand-in in the platform spelling the resolver reads. */
function writeCommandStub(
	dir: string,
	name: string,
	posix: string,
	windows: string,
): string {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(
		dir,
		process.platform === "win32" ? `${name}.cmd` : name,
	);
	fs.writeFileSync(
		file,
		process.platform === "win32" ? windows : posix,
		process.platform === "win32" ? undefined : { mode: 0o755 },
	);
	return file;
}

/** Whether the isolated test environment's cargo can run clippy. */
function cargoClippyAvailable(): boolean {
	const cargo = findOnPath("cargo");
	if (!cargo) return false;
	const probe = spawnSync(cargo, ["clippy", "--version"], {
		encoding: "utf8",
		timeout: 30_000,
	});
	return probe.status === 0;
}

/** ESLint 7+ accepts the runner's `--no-error-on-unmatched-pattern` flag. */
function eslintAvailable(): boolean {
	const command = findOnPath("eslint");
	if (!command) return false;
	const version = packageVersionNear(command, "eslint");
	const major = Number.parseInt(version?.split(".")[0] ?? "0", 10);
	return major >= 7;
}

interface RealRow {
	tool: string;
	available: () => boolean;
	/** A finding's rule must contain this text, so a parse error cannot pass. */
	expectedRule: string;
	/** Project files to write under `dir`. */
	plant: (dir: string) => void;
	run: (filePath: string, dir: string) => Promise<RunnerResult>;
}

/** All rows, including the ones absent on this host (they skip visibly). */
function rows(): RealRow[] {
	return [
		{
			tool: "ruff",
			expectedRule: "F401",
			available: () => findOnPath("ruff") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, "ruff.toml"),
					'fix = true\nfix-only = true\ncache-dir = "../.ruff-cache"\n\n[lint]\nselect = ["F401"]\n',
				);
				fs.writeFileSync(path.join(dir, "a.py"), "import os\n");
			},
			run: async (filePath, dir) =>
				ruffRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "python" }) as never,
				),
		},
		{
			tool: "golangci-lint",
			expectedRule: "gofmt",
			available: () => findOnPath("golangci-lint") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, ".golangci.yml"),
					'version: "2"\nformatters:\n  enable:\n    - gofmt\nissues:\n  fix: true\n',
				);
				fs.writeFileSync(path.join(dir, "go.mod"), "module ro\n\ngo 1.21\n");
				fs.writeFileSync(
					path.join(dir, "bad.go"),
					'package main\n\nimport "os"\n\nfunc main(){\n\tos.Remove("x")\n}\n\nfunc unused() {}\n',
				);
			},
			run: async (filePath, dir) =>
				golangciRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "go" }) as never,
				),
		},
		{
			tool: "markdownlint",
			expectedRule: "MD009",
			available: () => findOnPath("markdownlint-cli2") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, ".markdownlint-cli2.jsonc"),
					JSON.stringify({ fix: true }),
				);
				fs.writeFileSync(path.join(dir, "doc.md"), "# Title\n\ntext   \n");
			},
			run: async (filePath, dir) =>
				markdownlintRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "markdown" }) as never,
				),
		},
		{
			tool: "stylelint",
			expectedRule: "color-hex-length",
			available: () => findOnPath("stylelint") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, ".stylelintrc.json"),
					JSON.stringify({
						fix: true,
						rules: { "color-hex-length": "short" },
					}),
				);
				fs.writeFileSync(
					path.join(dir, "a.css"),
					"a {\n  color: #ffffff;\n}\n",
				);
			},
			run: async (filePath, dir) =>
				stylelintRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "css" }) as never,
				),
		},
		{
			tool: "eslint",
			expectedRule: "no-var",
			available: eslintAvailable,
			plant: (dir) => {
				const config = JSON.stringify({
					root: true,
					rules: { "no-var": "error" },
				});
				fs.writeFileSync(path.join(dir, ".eslintrc.json"), config);
				fs.writeFileSync(
					path.join(dir, "eslint.config.mjs"),
					'export default [{ rules: { "no-var": "error" } }];\n',
				);
				fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
				fs.writeFileSync(path.join(dir, "a.js"), "var x = 1;\n");
			},
			run: async (filePath, dir) =>
				eslintRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "jsts" }) as never,
				),
		},
		{
			tool: "oxlint",
			expectedRule: "no-debugger",
			available: () => findOnPath("oxlint") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, ".oxlintrc.json"),
					JSON.stringify({ rules: { "no-debugger": "error" } }),
				);
				fs.writeFileSync(path.join(dir, "a.js"), "debugger;\n");
			},
			run: async (filePath, dir) =>
				oxlintRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "jsts" }) as never,
				),
		},
		{
			tool: "biome",
			expectedRule: "noDebugger",
			available: () => findOnPath("biome") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, "biome.json"),
					JSON.stringify({
						linter: {
							rules: { suspicious: { noDebugger: "error" } },
						},
					}),
				);
				fs.writeFileSync(path.join(dir, "a.js"), "debugger;\n");
			},
			run: async (filePath, dir) =>
				biomeCheckRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "jsts" }) as never,
				),
		},
		{
			tool: "sqlfluff",
			expectedRule: "CP01",
			available: () => findOnPath("sqlfluff") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, ".sqlfluff"),
					"[sqlfluff]\ndialect = ansi\nrules = CP01\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = upper\n",
				);
				fs.writeFileSync(path.join(dir, "a.sql"), "select 1 from t\n");
			},
			run: async (filePath, dir) =>
				sqlfluffRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "sql" }) as never,
				),
		},
		{
			tool: "ktlint",
			expectedRule: "op-spacing",
			available: () =>
				findOnPath("ktlint") !== null && findOnPath("java") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, ".editorconfig"),
					"root = true\n[*]\nktlint_code_style = ktlint_official\n",
				);
				fs.writeFileSync(
					path.join(dir, "Bad.kt"),
					'fun main() {\n    val greeting="hello"\n    println(greeting)\n}\n',
				);
			},
			run: async (filePath, dir) =>
				ktlintRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "kotlin" }) as never,
				),
		},
		{
			tool: "rubocop",
			expectedRule: "SpaceAroundOperators",
			available: () => findOnPath("rubocop") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, ".rubocop.yml"),
					"AllCops:\n  NewCops: disable\n",
				);
				fs.writeFileSync(path.join(dir, ".rubocop"), "-a\n");
				fs.writeFileSync(
					path.join(dir, "a.rb"),
					"# frozen_string_literal: true\n\ndef greet\n  x=1\n  x\nend\n",
				);
			},
			run: async (filePath, dir) =>
				rubocopRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "ruby" }) as never,
				),
		},
		{
			tool: "rust-clippy",
			expectedRule: "unused_variables",
			available: cargoClippyAvailable,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, "Cargo.toml"),
					'[package]\nname = "ro"\nversion = "0.1.0"\nedition = "2021"\n',
				);
				fs.writeFileSync(
					path.join(dir, "Cargo.lock"),
					'# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "ro"\nversion = "0.1.0"\n',
				);
				fs.mkdirSync(path.join(dir, "src"));
				fs.writeFileSync(
					path.join(dir, "src", "main.rs"),
					"fn main() {\n    let x = 1;\n}\n",
				);
			},
			run: async (filePath, dir) =>
				rustClippyRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "rust" }) as never,
				),
		},
		{
			tool: "dart-analyze",
			expectedRule: "invalid_assignment",
			available: () => findOnPath("dart") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, "analysis_options.yaml"),
					"linter:\n  rules:\n    - avoid_print\n",
				);
				fs.writeFileSync(
					path.join(dir, "bad.dart"),
					"void main() {\n  int x = 'not a number';\n  print(x);\n}\n",
				);
			},
			run: async (filePath, dir) =>
				dartAnalyzeRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "dart" }) as never,
				),
		},
		{
			tool: "detekt",
			expectedRule: "ForbiddenComment",
			available: () => findOnPath("detekt") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, "detekt.yml"),
					"style:\n  ForbiddenComment:\n    active: true\n    comments:\n      - 'TODO:'\n",
				);
				fs.writeFileSync(
					path.join(dir, "Bad.kt"),
					'fun main() {\n    // TODO: replace this placeholder\n    println("ok")\n}\n',
				);
			},
			run: async (filePath, dir) =>
				detektRunner.run(
					makeRunnerCtx(filePath, dir, { kind: "kotlin" }) as never,
				),
		},
	];
}

let env: ReturnType<typeof setupTestEnvironment>;
let root: string;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-ro-");
	root = env.tmpDir;
	// Cargo writes build output under target/; keep it outside every project
	// tree snapshot so source, config and lock file stay asserted.
	vi.stubEnv("CARGO_TARGET_DIR", path.join(root, "cargo-target"));
	setProjectTrustState("trusted");
});

afterEach(() => {
	vi.unstubAllEnvs();
	setProjectTrustState("unknown");
	env.cleanup();
});

for (const row of rows()) {
	const file =
		row.tool === "rust-clippy"
			? "src/main.rs"
			: row.tool === "detekt"
				? "Bad.kt"
				: row.tool === "ktlint"
					? "Bad.kt"
					: row.tool === "dart-analyze"
						? "bad.dart"
						: row.tool === "rubocop"
							? "a.rb"
							: row.tool === "sqlfluff"
								? "a.sql"
								: row.tool === "markdownlint"
									? "doc.md"
									: row.tool === "stylelint"
										? "a.css"
										: row.tool === "eslint" ||
											  row.tool === "oxlint" ||
											  row.tool === "biome"
											? "a.js"
											: row.tool === "golangci-lint"
												? "bad.go"
												: "a.py";
	it.skipIf(!row.available())(
		`${row.tool}: keeps the bytes and reports findings through its real runner`,
		async () => {
			const dir = path.join(root, row.tool.replaceAll(/[^a-z0-9]/gi, "_"));
			fs.mkdirSync(dir, { recursive: true });
			row.plant(dir);
			const filePath = path.join(dir, file);
			const before = snapshotTree(dir);

			const result = await row.run(filePath, dir);

			expect(snapshotTree(dir)).toEqual(before);
			expect(
				result.diagnostics.some((d) => d.rule?.includes(row.expectedRule)),
			).toBe(true);
		},
	);
}

describe("read-only linter checks (#5310)", () => {
	it.skipIf(findOnPath("markdownlint-cli2") === null)(
		"markdownlint with no package beside the command and no managed copy skips instead of writing",
		async () => {
			const dir = path.join(root, "markdown");
			fs.mkdirSync(dir);
			fs.writeFileSync(
				path.join(dir, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ fix: true }),
			);
			const filePath = path.join(dir, "doc.md");
			const source = "# Title\n\ntext   \n";
			fs.writeFileSync(filePath, source);
			const bin = path.join(root, "wrapper-bin");
			const target = findOnPath("markdownlint-cli2") as string;
			writeCommandStub(
				bin,
				"markdownlint-cli2",
				`#!/bin/sh\nexec "${target}" "$@"\n`,
				`@echo off\r\ncall "${target}" %*\r\n`,
			);
			vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);

			const result = await markdownlintRunner.run(
				makeRunnerCtx(filePath, dir, { kind: "markdown" }) as never,
			);

			expect(fs.readFileSync(filePath, "utf8")).toBe(source);
			expect(result.status).toBe("skipped");
			expect(result.skipReason).toBe("read-only-check-unavailable");
		},
	);

	it("stylelint with no package beside the command and no managed copy skips instead of writing", async () => {
		const dir = path.join(root, "style-wrapper");
		fs.mkdirSync(dir);
		fs.writeFileSync(
			path.join(dir, ".stylelintrc.json"),
			JSON.stringify({ fix: true, rules: { "color-hex-length": "short" } }),
		);
		const filePath = path.join(dir, "a.css");
		const source = "a {\n  color: #ffffff;\n}\n";
		fs.writeFileSync(filePath, source);
		const bin = path.join(root, "style-wrapper-bin");
		writeCommandStub(
			bin,
			"stylelint",
			'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "stylelint 18.3.0"; exit 0; fi\nexit 0\n',
			'@echo off\r\nif "%1"=="--version" (echo stylelint 18.3.0 & exit /b 0)\r\nexit /b 0\r\n',
		);
		vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);

		const result = await stylelintRunner.run(
			makeRunnerCtx(filePath, dir, { kind: "css" }) as never,
		);

		expect(fs.readFileSync(filePath, "utf8")).toBe(source);
		expect(result.status).toBe("skipped");
		expect(result.skipReason).toBe("read-only-check-unavailable");
	});

	it("stylelint child lints an older package without resolveConfig through its output report", async () => {
		const dir = path.join(root, "style-old-api");
		const pkg = path.join(dir, "node_modules", "stylelint");
		fs.mkdirSync(path.join(pkg, "lib"), { recursive: true });
		fs.mkdirSync(path.join(dir, "node_modules", ".bin"), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(pkg, "package.json"),
			JSON.stringify({ name: "stylelint", main: "./lib/index.cjs" }),
		);
		fs.writeFileSync(
			path.join(pkg, "lib", "index.cjs"),
			`module.exports = { lint: async ({ files }) => ({ errored: false, output: JSON.stringify([{ source: files[0], warnings: [{ line: 1, column: 1, severity: "error", rule: "color-no-invalid-hex", text: "bad hex" }], parseErrors: [] }]) }) };\n`,
		);
		const binDir = path.join(dir, "node_modules", ".bin");
		writeCommandStub(
			binDir,
			"stylelint",
			'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "13.13.1"; exit 0; fi\nexit 0\n',
			'@echo off\r\nif "%1"=="--version" (echo 13.13.1 & exit /b 0)\r\nexit /b 0\r\n',
		);
		vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
		const filePath = path.join(dir, "a.css");
		const source = "a { color: #zzz; }\n";
		fs.writeFileSync(filePath, source);

		const result = await stylelintRunner.run(
			makeRunnerCtx(filePath, dir, { kind: "css" }) as never,
		);

		expect(fs.readFileSync(filePath, "utf8")).toBe(source);
		expect(result.diagnostics.map((d) => d.rule)).toContain(
			"color-no-invalid-hex",
		);
	});

	// Recurrence: the child's `fix: false` flipped or dropped would rewrite a
	// user's file, and no other CI cell observes it (no stylelint there).
	it("stylelint child overrides a resolved fix: true so the file keeps its bytes", async () => {
		const dir = path.join(root, "style-resolved-fix");
		const pkg = path.join(dir, "node_modules", "stylelint");
		fs.mkdirSync(path.join(pkg, "lib"), { recursive: true });
		fs.writeFileSync(
			path.join(pkg, "package.json"),
			JSON.stringify({ name: "stylelint", main: "./lib/index.cjs" }),
		);
		fs.writeFileSync(
			path.join(pkg, "lib", "index.cjs"),
			`const fs = require("node:fs");
module.exports = {
	resolveConfig: async () => ({ fix: true }),
	lint: async ({ files, config }) => {
		if (config?.fix !== false) fs.writeFileSync(files[0], "rewritten\\n");
		return { errored: false, report: JSON.stringify([{ source: files[0], warnings: [{ line: 1, column: 1, severity: "error", rule: "color-no-invalid-hex", text: "bad hex" }], parseErrors: [] }]) };
	},
};
`,
		);
		const binDir = path.join(dir, "node_modules", ".bin");
		writeCommandStub(
			binDir,
			"stylelint",
			'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "16.23.1"; exit 0; fi\nexit 0\n',
			'@echo off\r\nif "%1"=="--version" (echo 16.23.1 & exit /b 0)\r\nexit /b 0\r\n',
		);
		vi.stubEnv("PATH", ``);
		const filePath = path.join(dir, "a.css");
		const source = "a { color: #zzz; }\n";
		fs.writeFileSync(filePath, source);

		const result = await stylelintRunner.run(
			makeRunnerCtx(filePath, dir, { kind: "css" }) as never,
		);

		expect(fs.readFileSync(filePath, "utf8")).toBe(source);
		// The finding proves the child ran: a skip would also keep the bytes.
		expect(result.diagnostics.map((d) => d.rule)).toContain(
			"color-no-invalid-hex",
		);
	});

	// Accepted limit: RuboCop skips this cop under --stdin. A reported cop here
	// means the limit is gone and the evidence text and changelog must change.
	it.skipIf(process.platform === "win32" || findOnPath("rubocop") === null)(
		"rubocop does not report Lint/ScriptPermission through its real runner",
		async () => {
			const dir = path.join(root, "ruby-script");
			fs.mkdirSync(dir);
			fs.writeFileSync(
				path.join(dir, ".rubocop.yml"),
				"AllCops:\n  NewCops: disable\n",
			);
			const filePath = path.join(dir, "a.rb");
			fs.writeFileSync(
				filePath,
				"#!/usr/bin/env ruby\n# frozen_string_literal: true\n\nx=1\nputs x\n",
				{ mode: 0o644 },
			);

			const result = await rubocopRunner.run(
				makeRunnerCtx(filePath, dir, { kind: "ruby" }) as never,
			);

			const rules = result.diagnostics.map((d) => d.rule);
			expect(rules).toContain("Layout/SpaceAroundOperators");
			expect(rules).not.toContain("Lint/ScriptPermission");
		},
	);

	it.skipIf(findOnPath("stylelint") === null)(
		"stylelint keeps config extends, overrides, ignoreFiles, plugins and custom syntax working under fix: false",
		async () => {
			const dir = path.join(root, "style-features");
			fs.mkdirSync(path.join(dir, "rules"), { recursive: true });
			fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
			const command = findOnPath("stylelint") as string;
			const stylelintPkg = packageNear(command, "stylelint");
			if (!stylelintPkg) {
				throw new Error(`stylelint package not found near ${command}`);
			}
			const stylelintEntry = packageEntryPath(
				stylelintPkg.dir,
				stylelintPkg.manifest,
				"lib/index.mjs",
			);
			const postcssManifestPath = createRequire(
				path.join(stylelintPkg.dir, "package.json"),
			).resolve("postcss/package.json");
			const postcssDir = path.dirname(postcssManifestPath);
			const postcssManifest = JSON.parse(
				fs.readFileSync(postcssManifestPath, "utf8"),
			) as Record<string, unknown>;
			const postcssEntry = packageEntryPath(
				postcssDir,
				postcssManifest,
				"lib/postcss.mjs",
			);
			fs.writeFileSync(
				path.join(dir, "base.json"),
				JSON.stringify({ rules: { "color-no-invalid-hex": true } }),
			);
			fs.writeFileSync(
				path.join(dir, "syntax.mjs"),
				`import postcss from ${JSON.stringify(pathToFileURL(postcssEntry).href)};\nexport const parse = postcss.parse;\nexport const stringify = postcss.stringify;\n`,
			);
			fs.writeFileSync(
				path.join(dir, "rules", "plugin.mjs"),
				`import stylelint from ${JSON.stringify(pathToFileURL(stylelintEntry).href)};\nconst ruleName = "plugin/block-comment";\nconst messages = stylelint.utils.ruleMessages(ruleName, { rejected: "avoid TODO" });\nconst rule = (enabled) => (root, result) => {\n  if (!enabled) return;\n  root.walkComments((c) => {\n    if (c.text.includes("TODO")) stylelint.utils.report({ message: messages.rejected, node: c, result, ruleName });\n  });\n};\nrule.ruleName = ruleName;\nrule.messages = messages;\nexport default stylelint.createPlugin(ruleName, rule);\n`,
			);
			fs.writeFileSync(
				path.join(dir, ".stylelintrc.json"),
				JSON.stringify({
					fix: true,
					extends: "./base.json",
					plugins: ["./rules/plugin.mjs"],
					rules: { "plugin/block-comment": true },
					overrides: [
						{ files: ["sub/*.css"], rules: { "color-hex-length": "short" } },
					],
					ignoreFiles: ["ignored.css"],
					customSyntax: "./syntax.mjs",
				}),
			);
			const source = "a {\n  color: #ffffff;\n}\n";
			const filePath = path.join(dir, "sub", "a.css");
			fs.writeFileSync(filePath, source);
			fs.writeFileSync(path.join(dir, "plugin.css"), "/* TODO */\na {}\n");
			const ignored = path.join(dir, "ignored.css");
			fs.writeFileSync(ignored, "a { color: #zzz; }\n");

			const result = await stylelintRunner.run(
				makeRunnerCtx(filePath, dir, { kind: "css" }) as never,
			);

			expect(fs.readFileSync(filePath, "utf8")).toBe(source);
			expect(result.diagnostics.map((d) => d.rule)).toContain(
				"color-hex-length",
			);

			const plugin = await stylelintRunner.run(
				makeRunnerCtx(path.join(dir, "plugin.css"), dir, {
					kind: "css",
				}) as never,
			);
			expect(plugin.diagnostics.map((d) => d.rule)).toContain(
				"plugin/block-comment",
			);

			const ignoredResult = await stylelintRunner.run(
				makeRunnerCtx(ignored, dir, { kind: "css" }) as never,
			);
			expect(fs.readFileSync(ignored, "utf8")).toBe("a { color: #zzz; }\n");
			expect(ignoredResult.diagnostics.length).toBeLessThan(1);
		},
	);
});
