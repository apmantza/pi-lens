import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	makeRunnerCtx,
	type RunnerCtxOverrides,
} from "../../../support/runner-ctx.js";
import { installLspServiceDouble } from "../../../support/lsp-service-seam.js";
import { pinFixtureHome, setupTestEnvironment } from "../../test-utils.js";
import { plantGateConfig } from "../../../support/gate-config-fixtures.js";
import { RuntimeCoordinator } from "../../../../clients/runtime-coordinator.js";

const { mockAuxiliaryLspPublished, fsSyncOverrides } = vi.hoisted(() => ({
	mockAuxiliaryLspPublished: vi.fn().mockResolvedValue(false),
	// #2324 R3-B: `vi.spyOn` cannot redefine a `node:fs` ESM namespace export
	// ("Module namespace is not configurable"). Route `statSync`/`readFileSync`
	// through an overridable indirection instead — real `node:fs` by default
	// for every OTHER test in this file, throwing only when a test sets its
	// own override, always reset to undefined afterward.
	fsSyncOverrides: {
		statSync: undefined as ((...args: unknown[]) => unknown) | undefined,
		readFileSync: undefined as ((...args: unknown[]) => unknown) | undefined,
	},
}));

vi.mock("node:fs", async () => {
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
	return {
		...actual,
		statSync: (...args: unknown[]) =>
			fsSyncOverrides.statSync
				? fsSyncOverrides.statSync(...args)
				: // biome-ignore lint/suspicious/noExplicitAny: node:fs overload set
					(actual.statSync as any)(...args),
		readFileSync: (...args: unknown[]) =>
			fsSyncOverrides.readFileSync
				? fsSyncOverrides.readFileSync(...args)
				: // biome-ignore lint/suspicious/noExplicitAny: node:fs overload set
					(actual.readFileSync as any)(...args),
	};
});

// Mock heavy dependencies before importing the runner

vi.mock("../../../../clients/dispatch/runners/yaml-rule-parser.js", () => ({
	// #5258: an empty catalog checked nothing, so a run that is to read as
	// checked needs one loaded rule.
	loadYamlRules: vi
		.fn()
		.mockReturnValue([
			{ id: "noop", language: "TypeScript", rule: { kind: "program" } },
		]),
	// #3053 round 2 F3: the fold's shared `ast-grep-catalog.ts` calls this for
	// every "project"-origin source (`buildEffectiveAstGrepCatalog`), which
	// `evaluateAstGrepRules` now reaches transitively — no case in this file
	// creates a project rules dir today, so the gap was silent, but any
	// future one would hit vitest's "No export defined on the mock" instead
	// of a clean empty-array skip.
	loadYamlRulesFresh: vi.fn().mockReturnValue([]),
	isOverlyBroadPattern: vi.fn().mockReturnValue(false),
	isStructuredRule: vi.fn().mockReturnValue(false),
	calculateRuleComplexity: vi.fn().mockReturnValue(1),
	MAX_BLOCKING_RULE_COMPLEXITY: 10,
}));

vi.mock("../../../../clients/package-root.js", () => ({
	resolvePackagePath: vi.fn().mockReturnValue(process.cwd()),
}));

function createCtx(filePath: string, overrides: RunnerCtxOverrides = {}) {
	return makeRunnerCtx(filePath, path.dirname(filePath), {
		blockingOnly: false,
		// Default to the fallback path: the ast-grep LSP supersedes this runner
		// when its binary is available (#239 Phase 2), so to exercise napi's own
		// matching we simulate the binary being ABSENT. The gate is tested
		// explicitly below by overriding hasTool.
		hasTool: async (cmd: string) => cmd !== "ast-grep",
		...overrides,
	});
}

function mockWorkingSgLoad(): void {
	vi.doMock("@ast-grep/napi", () => ({
		ts: {
			parse: vi.fn().mockReturnValue({
				root: () => ({
					children: () => [],
					kind: () => "program",
					range: () => ({
						start: { line: 0, column: 0 },
						end: { line: 1, column: 0 },
					}),
					findAll: () => [],
				}),
			}),
		},
		// #2324 R2-B: declared but undefined, matching an addon build that
		// dropped a grammar (#2215) — `getLang` must read this as "no parser
		// for html", not throw on an undeclared mock export.
		html: undefined,
	}));
}

/**
 * `vi.resetModules()` re-evaluates `clients/lsp/index.ts`, whose import-time
 * configure replaces the lifecycle, so the double goes in AFTER every reset and
 * before the subject import (tests/support/lsp-service-seam.ts, step 2).
 */
async function resetModulesWithAuxiliaryPublished(): Promise<void> {
	vi.resetModules();
	await installLspServiceDouble({
		hasServerPublishedForFileRoot: mockAuxiliaryLspPublished,
	});
}

// Every case installs its own @ast-grep/napi double; resetModules does not clear
// the mock registry, so drop it after each case (#2883).
afterEach(() => {
	vi.doUnmock("@ast-grep/napi");
	vi.doUnmock("../../../../clients/dispatch/ast-grep-catalog.js");
});

describe("ast-grep-napi runner — LSP supersede gate (#239 Phase 2)", () => {
	beforeEach(async () => {
		await resetModulesWithAuxiliaryPublished();
		mockAuxiliaryLspPublished.mockResolvedValue(false);
	});

	it("runs until the bundled LSP completes its first root publication", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-gate-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const r = arr.sort();\n"); // would match no-sort-without-comparator
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("succeeded");
			expect(result.diagnostics).toHaveLength(0);
		} finally {
			env.cleanup();
		}
	});

	it("runs when the launcher binary and PATH are unavailable and no client is live", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-gate-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("succeeded");
		} finally {
			env.cleanup();
		}
	});

	it("skips after the ast-grep LSP completes its first root publication", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-gate-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
		} finally {
			env.cleanup();
		}
	});

	// The fallback-RUNS direction (binary absent → napi matches) is covered
	// comprehensively by ast-grep-sonar-rules.test.ts, whose ctx now defaults to
	// hasTool('ast-grep') === false. Asserting it here too would require a working
	// @ast-grep/napi mock and collides with the doMock in the skip-path suite.
});

describe("ast-grep-napi runner — late-auxiliary dedupe (#2324 F3/R2)", () => {
	beforeEach(async () => {
		await resetModulesWithAuxiliaryPublished();
		mockAuxiliaryLspPublished.mockResolvedValue(false);
	});

	// #2324 R2-A: production can NEVER see a pending pair for THIS touch by
	// the time napi's clear runs — the wait that marks a pair for this touch
	// takes up to its own grace budget (~1800ms), strictly LONGER than napi's
	// Gate-B check plus rule evaluation. Any pair visible here is therefore a
	// LEFTOVER from an EARLIER touch, describing a PREVIOUS revision this
	// fresh evaluation supersedes — clearing it is correct. The mark-vs-clear
	// RACE for THIS touch's own pair is closed on the OTHER side, in
	// service-aux-grace.test.ts, where the aux-grace wait consults
	// `napiFallbackCoveredSince` before it ever marks.
	it("clears a leftover pending pair from an earlier touch once it actually evaluates rules", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-dedupe-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			// A leftover pair from an EARLIER touch, still undelivered.
			pendingAux.markPendingAuxiliaryCoverage(filePath, ["ast-grep"]);
			expect(pendingAux.hasPendingAuxiliaryCoverage(filePath, "ast-grep")).toBe(
				true,
			);

			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("succeeded");

			// This fresh evaluation supersedes the leftover pair.
			expect(pendingAux.hasPendingAuxiliaryCoverage(filePath, "ast-grep")).toBe(
				false,
			);
			pendingAux.resetPendingAuxiliaryCoverage();
		} finally {
			env.cleanup();
		}
	});

	it("clears a same-session tagged leftover pair once it evaluates rules (#6427 HKOGK)", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-dedupe-tagged-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			pendingAux.markPendingAuxiliaryCoverage(
				filePath,
				["ast-grep"],
				Date.now(),
				undefined,
				undefined,
				undefined,
				"auxiliary",
				"session-x",
			);

			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, {
					hasTool: async () => false,
					sessionId: "session-x",
				}) as any,
			);
			expect(result.status).toBe("succeeded");
			expect(pendingAux.pendingAuxiliaryCoverageSize()).toBe(0);
			pendingAux.resetPendingAuxiliaryCoverage();
		} finally {
			env.cleanup();
		}
	});

	// #2324 R2-B: the clear/record must sit AFTER every early-return skip —
	// loadSg failure, missing file, unresolved language, stat/size/read/parse
	// failure — not at Gate B's decision point. A run that never reaches rule
	// evaluation did not actually cover the file, so it must not consume a
	// pending pair a genuine late LSP delivery still needs. Reproduces the
	// reviewer's probe: an .html file the mocked sg module has no parser for
	// (`mockWorkingSgLoad` only registers `ts`), so `getLang` returns
	// undefined and napi skips before ever touching rules.
	it("preserves a pending late-auxiliary pair when napi never reaches rule evaluation", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-dedupe-");
		try {
			const filePath = path.join(env.tmpDir, "file.html");
			fs.writeFileSync(
				filePath,
				"<div>unparsed by the mocked sg module</div>\n",
			);
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			pendingAux.markPendingAuxiliaryCoverage(filePath, ["ast-grep"]);
			expect(pendingAux.hasPendingAuxiliaryCoverage(filePath, "ast-grep")).toBe(
				true,
			);

			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");

			// Napi never evaluated a rule for this file — the pending pair, and
			// the LSP's legitimate late delivery it represents, must survive.
			expect(pendingAux.hasPendingAuxiliaryCoverage(filePath, "ast-grep")).toBe(
				true,
			);
			pendingAux.resetPendingAuxiliaryCoverage();
		} finally {
			env.cleanup();
		}
	});
});

describe("ast-grep-napi runner — skip paths", () => {
	beforeEach(async () => {
		await resetModulesWithAuxiliaryPublished();
	});

	it("skips unsupported file extensions", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-");
		try {
			const filePath = path.join(env.tmpDir, "file.py");
			fs.writeFileSync(filePath, "print('hello')\n");

			// Mock @ast-grep/napi so loadSg succeeds
			vi.doMock("@ast-grep/napi", () => ({
				ts: { parse: vi.fn() },
				js: { parse: vi.fn() },
				tsx: { parse: vi.fn() },
				css: { parse: vi.fn() },
				html: { parse: vi.fn() },
			}));

			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const runner = mod.default;
			const result = await runner.run(createCtx(filePath) as any);
			expect(result.status).toBe("skipped");
		} finally {
			env.cleanup();
		}
	});

	it("skips when @ast-grep/napi cannot be loaded", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");

			vi.doMock("@ast-grep/napi", () => {
				throw new Error("module not found");
			});

			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const runner = mod.default;
			const result = await runner.run(createCtx(filePath) as any);
			expect(result.status).toBe("skipped");
			expect(result.diagnostics).toHaveLength(0);
		} finally {
			env.cleanup();
		}
	});

	it("skips when file does not exist", async () => {
		vi.doMock("@ast-grep/napi", () => ({
			ts: { parse: vi.fn() },
			js: { parse: vi.fn() },
			tsx: { parse: vi.fn() },
			css: { parse: vi.fn() },
			html: { parse: vi.fn() },
		}));

		const mod =
			await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
		const runner = mod.default;
		const result = await runner.run(createCtx("/nonexistent/file.ts") as any);
		expect(result.status).toBe("skipped");
	});

	it("returns succeeded with no diagnostics when no rules are loaded", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");

			const mockParse = vi.fn().mockReturnValue({
				root: vi.fn().mockReturnValue({
					children: vi.fn().mockReturnValue([]),
					kind: vi.fn().mockReturnValue("program"),
					range: vi.fn().mockReturnValue({
						start: { line: 0, column: 0 },
						end: { line: 1, column: 0 },
					}),
					findAll: vi.fn().mockReturnValue([]),
				}),
			});

			vi.doMock("@ast-grep/napi", () => ({
				ts: { parse: mockParse },
				js: { parse: mockParse },
				tsx: { parse: mockParse },
				css: { parse: mockParse },
				html: { parse: mockParse },
			}));

			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const runner = mod.default;
			const result = await runner.run(createCtx(filePath) as any);
			expect(result.diagnostics).toHaveLength(0);
			expect(["skipped", "succeeded"]).toContain(result.status);
		} finally {
			env.cleanup();
		}
	});
});

describe("ast-grep-napi rule-policy scan admission", () => {
	it("does not evaluate a rule on an ignored path", async () => {
		await resetModulesWithAuxiliaryPublished();
		const findAll = vi.fn().mockReturnValue([]);
		vi.doMock("../../../../clients/dispatch/ast-grep-catalog.js", () => ({
			buildEffectiveAstGrepCatalog: () => {
				const rule = {
					id: "fake-rule",
					language: "typescript",
					severity: "warning",
					rule: { pattern: "$X" },
				};
				return {
					sources: [{ source: "test", rules: [rule] }],
					effectiveRules: new Map([[rule.id, { rule }]]),
				};
			},
		}));
		const mod =
			await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
		const result = mod.evaluateAstGrepRules(
			"/fake/vendorish/file.ts",
			{ findAll } as any,
			"/fake",
			"jsts",
			{
				projectRoot: "/fake",
				rulePolicy: { "fake-rule": { ignorePaths: ["vendorish/**"] } },
			},
		);
		expect(result).toEqual([]);
		expect(findAll).not.toHaveBeenCalled();
	});

	// Recurrence (#5408 slice 2): the linter-overlap suppression asked a private
	// `hasEslintConfig` climb; it now asks the seam, so an ESLint config the seam
	// sees is the only thing that suppresses a rule ESLint also covers.
	it.each([
		["with an eslint config the overlapping rule is not evaluated", true],
		["without one the overlapping rule is evaluated", false],
	])("%s", async (_name, planted) => {
		await resetModulesWithAuxiliaryPublished();
		const { home } = pinFixtureHome("5408-s2-ast-overlap");
		const proj = path.join(home, "proj");
		fs.mkdirSync(proj, { recursive: true });
		if (planted) plantGateConfig("eslint", proj);
		const findAll = vi.fn().mockReturnValue([]);
		vi.doMock("../../../../clients/dispatch/ast-grep-catalog.js", () => ({
			buildEffectiveAstGrepCatalog: () => {
				const rule = {
					id: "no-cond-assign",
					language: "typescript",
					severity: "warning",
					rule: { pattern: "if ($A = $B) {}" },
				};
				return {
					sources: [{ source: "test", rules: [rule] }],
					effectiveRules: new Map([[rule.id, { rule }]]),
				};
			},
		}));
		const mod =
			await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
		mod.evaluateAstGrepRules(
			path.join(proj, "a.ts"),
			{ findAll } as any,
			proj,
			"jsts",
			{ projectRoot: proj },
		);
		expect(findAll).toHaveBeenCalledTimes(planted ? 0 : 1);
	});
});

describe("ast-grep-napi runner — real shipped rule", () => {
	it("loads and matches no-sort-without-comparator through the real YAML parser", async () => {
		vi.resetModules();
		mockAuxiliaryLspPublished.mockResolvedValue(false);
		vi.doUnmock("../../../../clients/dispatch/runners/yaml-rule-parser.js");
		vi.doUnmock("../../../../clients/package-root.js");
		// Earlier skip-path cases install per-test NAPI mocks. Replace any
		// lingering doMock registration with the package's real implementation.
		vi.doMock("@ast-grep/napi", async (importOriginal) => importOriginal());
		// The seam install evaluates the facade's graph, so it comes AFTER the
		// unmocks above: a graph evaluated under a lingering mock caches it.
		await installLspServiceDouble({
			hasServerPublishedForFileRoot: mockAuxiliaryLspPublished,
		});
		const env = setupTestEnvironment("pi-lens-ast-grep-real-rule-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const sorted = values.sort();\n");
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			expect(await mod.loadSg()).toBeDefined();

			const result = await mod.default.run(
				createCtx(filePath, {
					cwd: env.tmpDir,
					hasTool: async () => false,
				}) as any,
			);

			expect(result.status).toBe("succeeded");
			expect(result.diagnostics.map((diagnostic) => diagnostic.rule)).toContain(
				"no-sort-without-comparator",
			);
		} finally {
			env.cleanup();
		}
	}, 30_000);
});

describe("ast-grep-napi runner — metadata", () => {
	it("has expected runner id and appliesTo", async () => {
		await resetModulesWithAuxiliaryPublished();
		const mod =
			await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
		const runner = mod.default;
		expect(runner.id).toBe("ast-grep-napi");
		expect(runner.appliesTo).toContain("jsts");
	});
});

// #2324 F2/R2-C: the residual "published once, silent now" loss is a bounded
// `aux-runner-findings-lost` degradation, not a re-run. Neutering the branch
// that records it must turn this test red — the finding the review round
// caught was that no test referenced the record at all, so the branch could
// be deleted with the suite staying green.
describe("ast-grep-napi runner — aux-runner-findings-lost degradation (#2324 R2-C)", () => {
	beforeEach(async () => {
		await resetModulesWithAuxiliaryPublished();
		mockAuxiliaryLspPublished.mockResolvedValue(false);
	});

	// Recurrence (#4484 round 4, verify note on Gate B): the skip carried no
	// reason, so `reachedNoVerdict` read it as no verdict, and a napi blocker
	// recorded before the ast-grep server first published stayed recorded
	// after the agent fixed it.
	it("states why Gate B skips, so the skip is a verdict (#4484 round 4)", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-gate-b-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const { reachedNoVerdict } =
				await import("../../../../clients/dispatch/types.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(result.skipReason).toBe("covered-by-primary");
			expect(reachedNoVerdict(result)).toBe(false);
			// Round 7 (P33): the verdict names the lane it relies on.
			expect(result.coveredBy).toEqual({
				runnerId: "lsp",
				serverId: "ast-grep",
			});
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#4484 round 5, verify note on Gate B): with an earlier
	// touch's coverage still pending, the server is silent for these bytes,
	// yet the skip stated `covered-by-primary`. That verdict retired napi's
	// recorded blockers while nothing had read the current bytes.
	it("states no reason when Gate B skips on pending coverage, so the skip is no verdict (#4484 round 5)", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-gate-b-pending-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			pendingAux.markPendingAuxiliaryCoverage(filePath, ["ast-grep"]);
			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const { reachedNoVerdict } =
				await import("../../../../clients/dispatch/types.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(result.skipReason).toBeUndefined();
			expect(result.coveredBy).toBeUndefined();
			expect(reachedNoVerdict(result)).toBe(true);
			pendingAux.resetPendingAuxiliaryCoverage();
		} finally {
			env.cleanup();
		}
	});

	it("treats a same-session tagged pending pair as pending in Gate B (#6427 HKOGK)", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-gate-b-tagged-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const ledger = await import("../../../../clients/degradation-ledger.js");
			ledger.resetDegradationLedger();
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			pendingAux.markPendingAuxiliaryCoverage(
				filePath,
				["ast-grep"],
				Date.now(),
				undefined,
				undefined,
				undefined,
				"auxiliary",
				"session-x",
			);
			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const { reachedNoVerdict } =
				await import("../../../../clients/dispatch/types.js");
			const result = await mod.default.run(
				createCtx(filePath, {
					hasTool: async () => false,
					sessionId: "session-x",
				}) as any,
			);
			expect(result.status).toBe("skipped");
			expect(result.skipReason).toBeUndefined();
			expect(result.coveredBy).toBeUndefined();
			expect(reachedNoVerdict(result)).toBe(true);
			expect(
				ledger
					.getDegradationSummary()
					.find((g) => g.kind === "aux-runner-findings-lost")?.count,
			).toBe(1);
			pendingAux.resetPendingAuxiliaryCoverage();
			ledger.resetDegradationLedger();
		} finally {
			env.cleanup();
		}
	});

	// #6420 C3.1: a settle that hit its 3000 ms bound with an unanswered
	// ast-grep pair consumed it, so the next dispatch's Gate B read
	// covered-by-primary where master (pair re-armed) read inconclusive.
	it("stays inconclusive after a settle bound restored the pending ast-grep pair (#6420 C3.1)", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-gate-b-settle-");
		vi.useFakeTimers();
		const ledger = await import("../../../../clients/degradation-ledger.js");
		ledger.resetDegradationLedger();
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const { collectSettledLateAnswers, LATE_AUX_SETTLE_BOUND_MS } =
				await import("../../../../clients/late-answer-drain.js");
			pendingAux.markPendingAuxiliaryCoverage(
				filePath,
				["ast-grep"],
				Date.now() - 2000,
			);
			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const { reachedNoVerdict } =
				await import("../../../../clients/dispatch/types.js");
			const { CacheManager } =
				await import("../../../../clients/cache-manager.js");
			const settle = collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "gate-b-settle-session",
				signal: undefined,
				isCurrent: () => true,
				runtime: new RuntimeCoordinator(),
				cacheManager: new CacheManager(false),
				lensGuardEnabled: false,
			});
			await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
			expect(await settle).toBeUndefined();
			expect(pendingAux.hasPendingAuxiliaryCoverage(filePath, "ast-grep")).toBe(
				true,
			);
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(result.skipReason).toBeUndefined();
			expect(result.coveredBy).toBeUndefined();
			expect(reachedNoVerdict(result)).toBe(true);
			pendingAux.resetPendingAuxiliaryCoverage();
			ledger.resetDegradationLedger();
		} finally {
			vi.useRealTimers();
			env.cleanup();
		}
	});

	// Recurrence (#4484 round 6, verify probe P27): Gate B's verdict counted
	// for napi's whole record, but on a ranged edit the server's gate withholds
	// a blocking finding outside the edit, under another identity. A napi
	// blocker outside the edit retired while still on disk.
	it("says Gate B's verdict covers only the edit on a ranged dispatch, and the whole file otherwise (#4484 round 6)", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-gate-b-scope-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\nconst y = 2;\n");
			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const ranged = await mod.default.run(
				createCtx(filePath, {
					hasTool: async () => false,
					blockingOnly: true,
					modifiedRanges: [{ start: 2, end: 2 }],
				}) as any,
			);
			expect(ranged.skipReason).toBe("covered-by-primary");
			expect(ranged.editScopedVerdict).toBe(true);
			const whole = await mod.default.run(
				createCtx(filePath, {
					hasTool: async () => false,
					blockingOnly: true,
				}) as any,
			);
			expect(whole.skipReason).toBe("covered-by-primary");
			expect(whole.editScopedVerdict).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#4509, probes P42 and P38): under Gate B napi never ran
	// again, and the server's copy has another identity, so a napi blocker
	// the carry could not place (a fixed line after a cut-off edit, an
	// unaligned write) stayed pinned for the session. While napi holds a
	// recorded blocker it runs, and its run names the lane it overlaps.
	it("runs under Gate B while it holds a recorded blocker, naming the covering lane (#4509)", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-gate-b-recorded-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const recorded = await mod.default.run(
				createCtx(filePath, {
					hasTool: async () => false,
					recordedRunnerIds: new Set(["ast-grep-napi"]),
				}) as any,
			);
			expect(recorded.status).not.toBe("skipped");
			expect(recorded.coveredBy).toEqual({
				runnerId: "lsp",
				serverId: "ast-grep",
			});
			// Another runner's record does not make napi run.
			const other = await mod.default.run(
				createCtx(filePath, {
					hasTool: async () => false,
					recordedRunnerIds: new Set(["lsp"]),
				}) as any,
			);
			expect(other.skipReason).toBe("covered-by-primary");
			// With the server not covering the file, a run names no lane.
			mockAuxiliaryLspPublished.mockResolvedValue(false);
			const alone = await mod.default.run(
				createCtx(filePath, {
					hasTool: async () => false,
					recordedRunnerIds: new Set(["ast-grep-napi"]),
				}) as any,
			);
			expect(alone.status).not.toBe("skipped");
			expect(alone.coveredBy).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	it("records the loss when Gate B skips on a leftover pending pair", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-loss-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			// #2324 R2-C: dynamically imported AFTER vi.resetModules() so this is
			// the SAME module instance (and the same ledger state) the runner
			// module below resolves — a static top-of-file import would bind to
			// a stale pre-reset instance and this test would fail for the wrong
			// reason.
			const ledger = await import("../../../../clients/degradation-ledger.js");
			ledger.resetDegradationLedger();
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			// A leftover pair from an earlier touch — by R2-A's ordering, the
			// only shape a pair can take by the time this synchronous check
			// runs (this touch's own mark, if any, is decided strictly later).
			pendingAux.markPendingAuxiliaryCoverage(filePath, ["ast-grep"]);

			// Gate B: the per-file publication gate reads "published" (a prior
			// touch's publication), so napi is about to skip.
			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");

			const group = ledger
				.getDegradationSummary()
				.find((g) => g.kind === "aux-runner-findings-lost");
			expect(group).toBeDefined();
			expect(group?.count).toBe(1);
			expect(group?.latestReasons[0]?.subject).toBe("ast-grep");
			// The reason must describe an EARLIER-touch leftover, not this
			// touch's own aux-grace outcome — R2-C's corrected claim.
			expect(group?.latestReasons[0]?.reason).toContain("EARLIER touch");
			pendingAux.resetPendingAuxiliaryCoverage();
			ledger.resetDegradationLedger();
		} finally {
			env.cleanup();
		}
	});

	it("keeps the complete diagnostic before a 200-character file path (#3704/#3696)", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-long-loss-");
		try {
			const filePath = path.join(env.tmpDir, `file-${"x".repeat(180)}.ts`);
			fs.writeFileSync(filePath, "const x = 1;\n");
			const ledger = await import("../../../../clients/degradation-ledger.js");
			ledger.resetDegradationLedger();
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			pendingAux.markPendingAuxiliaryCoverage(filePath, ["ast-grep"]);
			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);

			const reason = ledger
				.getDegradationSummary()
				.find((g) => g.kind === "aux-runner-findings-lost")
				?.latestReasons[0]?.reason;
			expect(reason).toContain("Gate B skipped napi:");
			expect(reason).toContain("EARLIER touch");
			expect(reason).toContain("prior publication satisfies per-file gate");
			// incrementDegradationCount appends its bounded count suffix after
			// truncateForLedger's 200-character reason field.
			expect(reason?.length).toBeLessThanOrEqual(212);
			expect(reason?.endsWith("(count: 1)")).toBe(true);
			expect(reason?.startsWith("Gate B skipped napi:")).toBe(true);
			pendingAux.resetPendingAuxiliaryCoverage();
			ledger.resetDegradationLedger();
		} finally {
			env.cleanup();
		}
	});

	it("does not record the loss when no pending pair exists (a clean skip)", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-loss-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const ledger = await import("../../../../clients/degradation-ledger.js");
			ledger.resetDegradationLedger();
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();

			mockAuxiliaryLspPublished.mockResolvedValue(true);
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(
				ledger
					.getDegradationSummary()
					.find((g) => g.kind === "aux-runner-findings-lost"),
			).toBeUndefined();
			ledger.resetDegradationLedger();
		} finally {
			env.cleanup();
		}
	});
});

// #2324 R3-B: the R2-A ordering fix depends on the PRODUCER write
// (`recordNapiFallbackCoverage`) actually firing when napi evaluates rules,
// and NOT firing on any of napi's early-return skips. The prior round's
// tests only exercised the CONSUMER side (`hasPendingAuxiliaryCoverage`
// after a manually pre-marked pair), so no-opping the producer write left
// every existing test green — this pins the write directly.
describe("ast-grep-napi runner — napiFallbackCoveredSince producer pin (#2324 R3-B)", () => {
	beforeEach(async () => {
		await resetModulesWithAuxiliaryPublished();
		mockAuxiliaryLspPublished.mockResolvedValue(false);
	});

	it("ARM A: records coverage after a real rule evaluation", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-r3b-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const before = Date.now();

			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).not.toBe("skipped");
			expect(pendingAux.napiFallbackCoveredSince(filePath, before)).toBe(true);
			pendingAux.resetPendingAuxiliaryCoverage();
		} finally {
			env.cleanup();
		}
	});

	it("ARM B1: does not record coverage when loadSg fails", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-r3b-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const before = Date.now();

			vi.doMock("@ast-grep/napi", () => {
				throw new Error("native module failed");
			});
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(pendingAux.napiFallbackCoveredSince(filePath, before)).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("ARM B2: does not record coverage when the file does not exist", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-r3b-");
		try {
			const filePath = path.join(env.tmpDir, "missing.ts");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const before = Date.now();

			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(pendingAux.napiFallbackCoveredSince(filePath, before)).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("ARM B3: does not record coverage when the language grammar is unresolved", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-r3b-");
		try {
			const filePath = path.join(env.tmpDir, "file.html");
			fs.writeFileSync(filePath, "<div>no html export in the mock</div>\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const before = Date.now();

			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(pendingAux.napiFallbackCoveredSince(filePath, before)).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("ARM B4: does not record coverage when statSync throws", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-r3b-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const before = Date.now();

			fsSyncOverrides.statSync = () => {
				throw new Error("stat failed");
			};
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(pendingAux.napiFallbackCoveredSince(filePath, before)).toBe(false);
		} finally {
			fsSyncOverrides.statSync = undefined;
			env.cleanup();
		}
	});

	it("ARM B5: does not record coverage when the file exceeds the size cap", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-r3b-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(
				filePath,
				`const big = "${"x".repeat(1024 * 1024 + 1)}";\n`,
			);
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const before = Date.now();

			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result).toMatchObject({
				status: "skipped",
				skipReason: "file-too-large",
			});
			expect(pendingAux.napiFallbackCoveredSince(filePath, before)).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	// #6759: a type with no napi grammar is a verdict, not a gap. It never
	// reaches the server gate, so no napi blocker exists for such a path.
	it.each(["a.vue", "a.svelte", "a.scss", "a.less"])(
		"states no grammar for %s",
		async (name) => {
			const env = setupTestEnvironment("pi-lens-ast-grep-dialect-");
			try {
				const filePath = path.join(env.tmpDir, name);
				fs.writeFileSync(filePath, "\n");
				const mod =
					await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
				const result = await mod.default.run(createCtx(filePath) as any);
				expect(result).toMatchObject({
					status: "skipped",
					skipReason: "dialect-unsupported",
				});
			} finally {
				env.cleanup();
			}
		},
	);

	it("ARM B6: does not record coverage when readFileSync throws", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-r3b-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const before = Date.now();

			fsSyncOverrides.readFileSync = () => {
				throw new Error("read failed");
			};
			mockWorkingSgLoad();
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(pendingAux.napiFallbackCoveredSince(filePath, before)).toBe(false);
		} finally {
			fsSyncOverrides.readFileSync = undefined;
			env.cleanup();
		}
	});

	it("ARM B7: does not record coverage when the grammar fails to parse", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-r3b-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const before = Date.now();

			vi.doMock("@ast-grep/napi", () => ({
				ts: {
					parse: vi.fn(() => {
						throw new Error("parse failed");
					}),
				},
			}));
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(pendingAux.napiFallbackCoveredSince(filePath, before)).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("ARM B8: does not record coverage when the parsed root cannot be read", async () => {
		const env = setupTestEnvironment("pi-lens-ast-grep-r3b-");
		try {
			const filePath = path.join(env.tmpDir, "file.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const pendingAux =
				await import("../../../../clients/lsp/pending-aux-coverage.js");
			pendingAux.resetPendingAuxiliaryCoverage();
			const before = Date.now();

			vi.doMock("@ast-grep/napi", () => ({
				ts: {
					parse: vi.fn().mockReturnValue({
						root: () => {
							throw new Error("root failed");
						},
					}),
				},
			}));
			const mod =
				await import("../../../../clients/dispatch/runners/ast-grep-napi.js");
			const result = await mod.default.run(
				createCtx(filePath, { hasTool: async () => false }) as any,
			);
			expect(result.status).toBe("skipped");
			expect(pendingAux.napiFallbackCoveredSince(filePath, before)).toBe(false);
		} finally {
			env.cleanup();
		}
	});
});
