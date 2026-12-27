import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	_resetGeneratedArtifactCaches,
	isGeneratedOrArtifact,
} from "../clients/generated-artifacts.js";
import { normalizeEphemeralMapKey } from "../clients/path-utils.js";
import * as safeSpawnModule from "../clients/safe-spawn.js";
import {
	collectSourceFiles,
	collectSourceFilesAsync,
	createArtifactProbeCache,
	filterSourceFiles,
	findSourceSibling,
	getFilterStats,
	isBuildArtifact,
	SOURCE_PRECEDENCE,
	sourceTwinCandidates,
} from "../clients/source-filter.js";
import { removeTempDirSync } from "./clients/test-utils.js";

/**
 * Probe counter shared with the `node:fs` mock below. `existsSync` can't be
 * `vi.spyOn`'d directly in ESM (the module namespace object isn't
 * configurable), so instead the whole module is mocked, keeping every real
 * export except `existsSync`, which is wrapped to count calls before
 * delegating to the original implementation.
 */
let existsSyncProbeCount = 0;
/** Every path `existsSync` was asked about, in call order (#1979). */
const existsSyncProbedPaths: string[] = [];
/** `statSync` calls on a `.gitattributes` file, for the per-folder memo pin. */
const gitAttributesStatsByPath = new Map<string, number>();
/**
 * When set, `existsSync` answers like a filesystem that matches names up to
 * `fold` (case-insensitive on Windows and default macOS, normalization-
 * insensitive on macOS) for paths under `root`: a name matches any entry of
 * its directory whose folded form is equal (#1979). `entries` is the
 * directory's content, supplied by the test.
 */
let foldedExists:
	| { dir: string; entries: string[]; fold: (name: string) => string }
	| undefined;

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		existsSync: (p: fs.PathLike) => {
			existsSyncProbeCount++;
			existsSyncProbedPaths.push(String(p));
			if (foldedExists && path.dirname(String(p)) === foldedExists.dir) {
				const { fold, entries } = foldedExists;
				const wanted = fold(path.basename(String(p)));
				return entries.some((name) => fold(name) === wanted);
			}
			return actual.existsSync(p);
		},
		statSync: (...args: Parameters<typeof actual.statSync>) => {
			if (String(args[0]).endsWith(".gitattributes")) {
				const key = String(args[0]);
				gitAttributesStatsByPath.set(
					key,
					(gitAttributesStatsByPath.get(key) ?? 0) + 1,
				);
			}
			return actual.statSync(...args);
		},
	};
});

/**
 * Helper to create a temporary directory structure for testing.
 */
function createTempDir(files: Record<string, string>): {
	dir: string;
	cleanup: () => void;
} {
	const dir = fs.mkdtempSync(
		path.join(os.tmpdir(), "pi-lens-source-filter-test-"),
	);

	for (const [filePath, content] of Object.entries(files)) {
		const fullPath = path.join(dir, filePath);
		fs.mkdirSync(path.dirname(fullPath), { recursive: true });
		fs.writeFileSync(fullPath, content, "utf-8");
	}

	return {
		dir,
		cleanup: () => {
			removeTempDirSync(dir);
		},
	};
}

describe("findSourceSibling", () => {
	it("finds the .ts sibling for a .js file", () => {
		const { dir, cleanup } = createTempDir({
			"src/plan.ts": "// source",
			"src/plan.js": "// compiled",
		});

		const jsPath = path.join(dir, "src", "plan.js");
		const tsPath = path.join(dir, "src", "plan.ts");

		expect(findSourceSibling(jsPath)).toBe(tsPath);

		cleanup();
	});

	it("finds the .tsx sibling for a .jsx file", () => {
		const { dir, cleanup } = createTempDir({
			"component.tsx": "// tsx source",
			"component.jsx": "// compiled jsx",
		});

		const jsxPath = path.join(dir, "component.jsx");
		const tsxPath = path.join(dir, "component.tsx");

		expect(findSourceSibling(jsxPath)).toBe(tsxPath);

		cleanup();
	});

	it("finds the .tsx sibling for a .js file via the fallback chain", () => {
		const { dir, cleanup } = createTempDir({
			"app.tsx": "// source",
			"app.js": "// compiled",
		});

		const jsPath = path.join(dir, "app.js");
		const tsxPath = path.join(dir, "app.tsx");

		expect(findSourceSibling(jsPath)).toBe(tsxPath);

		cleanup();
	});

	it("returns null for a .js file with no source sibling", () => {
		const { dir, cleanup } = createTempDir({
			"legacy.js": "// hand-written",
		});

		const jsPath = path.join(dir, "legacy.js");

		expect(findSourceSibling(jsPath)).toBeNull();

		cleanup();
	});

	it("returns null for a .ts file since it is source, not an artifact", () => {
		const { dir, cleanup } = createTempDir({
			"source.ts": "// source",
		});

		const tsPath = path.join(dir, "source.ts");

		expect(findSourceSibling(tsPath)).toBeNull();

		cleanup();
	});

	it("finds the .vue sibling shadowing a .js file", () => {
		const { dir, cleanup } = createTempDir({
			"App.vue": "<!-- vue template -->",
			"App.js": "// compiled vue",
		});

		const jsPath = path.join(dir, "App.js");
		const vuePath = path.join(dir, "App.vue");

		expect(findSourceSibling(jsPath)).toBe(vuePath);

		cleanup();
	});

	it("finds the .svelte sibling shadowing a .js file", () => {
		const { dir, cleanup } = createTempDir({
			"Button.svelte": "<!-- svelte component -->",
			"Button.js": "// compiled svelte",
		});

		const jsPath = path.join(dir, "Button.js");
		const sveltePath = path.join(dir, "Button.svelte");

		expect(findSourceSibling(jsPath)).toBe(sveltePath);

		cleanup();
	});

	it("finds the source sibling for .mjs and .cjs variants", () => {
		const { dir, cleanup } = createTempDir({
			"module.ts": "// source",
			"module.mjs": "// compiled mjs",
			"common.cts": "// source",
			"common.cjs": "// compiled cjs",
		});

		const mjsPath = path.join(dir, "module.mjs");
		const cjsPath = path.join(dir, "common.cjs");
		const tsPath = path.join(dir, "module.ts");

		expect(findSourceSibling(mjsPath)).toBe(tsPath);
		const ctsPath = path.join(dir, "common.cts");
		expect(findSourceSibling(cjsPath)).toBe(ctsPath);

		cleanup();
	});
});

describe("isBuildArtifact", () => {
	it("returns true for a .js file with a .ts sibling", () => {
		const { dir, cleanup } = createTempDir({
			"plan.ts": "// source",
			"plan.js": "// compiled",
		});

		expect(isBuildArtifact(path.join(dir, "plan.js"))).toBe(true);

		cleanup();
	});

	it("returns false for a standalone .js file", () => {
		const { dir, cleanup } = createTempDir({
			"legacy.js": "// hand-written",
		});

		expect(isBuildArtifact(path.join(dir, "legacy.js"))).toBe(false);

		cleanup();
	});

	it("returns false for a .ts source file", () => {
		const { dir, cleanup } = createTempDir({
			"source.ts": "// source",
		});

		expect(isBuildArtifact(path.join(dir, "source.ts"))).toBe(false);

		cleanup();
	});
});

describe("isGeneratedOrArtifact", () => {
	it("detects generated/artifact paths and headers centrally", () => {
		expect(isGeneratedOrArtifact("src/generated/client.ts")).toBe(true);
		expect(isGeneratedOrArtifact("src/__generated__/types.ts")).toBe(true);
		expect(isGeneratedOrArtifact("src/api.pb.go")).toBe(true);
		expect(isGeneratedOrArtifact("src/index.d.ts")).toBe(false);
		expect(
			isGeneratedOrArtifact("src/index.d.ts", { includeDeclarations: true }),
		).toBe(true);
		expect(
			isGeneratedOrArtifact("src/client.ts", {
				content: "// Code generated by tool. DO NOT EDIT.\nexport {};\n",
			}),
		).toBe(true);
		expect(isGeneratedOrArtifact("src/handwritten.ts")).toBe(false);
	});
});

describe("filterSourceFiles", () => {
	it("filters out .js files that have .ts siblings", () => {
		const { dir, cleanup } = createTempDir({
			"src/utils.ts": "// source",
			"src/utils.js": "// compiled",
			"src/helpers.ts": "// source",
			"src/helpers.js": "// compiled",
		});

		const input = [
			path.join(dir, "src", "utils.ts"),
			path.join(dir, "src", "utils.js"),
			path.join(dir, "src", "helpers.ts"),
			path.join(dir, "src", "helpers.js"),
		];

		const result = filterSourceFiles(input);

		// Should keep only .ts files
		expect(result).toHaveLength(2);
		expect(result).toContain(path.join(dir, "src", "utils.ts"));
		expect(result).toContain(path.join(dir, "src", "helpers.ts"));
		expect(result).not.toContain(path.join(dir, "src", "utils.js"));
		expect(result).not.toContain(path.join(dir, "src", "helpers.js"));

		cleanup();
	});

	it("keeps .js files that have no .ts sibling", () => {
		const { dir, cleanup } = createTempDir({
			"lib/legacy.js": "// hand-written",
			"lib/modern.ts": "// source",
			"lib/modern.js": "// compiled",
		});

		const input = [
			path.join(dir, "lib", "legacy.js"),
			path.join(dir, "lib", "modern.ts"),
			path.join(dir, "lib", "modern.js"),
		];

		const result = filterSourceFiles(input);

		// legacy.js has no sibling, modern.ts shadows modern.js
		expect(result).toHaveLength(2);
		expect(result).toContain(path.join(dir, "lib", "legacy.js"));
		expect(result).toContain(path.join(dir, "lib", "modern.ts"));

		cleanup();
	});

	it("keeps files across mixed languages that have no artifact equivalent", () => {
		const { dir, cleanup } = createTempDir({
			"main.ts": "// ts source",
			"main.js": "// compiled",
			"script.py": "# python",
			"helper.go": "// go",
			"lib.rs": "// rust",
		});

		const input = [
			path.join(dir, "main.ts"),
			path.join(dir, "main.js"),
			path.join(dir, "script.py"),
			path.join(dir, "helper.go"),
			path.join(dir, "lib.rs"),
		];

		const result = filterSourceFiles(input);

		// Python, Go, Rust have no artifact equivalents, always kept
		// main.ts shadows main.js
		expect(result).toHaveLength(4);
		expect(result).toContain(path.join(dir, "main.ts"));
		expect(result).toContain(path.join(dir, "script.py"));
		expect(result).toContain(path.join(dir, "helper.go"));
		expect(result).toContain(path.join(dir, "lib.rs"));
		expect(result).not.toContain(path.join(dir, "main.js"));

		cleanup();
	});

	it("returns an empty array for empty input", () => {
		expect(filterSourceFiles([])).toEqual([]);
	});

	it("batches repository attribute probes for a filtered file list", () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 10; i += 1)
			files[`${i}.ts`] = `export const x = ${i};\n`;
		const { dir, cleanup } = createTempDir(files);
		_resetGeneratedArtifactCaches();
		gitAttributesStatsByPath.clear();
		try {
			fs.mkdirSync(path.join(dir, ".git"));
			fs.writeFileSync(
				path.join(dir, ".git", "HEAD"),
				"ref: refs/heads/main\n",
			);
			fs.writeFileSync(
				path.join(dir, ".git", "config"),
				"[core]\n\trepositoryformatversion = 0\n",
			);
			fs.writeFileSync(
				path.join(dir, ".gitattributes"),
				"*.ts linguist-generated\n",
			);
			const spawnSpy = vi
				.spyOn(safeSpawnModule, "safeSpawn")
				.mockImplementation((command, args, options) => {
					if (command !== "git" || args[0] !== "check-attr") {
						return { stdout: "", stderr: "unexpected", status: 1 };
					}
					const input =
						(options as { input?: string } | undefined)?.input ?? "";
					const paths = input.split("\0").filter(Boolean);
					return {
						stdout: paths
							.map((file) => `${file}\0linguist-generated\0set\0`)
							.join(""),
						stderr: "",
						status: 0,
					};
				});
			try {
				const paths = Object.keys(files).map((name) => path.join(dir, name));
				const result = filterSourceFiles(paths);
				expect(result).toEqual([]);
				expect(spawnSpy).toHaveBeenCalledTimes(1);
				const attributePath = path.join(dir, ".gitattributes");
				expect(
					gitAttributesStatsByPath.get(attributePath) ?? 0,
				).toBeGreaterThan(0);
				expect(
					gitAttributesStatsByPath.get(attributePath) ?? 0,
				).toBeLessThanOrEqual(4);
			} finally {
				spawnSpy.mockRestore();
				_resetGeneratedArtifactCaches();
			}
		} finally {
			cleanup();
		}
	});

	it("filters out generated artifact paths", () => {
		const { dir, cleanup } = createTempDir({
			"src/main.ts": "// source",
			"src/generated/client.ts": "// generated",
			// #1107 phase 2: `api.pb.go` is a WEAK name-only match
			// (GENERATED_FILE_PATTERNS' `.pb.` rule) — the content-probe escape
			// hatch now requires a recognized generated-code header to confirm
			// it (real protoc output carries exactly this banner); a bare
			// "// generated protobuf" comment no longer suffices on its own.
			"src/api.pb.go": "// Code generated by protoc. DO NOT EDIT.\n",
		});

		const input = [
			path.join(dir, "src", "main.ts"),
			path.join(dir, "src", "generated", "client.ts"),
			path.join(dir, "src", "api.pb.go"),
		];

		const result = filterSourceFiles(input);

		expect(result).toEqual([path.join(dir, "src", "main.ts")]);

		cleanup();
	});

	it("filters siblings for paths with spaces and special characters", () => {
		const { dir, cleanup } = createTempDir({
			"path with spaces/file.ts": "// source",
			"path with spaces/file.js": "// compiled",
			"unicode-文件/日本語.ts": "// source",
			"unicode-文件/日本語.js": "// compiled",
		});

		const input = [
			path.join(dir, "path with spaces", "file.ts"),
			path.join(dir, "path with spaces", "file.js"),
			path.join(dir, "unicode-文件", "日本語.ts"),
			path.join(dir, "unicode-文件", "日本語.js"),
		];

		const result = filterSourceFiles(input);

		expect(result).toHaveLength(2);
		expect(result).toContain(path.join(dir, "path with spaces", "file.ts"));
		expect(result).toContain(path.join(dir, "unicode-文件", "日本語.ts"));

		cleanup();
	});
});

describe("collectSourceFiles", () => {
	it("collects source files while excluding build artifacts", () => {
		const { dir, cleanup } = createTempDir({
			"src/plan.ts": "// source",
			"src/plan.js": "// compiled",
			"src/utils/helper.ts": "// helper",
			"src/utils/helper.js": "// compiled",
			"legacy/lib.js": "// hand-written js",
		});

		const result = collectSourceFiles(dir);

		// Should find .ts files and hand-written .js, skip compiled .js
		expect(result).toContain(path.join(dir, "src", "plan.ts"));
		expect(result).toContain(path.join(dir, "src", "utils", "helper.ts"));
		expect(result).toContain(path.join(dir, "legacy", "lib.js"));
		expect(result).not.toContain(path.join(dir, "src", "plan.js"));
		expect(result).not.toContain(path.join(dir, "src", "utils", "helper.js"));

		cleanup();
	});

	it("excludes node_modules and other standard directories", () => {
		const { dir, cleanup } = createTempDir({
			"src/main.ts": "// source",
			"node_modules/lodash/index.js": "// library",
			"dist/bundle.js": "// bundle",
			".git/hooks/pre-commit": "#!/bin/sh",
		});

		const result = collectSourceFiles(dir);

		expect(result).toContain(path.join(dir, "src", "main.ts"));
		expect(result).not.toContain(
			path.join(dir, "node_modules", "lodash", "index.js"),
		);
		expect(result).not.toContain(path.join(dir, "dist", "bundle.js"));
		expect(result).not.toContain(path.join(dir, ".git", "hooks", "pre-commit"));

		cleanup();
	});

	it("collects source files from nested directories", () => {
		const { dir, cleanup } = createTempDir({
			"deep/nested/dir/file.ts": "// deep",
			"deep/nested/dir/file.js": "// compiled",
			"a/b/c/d/e/f/g.py": "# python",
		});

		const result = collectSourceFiles(dir);

		expect(result).toContain(
			path.join(dir, "deep", "nested", "dir", "file.ts"),
		);
		expect(result).toContain(
			path.join(dir, "a", "b", "c", "d", "e", "f", "g.py"),
		);
		expect(result).not.toContain(
			path.join(dir, "deep", "nested", "dir", "file.js"),
		);

		cleanup();
	});

	it("excludes generated paths, declaration stubs, and generated headers", () => {
		const { dir, cleanup } = createTempDir({
			"src/main.ts": "// source",
			"src/generated/client.ts": "// codegen",
			// #1107 phase 2: recognized generated header, like real protoc
			// output — see the `filterSourceFiles` fixture above for why a bare
			// "// protobuf" comment is no longer sufficient on its own.
			"src/api.pb.go": "// Code generated by protoc. DO NOT EDIT.\n",
			"src/types.d.ts": "export interface Types {}\n",
			"src/header.ts":
				"// This file was automatically generated.\nexport const x = 1;\n",
			// #1107 phase 2 review round 2 (P2, maintainer decision): minified/
			// bundle/chunk output is STRONG-tier evidence, NOT WEAK — the
			// escape hatch's evidence checks are structurally dead for this
			// class (minifiers strip banners; the sibling probe looks for
			// `bundle.min.ts`, never `bundle.ts` at a different stem), so it is
			// always skipped unconditionally, like a lockfile, never rescued.
			// See `source-filter-skip-observability.test.ts`'s dedicated
			// STRONG-tier regression tests for the fail-then-pass proof.
			"src/bundle.min.js": "const bundled = true;\n",
		});

		const result = collectSourceFiles(dir);

		expect(result).toContain(path.join(dir, "src", "main.ts"));
		expect(result).not.toContain(
			path.join(dir, "src", "generated", "client.ts"),
		);
		expect(result).not.toContain(path.join(dir, "src", "api.pb.go"));
		expect(result).not.toContain(path.join(dir, "src", "types.d.ts"));
		expect(result).not.toContain(path.join(dir, "src", "header.ts"));
		expect(result).not.toContain(path.join(dir, "src", "bundle.min.js"));

		cleanup();
	});

	it("can include generated files and declaration stubs when requested", () => {
		const { dir, cleanup } = createTempDir({
			"src/main.ts": "// source",
			"src/generated/client.ts": "// codegen",
			"src/types.d.ts": "export interface Types {}\n",
		});

		const result = collectSourceFiles(dir, {
			includeGenerated: true,
			includeDeclarationFiles: true,
		});

		expect(result).toContain(path.join(dir, "src", "main.ts"));
		expect(result).toContain(path.join(dir, "src", "generated", "client.ts"));
		expect(result).toContain(path.join(dir, "src", "types.d.ts"));

		cleanup();
	});

	it("collects files matching custom extensions", () => {
		const { dir, cleanup } = createTempDir({
			"custom.xyz": "// xyz file",
			"normal.ts": "// ts file",
		});

		const result = collectSourceFiles(dir, { extensions: [".xyz"] });

		expect(result).toContain(path.join(dir, "custom.xyz"));
		expect(result).not.toContain(path.join(dir, "normal.ts"));

		cleanup();
	});

	it("excludes custom exclude directories", () => {
		const { dir, cleanup } = createTempDir({
			"src/main.ts": "// source",
			"custom-out/output.ts": "// output",
			"normal/file.ts": "// normal",
		});

		const result = collectSourceFiles(dir, { excludeDirs: ["custom-out"] });

		expect(result).toContain(path.join(dir, "src", "main.ts"));
		expect(result).toContain(path.join(dir, "normal", "file.ts"));
		expect(result).not.toContain(path.join(dir, "custom-out", "output.ts"));

		cleanup();
	});

	it("excludes glob-style directory patterns like *.dSYM", () => {
		const { dir, cleanup } = createTempDir({
			"src/main.ts": "// source",
			"MyApp.dSYM/Contents/Resources/symbol.ts": "// debug symbol payload",
		});

		const result = collectSourceFiles(dir);

		expect(result).toContain(path.join(dir, "src", "main.ts"));
		expect(result).not.toContain(
			path.join(dir, "MyApp.dSYM", "Contents", "Resources", "symbol.ts"),
		);

		cleanup();
	});

	it("excludes directories case-insensitively", () => {
		const { dir, cleanup } = createTempDir({
			"src/main.ts": "// source",
			"NODE_MODULES/pkg/index.ts": "// should be excluded",
			"Coverage/report.ts": "// should be excluded",
		});

		const result = collectSourceFiles(dir);

		expect(result).toContain(path.join(dir, "src", "main.ts"));
		expect(result).not.toContain(
			path.join(dir, "NODE_MODULES", "pkg", "index.ts"),
		);
		expect(result).not.toContain(path.join(dir, "Coverage", "report.ts"));

		cleanup();
	});

	it("returns an empty array for a non-existent directory", () => {
		const result = collectSourceFiles("/non/existent/path");
		expect(result).toEqual([]);
	});

	it("returns an empty array for a directory with no matching files", () => {
		const { dir, cleanup } = createTempDir({
			"image.png": "not really an image",
			"notes.txt": "plain text",
		});

		const result = collectSourceFiles(dir);

		expect(result).toEqual([]);

		cleanup();
	});
});

describe("getFilterStats", () => {
	it("calculates kept/skipped statistics by file type", () => {
		const allFiles = [
			"a.ts",
			"a.js", // artifact
			"b.ts",
			"b.js", // artifact
			"c.js", // source
			"d.py",
		];
		const filtered = ["a.ts", "b.ts", "c.js", "d.py"];

		const stats = getFilterStats(allFiles, filtered);

		expect(stats.total).toBe(6);
		expect(stats.kept).toBe(4);
		expect(stats.skipped).toBe(2);
		expect(stats.byType[".js"]).toBe(2);
	});

	it("reports zero skipped when no files are filtered", () => {
		const files = ["a.ts", "b.ts", "c.py"];

		const stats = getFilterStats(files, files);

		expect(stats.total).toBe(3);
		expect(stats.kept).toBe(3);
		expect(stats.skipped).toBe(0);
		expect(Object.keys(stats.byType)).toHaveLength(0);
	});

	it("reports zero kept when all files are filtered", () => {
		const allFiles = ["a.js", "b.js", "c.jsx"];
		const filtered: string[] = [];

		const stats = getFilterStats(allFiles, filtered);

		expect(stats.total).toBe(3);
		expect(stats.kept).toBe(0);
		expect(stats.skipped).toBe(3);
	});
});

describe("SOURCE_PRECEDENCE completeness", () => {
	it("keeps every SOURCE_PRECEDENCE entry's extensions dot-prefixed and non-self-shadowing", () => {
		for (const [sourceExt, shadowedExts] of Object.entries(SOURCE_PRECEDENCE)) {
			// Source extension should start with dot
			expect(sourceExt).toMatch(/^\./);

			// Shadowed extensions should all start with dot
			for (const shadowed of shadowedExts) {
				expect(shadowed).toMatch(/^\./);
			}

			// A source should not shadow itself
			expect(shadowedExts).not.toContain(sourceExt);
		}
	});

	it("keeps sourceTwinCandidates, SOURCE_PRECEDENCE, and findSourceSibling in agreement", () => {
		const expectedByCompiledExtension: Record<string, string[]> = {
			".js": [".ts", ".tsx", ".mts", ".cts"],
			".jsx": [".tsx", ".ts", ".mts", ".cts"],
			".mjs": [".mts", ".ts", ".tsx", ".cts"],
			".cjs": [".cts", ".ts", ".tsx", ".mts"],
		};
		const expectedPrecedence: Record<string, string[]> = {
			".ts": [".js", ".jsx", ".mjs", ".cjs"],
			".tsx": [".jsx", ".js", ".mjs", ".cjs"],
			".mts": [".mjs", ".js", ".jsx", ".cjs"],
			".cts": [".cjs", ".js", ".jsx", ".mjs"],
		};
		expect(
			Object.fromEntries(
				Object.entries(expectedPrecedence).map(([sourceExt]) => [
					sourceExt,
					SOURCE_PRECEDENCE[sourceExt],
				]),
			),
		).toEqual(expectedPrecedence);
		for (const [compiledExt, sourceExts] of Object.entries(
			expectedByCompiledExtension,
		)) {
			expect(
				sourceTwinCandidates(`fixture${compiledExt}`).map((candidate) =>
					path.extname(candidate),
				),
			).toEqual(sourceExts);

			const { dir, cleanup } = createTempDir({
				[`fixture${compiledExt}`]: "// compiled",
				[`fixture${sourceExts[0]}`]: "// source",
			});
			expect(findSourceSibling(path.join(dir, `fixture${compiledExt}`))).toBe(
				path.join(dir, `fixture${sourceExts[0]}`),
			);
			cleanup();
		}
	});
});

// refs #191 item 1: per-walk sibling-probe memo. No persistent/module-global
// cache — the memo is created fresh per walk and discarded on return, so
// these tests build a fixture with several "tricky shapes" (an artifact next
// to its source twin, a lone .js with no sibling, a source file with an
// artifact-looking name, and nested dirs) and assert the memoized path never
// loses a detection relative to the unmemoized path.
describe("per-walk artifact probe memo (refs #191)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function buildTrickyFixture(): { dir: string; cleanup: () => void } {
		return createTempDir({
			// Real artifact next to its source twin.
			"src/plan.ts": "// source",
			"src/plan.js": "// compiled artifact",
			// Lone .js with no source sibling anywhere (hand-written).
			"src/standalone.js": "// hand-written, no sibling",
			// Source file whose *name* looks artifact-like (e.g. named like a
			// compiled bundle) but has no sibling shadowing it — must be kept.
			"src/legacy.min.ts": "// looks artifact-ish by name, is real source",
			// Several files in the same directory sharing the same probed
			// sibling name family, to exercise repeated probes.
			"src/utils/helper.ts": "// source",
			"src/utils/helper.js": "// compiled",
			"src/utils/helper.test.js": "// hand-written test, no .test.ts sibling",
			// Nested dirs, some with their own artifact pairs, some without.
			"src/nested/deep/widget.tsx": "// source",
			"src/nested/deep/widget.jsx": "// compiled",
			"src/nested/deep/orphan.jsx": "// no tsx sibling here",
			"src/nested/other/tool.coffee": "// source",
			"src/nested/other/tool.js": "// compiled coffee",
		});
	}

	it("classifies every file identically with and without the memo (no detection loss)", () => {
		const { dir, cleanup } = buildTrickyFixture();

		const allCandidates = [
			path.join(dir, "src", "plan.ts"),
			path.join(dir, "src", "plan.js"),
			path.join(dir, "src", "standalone.js"),
			path.join(dir, "src", "legacy.min.ts"),
			path.join(dir, "src", "utils", "helper.ts"),
			path.join(dir, "src", "utils", "helper.js"),
			path.join(dir, "src", "utils", "helper.test.js"),
			path.join(dir, "src", "nested", "deep", "widget.tsx"),
			path.join(dir, "src", "nested", "deep", "widget.jsx"),
			path.join(dir, "src", "nested", "deep", "orphan.jsx"),
			path.join(dir, "src", "nested", "other", "tool.coffee"),
			path.join(dir, "src", "nested", "other", "tool.js"),
		];

		// Query every candidate twice: once uncached (today's default
		// behavior), once sharing a single per-walk cache — as a directory
		// walk would. Results must match file-for-file.
		const uncached = allCandidates.map((f) => isBuildArtifact(f));

		const cache = createArtifactProbeCache();
		const cached = allCandidates.map((f) => isBuildArtifact(f, cache));

		expect(cached).toEqual(uncached);

		// Spot-check the expected verdicts explicitly so a bug that flips both
		// arrays identically still gets caught.
		const expected = [
			false, // plan.ts: source, not artifact
			true, // plan.js: shadowed by plan.ts
			false, // standalone.js: no sibling
			false, // legacy.min.ts: source (name looks artifact-ish, isn't one)
			false, // helper.ts: source
			true, // helper.js: shadowed by helper.ts
			false, // helper.test.js: no helper.test.ts sibling
			false, // widget.tsx: source
			true, // widget.jsx: shadowed by widget.tsx
			false, // orphan.jsx: no tsx sibling
			false, // tool.coffee: source
			true, // tool.js: shadowed by tool.coffee
		];
		expect(uncached).toEqual(expected);
		expect(cached).toEqual(expected);

		// Full-tree walk must also agree with the direct per-file classification
		// above, exercising the real classifyEntry -> collectSourceFiles path.
		const walked = collectSourceFiles(dir);
		const walkedSet = new Set(walked);
		for (let i = 0; i < allCandidates.length; i++) {
			// Non-source-shadow files still go through generated-artifact
			// filtering; only assert on the sibling-shadow verdict itself here
			// by checking artifacts are excluded and clean sources are present.
			if (expected[i]) {
				expect(walkedSet.has(allCandidates[i])).toBe(false);
			} else {
				expect(walkedSet.has(allCandidates[i])).toBe(true);
			}
		}

		cleanup();
	});

	it("collectSourceFiles and collectSourceFilesAsync agree with the sync, uncached path", async () => {
		const { dir, cleanup } = buildTrickyFixture();

		const sync = collectSourceFiles(dir).slice().sort();
		const async_ = (await collectSourceFilesAsync(dir)).slice().sort();

		expect(async_).toEqual(sync);

		cleanup();
	});

	it("performs strictly fewer existsSync probes with the memo for a directory of files sharing siblings", () => {
		const { dir, cleanup } = createTempDir({
			"src/shared.ts": "// the one shared source sibling",
			// N files that all probe for the SAME "shared.ts" sibling by virtue
			// of sharing the basename precedence chain indirectly is not how the
			// real check works (each file probes its own basename), so instead
			// generate N distinct artifact files each pointing at their own
			// pre-created sibling — this reproduces the real repeated-probe
			// pattern: a directory where many files each redundantly re-resolve
			// paths through the same directory, and repeated files with an
			// IDENTICAL basename+extension pair probed more than once.
		});

		// Build a directory where several files share the exact same
		// (dir, basename, candidate-extension) probe target by re-probing the
		// same path more than once — this models `filterSourceFiles` /
		// repeated lookups within one walk for the same file.
		const target = path.join(dir, "src", "shared.ts");
		expect(fs.existsSync(target)).toBe(true);

		const jsCandidate = path.join(dir, "src", "shared.js");

		// Simulate N repeated lookups for the identical candidate within one
		// walk (e.g. filterSourceFiles scanning a list that references the same
		// file more than once, or classifyEntry revisiting a path) — uncached.
		const N = 20;
		existsSyncProbeCount = 0;
		for (let i = 0; i < N; i++) {
			isBuildArtifact(jsCandidate);
		}
		const uncachedProbes = existsSyncProbeCount;

		existsSyncProbeCount = 0;
		const cache = createArtifactProbeCache();
		for (let i = 0; i < N; i++) {
			isBuildArtifact(jsCandidate, cache);
		}
		const cachedProbes = existsSyncProbeCount;

		expect(uncachedProbes).toBe(N);
		expect(cachedProbes).toBe(1);
		expect(cachedProbes).toBeLessThan(uncachedProbes);

		cleanup();
	});

	it("filterSourceFiles reduces probes vs. calling findSourceSibling per-file uncached, for a duplicated file list", () => {
		const { dir, cleanup } = createTempDir({
			"a.ts": "// source",
			"a.js": "// artifact",
			"b.ts": "// source",
			"b.js": "// artifact",
		});

		const files = [
			path.join(dir, "a.js"),
			path.join(dir, "a.js"), // duplicate reference, as a walker might pass
			path.join(dir, "b.js"),
			path.join(dir, "b.js"),
		];

		existsSyncProbeCount = 0;
		const result = filterSourceFiles(files);

		// Only 2 distinct probe targets (a.ts, b.ts) despite 4 input entries.
		expect(existsSyncProbeCount).toBe(2);
		expect(result).toEqual([]); // both are artifacts, both shadowed

		cleanup();
	});

	it("keys the probe cache through the real normalizeEphemeralMapKey (cross-form path equivalence)", () => {
		const { dir, cleanup } = buildTrickyFixture();

		const forwardSlashPath = path
			.join(dir, "src", "plan.js")
			.split(path.sep)
			.join("/");
		const backslashPath = path
			.join(dir, "src", "plan.js")
			.split("/")
			.join("\\");

		const cache = createArtifactProbeCache();

		// Prime the cache via one separator form.
		const firstResult = isBuildArtifact(forwardSlashPath, cache);

		// The other separator form must hit the same cache entry, i.e. resolve
		// to an identical verdict without a fresh probe needed — verified by
		// checking the cache is keyed on the normalized form both paths share.
		// This is the CHEAP, syntactic-only normalizer (no realpathSync) — the
		// cache exists specifically to avoid filesystem calls, so it must not
		// key through the expensive `normalizeMapKey` (see source-filter.ts's
		// probeExists doc for why that would defeat the memo, refs #191).
		expect(normalizeEphemeralMapKey(forwardSlashPath)).toBe(
			normalizeEphemeralMapKey(backslashPath),
		);

		const secondResult = isBuildArtifact(backslashPath, cache);
		expect(secondResult).toBe(firstResult);
		expect(secondResult).toBe(true);

		// Only one entry should exist in the underlying map for this sibling
		// path family (the source-precedence probe target), proving the two
		// separator forms collapsed onto the same key rather than being
		// treated as distinct paths.
		const tsSiblingKey = normalizeEphemeralMapKey(
			path.join(dir, "src", "plan.ts"),
		);
		expect(cache.has(tsSiblingKey)).toBe(true);

		cleanup();
	});
});

// #1979: the walk already holds each directory's listing, so the source-twin
// probes (up to 7 negative `existsSync` lookups per .js/.mjs/.cjs/.jsx file)
// are answered from it. On a cold or cloud-backed filesystem each of those
// lookups was a round trip paid inside the first walk of an over-cap repo.
describe("walk answers sibling probes from the directory listing (#1979)", () => {
	const TWIN_EXTENSIONS = /\.(ts|tsx|mts|cts|vue|svelte|coffee)$/;

	function probedTwinPaths(dir: string): string[] {
		return existsSyncProbedPaths.filter(
			(p) => p.startsWith(dir) && TWIN_EXTENSIONS.test(p),
		);
	}

	function buildJsHeavyFixture(count: number): {
		dir: string;
		cleanup: () => void;
	} {
		const files: Record<string, string> = {};
		for (let i = 0; i < count; i++) {
			files[`lib/m${i}.js`] = `exports.value${i} = ${i};\n`;
		}
		return createTempDir(files);
	}

	it("issues no source-twin existsSync for twin-less .js files, async and sync (recurrence: one probe per candidate extension per file inside the first walk)", async () => {
		const { dir, cleanup } = buildJsHeavyFixture(40);
		try {
			existsSyncProbedPaths.length = 0;
			const asyncFiles = await collectSourceFilesAsync(dir);
			expect(asyncFiles).toHaveLength(40);
			expect(probedTwinPaths(dir)).toEqual([]);

			existsSyncProbedPaths.length = 0;
			const syncFiles = collectSourceFiles(dir);
			expect(syncFiles.slice().sort()).toEqual(asyncFiles.slice().sort());
			expect(probedTwinPaths(dir)).toEqual([]);
		} finally {
			cleanup();
		}
	});

	it("keeps every verdict of the listing-free probe, including a twin that is a directory, a broken symlink and a case variant", async () => {
		const { dir, cleanup } = createTempDir({
			"src/plain.js": "// no twin",
			"src/real.ts": "// source",
			"src/real.js": "// artifact of real.ts",
			"src/Case.TS": "// different case on a case-sensitive fs",
			"src/Case.js": "// twin only on a case-insensitive fs",
			"src/vue-thing.vue": "<template></template>",
			"src/vue-thing.js": "// artifact of the vue file",
			"src/dirtwin.ts/index.ts": "// a DIRECTORY named dirtwin.ts",
			"src/dirtwin.js": "// existsSync(dirtwin.ts) is true for a directory",
		});
		try {
			fs.symlinkSync(
				path.join(dir, "src", "missing-target.ts"),
				path.join(dir, "src", "ghost.ts"),
			);
			fs.writeFileSync(path.join(dir, "src", "ghost.js"), "// ghost twin");

			const jsFiles = [
				"plain.js",
				"real.js",
				"Case.js",
				"vue-thing.js",
				"dirtwin.js",
				"ghost.js",
			].map((name) => path.join(dir, "src", name));
			// Oracle: the pre-#1979 listing-free probe, per file.
			const expectedKept = jsFiles
				.filter((file) => !isBuildArtifact(file))
				.sort();
			expect(expectedKept.map((f) => path.basename(f))).toContain("ghost.js");
			expect(expectedKept.map((f) => path.basename(f))).not.toContain(
				"dirtwin.js",
			);

			const keptJs = (files: string[]) =>
				files.filter((f) => f.endsWith(".js")).sort();
			expect(keptJs(await collectSourceFilesAsync(dir))).toEqual(expectedKept);
			expect(keptJs(collectSourceFiles(dir))).toEqual(expectedKept);
		} finally {
			cleanup();
		}
	});

	it("still finds a twin that differs only in case on a case-insensitive filesystem", async () => {
		const { dir, cleanup } = createTempDir({
			"src/Widget.TS": "// source, different case",
			"src/widget.js": "// artifact on a case-insensitive fs",
			"src/other.js": "// no twin at all",
		});
		try {
			foldedExists = {
				dir: path.join(dir, "src"),
				entries: ["Widget.TS", "widget.js", "other.js"],
				fold: (name) => name.toLowerCase(),
			};
			const asBefore = ["widget.js", "other.js"].filter(
				(name) => !isBuildArtifact(path.join(dir, "src", name)),
			);
			expect(asBefore).toEqual(["other.js"]);

			const keptJs = (files: string[]) =>
				files.filter((f) => f.endsWith(".js")).map((f) => path.basename(f));
			expect(keptJs(await collectSourceFilesAsync(dir))).toEqual(["other.js"]);
			expect(keptJs(collectSourceFiles(dir))).toEqual(["other.js"]);
		} finally {
			foldedExists = undefined;
			cleanup();
		}
	});

	it("still finds a twin whose name differs only in Unicode normalization (macOS)", async () => {
		const nfd = "cafe\u0301";
		const nfc = "caf\u00e9";
		const { dir, cleanup } = createTempDir({
			[`src/${nfd}.ts`]: "// source, decomposed name",
			[`src/${nfc}.js`]: "// artifact, precomposed name",
			"src/other.js": "// no twin at all",
		});
		try {
			foldedExists = {
				dir: path.join(dir, "src"),
				entries: [`${nfd}.ts`, `${nfc}.js`, "other.js"],
				fold: (name) => name.normalize("NFC"),
			};
			const keptJs = (files: string[]) =>
				files.filter((f) => f.endsWith(".js")).map((f) => path.basename(f));
			expect(isBuildArtifact(path.join(dir, "src", `${nfc}.js`))).toBe(true);
			expect(keptJs(await collectSourceFilesAsync(dir))).toEqual(["other.js"]);
			expect(keptJs(collectSourceFiles(dir))).toEqual(["other.js"]);
		} finally {
			foldedExists = undefined;
			cleanup();
		}
	});
});
