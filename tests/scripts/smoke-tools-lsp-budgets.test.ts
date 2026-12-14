// #6163: the nightly judges each LSP server at production budgets, not only
// that it answered under a generous one. These cases pin the row logic of
// scripts/lib/lsp-production-budgets.mjs (burn / lost-path / in-budget) and
// the --lsp-budgets layer's row emission through runLspBudgets with stubbed
// touch/tool results — no real server spawns.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import {
	classifyAuxiliaryPublish,
	classifySeededPath,
	classifyTurnEndCell,
	classifyWarmClean,
	isBudgetBurn,
	productionBudgetMs,
} from "../../scripts/lib/lsp-production-budgets.mjs";
import { runLspBudgets } from "../../scripts/smoke-tools.mjs";

describe("productionBudgetMs", () => {
	it("reads the tighter of the strategy wait and the dispatch ceiling", () => {
		expect(productionBudgetMs(1500, 2500)).toBe(1500);
		expect(productionBudgetMs(8000, 2500)).toBe(2500);
	});
});

describe("isBudgetBurn", () => {
	it("reports a wall time that equals the budget as a burn (#6161)", () => {
		expect(isBudgetBurn(1513, 1500)).toBe(true);
		expect(isBudgetBurn(1500, 1500)).toBe(true);
		expect(isBudgetBurn(400, 1500)).toBe(false);
	});
});

describe("classifyWarmClean", () => {
	it("marks a warm clean touch that waited out its budget as a budget burn", () => {
		const row = classifyWarmClean({
			elapsedMs: 1541,
			budgetMs: 1500,
			confirmed: true,
			diagCount: 0,
		});
		expect(row.state).toBe("fail");
		expect(row.verdict).toBe("budget-burn");
	});

	it("passes a warm clean touch that resolved well inside its budget", () => {
		const row = classifyWarmClean({
			elapsedMs: 320,
			budgetMs: 1500,
			confirmed: true,
			diagCount: 0,
		});
		expect(row.state).toBe("pass");
		expect(row.verdict).toBe("clean-in-budget");
	});

	it("fails an inconclusive warm clean touch as unconfirmed, not a burn", () => {
		const row = classifyWarmClean({
			elapsedMs: 3041,
			budgetMs: 1500,
			confirmed: false,
			diagCount: 0,
		});
		expect(row.state).toBe("fail");
		expect(row.verdict).toBe("unconfirmed");
	});
});

describe("classifySeededPath", () => {
	it("reports a path that loses the seeded finding (#6162 sweep)", () => {
		const row = classifySeededPath({
			pathCell: "sweep",
			found: false,
			elapsedMs: 1520,
			budgetMs: 1500,
		});
		expect(row.state).toBe("fail");
		expect(row.verdict).toBe("lost-path");
	});

	it("passes a path that returns the seeded finding", () => {
		const row = classifySeededPath({
			pathCell: "edit",
			found: true,
			elapsedMs: 530,
			budgetMs: 1500,
		});
		expect(row.state).toBe("pass");
		expect(row.verdict).toBe("found");
	});
});

describe("classifyTurnEndCell", () => {
	it("passes when the finding was delivered inline (nothing to collect)", () => {
		const row = classifyTurnEndCell({
			inlineFound: true,
			pendingCollected: false,
		});
		expect(row.state).toBe("pass");
		expect(row.verdict).toBe("inline");
	});

	it("passes when the late publish is collected from pending coverage", () => {
		const row = classifyTurnEndCell({
			inlineFound: false,
			pendingCollected: true,
		});
		expect(row.state).toBe("pass");
		expect(row.verdict).toBe("collected-late");
	});

	it("reports a finding that is neither inline nor pending as lost at turn end", () => {
		const row = classifyTurnEndCell({
			inlineFound: false,
			pendingCollected: false,
		});
		expect(row.state).toBe("fail");
		expect(row.verdict).toBe("lost-path");
	});
});

describe("classifyAuxiliaryPublish", () => {
	it("passes an auxiliary finding that arrives within its budget", () => {
		const row = classifyAuxiliaryPublish({
			found: true,
			elapsedMs: 1200,
			budgetMs: 3500,
		});
		expect(row.state).toBe("pass");
		expect(row.verdict).toBe("in-budget");
	});

	it("fails an auxiliary finding that arrives after its budget", () => {
		const row = classifyAuxiliaryPublish({
			found: true,
			elapsedMs: 4100,
			budgetMs: 3500,
		});
		expect(row.state).toBe("fail");
		expect(row.verdict).toBe("over-budget");
	});

	it("fails a seeded auxiliary finding that never arrives in one production touch", () => {
		const row = classifyAuxiliaryPublish({
			found: false,
			elapsedMs: 3500,
			budgetMs: 3500,
		});
		expect(row.state).toBe("fail");
		expect(row.verdict).toBe("lost-path");
	});
});

describe("runLspBudgets with stubbed touches", () => {
	it("emits one row per cell naming the server and cell, with the marksman burn red", async () => {
		const dirty = [{ message: "x", source: "Marksman" }];
		const touches = [
			{ diags: dirty, confirmation: "confirmed" }, // warm-up dirty
			{ diags: [], confirmation: "confirmed" }, // (a) unjudged clean landing
			{ diags: [], confirmation: "confirmed" }, // (a) judged clean→clean, budget burn elapsed
			{ diags: dirty, confirmation: "confirmed" }, // (b) edit seeded
		];
		const elapsed = [1541, 530, 1520]; // clean (burn), edit, sweep — in measure order
		let touchIndex = 0;
		const fx = {
			lang: "markdown",
			serverHint: "marksman",
			dir: "tests/fixtures/tool-smoke/markdown",
			file: "bad.md",
			tools: ["marksman"],
			kit: { cleanText: "# Clean\n" },
		};
		const logs: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => logs.push(args.join(" "));
		let failures: number;
		try {
			failures = await runLspBudgets({
				langs: ["markdown"],
				verbose: false,
				deps: {
					population: [fx],
					ensureTool: vi.fn(async () => "/bin/marksman"),
					getInstallAttempt: vi.fn(),
					initLSPConfig: vi.fn(async () => undefined),
					CacheManager: class {},
					bootstrapFixtureWorkspace: vi.fn(async () => {
						const workspace = fs.mkdtempSync(
							path.join(os.tmpdir(), "pi-lens-budgets-test-"),
						);
						const absFile = path.join(workspace, "bad.md");
						fs.writeFileSync(absFile, "[x](missing.md)\n");
						return {
							workspace,
							absFile,
							cleanup: () =>
								fs.rmSync(workspace, { recursive: true, force: true }),
						};
					}),
					lsp: makeLspServiceDouble({
						supportsLSP: () => true,
						touchFile: vi.fn(async () => touches[touchIndex++]),
						getAliveServerIds: () => ["marksman"],
					}),
					budgetsFor: () => ({ primaryMs: 1500, auxiliaryMs: null }),
					elapsedSequence: elapsed,
					createLensDiagnosticsTool: () => classifySweepStub(),
					drainPendingAuxiliaryCoverage: () => [],
					sleep: vi.fn(async () => undefined),
				},
			});
		} finally {
			console.log = origLog;
		}
		function classifySweepStub() {
			return {
				execute: vi.fn(async () => ({
					details: { lspPrimaryDiagnosticsCount: 0, totalBlocking: 0 },
					content: [{ text: "0 confirmed, 1 unconfirmed" }],
				})),
			};
		}
		const text = logs.join("\n");
		// (a) budget-burn row failed; (b) edit passed; sweep lost the finding.
		expect(failures).toBeGreaterThanOrEqual(2);
		expect(text).toContain("budget-burn");
		expect(text).toMatch(/sweep/);
		expect(text).toContain("lost-path");
	});
});
