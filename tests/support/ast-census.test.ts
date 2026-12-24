/**
 * The parse, walk and file-listing helpers of `tests/support/ast-census.ts`,
 * which the AST sweeps share (#4606). A walk that drops a node or a listing that
 * drops a root makes every sweep above it pass over less than it claims.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { censusSourceFiles, parseNodes } from "./ast-census.js";
import { relativePosix } from "./sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "./test-timeout-scale.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

describe("the shared AST walk and source listing (#4606)", () => {
	it("parses once and walks every node exactly once in document order", () => {
		const source = "if (a) { b(c); } else { d(); }";
		// Authored from this source text and the TypeScript grammar, NOT from
		// `walkAst`: the expected side is independent, so a walk that shrinks
		// (drops a node's last child, or its leaf punctuation) reds instead of
		// agreeing with itself.
		const expectedKinds = [
			"program",
			"if_statement",
			"if",
			"parenthesized_expression",
			"(",
			"identifier",
			")",
			"statement_block",
			"{",
			"expression_statement",
			"call_expression",
			"identifier",
			"arguments",
			"(",
			"identifier",
			")",
			";",
			"}",
			"else_clause",
			"else",
			"statement_block",
			"{",
			"expression_statement",
			"call_expression",
			"identifier",
			"arguments",
			"(",
			")",
			";",
			"}",
		];
		const nodes = parseNodes(source);
		expect(nodes.map((node) => node.kind())).toEqual(expectedKinds);

		// One walk, not two: a second traversal inside `parseNodes` returns the
		// same nodes a second time (a longer array, and repeats).
		expect(new Set(nodes).size).toBe(nodes.length);

		// Pre-order: visited in document order, so node start offsets never
		// decrease (a parent shares its first child's start). A post-order walk
		// reds here because a parent would follow a child that starts later.
		const starts = nodes.map((node) => node.range().start.index);
		for (let index = 1; index < starts.length; index++)
			expect(starts[index]).toBeGreaterThanOrEqual(starts[index - 1]!);
		const textPosition = (text: string): number =>
			nodes.findIndex((node) => node.text() === text);
		expect(textPosition("c")).toBeGreaterThan(textPosition("b"));
		expect(textPosition("c")).toBeLessThan(textPosition("d"));
	});

	it(
		"skips a .js twin only when its .ts twin is on disk",
		() => {
			const fixture = setupTestEnvironment("pi-lens-ast-census-");
			try {
				const files: Record<string, string> = {
					"a.ts": "export const a = 1;\n",
					"a.js": "exports.a = 1;\n",
					"b.js": "exports.b = 1;\n",
					"c.mjs": "export const c = 1;\n",
					"c.mts": "export const c: number = 1;\n",
					"d.ts": "export const d = 1;\n",
					"nested/e.ts": "export const e = 1;\n",
					"nested/e.js": "exports.e = 1;\n",
					"x.test.ts": "// a test file, excluded by skipTests\n",
				};
				for (const [relative, content] of Object.entries(files)) {
					const target = path.join(fixture.tmpDir, relative);
					fs.mkdirSync(path.dirname(target), { recursive: true });
					fs.writeFileSync(target, content);
				}
				const census = (skipTests: boolean) =>
					censusSourceFiles([fixture.tmpDir], {
						extensions: [".ts", ".mjs", ".js"],
						skipTests,
					}).map((file) => relativePosix(fixture.tmpDir, file));

				// `a.js` and `nested/e.js` have a `.ts` twin and are the same code.
				// `b.js` is a hand-written script with no twin and stays. `c.mjs` is
				// kept: the twin rule derives `c.ts`, and `c.mjs`'s own `.d.mts`
				// declaration is excluded by `skipDeclarations`, not by this rule.
				expect(census(true)).toEqual([
					"a.ts",
					"b.js",
					"c.mjs",
					"d.ts",
					"nested/e.ts",
				]);
				expect(census(false)).toEqual([
					"a.ts",
					"b.js",
					"c.mjs",
					"d.ts",
					"nested/e.ts",
					"x.test.ts",
				]);
			} finally {
				fixture.cleanup();
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"admits a file root as its own census entry",
		() => {
			const fixture = setupTestEnvironment("pi-lens-ast-census-file-");
			try {
				for (const [relative, content] of Object.entries({
					"only.ts": "export const only = 1;\n",
					"twinned.ts": "export const twinned = 1;\n",
					"twinned.js": "exports.twinned = 1;\n",
					"sibling.ts": "export const sibling = 1;\n",
				})) {
					fs.writeFileSync(path.join(fixture.tmpDir, relative), content);
				}
				// A root that is a file is the census entry itself, not a directory
				// to list: `index.ts` in the live roots depends on this branch.
				expect(
					censusSourceFiles([path.join(fixture.tmpDir, "only.ts")], {
						extensions: [".ts"],
					}),
				).toEqual([path.join(fixture.tmpDir, "only.ts")]);
				// A file root goes through the `.js`-twin rule like any other entry.
				expect(
					censusSourceFiles([path.join(fixture.tmpDir, "twinned.js")], {
						extensions: [".ts", ".js"],
					}),
				).toEqual([]);
				expect(
					censusSourceFiles([path.join(fixture.tmpDir, "sibling.ts")], {
						extensions: [".ts"],
					}),
				).toEqual([path.join(fixture.tmpDir, "sibling.ts")]);
			} finally {
				fixture.cleanup();
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"keeps the live census floor and never returns a compiled twin",
		() => {
			const roots = [
				"clients",
				"tools",
				"mcp",
				"scripts",
				"tests/support",
				"index.ts",
			].map((root) => path.join(REPO_ROOT, root));
			const files = censusSourceFiles(roots, {
				extensions: [".ts", ".mjs", ".js"],
				skipTests: true,
			});
			// Calibration: 787 files on 2026-10-18 (#4606's measurement at
			// 55b3651a7 plus the seam, on the merge with origin/master c7219849f);
			// 700 keeps a real floor while a root that stops resolving reds instead
			// of reading as clean.
			expect(files.length).toBeGreaterThanOrEqual(700);
			// The `index.ts` root is a file, not a directory: it must be listed.
			expect(files).toContain(path.join(REPO_ROOT, "index.ts"));
			const twins = files.filter(
				(file) =>
					file.endsWith(".js") && fs.existsSync(file.slice(0, -3) + ".ts"),
			);
			expect(twins.map((file) => relativePosix(REPO_ROOT, file))).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);
});
