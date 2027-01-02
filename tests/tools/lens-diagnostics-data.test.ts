/**
 * #6776: the typed data of `lens_diagnostics`, held against the text of the same
 * call, for each mode and status.
 *
 * Recurrence prevented: a script got one string, so it had to read file and line
 * back out of printed text, and a check that did not run read like an empty
 * result. Only the language-server process is doubled.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IN_FLIGHT_REASON } from "../../clients/dispatch/types.js";
import { STALE_LINE_MARKER } from "../../clients/stale-marker.js";
import {
	clearWidgetState,
	recordDiagnostics,
} from "../../clients/widget-state.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import type { ToolData } from "../../tools/tool-data.js";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";

const MESSAGE = "Cannot find name 'missing'.";

function lspRow(severity: 1 | 2) {
	return {
		severity,
		message: MESSAGE,
		source: "typescript",
		code: 2304,
		range: { start: { line: 2, character: 4 }, end: { line: 2, character: 5 } },
	};
}

describe("lens_diagnostics typed data (#6776)", () => {
	let tmp: string;
	let file: string;

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6776-").tmpDir);
		file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "const a = 1;\nconst b = 2;\nconst c = d;\n");
		const past = (Date.now() - 60_000) / 1000;
		fs.utimesSync(file, past, past);
	});

	afterEach(() => {
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	async function call(
		params: Record<string, unknown>,
		options: {
			sweep?: unknown[];
			cache?: Record<string, unknown>;
			service?: Record<string, unknown>;
			host?: "mcp";
		} = {},
	) {
		const service = makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () => options.sweep ?? []),
			...options.service,
		});
		const tool = createLensDiagnosticsTool(
			{
				readCache: (key: string) => {
					const data = options.cache?.[key];
					return data === undefined ? undefined : { data, meta: {} };
				},
			} as never,
			() => tmp,
			() => service as never,
		);
		const result = (await tool.execute(
			"1",
			params,
			new AbortController().signal,
			null as never,
			{ cwd: tmp, ...(options.host && { host: options.host }) } as never,
		)) as {
			content: Array<{ text: string }>;
			structuredContent?: ToolData;
		};
		const data = result.structuredContent;
		if (data)
			expect(Value.Check(tool.outputSchema, data), JSON.stringify(data)).toBe(
				true,
			);
		return { text: result.content.map((c) => c.text).join("\n"), data };
	}

	const sweepOf = (
		diagnostics: unknown[],
		extra: Record<string, unknown> = {},
	) => [{ filePath: file, diagnostics, count: diagnostics.length, ...extra }];

	it("mode=full holds the row its text holds, and names the lanes not run", async () => {
		const { text, data } = await call(
			{ mode: "full", paths: [file] },
			{ sweep: sweepOf([lspRow(1)]) },
		);
		expect(text).toContain("L3:");
		expect(data?.status).toBe("ok");
		expect(data?.items).toEqual([
			{
				file: "a.ts",
				line: 3,
				col: 5,
				severity: "error",
				rule: "typescript:2304",
				message: MESSAGE,
			},
		]);
		expect(text).toContain("not run this call");
		expect(data?.notChecked.map((row) => row.what)).toContain("knip");
	});

	it("mode=full with analyzers not run is never empty", async () => {
		const { text, data } = await call(
			{ mode: "full", paths: [file] },
			{ sweep: sweepOf([]) },
		);
		expect(data?.status, JSON.stringify(data)).toBe("unavailable");
		expect(data?.items).toEqual([]);
		expect(text).toContain("knip");
		expect(data?.notChecked.map((row) => row.what)).toContain("knip");
	});

	it("mode=full names a file whose server did not answer", async () => {
		const { text, data } = await call(
			{ mode: "full", paths: [file] },
			{ sweep: sweepOf([], { timedOut: true }) },
		);
		const gap = data?.notChecked.find((row) => row.what === "a.ts");
		expect(gap, JSON.stringify(data)).toBeDefined();
		expect(text).toContain(gap!.reason);
		// A read that proves nothing says so, whatever else it names.
		expect(data?.notChecked.map((row) => row.what)).toContain("session");
	});

	it("mode=all returns the stored row and names the unchecked file", async () => {
		const other = path.join(tmp, "b.ts");
		fs.writeFileSync(other, "export {};\n");
		recordDiagnostics(file, [
			{ tool: "lsp", rule: "r", message: MESSAGE, severity: "error", line: 3 },
		]);
		recordDiagnostics(other, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		const { text, data } = await call({ mode: "all" });
		expect(text).toContain(MESSAGE);
		expect(data?.items).toMatchObject([
			{ file: "a.ts", line: 3, severity: "error", message: MESSAGE },
		]);
		expect(data?.notChecked).toContainEqual({
			what: "b.ts",
			reason: IN_FLIGHT_REASON,
		});
	});

	it("mode=all with nothing stored is unavailable, not empty", async () => {
		const { data } = await call({ mode: "all" });
		expect(data?.status).toBe("unavailable");
		expect(data?.notChecked.length).toBeGreaterThan(0);
	});

	it("names a path that is not on disk", async () => {
		const { data } = await call({
			mode: "all",
			paths: [file, path.join(tmp, "gone.ts")],
		});
		expect(data?.notChecked).toContainEqual({
			what: expect.stringContaining("gone.ts"),
			reason: "not found on disk",
		});
	});

	const warnings = {
		files: [
			{
				filePath: "",
				warnings: [
					{
						line: 3,
						rule: "r",
						tool: "eslint",
						message: MESSAGE,
						severity: "warning",
					},
				],
			},
		],
		summary: { warnings: 1 },
	};

	function deltaReport(
		overrides: {
			message?: string;
			generatedAt?: string;
			reVerifyIncomplete?: boolean;
			tool?: string;
		} = {},
	) {
		return {
			...(overrides.generatedAt !== undefined && {
				generatedAt: overrides.generatedAt,
			}),
			files: [
				{
					filePath: file,
					...(overrides.reVerifyIncomplete && { reVerifyIncomplete: true }),
					warnings: [
						{
							...warnings.files[0]!.warnings[0]!,
							...(overrides.message !== undefined && {
								message: overrides.message,
							}),
							...(overrides.tool !== undefined && { tool: overrides.tool }),
						},
					],
				},
			],
			summary: { warnings: 1 },
		};
	}

	it("mode=delta holds the warning its text holds", async () => {
		warnings.files[0]!.filePath = file;
		const { text, data } = await call(
			{ mode: "delta" },
			{ cache: { "actionable-warnings": warnings } },
		);
		expect(text).toContain(MESSAGE);
		expect(data?.items, JSON.stringify(data)).toMatchObject([
			{ file: "a.ts", line: 3, message: MESSAGE },
		]);
	});

	it("keeps a fresh finding whose message quotes the stale marker", async () => {
		const message = `finding quotes ${STALE_LINE_MARKER}`;
		const { text, data } = await call(
			{ mode: "delta" },
			{
				cache: {
					"actionable-warnings": deltaReport({
						message,
						generatedAt: new Date().toISOString(),
					}),
				},
			},
		);
		expect(text).toContain("L3");
		expect(data?.items?.[0]).toMatchObject({
			file: "a.ts",
			line: 3,
			message,
		});
		expect(data?.items?.[0]?.stale).toBeUndefined();
	});

	it("marks a delta row stale from the record", async () => {
		const { text, data } = await call(
			{ mode: "delta" },
			{
				cache: {
					"actionable-warnings": deltaReport({
						generatedAt: new Date(Date.now() - 120_000).toISOString(),
					}),
				},
			},
		);
		expect(text).toContain(STALE_LINE_MARKER);
		expect(data?.items?.[0]).toMatchObject({ file: "a.ts", stale: true });
		expect(data?.items?.[0]?.line).toBeUndefined();
	});

	it("keeps the warning tier's rule fallback out of the delta data", async () => {
		const { text, data } = await call(
			{ mode: "delta" },
			{
				cache: {
					"actionable-warnings": {
						generatedAt: new Date().toISOString(),
						files: [
							{
								filePath: file,
								warnings: [
									{
										line: 3,
										runner: "eslint-only-runner",
										message: MESSAGE,
										severity: "warning",
									},
								],
							},
						],
						summary: { warnings: 1 },
					},
				},
			},
		);
		expect(text).not.toContain("eslint-only-runner");
		expect(data?.items).toHaveLength(1);
		expect(data?.items[0]).toMatchObject({ message: MESSAGE });
		expect(data?.items[0]?.rule).toBeUndefined();
	});

	it("names a file whose re-verify pass was incomplete", async () => {
		const { text, data } = await call(
			{ mode: "delta" },
			{
				cache: {
					"actionable-warnings": deltaReport({
						generatedAt: new Date().toISOString(),
						reVerifyIncomplete: true,
					}),
				},
			},
		);
		expect(text).toContain("(re-verify incomplete)");
		expect(data?.notChecked).toContainEqual({
			what: "a.ts",
			reason: "re-verify incomplete",
		});
	});

	it("names the omitted auxiliary rows when auxiliary=none", async () => {
		const { text, data } = await call(
			{ mode: "delta", auxiliary: "none" },
			{
				cache: {
					"actionable-warnings": deltaReport({
						generatedAt: new Date().toISOString(),
						tool: "ast-grep",
					}),
				},
			},
		);
		const gap = data?.notChecked.find(
			(row) => row.what === "findings not listed",
		);
		expect(gap, JSON.stringify(data)).toBeDefined();
		expect(gap!.reason).toContain(
			'Auxiliary findings omitted (auxiliary="none")',
		);
		expect(text).toContain(gap!.reason);
	});

	it("names a file whose row list was capped in mode=all", async () => {
		recordDiagnostics(
			file,
			Array.from({ length: 51 }, (_, index) => ({
				tool: "eslint",
				rule: "r",
				message: `finding ${index}`,
				severity: "warning",
				line: 2,
			})),
		);
		const { text, data } = await call({ mode: "all" });
		expect(data?.items).toHaveLength(50);
		const gap = data?.notChecked.find(
			(row) => row.what === "a.ts" && row.reason.includes("more in this file"),
		);
		expect(gap, JSON.stringify(data)).toBeDefined();
		expect(text).toContain(gap!.reason);
	});

	it("mode=delta with nothing new is empty, and unavailable beside an unchecked file", async () => {
		expect((await call({ mode: "delta" })).data).toEqual({
			status: "empty",
			items: [],
			notChecked: [],
		});
		recordDiagnostics(file, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		const { data } = await call({ mode: "delta" });
		expect(data?.status).toBe("unavailable");
		expect(data?.notChecked).toContainEqual({
			what: "a.ts",
			reason: IN_FLIGHT_REASON,
		});
	});

	// Recurrence: rows a rule filter left out reached a script as "empty".
	it.each(["delta", "all"])(
		"says in mode=%s that the rule filters left every row out",
		async (mode) => {
			recordDiagnostics(file, [
				{
					tool: "eslint",
					rule: "r",
					message: MESSAGE,
					severity: "warning",
					line: 2,
				},
			]);
			const { text, data } = await call(
				{ mode, includeRules: ["nothing-has-this-rule"] },
				{
					cache: {
						"actionable-warnings": deltaReport({
							generatedAt: new Date().toISOString(),
						}),
					},
				},
			);
			expect(data?.items).toEqual([]);
			expect(data?.status).toBe("unavailable");
			const gap = data?.notChecked.find((row) =>
				row.reason.includes("excluded by includeRules/excludeRules"),
			);
			expect(gap, JSON.stringify(data)).toBeDefined();
			expect(text).toContain(gap!.reason);
		},
	);

	it("a row the severity filter hides does not make a delta unavailable", async () => {
		warnings.files[0]!.filePath = file;
		const { data } = await call(
			{ mode: "delta", severity: "error" },
			{ cache: { "actionable-warnings": warnings } },
		);
		expect(data).toEqual({ status: "empty", items: [], notChecked: [] });
	});

	it("says which service is missing when the sweep cannot run", async () => {
		const { data } = await call(
			{ mode: "full" },
			{ service: { runWorkspaceDiagnostics: undefined } },
		);
		expect(data?.status).toBe("unavailable");
		expect(data?.notChecked[0]?.what).toBe("lsp");
	});

	it("source=lsp says the service is missing, and a refused call is an error", async () => {
		const tool = createLensDiagnosticsTool(
			{ readCache: () => undefined } as never,
			() => tmp,
			() => undefined as never,
		);
		const run = async (params: Record<string, unknown>) => {
			const result = (await tool.execute(
				"1",
				{ source: "lsp", scope: "paths", paths: [file], ...params },
				new AbortController().signal,
				null as never,
				{ cwd: tmp } as never,
			)) as { structuredContent?: ToolData };
			expect(Value.Check(tool.outputSchema, result.structuredContent)).toBe(
				true,
			);
			return result.structuredContent;
		};
		expect(await run({})).toMatchObject({
			status: "unavailable",
			notChecked: [{ what: "lsp", reason: "LSP service not available." }],
		});
		expect(await run({ severity: "loud" })).toMatchObject({
			status: "error",
			notChecked: [{ reason: expect.stringContaining("loud") }],
		});
	});

	it("gives MCP the text only", async () => {
		const { data } = await call({ mode: "all" }, { host: "mcp" });
		expect(data).toBeUndefined();
	});
});
