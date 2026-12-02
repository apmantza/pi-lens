/**
 * #5835 / #5898: `DependencyChecker.extractImports` reads its specifiers
 * through the one reader (`clients/import-specifiers.ts`) that the LSP
 * first-open reload also uses, and `importsChanged` decides from it whether
 * madge rechecks cycles. Only relative specifiers feed the recheck.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { DependencyChecker } from "../../clients/dependency-checker.js";
import { setupTestEnvironment, useTrackedTempDirs } from "./test-utils.js";

useTrackedTempDirs("pi-lens-extract-imports-");

/** Writes `text` and moves the mtime past the last write, so the size and
 * mtime fast path never answers for the reader. */
let clock = Date.now() + 5_000;
function write(file: string, text: string): void {
	fs.writeFileSync(file, text);
	clock += 5_000;
	fs.utimesSync(file, new Date(clock), new Date(clock));
}

describe("DependencyChecker.extractImports (one import reader)", () => {
	it("returns the relative specifiers of every import form and drops bare ones", () => {
		const { tmpDir } = setupTestEnvironment("pi-lens-extract-imports-");
		const file = path.join(tmpDir, "importer.ts");
		fs.writeFileSync(
			file,
			[
				'import { a } from "./alpha";',
				'import "./beta";',
				'export * from "../gamma";',
				'const d = await import("./delta");',
				'const e = require("./epsilon");',
				'/// <reference path="./zeta.d.ts" />',
				'import { z } from "react";',
				'import { y } from "@scope/pkg";',
			].join("\n"),
		);

		expect(
			[...(new DependencyChecker().extractImports(file) ?? [])].sort(),
		).toEqual([
			"../gamma",
			"./alpha",
			"./beta",
			"./delta",
			"./epsilon",
			"./zeta.d.ts",
		]);
	});
});

describe("DependencyChecker.importsChanged reads a parse (#5898)", () => {
	// Each row: a file without the import is cached, then the same text with an
	// import added must report changed. A reader that takes text for code either
	// caches the import from the seed or loses it in the edit, and madge skips
	// the recheck for a new cycle. Recurrence: Greptile PRRT_kwDORt8rec6-rWcG
	// (Array.from) and PRRT_kwDORt8rec6-swPO (continued string), CodeRabbit
	// PRRT_kwDORt8rec6-rdKl (a "from" string), and verify r4's same-line
	// openers (comment, JSX text, regex, template).
	const rows: Array<{ name: string; file: string; seed: string; add: string }> =
		[
			{
				name: "Array.from call",
				file: "a.ts",
				seed: 'const a = Array.from("./b");\n',
				add: 'import "./b";\n',
			},
			{
				name: "member call named require",
				file: "a.ts",
				seed: 'obj.require("./b");\n',
				add: 'import "./b";\n',
			},
			{
				name: "optional member call named import",
				file: "a.ts",
				seed: 'x?.import("./b");\n',
				add: 'import "./b";\n',
			},
			{
				name: "identifier ending in require",
				file: "a.ts",
				seed: 'lazyrequire("./b");\n',
				add: 'import "./b";\n',
			},
			{
				name: "string ending in from, same line",
				file: "a.ts",
				seed: 'const label = "from";',
				add: ' import "./a";\n',
			},
			{
				name: "double-quoted string continued with LF, same line",
				file: "a.ts",
				seed: 'const label = "long\\\nlabel";',
				add: ' import "./a";\n',
			},
			{
				name: "single-quoted string continued with LF, same line",
				file: "a.ts",
				seed: "const label = 'long\\\nlabel';",
				add: ' import "./a";\n',
			},
			{
				name: "double-quoted string continued with CRLF, same line",
				file: "a.ts",
				seed: 'const label = "long\\\r\nlabel";',
				add: ' import "./a";\r\n',
			},
			{
				name: "single-quoted string continued with CRLF, same line",
				file: "a.ts",
				seed: "const label = 'long\\\r\nlabel';",
				add: ' import "./a";\r\n',
			},
			{
				name: "comment apostrophe, same line",
				file: "a.ts",
				seed: "/* don't */",
				add: ' import "./a";\n',
			},
			{
				name: "JSX text apostrophe, same line",
				file: "a.tsx",
				seed: "const e = <p>don't</p>;",
				add: ' import "./a";\n',
			},
			{
				name: "JSX text apostrophe, same line, JavaScript grammar",
				file: "a.jsx",
				seed: "const e = <p>don't</p>;",
				add: ' import "./a";\n',
			},
			{
				name: "regex literal holding a quote, same line",
				file: "a.ts",
				seed: '/"/.test(x);',
				add: ' import "./a";\n',
			},
			{
				name: "template literal holding an apostrophe, same line",
				file: "a.ts",
				seed: "const t = `it's`;",
				add: ' import "./a";\n',
			},
			{
				name: "uppercase extension",
				file: "A.TS",
				seed: "const a = 1;\n",
				add: 'import "./b";\n',
			},
			{
				name: "doc comment quoting a reference directive",
				file: "a.ts",
				seed: '/** e.g. /// <reference path="./r.d.ts" /> */\n',
				add: '/// <reference path="./r.d.ts" />\n',
			},
		];

	it.each(rows)(
		"reports an import added after: $name",
		({ file, seed, add }) => {
			const { tmpDir } = setupTestEnvironment("pi-lens-extract-imports-");
			const target = path.join(tmpDir, file);
			const dc = new DependencyChecker();
			write(target, seed);
			expect(dc.importsChanged(target)).toBe(true);
			expect(dc.importsChanged(target)).toBe(false);

			write(target, seed + add);
			expect(dc.importsChanged(target)).toBe(true);
		},
	);

	// Recurrence: a half-typed import leaves the keyword in an ERROR node, and a
	// recovered set would drop the import; the reader cannot tell, so madge
	// rechecks, and the repairing edit is never compared with the set cached
	// before the file broke.
	it("reports changed while the import cannot be told, and again on the repair", () => {
		const { tmpDir } = setupTestEnvironment("pi-lens-extract-imports-");
		const target = path.join(tmpDir, "a.ts");
		const dc = new DependencyChecker();
		write(target, 'import "./a";\n');
		expect(dc.importsChanged(target)).toBe(true);

		write(target, 'import "./a";\nimport { b, from "./b";\n');
		expect(dc.importsChanged(target)).toBe(true);

		write(target, 'import "./a";\n');
		expect(dc.importsChanged(target)).toBe(true);
	});

	// Recurrence: verify r5 V5-1. A keyword before an import (`const `, `class `,
	// ...) makes the grammar read the next `import` as an identifier outside any
	// ERROR node, so the import hid with no "cannot tell" mark. Each row caches
	// an import-free file, then edits in a junk prefix before a real import or export-from:
	// the reader must say changed, never the unchanged set.
	it.each([
		{ file: "a.ts", junk: "const", keyword: "import", via: "identifier" },
		{ file: "a.ts", junk: "const", keyword: "export", via: "identifier" },
		{ file: "a.ts", junk: "enum", keyword: "export", via: "identifier" },
		{ file: "a.ts", junk: "var", keyword: "export", via: "identifier" },
		{ file: "a.ts", junk: "class", keyword: "import", via: "type_identifier" },
		{ file: "a.ts", junk: "class", keyword: "export", via: "type_identifier" },
		{
			file: "a.ts",
			junk: "interface",
			keyword: "import",
			via: "type_identifier",
		},
		{
			file: "a.ts",
			junk: "abstract class",
			keyword: "export",
			via: "type_identifier",
		},
		{ file: "a.tsx", junk: "class", keyword: "import", via: "type_identifier" },
		{
			file: "a.js",
			junk: "new",
			keyword: "export",
			via: "identifier, JavaScript grammar",
		},
	])(
		"reports changed when $junk before $keyword makes it an identifier ($file, $via)",
		({ file, junk, keyword }) => {
			const { tmpDir } = setupTestEnvironment("pi-lens-extract-imports-");
			const target = path.join(tmpDir, file);
			const dc = new DependencyChecker();
			write(target, "const seed = 1;\n");
			expect(dc.importsChanged(target)).toBe(true);

			write(target, `${junk}\n${keyword} { a } from "./a";\n`);
			expect(dc.importsChanged(target)).toBe(true);
		},
	);

	// Recurrence: verify r5 V5-3. madge reads only MADGE_EXTENSIONS, yet a file
	// the reader cannot tell (.py, .vue, extensionless) read as changed on every
	// edit, and under --lens-turn-end-madge each one spawned madge.
	it.each(["a.py", "a.vue", "a.svelte", "a.json", "a.md", "a.mts", "Makefile"])(
		"never reports changed for %s, which madge does not read",
		(file) => {
			const { tmpDir } = setupTestEnvironment("pi-lens-extract-imports-");
			const target = path.join(tmpDir, file);
			const dc = new DependencyChecker();
			write(target, 'import "./a";\n');
			expect(dc.importsChanged(target)).toBe(false);
			write(target, 'import "./b";\n');
			expect(dc.importsChanged(target)).toBe(false);
		},
	);
});
