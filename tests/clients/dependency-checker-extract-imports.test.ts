/**
 * #5835 / #5898 F4: `DependencyChecker.extractImports` reads its specifiers
 * through the one scanner (`clients/import-specifiers.ts`) that the LSP
 * first-open reload also uses. Two scanners of one source had drifted: this one
 * missed dynamic `import()` and `/// <reference path>`, which the other read.
 * Only relative specifiers feed the cycle recheck.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { DependencyChecker } from "../../clients/dependency-checker.js";
import { setupTestEnvironment, useTrackedTempDirs } from "./test-utils.js";

useTrackedTempDirs("pi-lens-extract-imports-");

describe("DependencyChecker.extractImports (one import scanner)", () => {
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

		expect([...new DependencyChecker().extractImports(file)].sort()).toEqual([
			"../gamma",
			"./alpha",
			"./beta",
			"./delta",
			"./epsilon",
			"./zeta.d.ts",
		]);
	});
});

describe("DependencyChecker.importsChanged reads the scanner (#5898 r4)", () => {
	// Recurrence: Greptile P1 on #5898. `Array.from("./b")` cached as an import of
	// `./b`; the added `import "./b"` then left the set unchanged, so the madge
	// recheck was skipped for a new cycle.
	it("reports a new import beside a cached Array.from call", () => {
		const { tmpDir } = setupTestEnvironment("pi-lens-extract-imports-");
		const file = path.join(tmpDir, "importer.ts");
		const dc = new DependencyChecker();
		fs.writeFileSync(file, 'const a = Array.from("./b");\n');
		expect(dc.importsChanged(file)).toBe(true);

		fs.writeFileSync(file, 'const a = Array.from("./b");\nimport "./b";\n');
		expect(dc.importsChanged(file)).toBe(true);
	});

	// Recurrence: CodeRabbit on #5898. `./a` became `./b` with the same byte size,
	// so the mtime is pinned later to force re-extraction (the size fast path
	// would otherwise return false before the scanner runs).
	it("reports an edited import on a line whose string literal ends in from", () => {
		const { tmpDir } = setupTestEnvironment("pi-lens-extract-imports-");
		const file = path.join(tmpDir, "importer.ts");
		const dc = new DependencyChecker();
		fs.writeFileSync(file, 'const label = "from"; import "./a";\n');
		expect(dc.importsChanged(file)).toBe(true);

		fs.writeFileSync(file, 'const label = "from"; import "./b";\n');
		const later = new Date(Date.now() + 5_000);
		fs.utimesSync(file, later, later);
		expect(dc.importsChanged(file)).toBe(true);
	});
});
