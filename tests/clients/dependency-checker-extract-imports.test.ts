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
