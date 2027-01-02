/**
 * #6376: callers ask `clients/file-kinds.ts` what kind a file is. Each private
 * extension list had left some kinds out: a module walk skipped Java, C#,
 * Kotlin, PHP, Swift, Vue and Svelte sources.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PythonDeadCodeClient } from "../../clients/dead-code-client.js";
import { GoClient } from "../../clients/go-client.js";
import { isGoSourceFile } from "../../clients/lsp/implicit-scope.js";
import { jsTsCandidatePaths } from "../../clients/review-graph/import-resolvers.js";
import { getModuleSourceFiles } from "../../clients/review-graph/workspace-modules.js";
import { RustClient } from "../../clients/rust-client.js";

describe("shared file-kinds routing (#6376)", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("discovers Java, C#, Kotlin, PHP, Swift and SFC sources in module walks", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6376-"));
		tempDirs.push(root);
		const expected = [
			"Main.java",
			"Program.cs",
			"App.kt",
			"index.php",
			"App.swift",
			"main.py",
			"main.ts",
			"App.vue",
			"App.svelte",
			"dockerfile.go",
		];
		for (const rel of [...expected, "notes.txt"]) {
			fs.writeFileSync(path.join(root, rel), "");
		}

		const found = getModuleSourceFiles(root, 100).map((file) =>
			path.relative(root, file).replace(/\\/g, "/"),
		);
		for (const rel of expected) {
			expect(found).toContain(rel);
		}
		expect(found).not.toContain("notes.txt");
	});

	// The wider walk first took every code kind: 20 SQL files in `db/` used up
	// the cap, and the dependents list lost every TypeScript file.
	it("does not let files that import nothing use up the cap", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6376-"));
		tempDirs.push(root);
		fs.mkdirSync(path.join(root, "db"));
		fs.mkdirSync(path.join(root, "src"));
		for (const name of ["a.sql", "b.sh", "c.tf", "d.prisma", "Dockerfile"]) {
			fs.writeFileSync(path.join(root, "db", name), "");
		}
		fs.writeFileSync(path.join(root, "src", "main.ts"), "");

		const found = getModuleSourceFiles(root, 3).map((file) =>
			path.basename(file),
		);
		expect(found).toEqual(["main.ts"]);
	});

	it("knows a Go file in any letter case", () => {
		const client = new GoClient();
		expect(client.isGoFile("/repo/main.go")).toBe(true);
		expect(client.isGoFile("/repo/MAIN.GO")).toBe(true);
		expect(client.isGoFile("/repo/dockerfile.go")).toBe(true);
		expect(client.isGoFile("/repo/go.mod")).toBe(false);
		expect(isGoSourceFile("/repo/MAIN.GO")).toBe(true);
		expect(isGoSourceFile("/repo/dockerfile.go")).toBe(true);
	});

	it("knows a Rust and a Python file by extension", () => {
		const rust = new RustClient();
		expect(rust.isRustFile("/repo/LIB.RS")).toBe(true);
		expect(rust.isRustFile("/repo/dockerfile.rs")).toBe(true);
		expect(rust.isRustFile("/repo/Cargo.toml")).toBe(false);
		const python = new PythonDeadCodeClient();
		expect(python.owns("/repo/dockerfile.py")).toBe(true);
		expect(python.owns("/repo/types.pyi")).toBe(true);
	});

	it("classifies .pyi, .rake and .dart across the folded consumers (#6384)", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6384-"));
		tempDirs.push(root);
		for (const name of ["a.pyi", "b.rake", "c.dart"]) {
			fs.writeFileSync(path.join(root, name), "x\n");
		}
		const found = getModuleSourceFiles(root, 100)
			.map((file) => path.basename(file))
			.sort();
		expect(found).toEqual(["a.pyi", "b.rake", "c.dart"]);

		const python = new PythonDeadCodeClient();
		expect(python.owns("/repo/a.pyi")).toBe(true);
		expect(python.owns("/repo/b.rake")).toBe(false);
		expect(python.owns("/repo/c.dart")).toBe(false);
		const rust = new RustClient();
		expect(rust.isRustFile("/repo/a.pyi")).toBe(false);
		expect(rust.isRustFile("/repo/c.dart")).toBe(false);
		const go = new GoClient();
		expect(go.isGoFile("/repo/a.pyi")).toBe(false);
		expect(go.isGoFile("/repo/c.dart")).toBe(false);
		expect(isGoSourceFile("/repo/b.rake")).toBe(false);
	});

	it.each([
		{ specifier: "./foo.TS", stem: "foo.ts" },
		{ specifier: "./foo.MJS", stem: "foo.mts" },
		{ specifier: "./types.d.ts", stem: "types.d.ts" },
		// Intentional change from JS_TS_EXT_RE: `path.extname(".ts") === ""`, so a
		// dotfile literally named `.ts` stays intact instead of stripping to `""`.
		{ specifier: ".ts", stem: ".ts" },
		{ specifier: "./foo.ts?raw", stem: "foo.ts?raw" },
		{ specifier: "./foo.ts#hash", stem: "foo.ts#hash" },
	])(
		"pins jsTsCandidatePaths stripping behavior for $specifier",
		({ specifier, stem }) => {
			const importer = path.resolve("/repo/src/index.ts");
			const baseDir = path.dirname(importer);
			const candidates = jsTsCandidatePaths(importer, specifier);
			expect(candidates).toContain(path.join(baseDir, stem));
			if (specifier === "./foo.TS" || specifier === "./foo.MJS") {
				expect(candidates).toContain(path.join(baseDir, "foo.ts"));
			}
			if (specifier.includes("?") || specifier.includes("#")) {
				expect(candidates).not.toContain(path.join(baseDir, "foo.ts"));
			}
			if (specifier === ".ts") {
				expect(candidates).not.toContain(importer);
				expect(candidates).toContain(path.join(baseDir, ".ts"));
				// Because `path.extname(".ts") === ""`, stripping leaves `.ts` intact,
				// so candidate generation appends `.ts` onto the unstripped dotfile name.
				expect(candidates).toContain(path.join(baseDir, ".ts.ts"));
			}
		},
	);
});
