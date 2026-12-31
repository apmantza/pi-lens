/**
 * #6376: callers ask `clients/file-kinds.ts` what kind a file is. Each private
 * extension list had left some kinds out: a module walk skipped Java, C#,
 * Kotlin, PHP, Swift, Vue and Svelte sources.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GoClient } from "../../clients/go-client.js";
import { jsTsCandidatePaths } from "../../clients/review-graph/import-resolvers.js";
import { getModuleSourceFiles } from "../../clients/review-graph/workspace-modules.js";

describe("shared file-kinds routing (#6376)", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("discovers Java, C#, Kotlin, PHP, Swift, SFC, and Helm template sources in module walks", () => {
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
			"chart/templates/deployment.yaml",
		];
		fs.mkdirSync(path.join(root, "chart", "templates"), { recursive: true });
		fs.writeFileSync(path.join(root, "chart", "Chart.yaml"), "name: demo\n");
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
		expect(found).not.toContain("chart/Chart.yaml");
	});

	it("knows a Go file in any letter case", () => {
		const client = new GoClient();
		expect(client.isGoFile("/repo/main.go")).toBe(true);
		expect(client.isGoFile("/repo/MAIN.GO")).toBe(true);
		expect(client.isGoFile("/repo/go.mod")).toBe(false);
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
