// flake-shape: in-process-mock — the native addon's load is the host boundary; its sync loader is the only seam to make it fail
/**
 * #5898 r5: `importSpecifiers` parses with the ast-grep native addon. When the
 * addon does not load, or its parse throws, the reader cannot tell what a
 * file imports: it answers `undefined`, never `[]`, `importsChanged` reports
 * changed so madge rechecks, and the degradation is recorded once per session.
 * Recurrence: an empty answer here would read as "imports nothing", cache
 * that, and skip the madge recheck for every later edit.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setupTestEnvironment, useTrackedTempDirs } from "./test-utils.js";

const addon = vi.hoisted(() => ({ mode: "missing" as "missing" | "throws" }));

// Host boundary: the native addon's load.
vi.mock("../../clients/deps/ast-grep-napi.js", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("../../clients/deps/ast-grep-napi.js")
		>();
	return {
		...actual,
		loadAstGrepNapiSync: () => {
			if (addon.mode === "missing") return undefined;
			const real = actual.loadAstGrepNapiSync()!;
			return {
				...real,
				parse: () => {
					throw new Error("parse failed");
				},
			};
		},
	};
});

useTrackedTempDirs("pi-lens-import-napi-");

describe("importSpecifiers without a working parser (#5898)", () => {
	it.each(["missing", "throws"] as const)(
		"answers undefined, reports changed, and records it once when the addon %s",
		async (mode) => {
			addon.mode = mode;
			const { resetDegradationLedger, getDegradationSummary } =
				await import("../../clients/degradation-ledger.js");
			resetDegradationLedger();
			const { importSpecifiers } =
				await import("../../clients/import-specifiers.js");
			const { importedModuleNames } =
				await import("../../clients/lsp/swallowed-creation.js");
			const { DependencyChecker } =
				await import("../../clients/dependency-checker.js");

			expect(importSpecifiers('import "./a";\n', "a.ts")).toBeUndefined();
			expect(importedModuleNames('import "./a";\n', "a.ts")).toBeUndefined();

			const { tmpDir } = setupTestEnvironment("pi-lens-import-napi-");
			const file = path.join(tmpDir, "a.ts");
			fs.writeFileSync(file, 'import "./a";\n');
			const dc = new DependencyChecker();
			expect(dc.importsChanged(file)).toBe(true);
			fs.writeFileSync(file, 'import "./a";\nexport {};\n');
			expect(dc.importsChanged(file)).toBe(true);

			const group = getDegradationSummary().find(
				(entry) => entry.kind === "ast-grep-napi-unavailable",
			);
			expect(group?.count).toBe(1);
			expect(group?.latestReasons[0]?.reason).toContain(
				"every edited JS/TS file reports changed imports",
			);
		},
	);
});
