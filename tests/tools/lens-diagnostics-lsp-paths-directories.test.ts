/**
 * #3965: the registered `lens_diagnostics` tool documents `paths` as "Files
 * or directories to filter", but on the `source=lsp` route a directory entry
 * reached the per-file collector verbatim — `collectFileDiagnosticResult`
 * rejected it with "not a file" and counted one `failed` outcome, silently
 * dropping the directory's whole subtree (1 "file" checked, 0 findings).
 *
 * These cases drive the production entry (`createLensDiagnosticsTool`, the
 * factory behind both `lens_diagnostics` and `pilens_diagnostics`) on a real
 * on-disk tree. Only the external language-server process is doubled
 * (`makeLspServiceDouble`): the bounded walk, the exclusion rules, the
 * outcome tally, and the widget store are real.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import {
	normalizeMapKey,
	toDisplayPath,
	toPosix,
} from "../../clients/path-utils.js";
import { withPlatform } from "../support/platform-stub.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { RUNTIME_CONFIG } from "../../clients/runtime-config.js";

type ToolResult = {
	isError?: boolean;
	content: { type: string; text: string }[];
	details: {
		mode?: string;
		filesChecked?: number;
		capped?: boolean;
		outcomes?: { file: string; outcome: string }[];
		outcomeCounts?: Record<string, number>;
		directoriesWithoutFiles?: string[];
	};
};

function text(result: ToolResult): string {
	return result.content.map((part) => part.text).join("\n");
}

function makeService(findingFiles: string[]) {
	const findings = new Set(findingFiles.map((file) => path.resolve(file)));
	const findingsFor = (file: string) =>
		findings.has(path.resolve(file))
			? [
					{
						severity: 1 as const,
						message: `finding in ${path.basename(file)}`,
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 1 },
						},
						source: "ts",
						serverId: "typescript",
					},
				]
			: [];
	return makeLspServiceDouble({
		// #5258: a clean needs an answer, so each touch answers with the
		// file's own findings; the `getDiagnostics` fallback a touch that
		// resolves no client falls through to is an unconfirmed read.
		touchFile: vi.fn(async (file: string) => ({
			diags: findingsFor(file),
			confirmation: "confirmed" as const,
		})),
		getDiagnostics: vi.fn(async (file: string) => findingsFor(file)),
		getDiagnosticsHealth: vi.fn(() => undefined),
		getCapabilitySnapshots: vi.fn(async () => []),
	});
}

async function runTool(
	service: unknown,
	ws: string,
	params: Record<string, unknown>,
): Promise<ToolResult> {
	const tool = createLensDiagnosticsTool(
		{ readCache: vi.fn(() => undefined) } as any,
		() => ws,
		() => service as any,
	);
	return (await tool.execute("3965", params, undefined, null, {
		cwd: ws,
	})) as unknown as ToolResult;
}

/** Files the batch actually checked, in result order. */
function checkedFiles(result: ToolResult): string[] {
	return (result.details.outcomes ?? []).map((entry) => entry.file);
}

/** Files whose outcome was a real finding. */
function findingFiles(result: ToolResult): string[] {
	return (result.details.outcomes ?? [])
		.filter((entry) => entry.outcome === "findings")
		.map((entry) => entry.file)
		.sort();
}

function writeFindingFiles(ws: string, relativePaths: string[]): string[] {
	return relativePaths.map((relative) => {
		const file = path.join(ws, relative);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "const value: number = 'bad';\n");
		return file;
	});
}

describe("lens_diagnostics source=lsp paths directories (#3965)", () => {
	beforeEach(() => {
		resetDegradationLedger();
	});

	it("expands a directory entry into its eligible files, nested directories included", async () => {
		const env = setupTestEnvironment("pi-lens-3965-dir-");
		const ws = env.tmpDir;
		try {
			const [bad, nestedBad] = writeFindingFiles(ws, [
				"src/bad.ts",
				"src/nested/deep/also-bad.ts",
			]);
			const [sibling] = writeFindingFiles(ws, ["outside.ts"]);
			fs.writeFileSync(path.join(ws, "src", "clean.ts"), "export {};\n");
			const service = makeService([bad, nestedBad, sibling]);

			const result = await runTool(service, ws, {
				source: "lsp",
				mode: "full",
				paths: [path.join(ws, "src")],
				severity: "all",
			});

			expect(result.isError).toBeFalsy();
			expect(result.details.mode).toBe("batch");
			expect(result.details.filesChecked).toBe(3);
			expect(result.details.outcomeCounts?.failed).toBe(0);
			expect(findingFiles(result)).toEqual(
				[toPosix(bad), toPosix(nestedBad)].sort(),
			);
			// A sibling outside the requested directory is not scanned.
			expect(checkedFiles(result).map(toPosix)).not.toContain(toPosix(sibling));
			// The pre-fix under-scan: the directory itself was "checked" and
			// rejected, and its subtree was never reached.
			expect(text(result)).not.toContain("not a file");
			// A full expansion is not a truncation: no cap record.
			expect(
				getDegradationSummary().find(
					(group) => group.kind === "lsp-diagnostics-paths-cap",
				),
			).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	it("covers a mix of explicit files and directories", async () => {
		const env = setupTestEnvironment("pi-lens-3965-mix-");
		const ws = env.tmpDir;
		try {
			const [outside, inDir] = writeFindingFiles(ws, [
				"outside.ts",
				"src/in-dir.ts",
			]);
			const service = makeService([outside, inDir]);

			const result = await runTool(service, ws, {
				source: "lsp",
				paths: [outside, path.join(ws, "src")],
				severity: "all",
			});

			expect(result.details.filesChecked).toBe(2);
			expect(result.details.outcomeCounts?.failed).toBe(0);
			expect(findingFiles(result)).toEqual(
				[toPosix(inDir), toPosix(outside)].sort(),
			);
		} finally {
			env.cleanup();
		}
	});

	it("honors the exclusion rules: a node_modules subtree is never expanded", async () => {
		const env = setupTestEnvironment("pi-lens-3965-excluded-");
		const ws = env.tmpDir;
		try {
			const [app] = writeFindingFiles(ws, ["app/bad.ts"]);
			const [vendored] = writeFindingFiles(ws, ["node_modules/pkg/bad.ts"]);
			const service = makeService([app, vendored]);

			const result = await runTool(service, ws, {
				source: "lsp",
				paths: [ws],
				severity: "all",
			});

			expect(result.details.outcomeCounts?.failed).toBe(0);
			expect(checkedFiles(result).map(toPosix)).toEqual([toPosix(app)]);
			expect(checkedFiles(result).map(toPosix)).not.toContain(
				toPosix(vendored),
			);

			// Naming the excluded directory ITSELF is the owner's existing rule —
			// the walker never ignore-tests its own root, the same "an explicitly
			// named entry is meant" semantics the scalar `path` route has — so the
			// expansion inherits it instead of re-deriving an exclusion rule here.
			const namedRoot = await runTool(service, ws, {
				source: "lsp",
				paths: [path.join(ws, "node_modules", "pkg")],
				severity: "all",
			});
			expect(checkedFiles(namedRoot).map(toPosix)).toEqual([toPosix(vendored)]);
		} finally {
			env.cleanup();
		}
	});

	it("reports a directory with no eligible file as an empty result, not a failure", async () => {
		const env = setupTestEnvironment("pi-lens-3965-empty-");
		const ws = env.tmpDir;
		try {
			const empty = path.join(ws, "empty");
			fs.mkdirSync(empty);
			const service = makeService([]);

			const result = await runTool(service, ws, {
				source: "lsp",
				paths: [empty],
				severity: "all",
			});

			expect(result.isError).toBeFalsy();
			expect(result.details.filesChecked).toBe(0);
			expect(result.details.outcomes).toBeUndefined();
			expect(text(result)).toContain(
				`No supported source files found in: ${empty}`,
			);
			expect(text(result)).not.toContain("not a file");

			// The list rendering is bounded: at most five directories are named.
			const manyEmpty = Array.from({ length: 6 }, (_, index) => {
				const directory = path.join(ws, `empty-${index}`);
				fs.mkdirSync(directory);
				return directory;
			});
			const bounded = await runTool(service, ws, {
				source: "lsp",
				paths: manyEmpty,
				severity: "all",
			});
			expect(bounded.details.filesChecked).toBe(0);
			expect(bounded.details.directoriesWithoutFiles).toHaveLength(5);
			expect(text(bounded)).toContain("(+1 more)");
		} finally {
			env.cleanup();
		}
	});

	it("keeps a nonexistent entry a failure", async () => {
		const env = setupTestEnvironment("pi-lens-3965-missing-");
		const ws = env.tmpDir;
		try {
			const missing = path.join(ws, "gone.ts");
			const service = makeService([]);

			await withPlatform("win32", async () => {
				const result = await runTool(service, ws, {
					source: "lsp",
					paths: [missing],
					severity: "all",
				});

				expect(result.details.filesChecked).toBe(1);
				expect(result.details.outcomeCounts?.failed).toBe(1);
				expect(text(result)).toContain(
					`${toDisplayPath(missing)}: path not found`,
				);
			});
		} finally {
			env.cleanup();
		}
	});

	it("caps a directory expansion at the walker's file bound and discloses it", async () => {
		const env = setupTestEnvironment("pi-lens-3965-cap-");
		const ws = env.tmpDir;
		try {
			const big = path.join(ws, "big");
			fs.mkdirSync(big);
			const files: string[] = [];
			for (let i = 0; i < 105; i += 1) {
				const file = path.join(big, `f${String(i).padStart(3, "0")}.ts`);
				fs.writeFileSync(file, "const value: number = 'bad';\n");
				files.push(file);
			}
			const service = makeService(files);

			const result = await runTool(service, ws, {
				source: "lsp",
				paths: [big],
				severity: "all",
			});

			expect(result.details.filesChecked).toBe(100);
			expect(result.details.capped).toBe(true);
			expect(findingFiles(result)).toHaveLength(100);
			expect(text(result)).toContain("(capped at 100)");
			// The bounded record that makes the truncation observable off-surface,
			// once per workspace (the real ledger, read back).
			expect(
				getDegradationSummary().find(
					(group) => group.kind === "lsp-diagnostics-paths-cap",
				)?.count,
			).toBe(1);
		} finally {
			env.cleanup();
		}
	});

	it("shares the file bound across explicit files and directories", async () => {
		const env = setupTestEnvironment("pi-lens-3965-budget-");
		const ws = env.tmpDir;
		try {
			// 99 explicit entries + 1 directory entry = the 100-entry cap; the
			// directory's two files can only contribute one, and that truncation
			// must be disclosed rather than silently dropped.
			const explicit: string[] = [];
			for (let i = 0; i < 99; i += 1) {
				const file = path.join(
					ws,
					"explicit",
					`e${String(i).padStart(3, "0")}.ts`,
				);
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, "export {};\n");
				explicit.push(file);
			}
			const dir = path.join(ws, "tail");
			fs.mkdirSync(dir);
			fs.writeFileSync(path.join(dir, "a.ts"), "export {};\n");
			fs.writeFileSync(path.join(dir, "b.ts"), "export {};\n");
			const service = makeService([]);

			const result = await runTool(service, ws, {
				source: "lsp",
				paths: [...explicit, dir],
				severity: "all",
			});

			expect(result.details.filesChecked).toBe(100);
			expect(result.details.capped).toBe(true);
			expect(
				checkedFiles(result)
					.map(toPosix)
					.filter((file) => file.startsWith(toPosix(dir))),
			).toHaveLength(1);
			expect(text(result)).toContain("(capped at 100)");
		} finally {
			env.cleanup();
		}
	});

	it("returns the same finding set for the scalar path route and a one-element paths list", async () => {
		const env = setupTestEnvironment("pi-lens-3965-parity-");
		const ws = env.tmpDir;
		try {
			const [bad, nestedBad] = writeFindingFiles(ws, [
				"src/bad.ts",
				"src/nested/also-bad.ts",
			]);
			fs.writeFileSync(path.join(ws, "src", "clean.ts"), "export {};\n");
			const service = makeService([bad, nestedBad]);

			const viaPaths = await runTool(service, ws, {
				source: "lsp",
				paths: [path.join(ws, "src")],
				severity: "all",
			});
			const viaScalarPath = await runTool(service, ws, {
				source: "lsp",
				path: path.join(ws, "src"),
				severity: "all",
			});

			expect(checkedFiles(viaPaths).sort()).toEqual(
				checkedFiles(viaScalarPath).sort(),
			);
			expect(findingFiles(viaPaths)).toEqual(findingFiles(viaScalarPath));
		} finally {
			env.cleanup();
		}
	});

	it("hands the raw scan path to the server while recording its normalized map key", async () => {
		const env = setupTestEnvironment("pi-lens-3965-raw-scan-");
		const ws = env.tmpDir;
		try {
			// POSIX permits a backslash in a filename; Windows uses the native
			// separator, so the raw scan path differs from the normalized key there
			// too.
			const name = path.sep === "\\" ? "raw-scan.ts" : "odd\\raw-scan.ts";
			const dir = path.join(ws, "src");
			const file = path.join(dir, name);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(file, "const value: number = 'bad';\n");
			const touched: string[] = [];
			const touchFile = vi.fn(async (filePath: string) => {
				touched.push(filePath);
				return {
					diags: [
						{
							severity: 1 as const,
							message: "finding in raw scan",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 1 },
							},
							source: "ts",
							serverId: "typescript",
						},
					],
					confirmation: "confirmed" as const,
				};
			});
			const service = makeLspServiceDouble({
				touchFile,
				getDiagnostics: vi.fn(async () => []),
				getDiagnosticsHealth: vi.fn(() => undefined),
				getCapabilitySnapshots: vi.fn(async () => []),
			});
			await withPlatform("win32", async () => {
				const result = await runTool(service, ws, {
					source: "lsp",
					paths: [dir],
					severity: "all",
				});
				expect(result.details.outcomeCounts?.failed).toBe(0);
				expect(touched).toEqual([file]);
				expect(findingFiles(result)).toEqual([normalizeMapKey(file)]);
			});
		} finally {
			env.cleanup();
		}
	});

	it("renders a batch too-large outcome under its native display path and normalized record key", async () => {
		const env = setupTestEnvironment("pi-lens-3965-batch-too-large-");
		const ws = env.tmpDir;
		try {
			const name = path.sep === "\\" ? "huge.ts" : "odd\\huge.ts";
			const dir = path.join(ws, "src");
			const file = path.join(dir, name);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				file,
				`${"x".repeat(RUNTIME_CONFIG.pipeline.lspMaxFileBytes + 1)}\n`,
			);
			const service = makeService([]);
			const tooLargeLine = (result: ToolResult) =>
				text(result)
					.split("\n")
					.find((line) =>
						line.includes(": file too large for LSP diagnostics"),
					);
			await withPlatform("win32", async () => {
				const result = await runTool(service, ws, {
					source: "lsp",
					paths: [dir],
					severity: "all",
				});
				expect(result.details.outcomeCounts?.too_large).toBe(1);
				expect(result.details.outcomes).toEqual([
					expect.objectContaining({
						file: normalizeMapKey(file),
						outcome: "too_large",
					}),
				]);
				const line = tooLargeLine(result);
				expect(line).toContain(
					`${toDisplayPath(normalizeMapKey(file))}: file too large for LSP diagnostics`,
				);
				expect(line).not.toContain("/");
			});
			// The render source stays the normalized record key on the host
			// platform too, so reverting that key to the raw scan path reds here.
			const hostResult = await runTool(service, ws, {
				source: "lsp",
				paths: [dir],
				severity: "all",
			});
			expect(tooLargeLine(hostResult)).toContain(
				`${toDisplayPath(normalizeMapKey(file))}: file too large for LSP diagnostics`,
			);
		} finally {
			env.cleanup();
		}
	});

	it("records a scalar directory too-large outcome under its normalized POSIX key", async () => {
		const env = setupTestEnvironment("pi-lens-3965-dir-too-large-");
		const ws = env.tmpDir;
		try {
			const name = path.sep === "\\" ? "huge.ts" : "odd\\huge.ts";
			const dir = path.join(ws, "src");
			const file = path.join(dir, name);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				file,
				`${"x".repeat(RUNTIME_CONFIG.pipeline.lspMaxFileBytes + 1)}\n`,
			);
			const service = makeService([]);
			await withPlatform("win32", async () => {
				const result = await runTool(service, ws, {
					source: "lsp",
					path: dir,
					severity: "all",
				});
				expect(result.details.outcomeCounts?.too_large).toBe(1);
				expect(result.details.outcomes).toEqual([
					expect.objectContaining({
						file: normalizeMapKey(file),
						outcome: "too_large",
					}),
				]);
				expect(text(result)).toContain(
					`${toDisplayPath(path.relative(normalizeMapKey(dir), normalizeMapKey(file)))}: file too large for LSP diagnostics`,
				);
			});
		} finally {
			env.cleanup();
		}
	});

	it("drops a directory file already named explicitly when the spellings differ", async () => {
		const env = setupTestEnvironment("pi-lens-3965-key-overlap-");
		const ws = env.tmpDir;
		try {
			const name = path.sep === "\\" ? "dup.ts" : "odd\\dup.ts";
			const dir = path.join(ws, "src");
			const file = path.join(dir, name);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(file, "const value: number = 'bad';\n");
			const service = makeService([file]);
			await withPlatform("win32", async () => {
				const result = await runTool(service, ws, {
					source: "lsp",
					paths: [dir, file],
					severity: "all",
				});
				expect(result.details.filesChecked).toBe(1);
			});
		} finally {
			env.cleanup();
		}
	});

	it("keeps explicit duplicate entries and checks an overlapping file once", async () => {
		const env = setupTestEnvironment("pi-lens-3965-overlap-");
		const ws = env.tmpDir;
		try {
			const [bad] = writeFindingFiles(ws, ["src/bad.ts"]);
			fs.writeFileSync(path.join(ws, "src", "clean.ts"), "export {};\n");
			const service = makeService([bad]);

			const duplicates = await runTool(service, ws, {
				source: "lsp",
				paths: [bad, bad],
				severity: "all",
			});
			expect(duplicates.details.filesChecked).toBe(2);

			const overlap = await runTool(service, ws, {
				source: "lsp",
				paths: [path.join(ws, "src"), bad],
				severity: "all",
			});
			expect(overlap.details.filesChecked).toBe(2);
			expect(overlap.details.outcomeCounts?.failed).toBe(0);
			expect(
				checkedFiles(overlap)
					.map(toPosix)
					.filter((file) => file === toPosix(bad)),
			).toHaveLength(1);
			expect(findingFiles(overlap)).toEqual([toPosix(bad)]);
		} finally {
			env.cleanup();
		}
	});

	it("expands a directory through the non-TypeScript family's extensions", async () => {
		const env = setupTestEnvironment("pi-lens-3965-python-");
		const ws = env.tmpDir;
		try {
			const py = path.join(ws, "py", "mod.py");
			fs.mkdirSync(path.dirname(py), { recursive: true });
			fs.writeFileSync(py, "x: int = 'bad'\n");
			const service = makeService([py]);

			const result = await runTool(service, ws, {
				source: "lsp",
				paths: [path.join(ws, "py")],
				severity: "all",
			});

			expect(result.details.filesChecked).toBe(1);
			expect(findingFiles(result)).toEqual([toPosix(py)]);
		} finally {
			env.cleanup();
		}
	});

	// #3965 round 2, F1: a directory that yielded no eligible file was named only
	// when EVERY entry was empty; in a mixed request it vanished ("Files
	// checked: 1" with no mention of it), the clean-by-omission shape the issue
	// forbids. Recurrence this guards: `paths:[src, empty]` reading as "checked
	// what I asked".
	it("names a directory with no eligible file in a mixed request, bounded", async () => {
		const env = setupTestEnvironment("pi-lens-3965-mixed-empty-");
		const ws = env.tmpDir;
		try {
			const [bad] = writeFindingFiles(ws, ["src/bad.ts"]);
			const empty = path.join(ws, "empty");
			fs.mkdirSync(empty);
			const service = makeService([bad]);

			const result = await runTool(service, ws, {
				source: "lsp",
				paths: [path.join(ws, "src"), empty],
				severity: "all",
			});

			expect(result.details.filesChecked).toBe(1);
			expect(result.details.directoriesWithoutFiles).toEqual([toPosix(empty)]);
			expect(text(result)).toContain(
				`No supported source files found in: ${empty}`,
			);
			expect(findingFiles(result)).toEqual([toPosix(bad)]);

			// Bounded: five named, the rest counted, one line.
			const manyEmpty = Array.from({ length: 6 }, (_, index) => {
				const directory = path.join(ws, `empty-${index}`);
				fs.mkdirSync(directory);
				return directory;
			});
			const bounded = await runTool(service, ws, {
				source: "lsp",
				paths: [bad, ...manyEmpty],
				severity: "all",
			});
			expect(bounded.details.directoriesWithoutFiles).toHaveLength(5);
			expect(text(bounded)).toContain("(+1 more)");
			expect(
				text(bounded)
					.split("\n")
					.filter((line) => line.includes("No supported source files")),
			).toHaveLength(1);

			// A fully clean mixed request does not hide the empty entry behind
			// "No diagnostics found.".
			const cleanFile = path.join(ws, "clean.ts");
			fs.writeFileSync(cleanFile, "export {};\n");
			const cleanMixed = await runTool(makeService([]), ws, {
				source: "lsp",
				paths: [cleanFile, empty],
				severity: "all",
			});
			expect(text(cleanMixed)).toContain(
				`No supported source files found in: ${empty}`,
			);
		} finally {
			env.cleanup();
		}
	});

	// F1 corollary: only a directory with NO eligible file is "without files".
	// One that was fully covered by an earlier entry, or that the shared budget
	// could not take, held files — naming it "no supported source files" would
	// be a false statement. Recurrence: a zero-budget or already-seen directory
	// rendered as empty once F1 started surfacing the list.
	it("does not call a covered or budget-starved directory empty", async () => {
		const env = setupTestEnvironment("pi-lens-3965-notempty-");
		const ws = env.tmpDir;
		try {
			writeFindingFiles(ws, ["a/one.ts", "a/sub/two.ts"]);
			const service = makeService([]);

			const nested = await runTool(service, ws, {
				source: "lsp",
				paths: [path.join(ws, "a"), path.join(ws, "a", "sub")],
				severity: "all",
			});
			expect(nested.details.filesChecked).toBe(2);
			expect(nested.details.directoriesWithoutFiles).toBeUndefined();
			expect(text(nested)).not.toContain("No supported source files");

			const full = path.join(ws, "full");
			fs.mkdirSync(full);
			for (let i = 0; i < 100; i += 1) {
				fs.writeFileSync(path.join(full, `f${i}.ts`), "export {};\n");
			}
			writeFindingFiles(ws, ["starved/s.ts"]);
			const starved = await runTool(service, ws, {
				source: "lsp",
				paths: [full, path.join(ws, "starved")],
				severity: "all",
			});
			expect(starved.details.filesChecked).toBe(100);
			expect(starved.details.capped).toBe(true);
			expect(starved.details.directoriesWithoutFiles).toBeUndefined();
			expect(text(starved)).not.toContain("No supported source files");
		} finally {
			env.cleanup();
		}
	});

	// F2: the file budget was spent before overlap dedupe, so a directory whose
	// files were already covered truncated early and printed "capped at 100"
	// beside a count below 100 (and wrote a ledger row for a scan that left
	// nothing unchecked). Recurrence: `[P/a, P]` under-checking P and
	// `[A80, A80]` reported capped.
	it("dedupes overlapping and duplicate directory entries before spending the file budget", async () => {
		const env = setupTestEnvironment("pi-lens-3965-dedupe-");
		const ws = env.tmpDir;
		try {
			const p = path.join(ws, "p");
			for (const sub of ["a", "z"]) {
				fs.mkdirSync(path.join(p, sub), { recursive: true });
				for (let i = 0; i < 60; i += 1) {
					fs.writeFileSync(
						path.join(p, sub, `f${String(i).padStart(2, "0")}.ts`),
						"export {};\n",
					);
				}
			}
			const service = makeService([]);

			const alone = await runTool(service, ws, {
				source: "lsp",
				paths: [p],
				severity: "all",
			});
			const overlapping = await runTool(service, ws, {
				source: "lsp",
				paths: [path.join(p, "a"), p],
				severity: "all",
			});
			expect(alone.details.filesChecked).toBe(100);
			expect(overlapping.details.filesChecked).toBe(100);
			expect(overlapping.details.capped).toBe(true);
			expect(new Set(checkedFiles(overlapping)).size).toBe(100);

			resetDegradationLedger();
			const a80 = path.join(ws, "a80");
			fs.mkdirSync(a80);
			for (let i = 0; i < 80; i += 1) {
				fs.writeFileSync(path.join(a80, `f${i}.ts`), "export {};\n");
			}
			const duplicate = await runTool(service, ws, {
				source: "lsp",
				paths: [a80, a80],
				severity: "all",
			});
			expect(duplicate.details.filesChecked).toBe(80);
			expect(duplicate.details.capped).toBeUndefined();
			expect(text(duplicate)).not.toContain("capped at");
			expect(
				getDegradationSummary().find(
					(group) => group.kind === "lsp-diagnostics-paths-cap",
				),
			).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	// F3: `capped` is a strict ">" boundary. Recurrence: the mutant `>` -> `>=`
	// survived every test, so a directory holding exactly MAX_FILES eligible files
	// would have been reported as truncated with a spurious ledger row.
	it("treats a directory of exactly the file bound as complete, not capped", async () => {
		const env = setupTestEnvironment("pi-lens-3965-boundary-");
		const ws = env.tmpDir;
		try {
			const exact = path.join(ws, "exact");
			fs.mkdirSync(exact);
			for (let i = 0; i < 100; i += 1) {
				fs.writeFileSync(
					path.join(exact, `f${String(i).padStart(3, "0")}.ts`),
					"export {};\n",
				);
			}
			const service = makeService([]);

			const result = await runTool(service, ws, {
				source: "lsp",
				paths: [exact],
				severity: "all",
			});

			expect(result.details.filesChecked).toBe(100);
			expect(result.details.capped).toBeUndefined();
			expect(text(result)).not.toContain("capped at");
			expect(
				getDegradationSummary().find(
					(group) => group.kind === "lsp-diagnostics-paths-cap",
				),
			).toBeUndefined();

			// One more eligible file flips it to capped.
			fs.writeFileSync(path.join(exact, "f100.ts"), "export {};\n");
			const over = await runTool(service, ws, {
				source: "lsp",
				paths: [exact],
				severity: "all",
			});
			expect(over.details.filesChecked).toBe(100);
			expect(over.details.capped).toBe(true);
		} finally {
			env.cleanup();
		}
	});
});
