// #6163: the nightly judges each LSP server at production budgets, not only
// that it answered under a generous one. These cases pin the row logic of
// scripts/lib/lsp-production-budgets.mjs (burn / lost-path / in-budget) and
// the --lsp-budgets layer's row emission through runLspBudgets with stubbed
// touch/tool results — no real server spawns.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as fc from "fast-check";
import { realpathOrResolve, pathToUri } from "../../clients/path-utils.js";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { editDriverDouble } from "../support/edit-driver-double.js";
import {
	describeReadiness,
	primaryFromRows,
	readinessFromRows,
} from "../../scripts/lib/drive-edit.mjs";
import { isOptInAuxiliaryServerId } from "../../clients/dispatch/auxiliary-lsp.js";
import yaml from "../../clients/deps/js-yaml.js";
import { createNdjsonLogger } from "../../clients/ndjson-logger.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { assertNonEmptyScan } from "../support/sweep-kit.js";
import {
	applyBudgetBaseline,
	budgetBaselineCitedIssues,
	budgetBaselineIssueProblems,
	classifyAuxiliaryPublish,
	classifyLandingUnconfirmed,
	classifySeededPath,
	classifyTurnEndCell,
	classifyWarmClean,
	describeLeftover,
	isBudgetBurn,
	LEFTOVER_DIAGNOSTIC_CAP,
	LEFTOVER_PULL_FAILURE_CAP,
	LEFTOVER_TEXT_CAP,
	LSP_BUDGET_KNOWN_RED,
	productionBudgetMs,
	seededDiagnosticFound,
	sweepTextHasFinding,
} from "../../scripts/lib/lsp-production-budgets.mjs";
import {
	LSP_FIXTURES,
	loadProductionBudgets,
	productionBudgetPopulation,
	runBudgetIssues,
	runGridPhases,
	requireFixtureSetup,
	runFixtureSetup,
	runLspBudgets,
} from "../../scripts/smoke-tools.mjs";
import { parseFailingRows } from "../../scripts/lib/tool-smoke-drift.mjs";
import {
	carryNightKey,
	classifyDirtyTailRow,
	classifyTouchTraceRow,
	compareCarryNights,
	DIRTY_TAIL_LANGS,
	DIRTY_TAIL_SAMPLES,
	dirtyTailSampleConfig,
	parseTouchMeasurementRows,
	TOUCH_TRACE_SAMPLE_CONFIG,
} from "../../scripts/lib/lsp-touch-measurements.mjs";

describe("productionBudgetPopulation", () => {
	it("keeps lua-custom-provenance out of the production-budget population (#6247 CR6)", () => {
		expect(
			productionBudgetPopulation(LSP_FIXTURES).map((f) => f.lang),
		).not.toContain("lua-custom-provenance");
	});
});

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

	it("fails closed on non-finite or non-positive timing instead of passing (F7)", () => {
		for (const bad of [
			{ elapsedMs: Number.NaN, budgetMs: 1500 },
			{ elapsedMs: undefined as unknown as number, budgetMs: 1500 },
			{ elapsedMs: -1, budgetMs: 1500 },
			{ elapsedMs: 320, budgetMs: Number.NaN },
			{ elapsedMs: 320, budgetMs: undefined as unknown as number },
			{ elapsedMs: 320, budgetMs: 0 },
		]) {
			const row = classifyWarmClean({
				...bad,
				confirmed: true,
				diagCount: 0,
			});
			expect(row.state, JSON.stringify(bad)).toBe("fail");
			expect(row.verdict, JSON.stringify(bad)).toBe("invalid-timing");
		}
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

// Recurrence: #6475, an unconfirmed sweep answer has its own verdict, never a
// pass, and a finding that did arrive still passes.
describe("classifySeededPath with an unconfirmed answer", () => {
	const seen = {
		pathCell: "sweep",
		elapsedMs: 10,
		budgetMs: 1500,
		unconfirmed: true,
	};
	it("fails as unconfirmed when the finding is missing", () => {
		expect(classifySeededPath({ ...seen, found: false })).toMatchObject({
			state: "fail",
			verdict: "unconfirmed",
		});
	});
	it("passes when the finding is there", () => {
		expect(classifySeededPath({ ...seen, found: true }).state).toBe("pass");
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

	it("fails closed on non-finite or non-positive timing instead of passing (F7)", () => {
		for (const bad of [
			{ elapsedMs: Number.NaN, budgetMs: 3500 },
			{ elapsedMs: undefined as unknown as number, budgetMs: 3500 },
			{ elapsedMs: -1, budgetMs: 3500 },
			{ elapsedMs: 100, budgetMs: Number.NaN },
			{ elapsedMs: 100, budgetMs: undefined as unknown as number },
			{ elapsedMs: 100, budgetMs: 0 },
		]) {
			const row = classifyAuxiliaryPublish({
				found: true,
				...bad,
			});
			expect(row.state, JSON.stringify(bad)).toBe("fail");
			expect(row.verdict, JSON.stringify(bad)).toBe("invalid-timing");
		}
	});
});

describe("runLspBudgets with stubbed touches", () => {
	it("emits one row per cell naming the server and cell, with the marksman burn red", async () => {
		const dirty = [
			{ message: "x", serverId: "marksman", range: { start: { line: 0 } } },
		];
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
			finding: { server: "marksman", line: 1, message: "x" },
			dir: "tests/fixtures/tool-smoke/markdown",
			file: "bad.md",
			tools: ["marksman"],
			kit: { cleanText: "# Clean\n" },
		};
		const logs: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => logs.push(args.join(" "));
		// #6475: the servers go before the directory they work in.
		const teardown: string[] = [];
		let failures: number;
		try {
			failures = await runLspBudgets({
				langs: ["markdown"],
				verbose: false,
				deps: withDriver({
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
							cleanup: () => {
								teardown.push("remove");
								fs.rmSync(workspace, { recursive: true, force: true });
							},
						};
					}),
					lsp: makeLspServiceDouble({
						supportsLSP: () => true,
						touchFile: vi.fn(async () => touches[touchIndex++]),
						getAliveServerIds: () => ["marksman"],
						shutdown: async () => {
							teardown.push("shutdown");
						},
					}),
					budgetsFor: () => ({ primaryMs: 1500, auxiliaryMs: null }),
					elapsedSequence: elapsed,
					createLensDiagnosticsTool: () => classifySweepStub(),
					drainPendingAuxiliaryCoverage: () => [],
					sleep: vi.fn(async () => undefined),
				}),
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
		// (a) marksman burn had a known-red row (#6161) until #6169 fixed its
		// warm-clean path and run 49611490718 passed it. With no row left, the
		// burn is a new red and fails the gate. (b) #6178 fixed the sweep half
		// of #6162, so a marksman sweep that loses the finding is a new red.
		expect(teardown).toEqual(["shutdown", "remove"]);
		expect(failures).toBe(2);
		expect(text).toContain("budget-burn");
		expect(text).toMatch(/sweep/);
		expect(text).toContain("lost-path");
		expect(text).not.toContain("(known: #6162");
		expect(text).not.toContain("(known: #6161");
	});
});

// Recurrence: #6475, a row passed on any finding of the fixture.
describe("seededDiagnosticFound", () => {
	const at = (extra: Record<string, unknown>) => ({
		serverId: "typescript",
		range: { start: { line: 2 } },
		message: "Type 'string' is not\n  assignable to type 'number'.",
		...extra,
	});
	const fx = {
		finding: {
			server: "typescript",
			line: 3,
			message: "not assignable to type 'number'",
		},
	};

	it("admits the named server, line and message", () => {
		expect(seededDiagnosticFound([at({})], fx)).toBe(true);
	});

	it.each([
		["another message", at({ message: "something else" })],
		["another line", at({ range: { start: { line: 3 } } })],
		["another server", at({ serverId: "other" })],
		["no server", at({ serverId: undefined })],
		["no line", at({ range: undefined })],
	])("refuses %s", (_name, diag) => {
		expect(seededDiagnosticFound([diag], fx)).toBe(false);
	});

	it("refuses every finding when the fixture names none", () => {
		expect(seededDiagnosticFound([at({})], {})).toBe(false);
		expect(
			seededDiagnosticFound([at({})], {
				finding: { server: "typescript", line: 3 },
			}),
		).toBe(false);
	});

	it("moves the line by the lines put above the seeded text", () => {
		expect(seededDiagnosticFound([at({})], fx, { lineShift: 1 })).toBe(false);
		expect(
			seededDiagnosticFound([at({ range: { start: { line: 3 } } })], fx, {
				lineShift: 1,
			}),
		).toBe(true);
		const shifted = ["  L4: ", fx.finding.message].join("");
		expect(sweepTextHasFinding(shifted, fx, { lineShift: 1 })).toBe(true);
	});

	it("judges a declared code, not the message", () => {
		const coded = {
			finding: { server: "typescript", line: 3, code: "JSONArgsRecommended" },
		};
		expect(seededDiagnosticFound([at({ code: "Other" })], coded)).toBe(false);
		expect(
			seededDiagnosticFound([at({ code: "JSONArgsRecommended" })], coded),
		).toBe(true);
		expect(
			seededDiagnosticFound([at({ rule: "JSONArgsRecommended" })], coded),
		).toBe(true);
	});
});

describe("applyBudgetBaseline", () => {
	// Recurrence: #6475, an excuse that outlives its cause hides a new loss
	// (#6178 fixed the sweep half of #6162; the fallow cell is exempt as opt-in).
	it("admits no sweep row", () => {
		expect(
			Object.keys(LSP_BUDGET_KNOWN_RED).filter((k) => k.endsWith("|sweep")),
		).toEqual([]);
	});

	// #6173: the fallow auxiliary cell passed in runs 50289658415 and
	// 50351403782 (1334 and 1337 ms of 1500 ms), so its stale row is gone.
	it("admits no fallow auxiliary row (#6173)", () => {
		expect(
			LSP_BUDGET_KNOWN_RED["fallow-lsp (auxiliary)|auxiliary:fallow"],
		).toBeUndefined();
	});

	it("admits the #6175 warm-clean budget burns", () => {
		// Run 49412838944: the same servers waited out their budget in both
		// completed runs (49384701349 and 49412838944), so #6175 owns them.
		for (const hint of [
			"vscode-css-language-server",
			"terraform-ls",
			"CUE Language Server (cue lsp serve)",
			"csharp-ls",
			"gleam lsp",
			"tinymist",
			"deno (alternate of typescript)",
		]) {
			const entry = LSP_BUDGET_KNOWN_RED[`${hint}|warm-clean`];
			expect([entry?.verdict].flat(), hint).toContain("unconfirmed");
			expect(entry?.issue, hint).toContain("#6175");
		}
		for (const hint of ["Expert (alternate of ElixirLS)"]) {
			const landing = LSP_BUDGET_KNOWN_RED[`${hint}|warm-clean`];
			expect(landing?.verdict, hint).toBe("landing-unconfirmed");
			expect(landing?.issue, hint).toContain("#6175");
		}
	});

	// Recurrence (#6634): Expert's edit and turn-end entries admitted
	// `lost-path`, so a confirmed empty answer to the seeded error read as a
	// known defect.
	it("admits no lost finding", () => {
		for (const [key, entry] of Object.entries(LSP_BUDGET_KNOWN_RED)) {
			const judged = applyBudgetBaseline(
				{ state: "fail", verdict: "lost-path", detail: "" },
				entry,
			);
			expect(judged.state, key).toBe("fail");
		}
	});

	// Recurrence (#6475): the groovy and haskell warm rows are declared silent;
	// each entry must red once the server answers or the product claims clean.
	it("declares the groovy and haskell warm rows strict, so an answer reds them", () => {
		for (const [hint, verdict] of [
			["groovy-language-server", "unconfirmed"],
			["haskell-language-server", "unconfirmed"],
		]) {
			const entry = LSP_BUDGET_KNOWN_RED[`${hint}|warm-clean`];
			expect(entry?.verdict, hint).toBe(verdict);
			expect(entry?.intermittent, hint).toBeUndefined();
			expect(
				applyBudgetBaseline(
					{ state: "pass", verdict: "clean-in-budget", detail: "" },
					entry,
				).state,
				hint,
			).toBe("fail");
		}
	});

	// Recurrence (#6475): Expert's entry admitted a clean text that landed with
	// three findings as a known defect, because the check was opt-in per entry.
	it("fails every landing entry whose clean text still carries findings", () => {
		const landing = Object.entries(LSP_BUDGET_KNOWN_RED).filter(([, entry]) =>
			[entry.verdict].flat().includes("landing-unconfirmed"),
		);
		expect(landing.map(([key]) => key)).toContain(
			"Expert (alternate of ElixirLS)|warm-clean",
		);
		for (const [key, entry] of landing) {
			const judge = (landingDiags?: number) =>
				applyBudgetBaseline(
					{
						state: "fail",
						verdict: "landing-unconfirmed",
						detail: "",
						...{ landingDiags },
					},
					entry,
				).state;
			expect(judge(0), key).toBe("known-defect");
			expect(judge(3), key).toBe("fail");
			expect(judge(undefined), key).toBe("fail");
		}
	});

	it("marks only the rows that both passed and failed across the completed runs intermittent", () => {
		// Standing rule (TRIAGE.md run-5 table, runs 49384701349,
		// 49412838944, 49424876577, 49431583032): a row that both passed
		// and failed across those runs is intermittent; a row that failed
		// in every run stays strict. css, csharp and deno passed run 1
		// and run 4 (run 4 as stale-known-red under the then-strict
		// rows); php passed runs 1 and 3; dart and lua passed run 5 after
		// failing every earlier run. terraform joined the intermittent set on
		// the runs after #6298, and tinymist after #6468 (below).
		for (const hint of [
			"vscode-css-language-server",
			"csharp-ls",
			"deno (alternate of typescript)",
			"dart language-server",
			"lua-language-server",
		]) {
			expect(
				LSP_BUDGET_KNOWN_RED[`${hint}|warm-clean`]?.intermittent,
				hint,
			).toBe(true);
		}
		// Review r1 F1: cue was red in every completed run but one, and run
		// 49611490718 passed it once with no merged fix: intermittent.
		expect(
			LSP_BUDGET_KNOWN_RED["CUE Language Server (cue lsp serve)|warm-clean"]
				?.intermittent,
		).toBe(true);
		// #6136: gleam warm-clean burned at 1560, 1628 and 1614 ms in runs
		// 49696084753, 49848293687 and 49975201469 and passed once, at 1024 ms,
		// in 49991417219. The brief read that one pass as stale; the standing
		// rule reads it as intermittent, because the row failed earlier and no
		// merged fix cites it. A strict row would red the next burning night.
		expect(
			LSP_BUDGET_KNOWN_RED["gleam lsp|warm-clean"]?.intermittent,
			"gleam lsp|warm-clean",
		).toBe(true);
		// #6175: terraform warm-clean burned at 1546 ms in scheduled run
		// 50050290664 and at 1567 ms in branch run 50088515795 after #6298
		// merged, and passed once, at 977 ms, in manual run 50082336614.
		// It also burned in the two runs that made it strict (49384701349,
		// 49412838944), and no merged fix cites it, so the standing rule
		// reads the one pass as intermittent, not stale. A strict row would
		// red the next burning night.
		expect(
			LSP_BUDGET_KNOWN_RED["terraform-ls|warm-clean"]?.intermittent,
			"terraform-ls|warm-clean",
		).toBe(true);
		// Review r1 F6: an absent row reads `undefined` too, so the flag check
		// needs the row to exist first.
		for (const hint of ["rust-analyzer"]) {
			const entry = LSP_BUDGET_KNOWN_RED[`${hint}|warm-clean`];
			expect(entry, hint).toBeDefined();
			expect(entry?.intermittent, hint).toBeUndefined();
		}
		// #6468: tinymist passed runs 50739527308 and 50976778508 and burned
		// in the three other runs of 12-20..12-22.
		expect(
			LSP_BUDGET_KNOWN_RED["tinymist|warm-clean"]?.intermittent,
			"tinymist|warm-clean",
		).toBe(true);
	});

	it("reads a pass under an intermittent entry as ok and under a strict entry as stale", () => {
		const pass = {
			state: "pass" as const,
			verdict: "clean-in-budget",
			detail: "fine",
		};
		const intermittent =
			LSP_BUDGET_KNOWN_RED["vscode-css-language-server|warm-clean"];
		const ok = applyBudgetBaseline(pass, intermittent);
		expect(ok.state).toBe("pass");
		expect(ok.verdict).toBe("clean-in-budget");
		// #6175: terraform is intermittent now, so a pass under its entry
		// keeps the row instead of reading it stale.
		const terraform = LSP_BUDGET_KNOWN_RED["terraform-ls|warm-clean"];
		const tfOk = applyBudgetBaseline(pass, terraform);
		expect(tfOk.state).toBe("pass");
		expect(tfOk.detail).toContain("intermittent known-red passed");
		const strict = LSP_BUDGET_KNOWN_RED["rust-analyzer|warm-clean"];
		const stale = applyBudgetBaseline(pass, strict);
		expect(stale.state).toBe("fail");
		expect(stale.verdict).toBe("stale-known-red");
	});

	// Runs 51405500877 (GitHub) and 2026-12-23T19-45-56 (local) agree: the
	// rust paths find the seeded error, the warm clean edit is unconfirmed,
	// and Expert's landing fails only on some runs.
	it("admits the rust and Expert rows as two runs measured them", () => {
		for (const server of ["rust-analyzer", "rust-analyzer (cargo check)"]) {
			expect(LSP_BUDGET_KNOWN_RED[`${server}|warm-clean`]).toMatchObject({
				verdict: "unconfirmed",
				issue: expect.stringMatching(/#6094 .*server-progress/),
			});
			for (const cell of ["edit", "sweep", "turn-end"])
				expect(LSP_BUDGET_KNOWN_RED).not.toHaveProperty([`${server}|${cell}`]);
		}
		expect(
			LSP_BUDGET_KNOWN_RED["Expert (alternate of ElixirLS)|warm-clean"]
				?.intermittent,
		).toBe(true);
	});

	it("admits the php and dart burns intermittently by the run-history rule", () => {
		// php passed runs 49384701349 and 49412838944 and burned in
		// 49424876577 and 49431583032, so it is intermittent.
		const php = LSP_BUDGET_KNOWN_RED["intelephense|warm-clean"];
		expect(php?.verdict).toBe("budget-burn");
		expect(php?.issue).toContain("#6175");
		expect(php?.intermittent).toBe(true);
		// dart failed runs 49384701349 (unconfirmed), 49412838944
		// (unexpected-findings) and 49424876577 (unconfirmed), then
		// passed in 49431583032 (907 ms of 1500 ms), so the same rule
		// marks it intermittent rather than patching it alone.
		const dart = LSP_BUDGET_KNOWN_RED["dart language-server|warm-clean"];
		expect(dart?.verdict).toBe("unconfirmed");
		expect(dart?.issue).toContain("#6175");
		expect(dart?.intermittent).toBe(true);
		// lua passed in 49431583032 (1416 ms of 2000 ms) after budget-burn
		// in every earlier completed run, so it joins the class too.
		const lua = LSP_BUDGET_KNOWN_RED["lua-language-server|warm-clean"];
		expect(lua?.verdict).toBe("budget-burn");
		expect(lua?.issue).toContain("#6175");
		expect(lua?.intermittent).toBe(true);
	});

	it("pins the intermittent set to exactly the run-disagreeing rows", () => {
		// Review r1 F1 added six rows to the set: five sweep rows and CUE
		// warm-clean were red in the earlier runs and passed once in 49611490718.
		// #6136 added gleam warm-clean: it passed once in 49991417219.
		// #6175 added terraform-ls warm-clean: it burned in 50050290664 and
		// 50088515795 and passed once in 50082336614.
		// #6468 added tinymist warm-clean: it passed 50739527308 and
		// 50976778508.
		// #6475 added Expert warm-clean, which passed the local run
		// 2026-12-23T19-45-56.
		const intermittentKeys = Object.entries(LSP_BUDGET_KNOWN_RED)
			.filter(([, entry]) => entry.intermittent)
			.map(([key]) => key)
			.sort();
		expect(intermittentKeys).toEqual([
			"CUE Language Server (cue lsp serve)|warm-clean",
			"Expert (alternate of ElixirLS)|warm-clean",
			"csharp-ls|warm-clean",
			"dart language-server|warm-clean",
			"deno (alternate of typescript)|warm-clean",
			"gleam lsp|warm-clean",
			"intelephense|warm-clean",
			"lua-language-server|warm-clean",
			"terraform-ls|warm-clean",
			"tinymist|warm-clean",
			"typos (auxiliary)|auxiliary:typos",
			"vscode-css-language-server|warm-clean",
		]);
	});

	it("records a landing that never confirmed as a setup outcome, not a server failure", () => {
		const row = classifyLandingUnconfirmed({
			elapsedMs: 20_100,
			ceilingMs: 20_000,
			attempts: 11,
		});
		expect(row.state).toBe("setup-failed");
		expect(row.verdict).toBe("landing-unconfirmed");
		expect(row.detail).toContain("landing ceiling 20000ms");
	});

	// Recurrence (#6475): the v1 nights measured a touch without the disk write
	// and save, and #6474's edit shape was not part of a night's identity, so a
	// carry step could average two different measurements.
	it("keys a night by its sample config and edit shape, and an old record carries nowhere", () => {
		const night = (
			editShape?: string,
			sampleConfig = dirtyTailSampleConfig(1),
		) =>
			classifyDirtyTailRow({
				fixture: "dart",
				launch: "dart",
				loadMode: "idle",
				sampleConfig,
				editShape,
				expectedN: 1,
				samples: [{ ms: 10, confirmed: true, found: true }],
			});
		const [old] = parseTouchMeasurementRows(
			'LSP_DIRTY_TAIL {"kind":"dirty-tail","fixture":"dart","launch":"dart","loadMode":"idle","sampleConfig":"dirty-edit-tail-idle-n1-v1","state":"measured","reason":null,"expectedN":1,"n":1,"confirmedN":1,"foundN":1,"p50Ms":10,"p95Ms":10,"maxMs":10,"editShape":"moved-finding"}',
		).dirtyTails;
		expect(old.sampleConfig).toBe("dirty-edit-tail-idle-n1-v1");
		for (const previous of [old, night("whitespace")])
			expect(
				compareCarryNights([night("moved-finding")], [previous]),
			).toMatchObject({ matched: [], fresh: [night("moved-finding")] });
		expect(
			compareCarryNights([night("whitespace")], [night("whitespace")]).matched,
		).toHaveLength(1);
	});

	// #6475: both typos rows wait on marksman's window (#6175); #6013 is closed.
	// Recurrence: #6475, a server silent on a clean file read `unconfirmed`
	// (known) one night and `landing-unconfirmed` (red) the next.
	it("admits both readings of a silent clean file for cue and gleam only", () => {
		const keys = ["CUE Language Server (cue lsp serve)", "gleam lsp"].map(
			(hint) => `${hint}|warm-clean`,
		);
		for (const key of keys) {
			const judge = (verdict: string) =>
				applyBudgetBaseline(
					{ state: "fail", verdict, detail: "", ...{ landingDiags: 0 } },
					LSP_BUDGET_KNOWN_RED[key],
				);
			expect(judge("unconfirmed").state, key).toBe("known-defect");
			expect(judge("landing-unconfirmed").state, key).toBe("known-defect");
			expect(judge("lost-path").state, key).toBe("fail");
			expect(judge("lost-path").detail, key).toContain(
				"admits unconfirmed or landing-unconfirmed via #6175",
			);
		}
		expect(
			Object.entries(LSP_BUDGET_KNOWN_RED)
				.filter(([, entry]) => Array.isArray(entry.verdict))
				.map(([key]) => key),
		).toEqual(keys);
	});

	it("admits the typos rows (#6175) and the lua warm-clean burn only", () => {
		const auxiliary = LSP_BUDGET_KNOWN_RED["typos (auxiliary)|auxiliary:typos"];
		expect(auxiliary?.issue).toContain("#6175");
		expect(auxiliary?.verdict).toBe("over-budget");
		// #6475: the warm clean edit passes in 1.33 s of 1.5 s since the
		// marksman wait is gone, so a burn there is a new red.
		expect(
			LSP_BUDGET_KNOWN_RED["typos (auxiliary)|warm-clean"],
		).toBeUndefined();
		expect(
			LSP_BUDGET_KNOWN_RED["lua-language-server|warm-clean"]?.issue,
		).toContain("#6175");
		expect(
			LSP_BUDGET_KNOWN_RED["lua-language-server|warm-clean"]?.verdict,
		).toBe("budget-burn");
	});

	it("turns a matching red into known-defect, a pass into stale fail, a new verdict into fail", () => {
		// applyBudgetBaseline is a pure function of (verdict, entry). The entry
		// is a local strict row, not a live one: run 49611490718 passed the
		// marksman row this test used to read, and the live rows change nightly.
		const entry = { verdict: "budget-burn", issue: "test-local strict row" };
		const burn = {
			state: "fail" as const,
			verdict: "budget-burn",
			detail: "burned",
		};
		expect(applyBudgetBaseline(burn, entry).state).toBe("known-defect");
		const pass = {
			state: "pass" as const,
			verdict: "clean-in-budget",
			detail: "fine",
		};
		const stale = applyBudgetBaseline(pass, entry);
		expect(stale.state).toBe("fail");
		expect(stale.verdict).toBe("stale-known-red");
		const other = {
			state: "fail" as const,
			verdict: "unconfirmed",
			detail: "huh",
		};
		expect(applyBudgetBaseline(other, entry).state).toBe("fail");
	});
});

describe("budget identity (loadProductionBudgets)", () => {
	// The dist import is paid once here (CI run 49394920486: the dynamic
	// import inside the case alone hit the 5000 ms default on a slow
	// runner), under a scaled hook budget, not per case.
	let budgets: Awaited<ReturnType<typeof loadProductionBudgets>>;
	beforeAll(async () => {
		if (
			!fs.existsSync(
				path.join(process.cwd(), "dist/clients/lsp/wait-policy/strategies.js"),
			)
		)
			return;
		budgets = await loadProductionBudgets();
	}, scaledTestTimeout(30_000));
	it.skipIf(
		!fs.existsSync(
			path.join(process.cwd(), "dist/clients/lsp/wait-policy/strategies.js"),
		),
	)(
		"derives typescript7/effect-tsgo from the answering variant, fsharp-script capped at the ceiling",
		async () => {
			// Native TS7 and effect-tsgo share the "typescript" id; the live
			// variant selects the 1000 ms native strategy, not the 1500 ms default
			// a fixture-label lookup fell through to.
			expect(budgets.budgetForIdentity("typescript", "native-ts7")).toBe(1000);
			expect(budgets.budgetForIdentity("typescript", "effect-tsgo")).toBe(1000);
			// The variant reaches getStrategy: an override launch resets the
			// strategy budget to the 1500 ms default, so dropping the variant
			// (the pre-fix label lookup) misjudges this row at 1000 ms.
			expect(budgets.budgetForIdentity("typescript", "override")).toBe(1500);
			// fsharp strategy is 5000 ms; the dispatch ceiling caps it at 2500.
			expect(budgets.budgetForIdentity("fsharp", undefined)).toBe(
				budgets.ceilingMs,
			);
		},
	);
});

function withDriver<T extends { lsp: unknown }>(deps: T) {
	return { ...deps, driveEdit: editDriverDouble(() => deps.lsp) };
}

function withTiming<T extends { lsp: unknown }>(
	{ editTiming: timing, warmsAuxiliaries }: StubOpts,
	deps: T,
) {
	const { driveEdit } = withDriver(deps);
	if (warmsAuxiliaries)
		Object.assign(driveEdit, {
			auxiliariesFor: (
				_file: string,
				{ auxiliaryServerIds }: { auxiliaryServerIds?: string[] },
			) => auxiliaryServerIds ?? [],
			warmAuxiliaries: async (
				_file: string,
				_source: string,
				ready: string[],
				send: () => Promise<unknown>,
			) => ({
				value: await send(),
				readiness: { ms: 5, ready, cold: [], notReady: [] },
			}),
		});
	const timed = async (...args: unknown[]) => {
		const driven = (await driveEdit(...args)) as object;
		return timing
			? { ...driven, timing: { auxMs: 0, unreadable: null, ...timing } }
			: driven;
	};
	return { ...deps, driveEdit: Object.assign(timed, { ...driveEdit }) };
}

interface StubOpts {
	fx: Record<string, unknown>;
	/** More than one fixture in one run; `fx` alone without it. */
	fixtures?: Array<Record<string, unknown>>;
	/** The driver warms each fixture's own auxiliaries, and says it waited. */
	warmsAuxiliaries?: boolean;
	/** What every judged edit's rows said of its two times. */
	editTiming?: {
		primaryMs: number;
		wholeMs: number;
		unreadable?: string;
		auxArrivalMs?: Record<string, number>;
		auxMs?: number;
	};
	touches: Array<{ diags: unknown[]; confirmation: string }>;
	elapsed?: number[];
	budgetKnownRed?: Record<string, { verdict: string; issue: string }>;
	sweepDetails?: Record<string, number>;
	sweepExecute?: () => Promise<unknown>;
	langs?: string[];
	ensureTool?: () => Promise<unknown>;
	getInstallAttempt?: () => unknown;
	classifyDeps?: unknown;
	drained?: Array<Record<string, unknown>>;
	/** Production's settle delivery, run for a turn-end the edit did not serve. */
	collectSettledLateAnswers?: (args: {
		sessionId: string;
	}) => Promise<string | undefined>;
	cached?: Map<string, { diags: unknown[]; publishedAt?: number }>;
	landingCeilingMs?: number;
	serverCeilingMs?: number;
	hasHostBinary?: (cmd: string) => boolean;
	trace?: { mode?: string; events: string[] };
	/** Extra wire records and latency rows, sent from inside each touch. */
	onTouch?: (
		wireTap: (client: unknown, record: unknown) => void,
		sink: { log(row: unknown): void },
		file: string,
	) => void;
	clock?: { now: number; flushMs: number; touchMs: number };
	sleep?: () => Promise<void>;
	isOptInAuxiliaryServerId?: (serverId: string) => boolean;
	logReadFails?: boolean;
	flushFails?: boolean;
	/** Roll the log over as each touch's row lands, as ndjson-logger does. */
	rollOver?: boolean;
	symlinkDocument?: boolean;
	wireSpelling?: boolean;
	dirtyTails?: boolean;
	dirtyTailSamples?: number;
	dirtyTailElapsedSequence?: number[];
	serverInfo?: { name?: string; version?: string };
	/** Who sends it; `stub` without it. */
	serverInfoId?: string;
	warmServerId?: string;
	answer?: (
		text: string,
		options: { clientScope?: string },
	) => unknown | undefined;
}

function sweepRows(fx: Record<string, unknown>) {
	const finding = fx.finding as { line: number; message: string } | undefined;
	return finding ? `  L${finding.line}: ${finding.message}` : "";
}

async function runStubbedBudgets(opts: StubOpts) {
	let wireTap: ((client: unknown, record: unknown) => void) | undefined;
	const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-touch-trace-"));
	const logPath = path.join(logDir, "latency.log");
	const sink = createNdjsonLogger({ filePath: logPath, maxBytes: 1024 * 1024 });
	const touchTexts: string[] = [];
	let touchIndex = 0;
	const touchScopes: Array<string | undefined> = [];
	let capturedAbsFile = "";
	const logs: string[] = [];
	const origLog = console.log;
	console.log = (...args: unknown[]) => logs.push(args.join(" "));
	let failures = -1;
	try {
		failures = await runLspBudgets({
			langs:
				opts.langs ?? (opts.fixtures ?? [opts.fx]).map((fx) => String(fx.lang)),
			verbose: false,
			deps: withTiming(opts, {
				setLspWireTap: (tap: typeof wireTap) => {
					wireTap = tap;
				},
				dirtyTails: opts.dirtyTails ?? false,
				dirtyTailSamples: opts.dirtyTailSamples,
				dirtyTailElapsedSequence: opts.dirtyTailElapsedSequence,
				latency: {
					flushLatencyLog: async () => {
						opts.trace?.events.push("flush");
						if (opts.clock) opts.clock.now += opts.clock.flushMs;
						await sink.flush();
						if (opts.flushFails) throw new Error("probe flush rejected");
					},
					getLatencyLogPath: () => (opts.logReadFails ? logDir : logPath),
					normalizeLoggedPath: (file: string) => file,
					realpathOrResolve,
					pathToUri,
				},
				population: opts.fixtures ?? [opts.fx],
				ensureTool: opts.ensureTool ?? vi.fn(async () => "/bin/tool"),
				getInstallAttempt: opts.getInstallAttempt ?? vi.fn(() => undefined),
				classifyDeps: opts.classifyDeps,
				budgetKnownRed: opts.budgetKnownRed,
				landingCeilingMs: opts.landingCeilingMs,
				serverCeilingMs: opts.serverCeilingMs,
				collectSettledLateAnswers: opts.collectSettledLateAnswers,
				hasHostBinary: opts.hasHostBinary,
				initLSPConfig: vi.fn(async () => undefined),
				CacheManager: class {},
				bootstrapFixtureWorkspace: vi.fn(async () => {
					const workspace = fs.mkdtempSync(
						path.join(os.tmpdir(), "pi-lens-budgets-stub-"),
					);
					const realFile = path.join(workspace, String(opts.fx.file));
					const linkDir = path.join(workspace, "linked");
					if (opts.symlinkDocument) fs.symlinkSync(workspace, linkDir, "dir");
					const absFile = opts.symlinkDocument
						? path.join(linkDir, String(opts.fx.file))
						: realFile;
					capturedAbsFile = absFile;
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
					getWarmClientForFile: vi.fn(async () =>
						opts.warmServerId
							? {
									info: { id: opts.warmServerId },
									client: {
										getDiagnostics: () => [],
										hover: async () => ({ contents: "doc" }),
									},
								}
							: undefined,
					),
					touchFile: vi.fn(
						async (
							_f: string,
							text: string,
							options: { source: string; clientScope?: string },
						) => {
							touchScopes.push(options.clientScope);
							opts.trace?.events.push("touch");
							if (opts.clock) opts.clock.now += opts.clock.touchMs;
							if (opts.serverInfo && touchIndex === 0)
								wireTap?.(
									{ serverId: opts.serverInfoId ?? "stub", root: "/root-a" },
									{
										type: "receive-response",
										message: { id: 0, result: { serverInfo: opts.serverInfo } },
									},
								);
							if (wireTap) opts.onTouch?.(wireTap, sink, _f);
							if (opts.trace?.mode === "thrown")
								throw new Error("probe touch rejected");
							const sent = {
								type: "send-notification",
								message: {
									method: "textDocument/didChange",
									params: {
										textDocument: {
											uri: pathToUri(
												opts.wireSpelling ? _f : realpathOrResolve(_f),
											),
											version: touchIndex + 1,
										},
									},
								},
							};
							wireTap?.(
								{ serverId: "stub", root: "/root-a" },
								{ ...sent, type: "receive-notification" },
							);
							wireTap?.(
								{ serverId: "stub", root: "/root-a" },
								{
									...sent,
									message: {
										...sent.message,
										params: { textDocument: { uri: "file:///sibling" } },
									},
								},
							);
							for (
								let i = 0;
								i <
								(opts.trace?.mode === "overflow"
									? 128
									: opts.trace?.mode === "boundary"
										? 127
										: 1);
								i++
							)
								wireTap?.({ serverId: "stub", root: "/root-a" }, sent);
							wireTap?.({ serverId: "stub", root: "/root-b" }, sent);
							wireTap?.(
								{ serverId: "stub", root: "/root-a" },
								{ ...sent, message: { ...sent.message, method: "unrelated" } },
							);
							const scripted = opts.answer?.(text, options);
							const answered = (scripted ?? opts.touches[touchIndex]) as
								| { confirmation?: string }
								| undefined;
							const unconfirmed = answered?.confirmation === "unconfirmed";
							if (opts.trace?.mode !== "missing") {
								const metadata = {
									source: options.source,
									diagnosticsTimedOut:
										opts.trace?.mode === "bad-timeout"
											? null
											: opts.trace?.mode === "timeout" ||
												opts.trace?.mode === "timeout-no-reason",
									notifyWriteTimedOut: false,
									confirmation:
										opts.trace?.mode === "bad-confirmation"
											? "unexpected"
											: opts.trace?.mode === "timeout" ||
												  opts.trace?.mode === "timeout-no-reason"
												? undefined
												: unconfirmed
													? "inconclusive"
													: "confirmed",
									...(opts.trace?.mode !== "incomplete"
										? {
												primaryAnswered:
													opts.trace?.mode !== "timeout" &&
													opts.trace?.mode !== "timeout-no-reason",
											}
										: {}),
									...(opts.trace?.mode === "timeout" || unconfirmed
										? { inconclusiveReason: "diagnostics-wait" }
										: {}),
								};
								const row = {
									type: "phase",
									phase: "lsp_touch_file",
									filePath: _f,
									pid: process.pid,
									metadata,
								};
								sink.log({ ...row, filePath: `${_f}-sibling` });
								sink.log({ ...row, pid: process.pid + 1 });
								sink.log({ ...row, phase: "unrelated" });
								sink.log({
									...row,
									metadata: { ...metadata, source: "other-touch" },
								});
								sink.log(row);
								if (opts.trace?.mode === "duplicate") sink.log(row);
							}
							if (opts.rollOver) {
								await sink.flush();
								fs.renameSync(logPath, `${logPath}.1`);
								fs.writeFileSync(logPath, `{"n":${touchTexts.length}}\n`);
							}
							touchTexts.push(text);
							return scripted ?? opts.touches[touchIndex++];
						},
					),
					getAliveServerIds: () => ["stub"],
					readCachedDiagnosticsForServers: vi.fn(
						async () => opts.cached ?? new Map(),
					),
				}),
				budgetsFor: () => ({ primaryMs: 1500, auxiliaryMs: 3500 }),
				elapsedSequence: opts.elapsed ?? [],
				createLensDiagnosticsTool: () => ({
					execute:
						opts.sweepExecute ??
						vi.fn(async () => ({
							details: opts.sweepDetails ?? {
								lspPrimaryDiagnosticsCount: 0,
								lspAuxiliaryDiagnosticsCount: 0,
								totalBlocking: 0,
							},
							// The sweep's row shape, for a fixture whose finding it counts.
							content: [
								{
									text: Object.values(opts.sweepDetails ?? {}).some(Boolean)
										? sweepRows(opts.fx)
										: "sweep text",
								},
							],
						})),
				}),
				drainPendingAuxiliaryCoverage: () =>
					(opts.drained ?? []).map((e) => ({
						...e,
						filePath: capturedAbsFile,
					})),
				sleep: vi.fn(opts.sleep ?? (async () => undefined)),
				isOptInAuxiliaryServerId: opts.isOptInAuxiliaryServerId,
			}),
		});
	} finally {
		await sink.flush();
		expect(readNdjsonRows(logPath).skipped).toBe(0);
		fs.rmSync(logDir, { recursive: true, force: true });
		console.log = origLog;
	}
	return { failures, text: logs.join("\n"), touchTexts, touchScopes };
}

const MARKS_FX = {
	lang: "markdown",
	serverHint: "marksman",
	finding: { server: "marksman", line: 1, message: "x" },
	dir: "tests/fixtures/tool-smoke/markdown",
	file: "bad.md",
	tools: ["marksman"],
	kit: { cleanText: "# Clean\n" },
};
const DIRTY = [
	{ message: "x", serverId: "marksman", range: { start: { line: 0 } } },
];
const confirmed = (diags: unknown[]) => ({ diags, confirmation: "confirmed" });

// #6592: rust-analyzer lost its cargo check finding when the manifest got a new
// date, and the second check of the unchanged file was confirmed empty.
describe("the recheck cell", () => {
	const recheck = async (answers: unknown[]) => {
		let asked = 0;
		const { failures, text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, recheckManifest: MARKS_FX.file },
			touches: [],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
			answer: (sent, options) => {
				if (!sent.includes("missing")) return confirmed([]);
				return "saved" in options && options.saved === false
					? answers[Math.min(asked++, answers.length - 1)]
					: confirmed(DIRTY);
			},
		});
		return { failures, asked, row: text.match(/^.*\[recheck\].*$/m)?.[0] };
	};
	const unconfirmed = {
		diags: [],
		inconclusive: true,
		confirmation: "unconfirmed",
	};

	it("fails on a confirmed empty answer to a later check", async () => {
		const { failures, row } = await recheck([unconfirmed, confirmed([])]);
		expect(failures).toBeGreaterThan(0);
		expect(row).toMatch(/^✗ .*\(unconfirmed empty empty.*\(false-clean\)/);
	});

	it("fails when no check finds the finding again", async () => {
		const { row, asked } = await recheck([unconfirmed]);
		expect(row).toMatch(/^✗ .*\(never-settled\)/);
		expect(asked).toBe(8);
	});

	it("passes when an unconfirmed check is followed by the finding", async () => {
		const { row, asked } = await recheck([unconfirmed, confirmed(DIRTY)]);
		expect(row).toMatch(/^✓ .*\(unconfirmed found\)/);
		expect(asked).toBe(2);
	});
});

// #6475 slice 5b: go's sweep found its finding after 13649 ms of a 1500 ms
// budget (run 51444950914) and the row passed.
describe("a late seeded finding is never a plain pass (#6475)", () => {
	const run = (elapsedMs: number, over: Partial<StubOpts> = {}) =>
		runStubbedBudgets({
			fx: { ...MARKS_FX, kit: undefined },
			touches: Array.from({ length: 6 }, () => confirmed(DIRTY)),
			editTiming: { primaryMs: 10, wholeMs: 10 },
			elapsed: [elapsedMs, elapsedMs, elapsedMs, elapsedMs],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
			budgetKnownRed: {},
			landingCeilingMs: 1,
			...over,
		});
	const row = (text: string, cell: string) =>
		text.split("\n").find((l) => l.includes("marksman [" + cell + "]")) ?? "";

	it("prints a slow sweep as late and does not fail the run", async () => {
		const { text, failures } = await run(3000);
		expect(row(text, "sweep")).toMatch(
			/^◷ .*late: took \d+ms, over the 1500ms budget/,
		);
		expect(failures).toBe(0);
		expect(text).toMatch(/· 2 late \(over budget, not a pass\)/);
	});

	it("passes a right answer inside the budget", async () => {
		const { text } = await run(100);
		expect(row(text, "sweep")).toMatch(/^✓ /);
		expect(row(text, "edit")).toMatch(/^✓ /);
		expect(text).not.toMatch(/late \(over budget/);
	});

	// Round 1 judged the edit on the primary's own time: the settles the cell
	// sleeps before a retry's answer were left out (CodeRabbit on #6532).
	it("counts the retry settles in the retry's time, not as a late pass", async () => {
		const { text } = await run(100, {
			touches: [
				confirmed(DIRTY),
				{ diags: [], confirmation: "unconfirmed" },
				...Array.from({ length: 4 }, () => confirmed(DIRTY)),
			],
		});
		expect(row(text, "edit")).toMatch(
			/^✗ .*first-unconfirmed .*retries=1 retry=1850ms/,
		);
		expect(row(text, "edit")).not.toContain("late:");
	});

	// Recurrence: #6475, the cell added the requested settle, so a settle that
	// took longer on a loaded runner never showed in the edit's time.
	it("counts the settle as long as it took", async () => {
		const clock = { now: 0, flushMs: 0, touchMs: 0 };
		const spy = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
		try {
			const { text } = await run(100, {
				clock,
				sleep: async () => {
					clock.now += 2000;
				},
				touches: [
					confirmed(DIRTY),
					{ diags: [], confirmation: "unconfirmed" },
					...Array.from({ length: 4 }, () => confirmed(DIRTY)),
				],
			});
			expect(row(text, "edit")).toContain("answered on try 2 after 2200ms");
		} finally {
			spy.mockRestore();
		}
	});

	// Recurrence: #6475, mode=full never asks opt-in fallow, so its cell stayed
	// red behind a known-red entry.
	it("exempts the sweep cell of an opt-in server, and says why", async () => {
		const { text, failures } = await run(100, {
			fx: {
				...MARKS_FX,
				kit: undefined,
				finding: { server: "fallow", line: 1, message: "x" },
			},
			touches: Array.from({ length: 6 }, () =>
				confirmed([{ ...DIRTY[0], serverId: "fallow" }]),
			),
			sweepDetails: undefined,
			isOptInAuxiliaryServerId,
		});
		expect(row(text, "sweep")).toMatch(
			/^∅ .*sweep: exempt — fallow is opt-in and mode=full does not ask it/,
		);
		expect(failures).toBe(0);
	});

	it("still fails a silent sweep for a server it does ask", async () => {
		const { text, failures } = await run(100, {
			sweepDetails: undefined,
			isOptInAuxiliaryServerId,
		});
		expect(row(text, "sweep")).toMatch(/^✗ .*lost-path/);
		expect(failures).toBe(1);
	});

	// Recurrence: #6475, a mode=full answer that said "1 unconfirmed" read as
	// lost-path on rust-borrow, a product fault nobody had.
	it.each([
		["the file unconfirmed", { lspFilesUnconfirmed: 1 }],
		["the finding's lane silent", { unconfirmedLspServerIds: ["marksman"] }],
	])("fails a sweep with %s as unconfirmed", async (_, sweepDetails) => {
		const { text, failures } = await run(100, {
			sweepExecute: async () => ({ details: sweepDetails, content: [] }),
		});
		expect(row(text, "sweep")).toMatch(/^✗ .*\(unconfirmed\)/);
		expect(row(text, "sweep")).not.toContain("lost-path");
		expect(failures).toBe(1);
	});

	// Recurrence: an incomplete lane of another server must not excuse a
	// finding missing from the primary's complete answer (a false clean).
	it("keeps lost-path when only another server's lane was silent", async () => {
		const { text, failures } = await run(100, {
			sweepExecute: async () => ({
				details: {
					lspFilesUnconfirmed: 0,
					unconfirmedLspServerIds: ["typos"],
				},
				content: [],
			}),
		});
		expect(row(text, "sweep")).toMatch(/^✗ .*\(lost-path\)/);
		expect(failures).toBe(1);
	});

	it("fails a wrong answer as it did, however slow", async () => {
		const { text, failures } = await run(3000, {
			touches: [
				confirmed(DIRTY),
				...Array.from({ length: 6 }, () => confirmed([])),
			],
		});
		expect(row(text, "edit")).toMatch(/^✗ /);
		expect(failures).toBeGreaterThan(0);
	});
});

// Recurrence: #6475 slice 6, a cell judged the sum of all its tries, so a
// first edit with no answer and a confirmed retry read green.
describe("the first edit decides a budget cell (#6475)", () => {
	const unconfirmed = { diags: [], confirmation: "unconfirmed" };
	const run = async (
		touches: StubOpts["touches"],
		elapsed: number[],
		over: Partial<StubOpts> = {},
	) => {
		const { text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [confirmed(DIRTY), confirmed([]), ...touches],
			editTiming: { primaryMs: 10, wholeMs: 10 },
			elapsed,
			budgetKnownRed: {},
			...over,
		});
		const lines = text.split("\n");
		return {
			row: (cell: string) =>
				lines.find((l) => l.includes(`marksman [${cell}]`)) ?? "",
			timing: (cell: string) =>
				lines
					.filter((l) => l.startsWith("LSP_EDIT_TIMING "))
					.map((l) => JSON.parse(l.slice("LSP_EDIT_TIMING ".length)))
					.find((t) => t.cell === cell),
		};
	};

	// An over-budget first answer is not named as a later try.
	it("names no retry for a late answer on the first try", async () => {
		const { row } = await run([confirmed([]), confirmed(DIRTY)], [1600, 100]);
		expect(row("warm-clean")).toContain("budget-burn");
		expect(row("warm-clean")).not.toContain("answered on try");
	});

	it.each([
		[100, 200],
		[900, 900],
	])(
		"reds an unanswered first clean edit that a retry confirms (%sms, %sms)",
		async (first, second) => {
			const { row, timing } = await run(
				[unconfirmed, confirmed([]), confirmed(DIRTY)],
				[first, second, 100, 100],
			);
			expect(row("warm-clean")).toMatch(
				new RegExp(
					`^✗ .*first-unconfirmed .* in ${first}ms; answered on try 2 after \\d+ms.*retries=1 retry=\\d+ms`,
				),
			);
			expect(row("warm-clean")).not.toContain("budget-burn");
			expect(row("warm-clean")).toContain("| leftover (");
			expect(timing("warm-clean")).toMatchObject({
				primaryMs: first,
				retries: 1,
				platform: process.platform,
			});
			// The second try and the settle before it.
			expect(timing("warm-clean").retryMs).toBeGreaterThanOrEqual(
				second + 1_750,
			);
		},
	);

	it("reds an unanswered first seeded edit that a retry finds", async () => {
		const { row, timing } = await run(
			[confirmed([]), unconfirmed, confirmed(DIRTY)],
			[100, 100, 200, 100],
		);
		expect(row("edit")).toMatch(
			/^✗ .*first-unconfirmed .*in 100ms; answered on try 2 after \d+ms.*retries=1/,
		);
		expect(timing("edit")).toMatchObject({ primaryMs: 100, retries: 1 });
	});

	it("keeps unconfirmed for a clean edit no try answers", async () => {
		const { row } = await run(
			[unconfirmed, unconfirmed, unconfirmed, unconfirmed, unconfirmed],
			[900, 900, 900, 100],
		);
		expect(row("warm-clean")).toMatch(/^✗ .*warm-clean: unconfirmed —/);
	});

	it("judges the first clean answer's findings, not the retry's clean one", async () => {
		const { row } = await run(
			[confirmed(DIRTY), confirmed([]), confirmed(DIRTY)],
			[100, 200, 100, 100],
		);
		expect(row("warm-clean")).toMatch(
			/^✗ .*unexpected-findings .*in 100ms.*answered on try 2/,
		);
	});

	it("names the server version the wire gave", async () => {
		const { timing } = await run(
			[confirmed([]), confirmed(DIRTY)],
			[100, 100, 100],
			{ serverInfo: { name: "s", version: "9.9" }, warmServerId: "stub" },
		);
		expect(timing("edit").serverVersion).toBe("9.9");
		expect(timing("edit").retries).toBe(0);
	});

	// A retry that confirmed, with findings, was no answer: the row read a
	// known `unconfirmed` and the run exited 0 (review F1 on #6862).
	it("reds an unanswered first edit that a retry answers with findings", async () => {
		const { row } = await run(
			[unconfirmed, confirmed(DIRTY), confirmed(DIRTY)],
			[100, 100, 100],
			{
				budgetKnownRed: {
					"marksman|warm-clean": { verdict: "unconfirmed", issue: "#1 x" },
				},
			},
		);
		expect(row("warm-clean")).toMatch(
			/^✗ .*first-unconfirmed .*answered on try 2 after \d+ms showing 1 finding/,
		);
	});

	// The first try's row printed the retry's document version, pull failure and
	// publication (review F2 on #6862).
	it("shows the judged try's wire, not a retry's", async () => {
		let sent = 0;
		const finding = DIRTY[0];
		const { row } = await run(
			[confirmed(DIRTY), confirmed([]), confirmed(DIRTY)],
			[100, 100, 100],
			{
				onTouch: (wireTap, _sink, file) => {
					const n = ++sent;
					const client = { serverId: finding.serverId, root: "/root-a" };
					const uri = pathToUri(realpathOrResolve(file));
					wireTap(client, {
						type: "send-request",
						message: {
							id: n,
							method: "textDocument/diagnostic",
							params: { textDocument: { uri, version: n } },
						},
					});
					wireTap(client, {
						type: "receive-response",
						message: { id: n, error: { code: -1, message: `FAIL-${n}` } },
					});
					wireTap(client, {
						type: "receive-notification",
						message: {
							method: "textDocument/publishDiagnostics",
							params: { uri, version: n, diagnostics: [finding] },
						},
					});
				},
			},
		);
		// The landing is touch 2, the judged first try touch 3.
		expect(row("warm-clean")).toContain("published=v3");
		expect(row("warm-clean")).toContain("FAIL-3");
		expect(row("warm-clean")).not.toContain("FAIL-4");
		expect(row("warm-clean")).toMatch(/marksman=v3/);
	});

	it("names the try that delivered the turn-end finding", async () => {
		const { row } = await run(
			[confirmed([]), unconfirmed, confirmed(DIRTY)],
			[100, 100, 100],
		);
		expect(row("turn-end")).toContain("on try 2, not by the first edit");
	});

	// The edit's answer is the finding, confirmed or not.
	it("counts an unconfirmed retry that found the seeded defect", async () => {
		const found = { diags: DIRTY, confirmation: "unconfirmed" };
		const { row } = await run(
			[confirmed([]), unconfirmed, found],
			[100, 100, 100],
		);
		expect(row("edit")).toContain("first-unconfirmed");
		expect(row("edit")).toContain("answered on try 2");
	});

	// An edit retry that neither confirms nor finds is no answer.
	it("keeps lost-path when no edit try answers", async () => {
		const { row } = await run(
			[confirmed([]), unconfirmed, unconfirmed],
			[100, 100, 100],
		);
		expect(row("edit")).toContain("lost-path");
		expect(row("edit")).not.toContain("answered on try");
	});

	// A confirmed empty retry read as a slow first answer (review F6 on #6862).
	it("keeps lost-path when an edit retry confirms without the finding", async () => {
		const { row } = await run(
			[confirmed([]), unconfirmed, confirmed([])],
			[100, 100, 100],
		);
		expect(row("edit")).toContain("lost-path");
		expect(row("edit")).not.toContain("first-unconfirmed");
	});

	// `record` could take the last try's `unreadable`.
	it("reds a cell whose first try alone was unreadable", async () => {
		let reads = 0;
		const { row } = await run(
			[unconfirmed, confirmed([]), confirmed(DIRTY)],
			[100, 100, 100],
			{
				editTiming: {
					primaryMs: 10,
					wholeMs: 10,
					get unreadable() {
						return ++reads === 1 ? "gone" : (null as unknown as string);
					},
				},
			},
		);
		expect(row("warm-clean")).toContain("read: gone (primary-unreadable)");
	});

	it("names the auxiliary's own version on its cell", async () => {
		const { timing } = await run([confirmed([]), confirmed(DIRTY)], [], {
			fx: { ...MARKS_FX, auxiliaryServerIds: ["typos"] },
			touches: Array.from({ length: 8 }, () => confirmed(DIRTY)),
			landingCeilingMs: 1,
			serverInfo: { name: "typos", version: "0.1.59" },
			serverInfoId: "typos",
		});
		expect(timing("auxiliary:typos").serverVersion).toBe("0.1.59");
	});
});

describe("touch measurement classifiers and artifact parser (#6175)", () => {
	const subject = { pid: 1, filePath: "/tmp/f", source: "s1" };
	const send = {
		serverId: "s",
		root: "/r",
		uri: "file:///tmp/f",
		method: "textDocument/didChange",
		version: 1,
		wireOrdinal: 1,
	};
	const observedTrace = {
		fixture: "php",
		launch: "intelephense",
		serverName: "intelephense",
		serverVersion: "1.0",
		loadMode: "idle",
		sampleConfig: TOUCH_TRACE_SAMPLE_CONFIG,
		subject,
		wireSends: [send],
		wireTruncated: false,
		metadata: {
			diagnosticsTimedOut: false,
			confirmation: "confirmed",
			primaryAnswered: true,
		},
		ownCount: 1,
	};
	it("labels wire sends as wire ordinals and settles confirmed touches at touch-return", () => {
		const row = classifyTouchTraceRow(observedTrace);
		expect(row.evidence).toBe("observed");
		expect(row.stage).toBe("touch-return");
		expect(row.wireSends![0].ordinalKind).toBe("wire");
		expect(row.wireSends![0]).not.toHaveProperty("evidenceOrdinal");
	});
	it.each([
		["ownCount 0", { ...observedTrace, ownCount: 0 }, "missing-touch-record"],
		["ownCount 2", { ...observedTrace, ownCount: 2 }, "duplicate-touch-record"],
		["truncated", { ...observedTrace, wireTruncated: true }, "wire-truncated"],
		[
			"invalid send",
			{ ...observedTrace, wireSends: [{ ...send, serverId: "" }] },
			"invalid-wire-send",
		],
		[
			"missing timeout",
			{
				...observedTrace,
				metadata: { ...observedTrace.metadata, diagnosticsTimedOut: null },
			},
			"missing-diagnosticsTimedOut",
		],
		[
			"missing primary",
			{
				...observedTrace,
				metadata: { ...observedTrace.metadata, primaryAnswered: undefined },
			},
			"missing-primaryAnswered",
		],
		[
			"bad confirmation",
			{
				...observedTrace,
				metadata: { ...observedTrace.metadata, confirmation: "weird" },
			},
			"missing-confirmation",
		],
		[
			"missing identity",
			{ ...observedTrace, sampleConfig: "" },
			"missing-identity",
		],
	])("reads %s as inconclusive", (_label, input, reason) => {
		const row = classifyTouchTraceRow(input);
		expect(row.evidence).toBe("inconclusive");
		expect(row.inconclusiveReason).toBe(reason);
		expect(row.stage).toBeNull();
	});
	it("keeps timeout-no-reason evidence inconclusive", () => {
		const row = classifyTouchTraceRow({
			...observedTrace,
			metadata: {
				diagnosticsTimedOut: true,
				confirmation: "inconclusive",
				primaryAnswered: false,
			},
		});
		expect(row.evidence).toBe("inconclusive");
		expect(row.inconclusiveReason).toBe("missing-inconclusiveReason");
		expect(row.stage).toBeNull();
	});
	it("records the timeout stage from the evidence owner's reason", () => {
		const row = classifyTouchTraceRow({
			...observedTrace,
			metadata: {
				diagnosticsTimedOut: true,
				confirmation: "inconclusive",
				primaryAnswered: false,
				inconclusiveReason: "diagnostics-wait",
			},
		});
		expect(row.evidence).toBe("observed");
		expect(row.stage).toBe("diagnostics-wait");
	});
	it("computes dirty-tail p50/p99/max from observed samples", () => {
		const row = classifyDirtyTailRow({
			fixture: "dart",
			launch: "dart language-server",
			serverVersion: "3.0",
			loadMode: "idle",
			sampleConfig: dirtyTailSampleConfig(3),
			expectedN: 3,
			samples: [
				{ ms: 30, confirmed: true, found: true },
				{ ms: 10, confirmed: true, found: true },
				{ ms: 20, confirmed: true, found: true },
			],
		});
		expect(row).toMatchObject({
			evidence: "observed",
			n: 3,
			samplesMs: [30, 10, 20],
			p50: 20,
			p99: 30,
			max: 30,
			inconclusiveReason: null,
		});
		expect(DIRTY_TAIL_SAMPLES).toBe(12);
	});
	it.each([
		[
			"fewer samples",
			{ expectedN: 3, samples: [{ ms: 5, confirmed: true, found: true }] },
			"incomplete-samples",
		],
		[
			"unconfirmed sample",
			{
				expectedN: 1,
				samples: [{ ms: 5, confirmed: false, found: true }],
			},
			"invalid-sample",
		],
		[
			"missing finding",
			{
				expectedN: 1,
				samples: [{ ms: 5, confirmed: true, found: false }],
			},
			"invalid-sample",
		],
		[
			"missing ms",
			{
				expectedN: 1,
				samples: [{ ms: null, confirmed: true, found: true }],
			},
			"invalid-sample",
		],
		[
			"missing identity",
			{
				launch: "",
				expectedN: 1,
				samples: [{ ms: 5, confirmed: true, found: true }],
			},
			"missing-identity",
		],
	])("reads dirty tail with %s as inconclusive", (_label, patch, reason) => {
		const row = classifyDirtyTailRow({
			fixture: "dart",
			launch: "dart language-server",
			sampleConfig: dirtyTailSampleConfig(3),
			loadMode: "idle",
			...patch,
		});
		expect(row.evidence).toBe("inconclusive");
		expect(row.inconclusiveReason).toBe(reason);
		expect(row.p50).toBeNull();
		expect(row.p99).toBeNull();
		expect(row.max).toBeNull();
	});
	it("parses an old artifact with none of the new rows", () => {
		const legacy = [
			"Live tool-smoke (#209) — LSP production budgets (#6163)",
			"✓ dart dart language-server [warm-clean] 0 warm-clean: clean-in-budget",
			"",
		].join("\n");
		expect(parseTouchMeasurementRows(legacy)).toEqual({
			traces: [],
			editTimings: [],
			dirtyTails: [],
			skipped: 0,
		});
	});
	it("parses new rows and forces rows missing evidence to inconclusive", () => {
		const tailObserved = classifyDirtyTailRow({
			fixture: "dart",
			launch: "dart language-server",
			loadMode: "idle",
			sampleConfig: dirtyTailSampleConfig(2),
			expectedN: 2,
			samples: [
				{ ms: 10, confirmed: true, found: true },
				{ ms: 20, confirmed: true, found: true },
			],
		});
		const traceObserved = classifyTouchTraceRow(observedTrace);
		const text = [
			`LSP_PRODUCTION_TRACE ${JSON.stringify(traceObserved)}`,
			`LSP_DIRTY_TAIL ${JSON.stringify(tailObserved)}`,
			`LSP_PRODUCTION_TRACE ${JSON.stringify({ fixture: "php", launch: "x" })}`,
			`LSP_DIRTY_TAIL ${JSON.stringify({ fixture: "dart", launch: "x" })}`,
			"LSP_DIRTY_TAIL {not-json",
			"other line",
		].join("\n");
		const parsed = parseTouchMeasurementRows(text);
		expect(parsed.skipped).toBe(1);
		expect(parsed.traces).toHaveLength(2);
		expect(parsed.traces[0].evidence).toBe("observed");
		expect(parsed.traces[1].evidence).toBe("inconclusive");
		expect(parsed.traces[1].inconclusiveReason).toBe("missing-evidence");
		expect(parsed.dirtyTails).toHaveLength(2);
		expect(parsed.dirtyTails[0]).toMatchObject({
			evidence: "observed",
			p50: 20,
			p99: 20,
			max: 20,
		});
		expect(parsed.dirtyTails[1].evidence).toBe("inconclusive");
		expect(parsed.dirtyTails[1].p50).toBeNull();
	});
	it("round trips complete tail evidence and refuses altered summaries", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.integer({ min: 0, max: 100000 }), {
					minLength: 1,
					maxLength: 32,
				}),
				(timings) => {
					const row = classifyDirtyTailRow({
						fixture: "dart",
						launch: "dart",
						sampleConfig: dirtyTailSampleConfig(timings.length),
						expectedN: timings.length,
						samples: timings.map((ms) => ({
							ms,
							confirmed: true,
							found: true,
						})),
					});
					const parse = (value: unknown) =>
						parseTouchMeasurementRows(`LSP_DIRTY_TAIL ${JSON.stringify(value)}`)
							.dirtyTails[0];
					expect(parse(row)).toEqual(row);
					for (const field of ["p50", "p99", "max"] as const)
						expect(
							parse({ ...row, [field]: Number(row[field]) + 1 }).evidence,
						).toBe("inconclusive");
				},
			),
		);
	});
	it.each([
		["incomplete", { expectedN: 12 }],
		["excess", { expectedN: 1 }],
		["statistics", { p50: 999, p99: 888, max: 777 }],
		["attempted", { attempted: 9 }],
		["config", { sampleConfig: dirtyTailSampleConfig(12) }],
	])("rejects artifact tail %s evidence", (_label, patch) => {
		const row = classifyDirtyTailRow({
			fixture: "dart",
			launch: "dart",
			sampleConfig: dirtyTailSampleConfig(2),
			expectedN: 2,
			samples: [
				{ ms: 10, confirmed: true, found: true },
				{ ms: 20, confirmed: true, found: true },
			],
		});
		const parsed = parseTouchMeasurementRows(
			`LSP_DIRTY_TAIL ${JSON.stringify({ ...row, ...patch })}`,
		);
		expect(parsed.dirtyTails[0].evidence).toBe("inconclusive");
	});
	it.each(["", "   ", false, null])(
		"names invalid artifact reason %s",
		(reason) => {
			const parsed = parseTouchMeasurementRows(
				`LSP_DIRTY_TAIL ${JSON.stringify({ evidence: "inconclusive", inconclusiveReason: reason })}`,
			);
			expect(parsed.dirtyTails[0].inconclusiveReason).toBe("missing-evidence");
		},
	);
	it("rejects inconsistent retained trace evidence and duplicate subjects", () => {
		const row = classifyTouchTraceRow(observedTrace);
		for (const patch of [
			{ diagnosticsTimedOut: true },
			{ wireTruncated: "false" },
			{ wireSends: undefined },
			{ confirmation: "inconclusive" },
			{ stage: "invented" },
			{ metadata: { ...observedTrace.metadata, source: "other" } },
			{ ownCount: 2 },
			{ ownCount: null },
		]) {
			const parsed = parseTouchMeasurementRows(
				`LSP_PRODUCTION_TRACE ${JSON.stringify({ ...row, ...patch })}`,
			);
			expect(parsed.traces[0].evidence, JSON.stringify(patch)).toBe(
				"inconclusive",
			);
		}
		const line = `LSP_PRODUCTION_TRACE ${JSON.stringify(row)}`;
		expect(
			parseTouchMeasurementRows(`${line}\n${line}`).traces.map(
				(r) => r.evidence,
			),
		).toEqual(["inconclusive", "inconclusive"]);
	});
	it("rejects empty incomplete reasons at the producer", () => {
		expect(
			classifyDirtyTailRow({
				fixture: "dart",
				launch: "dart",
				sampleConfig: dirtyTailSampleConfig(12),
				expectedN: 12,
				samples: [{ ms: 10, confirmed: true, found: true }],
				incompleteReason: "",
			}).evidence,
		).toBe("inconclusive");
	});
	it("refuses relabelled inconclusive evidence", () => {
		const trace = classifyTouchTraceRow({ ...observedTrace, ownCount: 0 });
		const tail = classifyDirtyTailRow({
			fixture: "dart",
			launch: "dart",
			sampleConfig: dirtyTailSampleConfig(12),
			expectedN: 12,
			samples: [],
		});
		const parsed = parseTouchMeasurementRows(
			`LSP_PRODUCTION_TRACE ${JSON.stringify({ ...trace, evidence: "observed" })}\nLSP_DIRTY_TAIL ${JSON.stringify({ ...tail, evidence: "observed" })}`,
		);
		expect(parsed.traces[0].evidence).toBe("inconclusive");
		expect(parsed.dirtyTails[0].evidence).toBe("inconclusive");
	});
	it("refuses an unrecognized absent-confirmation shape", () => {
		for (const metadata of [
			{
				diagnosticsTimedOut: true,
				primaryAnswered: true,
				inconclusiveReason: "diagnostics-wait",
			},
			{
				diagnosticsTimedOut: false,
				primaryAnswered: false,
				inconclusiveReason: "diagnostics-wait",
			},
		])
			expect(
				classifyTouchTraceRow({ ...observedTrace, metadata }).evidence,
			).toBe("inconclusive");
	});
	it("reads the original artifact trace without a retained ownCount", () => {
		const row = classifyTouchTraceRow(observedTrace);
		delete row.ownCount;
		expect(
			parseTouchMeasurementRows(`LSP_PRODUCTION_TRACE ${JSON.stringify(row)}`)
				.traces[0].evidence,
		).toBe("observed");
	});
	it("accepts production timeout metadata without confirmation", () => {
		const row = classifyTouchTraceRow({
			...observedTrace,
			metadata: {
				diagnosticsTimedOut: true,
				primaryAnswered: false,
				inconclusiveReason: "diagnostics-wait",
			},
		});
		expect(row).toMatchObject({
			evidence: "observed",
			confirmation: null,
			stage: "diagnostics-wait",
		});
		expect(
			parseTouchMeasurementRows(`LSP_PRODUCTION_TRACE ${JSON.stringify(row)}`)
				.traces[0].evidence,
		).toBe("observed");
	});
	it.each(
		["trace", "dirty-tail"].flatMap((kind) =>
			["fixture", "launch", "loadMode", "sampleConfig"].map((field) => [
				kind,
				field,
			]),
		),
	)(
		"refuses omitted %s artifact %s without producer defaults",
		(kind, field) => {
			const complete =
				kind === "trace"
					? classifyTouchTraceRow(observedTrace)
					: classifyDirtyTailRow({
							fixture: "dart",
							launch: "dart",
							sampleConfig: dirtyTailSampleConfig(1),
							expectedN: 1,
							samples: [{ ms: 10, confirmed: true, found: true }],
						});
			delete complete[field];
			const parsed = parseTouchMeasurementRows(
				`${kind === "trace" ? "LSP_PRODUCTION_TRACE" : "LSP_DIRTY_TAIL"} ${JSON.stringify(complete)}`,
			);
			const row = (kind === "trace" ? parsed.traces : parsed.dirtyTails)[0];
			expect(row).toMatchObject({
				evidence: "inconclusive",
				inconclusiveReason: "missing-evidence",
			});
			expect(carryNightKey(row)).toBeNull();
			expect(row).not.toHaveProperty(field);
		},
	);
	it.each(["trace", "dirty-tail"])(
		"keeps every %s artifact identity cell explicit",
		(kind) => {
			const complete =
				kind === "trace"
					? classifyTouchTraceRow(observedTrace)
					: classifyDirtyTailRow({
							fixture: "dart",
							launch: "dart",
							loadMode: "idle",
							sampleConfig: dirtyTailSampleConfig(1),
							expectedN: 1,
							samples: [{ ms: 10, confirmed: true, found: true }],
						});
			const prefix =
				kind === "trace" ? "LSP_PRODUCTION_TRACE" : "LSP_DIRTY_TAIL";
			const parse = (input: unknown) => {
				const parsed = parseTouchMeasurementRows(
					`${prefix} ${JSON.stringify(input)}`,
				);
				expect(parsed.skipped).toBe(0);
				return (kind === "trace" ? parsed.traces : parsed.dirtyTails)[0];
			};
			const present = parse(complete);
			expect(present).toEqual(complete);
			expect(carryNightKey(present)).toBe(
				JSON.stringify([
					complete.fixture,
					complete.launch,
					complete.loadMode,
					complete.sampleConfig,
					null,
				]),
			);
			expect(compareCarryNights([present], [present])).toMatchObject({
				matched: [{ current: present, previous: present }],
				fresh: [],
				absent: [],
			});
			expect(compareCarryNights([], [present]).absent).toEqual([present]);
			for (const field of ["fixture", "launch", "loadMode", "sampleConfig"]) {
				for (const value of [undefined, null, "", "  ", 42, {}]) {
					const row = parse({ ...complete, [field]: value });
					expect(row.evidence, `${field}=${JSON.stringify(value)}`).toBe(
						"inconclusive",
					);
					expect(row.inconclusiveReason).toBe("missing-evidence");
					expect(carryNightKey(row)).toBeNull();
					expect(row[field]).toEqual(value);
				}
			}
			const legacy = parse({ evidence: "observed" });
			expect(legacy).toMatchObject({
				evidence: "inconclusive",
				inconclusiveReason: "missing-evidence",
			});
			expect(carryNightKey(legacy)).toBeNull();
			expect(compareCarryNights([legacy], [legacy])).toEqual({
				matched: [],
				fresh: [legacy],
				absent: [legacy],
			});
			const relabelled = parse({
				...complete,
				evidence: "observed",
				...(kind === "trace" ? { ownCount: 0 } : { samplesMs: [] }),
			});
			expect(relabelled).toMatchObject({
				evidence: "inconclusive",
				inconclusiveReason: "missing-evidence",
			});
			expect(carryNightKey(relabelled)).toBe(carryNightKey(complete));
			expect(compareCarryNights([relabelled], [complete]).matched).toEqual([
				{
					key: carryNightKey(complete),
					current: relabelled,
					previous: complete,
				},
			]);
			for (const payload of ["{bad", "null", "42", '\"text\"']) {
				const parsed = parseTouchMeasurementRows(`${prefix} ${payload}`);
				expect(parsed).toEqual({
					traces: [],
					dirtyTails: [],
					editTimings: [],
					skipped: 1,
				});
				expect(
					compareCarryNights(
						[...parsed.traces, ...parsed.dirtyTails],
						[complete],
					).absent,
				).toEqual([complete]);
			}
		},
	);
	it("keeps duplicate subjects keyed but inconclusive in carry-night comparisons", () => {
		const row = classifyTouchTraceRow(observedTrace);
		const line = `LSP_PRODUCTION_TRACE ${JSON.stringify(row)}`;
		const { traces } = parseTouchMeasurementRows(`${line}\n${line}`);
		for (const duplicate of traces) {
			expect(duplicate).toMatchObject({
				evidence: "inconclusive",
				inconclusiveReason: "duplicate-subject",
			});
			expect(carryNightKey(duplicate)).toBe(carryNightKey(row));
		}
		expect(compareCarryNights(traces, [row, row])).toEqual({
			matched: traces.map((current) => ({
				key: carryNightKey(row),
				current,
				previous: row,
			})),
			fresh: [],
			absent: [],
		});
	});
	it("conserves keyed and unkeyed carry-night populations", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						fixture: fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
						launch: fc.constant("dart"),
						loadMode: fc.constant("idle"),
						sampleConfig: fc.constant("v1"),
					}),
				),
				(previous) => {
					const result = compareCarryNights(previous, previous);
					const unkeyed = previous.filter((row) => carryNightKey(row) === null);
					expect(result.fresh).toEqual(unkeyed);
					expect(result.absent).toEqual(unkeyed);
					expect(result.matched.length + result.absent.length).toBe(
						previous.length,
					);
					expect(result.matched.length + result.fresh.length).toBe(
						previous.length,
					);
				},
			),
		);
	});
	it("keys carry-night comparison on fixture, launch, load mode and sample config only", () => {
		const base = {
			fixture: "dart",
			launch: "dart language-server",
			loadMode: "idle",
			sampleConfig: dirtyTailSampleConfig(12),
			serverVersion: "1.0",
			evidence: "observed",
		};
		expect(carryNightKey(base)).toBe(
			carryNightKey({ ...base, serverVersion: "2.0" }),
		);
		for (const patch of [
			{ fixture: "cue" },
			{ launch: "other" },
			{ loadMode: "loaded" },
			{ sampleConfig: dirtyTailSampleConfig(6) },
		]) {
			expect(carryNightKey({ ...base, ...patch })).not.toBe(
				carryNightKey(base),
			);
		}
		expect(carryNightKey({ ...base, sampleConfig: undefined })).toBeNull();
		const comparison = compareCarryNights(
			[base, { ...base, loadMode: "loaded" }],
			[{ ...base, serverVersion: "0.9" }],
		);
		expect(comparison.matched).toHaveLength(1);
		expect(comparison.matched[0].previous.serverVersion).toBe("0.9");
		expect(comparison.fresh).toHaveLength(1);
		expect(comparison.absent.length).toBe(comparison.matched.length - 1);
	});
});

describe("production touch correlation (#6175)", () => {
	it.each([false, true])(
		"captures wire sends through a symlink document spelling (spelled=%s)",
		async (wireSpelling) => {
			const { text } = await runStubbedBudgets({
				fx: { ...MARKS_FX, lang: "php" },
				touches: [
					confirmed(DIRTY),
					confirmed([]),
					confirmed([]),
					confirmed(DIRTY),
				],
				elapsed: [100, 100, 100],
				symlinkDocument: true,
				wireSpelling,
			});
			const { traces } = parseTouchMeasurementRows(text);
			expect(traces.length).toBeGreaterThan(0);
			for (const row of traces) expect(row.wireSends).toHaveLength(2);
		},
	);
	// The auxiliary cell is the judged touch still timed by the harness clock:
	// the other cells read the driver's rows.
	it("keeps trace flushing out of the auxiliary cell's time", async () => {
		const clock = { now: 0, flushMs: 80, touchMs: 1400 };
		const spy = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
		try {
			const { text } = await runStubbedBudgets({
				fx: {
					...MARKS_FX,
					lang: "php",
					serverHint: "probe",
					auxiliaryServerIds: ["typos"],
				},
				touches: Array.from({ length: 6 }, () => confirmed(DIRTY)),
				clock,
				budgetKnownRed: {},
				landingCeilingMs: 1,
			});
			expect(/auxiliary:typos: .*/.exec(text)?.[0]).toContain("1400ms");
		} finally {
			spy.mockRestore();
		}
	});

	it.each(["read", "flush"])(
		"preserves touch results when trace %s fails",
		async (failure) => {
			const { text } = await runStubbedBudgets({
				fx: { ...MARKS_FX, lang: "php", serverHint: "probe" },
				touches: [
					confirmed(DIRTY),
					confirmed([]),
					confirmed([]),
					confirmed(DIRTY),
				],
				elapsed: [100, 100, 100],
				logReadFails: failure === "read",
				flushFails: failure === "flush",
				budgetKnownRed: {},
			});
			expect(text).toContain("clean-in-budget");
			expect(text).toContain("trace-collection-failed");
			expect(text).not.toContain('"evidence":"observed"');
		},
	);
	it("preserves the original touch exception when trace collection also fails", async () => {
		const { text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, lang: "php" },
			touches: [],
			trace: { mode: "thrown", events: [] },
			logReadFails: true,
		});
		expect(text).toContain("probe touch rejected");
		expect(text).toContain("trace-collection-failed");
		expect(text).not.toContain("EISDIR");
	});
	it.each(["php", "expert", "cmake", "dockerfile-official"])(
		"flushes each %s touch and matches its own lsp_touch_file subject",
		async (lang) => {
			const events: string[] = [];
			const { text, touchTexts } = await runStubbedBudgets({
				fx: { ...MARKS_FX, lang },
				touches: [
					confirmed(DIRTY),
					confirmed([]),
					confirmed([]),
					confirmed(DIRTY),
				],
				trace: { events },
				serverInfo: { name: "probe-ls", version: "1.2.3" },
			});
			expect(events).toEqual(
				touchTexts.flatMap(() => ["flush", "touch", "flush"]),
			);
			const traces = text
				.split("\n")
				.filter((line) => line.startsWith("LSP_PRODUCTION_TRACE "))
				.map((line) => JSON.parse(line.slice("LSP_PRODUCTION_TRACE ".length)));
			expect(traces).toHaveLength(touchTexts.length);
			expect(new Set(traces.map((row) => row.subject.source)).size).toBe(
				touchTexts.length,
			);
			for (const row of traces) {
				expect(row).toMatchObject({
					evidence: "observed",
					serverName: "probe-ls",
					serverVersion: "1.2.3",
					confirmation: "confirmed",
					primaryAnswered: true,
					diagnosticsTimedOut: false,
					inconclusiveReason: null,
					stage: "touch-return",
				});
				expect(row.wireSends).toHaveLength(2);
				expect(
					row.wireSends.map((send: { root: string }) => send.root),
				).toEqual(["/root-a", "/root-b"]);
				expect(row.wireSends![0]).toMatchObject({
					serverId: "stub",
					wireOrdinal: traces.indexOf(row) + 1,
					ordinalKind: "wire",
					method: "textDocument/didChange",
				});
				expect(row.wireSends![0]).not.toHaveProperty("evidenceOrdinal");
			}
		},
	);
	it("leaves other fixtures outside the trace population", async () => {
		const events: string[] = [];
		const { text, touchTexts } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed(DIRTY),
			],
			trace: { events },
		});
		expect(text).not.toContain("LSP_PRODUCTION_TRACE");
		expect(events).toEqual(touchTexts.map(() => "touch"));
	});
	it("retains exactly 128 wire sends without truncating", async () => {
		const { text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, lang: "php" },
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed(DIRTY),
			],
			trace: { mode: "boundary", events: [] },
		});
		const traces = text
			.split("\n")
			.filter((line) => line.startsWith("LSP_PRODUCTION_TRACE "))
			.map((line) => JSON.parse(line.slice("LSP_PRODUCTION_TRACE ".length)));
		expect(traces.length).toBeGreaterThan(0);
		for (const row of traces) {
			expect(row.evidence).toBe("observed");
			expect(row.wireSends).toHaveLength(128);
			expect(row.wireTruncated).toBe(false);
		}
	});
	it.each([
		"missing",
		"duplicate",
		"incomplete",
		"overflow",
		"bad-timeout",
		"bad-confirmation",
		"timeout-no-reason",
		"thrown",
	])("keeps %s evidence inconclusive", async (mode) => {
		const { text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, lang: "php" },
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed(DIRTY),
			],
			trace: { mode, events: [] },
		});
		expect(text).toContain('"evidence":"inconclusive"');
		expect(text).not.toContain('"evidence":"observed"');
		if (mode === "overflow") expect(text).toContain('"wireTruncated":true');
	});
	it("records the production timeout stage without changing its verdict", async () => {
		const { text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, lang: "cmake" },
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed(DIRTY),
			],
			trace: { mode: "timeout", events: [] },
		});
		expect(text).toContain('"diagnosticsTimedOut":true');
		expect(text).toContain('"stage":"diagnostics-wait"');
		expect(text).toContain('"primaryAnswered":false');
	});
});

describe("dirty-edit tail rows (#6175)", () => {
	it("records 12-sample idle tail statistics for a tail fixture", async () => {
		const tailFx = {
			...MARKS_FX,
			lang: "terraform",
			serverHint: "terraform-ls",
			tools: ["terraform-ls"],
		};
		const touches = [
			confirmed(DIRTY),
			confirmed([]),
			confirmed([]),
			confirmed(DIRTY),
			...Array.from({ length: 12 }, () => confirmed(DIRTY)),
		];
		const { text } = await runStubbedBudgets({
			fx: tailFx,
			touches,
			elapsed: [100, 100, 100],
			dirtyTails: true,
			dirtyTailSamples: 12,
			dirtyTailElapsedSequence: Array.from({ length: 12 }, (_, i) => i + 1),
			serverInfo: { name: "terraform-ls", version: "0.39.0" },
			warmServerId: "stub",
		});
		const rows = parseTouchMeasurementRows(text).dirtyTails;
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			fixture: "terraform",
			launch: "terraform-ls",
			serverVersion: "0.39.0",
			loadMode: "idle",
			sampleConfig: dirtyTailSampleConfig(12),
			expectedN: 12,
			n: 12,
			p50: 7,
			p99: 12,
			max: 12,
			evidence: "observed",
			inconclusiveReason: null,
		});
		expect(rows[0].samplesMs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
	});
	it("reads an unconfirmed tail sample as inconclusive", async () => {
		const tailFx = {
			...MARKS_FX,
			lang: "dart",
			serverHint: "dart language-server",
		};
		const touches = [
			confirmed(DIRTY),
			confirmed([]),
			confirmed([]),
			confirmed(DIRTY),
			confirmed(DIRTY),
			confirmed(DIRTY),
			{ diags: [], confirmation: "unconfirmed" },
		];
		const { text } = await runStubbedBudgets({
			fx: tailFx,
			touches,
			elapsed: [100, 100, 100],
			dirtyTails: true,
			dirtyTailSamples: 3,
			dirtyTailElapsedSequence: [5, 6, 7],
		});
		const rows = parseTouchMeasurementRows(text).dirtyTails;
		expect(rows).toHaveLength(1);
		expect(rows[0].evidence).toBe("inconclusive");
		expect(rows[0].inconclusiveReason).toBe("invalid-sample");
		expect(rows[0].p50).toBeNull();
	});
	it("reads a server ceiling that skipped tail samples as inconclusive", async () => {
		const tailFx = { ...MARKS_FX, lang: "typst", serverHint: "tinymist" };
		const { text } = await runStubbedBudgets({
			fx: tailFx,
			touches: [confirmed(DIRTY)],
			elapsed: [100, 100, 100],
			dirtyTails: true,
			dirtyTailSamples: 3,
			serverCeilingMs: 0,
		});
		const rows = parseTouchMeasurementRows(text).dirtyTails;
		expect(rows).toHaveLength(1);
		expect(rows[0].evidence).toBe("inconclusive");
		expect(rows[0].inconclusiveReason).toBe("server-ceiling");
	});
});

// #6175 L5 3b: the nightly's markdown tail row named `typos` and its gleam row
// named nothing, and marksman's tail edits never drew a publish.
describe("dirty-edit tail rows name and time the finding's owner (#6175)", () => {
	const warmUp = () => [
		confirmed(DIRTY),
		confirmed([]),
		confirmed([]),
		confirmed(DIRTY),
	];
	const tailRun = async (opts: Partial<StubOpts>) => {
		const run = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [...warmUp(), ...Array(3).fill(confirmed(DIRTY))],
			elapsed: [100, 100, 100],
			dirtyTails: true,
			dirtyTailSamples: 3,
			dirtyTailElapsedSequence: [5, 6, 7],
			...opts,
		});
		return {
			...run,
			row: parseTouchMeasurementRows(run.text).dirtyTails[0],
		};
	};

	// Recurrence: marksman's 507 ms held only for an edit that moves the
	// finding, and no field of the row said which edit it timed.
	it.each([...DIRTY_TAIL_LANGS])(
		"says which edit the %s tail row sampled",
		async (lang) => {
			const fixture = LSP_FIXTURES.find((f) => f.lang === lang)!;
			const { row, touchTexts } = await tailRun({
				fx: {
					...MARKS_FX,
					lang,
					dirtyTailShiftsFinding: fixture.dirtyTailShiftsFinding,
				},
			});
			const dirty = touchTexts[0];
			const tail = touchTexts.slice(-3);
			const shape = tail.every((text) => text.startsWith(dirty))
				? "appends-after-seeded-text"
				: "shifts-seeded-text";
			expect(shape).toBe(
				lang === "markdown"
					? "shifts-seeded-text"
					: "appends-after-seeded-text",
			);
			expect(row.editShape).toBe(shape);
		},
	);

	it("names no edit on a row that sent none", async () => {
		const { row } = await tailRun({ serverCeilingMs: 0 });
		expect(row.editShape).toBeNull();
	});

	// The stub's only `serverInfo` comes from server "stub", as typos' did.
	it("does not take another server's name for an owner that sent none", async () => {
		const { row } = await tailRun({
			warmServerId: "marksman",
			serverInfo: { name: "typos", version: "0.1.59" },
		});
		expect(row.serverName).toBe("marksman");
		expect(row.serverVersion).toBeNull();
	});

	it("leaves the name empty when no owner was resolved", async () => {
		const { row } = await tailRun({
			serverInfo: { name: "typos", version: "0.1.59" },
		});
		expect(row.serverName).toBeNull();
	});

	it("samples the owner alone, so an auxiliary cannot set the time or the finding", async () => {
		const { touchScopes } = await tailRun({
			fx: { ...MARKS_FX, auxiliaryServerIds: ["typos"] },
			warmServerId: "marksman",
			touches: [...warmUp(), ...Array(4).fill(confirmed(DIRTY))],
		});
		expect(touchScopes.slice(-3)).toEqual(["primary", "primary", "primary"]);
	});

	// marksman publishes only when its diagnostics change: run 50976778508's
	// trailing-newline edits drew none. This answer does the same.
	it("moves the finding's line on every marksman tail edit", async () => {
		const marksman = LSP_FIXTURES.find((f) => f.lang === "markdown");
		let line: number | undefined;
		const { row } = await tailRun({
			fx: {
				...MARKS_FX,
				...marksman,
				kit: MARKS_FX.kit,
				finding: MARKS_FX.finding,
			},
			warmServerId: "marksman",
			answer: (text, options) => {
				if (options.clientScope !== "primary") return undefined;
				const next = text.split("\n").indexOf("[x](missing.md)");
				const changed = next !== line;
				line = next;
				return changed
					? confirmed([{ ...DIRTY[0], range: { start: { line: next } } }])
					: { diags: [], confirmation: "unconfirmed" };
			},
		});
		expect(row.evidence).toBe("observed");
		expect(row.samplesMs).toEqual([5, 6, 7]);
	});

	it("keeps an owner that did not answer inconclusive", async () => {
		const { row } = await tailRun({
			warmServerId: "marksman",
			touches: [
				...warmUp(),
				...Array(3).fill({ diags: [], confirmation: "unconfirmed" }),
			],
		});
		expect(row.evidence).toBe("inconclusive");
		expect(row.p50).toBeNull();
	});
});

// #6136: the fish, powershell and vue warm-clean cells sum several touches
// and no row showed how many ran or what the first one answered.
describe("warm-clean touch traces (#6175)", () => {
	it.each(["fish", "powershell", "vue"])(
		"emits one timed, confirmed row per judged %s warm-clean touch",
		async (lang) => {
			const clock = { now: 0, flushMs: 100, touchMs: 725 };
			const spy = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
			try {
				const { text } = await runStubbedBudgets({
					fx: { ...MARKS_FX, lang, serverHint: "probe" },
					touches: [
						confirmed(DIRTY),
						confirmed([]),
						{ diags: [], confirmation: "unconfirmed" },
						confirmed([]),
						confirmed(DIRTY),
					],
					clock,
				});
				const judged = parseTouchMeasurementRows(text).traces.filter(
					(row) => row.cell === "warm-clean",
				);
				expect(judged).toHaveLength(2);
				expect(judged.map((row) => row.touchMs)).toEqual([725, 725]);
				expect(judged.map((row) => row.confirmation)).toEqual([
					"inconclusive",
					"confirmed",
				]);
				expect(judged.map((row) => row.evidence)).toEqual([
					"observed",
					"observed",
				]);
			} finally {
				spy.mockRestore();
			}
		},
	);

	// Recurrence (#6475): a rollover between a touch and the read of its row
	// left the trace with no row for it.
	it("keeps a touch's row when the log rolls over after it", async () => {
		const { text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, lang: "vue", serverHint: "probe" },
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				{ diags: [], confirmation: "unconfirmed" },
				confirmed([]),
				confirmed(DIRTY),
			],
			rollOver: true,
		});
		const judged = parseTouchMeasurementRows(text).traces.filter(
			(row) => row.cell === "warm-clean",
		);
		expect(judged.map((row) => row.evidence)).toEqual(["observed", "observed"]);
	});
});

describe("budget baseline gating through runLspBudgets", () => {
	it("removing the baseline entry turns the marksman burn red", async () => {
		const { failures, text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed(DIRTY),
			],
			elapsed: [1541, 530, 1520],
			budgetKnownRed: {},
		});
		expect(failures).toBeGreaterThanOrEqual(1);
		expect(text).toContain("budget-burn");
		expect(text).not.toContain("(known:");
	});

	it("a planted burn on a server with no baseline entry fails", async () => {
		const { failures, text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, serverHint: "other-server" },
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed(DIRTY),
			],
			elapsed: [1541, 530, 530],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		expect(failures).toBeGreaterThanOrEqual(1);
		expect(text).toContain("budget-burn");
	});

	it("a baseline cell that turns green reports stale and fails", async () => {
		// The live table holds no marksman warm-clean row (#6169 fixed it; run
		// 49611490718 passed it), so the stale path is pinned on an injected
		// strict row through the same
		// deps seam the no-baseline test above uses.
		const { failures, text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed(DIRTY),
			],
			elapsed: [320, 530, 530],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
			budgetKnownRed: {
				"marksman|warm-clean": {
					verdict: "budget-burn",
					issue: "test-local strict row",
				},
			},
		});
		expect(failures).toBeGreaterThanOrEqual(1);
		expect(text).toContain("stale-known-red");
	});
});

describe("harness setup and instant-unconfirmed touches (#6164 triage)", () => {
	it("lands the clean text until it reads clean, so a stale seeded finding cannot pose as unexpected", async () => {
		// Pre-fix the landing was one production touch: it consumed the stale
		// seeded answer, and the judged touch then read the next stale answer.
		const { failures, text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, serverHint: "other-server" },
			touches: [
				confirmed(DIRTY), // warm-up dirty
				confirmed(DIRTY), // landing attempt 1: stale seeded answer
				confirmed([]), // landing attempt 2: clean
				confirmed([]), // judged warm-clean
				confirmed(DIRTY), // edit seeded
			],
			elapsed: [100, 100, 100],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		expect(failures).toBe(0);
		expect(text).not.toContain("unexpected-findings");
	});

	it("re-touches inside the budget when a judged touch answers unconfirmed instantly", async () => {
		// rust on CI: 23-33 ms unconfirmed/lost-path — the cell judged an
		// answer the server had not computed yet, not a lost finding.
		const unconfirmed = { diags: [], confirmation: "unconfirmed" };
		const { failures, text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, serverHint: "other-server" },
			touches: [
				confirmed(DIRTY), // warm-up dirty
				confirmed([]), // clean landing
				unconfirmed, // judged warm-clean: instant, unanswered
				confirmed([]), // judged re-touch: confirmed clean
				unconfirmed, // edit: instant, unanswered
				confirmed(DIRTY), // edit re-touch: seeded found
			],
			elapsed: [25, 200, 30, 150, 100],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		// #6475: the re-touch still says an answer came, and both cells stay
		// red for the unanswered first edit.
		expect(failures).toBe(2);
		expect(text).toMatch(
			/warm-clean: first-unconfirmed .*in 25ms; answered on try 2/,
		);
		expect(text).toMatch(/edit: first-unconfirmed .*answered on try 2/);
	});

	it("does not re-touch a confidently clean edit answer (a real lost-path stays lost)", async () => {
		const { failures, text, touchTexts } = await runStubbedBudgets({
			fx: { ...MARKS_FX, serverHint: "other-server" },
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed([]), // edit: confirmed clean for dirty text — lost
			],
			elapsed: [100, 100, 100],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		expect(failures).toBeGreaterThanOrEqual(1);
		expect(text).toContain("edit: lost-path");
		expect(touchTexts).toHaveLength(4);
	});

	it("stops landing at its ceiling and records landing-unconfirmed instead of judging a stale clean", async () => {
		// Run 49394921505: the landing poll had no time ceiling, so a server
		// that never reads confirmed-clean burned the step's whole budget.
		const unconfirmed = { diags: [], confirmation: "unconfirmed" };
		const { failures, text, touchTexts } = await runStubbedBudgets({
			fx: { ...MARKS_FX, serverHint: "other-server" },
			touches: [
				confirmed(DIRTY), // warm-up dirty
				unconfirmed, // landing attempt 1: ceiling already spent
				confirmed([]), // judged warm-clean (must not be consumed)
				confirmed(DIRTY), // edit seeded
			],
			elapsed: [100, 100, 100],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
			landingCeilingMs: 0,
		});
		expect(failures).toBeGreaterThanOrEqual(1);
		expect(text).toContain("landing-unconfirmed");
		// warm-up + one landing touch; the judged touch is not spent on a
		// clean text that never landed.
		expect(touchTexts).toHaveLength(3);
	});

	it("re-touches a stale confirmed answer and still judges the first one", async () => {
		// Run 49412838944: pyright-explicit, docker-langserver, fsharp-script,
		// dart and clojure-lsp each returned exactly their seeded dirty count
		// on the judged clean touch, while the clean gate confirms the same
		// clean text clean — a stale dirty answer survived landing, and the
		// judged loop only re-touched unconfirmed answers, never this one.
		const { failures, text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, serverHint: "other-server" },
			touches: [
				confirmed(DIRTY), // warm-up dirty
				confirmed([]), // clean landing
				confirmed(DIRTY), // judged warm-clean: stale seeded answer
				confirmed([]), // judged re-touch: the clean answer
				confirmed(DIRTY), // edit seeded
			],
			elapsed: [100, 100, 100, 100],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		expect(failures).toBe(1);
		expect(text).toMatch(
			/warm-clean: unexpected-findings .*answered on try 2 after \d+ms/,
		);
	});

	it("keeps polling the landing past the warm-up attempt cap until the ceiling", async () => {
		// Run 49412838944: rust stopped landing after 3 touches over 3595 ms
		// against a printed 20000 ms ceiling — the attempt cap, not the
		// ceiling, was the binding bound.
		const unconfirmed = { diags: [], confirmation: "unconfirmed" };
		const { failures, text, touchTexts } = await runStubbedBudgets({
			fx: { ...MARKS_FX, serverHint: "other-server" },
			touches: [
				confirmed(DIRTY), // warm-up dirty
				unconfirmed, // landing 1
				unconfirmed, // landing 2
				unconfirmed, // landing 3 (the old attempt cap)
				unconfirmed, // landing 4
				confirmed([]), // landing 5: clean
				confirmed([]), // judged warm-clean
				confirmed(DIRTY), // edit seeded
			],
			elapsed: [100, 100, 100],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
			landingCeilingMs: 60_000,
		});
		expect(failures).toBe(0);
		expect(text).not.toContain("landing-unconfirmed");
		expect(text).toContain("clean-in-budget");
		expect(touchTexts).toHaveLength(8);
	});

	it("bounds a judged re-touch loop by wall time, settle sleeps included", async () => {
		// Run 49394921505: instant unconfirmed answers (23-33 ms) counted
		// only touch time toward the budget, so the 1750 ms settle between
		// touches was free and a 1500 ms budget spun ~60 iterations (~2 min
		// per cell). The loop must stop within budget + one settle.
		const unconfirmed = { diags: [], confirmation: "unconfirmed" };
		const { failures, text, touchTexts } = await runStubbedBudgets({
			fx: { ...MARKS_FX, serverHint: "other-server" },
			touches: [
				confirmed(DIRTY), // warm-up dirty
				confirmed([]), // clean landing
				...Array.from({ length: 400 }, () => unconfirmed),
			],
			elapsed: Array.from({ length: 400 }, () => 25),
			landingCeilingMs: 60_000,
		});
		expect(failures).toBeGreaterThanOrEqual(1);
		expect(text).toContain("warm-clean: unconfirmed");
		expect(touchTexts.length).toBeLessThanOrEqual(8);
	});

	it("stops spending on a server past its total ceiling and names every skipped cell", async () => {
		const { failures, text, touchTexts } = await runStubbedBudgets({
			fx: { ...MARKS_FX, serverHint: "other-server" },
			touches: [confirmed(DIRTY)],
			elapsed: [100, 100, 100],
			serverCeilingMs: 0,
		});
		expect(failures).toBeGreaterThanOrEqual(3);
		expect(text).toContain("server-ceiling");
		expect(touchTexts).toHaveLength(1);
	});

	it("skips a no-managed-tool fixture only when its optional host binary is verified absent (F2)", async () => {
		const unanswered = { diags: undefined, confirmation: "unconfirmed" };
		const { failures, text } = await runStubbedBudgets({
			fx: {
				lang: "shuck",
				serverHint: "shuck",
				dir: "tests/fixtures/tool-smoke/shuck",
				file: "bad.zsh",
				tools: [],
				optionalHostBinary: "shuck",
				kit: { cleanText: 'echo "hello"\n' },
			},
			hasHostBinary: () => false,
			touches: [unanswered, unanswered, unanswered] as unknown as Array<{
				diags: unknown[];
				confirmation: string;
			}>,
		});
		expect(failures).toBe(0);
		expect(text).toContain("unavailable");
		expect(text).toContain("host binary absent");
		expect(text).not.toContain("no client ready under generous");
	});

	it("fails closed when a tools: [] fixture crashes or times out during warm-up (F2)", async () => {
		const unanswered = { diags: undefined, confirmation: "unconfirmed" };
		// Case 1: tools: [] with no optionalHostBinary (typescript7, effect-tsgo, dockerfile-official, custom)
		const r1 = await runStubbedBudgets({
			fx: {
				lang: "typescript7",
				serverHint: "typescript native (tsc --lsp --stdio, TS7+)",
				dir: "tests/fixtures/tool-smoke/typescript7",
				file: "bad.ts",
				tools: [],
				expectLaunchVariant: "native",
				kit: { cleanText: "export const count: number = 1;\n" },
			},
			hasHostBinary: () => false,
			touches: [unanswered, unanswered, unanswered] as unknown as Array<{
				diags: unknown[];
				confirmation: string;
			}>,
		});
		expect(r1.failures).toBe(1);
		expect(r1.text).toContain("no client ready under generous warm-up budgets");
		expect(r1.text).not.toContain("host binary absent");

		// Case 2: tools: [] with optionalHostBinary whose binary IS present on PATH
		const r2 = await runStubbedBudgets({
			fx: {
				lang: "shuck",
				serverHint: "shuck",
				dir: "tests/fixtures/tool-smoke/shuck",
				file: "bad.zsh",
				tools: [],
				optionalHostBinary: "shuck",
				kit: { cleanText: 'echo "hello"\n' },
			},
			hasHostBinary: () => true,
			touches: [unanswered, unanswered, unanswered] as unknown as Array<{
				diags: unknown[];
				confirmation: string;
			}>,
		});
		expect(r2.failures).toBe(1);
		expect(r2.text).toContain("no client ready under generous warm-up budgets");
		expect(r2.text).not.toContain("host binary absent");
	});
});

// Recurrence: #6175, cmake-language-server has no diagnostics and its four
// cells were carried as known defects.
describe("a fixture whose server reports no diagnostics (#6475)", () => {
	const silentFx = {
		...MARKS_FX,
		finding: undefined,
		noDiagnostics: "it has none, measured",
	};

	it("says so on every cell, neither passed nor a defect", async () => {
		const { failures, text, touchTexts } = await runStubbedBudgets({
			fx: silentFx,
			touches: [confirmed([])],
			warmServerId: "cmake",
		});
		expect(failures).toBe(0);
		for (const cell of ["warm-clean", "edit", "sweep", "turn-end"])
			expect(text).toMatch(
				new RegExp(`∅ .*\\[${cell}\\].*it has none, measured`),
			);
		expect(text).toContain("4 no-diagnostics");
		// The warm-up only: nothing is timed.
		expect(touchTexts).toHaveLength(1);
	});

	it("reds when that server reports a finding after all", async () => {
		const { failures, text } = await runStubbedBudgets({
			fx: silentFx,
			touches: [confirmed(DIRTY)],
		});
		expect(failures).toBe(4);
		expect(text).toContain("declared to report no diagnostics, got: marksman");
	});
});

describe("turn-end drained cache", () => {
	const fx = {
		lang: "markdown",
		serverHint: "otherte",
		finding: { server: "opengrep", line: 1, message: "seeded" },
		dir: "tests/fixtures/tool-smoke/markdown",
		file: "bad.md",
		tools: [],
	};
	const SEEDED_AUX = {
		message: "seeded",
		serverId: "opengrep",
		range: { start: { line: 0 } },
	};
	const drained = [
		{ filePath: "placeholder", serverId: "opengrep", markedAtMs: 100 },
	];

	// A cached entry names no server; the harness takes the drained pair's.
	it("collects late only from a fresh drained-pair publish, without a second touch", async () => {
		const { text, touchTexts } = await runStubbedBudgets({
			fx,
			touches: [confirmed([SEEDED_AUX]), confirmed([])],
			elapsed: [100, 100],
			drained,
			cached: new Map([
				[
					"opengrep",
					{
						diags: [
							{
								message: "seeded",
								range: { start: { line: 0 } },
							},
						],
						publishedAt: 200,
					},
				],
			]),
		});
		expect(text).toContain("collected-late");
		expect(touchTexts).toHaveLength(2);
	});

	it("does not collect a publish that predates the mark", async () => {
		const { text } = await runStubbedBudgets({
			fx,
			touches: [confirmed([SEEDED_AUX]), confirmed([])],
			elapsed: [100, 100],
			drained,
			cached: new Map([
				[
					"opengrep",
					{
						diags: [
							{
								message: "seeded",
								range: { start: { line: 0 } },
							},
						],
						publishedAt: 50,
					},
				],
			]),
		});
		expect(text).toContain("turn-end: seeded finding neither delivered inline");
	});
});

describe("auxiliary availability and freshness", () => {
	const fx = {
		lang: "opengrep",
		serverHint: "opengrep (auxiliary)",
		finding: { server: "opengrep", line: 1, message: "evil" },
		dir: "tests/fixtures/tool-smoke/opengrep-aux",
		file: "danger.js",
		tools: ["opengrep"],
		auxiliaryServerIds: ["opengrep"],
		auxiliarySourceMatch: "semgrep|opengrep",
	};
	const auxDiag = [
		{ message: "evil", serverId: "opengrep", range: { start: { line: 0 } } },
	];

	it("reports an uninstalled auxiliary as unavailable, not lost-path", async () => {
		const { failures, text } = await runStubbedBudgets({
			fx,
			touches: [confirmed(auxDiag), confirmed(auxDiag)],
			elapsed: [100, 100],
			ensureTool: vi.fn(async () => undefined),
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		expect(failures).toBe(0);
		expect(text).toContain("auxiliary:opengrep: unavailable");
		expect(text).not.toContain("auxiliary:opengrep: lost-path");
	});

	it("reports a genuine auxiliary install failure as a fail row", async () => {
		const { failures, text } = await runStubbedBudgets({
			fx,
			touches: [confirmed(auxDiag), confirmed(auxDiag)],
			elapsed: [100, 100],
			ensureTool: vi.fn(async () => undefined),
			getInstallAttempt: vi.fn(() => ({
				outcome: "failed",
				reason: "registry 404 package not found",
			})),
			classifyDeps: {
				toolsById: new Map([["opengrep", { installStrategy: "npm" }]]),
				toolchainPresence: {},
				pipCandidates: [],
			},
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		expect(failures).toBeGreaterThanOrEqual(1);
		expect(text).toContain("auxiliary:opengrep: unavailable");
	});

	it("touches the auxiliary with a new byte revision so warm-up cannot carry over", async () => {
		const { failures, text, touchTexts } = await runStubbedBudgets({
			fx,
			touches: [confirmed(auxDiag), confirmed(auxDiag), confirmed(auxDiag)],
			elapsed: [100, 100, 100],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		expect(failures).toBe(0);
		expect(text).toContain("in-budget");
		const auxText = touchTexts[touchTexts.length - 1];
		expect(auxText.endsWith("\n\n")).toBe(true);
	});
});

describe("tool-smoke workflow budget step", () => {
	it("gates, pins HOME/XDG/caches without moving PI_LENS_HOME, and runs after the evaluated floor", () => {
		const workflow = yaml.load(
			fs.readFileSync(
				path.join(process.cwd(), ".github/workflows/tool-smoke.yml"),
				"utf8",
			),
		) as {
			jobs: Record<
				string,
				{
					env?: Record<string, string>;
					steps: Array<Record<string, unknown>>;
				}
			>;
		};
		const job = workflow.jobs["tool-smoke"];
		const steps = job.steps;
		const idx = (id: string) => steps.findIndex((s) => s.id === id);
		const budgetStep = steps[idx("lsp_budgets")] as {
			"continue-on-error"?: unknown;
			env?: Record<string, string>;
			run?: string;
		};
		expect(idx("lsp_budgets")).toBeGreaterThan(idx("evaluated_floor"));
		expect(budgetStep["continue-on-error"]).toBeUndefined();
		expect(budgetStep.env?.HOME).toContain("pi-lens-budgets-home");
		expect(budgetStep.env?.XDG_CACHE_HOME).toContain("pi-lens-budgets-home");
		expect(budgetStep.env?.TMPDIR).toBe(
			"${{ runner.temp }}/pi-lens-budgets-home/tmp",
		);
		// The moved HOME hid the Rust toolchain: rust-analyzer loaded no
		// workspace and eight Rust rows read as lost findings (run 51373132456).
		expect(budgetStep.env?.RUSTUP_HOME).toBe("/home/runner/.rustup");
		expect(budgetStep.env?.CARGO_HOME).toBe("/home/runner/.cargo");
		// The moved HOME also moved GOPATH, so gopls was rebuilt inside its
		// own measurement and the go sweep never ran (run 51373132456).
		expect(budgetStep.env?.GOPATH).toBe("/home/runner/go");
		expect(budgetStep.run).toContain('"$TMPDIR"');
		// #6164 F5: live closed-issue check runs before --lsp-budgets and records
		// its exit status so a closed issue on an intermittent baseline entry
		// reds the step without skipping the budget table.
		expect(budgetStep.run).toContain(
			'node scripts/smoke-tools.mjs --budget-issues=check 2>&1 | tee "$RUNNER_TEMP/tool-smoke-lsp-budgets.log" || status=1',
		);
		expect(budgetStep.run).toContain(
			'node scripts/smoke-tools.mjs --lsp-budgets --install --verbose 2>&1 | tee -a "$RUNNER_TEMP/tool-smoke-lsp-budgets.log" || status=1',
		);
		expect(budgetStep.run).toContain('exit "$status"');
		// #6164 F4: workflow comment must not falsely claim lsp_handshake no
		// longer gates while lsp_handshake still runs without continue-on-error.
		const rawWorkflow = fs.readFileSync(
			path.join(process.cwd(), ".github/workflows/tool-smoke.yml"),
			"utf8",
		);
		expect(rawWorkflow).not.toContain("it no longer gates");
		// No npm_* env key: workflow env may not set npm config (#5420); the
		// HOME pin above is what moves npm's cache (~/.npm) into the scratch.
		expect(budgetStep.env?.npm_config_cache).toBeUndefined();
		expect(budgetStep.env?.PI_LENS_HOME).toBeUndefined();
		expect(budgetStep.env?.PILENS_DATA_DIR).toBeUndefined();
		expect(job.env?.PI_LENS_HOME).toBe("/tmp/pi-lens-home");
	});
});

describe("budget baseline closed-issue expiry (F5)", () => {
	it("extracts leading owning issue numbers only (ignores parenthetical PR numbers)", () => {
		const cited = budgetBaselineCitedIssues(LSP_BUDGET_KNOWN_RED);
		// #6161 left the set with its marksman warm-clean row (fixed by #6169),
		// and #6173 left with its stale fallow auxiliary row.
		expect(cited).toEqual([6094, 6175]);
	});

	it("reds when an intermittent baseline entry's owning issue is CLOSED or unreadable", async () => {
		const intermittentOnly = Object.fromEntries(
			Object.entries(LSP_BUDGET_KNOWN_RED).filter(([, v]) => v.intermittent),
		);
		expect(Object.keys(intermittentOnly).length).toBe(12);

		// All open -> 0 problems
		const openStates = new Map([[6175, "OPEN"]]);
		expect(budgetBaselineIssueProblems(intermittentOnly, openStates)).toEqual(
			[],
		);

		// #6175 closes -> its entries expire and red
		const closedProblems = budgetBaselineIssueProblems(
			intermittentOnly,
			new Map([[6175, "CLOSED"]]),
		);
		expect(closedProblems).toHaveLength(12);
		const lua = closedProblems.find((problem) =>
			problem.includes("lua-language-server|warm-clean"),
		);
		expect(lua).toContain("#6175 is CLOSED");

		// Unreadable/unknown state fails closed through runBudgetIssues
		const origLog = console.log;
		const origErr = console.error;
		const errs: string[] = [];
		console.log = () => {};
		console.error = (...args: unknown[]) => errs.push(args.join(" "));
		try {
			const closedCount = await runBudgetIssues("check", {
				baseline: intermittentOnly,
				fetchState: async (n: number) => (n === 6175 ? "CLOSED" : "OPEN"),
			});
			// Thirteen intermittent rows cite #6175: css, csharp, deno, dart,
			// php, cue, gleam, terraform, tinymist, typos and three Expert cells.
			expect(closedCount).toBe(12);
			expect(errs.some((l) => l.includes("#6175 is CLOSED"))).toBe(true);

			errs.length = 0;
			const errCount = await runBudgetIssues("check", {
				baseline: intermittentOnly,
				fetchState: async () => {
					throw new Error("HTTP 500");
				},
			});
			expect(errCount).toBeGreaterThan(0);
			expect(errs.some((l) => l.includes("live state unreadable"))).toBe(true);

			const badMode = await runBudgetIssues("invalid", {
				baseline: intermittentOnly,
				fetchState: async () => "OPEN",
			});
			expect(badMode).toBe(1);
		} finally {
			console.log = origLog;
			console.error = origErr;
		}
	});
});

describe("round 9 fail-closed verdict guards (F8-F12)", () => {
	it("fails closed on non-transient managed primary install failure and skips transient (F8)", async () => {
		const unanswered = { diags: undefined, confirmation: "unconfirmed" };
		const cssFx = {
			lang: "css",
			serverHint: "vscode-css-language-server",
			dir: "tests/fixtures/tool-smoke/css",
			file: "bad.css",
			tools: ["vscode-css-language-server"],
			kit: { cleanText: "body { color: red; }\n" },
		};
		const nonTransient = await runStubbedBudgets({
			fx: cssFx,
			touches: [unanswered, unanswered, unanswered] as unknown as Array<{
				diags: unknown[];
				confirmation: string;
			}>,
			ensureTool: vi.fn(async () => undefined),
			getInstallAttempt: vi.fn(() => ({
				outcome: "failed",
				reason: "npm ERR! 404 Not Found - vscode-css-language-server",
			})),
			classifyDeps: {
				toolsById: new Map([
					["vscode-css-language-server", { installStrategy: "npm" }],
				]),
				toolchainPresence: {},
				pipCandidates: [],
			},
		});
		expect(nonTransient.failures).toBe(1);
		expect(nonTransient.text).toContain(
			"ensureTool(vscode-css-language-server) failed",
		);

		const transient = await runStubbedBudgets({
			fx: cssFx,
			touches: [unanswered, unanswered, unanswered] as unknown as Array<{
				diags: unknown[];
				confirmation: string;
			}>,
			ensureTool: vi.fn(async () => undefined),
			getInstallAttempt: vi.fn(() => ({
				outcome: "failed",
				reason: "request failed: ETIMEDOUT",
			})),
			classifyDeps: {
				toolsById: new Map([
					["vscode-css-language-server", { installStrategy: "npm" }],
				]),
				toolchainPresence: {},
				pipCandidates: [],
			},
		});
		expect(transient.failures).toBe(0);
		expect(transient.text).toContain("unavailable");
	});

	it("keys auxiliary unavailability on installer tool IDs (fx.tools), not LSP server ID (F9)", async () => {
		const typosFx = {
			lang: "typos",
			serverHint: "typos (auxiliary)",
			finding: { server: "typos", line: 1, message: "evil" },
			dir: "tests/fixtures/tool-smoke/typos-aux",
			file: "bad.md",
			tools: ["typos-lsp"],
			auxiliaryServerIds: ["typos"],
			auxiliarySourceMatch: "typos",
		};
		const primaryDiag = [
			{
				message: "broken link",
				serverId: "marksman",
				range: { start: { line: 0 } },
			},
		];
		const fourPrimaryTouches = [
			confirmed(primaryDiag),
			confirmed(primaryDiag),
			confirmed(primaryDiag),
			confirmed(primaryDiag),
		];

		const skipped = await runStubbedBudgets({
			fx: typosFx,
			touches: fourPrimaryTouches,
			elapsed: [100, 100, 100],
			ensureTool: vi.fn(async () => undefined),
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		expect(skipped.failures).toBe(0);
		expect(skipped.text).toContain("auxiliary:typos: unavailable");
		// The finding is typos', so no seeded cell can be judged.
		for (const cell of ["edit", "sweep", "turn-end"])
			expect(skipped.text).toMatch(
				new RegExp(`⚠ .*\\[${cell}\\].*${cell}: unavailable`),
			);
		expect(skipped.text).not.toContain("auxiliary:typos: lost-path");

		const installFailed = await runStubbedBudgets({
			fx: typosFx,
			touches: fourPrimaryTouches,
			elapsed: [100, 100, 100],
			ensureTool: vi.fn(async () => undefined),
			getInstallAttempt: vi.fn(() => ({
				outcome: "failed",
				reason: "npm ERR! 404 Not Found - typos-lsp",
			})),
			classifyDeps: {
				toolsById: new Map([["typos-lsp", { installStrategy: "npm" }]]),
				toolchainPresence: {},
				pipCandidates: [],
			},
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
		});
		expect(installFailed.failures).toBe(1);
		expect(installFailed.text).toContain("auxiliary:typos: unavailable");
		expect(installFailed.text).toContain("ensureTool(typos-lsp) failed");
		expect(installFailed.text).not.toContain("auxiliary:typos: lost-path");
	});

	it("records the real error when sweepTool.execute throws instead of misclassifying as server-ceiling (F10)", async () => {
		const { failures, text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed(DIRTY),
			],
			elapsed: [100, 100],
			serverCeilingMs: 120_000,
			budgetKnownRed: {},
			sweepExecute: vi.fn(async () => {
				throw new Error("boom-immediate-sweep-crash");
			}),
		});
		expect(failures).toBe(1);
		expect(text).toContain("error: boom-immediate-sweep-crash");
		expect(text).not.toContain("server-ceiling");
	});

	it("returns non-zero when an explicit language filter matches no fixture (F12)", async () => {
		const origErr = console.error;
		const errs: string[] = [];
		console.error = (...args: unknown[]) => errs.push(args.join(" "));
		try {
			const { failures } = await runStubbedBudgets({
				fx: MARKS_FX,
				langs: ["no-such-language"],
				touches: [],
			});
			expect(failures).toBeGreaterThan(0);
			expect(errs.join("\n")).toContain("no-such-language");
		} finally {
			console.error = origErr;
		}
	});
});

// Recurrence: #6475 slice 3. A budget row judged the whole edit, auxiliaries
// included, under the primary server's budget.
describe("the edit's two timings (#6475)", () => {
	const touchRow = (patch: Record<string, unknown> = {}) => ({
		phase: "lsp_touch_file",
		durationMs: 1_200,
		metadata: {
			source: "s",
			clientScope: "with-auxiliary",
			serverIds: ["typescript", "typos"],
			...patch,
		},
	});
	const wait = (waitShape = "aux_grace") => ({
		phase: "lsp_aux_wait_outcome",
		durationMs: 1_100,
		metadata: { waitShape },
	});
	const read = (rows: unknown[]) =>
		primaryFromRows(rows, {
			source: "s",
			offsetMs: 10,
			profiles: [{ serverId: "typos" }],
		});

	it("takes the primary from the write to the touch, less the auxiliary wait", () => {
		expect(read([wait(), touchRow()])).toEqual({
			primaryMs: 110,
			auxMs: 1_100,
			unreadable: null,
		});
		expect(read([touchRow({ serverIds: ["typescript"] })])).toEqual({
			primaryMs: 1_210,
			auxMs: 0,
			unreadable: null,
		});
	});

	it("says why when the rows name no primary time", () => {
		const reason = (rows: unknown[]) => read(rows).unreadable;
		expect(reason([])).toBe("0 lsp_touch_file rows for s");
		expect(reason([touchRow()])).toBe(
			"0 lsp_aux_wait_outcome rows for a with-auxiliary touch",
		);
		expect(reason([wait("aggregate"), touchRow()])).toBe(
			"lsp_aux_wait_outcome waitShape aggregate records no primary answer time",
		);
		expect(
			reason([touchRow({ serverIds: undefined, failureKind: "no_clients" })]),
		).toBe("lsp_touch_file names no answering server (no_clients)");
	});

	// Each guard below reds nothing else: without it a second touch's row, a
	// half-written timing line or an auxiliary with no client goes unsaid.
	it("refuses two touch rows, and names each auxiliary with no client", () => {
		expect(read([wait(), touchRow(), touchRow()]).unreadable).toBe(
			"2 lsp_touch_file rows for s",
		);
		const ready = {
			phase: "auxiliary_readiness",
			durationMs: 627,
			metadata: { source: "s", serverIds: ["typos"], coldServerIds: ["typos"] },
		};
		const readiness = readinessFromRows([ready], {
			source: "s",
			wanted: ["typos", "opengrep"],
		});
		expect(describeReadiness(readiness!)).toBe(
			"627ms(typos cold=typos not-ready=opengrep)",
		);
		expect(readinessFromRows([ready], { source: "other" })).toBeUndefined();
	});

	it("times each auxiliary's answer from the primary's", () => {
		const answered = wait();
		Object.assign(answered.metadata, {
			outcomes: [{ serverId: "typos", elapsedMs: 700 }],
		});
		expect(read([answered, touchRow()]).auxArrivalMs).toEqual({ typos: 810 });
	});

	it("keeps only a timing line that carries a whole time", () => {
		expect(
			parseTouchMeasurementRows('LSP_EDIT_TIMING {"fixture":"dart"}'),
		).toMatchObject({ editTimings: [], skipped: 1 });
	});

	it("reads a night from before the timing line, and a night with it", () => {
		const old = 'LSP_DIRTY_TAIL {"fixture":"dart","launch":"dart"}';
		expect(parseTouchMeasurementRows(old)).toMatchObject({
			dirtyTails: [{ fixture: "dart" }],
			editTimings: [],
			skipped: 0,
		});
		const timing = { fixture: "dart", primaryMs: 60, wholeMs: 1_240 };
		expect(
			parseTouchMeasurementRows(
				`${old}\nLSP_EDIT_TIMING ${JSON.stringify(timing)}`,
			).editTimings,
		).toEqual([timing]);
	});
});

// Recurrence: #6475, fix round of #6493. An auxiliary's finding was reported
// with the primary's time, so a row read "found in 119ms" for an answer that
// arrived after 778 ms.
describe("the edit cell's arrival time (#6475)", () => {
	it.each([
		["opengrep", / in 760ms from opengrep \(budget/],
		["marksman", / in 60ms \(budget/],
	])("a finding from %s", async (serverId, detail) => {
		const found = [{ message: "x", serverId, range: { start: { line: 0 } } }];
		const { text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, finding: { server: serverId, line: 1, message: "x" } },
			touches: [
				confirmed([{ ...found[0] }]),
				confirmed([]),
				confirmed([]),
				confirmed(found),
			],
			editTiming: {
				primaryMs: 60,
				wholeMs: 800,
				auxArrivalMs: { opengrep: 760 },
			},
			budgetKnownRed: {},
		});
		expect(/edit: found.*/.exec(text)?.[0]).toMatch(detail);
	});
});

// Recurrence: verify of #6493. A retried edit dropped the earlier attempts'
// auxiliary waits, and a finding the primary also reported is the primary's.
describe("the edit cell's elapsed time (#6475)", () => {
	const auxiliary = {
		message: "x",
		serverId: "opengrep",
		range: { start: { line: 0 } },
	};
	const primary = {
		message: "x",
		serverId: "marksman",
		range: { start: { line: 0 } },
	};
	const run = async (
		answers: Array<ReturnType<typeof confirmed>>,
		server = "marksman",
	) => {
		const { text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, finding: { server, line: 1, message: "x" } },
			touches: [
				confirmed([{ ...primary, serverId: server }]),
				confirmed([]),
				confirmed([]),
				...answers,
			],
			editTiming: {
				primaryMs: 60,
				wholeMs: 800,
				auxMs: 500,
				auxArrivalMs: { opengrep: 460 },
			},
			budgetKnownRed: {},
		});
		return /edit: .*/.exec(text)?.[0];
	};

	// A retry's times were added to the first try's.
	it.each([
		["an auxiliary's", auxiliary],
		["the primary's", primary],
	])("adds no retry time to %s finding", async (_, found) => {
		const unconfirmed = { diags: [], confirmation: "unconfirmed" };
		expect(
			await run([unconfirmed, confirmed([found])], found.serverId),
		).toMatch(/no confirmed answer in 60ms; .* primary=60ms whole=800ms /);
	});

	it("reads the primary's time when both reported the finding", async () => {
		expect(await run([confirmed([auxiliary, primary])])).toMatch(/ in 60ms \(/);
	});
});

// Recurrence: #6475, Go and C++ warm clean took 2 s on the nightly and the line
// held only sums, so nothing said how many edits there were or when the
// primary was sent the text and answered.
describe("a judged edit's attempts on its timing line (#6475)", () => {
	const run = async (
		publishes: number,
		editTiming?: { primaryMs: number; wholeMs: number; unreadable: string },
	) => {
		const { text } = await runStubbedBudgets({
			editTiming,
			fx: MARKS_FX,
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				{ diags: [], confirmation: "unconfirmed" },
				confirmed([]),
				confirmed(DIRTY),
			],
			budgetKnownRed: {},
			onTouch: (wireTap, _sink, file) => {
				const uri = pathToUri(realpathOrResolve(file));
				const wire = (
					serverId: string,
					type: string,
					method: string,
					params: unknown,
				) =>
					wireTap(
						{ serverId, root: "/r" },
						{ type, message: { method, params } },
					);
				const publish = (serverId: string, at: string, version: number) =>
					wire(
						serverId,
						"receive-notification",
						"textDocument/publishDiagnostics",
						{ uri: at, version, diagnostics: [] },
					);
				const send = (serverId: string, at: string, version: number) =>
					wire(serverId, "send-notification", "textDocument/didChange", {
						textDocument: { uri: at, version },
						contentChanges: [{ text: "x" }],
					});
				// Ahead of the stub's own send: a helper's, another file's, then the
				// primary's first.
				send("opengrep", uri, 99);
				send("stub", "file:///sibling", 7);
				send("stub", uri, 50);
				publish("opengrep", uri, 99);
				publish("stub", "file:///sibling", 7);
				for (let i = 0; i < publishes; i++) publish("stub", uri, 40 + i);
			},
		});
		return text
			.split("\n")
			.filter((line) => line.startsWith("LSP_EDIT_TIMING "))
			.map((line) => JSON.parse(line.slice("LSP_EDIT_TIMING ".length)));
	};

	it("lists each attempt's times, confirmation and the primary's wire", async () => {
		const [warmClean, edit] = await run(1);
		expect(warmClean.cell).toBe("warm-clean");
		expect(warmClean.attempts).toHaveLength(2);
		expect(edit.attempts).toHaveLength(1);
		expect(
			warmClean.attempts.map((a: { confirmed: boolean }) => a.confirmed),
		).toEqual([false, true]);
		for (const key of ["primaryMs", "wholeMs", "auxMs"])
			expect(warmClean.attempts[0][key]).toBe(warmClean[key]);
		const [first, second] = warmClean.attempts;
		// The first send of each attempt, not the stub's later resend.
		expect([first.sent.version, second.sent.version]).toEqual([50, 50]);
		expect(first.sent.ms).toBeGreaterThanOrEqual(0);
		expect(first.published).toEqual([{ ms: expect.any(Number), version: 40 }]);
	});

	it("gives no primary time for an attempt whose rows named none", async () => {
		const [warmClean] = await run(1, {
			primaryMs: 60,
			wholeMs: 80,
			unreadable: "no row",
		});
		expect(warmClean.attempts[0]).toMatchObject({
			primaryMs: null,
			wholeMs: 80,
		});
	});

	it("keeps the first four publications of an attempt", async () => {
		const [warmClean] = await run(6);
		expect(
			warmClean.attempts[0].published.map(
				(p: { version: number }) => p.version,
			),
		).toEqual([40, 41, 42, 43]);
	});
});

// The mirror pair of #6475 slice 3: the same whole edit, a fast primary and a
// slow one. Only the primary's time meets the budget.
describe("the warm clean budget reads the primary's time (#6475)", () => {
	it.each([
		[60, "pass", /primary=60ms whole=1640ms/],
		[1_600, "fail", /\(budget-burn\).*primary=1600ms whole=1640ms/],
	])("primary %sms: %s", async (primaryMs, state, detail) => {
		const { text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
				confirmed(DIRTY),
			],
			editTiming: { primaryMs, wholeMs: 1_640 },
			budgetKnownRed: {},
		});
		const row = text.split("\n").find((l) => l.includes("[warm-clean]"));
		expect(row).toMatch(state === "pass" ? /^✓/ : /^✗/);
		expect(row).toMatch(detail);
	});
});

// The auxiliary's budget is judged on the edit's own time, so a primary that
// cannot be read must not replace that verdict (#6475, PR #6493 review).
it("keeps the auxiliary cell's verdict when the primary's time cannot be read", async () => {
	const { text } = await runStubbedBudgets({
		fx: {
			...MARKS_FX,
			lang: "php",
			serverHint: "probe",
			auxiliaryServerIds: ["typos"],
		},
		touches: Array.from({ length: 6 }, () => confirmed(DIRTY)),
		editTiming: { primaryMs: 0, wholeMs: 40, unreadable: "no rows" },
		budgetKnownRed: {},
		landingCeilingMs: 1,
	});
	const row = /auxiliary:typos: .*/.exec(text)?.[0];
	expect(row).toContain("primary=?");
	expect(row).not.toContain("primary-unreadable");
});

// Recurrence: verify of #6493. One fixture's auxiliary warm-up wait stayed on
// the next fixture's warm row.
it("does not carry a warm-up wait to the next fixture's warm row", async () => {
	const first = {
		...MARKS_FX,
		lang: "php",
		serverHint: "probe",
		auxiliaryServerIds: ["typos"],
	};
	const second = { ...MARKS_FX, lang: "ruby", serverHint: "other" };
	const { text } = await runStubbedBudgets({
		fx: first,
		fixtures: [first, second],
		warmsAuxiliaries: true,
		touches: Array.from({ length: 12 }, () => confirmed([])),
		budgetKnownRed: {},
		landingCeilingMs: 1,
	});
	const rows = text.split("\n").filter((l) => /^\S+\s.*\[warm-clean\]/.test(l));
	const warm = [...new Set(rows)];
	expect(warm).toHaveLength(2);
	expect(warm[0]).toContain("warm-up-readiness=");
	expect(warm[1]).not.toContain("warm-up-readiness=");
});

it("reds a row whose primary time cannot be read, with the reason (#6475)", async () => {
	const { text } = await runStubbedBudgets({
		fx: MARKS_FX,
		touches: [confirmed(DIRTY), confirmed([]), confirmed([]), confirmed(DIRTY)],
		editTiming: { primaryMs: 0, wholeMs: 40, unreadable: "no rows" },
		budgetKnownRed: {},
	});
	for (const cell of ["warm-clean", "edit"]) {
		const row = text.split("\n").find((l) => l.includes("[" + cell + "]"));
		expect(row).toMatch(/^✗.*read: no rows \(primary-unreadable\) primary=\?/);
	}
});

// #6475: opengrep and ocaml warm-clean stayed red for days and ast-grep
// returned a finding once, and no log named what was left.
describe("a red warm-clean row names what was left (#6475)", () => {
	const hint = {
		message: "File is a CommonJS module;\nit may be converted.",
		source: "typescript",
		serverId: "typescript",
		code: 80001,
		range: { start: { line: 9, character: 0 } },
	};
	const run = async (
		judged: Array<{ diags: unknown[]; confirmation: string }>,
		extra: Partial<StubOpts> & { landing?: unknown } = {},
	) => {
		const { text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [confirmed(DIRTY), confirmed([]), ...judged] as never,
			// One judged touch spends the whole wall bound, so no re-touch.
			elapsed: [3000],
			...extra,
		});
		return text.split("\n").find((l) => l.includes("warm-clean:"))!;
	};

	it("names source, code, message, line and both versions of a leftover finding", async () => {
		const row = await run([{ diags: [hint], confirmation: "confirmed" }], {
			onTouch: (wireTap, _sink, file) =>
				wireTap(
					{ serverId: "typescript", root: "/r" },
					{
						type: "receive-notification",
						message: {
							method: "textDocument/publishDiagnostics",
							params: {
								uri: pathToUri(realpathOrResolve(file)),
								version: 4,
								diagnostics: [hint],
							},
						},
					},
				),
		});
		expect(row).toContain("unexpected-findings");
		expect(row).toContain("answer: confirmation=confirmed");
		expect(row).toContain(
			'leftover (1): [1] source=typescript server=typescript code=80001 line=10 published=v4 "File is a CommonJS module; it may be converted."',
		);
		// The stub's own didChange for the judged (third) touch, not the publish.
		expect(row).toContain("judged version: stub=v3");
	});

	// Recurrence: review 6491 F2, a once-per-session latency record showed a
	// warm-up failure as the cause of a red decided 21 s later.
	it("names the product's reason and only the judged window's failed pulls", async () => {
		let id = 0;
		const row = await run(
			[
				{
					diags: [],
					confirmation: "inconclusive",
					inconclusiveReason: "diagnostics-wait",
					inconclusiveServerIds: ["json"],
				} as never,
			],
			{
				onTouch: (wireTap, _sink, file) => {
					const touch = ++id;
					const client = { serverId: "json", root: "/r" };
					const pull = (requestId: string, uri: string) =>
						wireTap(client, {
							type: "send-request",
							message: {
								id: requestId,
								method: "textDocument/diagnostic",
								params: { textDocument: { uri } },
							},
						});
					const fail = (requestId: string, message: string) =>
						wireTap(client, {
							type: "receive-response",
							message: { id: requestId, error: { code: -32801, message } },
						});
					const uri = pathToUri(realpathOrResolve(file));
					// Touch 1 warms up, 2 lands, 3 is judged.
					pull(`p${touch}`, uri);
					fail(`p${touch}`, `failure of touch ${touch}`);
					pull("late", uri);
					pull("answered", uri);
					wireTap(client, {
						type: "receive-response",
						message: { id: "answered", result: {} },
					});
					pull("sibling", "file:///sibling");
					fail("sibling", "sibling failure");
					if (touch === 3) return;
					pull(`slow${touch}`, uri);
					if (touch === 2) return;
					fail("unrequested", "unrequested failure");
				},
			},
		);
		expect(row).toContain("unconfirmed");
		expect(row).toContain(
			"inconclusiveReason=diagnostics-wait, inconclusiveServerIds=json",
		);
		expect(row).toContain(
			'pull failed: json textDocument/diagnostic code=-32801 "failure of touch 3" | ',
		);
		expect(row).toContain("leftover (0): none");
	});

	// Recurrence: review 6491 F3/F4, U+2028 dropped the whole row from the
	// drift report and a newline in `source` forged a second one.
	it("keeps a hostile server answer on one parseable row", async () => {
		const forged = "x\n\u2717  forged  forged-server  7  injected row";
		const hostile = {
			source: forged,
			serverId: forged,
			code: forged,
			message: "first\u2028second\u2029third",
			range: { start: { line: forged, character: 0 } },
		};
		const { text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [
				confirmed(DIRTY),
				confirmed([]),
				{ diags: [hostile], confirmation: forged },
			] as never,
			elapsed: [3000],
		});
		const rows = parseFailingRows(text);
		expect(rows.map((r) => r.lang)).toEqual(rows.map(() => "markdown"));
		const failing = rows.filter((r) => r.runner === "marksman [warm-clean]");
		expect(failing).toHaveLength(1);
		expect(failing[0].detail).toContain('"first second third"');
		expect(failing[0].detail).not.toMatch(/[\u2028\u2029]/);
	});

	// Recurrence: a later publish of the same line and message from another file
	// or server took the leftover's version (PR 6491 thread).
	it("takes a published version only from the judged file and server", async () => {
		const row = await run([{ diags: [hint], confirmation: "confirmed" }], {
			onTouch: (wireTap, _sink, file) => {
				const publish = (serverId: string, uri: string, version: number) =>
					wireTap(
						{ serverId, root: "/r" },
						{
							type: "receive-notification",
							message: {
								method: "textDocument/publishDiagnostics",
								params: { uri, version, diagnostics: [hint] },
							},
						},
					);
				const uri = pathToUri(realpathOrResolve(file));
				publish("typescript", uri, 3);
				publish("typescript", "file:///sibling", 7);
				publish("other", uri, 9);
			},
		});
		expect(row).toContain("published=v3 ");
	});

	it("names the leftover of a clean text that never landed", async () => {
		const { text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [confirmed(DIRTY), confirmed([hint]), confirmed(DIRTY)],
			landingCeilingMs: 0,
		});
		expect(text).toContain("landing-unconfirmed");
		expect(text).toContain("leftover (1): [1] source=typescript");
	});

	it("says a budget burn was confirmed with nothing left", async () => {
		const row = await run([{ diags: [], confirmation: "confirmed" }]);
		expect(row).toContain("budget-burn");
		expect(row).toContain(
			"answer: confirmation=confirmed | judged version: stub=v3 | leftover (0): none",
		);
	});

	it("adds nothing to a passing row", async () => {
		const row = await run([{ diags: [], confirmation: "confirmed" }], {
			elapsed: [10],
		});
		expect(row).toContain("clean-in-budget");
		expect(row).not.toContain("leftover");
		expect(row).not.toContain("answer:");
	});

	it("bounds the text and counts what it dropped", () => {
		const extra = 2;
		const text = describeLeftover({
			touched: undefined,
			diags: Array.from(
				{ length: LEFTOVER_DIAGNOSTIC_CAP + extra },
				(_, i) => ({ message: `m${i}-${"y".repeat(LEFTOVER_TEXT_CAP * 2)}` }),
			),
			pullFailures: Array.from(
				{ length: LEFTOVER_PULL_FAILURE_CAP + extra },
				() => ({ server: "json", method: "m", message: "x" }),
			),
		});
		expect(text).toContain("touchFile returned nothing");
		expect(text).toContain(`; +${extra} more dropped | leftover`);
		expect(text.endsWith(`; +${extra} more dropped`)).toBe(true);
		expect(text).not.toContain(`m${LEFTOVER_DIAGNOSTIC_CAP}-`);
		expect(text).not.toContain("y".repeat(LEFTOVER_TEXT_CAP + 1));
	});

	it("keeps an unanswered touch apart from an empty one", () => {
		expect(
			describeLeftover({ touched: undefined, diags: undefined }),
		).toContain("no server answered");
	});
});

// #6475: `dune build || true` would hide a build that never ran, and the ocaml
// row would then read the server's "No config found" as a product finding.
describe("a setup that must leave a proof file (#6475)", () => {
	const script = (write: boolean, exit: number) => ({
		command: [
			process.execPath,
			"-e",
			`${write ? "require('fs').writeFileSync('built','');" : ""}process.exit(${exit})`,
		],
		proof: "built",
	});
	it.each([
		["a non-zero exit that built", true, 1, false],
		["a zero exit that built", true, 0, false],
		["a zero exit that built nothing", false, 0, true],
		["a non-zero exit that built nothing", false, 1, true],
	])("reads %s", async (_name, write, exit, failed) => {
		const { text, touchTexts } = await runStubbedBudgets({
			fx: { ...MARKS_FX, setup: script(write, exit) },
			touches: Array(6).fill(confirmed(DIRTY)),
		});
		expect(text.includes("setup left no built")).toBe(failed);
		expect(touchTexts.length === 0).toBe(failed);
	});

	// Recurrence: review 6491 F8, `dune` ran on hosts with no OCaml and redded them.
	it.each([
		["an absent server", "pi-lens-no-such-server-6475", false],
		["a present server", process.execPath.split(path.sep).at(-1), true],
	])("runs the setup only for %s", async (_name, server, ran) => {
		const { text } = await runStubbedBudgets({
			fx: {
				...MARKS_FX,
				setup: {
					command: ["pi-lens-no-such-build-6475"],
					proof: "built",
					server,
				},
			},
			touches: Array(6).fill(confirmed(DIRTY)),
		});
		expect(text.includes("setup left no built")).toBe(ran);
	});

	// Recurrence: review 6491 F5, the nested copy was never built, so ocamllsp
	// had no config for it.
	it.each([
		["builds", "", true],
		["leaves no proof", "-elsewhere", false],
	])("a nested copy that %s reads as such", async (_name, suffix, ok) => {
		const workspace = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-nested-setup-"),
		);
		try {
			const rows = await runGridPhases(
				{
					lang: "ocaml",
					serverHint: "ocamllsp",
					phases: { confirmedClean: "run" },
					kit: { cleanText: "" },
					dir: "tests/fixtures/tool-smoke/ocaml",
					file: "main.ml",
					setup: {
						command: [
							process.execPath,
							"-e",
							`require('fs').writeFileSync('clean-project${suffix}.built','')`,
						],
						proof: "unused",
						nestedProof: "{name}.built",
					},
				} as never,
				true,
				{
					workspace,
					untilClean: async () => ({ ok: true, detail: "clean" }),
				} as never,
				{},
			);
			expect(rows.map((r) => r.state)).toEqual([ok ? "pass" : "fail"]);
		} finally {
			fs.rmSync(workspace, { recursive: true, force: true });
		}
	});

	// Recurrence: a `_build` copied from a developer's tree proved a build that
	// failed (PR 6491 thread).
	it("does not count a proof left from before the command ran", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-stale-proof-"));
		try {
			fs.writeFileSync(path.join(cwd, "built"), "");
			expect(runFixtureSetup(script(false, 1), cwd, false).ok).toBe(false);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	// Recurrence: review 6491 F9, the probes import this without the CLI's load.
	it("reads an absent server in a fresh import", async () => {
		vi.resetModules();
		const fresh = await import("../../scripts/smoke-tools.mjs");
		const setup = {
			command: ["pi-lens-no-such-build-6475"],
			proof: "built",
			server: "pi-lens-no-such-server-6475",
		};
		expect(fresh.runFixtureSetup(setup, os.tmpdir(), false)).toEqual({
			ok: true,
		});
	});

	it("reports a missing build command as a setup failure", async () => {
		const { failures, text } = await runStubbedBudgets({
			fx: {
				...MARKS_FX,
				setup: { command: ["pi-lens-no-such-build-6475"], proof: "built" },
			},
			touches: [],
		});
		expect(failures).toBe(1);
		expect(text).toContain("setup left no built");
	});
});

// Recurrence: run 51155252115 (#6475). A retried judged edit sent identical
// bytes, which reach no server, so the row added the harness's own wait.
describe("a judged edit is retried only for the primary, with new bytes (#6475)", () => {
	const fx = { ...MARKS_FX, serverHint: "other-server" };
	const clean = fx.kit.cleanText;
	const seeded = "[x](missing.md)\n";
	const run = async (
		judged: Array<Record<string, unknown>>,
		extra: Partial<StubOpts> = {},
	) => {
		const { text, touchTexts } = await runStubbedBudgets({
			fx,
			touches: [confirmed(DIRTY), confirmed([]), ...judged] as never,
			budgetKnownRed: {},
			...extra,
		});
		const row = (cell: string) =>
			text.split("\n").find((l) => l.includes(`${cell}: `));
		// Warm-up and landing are unjudged.
		return { row, judged: touchTexts.slice(2) };
	};
	const HINT = { message: "seeded", severity: 4 };
	const publisher =
		(serverId: string) =>
		(
			wireTap: (client: unknown, record: unknown) => void,
			uri: string,
			diagnostics: unknown[],
		) =>
			wireTap(
				{ serverId, root: "/r" },
				{
					type: "receive-notification",
					message: {
						method: "textDocument/publishDiagnostics",
						params: { uri, diagnostics },
					},
				},
			);
	const partial = (diags: unknown[], ids: string[]) => ({
		diags,
		confirmation: "partial",
		primaryAnswered: true,
		unconfirmedServerIds: ids,
	});

	it("judges the first edit when only a helper is unconfirmed, and names it", async () => {
		const { row, judged } = await run([
			partial([], ["opengrep"]),
			partial(DIRTY, ["ast-grep", "typos"]),
		]);
		expect(row("warm-clean")).toMatch(
			/^✓.*clean-in-budget.* helper-unconfirmed=opengrep$/,
		);
		expect(row("edit")).toContain("helper-unconfirmed=ast-grep+typos");
		expect(judged).toEqual([`${clean}\n`, seeded]);
	});

	it("names no helper on a fully confirmed row", async () => {
		const { row } = await run([confirmed([]), confirmed(DIRTY)]);
		expect(row("warm-clean")).not.toContain("helper-unconfirmed");
		expect(row("edit")).not.toContain("helper-unconfirmed");
	});

	it.each([
		["no confirmation", { diags: [] }],
		[
			"partial without primaryAnswered",
			{
				diags: [],
				confirmation: "partial",
				unconfirmedServerIds: ["opengrep"],
			},
		],
		["partial naming the primary", partial([], ["opengrep", "marksman"])],
		[
			"partial naming no server",
			{
				diags: [],
				confirmation: "partial",
				primaryAnswered: true,
			},
		],
		["partial with an empty list", partial([], [])],
		[
			"no confirmation beside an unconfirmed helper",
			{ diags: [], primaryAnswered: true, unconfirmedServerIds: ["opengrep"] },
		],
	])("retries with changed clean text: %s", async (_, first) => {
		const { row, judged } = await run([first, confirmed([]), confirmed(DIRTY)]);
		expect(judged).toEqual([`${clean}\n`, `${clean}\n\n`, seeded]);
		expect(row("warm-clean")).toMatch(/^✗.*first-unconfirmed/);
	});

	it("does not call the primary a helper on a row it never confirmed", async () => {
		const { row } = await run(
			Array.from({ length: 12 }, () => partial([], ["opengrep", "marksman"])),
			{ elapsed: [25, 25, 25] },
		);
		expect(row("warm-clean")).toMatch(
			/^✗.*unconfirmed.* helper-unconfirmed=opengrep \|/,
		);
	});

	it("does not repeat a seeded edit that found its finding", async () => {
		const { judged } = await run([confirmed([]), { diags: DIRTY }]);
		expect(judged).toEqual([`${clean}\n`, seeded]);
	});

	it("names an unconfirmed helper on the auxiliary row", async () => {
		const { row } = await run(
			[confirmed([]), confirmed(DIRTY), partial(DIRTY, ["opengrep"])],
			{ fx: { ...fx, auxiliaryServerIds: ["typos"] } },
		);
		expect(row("auxiliary:typos")).toContain("helper-unconfirmed=opengrep");
	});

	it("stays red with new bytes each time while a finding remains on clean text", async () => {
		const { row, judged } = await run(
			Array.from({ length: 12 }, () => confirmed(DIRTY)),
			{ elapsed: [25, 25, 25] },
		);
		expect(row("warm-clean")).toMatch(/^✗.*unexpected-findings/);
		const cleanSends = judged.filter((t) => t.startsWith(clean));
		expect(cleanSends.length).toBeGreaterThan(1);
		expect(new Set(judged).size).toBe(judged.length);
	});

	it.each([
		["appended", {}, `${seeded}\n`],
		["shifted", { dirtyTailShiftsFinding: true }, `\n${seeded}`],
	])(
		"retries the seeded edit with the finding kept, %s",
		async (_, flags, retried) => {
			const { judged } = await run(
				[confirmed([]), { diags: [] }, confirmed(DIRTY)],
				{ fx: { ...fx, ...flags } },
			);
			expect(judged).toEqual([`${clean}\n`, seeded, retried]);
		},
	);

	it("sends a first seeded edit the servers do not already hold", async () => {
		const { touchTexts } = await runStubbedBudgets({
			fx: { ...fx, kit: undefined } as never,
			touches: [confirmed(DIRTY), confirmed(DIRTY)],
			budgetKnownRed: {},
		});
		expect(touchTexts).toEqual([seeded, `${seeded}\n`]);
	});

	it("never sends the auxiliary cell bytes an earlier attempt sent", async () => {
		const { judged } = await run(
			[confirmed([]), { diags: [] }, confirmed(DIRTY), confirmed(DIRTY)],
			{ fx: { ...fx, auxiliaryServerIds: ["typos"] } },
		);
		expect(judged.at(-1)).toBe(`${seeded}\n\n`);
		expect(new Set(judged).size).toBe(judged.length);
	});

	// Recurrence: #6493 verify R1. zizmor's clean answer was dropped and its
	// own warm-clean row passed, naming zizmor as an unconfirmed helper.
	it("reds warm-clean while the fixture's own auxiliary stays silent on the clean edit", async () => {
		const silent = partial([], ["opengrep"]);
		const { row } = await run(
			Array.from({ length: 12 }, () => silent),
			{
				fx: { ...fx, auxiliaryServerIds: ["opengrep"] },
				elapsed: [25, 25, 25],
			},
		);
		expect(row("warm-clean")).toMatch(/^\u2717.*unconfirmed/);
		expect(row("warm-clean")).not.toContain("helper-unconfirmed=opengrep");
	});

	// Recurrence: #6499. opengrep answers nothing for a text sent to it twice
	// in a row; a lost answer without that send is a different defect.
	const entry = { verdict: "lost-path-resent", issue: "#6499 test-local row" };
	// Recurrence: #6499, fixed by #6512: a lost opengrep finding must red again.
	it("reds a lost opengrep answer, resent or not", () => {
		for (const verdict of ["lost-path", "lost-path-resent"])
			expect(
				applyBudgetBaseline(
					{ state: "fail", verdict, detail: "" },
					LSP_BUDGET_KNOWN_RED["opengrep (auxiliary)|auxiliary:opengrep"],
				).state,
				verdict,
			).toBe("fail");
	});
	it.each([
		[
			"sent twice in the judged touch",
			[[], [], [], [], ["a", "a"]],
			/^\u2248.*lost-path-resent.*#6499/,
		],
		["sent once", [[], [], [], [], ["a"]], /^\u2717.*lost-path \u2014/],
		[
			"sent twice, not in a row",
			[[], [], [], [], ["a", "b", "a"]],
			/^\u2717.*lost-path \u2014/,
		],
		[
			"sent twice before the judged touch",
			[[], [], [], ["a", "a"], ["b"]],
			/^\u2717.*lost-path \u2014/,
		],
	])(
		"names a lost auxiliary answer only from the wire: %s",
		async (_, texts, expected) => {
			let calls = 0;
			const publish = publisher("typos");
			const { row } = await run(
				[confirmed([]), confirmed(DIRTY), confirmed([])],
				{
					fx: { ...fx, auxiliaryServerIds: ["typos"] },
					budgetKnownRed: { "other-server|auxiliary:typos": entry as never },
					onTouch: (wireTap, _sink, file) => {
						const uri = pathToUri(realpathOrResolve(file));
						const send = (
							method: string,
							textDocument: Record<string, unknown>,
						) =>
							wireTap(
								{ serverId: "typos", root: "/r" },
								{
									type: "send-notification",
									message: { method, params: { textDocument } },
								},
							);
						// The judged auxiliary touch is the fifth.
						if (calls === 4) publish(wireTap, uri, [HINT]);
						// The real order between two sends: save, close, open.
						for (const text of texts[calls++] ?? []) {
							send("textDocument/didOpen", { uri, text });
							send("textDocument/didSave", { uri });
							send("textDocument/didClose", { uri });
						}
					},
				},
			);
			expect(row("auxiliary:typos")).toMatch(expected);
		},
	);

	// Recurrence: #6499. Two identical ranged changes are not the same content,
	// and a slow answer after a double send is not the lost one.
	it.each([
		["ranged changes repeat", [], undefined, /^\u2717.*lost-path \u2014/],
		[
			"the answer only came late",
			DIRTY,
			[25, 25, 25, 90_000],
			/^\u2717.*over-budget/,
		],
	])(
		"keeps the auxiliary row red when %s",
		async (_, auxDiags, elapsed, expected) => {
			let calls = 0;
			const range = {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 0 },
			};
			const { row } = await run(
				[confirmed([]), confirmed(DIRTY), confirmed(auxDiags)],
				{
					fx: { ...fx, auxiliaryServerIds: ["typos"] },
					budgetKnownRed: { "other-server|auxiliary:typos": entry as never },
					elapsed,
					onTouch: (wireTap, _sink, file) => {
						if (calls++ !== 4) return;
						publisher("typos")(wireTap, pathToUri(realpathOrResolve(file)), [
							HINT,
						]);
						for (let i = 0; i < 2; i++)
							wireTap(
								{ serverId: "typos", root: "/r" },
								{
									type: "send-notification",
									message: {
										method: "textDocument/didChange",
										params: {
											textDocument: { uri: pathToUri(realpathOrResolve(file)) },
											contentChanges: [
												elapsed ? { text: "a" } : { range, text: "a" },
											],
										},
									},
								},
							);
					},
				},
			);
			expect(row("auxiliary:typos")).toMatch(expected);
		},
	);

	// Recurrence: #6493 verify R3. A server that never sends its finding read as
	// the known #6499 loss because it had also been sent the text twice.
	it.each([
		["nothing was published", []],
		["only an empty publish arrived", [[4, "typos", "", []]]],
		["another server published", [[4, "other", "", [HINT]]]],
		["the publish named another file", [[4, "typos", ".other", [HINT]]]],
		["the publish came before the judged touch", [[3, "typos", "", [HINT]]]],
	] as Array<[string, Array<[number, string, string, unknown[]]>]>)(
		"keeps a repeated send red when %s",
		async (_, publishes) => {
			let calls = 0;
			const { row } = await run(
				[confirmed([]), confirmed(DIRTY), confirmed([])],
				{
					fx: { ...fx, auxiliaryServerIds: ["typos"] },
					budgetKnownRed: { "other-server|auxiliary:typos": entry as never },
					onTouch: (wireTap, _sink, file) => {
						const uri = pathToUri(realpathOrResolve(file));
						for (const [call, server, suffix, diagnostics] of publishes)
							if (call === calls)
								publisher(server)(wireTap, uri + suffix, diagnostics);
						if (calls++ !== 4) return;
						for (let i = 0; i < 2; i++)
							wireTap(
								{ serverId: "typos", root: "/r" },
								{
									type: "send-notification",
									message: {
										method: "textDocument/didOpen",
										params: { textDocument: { uri, text: "a" } },
									},
								},
							);
					},
				},
			);
			expect(row("auxiliary:typos")).toMatch(/^\u2717.*lost-path \u2014/);
		},
	);
});

// Recurrence: #6475, a benchmark that ignored a failed build would time a
// project its server cannot resolve.
it("requireFixtureSetup throws a failed build and passes a good one", () => {
	const exit = (code: number) => [
		process.execPath,
		"-e",
		`process.exit(${code})`,
	];
	expect(() => requireFixtureSetup(exit(0), os.tmpdir())).not.toThrow();
	expect(() => requireFixtureSetup(exit(1), os.tmpdir())).toThrow(
		"setup failed (1)",
	);
});

// Recurrence: #6475, a permanent finding on the fixed text read as the silent
// server the cue and gleam entries admit.
it("admits a silent server's landing only when it held no finding", () => {
	for (const key of ["CUE Language Server (cue lsp serve)", "gleam lsp"]) {
		const judge = (diags?: unknown[]) =>
			applyBudgetBaseline(
				classifyLandingUnconfirmed({
					elapsedMs: 1,
					ceilingMs: 1,
					attempts: 1,
					diags,
				}),
				LSP_BUDGET_KNOWN_RED[`${key}|warm-clean`],
			).state;
		expect(judge([]), key).toBe("known-defect");
		expect(judge([{}]), key).toBe("fail");
		expect(judge(undefined), key).toBe("fail");
	}
});

// Recurrence: #6475, a new seeded fixture with no declared finding would pass
// its handshake on any reply.
it("declares a finding or noDiagnostics on every seeded fixture", () => {
	const undeclared = LSP_FIXTURES.filter(
		(fx) =>
			!fx.clean &&
			!fx.expectCleanConfirmation &&
			!fx.expectNoMessageMatch &&
			Boolean(fx.finding) === Boolean(fx.noDiagnostics),
	).map((fx) => fx.lang);
	expect(undeclared).toEqual([]);
	assertNonEmptyScan("LSP fixtures", LSP_FIXTURES.length, 50);
});

// #6475 harness slice: the gate must charge each row the time that row's
// server took, and say what happened.
describe("a row is charged its own server's time (#6475)", () => {
	const fx = {
		...MARKS_FX,
		lang: "typos",
		serverHint: "typos (auxiliary)",
		finding: { server: "typos", line: 1, message: "x" },
		auxiliaryServerIds: ["typos"],
	};
	const found = confirmed([{ ...DIRTY[0], serverId: "typos" }]);
	const run = (editTiming: StubOpts["editTiming"]) =>
		runStubbedBudgets({
			fx,
			touches: [found, confirmed([]), confirmed([]), found, found],
			editTiming,
			budgetKnownRed: {},
		});

	// Run 51373132456: fallow's row read 2169 of 1500 ms, opengrep's wait; the
	// typos warm clean read marksman's quiet window.
	it("judges the auxiliary and its warm clean on its own arrival", async () => {
		const { text } = await run({
			primaryMs: 9_000,
			wholeMs: 9_100,
			auxArrivalMs: { typos: 20 },
		});
		expect(/auxiliary:typos: .*/.exec(text)?.[0]).toMatch(
			/auxiliary:typos: in-budget .*in 20ms/,
		);
		expect(/warm-clean: .*/.exec(text)?.[0]).toMatch(
			/clean-in-budget .*in 20ms.*own=typos/,
		);
	});

	it("keeps the edit's time when the auxiliary's arrival is unread", async () => {
		const { text } = await run({ primaryMs: 9_000, wholeMs: 9_100 });
		expect(/warm-clean: .*/.exec(text)?.[0]).toMatch(/budget-burn.*9000ms/);
	});
});

// Recurrence (#6634): the warm-up made three touches of a server that builds an
// engine for 34-59 s, timed the cells against the build, and a baseline entry
// then admitted the finding it lost.
describe("the warm-up of a server that starts slowly (#6634)", () => {
	const slow = (answersAt: number) => {
		let touches = 0;
		return runStubbedBudgets({
			fx: {
				...MARKS_FX,
				lspGateReadiness: { deadlineMs: 400, intervalMs: 5 },
			},
			touches: [],
			sweepDetails: { lspPrimaryDiagnosticsCount: 1 },
			answer: (sent) => {
				touches += 1;
				if (!sent.includes("missing")) return confirmed([]);
				return confirmed(touches >= answersAt ? DIRTY : []);
			},
			budgetKnownRed: {},
		});
	};

	it("waits past three empty answers for the finding", async () => {
		const { text } = await slow(6);
		expect(text).toContain("warm-clean: clean-in-budget");
		expect(text).not.toContain("[warm-up]");
		expect(text).not.toContain("lost-path");
	}, 20_000);

	it("fails by name when the finding never comes, and times no cell", async () => {
		const { text, failures } = await slow(Infinity);
		expect(text).toContain("warm-up never saw the finding");
		expect(text).not.toMatch(/\[(warm-clean|edit|sweep|turn-end)\]/);
		expect(failures).toBe(1);
	}, 20_000);
});

describe("the per-server ceiling times measurement only (#6475)", () => {
	// Run 51373132456: the go warm-up built gopls for about 55 s of its 90, and
	// the sweep was recorded as never run.
	it("does not count the warm-up", async () => {
		const unseeded = confirmed([]);
		const { text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [
				unseeded,
				unseeded,
				confirmed(DIRTY),
				confirmed([]),
				confirmed([]),
			],
			serverCeilingMs: 3_400,
			budgetKnownRed: {},
		});
		expect(text).toContain("warm-clean: clean-in-budget");
	}, 20_000);

	// A warm-up that takes `warmUpMs` of wall time: the clock jumps inside the
	// first touch. Both runs also count one retry settle before the reset.
	const slowWarmUp = async (
		warmUpMs: number,
		serverCeilingMs: number,
		readiness?: { deadlineMs: number; intervalMs: number },
	) => {
		const real = Date.now.bind(Date);
		let offset = 0;
		let touched = false;
		const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + offset);
		try {
			return await runStubbedBudgets({
				fx: { ...MARKS_FX, lspGateReadiness: readiness },
				touches: [confirmed(DIRTY), confirmed([]), confirmed([])],
				serverCeilingMs,
				budgetKnownRed: {},
				onTouch: () => {
					if (!touched) offset += warmUpMs;
					touched = true;
				},
			});
		} finally {
			spy.mockRestore();
		}
	};

	// Recurrence (#6475): the reset could be deleted with every test green.
	it("does not charge a warm-up's wall time to the cells", async () => {
		const { text } = await slowWarmUp(29_500, 30_000);
		expect(text).toContain("warm-clean: clean-in-budget");
		expect(text).toMatch(/edit: .* warm-up=29\d{3}ms/);
		expect(text).not.toContain("[warm-up]");
		expect(text).not.toContain("server-ceiling");
	}, 20_000);

	// Recurrence (#6634): the ceiling is shorter than Expert's deadline.
	it("bounds a warm-up by its readiness deadline when that is longer", async () => {
		const readiness = { deadlineMs: 40_000, intervalMs: 5 };
		const within = await slowWarmUp(31_000, 30_000, readiness);
		expect(within.text).not.toContain("[warm-up]");
		const over = await slowWarmUp(41_000, 30_000, readiness);
		expect(over.text).toMatch(
			/warm-up: took 41\d{3}ms, over its 40000ms bound/,
		);
	}, 20_000);

	// Recurrence (#6475): an unbounded warm-up was invisible.
	it("fails a warm-up over its bound, by name", async () => {
		const { text, failures } = await slowWarmUp(31_000, 30_000);
		expect(text).toMatch(
			/\[warm-up\].*warm-up: took 31\d{3}ms, over its 30000ms bound/,
		);
		expect(failures).toBeGreaterThan(0);
	}, 20_000);

	// The turn-end row said "never started" after it had collected.
	it("says a turn-end cell that collected had started", async () => {
		const real = Date.now.bind(Date);
		let offset = 0;
		const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + offset);
		try {
			const { text } = await runStubbedBudgets({
				fx: { ...MARKS_FX, kit: undefined },
				touches: Array.from({ length: 12 }, () => confirmed([])),
				serverCeilingMs: 60_000,
				budgetKnownRed: {},
				collectSettledLateAnswers: async () => {
					offset += 61_000;
					return undefined;
				},
			});
			expect(/turn-end: .*/.exec(text)?.[0]).toContain("started and did not");
		} finally {
			spy.mockRestore();
		}
	}, 20_000);

	// Recurrence (#6475): an `unconfirmed` baseline entry kept a row known-red
	// while the clean file came back with findings.
	it("fails an unconfirmed entry whose clean file has findings", () => {
		const judged = classifyWarmClean({
			elapsedMs: 1_600,
			budgetMs: 1_500,
			confirmed: false,
			diagCount: 3,
		});
		const row = applyBudgetBaseline(
			judged,
			LSP_BUDGET_KNOWN_RED["haskell-language-server|warm-clean"],
		);
		expect([row.state, row.verdict]).toEqual(["fail", "unexpected-findings"]);
	});

	it("says a sweep cut by the ceiling had started", async () => {
		// Held past the ceiling, which is what ends the cell; released below.
		let release = () => {};
		const held = new Promise((resolve) => {
			release = () => resolve(undefined);
		});
		const { text } = await runStubbedBudgets({
			fx: { ...MARKS_FX, kit: undefined },
			touches: [confirmed(DIRTY), confirmed(DIRTY)],
			serverCeilingMs: 4_000,
			sweepExecute: () => held,
			budgetKnownRed: {},
		});
		release();
		expect(/sweep: .*/.exec(text)?.[0]).toContain("started and did not finish");
	}, 20_000);

	it("says a cell past a spent ceiling never started", async () => {
		const { text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [confirmed(DIRTY)],
			serverCeilingMs: 0,
			budgetKnownRed: {},
		});
		expect(/sweep: .*/.exec(text)?.[0]).toContain("never started");
	});
});

// Run 51395285199: the Expert turn-end cell read pending coverage without the
// wait production gives a late answer at settle.
describe("the turn-end cell waits as production does (#6475)", () => {
	const fx = { ...MARKS_FX, serverHint: "expert", kit: undefined };
	const run = (part: (session: string) => string | undefined) =>
		runStubbedBudgets({
			fx,
			touches: Array.from({ length: 12 }, () => confirmed([])),
			budgetKnownRed: {},
			collectSettledLateAnswers: async ({ sessionId }) => part(sessionId),
		});

	it.each([
		["its own file", "bad.md:1:1 [r] x", "collected-late"],
		["another file", "other.md:1:1 [r] x", "neither delivered inline"],
		["another line", "bad.md:7:1 [r] x", "neither delivered inline"],
	])("a late answer for %s", async (_, row, expected) => {
		const { text } = await run(() => `Late diagnostics:\n  ${row}`);
		expect(/turn-end: .*/.exec(text)?.[0]).toContain(expected);
	});

	it("names a settle that threw and still judges the cell", async () => {
		const { text } = await run(() => {
			throw new Error("probe settle");
		});
		expect(/turn-end: .*/.exec(text)?.[0]).toMatch(
			/neither delivered inline.*settle-failed=probe settle/,
		);
	});
});

// The CUE landing fails only on GitHub, and its log kept no wire message.
describe("a failed landing keeps its wire messages (#6475)", () => {
	it("prints the last messages of the judged server, bounded", async () => {
		const { text } = await runStubbedBudgets({
			fx: MARKS_FX,
			touches: [
				confirmed(DIRTY),
				{ diags: DIRTY, confirmation: "unconfirmed" },
			],
			landingCeilingMs: 1,
			budgetKnownRed: {},
			onTouch: (tap) => {
				const client = { serverId: "stub", root: "/r" };
				for (let i = 0; i < 60; i++)
					tap(client, {
						type: "receive-notification",
						message: {
							method: "window/logMessage",
							params: { message: `m${i} ${"y".repeat(500)}` },
						},
					});
				tap(client, {
					type: "receive-notification",
					message: {
						method: "textDocument/publishDiagnostics",
						params: {
							uri: "file:///elsewhere",
							diagnostics: Array(7).fill({}),
						},
					},
				});
			},
		});
		const line = text.split("\n").find((l) => l.startsWith("LSP_LANDING_WIRE"));
		const wire = JSON.parse(line?.slice(line.indexOf("[")) ?? "[]");
		expect(wire.length).toBe(40);
		expect(JSON.stringify(wire)).toContain("m59 ");
		expect(JSON.stringify(wire)).not.toContain('"diagnostics":7');
		expect(
			Math.max(...wire.map((w: { text?: string }) => w.text?.length ?? 0)),
		).toBeLessThanOrEqual(200);
	});
});
