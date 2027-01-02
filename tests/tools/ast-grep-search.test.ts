import type { SgFileReport } from "../../clients/sg-runner.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	_telemetryClassificationErrorForTest,
	_telemetryErrorForTest,
	createAstGrepSearchTool,
} from "../../tools/ast-grep-search.js";
import {
	createTempFile,
	pinFixtureHome,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { Value } from "typebox/value";
import { AstGrepClient } from "../../clients/ast-grep-client.js";
import {
	addNotChecked,
	answeredData,
	type ToolData,
} from "../../tools/tool-data.js";
import { TOOL_REGISTRY } from "../../clients/tool-config.js";
import { toDisplayPath } from "../../clients/path-utils.js";
import { withPlatform } from "../support/platform-stub.js";

function makeClient(
	overrides: Partial<Parameters<typeof createAstGrepSearchTool>[0]> = {},
) {
	return {
		ensureAvailable: async () => true,
		search: vi.fn().mockResolvedValue({ matches: [] }),
		searchWithRule: vi.fn().mockResolvedValue({ matches: [], totalMatches: 0 }),
		validatePattern: vi.fn().mockResolvedValue({ valid: true }),
		validateRule: vi.fn().mockResolvedValue({ valid: true }),
		formatMatches: () => "",
		...overrides,
	} as Parameters<typeof createAstGrepSearchTool>[0];
}

type SearchDetails = {
	matchLocations?: Array<{
		file: string;
		line: number;
		endLine: number;
		readSlice: { path: string; offset: number; limit: number };
	}>;
	suggestedDump?: { tool: string; mode: string; lang: string };
	searchReads?: Array<{ file: string; startLine: number; endLine: number }>;
};

function asSearchDetails(details: unknown): SearchDetails {
	return details as SearchDetails;
}

describe("ast_grep_search tool", () => {
	describe("relative paths resolve against ctx.cwd (#4233 V3-HIGH-01)", () => {
		it("passes an absolute target when the model gives a relative path", async () => {
			const env = setupTestEnvironment("pi-lens-sg-search-rel-");
			try {
				createTempFile(env.tmpDir, "src/a.ts", "");
				const search = vi
					.fn()
					.mockResolvedValue({ matches: [], totalMatches: 0 });
				const tool = createAstGrepSearchTool(makeClient({ search }));
				await tool.execute(
					"rel-1",
					{ pattern: "foo($X)", lang: "typescript", paths: ["src/a.ts"] },
					new AbortController().signal,
					null,
					{ cwd: env.tmpDir },
				);
				// The ast-grep child runs from a pi-lens-owned neutral cwd when its npx
				// fallback wins (#4193), so every target must be absolute before dispatch.
				expect(search).toHaveBeenCalledWith(
					"foo($X)",
					"typescript",
					[path.join(env.tmpDir, "src", "a.ts")],
					expect.anything(),
				);
			} finally {
				env.cleanup();
			}
		});

		it("defaults to the absolute ctx.cwd when no paths are given", async () => {
			const env = setupTestEnvironment("pi-lens-sg-search-default-");
			try {
				const search = vi
					.fn()
					.mockResolvedValue({ matches: [], totalMatches: 0 });
				const tool = createAstGrepSearchTool(makeClient({ search }));
				await tool.execute(
					"rel-2",
					{ pattern: "foo($X)", lang: "typescript" },
					new AbortController().signal,
					null,
					{ cwd: env.tmpDir },
				);
				expect(search).toHaveBeenCalledWith(
					"foo($X)",
					"typescript",
					[env.tmpDir],
					expect.anything(),
				);
			} finally {
				env.cleanup();
			}
		});

		// #4577 R2-2: the defaulted target is the session cwd — pi-lens's own
		// path, not one the model typed — so it must reach the child byte-exact.
		// The host resolver folded a cwd holding U+00A0 into its U+0020 sibling,
		// and the child then failed with `No such file or directory` instead of
		// scanning the workspace.
		it("passes the session cwd byte-exact when no paths are given (#4577 R2-2)", async () => {
			const env = setupTestEnvironment("pi-lens-sg-search-nbsp-");
			try {
				const cwd = path.join(env.tmpDir, "proj\u00A0x");
				fs.mkdirSync(cwd);
				const search = vi
					.fn()
					.mockResolvedValue({ matches: [], totalMatches: 0 });
				const tool = createAstGrepSearchTool(makeClient({ search }));
				await tool.execute(
					"rel-nbsp",
					{ pattern: "foo($X)", lang: "typescript" },
					new AbortController().signal,
					null,
					{ cwd },
				);
				expect(search).toHaveBeenCalledWith(
					"foo($X)",
					"typescript",
					[cwd],
					expect.anything(),
				);
			} finally {
				env.cleanup();
			}
		});
	});

	describe("telemetry sanitization", () => {
		it("escapes NUL bytes and truncates long subprocess errors", () => {
			expect(_telemetryErrorForTest(undefined)).toBeUndefined();
			expect(_telemetryErrorForTest("bad\0error")).toBe("bad\\0error");
			const long = "x".repeat(2_100);
			expect(_telemetryErrorForTest(long)).toHaveLength(2_000);
		});

		it("removes NUL bytes before error classification", () => {
			expect(_telemetryClassificationErrorForTest("cannot\0 parse query")).toBe(
				"cannot parse query",
			);
		});
	});

	describe("schema shape", () => {
		// #4687: lang is a plain string (the enum cost ~240 bytes per request);
		// the valid ids are enforced at execute (tests/tools/ast-grep-lang-check.test.ts).
		it("lang is a plain string, not anyOf/const, so LLMs do not double-quote it", () => {
			const tool = createAstGrepSearchTool(makeClient());
			const langSchema = (
				tool.parameters as { properties: Record<string, unknown> }
			).properties.lang as Record<string, unknown>;
			expect(langSchema.type).toBe("string");
			expect(langSchema.enum).toBeUndefined();
			expect(langSchema.anyOf).toBeUndefined();
			expect(langSchema.const).toBeUndefined();
		});

		it("advertises nodeKind and recursive hasDescendantKind", () => {
			const tool = createAstGrepSearchTool(makeClient());
			const properties = (
				tool.parameters as { properties: Record<string, unknown> }
			).properties;
			expect(properties).toHaveProperty("nodeKind");
			expect(properties).toHaveProperty("hasDescendantKind");
			expect((properties.paths as { maxItems?: number }).maxItems).toBe(100);
			expect(properties).toHaveProperty("dump");
			expect(properties).not.toHaveProperty("ast_grep_dump");
		});
	});

	describe("lang double-quote stripping", () => {
		it("handles LLM-over-quoted lang like '\"typescript\"'", async () => {
			const search = vi.fn().mockResolvedValue({ matches: [] });
			const tool = createAstGrepSearchTool(makeClient({ search }));
			await tool.execute(
				"1",
				{ pattern: "console.log($MSG)", lang: '"typescript"' },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(search).toHaveBeenCalledWith(
				"console.log($MSG)",
				"typescript",
				expect.anything(),
				expect.anything(),
			);
		});

		it("passes unquoted lang through unchanged", async () => {
			const search = vi.fn().mockResolvedValue({ matches: [] });
			const tool = createAstGrepSearchTool(makeClient({ search }));
			await tool.execute(
				"2",
				{ pattern: "console.log($MSG)", lang: "python" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(search).toHaveBeenCalledWith(
				"console.log($MSG)",
				"python",
				expect.anything(),
				expect.anything(),
			);
		});
	});

	it("rejects plain text or rule-yaml-like patterns before search", async () => {
		const search = vi.fn();
		const tool = createAstGrepSearchTool(makeClient({ search }));
		const result = await tool.execute(
			"3",
			{ pattern: "kind: text", lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(result.isError).toBe(true);
		expect(String(result.content[0].text)).toContain(
			"expects a valid AST code pattern",
		);
		expect(search).not.toHaveBeenCalled();
	});

	// #6253: the rule-key arm was hoisted to RULE_KEY_AT_LINE_START; a key line
	// whose value starts with `$` is matched only by that arm (the later key arm
	// wants a word after the colon), so a drop of the arm would send rule YAML
	// to the search.
	it("rejects a rule-yaml key line whose value is a metavariable", async () => {
		const search = vi.fn();
		const tool = createAstGrepSearchTool(makeClient({ search }));
		for (const pattern of ["pattern: $A", "x\n  rule: $A"]) {
			const result = await tool.execute(
				"3b",
				{ pattern, lang: "typescript" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(result.isError).toBe(true);
			expect(String(result.content[0].text)).toContain(
				"expects a valid AST code pattern",
			);
		}
		expect(search).not.toHaveBeenCalled();
	});

	// #747/#250: only the DEFAULTED-cwd case is guarded. Explicit `paths` are
	// exactly what the user asked to search and are never second-guessed.
	describe("defaulted-cwd home ceiling (#747)", () => {
		it("refuses when no paths are given and cwd is at/above home", async () => {
			const search = vi.fn();
			const tool = createAstGrepSearchTool(makeClient({ search }));
			const result = await tool.execute(
				"h1",
				{ pattern: "console.log($MSG)", lang: "typescript" },
				new AbortController().signal,
				null,
				{ cwd: os.homedir() },
			);

			expect(result.isError).toBe(true);
			expect(String(result.content[0].text)).toContain("Refused");
			expect(String(result.content[0].text)).toContain("paths");
			expect(search).not.toHaveBeenCalled();
		});

		// RECURRENCE GUARDED: #4911. The ceiling compared spellings, so a cwd
		// or a HOME spelled through a link spawned a structural scan of the
		// whole home tree. Both directions, each with a real directory link and
		// the real `os.homedir()` read.
		it.each([["home-link"], ["root-link"]] as const)(
			"refuses when no paths are given and the %s spelling names the home (#4911)",
			async (kind) => {
				const env = setupTestEnvironment("pi-lens-sg-search-home-link-");
				const pin = pinFixtureHome("sg-search-4911");
				try {
					const link = path.join(env.tmpDir, "link");
					fs.symlinkSync(pin.home, link, "junction");
					if (kind === "home-link") {
						vi.stubEnv("HOME", link);
						vi.stubEnv("USERPROFILE", link);
					}
					const search = vi.fn().mockResolvedValue({ matches: [] });
					const tool = createAstGrepSearchTool(makeClient({ search }));
					const result = await tool.execute(
						"h-link",
						{ pattern: "console.log($MSG)", lang: "typescript" },
						new AbortController().signal,
						null,
						{ cwd: kind === "root-link" ? link : pin.home },
					);

					expect(String(result.content[0].text)).toContain("Refused");
					expect(search).not.toHaveBeenCalled();
				} finally {
					vi.unstubAllEnvs();
					pin.restore();
					env.cleanup();
				}
			},
		);

		it("does NOT refuse when explicit paths are given, even at home", async () => {
			const search = vi.fn().mockResolvedValue({ matches: [] });
			const tool = createAstGrepSearchTool(makeClient({ search }));
			await tool.execute(
				"h2",
				{
					pattern: "console.log($MSG)",
					lang: "typescript",
					paths: [os.homedir()],
				},
				new AbortController().signal,
				null,
				{ cwd: os.homedir() },
			);

			expect(search).toHaveBeenCalled();
		});
	});

	describe("structural-intent parameters (Phase 3)", () => {
		it("routes to searchWithRule when insideKind is set", async () => {
			const searchWithRule = vi
				.fn()
				.mockResolvedValue({ matches: [], totalMatches: 0 });
			const search = vi.fn();
			const tool = createAstGrepSearchTool(
				makeClient({ searchWithRule, search }),
			);
			await tool.execute(
				"s1",
				{
					pattern: "console.log($MSG)",
					lang: "typescript",
					insideKind: "function_declaration",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(searchWithRule).toHaveBeenCalledOnce();
			expect(search).not.toHaveBeenCalled();
		});

		it("synthesized YAML contains insideKind", async () => {
			const searchWithRule = vi
				.fn()
				.mockResolvedValue({ matches: [], totalMatches: 0 });
			const tool = createAstGrepSearchTool(makeClient({ searchWithRule }));
			await tool.execute(
				"s2",
				{
					pattern: "foo($X)",
					lang: "typescript",
					insideKind: "method_definition",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			const calledYaml = searchWithRule.mock.calls[0][0] as string;
			expect(calledYaml).toContain("inside:");
			expect(calledYaml).toContain("method_definition");
			expect(calledYaml).toContain("stopBy: end");
		});

		it("supports a language-agnostic nodeKind search through YAML synthesis", async () => {
			const searchWithRule = vi
				.fn()
				.mockResolvedValue({ matches: [], totalMatches: 0 });
			const tool = createAstGrepSearchTool(makeClient({ searchWithRule }));
			await tool.execute(
				"node-kind",
				{ lang: "python", nodeKind: "call", hasDescendantKind: "await" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			const yaml = searchWithRule.mock.calls[0][0] as string;
			expect(yaml).toContain("language: Python");
			expect(yaml).toContain("kind: call");
			expect(yaml).toContain("has:");
			expect(yaml).toContain("kind: await");
		});

		it("rejects ambiguous nodeKind plus pattern or raw rule", async () => {
			const searchWithRule = vi.fn();
			const search = vi.fn();
			const tool = createAstGrepSearchTool(
				makeClient({ searchWithRule, search }),
			);
			const patternConflict = await tool.execute(
				"node-kind-pattern-conflict",
				{ lang: "go", nodeKind: "call_expression", pattern: "foo()" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			const ruleConflict = await tool.execute(
				"node-kind-rule-conflict",
				{
					lang: "rust",
					nodeKind: "call_expression",
					rule: "id: r\nlanguage: Rust\nrule:\n  kind: call_expression",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(String(patternConflict.content[0].text)).toContain(
				"cannot be combined with pattern",
			);
			expect(String(ruleConflict.content[0].text)).toContain(
				"cannot be combined with rule",
			);
			expect(search).not.toHaveBeenCalled();
		});

		it("rejects explicit path lists above the bounded cap", async () => {
			const search = vi.fn();
			const tool = createAstGrepSearchTool(makeClient({ search }));
			const result = await tool.execute(
				"too-many-paths",
				{
					lang: "typescript",
					pattern: "foo()",
					paths: Array.from({ length: 101 }, (_, index) => `src/${index}.ts`),
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(result.isError).toBe(true);
			expect(String(result.content[0].text)).toContain("at most 100");
			expect(search).not.toHaveBeenCalled();
		});

		it("forwards the combined signal and shared deadline to generated searches", async () => {
			const searchWithRule = vi
				.fn()
				.mockResolvedValue({ matches: [], totalMatches: 0 });
			const tool = createAstGrepSearchTool(makeClient({ searchWithRule }));
			const controller = new AbortController();

			await tool.execute(
				"signal-deadline",
				{
					lang: "typescript",
					nodeKind: "call_expression",
					paths: ["tests"],
				},
				controller.signal,
				null,
				{ cwd: "." },
			);

			const options = searchWithRule.mock.calls[0]?.[2] as {
				signal?: AbortSignal;
				deadlineAt?: number;
			};
			expect(options.signal).toBe(controller.signal);
			expect(options.deadlineAt).toBeGreaterThan(Date.now());
		});

		it("forwards the combined signal and shared deadline to normal searches", async () => {
			const search = vi.fn().mockResolvedValue({ matches: [] });
			const tool = createAstGrepSearchTool(makeClient({ search }));
			const controller = new AbortController();

			await tool.execute(
				"signal-deadline-normal",
				{ pattern: "foo($X)", lang: "typescript", paths: ["tests"] },
				controller.signal,
				null,
				{ cwd: "." },
			);

			const options = search.mock.calls[0]?.[3] as {
				signal?: AbortSignal;
				deadlineAt?: number;
			};
			expect(options.signal).toBe(controller.signal);
			expect(options.deadlineAt).toBeGreaterThan(Date.now());
		});

		it("routes to normal search when no structural params", async () => {
			const searchWithRule = vi.fn();
			const search = vi.fn().mockResolvedValue({ matches: [] });
			const tool = createAstGrepSearchTool(
				makeClient({ searchWithRule, search }),
			);
			await tool.execute(
				"s3",
				{ pattern: "foo($X)", lang: "typescript" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(search).toHaveBeenCalledOnce();
			expect(searchWithRule).not.toHaveBeenCalled();
		});

		it("returns a graceful error when structural rule synthesis fails", async () => {
			const searchWithRule = vi.fn();
			const tool = createAstGrepSearchTool(makeClient({ searchWithRule }));
			const result = await tool.execute(
				"s4",
				{
					pattern: "foo($X)",
					lang: "typescript",
					insideKind: "function_declaration\nutils:",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);

			expect(result.isError).toBe(true);
			expect(String(result.content[0].text)).toContain(
				"Error synthesizing rule",
			);
			expect(searchWithRule).not.toHaveBeenCalled();
		});
	});

	describe("validateOnly", () => {
		it("validates a pattern without scanning project paths", async () => {
			const validatePattern = vi.fn().mockResolvedValue({ valid: true });
			const search = vi.fn();
			const searchWithRule = vi.fn();
			const tool = createAstGrepSearchTool(
				makeClient({ validatePattern, search, searchWithRule }),
			);

			const result = await tool.execute(
				"validate-pattern",
				{
					pattern: "console.log($MSG)",
					lang: "typescript",
					validateOnly: true,
					strictness: "relaxed",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);

			expect(result.isError).toBeUndefined();
			expect(String(result.content[0].text)).toContain(
				"Valid ast-grep pattern",
			);
			expect(result.details).toMatchObject({
				valid: true,
				validateOnly: true,
				mode: "pattern",
			});
			expect(validatePattern).toHaveBeenCalledWith(
				"console.log($MSG)",
				"typescript",
				expect.objectContaining({ strictness: "relaxed" }),
			);
			expect(search).not.toHaveBeenCalled();
			expect(searchWithRule).not.toHaveBeenCalled();
		});

		it("validates a raw rule without scanning requested paths", async () => {
			const validateRule = vi.fn().mockResolvedValue({ valid: true });
			const searchWithRule = vi.fn();
			const tool = createAstGrepSearchTool(
				makeClient({ validateRule, searchWithRule }),
			);
			const rule =
				"id: r\nlanguage: TypeScript\nrule:\n  kind: call_expression";

			const result = await tool.execute(
				"validate-rule",
				{ lang: "typescript", rule, validateOnly: true, paths: ["src"] },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);

			expect(result.isError).toBeUndefined();
			expect(result.details).toMatchObject({ mode: "rule", valid: true });
			expect(validateRule).toHaveBeenCalledWith(
				rule,
				expect.objectContaining({ deadlineAt: expect.any(Number) }),
			);
			expect(searchWithRule).not.toHaveBeenCalled();
		});

		it("reports invalid validation results as tool errors", async () => {
			const validatePattern = vi
				.fn()
				.mockResolvedValue({ valid: false, error: "bad pattern" });
			const search = vi.fn();
			const tool = createAstGrepSearchTool(
				makeClient({ validatePattern, search }),
			);

			const result = await tool.execute(
				"validate-bad",
				{
					pattern: "console.log($MSG)",
					lang: "typescript",
					validateOnly: true,
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);

			expect(result.isError).toBe(true);
			expect(String(result.content[0].text)).toContain("bad pattern");
			expect(result.details).toMatchObject({
				valid: false,
				validateOnly: true,
			});
			expect(search).not.toHaveBeenCalled();
		});
	});

	describe("rule parameter (Phase 4 YAML passthrough)", () => {
		it("routes to searchWithRule when rule is provided", async () => {
			const searchWithRule = vi
				.fn()
				.mockResolvedValue({ matches: [], totalMatches: 0 });
			const search = vi.fn();
			const tool = createAstGrepSearchTool(
				makeClient({ searchWithRule, search }),
			);
			await tool.execute(
				"r1",
				{
					pattern: "ignored",
					lang: "typescript",
					rule: "id: my-rule\nlanguage: TypeScript\nrule:\n  kind: call_expression",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(searchWithRule).toHaveBeenCalledOnce();
			expect(search).not.toHaveBeenCalled();
		});

		it("rule takes precedence over pattern when both are supplied", async () => {
			const searchWithRule = vi
				.fn()
				.mockResolvedValue({ matches: [], totalMatches: 0 });
			const search = vi.fn();
			const tool = createAstGrepSearchTool(
				makeClient({ searchWithRule, search }),
			);
			await tool.execute(
				"r2",
				{
					pattern: "console.log($X)",
					lang: "typescript",
					rule: "id: r\nlanguage: TypeScript\nrule:\n  kind: call_expression",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(searchWithRule).toHaveBeenCalledOnce();
			expect(search).not.toHaveBeenCalled();
		});

		it("allows rule-only invocation without a pattern", async () => {
			const searchWithRule = vi.fn().mockResolvedValue({
				matches: [],
				totalMatches: 0,
			});
			const tool = createAstGrepSearchTool(makeClient({ searchWithRule }));
			const result = await tool.execute(
				"rule-only",
				{
					lang: "typescript",
					rule: "id: r\nlanguage: TypeScript\nrule:\n  kind: call_expression",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);

			expect(result.isError).toBeUndefined();
			expect(searchWithRule).toHaveBeenCalledOnce();
		});

		it("rejects unsafe raw rules before invoking ast-grep", async () => {
			const searchWithRule = vi.fn();
			const tool = createAstGrepSearchTool(makeClient({ searchWithRule }));
			const nulRule = await tool.execute(
				"unsafe-rule-nul",
				{ lang: "typescript", rule: "id: r\0" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			const longRule = await tool.execute(
				"unsafe-rule-long",
				{ lang: "typescript", rule: "x".repeat(100_001) },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);

			expect(nulRule.isError).toBe(true);
			expect(String(nulRule.content[0].text)).toContain("NUL");
			expect(longRule.isError).toBe(true);
			expect(String(longRule.content[0].text)).toContain("too long");
			expect(searchWithRule).not.toHaveBeenCalled();
		});

		it("skips the plain-text/YAML pattern guard when raw rule is provided", async () => {
			const searchWithRule = vi.fn().mockResolvedValue({
				matches: [],
				totalMatches: 0,
			});
			const tool = createAstGrepSearchTool(makeClient({ searchWithRule }));
			const result = await tool.execute(
				"guard-skip",
				{
					pattern: "kind: text",
					lang: "typescript",
					rule: "id: r\nlanguage: TypeScript\nrule:\n  kind: call_expression",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);

			expect(result.isError).toBeUndefined();
			expect(searchWithRule).toHaveBeenCalledOnce();
		});

		it("surfaces searchWithRule errors as isError result", async () => {
			const tool = createAstGrepSearchTool(
				makeClient({
					searchWithRule: vi.fn().mockResolvedValue({
						matches: [],
						totalMatches: 0,
						error: "invalid yaml",
					}),
				}),
			);
			const result = await tool.execute(
				"r3",
				// pattern must pass the YAML-guard; rule takes precedence afterward
				{ pattern: "foo($X)", lang: "typescript", rule: "bad yaml {{{" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(result.isError).toBe(true);
			const text = String(result.content[0].text);
			expect(text).toContain("invalid yaml");
			expect(text).toContain("Hint:");
		});

		it("resolves relative paths before searchWithRule dispatch (#4233 V3-HIGH-01)", async () => {
			const env = setupTestEnvironment("pi-lens-sg-search-rule-");
			try {
				createTempFile(env.tmpDir, "src/a.ts", "");
				const searchWithRule = vi
					.fn()
					.mockResolvedValue({ matches: [], totalMatches: 0 });
				const tool = createAstGrepSearchTool(makeClient({ searchWithRule }));
				await tool.execute(
					"r4",
					{
						pattern: "foo($X)",
						lang: "typescript",
						rule: "id: r\nlanguage: TypeScript\nrule:\n  kind: call_expression",
						paths: ["src/"],
					},
					new AbortController().signal,
					null,
					{ cwd: env.tmpDir },
				);
				expect(searchWithRule).toHaveBeenCalledWith(
					expect.any(String),
					[path.join(env.tmpDir, "src")],
					expect.objectContaining({ deadlineAt: expect.any(Number) }),
				);
			} finally {
				env.cleanup();
			}
		});

		it("returns read handles and no dump suggestion for YAML-rule matches", async () => {
			const searchWithRule = vi.fn().mockResolvedValue({
				matches: [
					{
						file: "src/rule.ts",
						range: {
							start: { line: 4, column: 0 },
							end: { line: 4, column: 8 },
						},
						text: "foo(x)",
					},
				],
				totalMatches: 1,
			});
			const tool = createAstGrepSearchTool(
				makeClient({ searchWithRule, formatMatches: () => "1 match" }),
			);
			const result = await tool.execute(
				"r5",
				{
					pattern: "foo($X)",
					lang: "typescript",
					rule: "id: r\nlanguage: TypeScript\nrule:\n  pattern: foo($X)",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);

			expect(asSearchDetails(result.details).matchLocations).toEqual([
				{
					file: "src/rule.ts",
					line: 5,
					endLine: 5,
					readSlice: { path: "src/rule.ts", offset: 2, limit: 7 },
				},
			]);
			expect(asSearchDetails(result.details).suggestedDump).toBeUndefined();
		});

		it("suggests dump mode for YAML-rule zero matches", async () => {
			const searchWithRule = vi.fn().mockResolvedValue({
				matches: [],
				totalMatches: 0,
			});
			const tool = createAstGrepSearchTool(makeClient({ searchWithRule }));
			const result = await tool.execute(
				"r6",
				{
					pattern: "foo($X)",
					lang: "typescript",
					rule: "id: r\nlanguage: TypeScript\nrule:\n  pattern: foo($X)",
				},
				new AbortController().signal,
				null,
				{ cwd: "." },
			);

			expect(asSearchDetails(result.details).matchLocations).toEqual([]);
			expect(asSearchDetails(result.details).suggestedDump).toMatchObject({
				tool: "ast_grep_search",
				mode: "dump",
				lang: "typescript",
			});
		});
	});

	it("runs ast-grep for valid AST patterns", async () => {
		const search = vi.fn().mockResolvedValue({
			matches: [{ file: "src/a.ts", line: 1, text: "function x() {}" }],
		});
		const tool = createAstGrepSearchTool(
			makeClient({ search, formatMatches: () => "1 match" }),
		);
		const result = await tool.execute(
			"4",
			{
				pattern: "function $NAME($$$ARGS) { $$$BODY }",
				lang: "typescript",
			},
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(result.isError).toBeUndefined();
		expect(search).toHaveBeenCalledOnce();
		expect(String(result.content[0].text)).toContain("1 match");
		expect(asSearchDetails(result.details).suggestedDump).toBeUndefined();
	});

	it("returns read handles for matched locations", async () => {
		const search = vi.fn().mockResolvedValue({
			matches: [
				{
					file: "src/a.ts",
					range: {
						start: { line: 9, column: 2 },
						end: { line: 11, column: 3 },
					},
					text: "function x() {}",
				},
			],
		});
		const tool = createAstGrepSearchTool(
			makeClient({ search, formatMatches: () => "1 match" }),
		);
		const result = await tool.execute(
			"handles",
			{
				pattern: "function $NAME($$$ARGS) { $$$BODY }",
				lang: "typescript",
				context: 2,
			},
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(asSearchDetails(result.details).matchLocations).toEqual([
			{
				file: "src/a.ts",
				line: 10,
				endLine: 12,
				readSlice: { path: "src/a.ts", offset: 8, limit: 7 },
			},
		]);
		expect(asSearchDetails(result.details).searchReads).toEqual([
			{ file: "src/a.ts", startLine: 10, endLine: 12 },
		]);
		expect(asSearchDetails(result.details).suggestedDump).toBeUndefined();
	});

	it("clamps and caps readSlice context", async () => {
		const search = vi.fn().mockResolvedValue({
			matches: [
				{
					file: "src/near-top.ts",
					range: {
						start: { line: 0, column: 0 },
						end: { line: 0, column: 5 },
					},
					text: "foo()",
				},
			],
		});
		const tool = createAstGrepSearchTool(makeClient({ search }));
		const result = await tool.execute(
			"context-cap",
			{ pattern: "foo()", lang: "typescript", context: 999 },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(asSearchDetails(result.details).matchLocations).toEqual([
			{
				file: "src/near-top.ts",
				line: 1,
				endLine: 1,
				readSlice: { path: "src/near-top.ts", offset: 1, limit: 21 },
			},
		]);
	});

	it("uses the default readSlice margin for invalid context values", async () => {
		const search = vi.fn().mockResolvedValue({
			matches: [
				{
					file: "src/default.ts",
					range: {
						start: { line: 9, column: 0 },
						end: { line: 9, column: 5 },
					},
					text: "foo()",
				},
			],
		});
		const tool = createAstGrepSearchTool(makeClient({ search }));
		const result = await tool.execute(
			"context-default",
			{
				pattern: "foo()",
				lang: "typescript",
				context: Number.POSITIVE_INFINITY,
			},
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(asSearchDetails(result.details).matchLocations).toEqual([
			{
				file: "src/default.ts",
				line: 10,
				endLine: 10,
				readSlice: { path: "src/default.ts", offset: 7, limit: 7 },
			},
		]);
	});

	it("treats negative context as zero margin", async () => {
		const search = vi.fn().mockResolvedValue({
			matches: [
				{
					file: "src/no-margin.ts",
					range: {
						start: { line: 9, column: 0 },
						end: { line: 9, column: 5 },
					},
					text: "foo()",
				},
			],
		});
		const tool = createAstGrepSearchTool(makeClient({ search }));
		const result = await tool.execute(
			"context-negative",
			{ pattern: "foo()", lang: "typescript", context: -5 },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(asSearchDetails(result.details).matchLocations).toEqual([
			{
				file: "src/no-margin.ts",
				line: 10,
				endLine: 10,
				readSlice: { path: "src/no-margin.ts", offset: 10, limit: 1 },
			},
		]);
	});

	it("omits read handles when matches lack usable locations", async () => {
		const search = vi.fn().mockResolvedValue({
			matches: [
				{ file: "", text: "foo()" },
				{ file: "src/no-range.ts", text: "foo()" },
			],
		});
		const tool = createAstGrepSearchTool(makeClient({ search }));
		const result = await tool.execute(
			"bad-locations",
			{ pattern: "foo()", lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(asSearchDetails(result.details).matchLocations).toEqual([]);
		expect(asSearchDetails(result.details).searchReads).toEqual([]);
	});

	it("returns clear errors for missing or unsafe pattern/lang inputs", async () => {
		const search = vi.fn();
		const tool = createAstGrepSearchTool(makeClient({ search }));

		const missingPattern = await tool.execute(
			"missing-pattern",
			{ pattern: "", lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);
		const missingLang = await tool.execute(
			"missing-lang",
			{ pattern: "foo()", lang: "" },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);
		const nulPattern = await tool.execute(
			"nul-pattern",
			{ pattern: "foo()\0", lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);
		const longPattern = await tool.execute(
			"long-pattern",
			{ pattern: "x".repeat(4_001), lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(missingPattern.isError).toBe(true);
		expect(String(missingPattern.content[0].text)).toContain(
			"pattern is required",
		);
		expect(missingLang.isError).toBe(true);
		expect(String(missingLang.content[0].text)).toContain("lang is required");
		expect(nulPattern.isError).toBe(true);
		expect(String(nulPattern.content[0].text)).toContain("NUL");
		expect(longPattern.isError).toBe(true);
		expect(String(longPattern.content[0].text)).toContain("too long");
		expect(search).not.toHaveBeenCalled();
	});

	it("returns a tool error when the search client throws", async () => {
		const tool = createAstGrepSearchTool(
			makeClient({ search: vi.fn().mockRejectedValue(new Error("boom")) }),
		);
		const result = await tool.execute(
			"throws",
			{ pattern: "foo()", lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(result.isError).toBe(true);
		expect(String(result.content[0].text)).toContain("boom");
	});

	it("returns a tool error when aborted before search", async () => {
		const search = vi.fn();
		const controller = new AbortController();
		controller.abort();
		const tool = createAstGrepSearchTool(makeClient({ search }));
		const result = await tool.execute(
			"aborted",
			{ pattern: "foo()", lang: "typescript" },
			controller.signal,
			null,
			{ cwd: "." },
		);

		expect(result.isError).toBe(true);
		expect(String(result.content[0].text)).toContain("aborted");
		expect(search).not.toHaveBeenCalled();
	});

	it("returns a tool error when aborted after availability check", async () => {
		const search = vi.fn();
		const controller = new AbortController();
		const tool = createAstGrepSearchTool(
			makeClient({
				search,
				ensureAvailable: vi.fn().mockImplementation(async () => {
					controller.abort();
					return true;
				}),
			}),
		);
		const result = await tool.execute(
			"aborted-after-availability",
			{ pattern: "foo()", lang: "typescript" },
			controller.signal,
			null,
			{ cwd: "." },
		);

		expect(result.isError).toBe(true);
		expect(String(result.content[0].text)).toContain("aborted");
		expect(search).not.toHaveBeenCalled();
	});

	it("suggests dump mode when no matches are found", async () => {
		const tool = createAstGrepSearchTool(makeClient());
		const result = await tool.execute(
			"no-match",
			{ pattern: "foo($X)", lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);

		expect(String(result.content[0].text)).toContain("dump=true");
		expect(asSearchDetails(result.details).suggestedDump).toMatchObject({
			tool: "ast_grep_search",
			mode: "dump",
			lang: "typescript",
		});
	});

	// #4682 shape 84 / PR #4809 F3: the no-match hint recommends sibling tools,
	// so it must name what the delivery host can actually call. Recurrence: an
	// MCP caller was told to use symbol_search, module_report, lsp_navigation and
	// ast_grep_search — none of which MCP has a name for (real-entry probe: four
	// pi names, zero pilens_* names in the hint).
	it("renders the no-match hint with MCP tool names on the MCP host (#4682 F3)", async () => {
		const tool = createAstGrepSearchTool(makeClient());
		const result = await tool.execute(
			"no-match-mcp",
			{ pattern: "foo($X)", lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: ".", host: "mcp" },
		);
		const text = String(result.content[0].text);
		for (const name of [
			"pilens_symbol_search",
			"pilens_module_report",
			"pilens_lsp_navigation",
			"pilens_ast_grep_search",
		]) {
			expect(text, name).toContain(name);
		}
		// No bare pi name survives (the lookbehind excludes the pilens_ prefix).
		for (const entry of TOOL_REGISTRY) {
			if (typeof entry.piName !== "string") continue;
			expect(text, entry.piName).not.toMatch(
				new RegExp(`(?<![A-Za-z0-9_])${entry.piName}(?![A-Za-z0-9_])`),
			);
		}
	});

	it("keeps the pi tool names in the no-match hint on the pi host (#4682 F3)", async () => {
		const tool = createAstGrepSearchTool(makeClient());
		const result = await tool.execute(
			"no-match-pi",
			{ pattern: "foo($X)", lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: ".", host: "pi" },
		);
		const text = String(result.content[0].text);
		expect(text).toContain("symbol_search");
		expect(text).toContain("module_report");
		expect(text).not.toContain("pilens_");
	});

	// #4682 F4 (PR #4809 verify round 2): `index.ts` registers this tool for pi
	// with no `host` in ctx, so the tool's own default decides which names a pi
	// agent reads. Recurrence: `ctx.host ?? "pi"` flipped to `?? "mcp"` left
	// every other ast-grep case green while a pi caller read pilens_* names.
	it("defaults the no-match hint to the pi host when the caller names none (#4682 F4)", async () => {
		const tool = createAstGrepSearchTool(makeClient());
		const result = await tool.execute(
			"no-match-default-host",
			{ pattern: "foo($X)", lang: "typescript" },
			new AbortController().signal,
			null,
			{ cwd: "." },
		);
		const text = String(result.content[0].text);
		expect(text).toContain("symbol_search");
		expect(text).toContain("module_report");
		expect(text).not.toContain("pilens_");
	});

	it("runs dump mode through the search handler with the shared result contract", async () => {
		const dumpAst = vi
			.fn()
			.mockResolvedValue({ output: "program\n  identifier" });
		const tool = createAstGrepSearchTool(makeClient({ dumpAst }));
		const result = await tool.execute(
			"dump",
			{
				dump: true,
				pattern: "foo()",
				lang: "typescript",
			},
			new AbortController().signal,
			null,
			{ cwd: "." },
		);
		expect(dumpAst).toHaveBeenCalledWith("foo()", "typescript");
		expect(result).toMatchObject({
			content: [{ type: "text", text: "program\n  identifier" }],
			details: { mode: "dump", lang: "typescript", truncated: false },
		});
	});

	describe("error-path remediation hints", () => {
		it("appends a hint for an uncurated (raw stderr) search error", async () => {
			const tool = createAstGrepSearchTool(
				makeClient({
					search: vi.fn().mockResolvedValue({
						matches: [],
						error: "error: a value is required for '--rewrite <FIX>'",
					}),
				}),
			);
			const result = await tool.execute(
				"e1",
				{ pattern: "foo($X)", lang: "typescript" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(result.isError).toBe(true);
			const text = String(result.content[0].text);
			expect(text).toContain("error: a value is required");
			expect(text).toContain("Hint:");
		});

		it("renders the error hint with the MCP tool name and leaves raw stderr alone (#4682 F3)", async () => {
			const tool = createAstGrepSearchTool(
				makeClient({
					search: vi.fn().mockResolvedValue({
						matches: [],
						error: "error: raw ast_grep_search text from sg",
					}),
				}),
			);
			const result = await tool.execute(
				"e3",
				{ pattern: "foo($X)", lang: "typescript" },
				new AbortController().signal,
				null,
				{ cwd: ".", host: "mcp" },
			);
			expect(result.isError).toBe(true);
			const text = String(result.content[0].text);
			// The tool's own prose follows the host...
			expect(text).toContain("pilens_ast_grep_search with dump=true");
			// ...while the quoted stderr stays byte-identical: rewriting it would
			// corrupt the very bytes the model is diagnosing.
			expect(text).toContain("Error: error: raw ast_grep_search text from sg");
		});

		it("does not double up when the error is already curated (multiple AST nodes)", async () => {
			const curated =
				"Invalid AST pattern: ...\nOriginal error: Multiple AST nodes are detected";
			const tool = createAstGrepSearchTool(
				makeClient({
					search: vi.fn().mockResolvedValue({ matches: [], error: curated }),
				}),
			);
			const result = await tool.execute(
				"e2",
				{ pattern: "foo($X)", lang: "typescript" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(result.isError).toBe(true);
			const text = String(result.content[0].text);
			expect(text).toContain("Multiple AST nodes are detected");
			expect(text).not.toContain("Hint:");
		});
	});

	describe("maxMatches + groupByFile (refs #345)", () => {
		function matchAt(file: string, line: number, column = 0) {
			return {
				file,
				range: { start: { line, column }, end: { line, column: column + 3 } },
				text: "x",
				lines: "x",
			};
		}

		it("caps returned matches at maxMatches and pages by it", async () => {
			const matches = Array.from({ length: 5 }, (_, i) => matchAt("a.ts", i));
			const tool = createAstGrepSearchTool(
				makeClient({ search: vi.fn().mockResolvedValue({ matches }) }),
			);
			const result = await tool.execute(
				"m1",
				{ pattern: "foo($X)", lang: "typescript", maxMatches: 2 },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(result.details).toMatchObject({ matchCount: 2, hasMore: true });
			// pagination step follows maxMatches, not the default 50
			expect(String(result.content[0].text)).toContain("skip=2");
		});

		it("passes maxMatches above the formatter's historical 50-item default", async () => {
			const matches = Array.from({ length: 60 }, (_, i) => matchAt("a.ts", i));
			const formatMatches = vi.fn(
				(page: unknown[]) => `formatted-${page.length}`,
			);
			const tool = createAstGrepSearchTool(
				makeClient({
					search: vi.fn().mockResolvedValue({ matches }),
					formatMatches,
				}),
			);
			const result = await tool.execute(
				"m2-large",
				{ pattern: "foo($X)", lang: "typescript", maxMatches: 60 },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(String(result.content[0].text)).toContain("formatted-60");
			expect(result.details).toMatchObject({
				matchCount: 60,
				totalMatches: 60,
			});
			expect(formatMatches).toHaveBeenCalledWith(
				expect.any(Array),
				false,
				false,
				60,
			);
		});

		it("clamps maxMatches below 1 up to 1", async () => {
			const matches = Array.from({ length: 3 }, (_, i) => matchAt("a.ts", i));
			const tool = createAstGrepSearchTool(
				makeClient({ search: vi.fn().mockResolvedValue({ matches }) }),
			);
			const result = await tool.execute(
				"m2",
				{ pattern: "foo($X)", lang: "typescript", maxMatches: 0 },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(result.details).toMatchObject({ matchCount: 1, hasMore: true });
		});

		it("groupByFile renders one line per file with 1-based locations, not bodies", async () => {
			const matches = [
				matchAt("src/a.ts", 0, 4),
				matchAt("src/a.ts", 9, 2),
				matchAt("src/b.ts", 4, 0),
			];
			const formatMatches = vi.fn(() => "FULL-BODY-OUTPUT");
			const tool = createAstGrepSearchTool(
				makeClient({
					search: vi.fn().mockResolvedValue({ matches }),
					formatMatches,
				}),
			);
			const result = await tool.execute(
				"g1",
				{ pattern: "foo($X)", lang: "typescript", groupByFile: true },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			const text = String(result.content[0].text);
			expect(text).toContain("2 files, 3 matches:");
			expect(text).toContain(`${toDisplayPath("src/a.ts")} (2): L1:5, L10:3`);
			expect(text).toContain(`${toDisplayPath("src/b.ts")} (1): L5:1`);
			expect(text).not.toContain("FULL-BODY-OUTPUT");
			expect(formatMatches).not.toHaveBeenCalled();
			expect(result.details).toMatchObject({ groupByFile: true });
		});

		it("renders grouped file locations natively on win32 while file keys stay POSIX", async () => {
			const matches = [matchAt("src/a.ts", 0, 4)];
			const tool = createAstGrepSearchTool(
				makeClient({
					search: vi.fn().mockResolvedValue({ matches }),
				}),
			);
			await withPlatform("win32", async () => {
				const result = await tool.execute(
					"g-win32",
					{ pattern: "foo($X)", lang: "typescript", groupByFile: true },
					new AbortController().signal,
					null,
					{ cwd: "." },
				);
				const text = String(result.content[0].text);
				expect(text).toContain(`${toDisplayPath("src/a.ts")} (1): L1:5`);
				expect(asSearchDetails(result.details).matchLocations?.[0]?.file).toBe(
					"src/a.ts",
				);
				expect(asSearchDetails(result.details).searchReads?.[0]?.file).toBe(
					"src/a.ts",
				);
			});
		});

		it("reports groupByFile=false in details when not requested", async () => {
			const tool = createAstGrepSearchTool(
				makeClient({
					search: vi.fn().mockResolvedValue({ matches: [matchAt("a.ts", 0)] }),
					formatMatches: () => "body",
				}),
			);
			const result = await tool.execute(
				"g2",
				{ pattern: "foo($X)", lang: "typescript" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(result.details).toMatchObject({ groupByFile: false });
		});
	});
});

// Recurrence: #6776 — a script could not tell "nothing there" from "not
// checked", and pi does not validate the data against the schema, so this does.
describe("typed result for scripts", () => {
	const real = new AstGrepClient();
	const found = (count: number) =>
		Array.from({ length: count }, (_, i) => ({
			file: "src/a.ts",
			range: {
				start: { line: i, column: 2 },
				end: { line: i, column: 5 },
			},
			text: i === 0 ? "x".repeat(120) : "hit()",
		}));

	async function run(
		params: Record<string, unknown>,
		overrides: Parameters<typeof makeClient>[0] = {},
		ctx: { host?: "pi" | "mcp"; signal?: AbortSignal } = {},
	) {
		const env = setupTestEnvironment("pi-lens-sg-data-");
		try {
			createTempFile(env.tmpDir, "src/a.ts", "");
			createTempFile(env.tmpDir, "src/b.tsx", "");
			const tool = createAstGrepSearchTool(
				makeClient({
					formatMatches: real.formatMatches.bind(real),
					...overrides,
				}),
			);
			const result = (await tool.execute(
				"data",
				{ pattern: "foo($X)", lang: "typescript", ...params },
				new AbortController().signal,
				null,
				{ cwd: env.tmpDir, ...ctx },
			)) as {
				content: Array<{ text: string }>;
				isError?: boolean;
				structuredContent?: ToolData;
			};
			const data = result.structuredContent;
			if (data) expect(Value.Check(tool.outputSchema, data)).toBe(true);
			return { text: result.content[0]?.text ?? "", data, result };
		} finally {
			env.cleanup();
		}
	}
	const search = (count: number) => ({
		search: vi.fn().mockResolvedValue({ matches: found(count) }),
	});
	const lines = (text: string) =>
		text.split("\n").filter((line) => line.startsWith("src/a.ts:"));
	const asLines = (data: ToolData | undefined) =>
		data?.items.map((row) =>
			[row.file, row.line, row.col].join(":").concat(": ", row.message ?? ""),
		);

	it("ok: the rows are the lines of the text, cut the same way", async () => {
		const { text, data } = await run({}, search(2));
		expect(data?.status).toBe("ok");
		expect(data?.page).toBeUndefined();
		expect(data?.items[0]?.message).toBe("x".repeat(100).concat("..."));
		expect(asLines(data)).toEqual(lines(text));
	});

	it("ok: a cut list says so in page, like the text", async () => {
		const { text, data } = await run({ maxMatches: 2, skip: 1 }, search(5));
		expect(asLines(data)).toEqual(lines(text));
		expect(data?.page).toEqual({ returned: 2, total: 5, next: 3 });
		expect(text).toContain("Use skip=3");
	});

	it("ok: a page past the end of the list is not empty", async () => {
		const { data } = await run({ skip: 9 }, search(2));
		expect(data).toMatchObject({
			status: "ok",
			items: [],
			page: { returned: 0, total: 2 },
		});
	});

	it("ok: a raw rule gives the same rows", async () => {
		const { text, data } = await run(
			{ rule: "id: r" },
			{
				searchWithRule: vi
					.fn()
					.mockResolvedValue({ matches: found(2), totalMatches: 2 }),
			},
		);
		expect(asLines(data)).toEqual(lines(text));
	});

	it("empty: everything asked about was searched", async () => {
		const { text, data } = await run({}, search(0));
		expect(text).toContain("No matches found");
		expect(data).toEqual({ status: "empty", items: [], notChecked: [] });
	});

	it("unavailable: a missing path with no match is not empty", async () => {
		const { text, data } = await run(
			{ paths: ["src/a.ts", "gone.ts"] },
			search(0),
		);
		expect(text).toContain("not found on disk: gone.ts");
		expect(data).toMatchObject({
			status: "unavailable",
			notChecked: [{ what: "gone.ts", reason: "not found on disk" }],
		});
	});

	it("unavailable: no CLI and an aborted call", async () => {
		const noCli = await run({}, { ensureAvailable: async () => false });
		expect(noCli.data?.status).toBe("unavailable");
		const aborted = await run({}, {}, { signal: AbortSignal.abort() });
		expect(aborted.data?.status).toBe("unavailable");
	});

	it("error: a refusal carries the text and stays isError", async () => {
		const { text, data, result } = await run(
			{},
			{ search: vi.fn().mockResolvedValue({ matches: [], error: "boom" }) },
		);
		expect(result.isError).toBe(true);
		expect(data).toEqual({
			status: "error",
			items: [],
			notChecked: [{ what: "call", reason: text }],
		});
	});

	it("empty: no match at all stays empty with a skip", async () => {
		const { data } = await run({ skip: 1 }, search(0));
		expect(data?.status).toBe("empty");
	});

	it("unavailable: a gap added past the end of a list", () => {
		const past = answeredData([], [], { returned: 0, total: 2 });
		expect(
			addNotChecked(past, { what: "sgconfig", reason: "not used" }).status,
		).toBe("unavailable");
	});

	// A report as `SgRunner` gives it; the paths are the ones the tool passed.
	const reporting = (
		report: (paths: string[]) => Partial<SgFileReport>,
		matches: ReturnType<typeof found> = [],
	) => {
		const answer = (paths: string[]) => ({
			totalMatches: 0,
			truncated: false,
			matches,
			files: [{ read: [], unread: [], skipped: 0, ...report(paths) }],
		});
		return {
			search: vi.fn(async (_p: string, _l: string, paths: string[]) =>
				answer(paths),
			),
			searchWithRule: vi.fn(async (_r: string, paths: string[]) =>
				answer(paths),
			),
		};
	};
	const readAs =
		(language: string, rules?: number) =>
		([file = ""]: string[]) => ({ read: [{ file, language, rules }] });
	const named = { paths: ["src/b.tsx"] };
	const tsx = path.join("src", "b.tsx");

	it("unavailable: a named file of another language was not searched", async () => {
		const { text, data } = await run(named, reporting(readAs("Tsx")));
		expect(text.split("\n")).toContain(
			"⚠ Skipped, not a typescript file: ".concat(tsx),
		);
		expect(data).toMatchObject({
			status: "unavailable",
			notChecked: [{ what: tsx, reason: "not a typescript file" }],
		});
	});

	it.each([
		[
			"a file with a match",
			reporting(readAs("Tsx"), [{ ...found(1)[0], file: "src/b.tsx" }]),
		],
		["an HTML file with scripts", reporting(readAs("Html"))],
		["a file a rule applied to", reporting(readAs("Tsx", 1))],
		[
			"an empty file",
			reporting(([file = ""]) => ({
				unread: [{ file, reason: "emptyFile" }],
				skipped: 1,
			})),
		],
		["names lost to the output cap", reporting(() => ({ namesLost: true }))],
		["no report", { search: vi.fn().mockResolvedValue({ matches: [] }) }],
	])("adds no row for %s", async (_name, overrides) => {
		const { data } = await run(named, overrides);
		expect(data?.notChecked).toEqual([]);
	});

	it("says a rule that left a file of its language out did not apply", async () => {
		const { data } = await run(
			{ ...named, rule: "id: r\nlanguage: tsx" },
			reporting(readAs("Tsx", 0)),
		);
		expect(data?.notChecked).toEqual([
			{ what: tsx, reason: "the rule does not apply to it" },
		]);
	});

	it("counts the unread files of a folder and names up to three", async () => {
		const unread = ["d", "c", "b", "a"].map((file) => ({
			file: path.resolve(file),
			reason: "permissionDenied",
		}));
		const { data } = await run(
			{ paths: ["src"] },
			reporting(() => ({ unread, skipped: 4 })),
		);
		expect(data?.notChecked[0]?.what).toMatch(
			/^4 files \(.*a, .*b, .*c, \.\.\.\)$/,
		);
		const countOnly = await run(
			{ paths: ["src"] },
			reporting(() => ({ skipped: 1 })),
		);
		expect(countOnly.data?.notChecked).toEqual([
			{ what: "1 file", reason: "could not be read" },
		]);
	});

	it("gives MCP no data, on a good call and a failed one", async () => {
		for (const overrides of [
			search(1),
			{ ensureAvailable: async () => false },
		]) {
			const { result } = await run({}, overrides, { host: "mcp" });
			expect(result).not.toHaveProperty("structuredContent");
		}
	});
});
