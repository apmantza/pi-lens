// mutation-lane: exclude
/**
 * module_report / read_symbol MCP smoke (#245, #256).
 *
 * Drives the real stdio JSON-RPC transport against a tiny synthetic TS project so
 * the review-graph lookup is instant (targeting the whole repo would be heavier).
 * module_report is read-only — it never builds a graph and never calls an LSP
 * server (#256), so `semantic.source` is always "none" here. Live-LSP enrichment
 * is re-homed to #236 (LSP writes graph edges); its module lives on at
 * clients/module-report-lsp.ts.
 *
 * Requires `npm run build` first (resolves mcp/server.js next to its source).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	buildOrUpdateGraph,
	flushReviewGraphPersistsForExitForTests,
} from "../../clients/review-graph/builder.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import { McpHarness } from "./harness.js";
import { createModuleReportTool } from "../../tools/module-report.js";
import { stripContractFooter } from "../../tools/render-compact.js";

interface ModuleReportShape {
	available: boolean;
	semantic: { source: string; references: boolean; implementations: boolean };
	api: Array<{ name: string }>;
}

function textOf(res: Record<string, unknown>): string {
	return (res.result as { content: { text: string }[] }).content[0].text;
}

function parseReport(res: Record<string, unknown>): ModuleReportShape {
	return JSON.parse(stripContractFooter(textOf(res))) as ModuleReportShape;
}

function makeTinyProject(prefix: string): string {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	writeFileSync(
		path.join(dir, "tsconfig.json"),
		JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
	);
	writeFileSync(
		path.join(dir, "a.ts"),
		[
			"export function foo(): number {",
			"  return 1;",
			"}",
			"",
			"export function useFoo(): number {",
			"  return foo() + foo();",
			"}",
			"",
		].join("\n"),
	);
	return dir;
}

// #5137 (verify r1 F3, F7): MCP keeps the graph-age advisory on the text cell,
// and its maxRefsPerSymbol promotion reaches the MCP handler. The review graph is
// seeded one hour in the past and persisted under a pinned data dir, so the server
// process reads an old builtAt and a warm graph. Recurrence: the age line vanished
// from the MCP text cell with no test to red it, and the MCP argument was dropped
// with no MCP test to red it.
describe("pilens_module_report on an old, warm review graph (#5137)", () => {
	let projectDir: string;
	let dataRoot: string;
	let harness: McpHarness;
	let previousDataDir: string | undefined;

	beforeAll(async () => {
		projectDir = makeTinyProject("pi-lens-modreport-age-");
		dataRoot = mkdtempSync(path.join(tmpdir(), "pi-lens-modreport-age-data-"));
		previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = dataRoot;
		try {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() - 60 * 60_000);
			await buildOrUpdateGraph(projectDir, [], new FactStore());
			vi.useRealTimers();
			flushReviewGraphPersistsForExitForTests();
		} finally {
			vi.useRealTimers();
		}
		harness = new McpHarness({
			cwd: projectDir,
			env: { PILENS_DATA_DIR: dataRoot },
		});
		await harness.request(1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "modreport-age", version: "0" },
		});
		harness.notify("notifications/initialized");
	});

	afterAll(() => {
		harness.dispose();
		if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = previousDataDir;
		for (const dir of [projectDir, dataRoot]) {
			try {
				rmSync(dir, {
					recursive: true,
					force: true,
					maxRetries: 5,
					retryDelay: 200,
				});
			} catch {
				// OS reclaims the temp dir eventually.
			}
		}
	});

	it("appends the graph-age line to the default text cell", async () => {
		const res = await harness.request(20, "tools/call", {
			name: "pilens_module_report",
			arguments: { path: path.join(projectDir, "a.ts") },
		});
		expect(textOf(res)).toContain(
			"Review graph last updated 1h ago. Run pilens_analyze on a changed source file to refresh the review graph.",
		);
	}, 30_000);

	// Recurrence: the MCP handler resolved the preset without `maxRefsPerSymbol`,
	// so the promotion lived only on the pi tool and no MCP test reached it (verify
	// r1 F7: dropping the MCP argument survived 205 tests). The cx: metric needs the
	// warm graph seeded above; a cold cache prints no metric in either projection.
	it("pilens_module_report maxRefsPerSymbol promotes to the full projection and keeps the format", async () => {
		const file = path.join(projectDir, "a.ts");
		const text = textOf(
			await harness.request(21, "tools/call", {
				name: "pilens_module_report",
				arguments: { path: file, maxRefsPerSymbol: 3 },
			}),
		);
		// The default format is text, and the promoted cell carries the cx: metric
		// that the summary projection omits.
		expect(text).toContain("API:");
		expect(text).toContain("cx:");
		const json = textOf(
			await harness.request(22, "tools/call", {
				name: "pilens_module_report",
				arguments: { path: file, maxRefsPerSymbol: 3, view: "summary-json" },
			}),
		);
		// The promotion keeps the requested JSON format and the full fields.
		const parsed = JSON.parse(
			json.slice(json.indexOf("{"), json.lastIndexOf("}") + 1),
		) as { api: Array<{ complexity?: unknown }> };
		expect(parsed.api.some((entry) => entry.complexity !== undefined)).toBe(
			true,
		);
	}, 30_000);

	it("names the MCP refresh in a report's own notes (#4835)", async () => {
		const file = path.join(projectDir, "b.ts");
		writeFileSync(file, "export const b = 1;\n");
		for (const [id, name, args] of [
			[23, "pilens_module_report", { path: file }],
			[24, "pilens_project_report", {}],
		] as const)
			expect(
				textOf(
					await harness.request(id, "tools/call", { name, arguments: args }),
				),
			).toMatch(/(was last built\)|miss recent edits)\. Run pilens_analyze/);
	}, 30_000);
});

describe("module_report + read_symbol over MCP (tiny project)", () => {
	let projectDir: string;
	let harness: McpHarness;

	beforeAll(async () => {
		projectDir = makeTinyProject("pi-lens-modreport-mcp-");
		harness = new McpHarness({ cwd: projectDir });
		const init = await harness.request(1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "modreport-smoke", version: "0" },
		});
		expect((init.result as { protocolVersion: string }).protocolVersion).toBe(
			"2025-06-18",
		);
		harness.notify("notifications/initialized");
	});

	afterAll(() => {
		harness.dispose();
		try {
			rmSync(projectDir, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 200,
			});
		} catch {
			// OS reclaims the temp dir eventually.
		}
	});

	it("answers pilens_module_report with a navigable report (read-only, source none)", async () => {
		const res = await harness.request(10, "tools/call", {
			name: "pilens_module_report",
			arguments: { path: path.join(projectDir, "a.ts"), view: "full-json" },
		});
		const report = parseReport(res);
		expect(report.available).toBe(true);
		expect(report.api.some((e) => e.name === "foo")).toBe(true);
		// Read path never calls LSP → always "none".
		expect(report.semantic.source).toBe("none");
	}, 30_000);

	// #5372 review r1 F2: the `json` alias reached the MCP handler with no MCP
	// cell behind it, so a handler that ignored the alias survived 43 tests
	// (mutation M6). Recurrence: an adapter-side view branch with no test.
	it("answers pilens_module_report with the JSON cell for the json alias (#5372)", async () => {
		const res = await harness.request(18, "tools/call", {
			name: "pilens_module_report",
			arguments: { path: path.join(projectDir, "a.ts"), view: "json" },
		});
		// The alias serves the parseable JSON document, not the text cell:
		// parseReport throws on the text cell's non-JSON payload.
		const report = parseReport(res);
		expect(report.available).toBe(true);
		expect(report.api.some((e) => e.name === "foo")).toBe(true);
	}, 30_000);

	it("MCP default text matches pi byte for byte (no JSON fence)", async () => {
		const res = await harness.request(15, "tools/call", {
			name: "pilens_module_report",
			arguments: { path: path.join(projectDir, "a.ts") },
		});
		const mcpText = textOf(res);
		expect(mcpText).not.toContain("```json");
		// The stdio harness appends a `result ok` + usage trailer to every tool
		// payload; strip it so the comparison is payload to payload.
		const trailerAt = mcpText.indexOf("\n\nresult ok");
		const mcpPayload = trailerAt >= 0 ? mcpText.slice(0, trailerAt) : mcpText;
		const tool = createModuleReportTool(() => projectDir);
		const result = await tool.execute(
			"mcp-parity",
			{ path: path.join(projectDir, "a.ts") },
			undefined,
			null,
			{ cwd: projectDir },
		);
		expect(result.isError).toBeFalsy();
		expect(String(result.content[0]?.text)).toBe(mcpPayload);
	}, 30_000);
	it("answers pilens_read_symbol with the verbatim body", async () => {
		const res = await harness.request(11, "tools/call", {
			name: "pilens_read_symbol",
			arguments: { path: path.join(projectDir, "a.ts"), symbol: "foo" },
		});
		expect((res.result as { isError?: boolean }).isError).toBeFalsy();
		const text = textOf(res);
		expect(text).toContain("export function foo");
		expect(text).toContain("return 1;");
	}, 30_000);

	it("embeds did-you-mean suggestions on a near-miss (#523)", async () => {
		const res = await harness.request(12, "tools/call", {
			name: "pilens_read_symbol",
			arguments: { path: path.join(projectDir, "a.ts"), symbol: "fooo" },
		});
		expect((res.result as { isError?: boolean }).isError).toBe(true);
		expect(textOf(res)).toContain("foo");
	}, 30_000);

	// #5138 F2. Recurrence: the MCP handler ignored `result.error`, so a kind
	// mismatch answered `Symbol "foo" not found` (the symbol exists) and an
	// unreadable file read as a miss, where the pi tool names the condition.
	it("pilens_read_symbol names a kind mismatch and an unreadable file instead of 'not found' (#5138)", async () => {
		const mismatch = await harness.request(16, "tools/call", {
			name: "pilens_read_symbol",
			arguments: {
				path: path.join(projectDir, "a.ts"),
				symbol: "foo",
				kind: "class",
			},
		});
		expect((mismatch.result as { isError?: boolean }).isError).toBe(true);
		expect(textOf(mismatch)).toContain("Could not inspect a.ts:");
		expect(textOf(mismatch)).toContain('Kind "class" does not match "foo"');
		expect(textOf(mismatch)).not.toContain("not found");
		mkdirSync(path.join(projectDir, "dir.ts"));
		const unreadable = await harness.request(17, "tools/call", {
			name: "pilens_read_symbol",
			arguments: { path: path.join(projectDir, "dir.ts"), symbol: "foo" },
		});
		expect((unreadable.result as { isError?: boolean }).isError).toBe(true);
		expect(textOf(unreadable)).toContain("Could not inspect dir.ts:");
		expect(textOf(unreadable)).not.toContain("not found");
	}, 30_000);

	// #4949: the pi tool appended extraction warnings on a miss but the MCP twin
	// dropped them, so a recovered-parse miss read as absence over MCP.
	it("pilens_read_symbol miss on a syntax-error file carries the warning (#4949)", async () => {
		writeFileSync(
			path.join(projectDir, "bad.py"),
			"def good():\n    return 1\n\ndef broken(:\n    x = [1,\n\ndef after():\n    pass\n",
		);
		const miss = await harness.request(13, "tools/call", {
			name: "pilens_read_symbol",
			arguments: { path: path.join(projectDir, "bad.py"), symbol: "after" },
		});
		expect(textOf(miss)).toContain(
			"tree-sitter could not parse part of this file",
		);
		const hit = await harness.request(14, "tools/call", {
			name: "pilens_read_symbol",
			arguments: { path: path.join(projectDir, "bad.py"), symbol: "good" },
		});
		expect(textOf(hit)).not.toContain("could not parse part");
	}, 30_000);
});
