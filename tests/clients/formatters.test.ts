/**
 * Formatter Tests
 *
 * Tests the venv/vendor/node_modules resolution helpers and nearest-wins
 * package.json detection logic introduced in bfc0885 and 83865c1.
 *
 * Covered:
 *  1. resolveCommand — biome/prettier prefer node_modules/.bin over npx
 *  2. resolveCommand — ruff/black prefer .venv over global
 *  3. resolveCommand — rubocop/standardrb use `bundle exec` when Gemfile.lock found
 *  4. resolveCommand — php-cs-fixer prefers vendor/bin over global
 *  5. resolveCommand walk-up — binary at project root found from deep subdir
 *  6. Nearest-wins: biome/prettier detection stops at closest package.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ResolvedFormatterCommand,
	SKIP_FORMATTING,
	biomeFormatter,
	blackFormatter,
	cmakeFormatFormatter,
	cljfmtFormatter,
	clearFormatterRuntimeState,
	cueFormatter,
	gleamFormatter,
	terragruntHclFormatter,
	formatFile,
	diagnosticTail,
	getFormattersForFile,
	googleJavaFormatFormatter,
	invalidateFormatterCacheForPath,
	oxfmtFormatter,
	phpCsFixerFormatter,
	prettierFormatter,
	psscriptanalyzerFormatFormatter,
	resolveFormatterCwd,
	rubocopFormatter,
	ruffFormatter,
	standardrbFormatter,
	shfmtFormatter,
	ALL_FORMATTERS,
	styluaFormatter,
	ktlintFormatter,
	typstyleFormatter,
} from "../../clients/formatters.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { ROOT_RULES } from "../../clients/tool-cwd.js";
import { setProjectTrustState } from "../../clients/project-trust.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";
import { _getSpotlessGradleReadCountForTests } from "../../clients/tool-policy.js";

// ---------------------------------------------------------------------------
// Platform helpers
// ---------------------------------------------------------------------------

const isWin = process.platform === "win32";

/** Create a fake executable */
function makeFakeExe(filePath: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(
		filePath,
		isWin ? "@echo off\r\n" : "#!/bin/sh\necho fake\n",
	);
	if (!isWin) fs.chmodSync(filePath, 0o755);
}

/** Platform-correct path for a venv binary */
function venvBin(root: string, binary: string): string {
	return isWin
		? path.join(root, ".venv", "Scripts", `${binary}.exe`)
		: path.join(root, ".venv", "bin", binary);
}

/** Platform-correct path for a vendor/bin binary */
function vendorBin(root: string, binary: string): string {
	return isWin
		? path.join(root, "vendor", "bin", `${binary}.bat`)
		: path.join(root, "vendor", "bin", binary);
}

/** Platform-correct path for node_modules/.bin binary */
function nodeModulesBin(root: string, binary: string): string {
	return isWin
		? path.join(root, "node_modules", ".bin", `${binary}.cmd`)
		: path.join(root, "node_modules", ".bin", binary);
}

/** Dummy file path inside a directory */
function fileIn(dir: string, name = "index.ts"): string {
	return path.join(dir, name);
}

async function withPathShim(
	binaryName: string,
	fn: () => Promise<void> | void,
): Promise<void> {
	const shimDir = path.join(tmpDir, "shims");
	const exeName = isWin ? `${binaryName}.cmd` : binaryName;
	makeFakeExe(path.join(shimDir, exeName));
	const origPath = process.env.PATH;
	process.env.PATH = `${shimDir}${path.delimiter}${origPath}`;
	try {
		await fn();
	} finally {
		process.env.PATH = origPath;
	}
}

async function withIsolatedPath(fn: () => Promise<void> | void): Promise<void> {
	const isolatedPath = path.join(tmpDir, "isolated-path");
	fs.mkdirSync(isolatedPath, { recursive: true });
	const origPath = process.env.PATH;
	process.env.PATH = isolatedPath;
	try {
		await fn();
	} finally {
		if (origPath === undefined) delete process.env.PATH;
		else process.env.PATH = origPath;
	}
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let tmpDir: string;
let cleanup: () => void;

beforeEach(() => {
	// This suite plants project-local rungs on purpose; the trust gate itself
	// is witnessed in `project-local-bin-trust.test.ts`.
	setProjectTrustState("trusted");
	({ tmpDir, cleanup } = setupTestEnvironment("pi-lens-fmt-test-"));
});

afterEach(() => {
	clearFormatterRuntimeState();
	resetDegradationLedger();
	cleanup();
});

it("formatFile declines before spawning when agreement evidence is unreadable (#3007)", async () => {
	fs.writeFileSync(path.join(tmpDir, "package.json"), "{ broken");
	const filePath = fileIn(tmpDir, "Example.kt");
	fs.writeFileSync(filePath, "fun main() {}\n");
	const result = await formatFile(filePath, ktlintFormatter);
	expect(result).toMatchObject({
		success: true,
		changed: false,
		outcome: "unavailable",
	});
});

it("retains the bounded formatter traceback tail (#3312)", async () => {
	const longDiagnostic = "x".repeat(301);
	const traceback = [
		"Traceback (most recent call last):",
		'  File "cmake-format", line 5, in <module>',
		"    from cmakelang.format.__main__ import main",
		"ModuleNotFoundError: No module named 'cmakelang'",
		longDiagnostic,
	].join("\n");

	// Enter through formatFile: this is the recurrence from #3312, where the
	// nightly rendered only the traceback header and hid the import failure.
	await withPathShim("cmake-format", async () => {
		const executable = path.join(tmpDir, "shims", "cmake-format");
		fs.writeFileSync(
			executable,
			// The #3312 shape: the install answers `--version` and dies on the first
			// real run (a missing PyYAML). A shim that failed `--version` too would
			// be a broken tool, which the ladder reports as unavailable (#5410).
			`#!/bin/sh\n[ "$1" = "--version" ] && exit 0\nprintf '%s\\n' 'Traceback (most recent call last):' '  File "cmake-format", line 5, in <module>' '    from cmakelang.format.__main__ import main' "ModuleNotFoundError: No module named 'cmakelang'" '${longDiagnostic}' >&2\nexit 1\n`,
		);
		fs.chmodSync(executable, 0o755);
		const filePath = fileIn(tmpDir, "CMakeLists.cmake");
		fs.writeFileSync(filePath, "add_library(foo bar.c)\n");
		fs.writeFileSync(
			path.join(tmpDir, ".cmake-format.yaml"),
			"line_width: 80\n",
		);

		const result = await formatFile(filePath, cmakeFormatFormatter);
		expect(result).toMatchObject({
			success: false,
			outcome: "failed",
			error: `${traceback.slice(0, -longDiagnostic.length)}${"x".repeat(300)}`,
		});
	});

	expect(diagnosticTail(`${"noise\n".repeat(25)}last line`, 20)).toBe(
		`${"noise\n".repeat(19)}last line`.trimEnd(),
	);
});

// ---------------------------------------------------------------------------
// 1: node_modules/.bin resolution (biome, prettier)
// ---------------------------------------------------------------------------

describe("resolveCommand — node_modules/.bin", () => {
	it("biome: pins detected two-space indentation when unconfigured", async () => {
		const binPath = nodeModulesBin(tmpDir, "biome");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "index.ts");
		fs.writeFileSync(filePath, "function f() {\n  return 1;\n}\n");

		const cmd = await biomeFormatter.resolveCommand!(filePath, tmpDir);

		expect(cmd).toContain("--indent-style");
		expect(cmd).toContain("space");
		expect(cmd).toContain("--indent-width");
		expect(cmd).toContain("2");
	});

	// Recurrence this pins (#4321): tab evidence proves the style, not a display
	// width, and the invented `--indent-width 1` made Biome re-wrap lines near 80
	// columns that its own default had already formatted. Exact argv, so a
	// reintroduced width flag on any style-pinning formatter reds here.
	it("biome: pins tab style without inventing an indent width (#4321)", async () => {
		const binPath = nodeModulesBin(tmpDir, "biome");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "index.ts");
		fs.writeFileSync(filePath, "function f() {\n\treturn 1;\n}\n");

		expect(await biomeFormatter.resolveCommand!(filePath, tmpDir)).toEqual([
			binPath,
			"format",
			"--write",
			"--no-errors-on-unmatched",
			"--indent-style",
			"tab",
			filePath,
		]);
	});

	it("prettier: pins tab style without inventing a tab width (#4321)", async () => {
		const binPath = nodeModulesBin(tmpDir, "prettier");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "app.ts");
		fs.writeFileSync(filePath, "function f() {\n\treturn 1;\n}\n");

		expect(await prettierFormatter.resolveCommand!(filePath, tmpDir)).toEqual([
			binPath,
			"--write",
			"--use-tabs",
			filePath,
		]);
	});

	// Recurrence this pins (#4321 F1): the Prettier space arm must carry its
	// detected width. Dropping `--tab-width` leaves Prettier on its own default
	// width, so this exact-argv row reds on that mutation.
	it("prettier: pins space style and detected tab width (#4321)", async () => {
		const binPath = nodeModulesBin(tmpDir, "prettier");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "app.ts");
		fs.writeFileSync(filePath, "function f() {\n  return 1;\n}\n");

		expect(await prettierFormatter.resolveCommand!(filePath, tmpDir)).toEqual([
			binPath,
			"--write",
			"--no-use-tabs",
			"--tab-width",
			"2",
			filePath,
		]);
	});

	it("biome: ancestor editorconfig disables inferred style flags", async () => {
		const binPath = nodeModulesBin(tmpDir, "biome");
		makeFakeExe(binPath);
		const nestedDir = path.join(tmpDir, "packages", "app");
		fs.mkdirSync(nestedDir, { recursive: true });
		fs.writeFileSync(path.join(tmpDir, ".editorconfig"), "root = true\n");
		const filePath = fileIn(nestedDir, "index.ts");
		fs.writeFileSync(filePath, "function f() {\n      return 1;\n}\n");

		const cmd = await biomeFormatter.resolveCommand!(filePath, nestedDir);

		expect(cmd).toEqual([
			binPath,
			"format",
			"--write",
			"--no-errors-on-unmatched",
			"--use-editorconfig=true",
			filePath,
		]);
	});

	it("biome: prefers local node_modules/.bin/biome over npx", async () => {
		const binPath = nodeModulesBin(tmpDir, "biome");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "index.ts");

		const cmd = await biomeFormatter.resolveCommand!(filePath, tmpDir);

		expect(cmd).not.toBeNull();
		expect(cmd![0]).toBe(binPath);
		expect(cmd).toContain("--write");
		expect(cmd).toContain(filePath);
	});

	it("prettier: prefers local node_modules/.bin/prettier over npx", async () => {
		const binPath = nodeModulesBin(tmpDir, "prettier");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "app.tsx");

		const cmd = await prettierFormatter.resolveCommand!(filePath, tmpDir);

		expect(cmd).not.toBeNull();
		expect(cmd![0]).toBe(binPath);
		expect(cmd).toContain("--write");
		expect(cmd).toContain(filePath);
	});

	it("prettier: skips when indentation is undetectable and no config exists", async () => {
		const binPath = nodeModulesBin(tmpDir, "prettier");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "app.tsx");
		fs.writeFileSync(filePath, "const value = 1;\n");

		expect(await prettierFormatter.resolveCommand!(filePath, tmpDir)).toBe(
			SKIP_FORMATTING,
		);
	});
});

// #5410: a working PATH binary needs no managed lookup, but PATH no longer
// outranks a managed binary: the ladder asks managed first, as the runners do
// (`tests/clients/formatter-tool-ladder-5410.test.ts` pins that order).
describe("resolveCommand — a working PATH binary needs no managed lookup (#2767, #5410)", () => {
	it.each([
		["black", blackFormatter, "main.py"],
		["cmake-format", cmakeFormatFormatter, "CMakeLists.cmake"],
		["stylua", styluaFormatter, "main.lua"],
		["google-java-format", googleJavaFormatFormatter, "Main.java"],
		["cljfmt", cljfmtFormatter, "main.clj"],
		["oxfmt", oxfmtFormatter, "main.ts"],
		["php-cs-fixer", phpCsFixerFormatter, "main.php"],
	] as const)(
		"uses PATH %s without consulting getToolPath",
		async (toolId, formatter, fileName) => {
			const pathDir = path.join(tmpDir, "path-bin");
			const pathBinary = path.join(pathDir, isWin ? `${toolId}.cmd` : toolId);
			const managedBinary = path.join(
				tmpDir,
				"managed-bin",
				isWin ? `${toolId}.exe` : toolId,
			);
			makeFakeExe(pathBinary);
			makeFakeExe(managedBinary);
			const originalPath = process.env.PATH;
			process.env.PATH = `${pathDir}${path.delimiter}${originalPath ?? ""}`;
			const installer = await import("../../clients/installer/index.js");
			const managedSpy = vi
				.spyOn(installer, "getToolPath")
				.mockResolvedValue(managedBinary);
			try {
				const command = await formatter.resolveCommand!(
					fileIn(tmpDir, fileName),
					tmpDir,
				);
				expect(path.basename(String(command?.[0]))).toMatch(
					new RegExp(`^${toolId}(\\.cmd)?$`),
				);
				expect(managedSpy).not.toHaveBeenCalledWith(toolId);
			} finally {
				managedSpy.mockRestore();
				process.env.PATH = originalPath;
			}
		},
	);
});

// Recurrence: gleam has no TOOL_COMMAND_SPECS row, and the managed copy ran
// ahead of the one on PATH.
describe("PATH before the managed formatter (#6475)", () => {
	it.each([
		["cue", cueFormatter, "main.cue", "#!/bin/sh\necho fake\n"],
		[
			"terragrunt",
			terragruntHclFormatter,
			"terragrunt.hcl",
			"#!/bin/sh\necho fake\n",
		],
		["gleam", gleamFormatter, "main.gleam", "#!/bin/sh\necho fake\n"],
		["gleam", gleamFormatter, "main.gleam", "#!/bin/sh\nexit 1\n"],
	] as const)(
		"runs the PATH %s over the managed copy",
		async (toolId, formatter, fileName, script) => {
			const managed = path.join(tmpDir, "managed-bin", toolId);
			makeFakeExe(managed);
			const installer = await import("../../clients/installer/index.js");
			const spy = vi.spyOn(installer, "getToolPath").mockResolvedValue(managed);
			try {
				await withPathShim(toolId, async () => {
					const shim = path.join(
						tmpDir,
						"shims",
						isWin ? `${toolId}.cmd` : toolId,
					);
					if (!isWin) fs.writeFileSync(shim, script);
					const command = await formatter.resolveCommand?.(
						fileIn(tmpDir, fileName),
						tmpDir,
					);
					// A tool with a command row runs by name, gleam by path.
					expect([toolId, shim]).toContain(command?.[0]);
				});
			} finally {
				spy.mockRestore();
			}
		},
	);
});

// A tool with a row keeps its ladder's verdict: a PATH copy that fails the
// version check is not asked for a second time.
it("runs the managed cue over a broken PATH copy", async () => {
	const managed = path.join(tmpDir, "managed-bin", "cue");
	makeFakeExe(managed);
	const installer = await import("../../clients/installer/index.js");
	const spy = vi.spyOn(installer, "getToolPath").mockResolvedValue(managed);
	try {
		await withPathShim("cue", async () => {
			fs.writeFileSync(
				path.join(tmpDir, "shims", isWin ? "cue.cmd" : "cue"),
				isWin ? "@exit /b 1\r\n" : "#!/bin/sh\nexit 1\n",
			);
			const command = await cueFormatter.resolveCommand?.(
				fileIn(tmpDir, "main.cue"),
				tmpDir,
			);
			expect(command?.[0]).toBe(managed);
		});
	} finally {
		spy.mockRestore();
	}
});

// #6475: the Windows nightly installed cue and terragrunt into pi-lens's own
// bin, which is not on PATH there, and selected no formatter.
describe("a formatter pi-lens installed, off PATH (#6475)", () => {
	it.each([
		["cue", cueFormatter, "main.cue", ["fmt"]],
		[
			"terragrunt",
			terragruntHclFormatter,
			"terragrunt.hcl",
			["hcl", "fmt", "--file"],
		],
		["gleam", gleamFormatter, "main.gleam", ["format"]],
	] as const)(
		"selects and runs the managed %s",
		async (toolId, formatter, fileName, args) => {
			fs.writeFileSync(path.join(tmpDir, "gleam.toml"), "");
			const managed = path.join(
				tmpDir,
				"managed-bin",
				isWin ? toolId + ".exe" : toolId,
			);
			makeFakeExe(managed);
			const installer = await import("../../clients/installer/index.js");
			const spy = vi
				.spyOn(installer, "getToolPath")
				.mockImplementation(async (id) =>
					id === toolId ? managed : undefined,
				);
			try {
				await withIsolatedPath(async () => {
					const filePath = fileIn(tmpDir, fileName);
					expect(await formatter.detect(tmpDir)).toBe(true);
					expect(await formatter.resolveCommand?.(filePath, tmpDir)).toEqual([
						managed,
						...args,
						filePath,
					]);
				});
			} finally {
				spy.mockRestore();
			}
		},
	);
});

describe("managed formatter absence is typed (#2767)", () => {
	it.each([
		["black", blackFormatter, "main.py"],
		["cmake-format", cmakeFormatFormatter, "CMakeLists.cmake"],
		["stylua", styluaFormatter, "main.lua"],
		["cljfmt", cljfmtFormatter, "main.clj"],
		["php-cs-fixer", phpCsFixerFormatter, "main.php"],
		["google-java-format", googleJavaFormatFormatter, "Main.java"],
		["oxfmt", oxfmtFormatter, "main.ts"],
		["typstyle", typstyleFormatter, "main.typ"],
	] as const)(
		"returns formatter-unavailable for %s when every candidate is absent",
		async (_toolId, formatter, fileName) => {
			// #2767: a resolver that proved every candidate absent must not return
			// null, because the generic fallback would spawn the missing bare command.
			await withIsolatedPath(async () => {
				const command = await formatter.resolveCommand!(
					fileIn(tmpDir, fileName),
					tmpDir,
				);
				expect(command).toBe("formatter-unavailable");
				if (_toolId === "typstyle") {
					expect(getDegradationSummary()).toContainEqual(
						expect.objectContaining({ kind: "formatter-unavailable" }),
					);
				}
			});
		},
	);
});

describe("formatter child cwd", () => {
	it("keeps a marker row for every registered formatter marker", () => {
		const registered = new Set(
			ALL_FORMATTERS.map((formatter) => formatter.name),
		);
		const expected = [
			"biome",
			"prettier",
			"oxfmt",
			"sqlfluff",
			"rustfmt",
			"rubocop",
			"standardrb",
			"clang-format",
			"php-cs-fixer",
			"stylua",
			"ocamlformat",
			"google-java-format",
			"cljfmt",
			"cmake-format",
			"psscriptanalyzer-format",
			"csharpier",
			"ormolu",
			"taplo",
			"terraform",
			"swiftformat",
			"fantomas",
			"mix",
			"shfmt",
			"ktlint",
			"ktfmt",
			"typstyle",
		];
		const rows = Object.keys(ROOT_RULES)
			.filter((key) => key.startsWith("formatter:"))
			.map((key) => key.slice("formatter:".length));
		const missing = expected.filter((name) => !rows.includes(name));
		const unknown = rows.filter((name) => !registered.has(name));
		// A missing row silently changes that formatter to its language's table.
		// ruff and black have none on purpose: they read the Python table their
		// runner twin reads (#6086).
		expect(missing).toEqual([]);
		expect(unknown).toEqual([]);
	});
	it("uses the nearest project marker, not the file directory", () => {
		const nestedDir = path.join(tmpDir, "src", "deep");
		fs.mkdirSync(nestedDir, { recursive: true });
		fs.writeFileSync(path.join(tmpDir, ".gitignore"), "ignored.md\n");
		fs.writeFileSync(path.join(tmpDir, ".prettierignore"), "keep.md\n");
		const filePath = path.join(nestedDir, "app.tsx");
		fs.writeFileSync(filePath, "function f() {\n  return 1;\n}\n");

		expect(resolveFormatterCwd(filePath, "prettier")).toBe(tmpDir);
	});

	it("keeps the file directory when no project marker exists", () => {
		const nestedDir = path.join(tmpDir, "isolated", "src");
		fs.mkdirSync(nestedDir, { recursive: true });
		const filePath = path.join(nestedDir, "app.tsx");
		fs.writeFileSync(filePath, "function f() {\n  return 1;\n}\n");

		expect(resolveFormatterCwd(filePath, undefined, tmpDir)).toBe(nestedDir);
	});

	it("does not adopt an ignore file at the home ceiling", () => {
		const homeDir = path.join(tmpDir, "home");
		const nestedDir = path.join(homeDir, "project", "src");
		fs.mkdirSync(nestedDir, { recursive: true });
		fs.writeFileSync(path.join(homeDir, ".gitignore"), "ignored.md\n");
		const filePath = path.join(nestedDir, "app.tsx");
		fs.writeFileSync(filePath, "function f() {\n  return 1;\n}\n");

		expect(resolveFormatterCwd(filePath, undefined, homeDir)).toBe(nestedDir);
	});

	it("lets a nearer ignore marker win", () => {
		const intermediateDir = path.join(tmpDir, "src");
		fs.mkdirSync(intermediateDir, { recursive: true });
		fs.writeFileSync(path.join(tmpDir, ".gitignore"), "*.md\n");
		fs.writeFileSync(path.join(intermediateDir, ".prettierignore"), "*.tsx\n");
		const filePath = path.join(intermediateDir, "app.tsx");
		fs.writeFileSync(filePath, "function f() {\n  return 1;\n}\n");

		expect(resolveFormatterCwd(filePath, "prettier")).toBe(intermediateDir);
	});

	it.each([
		["empty .git directory", "directory"],
		["real .git directory", "real-directory"],
		["worktree .git file", "file"],
	] as const)("recognizes %s only as a real repository marker", (_, kind) => {
		const repoDir = path.join(tmpDir, `git-marker-${kind}`);
		const nestedDir = path.join(repoDir, "src");
		fs.mkdirSync(nestedDir, { recursive: true });
		if (kind === "directory" || kind === "real-directory") {
			fs.mkdirSync(path.join(repoDir, ".git"));
			if (kind === "real-directory") {
				fs.writeFileSync(
					path.join(repoDir, ".git", "HEAD"),
					"ref: refs/heads/main\n",
				);
			}
		} else {
			fs.writeFileSync(
				path.join(repoDir, ".git"),
				"gitdir: /shared/main/.git/worktrees/demo\n",
			);
		}
		const filePath = path.join(nestedDir, "app.tsx");
		fs.writeFileSync(filePath, "function f() {\n  return 1;\n}\n");

		expect(resolveFormatterCwd(filePath, "prettier")).toBe(
			kind === "directory" ? nestedDir : repoDir,
		);
	});
});

describe("resolveCommand — shfmt style preservation", () => {
	it("pins detected two-space indentation when unconfigured", async () => {
		await withPathShim("shfmt", async () => {
			const filePath = fileIn(tmpDir, "script.sh");
			fs.writeFileSync(filePath, "if true; then\n  echo hi\nfi\n");

			const cmd = await shfmtFormatter.resolveCommand!(filePath, tmpDir);

			expect(cmd).toContain("-i");
			expect(cmd).toContain("2");
		});
	});
});

// ---------------------------------------------------------------------------
// 2: venv resolution (ruff, black)
// ---------------------------------------------------------------------------

describe("resolveCommand — .venv", () => {
	it("ruff: returns venv binary when present", async () => {
		const binPath = venvBin(tmpDir, "ruff");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "main.py");

		const cmd = await ruffFormatter.resolveCommand!(filePath, tmpDir);

		expect(cmd).not.toBeNull();
		expect(cmd![0]).toBe(binPath);
		expect(cmd).toContain("format");
		expect(cmd).toContain(filePath);
	});

	// `ruff format` rejects --indent-style/--indent-width ("unexpected argument",
	// exit 2). Back when exit-code strictness was opt-in and ruff had not opted
	// in, formatFile reported that as a clean unchanged file — every unconfigured
	// Python file silently went
	// unformatted. Style must be pinned via inline TOML overrides instead.
	it("ruff: pins detected indentation via --config, never bare --indent-* flags", async () => {
		const binPath = venvBin(tmpDir, "ruff");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "main.py");
		fs.writeFileSync(filePath, "def f():\n    return 1\n");

		const cmd = await ruffFormatter.resolveCommand!(filePath, tmpDir);

		expect(cmd).not.toBeNull();
		// Exact argv, not containment: containment stayed green when a review
		// probe appended an invented flag — only strict equality screens CLI
		// drift against the real ruff interface (#1336 review finding).
		expect(cmd).toEqual([
			binPath,
			"format",
			"--force-exclude",
			"--config",
			"indent-width=4",
			"--config",
			"format.indent-style='space'",
			filePath,
		]);
	});

	it("ruff: pins detected tab indentation via --config", async () => {
		const binPath = venvBin(tmpDir, "ruff");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "main.py");
		fs.writeFileSync(filePath, "def f():\n\treturn 1\n");

		const cmd = await ruffFormatter.resolveCommand!(filePath, tmpDir);

		expect(cmd).toEqual([
			binPath,
			"format",
			"--force-exclude",
			"--config",
			"format.indent-style='tab'",
			filePath,
		]);
	});

	it("ruff: skips when indentation is undetectable and no config exists", async () => {
		const binPath = venvBin(tmpDir, "ruff");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "main.py");
		fs.writeFileSync(filePath, "value = 1\n");

		expect(await ruffFormatter.resolveCommand!(filePath, tmpDir)).toBe(
			SKIP_FORMATTING,
		);
	});

	it("ruff: falls back to discovered global install when no venv binary", async () => {
		await withPathShim("ruff", async () => {
			const cmd = await ruffFormatter.resolveCommand!(
				fileIn(tmpDir, "main.py"),
				tmpDir,
			);
			expect(cmd).not.toBeNull();
			expect(String(cmd![0]).toLowerCase()).toContain("ruff");
			expect(cmd).toContain("format");
		});
	});

	it("black: returns venv binary when present", async () => {
		const binPath = venvBin(tmpDir, "black");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "main.py");

		const cmd = await blackFormatter.resolveCommand!(filePath, tmpDir);

		expect(cmd).not.toBeNull();
		expect(cmd![0]).toBe(binPath);
		expect(cmd![1]).toBe(filePath);
	});

	it("black: returns formatter-unavailable when no candidate resolves", async () => {
		// #3372: keep this absence assertion independent of a host-installed
		// black executable discovered through the ambient PATH.
		await withIsolatedPath(async () => {
			const cmd = await blackFormatter.resolveCommand!(
				fileIn(tmpDir, "main.py"),
				tmpDir,
			);
			expect(cmd).toBe("formatter-unavailable");
		});
	});
});

// ---------------------------------------------------------------------------
// 3: bundle exec resolution (rubocop, standardrb)
// ---------------------------------------------------------------------------

describe("resolveCommand — bundle exec", () => {
	it("rubocop: uses bundle exec when bundle + Gemfile.lock present", async () => {
		const shimDir = path.join(tmpDir, "shims");
		const bundleName = isWin ? "bundle.cmd" : "bundle";
		makeFakeExe(path.join(shimDir, bundleName));
		const origPath = process.env.PATH;
		process.env.PATH = `${shimDir}${path.delimiter}${origPath}`;
		createTempFile(tmpDir, "Gemfile.lock", "GEM\n  specs:\n");
		const filePath = fileIn(tmpDir, "app.rb");

		try {
			const cmd = await rubocopFormatter.resolveCommand!(filePath, tmpDir);
			expect(cmd).not.toBeNull();
			expect(cmd![0]).toBe("bundle");
			expect(cmd).toContain("exec");
			expect(cmd).toContain("rubocop");
			expect(cmd).toContain(filePath);
		} finally {
			process.env.PATH = origPath;
		}
	});

	it("rubocop: returns null when no Gemfile.lock", async () => {
		const cmd = await rubocopFormatter.resolveCommand!(
			fileIn(tmpDir, "app.rb"),
			tmpDir,
		);
		expect(cmd).toBeNull();
	});

	it("standardrb: uses bundle exec when Gemfile.lock present", async () => {
		const shimDir = path.join(tmpDir, "shims");
		const bundleName = isWin ? "bundle.cmd" : "bundle";
		makeFakeExe(path.join(shimDir, bundleName));
		const origPath = process.env.PATH;
		process.env.PATH = `${shimDir}${path.delimiter}${origPath}`;
		createTempFile(tmpDir, "Gemfile.lock", "GEM\n  specs:\n");

		try {
			const cmd = await standardrbFormatter.resolveCommand!(
				fileIn(tmpDir, "app.rb"),
				tmpDir,
			);
			expect(cmd).not.toBeNull();
			expect(cmd![0]).toBe("bundle");
			expect(cmd).toContain("standardrb");
		} finally {
			process.env.PATH = origPath;
		}
	});
});

// ---------------------------------------------------------------------------
// 4: vendor/bin resolution (php-cs-fixer)
// ---------------------------------------------------------------------------

describe("resolveCommand — vendor/bin", () => {
	it("php-cs-fixer: prefers vendor/bin over global binary", async () => {
		const binPath = vendorBin(tmpDir, "php-cs-fixer");
		makeFakeExe(binPath);
		const filePath = fileIn(tmpDir, "app.php");

		const cmd = await phpCsFixerFormatter.resolveCommand!(filePath, tmpDir);

		expect(cmd).not.toBeNull();
		expect(cmd![0]).toBe(binPath);
		expect(cmd).toContain("fix");
		expect(cmd).toContain(filePath);
	});

	// The "no vendor/bin AND no PATH binary" case is NOT covered here: this
	// file never mocks `safe-spawn.js`, so a real `php-cs-fixer` on the host
	// PATH would make that assertion PATH-dependent (#2472 review F1). It is
	// covered instead in `formatter-unavailable-outcome.test.ts`, which
	// mocks `safeSpawnAsync` so every `where`/`which` probe deterministically
	// reports the tool absent — and asserts the actual current contract
	// (`FORMATTER_UNAVAILABLE`, not `null`; #2472 review F4).
});

// ---------------------------------------------------------------------------
// 5: walk-up — binary at project root found from deep subdir
// ---------------------------------------------------------------------------

describe("resolveCommand — walk-up from subdirectory", () => {
	// The venv is found from the project root (its `pyproject.toml`), not by
	// climbing from the file: a parent directory's venv is never the project's
	// (#5410, #2544 r4 F2).
	it("ruff venv at the project root is found when editing file in src/utils/", async () => {
		const rootVenvBin = venvBin(tmpDir, "ruff");
		makeFakeExe(rootVenvBin);
		fs.writeFileSync(path.join(tmpDir, "pyproject.toml"), "[tool.ruff]\n");

		const subdir = path.join(tmpDir, "src", "utils");
		fs.mkdirSync(subdir, { recursive: true });

		const cmd = await ruffFormatter.resolveCommand!(
			path.join(subdir, "helpers.py"),
			subdir,
		);

		expect(cmd).not.toBeNull();
		expect(cmd![0]).toBe(rootVenvBin);
	});

	it("node_modules/.bin/biome at root found from packages/ui/src", async () => {
		const rootBin = nodeModulesBin(tmpDir, "biome");
		makeFakeExe(rootBin);

		const subdir = path.join(tmpDir, "packages", "ui", "src");
		fs.mkdirSync(subdir, { recursive: true });

		const cmd = await biomeFormatter.resolveCommand!(
			path.join(subdir, "Button.tsx"),
			subdir,
		);

		expect(cmd).not.toBeNull();
		expect(cmd![0]).toBe(rootBin);
	});

	it("vendor/bin/php-cs-fixer at root found from src/Controllers/", async () => {
		const rootVendorBin = vendorBin(tmpDir, "php-cs-fixer");
		makeFakeExe(rootVendorBin);

		const subdir = path.join(tmpDir, "src", "Controllers");
		fs.mkdirSync(subdir, { recursive: true });

		const cmd = await phpCsFixerFormatter.resolveCommand!(
			path.join(subdir, "User.php"),
			subdir,
		);

		expect(cmd).not.toBeNull();
		expect(cmd![0]).toBe(rootVendorBin);
	});
});

// ---------------------------------------------------------------------------
// 6: nearest-wins package.json detection
// ---------------------------------------------------------------------------

describe("getFormattersForFile — policy selection", () => {
	it("uses biome as the smart default for unconfigured TypeScript files", async () => {
		const filePath = fileIn(tmpDir, "index.ts");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["biome"]);
	});

	it("uses biome as the smart default for unconfigured CSS files", async () => {
		const filePath = fileIn(tmpDir, "styles.css");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["biome"]);
	});

	it("uses ruff as the smart default for unconfigured Python files", async () => {
		const filePath = fileIn(tmpDir, "main.py");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["ruff"]);
	});

	it("does not force a formatter for unconfigured JSON files", async () => {
		const filePath = fileIn(tmpDir, "config.json");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	// #2384: unconfigured HTML/YAML commonly carry template markers ({{JS}}
	// embeds, Helm `{{ .Values.x }}`) that real Prettier corrupts. No
	// unconfigured formatter may be selected for these extensions.
	it.each(["page.html", "page.htm", "config.yaml", "config.yml"])(
		"does not force a formatter for unconfigured %s files (#2384)",
		async (name) => {
			const filePath = fileIn(tmpDir, name);
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters).toEqual([]);
		},
	);

	it.each(["page.html", "config.yaml"])(
		"runs prettier on %s when project has explicit prettier config (#2384)",
		async (name) => {
			createTempFile(tmpDir, ".prettierrc", "{}");
			const filePath = fileIn(tmpDir, name);
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["prettier"]);
		},
	);

	it("does not force prettier on unconfigured Markdown files", async () => {
		// Prettier's markdown defaults reflow lines and normalize emphasis markers,
		// producing noisy diffs on doc-only writes. Users opt in via project prettier config.
		const filePath = fileIn(tmpDir, "README.md");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("does not force prettier on unconfigured .mdx files", async () => {
		const filePath = fileIn(tmpDir, "page.mdx");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("runs prettier on Markdown when project has explicit prettier config", async () => {
		createTempFile(tmpDir, ".prettierrc", "{}");
		const filePath = fileIn(tmpDir, "README.md");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["prettier"]);
	});

	it("re-detects after a formatter config is added", async () => {
		const filePath = fileIn(tmpDir, "README.md");
		expect(await getFormattersForFile(filePath, tmpDir)).toEqual([]);
		createTempFile(tmpDir, ".prettierrc", "{}\n");
		invalidateFormatterCacheForPath(path.join(tmpDir, ".prettierrc"));
		expect(
			(await getFormattersForFile(filePath, tmpDir)).map((f) => f.name),
		).toEqual(["prettier"]);
	});

	it("does not force a formatter for unconfigured SQL files", async () => {
		const filePath = fileIn(tmpDir, "query.sql");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables config-gated SQL formatter when sqlfluff config is present", async () => {
		createTempFile(tmpDir, ".sqlfluff", "[sqlfluff]\ndialect = postgres\n");
		const filePath = fileIn(tmpDir, "query.sql");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["sqlfluff"]);
	});

	it("enables config-gated black formatter when black config is present", async () => {
		createTempFile(
			tmpDir,
			"pyproject.toml",
			"[tool.black]\nline-length = 88\n",
		);
		const filePath = fileIn(tmpDir, "main.py");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["black"]);
	});

	it("uses shfmt as the smart default for shell files when available", async () => {
		await withPathShim("shfmt", async () => {
			const filePath = fileIn(tmpDir, "script.sh");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["shfmt"]);
		});
	});

	it("does not force ktlint on unconfigured Kotlin files", async () => {
		await withPathShim("ktlint", async () => {
			const filePath = fileIn(tmpDir, "App.kt");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters).toEqual([]);
		});
	});

	it("prefers ktfmt over the ktlint default when the project opts in (#129)", async () => {
		createTempFile(tmpDir, ".ktfmt", "");
		await withPathShim("ktfmt", async () => {
			const filePath = fileIn(tmpDir, "App.kt");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["ktfmt"]);
		});
	});

	it("selects Spotless ktlint on every invocation and never ktfmt (#1306)", async () => {
		const fixtureRoot = path.resolve(
			"tests/fixtures/formatter-policy/kotlin-ktlint",
		);
		const filePath = path.join(fixtureRoot, "src", "App.kt");
		for (let invocation = 0; invocation < 5; invocation += 1) {
			const formatters = await getFormattersForFile(filePath, fixtureRoot);
			expect(formatters.map((formatter) => formatter.name)).toEqual(["ktlint"]);
			expect(formatters.some((formatter) => formatter.name === "ktfmt")).toBe(
				false,
			);
		}
	});

	it("selects ktlint for a 76-file multi-directory session with one Gradle read (#1306)", async () => {
		createTempFile(
			tmpDir,
			"settings.gradle.kts",
			"spotless {\n  kotlin {\n    ktlint()\n  }\n}\n",
		);
		const files = Array.from({ length: 76 }, (_, index) => {
			const filePath = path.join(
				tmpDir,
				"modules",
				`module-${index % 13}`,
				"src",
				`File${index}.kt`,
			);
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, `class File${index}\n`);
			return filePath;
		});
		const readsBefore = _getSpotlessGradleReadCountForTests();
		for (const filePath of files) {
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((formatter) => formatter.name)).toEqual(["ktlint"]);
		}
		expect(_getSpotlessGradleReadCountForTests() - readsBefore).toBe(1);
	});

	it("selects Spotless ktfmt and never ktlint (#1306)", async () => {
		createTempFile(
			tmpDir,
			"build.gradle.kts",
			"spotless {\n  kotlin {\n    ktfmt()\n  }\n}\n",
		);
		const formatters = await getFormattersForFile(
			fileIn(tmpDir, "App.kt"),
			tmpDir,
		);
		expect(formatters.map((formatter) => formatter.name)).toEqual(["ktfmt"]);
	});

	it("does not force swiftformat on unconfigured Swift files", async () => {
		await withPathShim("swiftformat", async () => {
			const filePath = fileIn(tmpDir, "App.swift");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters).toEqual([]);
		});
	});

	it("does not force fantomas on unconfigured F# files", async () => {
		await withPathShim("fantomas", async () => {
			const filePath = fileIn(tmpDir, "App.fs");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters).toEqual([]);
		});
	});

	it("does not force nixfmt on unconfigured Nix files", async () => {
		await withPathShim("nixfmt", async () => {
			const filePath = fileIn(tmpDir, "flake.nix");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters).toEqual([]);
		});
	});

	it("does not force mix on an unconfigured Elixir project", async () => {
		createTempFile(tmpDir, "mix.exs", "defmodule Demo.MixProject do\nend\n");
		await withPathShim("mix", async () => {
			const filePath = path.join(tmpDir, "lib", "app.ex");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters).toEqual([]);
		});
	});

	it("uses gleam as the smart default for Gleam files when available in a Gleam project", async () => {
		createTempFile(tmpDir, "gleam.toml", 'name = "demo"\nversion = "1.0.0"\n');
		await withPathShim("gleam", async () => {
			const filePath = path.join(tmpDir, "src", "app.gleam");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["gleam"]);
		});
	});

	it("uses typstyle as the smart default for Typst files when available", async () => {
		const filePath = path.join(tmpDir, "main.typ");
		createTempFile(tmpDir, "main.typ", "#let x=1+2\n");
		await withPathShim("typstyle", async () => {
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["typstyle"]);
			const command = await typstyleFormatter.resolveCommand!(filePath, tmpDir);
			expect(command).not.toBeNull();
			expect(command?.[0]).toMatch(/(?:^|[\\/])typstyle(?:\.exe)?$/);
			expect(command?.slice(1)).toEqual(["-i", filePath]);
		});
	});

	it("uses typstyle for Typst code files when available", async () => {
		const filePath = path.join(tmpDir, "main.typc");
		createTempFile(tmpDir, "main.typc", "#let x=1+2\n");
		await withPathShim("typstyle", async () => {
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["typstyle"]);
			const command = await typstyleFormatter.resolveCommand!(filePath, tmpDir);
			expect(command).not.toBeNull();
			expect(command?.[0]).toMatch(/(?:^|[\\/])typstyle(?:\.exe)?$/);
			expect(command?.slice(1)).toEqual(["-i", filePath]);
		});
	});

	it("does not force csharpier on unconfigured C# files", async () => {
		await withPathShim("dotnet", async () => {
			const filePath = fileIn(tmpDir, "Program.cs");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters).toEqual([]);
		});
	});

	it("does not force ormolu on unconfigured Haskell files", async () => {
		await withPathShim("ormolu", async () => {
			const filePath = fileIn(tmpDir, "Main.hs");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters).toEqual([]);
		});
	});

	it("does not force clang-format without config", async () => {
		const filePath = fileIn(tmpDir, "main.cpp");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables clang-format when explicit config is present", async () => {
		createTempFile(tmpDir, ".clang-format", "BasedOnStyle: LLVM\n");
		const filePath = fileIn(tmpDir, "main.cpp");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["clang-format"]);
	});

	it("does not force php-cs-fixer without config", async () => {
		const filePath = fileIn(tmpDir, "index.php");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables php-cs-fixer when explicit config is present", async () => {
		createTempFile(tmpDir, ".php-cs-fixer.dist.php", "<?php return [];\n");
		const filePath = fileIn(tmpDir, "index.php");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["php-cs-fixer"]);
	});

	it("does not force stylua without config", async () => {
		const filePath = fileIn(tmpDir, "init.lua");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables stylua when explicit config is present", async () => {
		createTempFile(tmpDir, "stylua.toml", "column_width = 100\n");
		const filePath = fileIn(tmpDir, "init.lua");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["stylua"]);
	});

	it("does not force ocamlformat without config", async () => {
		const filePath = fileIn(tmpDir, "main.ml");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables ocamlformat when explicit config is present", async () => {
		createTempFile(tmpDir, ".ocamlformat", "profile = conventional\n");
		const filePath = fileIn(tmpDir, "main.ml");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["ocamlformat"]);
	});

	it("uses terragrunt-hcl as the smart default for terragrunt.hcl when available", async () => {
		await withPathShim("terragrunt", async () => {
			const filePath = fileIn(tmpDir, "terragrunt.hcl");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["terragrunt-hcl"]);
		});
	});

	it("uses terragrunt-hcl as the smart default for root.hcl when available", async () => {
		await withPathShim("terragrunt", async () => {
			const filePath = fileIn(tmpDir, "root.hcl");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["terragrunt-hcl"]);
		});
	});

	it("matches terragrunt-hcl for Terragrunt.HCL regardless of case", async () => {
		await withPathShim("terragrunt", async () => {
			const filePath = fileIn(tmpDir, "Terragrunt.HCL");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["terragrunt-hcl"]);
		});
	});

	it("does not match terragrunt-hcl for a generic .hcl file", async () => {
		await withPathShim("terragrunt", async () => {
			const formatters = await getFormattersForFile(
				fileIn(tmpDir, "packer.hcl"),
				tmpDir,
			);
			expect(formatters).toEqual([]);
		});
	});

	it("plain .hcl cached first does not suppress terragrunt.hcl in the same dir", async () => {
		await withPathShim("terragrunt", async () => {
			const plain = await getFormattersForFile(
				fileIn(tmpDir, ".terraform.lock.hcl"),
				tmpDir,
			);
			expect(plain).toEqual([]);
			const terragrunt = await getFormattersForFile(
				fileIn(tmpDir, "terragrunt.hcl"),
				tmpDir,
			);
			expect(terragrunt.map((f) => f.name)).toEqual(["terragrunt-hcl"]);
		});
	});

	it("terragrunt.hcl cached first does not leak its formatter onto plain .hcl", async () => {
		await withPathShim("terragrunt", async () => {
			const terragrunt = await getFormattersForFile(
				fileIn(tmpDir, "terragrunt.hcl"),
				tmpDir,
			);
			expect(terragrunt.map((f) => f.name)).toEqual(["terragrunt-hcl"]);
			const plain = await getFormattersForFile(
				fileIn(tmpDir, ".terraform.lock.hcl"),
				tmpDir,
			);
			expect(plain).toEqual([]);
		});
	});

	it("does not force taplo on unconfigured TOML files", async () => {
		await withPathShim("taplo", async () => {
			const filePath = fileIn(tmpDir, "config.toml");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters).toEqual([]);
		});
	});

	it("does not activate ruff smart-default when black config is in a parent directory", async () => {
		createTempFile(
			tmpDir,
			"pyproject.toml",
			"[tool.black]\nline-length = 88\n",
		);
		const subDir = path.join(tmpDir, "src");
		fs.mkdirSync(subDir, { recursive: true });
		const filePath = fileIn(subDir, "main.py");
		const formatters = await getFormattersForFile(filePath, subDir);
		expect(formatters.map((f) => f.name)).toEqual(["black"]);
	});

	it("does not activate biome smart-default when prettier has explicit config in cwd", async () => {
		createTempFile(tmpDir, ".prettierrc", "{}");
		const filePath = fileIn(tmpDir, "index.ts");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["prettier"]);
	});

	it("does not activate biome smart-default when prettier config is in a parent directory", async () => {
		createTempFile(tmpDir, ".prettierrc", "{}");
		const subDir = path.join(tmpDir, "src");
		fs.mkdirSync(subDir, { recursive: true });
		const filePath = fileIn(subDir, "index.ts");
		const formatters = await getFormattersForFile(filePath, subDir);
		expect(formatters.map((f) => f.name)).toEqual(["prettier"]);
	});

	it("selects config-first formatters from ancestors above package.json boundaries", async () => {
		const cases: Array<{
			name: string;
			ext: string;
			configFile: string;
			content: string;
		}> = [
			{
				name: "sqlfluff",
				ext: ".sql",
				configFile: ".sqlfluff",
				content: "[sqlfluff]\ndialect = postgres\n",
			},
			{
				name: "clang-format",
				ext: ".cpp",
				configFile: ".clang-format",
				content: "BasedOnStyle: LLVM\n",
			},
			{
				name: "php-cs-fixer",
				ext: ".php",
				configFile: ".php-cs-fixer.dist.php",
				content: "<?php return [];\n",
			},
			{
				name: "stylua",
				ext: ".lua",
				configFile: "stylua.toml",
				content: "column_width = 100\n",
			},
			{
				name: "ocamlformat",
				ext: ".ml",
				configFile: ".ocamlformat",
				content: "profile = conventional\n",
			},
			{
				name: "google-java-format",
				ext: ".java",
				configFile: ".google-java-format",
				content: "{}\n",
			},
			{
				name: "cljfmt",
				ext: ".clj",
				configFile: ".cljfmt.edn",
				content: "{}\n",
			},
			{
				name: "cmake-format",
				ext: ".cmake",
				configFile: ".cmake-format",
				content: "# cmake-format config\n",
			},
			{
				// #1572: psscriptanalyzer-format had no hasExplicitFormatterConfig
				// case at all, so no project configuration could ever select it.
				name: "psscriptanalyzer-format",
				ext: ".ps1",
				configFile: "PSScriptAnalyzerSettings.psd1",
				content: "@{}\n",
			},
			// #1595: same shape as #1572 for 7 more formatters left unreachable by
			// 038cd1df (defaultWhenUnconfigured flipped to false, no explicit-config
			// check added). nixfmt (the 8th) has no config surface at all and stays
			// unreachable — see the #1595 note above FORMATTER_POLICY_BY_EXTENSION in tool-policy.ts.
			{
				name: "csharpier",
				ext: ".cs",
				configFile: ".csharpierrc",
				content: "{}\n",
			},
			{
				name: "ormolu",
				ext: ".hs",
				configFile: ".ormolu",
				content: "\n",
			},
			{
				name: "taplo",
				ext: ".toml",
				configFile: "taplo.toml",
				content: "[formatting]\n",
			},
			{
				name: "terraform",
				ext: ".tf",
				configFile: ".terraform.lock.hcl",
				content: "\n",
			},
			{
				name: "swiftformat",
				ext: ".swift",
				configFile: ".swiftformat",
				content: "--indent 4\n",
			},
			{
				name: "fantomas",
				ext: ".fs",
				configFile: ".fantomasignore",
				content: "\n",
			},
			{
				name: "mix",
				ext: ".ex",
				configFile: ".formatter.exs",
				content: '[inputs: ["{mix,.formatter}.exs"]]\n',
			},
		];

		for (const testCase of cases) {
			const caseRoot = path.join(tmpDir, `case-${testCase.name}`);
			const nestedDir = path.join(caseRoot, "packages", "ui", "src");
			createTempFile(caseRoot, testCase.configFile, testCase.content);
			createTempFile(
				path.join(caseRoot, "packages", "ui"),
				"package.json",
				JSON.stringify({ name: "ui" }),
			);
			const filePath = path.join(nestedDir, `file${testCase.ext}`);
			const formatters = await getFormattersForFile(filePath, nestedDir);
			expect(
				formatters.map((f) => f.name),
				testCase.name,
			).toEqual([testCase.name]);
		}
	});

	it("keeps config-first formatters disabled without explicit config", async () => {
		const cases: Array<[string, string]> = [
			["config.json", ".json"],
			["query.sql", ".sql"],
			["main.cpp", ".cpp"],
			["index.php", ".php"],
			["init.lua", ".lua"],
			["main.ml", ".ml"],
			["Main.java", ".java"],
			["core.clj", ".clj"],
			["CMakeLists.cmake", ".cmake"],
			["script.ps1", ".ps1"],
			["Program.cs", ".cs"],
			["Main.hs", ".hs"],
			["config.toml", ".toml"],
			["main.tf", ".tf"],
			["Main.swift", ".swift"],
			["Program.fs", ".fs"],
			["mix.ex", ".ex"],
		];

		for (const [fileName] of cases) {
			const caseDir = path.join(tmpDir, `no-config-${fileName}`);
			fs.mkdirSync(caseDir, { recursive: true });
			const formatters = await getFormattersForFile(
				path.join(caseDir, fileName),
				caseDir,
			);
			expect(formatters, fileName).toEqual([]);
		}
	});

	it("does not force google-java-format without config", async () => {
		const filePath = fileIn(tmpDir, "Main.java");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables google-java-format when .editorconfig is present", async () => {
		createTempFile(tmpDir, ".editorconfig", "[*.java]\nindent_size = 4\n");
		await withPathShim("google-java-format", async () => {
			const filePath = fileIn(tmpDir, "Main.java");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["google-java-format"]);
		});
	});

	it("does not force cljfmt without config", async () => {
		const filePath = fileIn(tmpDir, "core.clj");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables cljfmt when .cljfmt.edn is present", async () => {
		createTempFile(tmpDir, ".cljfmt.edn", "{}\n");
		await withPathShim("cljfmt", async () => {
			const filePath = fileIn(tmpDir, "core.clj");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["cljfmt"]);
		});
	});

	it("does not force cmake-format without config", async () => {
		const filePath = fileIn(tmpDir, "CMakeLists.cmake");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables cmake-format when .cmake-format is present", async () => {
		createTempFile(tmpDir, ".cmake-format", "# cmake-format config\n");
		await withPathShim("cmake-format", async () => {
			const filePath = fileIn(tmpDir, "CMakeLists.cmake");
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["cmake-format"]);
		});
	});

	// #1572: `.ps1`'s policy sets defaultWhenUnconfigured: false, and
	// psscriptanalyzer-format had no hasExplicitFormatterConfig case — so
	// neither branch of getFormattersForFile could ever select it, regardless
	// of project configuration. These two tests are the direct reproduction.
	it("does not force psscriptanalyzer-format without config", async () => {
		const filePath = fileIn(tmpDir, "script.ps1");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables psscriptanalyzer-format when PSScriptAnalyzerSettings.psd1 is present", async () => {
		createTempFile(tmpDir, "PSScriptAnalyzerSettings.psd1", "@{}\n");
		const filePath = fileIn(tmpDir, "script.ps1");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["psscriptanalyzer-format"]);
	});

	it("enables psscriptanalyzer-format when ScriptAnalyzerSettings.psd1 is present", async () => {
		createTempFile(tmpDir, "ScriptAnalyzerSettings.psd1", "@{}\n");
		const filePath = fileIn(tmpDir, "script.psm1");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["psscriptanalyzer-format"]);
	});

	// #1595 — same shape as #1572, 7 more formatters (038cd1df flipped
	// defaultWhenUnconfigured to false without adding an explicit-config check).
	it("does not force csharpier without config", async () => {
		const filePath = fileIn(tmpDir, "Program.cs");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables csharpier when .csharpierrc is present", async () => {
		createTempFile(tmpDir, ".csharpierrc", "{}\n");
		const filePath = fileIn(tmpDir, "Program.cs");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["csharpier"]);
	});

	it("does not force ormolu without config", async () => {
		const filePath = fileIn(tmpDir, "Main.hs");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables ormolu when .ormolu is present", async () => {
		createTempFile(tmpDir, ".ormolu", "\n");
		const filePath = fileIn(tmpDir, "Main.hs");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["ormolu"]);
	});

	it("does not force taplo without config", async () => {
		const filePath = fileIn(tmpDir, "config.toml");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables taplo when taplo.toml is present", async () => {
		createTempFile(tmpDir, "taplo.toml", "[formatting]\n");
		const filePath = fileIn(tmpDir, "config.toml");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["taplo"]);
	});

	it("does not force terraform without config", async () => {
		const filePath = fileIn(tmpDir, "main.tf");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables terraform when .terraform.lock.hcl is present (terraform init marker)", async () => {
		createTempFile(tmpDir, ".terraform.lock.hcl", "\n");
		const filePath = fileIn(tmpDir, "main.tf");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["terraform"]);
	});

	it("does not force swiftformat without config", async () => {
		const filePath = fileIn(tmpDir, "Main.swift");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables swiftformat when .swiftformat is present", async () => {
		createTempFile(tmpDir, ".swiftformat", "--indent 4\n");
		const filePath = fileIn(tmpDir, "Main.swift");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["swiftformat"]);
	});

	it("does not force fantomas without config", async () => {
		const filePath = fileIn(tmpDir, "Program.fs");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables fantomas when .fantomasignore is present", async () => {
		createTempFile(tmpDir, ".fantomasignore", "\n");
		const filePath = fileIn(tmpDir, "Program.fs");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["fantomas"]);
	});

	it("enables fantomas when .editorconfig is present", async () => {
		createTempFile(
			tmpDir,
			".editorconfig",
			"[*.fs]\nfsharp_space_before_uppercase_invocation = true\n",
		);
		const filePath = fileIn(tmpDir, "Program.fs");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["fantomas"]);
	});

	it("does not force mix without config", async () => {
		const filePath = fileIn(tmpDir, "mix.ex");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters).toEqual([]);
	});

	it("enables mix when .formatter.exs is present", async () => {
		createTempFile(
			tmpDir,
			".formatter.exs",
			'[inputs: ["{mix,.formatter}.exs"]]\n',
		);
		const filePath = fileIn(tmpDir, "mix.ex");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["mix"]);
	});

	// #1572 review F1: `getFormattersForFile` caches its answer per cwd. Config
	// create/change/remove events invalidate that cache through the write-result
	// seam, so these tests report the changed path before the second lookup.
	describe("formatter config invalidation after the first call", () => {
		it("control: stylua.toml created after the first call is picked up", async () => {
			const filePath = fileIn(tmpDir, "init.lua");
			expect(await getFormattersForFile(filePath, tmpDir)).toEqual([]);
			createTempFile(tmpDir, "stylua.toml", "column_width = 100\n");
			invalidateFormatterCacheForPath(path.join(tmpDir, "stylua.toml"));
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["stylua"]);
		});

		it("psscriptanalyzer-format: PSScriptAnalyzerSettings.psd1 created after the first call is picked up", async () => {
			const filePath = fileIn(tmpDir, "script.ps1");
			expect(await getFormattersForFile(filePath, tmpDir)).toEqual([]);
			createTempFile(tmpDir, "PSScriptAnalyzerSettings.psd1", "@{}\n");
			invalidateFormatterCacheForPath(
				path.join(tmpDir, "PSScriptAnalyzerSettings.psd1"),
			);
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual([
				"psscriptanalyzer-format",
			]);
		});

		it("google-java-format: .google-java-format created after the first call is picked up", async () => {
			const filePath = fileIn(tmpDir, "Main.java");
			expect(await getFormattersForFile(filePath, tmpDir)).toEqual([]);
			createTempFile(tmpDir, ".google-java-format", "{}\n");
			invalidateFormatterCacheForPath(path.join(tmpDir, ".google-java-format"));
			await withPathShim("google-java-format", async () => {
				const formatters = await getFormattersForFile(filePath, tmpDir);
				expect(formatters.map((f) => f.name)).toEqual(["google-java-format"]);
			});
		});

		it("cmake-format: .cmake-format created after the first call is picked up", async () => {
			const filePath = fileIn(tmpDir, "CMakeLists.cmake");
			expect(await getFormattersForFile(filePath, tmpDir)).toEqual([]);
			createTempFile(tmpDir, ".cmake-format", "# cmake-format config\n");
			invalidateFormatterCacheForPath(path.join(tmpDir, ".cmake-format"));
			await withPathShim("cmake-format", async () => {
				const formatters = await getFormattersForFile(filePath, tmpDir);
				expect(formatters.map((f) => f.name)).toEqual(["cmake-format"]);
			});
		});

		it("sqlfluff: setup.cfg's [sqlfluff] section created after the first call is picked up", async () => {
			const filePath = fileIn(tmpDir, "query.sql");
			expect(await getFormattersForFile(filePath, tmpDir)).toEqual([]);
			createTempFile(tmpDir, "setup.cfg", "[sqlfluff]\ndialect = postgres\n");
			invalidateFormatterCacheForPath(path.join(tmpDir, "setup.cfg"));
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["sqlfluff"]);
		});

		it("oxfmt: vite-plus.json created after the first call is picked up", async () => {
			// .css's policy smart-defaults to biome when nothing has explicit
			// config; oxfmt only outranks it once oxfmt's OWN explicit-config
			// check (the vitePlus spec) goes true. So the observable signal here
			// isn't "was anything selected" (biome always is) but "did the WINNER
			// change" — which only happens if the cache actually re-reads
			// vite-plus.json after it's created.
			const filePath = fileIn(tmpDir, "index.css");
			expect(
				(await getFormattersForFile(filePath, tmpDir)).map((f) => f.name),
			).toEqual(["biome"]);
			createTempFile(tmpDir, "vite-plus.json", "{}\n");
			invalidateFormatterCacheForPath(path.join(tmpDir, "vite-plus.json"));
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["oxfmt"]);
		});

		it("ktfmt: build.gradle.kts's Spotless ktfmt() block created after the first call is picked up", async () => {
			const filePath = fileIn(tmpDir, "Main.kt");
			expect(await getFormattersForFile(filePath, tmpDir)).toEqual([]);
			createTempFile(
				tmpDir,
				"build.gradle.kts",
				"spotless {\n  kotlin {\n    ktfmt()\n  }\n}\n",
			);
			invalidateFormatterCacheForPath(path.join(tmpDir, "build.gradle.kts"));
			const formatters = await getFormattersForFile(filePath, tmpDir);
			expect(formatters.map((f) => f.name)).toEqual(["ktfmt"]);
		});

		// #1595 sweep: each of these filenames must be in FORMATTER_CONFIG_FILES
		// (clients/formatters.ts) or the cache signature never moves when the
		// file is created after the first call — the exact #1572 review F1 class
		// of bug, now proven per formatter via one parameterized table rather
		// than seven near-identical `it` blocks (Sonar CPD; #1661's
		// bad-duplicate-parameterized-rows shape).
		it.each([
			["csharpier", "Program.cs", ".csharpierrc", "{}\n"],
			["ormolu", "Main.hs", ".ormolu", "\n"],
			["taplo", "config.toml", "taplo.toml", "[formatting]\n"],
			["terraform", "main.tf", ".terraform.lock.hcl", "\n"],
			["swiftformat", "Main.swift", ".swiftformat", "--indent 4\n"],
			["fantomas", "Program.fs", ".fantomasignore", "\n"],
			[
				"mix",
				"mix.ex",
				".formatter.exs",
				'[inputs: ["{mix,.formatter}.exs"]]\n',
			],
		] as const)(
			"%s: %s created after the first call is picked up",
			async (formatterName, fileName, configFile, configContent) => {
				const filePath = fileIn(tmpDir, fileName);
				expect(await getFormattersForFile(filePath, tmpDir)).toEqual([]);
				createTempFile(tmpDir, configFile, configContent);
				invalidateFormatterCacheForPath(path.join(tmpDir, configFile));
				const formatters = await getFormattersForFile(filePath, tmpDir);
				expect(formatters.map((f) => f.name)).toEqual([formatterName]);
			},
		);
	});

	// #1572 review F2: the gate DETECTED the settings file but the command
	// never PASSED it to `Invoke-Formatter`, so an opted-in project silently
	// got the stock `CodeFormatting` ruleset instead of its declared one — the
	// exact stock-style imposition #1144 banned in this same file.
	describe("psscriptanalyzer-format resolveCommand wires -Settings through", () => {
		it("hands the resolved config path to the program when one exists", async () => {
			createTempFile(tmpDir, "PSScriptAnalyzerSettings.psd1", "@{}\n");
			const env = psscriptanalyzerFormatFormatter.spawnEnv!(
				fileIn(tmpDir, "script.ps1"),
				tmpDir,
			);
			expect(env.PI_LENS_FORMAT_SETTINGS).toBe(
				path.join(tmpDir, "PSScriptAnalyzerSettings.psd1"),
			);
		});

		it("hands an empty settings value when no config file exists", async () => {
			const env = psscriptanalyzerFormatFormatter.spawnEnv!(
				fileIn(tmpDir, "script.ps1"),
				tmpDir,
			);
			expect(env.PI_LENS_FORMAT_SETTINGS).toBe("");
		});
	});

	it("taplo resolveCommand falls back to managed install when not on PATH", async () => {
		const managedPath = isWin
			? path.join(tmpDir, "managed", "taplo.exe")
			: path.join(tmpDir, "managed", "taplo");
		makeFakeExe(managedPath);
		const installer = await import("../../clients/installer/index.js");
		const spy = vi
			.spyOn(installer, "ensureTool")
			.mockResolvedValue(managedPath);
		try {
			const formatters = await import("../../clients/formatters.js");
			let cmd: ResolvedFormatterCommand | undefined;
			await withIsolatedPath(async () => {
				cmd = await formatters.taploFormatter.resolveCommand!(
					fileIn(tmpDir, "config.toml"),
					tmpDir,
				);
			});
			expect(spy).toHaveBeenCalledWith("taplo");
			expect(cmd).toEqual([managedPath, "fmt", fileIn(tmpDir, "config.toml")]);
		} finally {
			spy.mockRestore();
		}
	});
});

describe("detect — nearest-wins package.json", () => {
	it("biome: subpackage without biome is NOT detected even if root has it", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { "@biomejs/biome": "^2.0.0" } }),
		);
		const subPkgDir = path.join(tmpDir, "packages", "ui");
		createTempFile(
			subPkgDir,
			"package.json",
			JSON.stringify({ name: "ui", devDependencies: {} }),
		);

		expect(await biomeFormatter.detect(subPkgDir)).toBe(false);
	});

	it("biome: detected when nearest package.json has @biomejs/biome", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { "@biomejs/biome": "^2.0.0" } }),
		);
		expect(await biomeFormatter.detect(tmpDir)).toBe(true);
	});

	it("prettier: detected when nearest package.json has prettier dependency", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { prettier: "^3.0.0" } }),
		);
		expect(await prettierFormatter.detect(tmpDir)).toBe(true);
	});

	it("prettier: subpackage without prettier is NOT detected even if root has it", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { prettier: "^3.0.0" } }),
		);
		const subPkgDir = path.join(tmpDir, "packages", "server");
		createTempFile(
			subPkgDir,
			"package.json",
			JSON.stringify({ name: "server", devDependencies: {} }),
		);

		expect(await prettierFormatter.detect(subPkgDir)).toBe(false);
	});

	it("prettier: detected via prettier field in nearest package.json", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ prettier: { singleQuote: true } }),
		);
		expect(await prettierFormatter.detect(tmpDir)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// oxfmt formatter
// ---------------------------------------------------------------------------

describe("oxfmt formatter — detection and policy selection", () => {
	it("detected via oxfmt.toml", async () => {
		createTempFile(tmpDir, "oxfmt.toml", "# oxfmt config\n");
		expect(await oxfmtFormatter.detect(tmpDir)).toBe(true);
	});

	it("detected via @oxc-project/oxfmt in devDependencies", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { "@oxc-project/oxfmt": "^0.1.0" } }),
		);
		expect(await oxfmtFormatter.detect(tmpDir)).toBe(true);
	});

	it("detected via @oxc-project/oxfmt in dependencies", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ dependencies: { "@oxc-project/oxfmt": "^0.1.0" } }),
		);
		expect(await oxfmtFormatter.detect(tmpDir)).toBe(true);
	});

	it("not detected when neither oxfmt.toml nor package.json dep is present", async () => {
		expect(await oxfmtFormatter.detect(tmpDir)).toBe(false);
	});

	it("getFormattersForFile selects oxfmt for TypeScript when oxfmt.toml is present", async () => {
		createTempFile(tmpDir, "oxfmt.toml", "# oxfmt config\n");
		const filePath = fileIn(tmpDir, "index.ts");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["oxfmt"]);
	});

	it("getFormattersForFile selects oxfmt for JS when oxfmt.toml is present", async () => {
		createTempFile(tmpDir, "oxfmt.toml", "# oxfmt config\n");
		const formatters = await getFormattersForFile(
			fileIn(tmpDir, "app.js"),
			tmpDir,
		);
		expect(formatters.map((f) => f.name)).toEqual(["oxfmt"]);
	});

	it("selects oxfmt from repo root config across package.json boundaries", async () => {
		createTempFile(tmpDir, ".oxfmtrc.json", "{}\n");
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { "@oxc-project/oxfmt": "^0.1.0" } }),
		);
		const subPkgDir = path.join(tmpDir, "shared", "foo");
		createTempFile(subPkgDir, "package.json", JSON.stringify({ name: "foo" }));
		const filePath = fileIn(path.join(subPkgDir, "src"), "bar.js");

		const formatters = await getFormattersForFile(
			filePath,
			path.dirname(filePath),
		);

		expect(await oxfmtFormatter.detect(path.dirname(filePath))).toBe(true);
		expect(formatters.map((f) => f.name)).toEqual(["oxfmt"]);
	});

	it("detects oxfmt dependency in an ancestor package.json", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { "@oxc-project/oxfmt": "^0.1.0" } }),
		);
		const subPkgDir = path.join(tmpDir, "shared", "foo");
		createTempFile(subPkgDir, "package.json", JSON.stringify({ name: "foo" }));

		expect(await oxfmtFormatter.detect(path.join(subPkgDir, "src"))).toBe(true);
	});

	it("biome wins over oxfmt when both configs are present", async () => {
		createTempFile(tmpDir, "oxfmt.toml", "# oxfmt config\n");
		createTempFile(
			tmpDir,
			"biome.json",
			JSON.stringify({
				$schema: "https://biomejs.dev/schemas/1.0.0/schema.json",
			}),
		);
		const filePath = fileIn(tmpDir, "index.ts");
		const formatters = await getFormattersForFile(filePath, tmpDir);
		expect(formatters.map((f) => f.name)).toEqual(["biome"]);
	});

	it("resolveCommand prefers node_modules/.bin/oxfmt", async () => {
		const bin = nodeModulesBin(tmpDir, "oxfmt");
		makeFakeExe(bin);
		const filePath = fileIn(tmpDir, "index.ts");
		const cmd = await oxfmtFormatter.resolveCommand!(filePath, tmpDir);
		// #1844 F1: the unmatched-pattern flag sits between the binary and the
		// path, so a file the oxfmt config ignores is a clean no-op rather than
		// an exit-2 formatting failure.
		expect(cmd).toEqual([bin, "--no-error-on-unmatched-pattern", filePath]);
	});

	it("detected via vite-plus in devDependencies", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { "vite-plus": "^0.1.0" } }),
		);
		expect(await oxfmtFormatter.detect(tmpDir)).toBe(true);
	});

	it("resolveCommand uses vp fmt when Vite+ is configured", async () => {
		createTempFile(
			tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { "vite-plus": "^0.1.0" } }),
		);
		const vp = nodeModulesBin(tmpDir, "vp");
		makeFakeExe(vp);
		const filePath = fileIn(tmpDir, "index.ts");
		const cmd = await oxfmtFormatter.resolveCommand!(filePath, tmpDir);
		expect(cmd).toEqual([vp, "fmt", filePath, "--write"]);
	});

	const oxfmtExtensionFiles = [
		"style.css",
		"style.scss",
		"app.vue",
		"data.json",
		"config.jsonc",
		"config.yaml",
		"config.yml",
		"README.md",
		"page.mdx",
		"query.graphql",
		"query.gql",
		"config.toml",
		"style.less",
		"page.html",
	];

	// Cross-product: every supported extension × every oxfmt config file.
	// Some extensions keep defaultWhenUnconfigured:true formatters (css/scss,
	// graphql/gql, less…), so we assert oxfmt is included rather than being
	// the sole formatter. yaml/html select no unconfigured formatter (#2384).
	it.each(
		oxfmtExtensionFiles.flatMap((f) => [
			[f, "oxfmt.toml", "# oxfmt config\n"] as const,
			[f, ".oxfmtrc.json", "{}\n"] as const,
		]),
	)(
		"includes oxfmt for %s when %s is present",
		async (fileName, configFile, configContent) => {
			createTempFile(tmpDir, configFile, configContent);
			const formatters = await getFormattersForFile(
				fileIn(tmpDir, fileName),
				tmpDir,
			);
			expect(formatters.map((f) => f.name)).toContain("oxfmt");
		},
	);
});

// ---------------------------------------------------------------------------
// oxfmt + .svelte — a stricter conditional gate than the other oxfmt extensions
// ---------------------------------------------------------------------------
//
// Empirically verified against the real `oxfmt` npm package (0.62.0, scratch
// fixture outside vitest — see PR body for the full four-cell matrix): unlike
// oxfmt's other supported extensions, `.svelte` requires BOTH the `svelte`
// package installed AND the config's `svelte` flag enabled. Either alone
// always fails at runtime (exit 2), so — unlike the cross-product above —
// "an oxfmt config file exists" is NOT sufficient for `.svelte` to be offered.
describe("oxfmt formatter — .svelte conditional gate (#1134)", () => {
	function svelteComponent(dir: string): string {
		return fileIn(dir, "Component.svelte");
	}

	function writePackageJson(
		dir: string,
		devDependencies: Record<string, string>,
	): void {
		createTempFile(dir, "package.json", JSON.stringify({ devDependencies }));
	}

	it("offers oxfmt for Component.svelte with the issue's exact fixture shape", async () => {
		writePackageJson(tmpDir, { oxfmt: "^0.54.0", svelte: "^5.0.0" });
		createTempFile(tmpDir, ".oxfmtrc.json", JSON.stringify({ svelte: true }));

		const formatters = await getFormattersForFile(
			svelteComponent(tmpDir),
			tmpDir,
		);
		expect(formatters.map((f) => f.name)).toEqual(["oxfmt"]);
	});

	it("offers oxfmt for Component.svelte when the svelte flag is set via oxfmt.toml", async () => {
		writePackageJson(tmpDir, { oxfmt: "^0.54.0", svelte: "^5.0.0" });
		createTempFile(tmpDir, "oxfmt.toml", "svelte = true\n");

		const formatters = await getFormattersForFile(
			svelteComponent(tmpDir),
			tmpDir,
		);
		expect(formatters.map((f) => f.name)).toEqual(["oxfmt"]);
	});

	it("does NOT offer oxfmt for Component.svelte without the svelte package (config flag on)", async () => {
		writePackageJson(tmpDir, { oxfmt: "^0.54.0" });
		createTempFile(tmpDir, ".oxfmtrc.json", JSON.stringify({ svelte: true }));

		const formatters = await getFormattersForFile(
			svelteComponent(tmpDir),
			tmpDir,
		);
		expect(formatters.map((f) => f.name)).not.toContain("oxfmt");
	});

	it("does NOT offer oxfmt for Component.svelte without the config flag (svelte package installed)", async () => {
		writePackageJson(tmpDir, { oxfmt: "^0.54.0", svelte: "^5.0.0" });
		createTempFile(tmpDir, ".oxfmtrc.json", "{}\n");

		const formatters = await getFormattersForFile(
			svelteComponent(tmpDir),
			tmpDir,
		);
		expect(formatters.map((f) => f.name)).not.toContain("oxfmt");
	});

	it("does NOT offer oxfmt for Component.svelte when the config flag is explicitly false", async () => {
		writePackageJson(tmpDir, { oxfmt: "^0.54.0", svelte: "^5.0.0" });
		createTempFile(tmpDir, ".oxfmtrc.json", JSON.stringify({ svelte: false }));

		const formatters = await getFormattersForFile(
			svelteComponent(tmpDir),
			tmpDir,
		);
		expect(formatters.map((f) => f.name)).not.toContain("oxfmt");
	});

	it("does NOT offer oxfmt for Component.svelte from a generic oxfmt.toml with no svelte flag", async () => {
		writePackageJson(tmpDir, { oxfmt: "^0.54.0", svelte: "^5.0.0" });
		createTempFile(tmpDir, "oxfmt.toml", "# oxfmt config\n");

		const formatters = await getFormattersForFile(
			svelteComponent(tmpDir),
			tmpDir,
		);
		expect(formatters.map((f) => f.name)).not.toContain("oxfmt");
	});

	it("does NOT offer oxfmt for Component.svelte with neither the package nor the config flag", async () => {
		writePackageJson(tmpDir, { oxfmt: "^0.54.0" });

		const formatters = await getFormattersForFile(
			svelteComponent(tmpDir),
			tmpDir,
		);
		expect(formatters.map((f) => f.name)).not.toContain("oxfmt");
	});

	it("still offers oxfmt for a non-svelte extension without the svelte package or flag", async () => {
		writePackageJson(tmpDir, { oxfmt: "^0.54.0" });
		createTempFile(tmpDir, "oxfmt.toml", "# oxfmt config\n");

		const formatters = await getFormattersForFile(
			fileIn(tmpDir, "index.ts"),
			tmpDir,
		);
		expect(formatters.map((f) => f.name)).toContain("oxfmt");
	});
});

// ---------------------------------------------------------------------------
// Single-source-of-truth drift guard (#1134, the #883 pattern) — belt-and-
// suspenders alongside deriving oxfmtFormatter.extensions directly from
// OXFMT_SUPPORTED_EXTENSIONS: this catches a future PR that reintroduces a
// second hand-maintained copy instead of importing the shared constant.
// ---------------------------------------------------------------------------

describe("oxfmt extension registries stay in sync (#1134)", () => {
	it("oxfmtFormatter.extensions matches tool-policy's OXFMT_SUPPORTED_EXTENSIONS exactly", async () => {
		const { OXFMT_SUPPORTED_EXTENSIONS } =
			await import("../../clients/tool-policy.js");
		expect(new Set(oxfmtFormatter.extensions)).toEqual(
			OXFMT_SUPPORTED_EXTENSIONS,
		);
	});

	it("oxfmtFormatter.extensions includes .svelte", () => {
		expect(oxfmtFormatter.extensions).toContain(".svelte");
	});
});
