/**
 * #6418: `lens_diagnostics` mode=full aggregates the auxiliary exclusion
 * notice over the files in the requested report scope. A directory scope walks
 * past the requested directory, so a file outside it must not erase the
 * switched-off notice for a file inside it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearWidgetState } from "../../clients/widget-state.js";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";

describe("lens_diagnostics mode=full exclusion notice within requested scope (#6418)", () => {
	let tmp: string;
	let pkg: string;
	let inside: string;
	let outside: string;

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6418-scope-").tmpDir);
		pkg = path.join(tmp, "pkg");
		fs.mkdirSync(pkg);
		inside = path.join(pkg, "inside.ts");
		outside = path.join(tmp, "outside.ts");
		fs.writeFileSync(inside, "export const a = 1;\n");
		fs.writeFileSync(outside, "export const b = 1;\n");
	});

	afterEach(() => {
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	it("names an auxiliary switched off inside the requested directory when an outside file has it on", async () => {
		const runWorkspaceDiagnostics = vi.fn(
			async (
				_cwd: string,
				options?: {
					excludeServerIdsForFile?: (
						filePath: string,
					) => ReadonlySet<string> | undefined;
				},
			) => {
				options?.excludeServerIdsForFile?.(inside);
				options?.excludeServerIdsForFile?.(outside);
				return [
					{ filePath: inside, diagnostics: [], count: 0 },
					{ filePath: outside, diagnostics: [], count: 0 },
				];
			},
		);
		const service = makeLspServiceDouble({ runWorkspaceDiagnostics });
		const tool = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			(name, filePath) =>
				name === "no-ast-grep" &&
				filePath !== undefined &&
				filePath.startsWith(pkg + path.sep)
					? true
					: undefined,
		);
		const result = (await tool.execute(
			"1",
			{ mode: "full", paths: [pkg] },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		)) as { content: Array<{ text: string }> };
		const text = result.content.map((c) => c.text).join("\n");
		expect(text).toContain("Switched off, not run (auxiliary LSP): ast-grep.");
	});

	it("names an auxiliary switched off for one in-scope file in a mixed directory", async () => {
		const runWorkspaceDiagnostics = vi.fn(
			async (
				_cwd: string,
				options?: {
					excludeServerIdsForFile?: (
						filePath: string,
					) => ReadonlySet<string> | undefined;
				},
			) => {
				options?.excludeServerIdsForFile?.(inside);
				options?.excludeServerIdsForFile?.(outside);
				return [
					{ filePath: inside, diagnostics: [], count: 0 },
					{ filePath: outside, diagnostics: [], count: 0 },
				];
			},
		);
		const service = makeLspServiceDouble({ runWorkspaceDiagnostics });
		const tool = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			(name, filePath) =>
				name === "no-ast-grep" &&
				filePath !== undefined &&
				filePath.startsWith(pkg + path.sep)
					? true
					: undefined,
		);
		const result = (await tool.execute(
			"1",
			{ mode: "full", paths: [tmp] },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		)) as { content: Array<{ text: string }> };
		const text = result.content.map((c) => c.text).join("\n");
		expect(text).toContain("Switched off, not run (auxiliary LSP): ast-grep.");
	});
});
