// flake-shape: real-process-spawn — the defect is a tool's own config-driven
// fixer writing the file during a diagnostics pass; only the real tool and its
// config loader show whether the bytes moved.
/**
 * #5310. Every linter that can fix runs a diagnostics check that must stay
 * read-only under a project config, and still report its findings. One row per
 * `AutofixToolName`; a tool absent on this host skips, never claims the row.
 */
import * as fs from "node:fs";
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
import { removeTempDirSync } from "../../test-utils.js";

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

/** The package version near a command, without spawning it. */
function packageVersionNear(
	command: string,
	packageName: string,
): string | null {
	let dir = path.dirname(fs.realpathSync(command));
	for (let depth = 0; depth < 5; depth += 1) {
		try {
			const manifest = JSON.parse(
				fs.readFileSync(path.join(dir, "package.json"), "utf8"),
			) as { name?: unknown; version?: unknown };
			if (
				manifest.name === packageName &&
				typeof manifest.version === "string"
			) {
				return manifest.version;
			}
		} catch {
			// none: keep walking to the package root
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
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
			expectedRule: "errcheck",
			available: () => findOnPath("golangci-lint") !== null,
			plant: (dir) => {
				fs.writeFileSync(
					path.join(dir, ".golangci.yml"),
					'version: "2"\nissues:\n  fix: true\n',
				);
				fs.writeFileSync(path.join(dir, "go.mod"), "module ro\n\ngo 1.21\n");
				fs.writeFileSync(
					path.join(dir, "bad.go"),
					'package main\n\nimport "os"\n\nfunc main() {\n\tos.Remove("x")\n}\n\nfunc unused() {}\n',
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
			available: () =>
				findOnPath("cargo") !== null &&
				// The worker pins HOME; a rustup shim needs the real toolchain
				// home in RUSTUP_HOME to find clippy.
				(process.env.RUSTUP_HOME !== undefined ||
					fs.existsSync(path.join(process.env.HOME ?? "", ".rustup"))),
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

let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "", "pi-lens-ro-"));
	fs.mkdirSync(path.join(root, ".git"));
	// Cargo writes build output under target/; keep it outside every project
	// tree snapshot so source, config and lock file stay asserted.
	vi.stubEnv("CARGO_TARGET_DIR", path.join(root, "cargo-target"));
	setProjectTrustState("trusted");
});

afterEach(() => {
	vi.unstubAllEnvs();
	setProjectTrustState("unknown");
	removeTempDirSync(root);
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
			fs.mkdirSync(bin);
			const wrapper = path.join(bin, "markdownlint-cli2");
			fs.writeFileSync(
				wrapper,
				`#!/bin/sh\nexec "${findOnPath("markdownlint-cli2") as string}" "$@"\n`,
				{ mode: 0o755 },
			);
			vi.stubEnv(
				"PATH",
				`${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`,
			);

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
		fs.mkdirSync(bin);
		const wrapper = path.join(bin, "stylelint");
		fs.writeFileSync(
			wrapper,
			'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "stylelint 18.3.0"; exit 0; fi\nexit 0\n',
			{ mode: 0o755 },
		);
		vi.stubEnv("PATH", `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`);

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
		const shim = path.join(dir, "node_modules", ".bin", "stylelint");
		fs.writeFileSync(
			shim,
			'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "13.13.1"; exit 0; fi\nexit 0\n',
			{ mode: 0o755 },
		);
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

	it.skipIf(findOnPath("stylelint") === null)(
		"stylelint keeps config extends, overrides, ignoreFiles, plugins and custom syntax working under fix: false",
		async () => {
			const dir = path.join(root, "style-features");
			fs.mkdirSync(path.join(dir, "rules"), { recursive: true });
			fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
			const bin = findOnPath("stylelint") as string;
			const modulesDir = path.join(path.dirname(bin), "..");
			const postcssEntry = path.join(
				fs.realpathSync(path.join(modulesDir, "postcss")),
				"lib",
				"postcss.mjs",
			);
			const stylelintEntry = path.join(
				fs.realpathSync(path.join(modulesDir, "stylelint")),
				"lib",
				"index.mjs",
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
