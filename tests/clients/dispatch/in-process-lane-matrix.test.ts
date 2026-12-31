/**
 * #5258: the in-process lanes (tree-sitter, fact rules, the language server)
 * say "no finding" only from a completed check of the file.
 *
 * Recurrence prevented: the CLI runners were folded onto `finishParsedRun`
 * (#6205), but the three lanes that run in this process still decided "clean"
 * beside their producer: `runQueriesOnFile` answered `[]` for a file it never
 * parsed, every fact rule answered `[]` for a fact its provider never wrote,
 * and the language server's answer was read as clean from four sites, one of
 * them for rows it could not place. Each rendered `succeeded` with no finding,
 * which retires the lane's recorded blockers and reads as a checked file.
 *
 * This is #6205's per-runner failure matrix (`tool-state-matrix.test.ts`)
 * extended to the three lanes: one row per outcome, each driven through the
 * production `dispatchForFile` over the default registry, and each read from
 * the dispatcher's own `reachedNoVerdict` rule and (for the language server,
 * the primary lane) the write line's `verdict`. Replaced: nothing in-process.
 * The language server is a process boundary, so its service is the one double
 * (`installLspService`, the real singleton lifecycle seam); the tree-sitter
 * client, the fact store, the providers and the rules are the real ones. A wasm
 * abort is process-lifetime, so that outcome lives in
 * `in-process-lane-wasm-abort.test.ts`.
 *
 * The state table (outcome x lane -> what the lane answers) is the PR body's.
 * Two outcomes have no cell here: a dispatch timeout is the dispatcher's own
 * race (`runner-timeout.test.ts`), and a lane with no abort signal of its own
 * has none to test.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { loadWebTreeSitter } from "../../../clients/deps/web-tree-sitter.js";
import {
	factsRead,
	registerRule,
} from "../../../clients/dispatch/fact-rule-runner.js";
import { runProviders } from "../../../clients/dispatch/fact-runner.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import "../../../clients/dispatch/integration.js";
import { registerDefaultRunners } from "../../../clients/dispatch/runners/index.js";
import {
	type DispatchResult,
	reachedNoVerdict,
	type RunnerResult,
} from "../../../clients/dispatch/types.js";
import { _resetSharedTreeSitterClientForTests } from "../../../clients/tree-sitter-shared.js";
import { makeLspServiceDouble } from "../../support/lsp-service-double.js";
import { installLspService } from "../../support/lsp-service-seam.js";
import { assertGrammarAvailable } from "../../support/real-runner-ctx.js";
import { setupTestEnvironment } from "../test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;

beforeAll(async () => {
	await assertGrammarAvailable("typescript");
});
beforeEach(() => {
	env = setupTestEnvironment("pi-lens-lane-matrix-");
	clearCoverageNoticeState();
});
afterEach(() => {
	vi.restoreAllMocks();
	env.cleanup();
});

interface Cell {
	outcome: RunnerResult | undefined;
	result: DispatchResult;
	noVerdict: boolean;
}

/**
 * Dispatch one lane over `file`. `vanish` removes the file the way an edit
 * race (a rename, a delete between the write and the check) does: before the
 * providers read it, or after them and before the lane does.
 */
async function dispatchLane(
	lane: "tree-sitter" | "fact-rules" | "lsp" | "ast-grep-napi",
	file: string,
	content: string,
	options: {
		providers?: boolean;
		/** Fact values overwritten after the providers ran. */
		spoil?: Record<string, unknown>;
		vanish?: "before-providers" | "before-dispatch";
		/** A blocking pass over these edited lines only. */
		editedLines?: { start: number; end: number };
	} = {},
): Promise<Cell> {
	const filePath = path.join(env.tmpDir, file);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content);
	const registry = new RunnerRegistry();
	registerDefaultRunners(registry);
	const ctx = createDispatchContext(
		filePath,
		env.tmpDir,
		// The ast-grep server is retired, so napi is the only ast-grep surface.
		{ getFlag: (flag) => (flag === "no-ast-grep" ? true : undefined) },
		new FactStore(),
		options.editedLines !== undefined,
		options.editedLines ? [options.editedLines] : undefined,
		env.tmpDir,
	);
	if (options.vanish === "before-providers") fs.rmSync(filePath);
	if (options.providers) await runProviders(ctx);
	for (const [id, value] of Object.entries(options.spoil ?? {}))
		ctx.facts.setFileFact(filePath, id, value);
	if (options.vanish === "before-dispatch") fs.rmSync(filePath);
	const outcomes = new Map<string, RunnerResult>();
	const result = await dispatchForFile(
		ctx,
		[{ mode: "all", runnerIds: [lane] }],
		registry,
		(id, r) => outcomes.set(id, r),
		{ dedupeCoverageNotice: false },
	);
	const outcome = outcomes.get(lane);
	return {
		outcome,
		result,
		noVerdict: outcome ? reachedNoVerdict(outcome) : true,
	};
}

const CLEAN_TS = "export function one(): number {\n\treturn 1;\n}\n";
const DEBUGGER_TS = "export function f() {\n\tdebugger;\n}\n";
const EMPTY_CATCH_TS =
	"export function g() {\n\ttry {\n\t\tJSON.parse('x');\n\t} catch (e) {}\n}\n";

describe("tree-sitter lane", () => {
	it("completed with findings: reads the finding", async () => {
		const cell = await dispatchLane("tree-sitter", "a.ts", DEBUGGER_TS);
		expect(cell.outcome?.diagnostics.map((d) => d.rule)).toContain(
			"debugger-statement",
		);
		expect(cell.noVerdict).toBe(false);
	});

	it("completed clean: succeeded with no finding", async () => {
		const cell = await dispatchLane("tree-sitter", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("succeeded");
		expect(cell.noVerdict).toBe(false);
	});

	// #6776: nothing recorded the error the edit gate withheld, so the write
	// called the file clean.
	it("hands the error outside the edit on as an open error", async () => {
		const { result } = await dispatchLane(
			"tree-sitter",
			"a.ts",
			"const a = 1;\n\n\n\n" + DEBUGGER_TS,
			{ editedLines: { start: 1, end: 1 } },
		);
		expect(result.blockers).toEqual([]);
		expect(result.openErrors?.map((d) => d.rule)).toContain(
			"debugger-statement",
		);
	});

	// Recurrence: `runQueriesOnFile` dropped the parse outcome, so a file that
	// was never parsed (read failed, parser trapped) read as zero matches and a
	// clean file, retiring the lane's recorded blockers.
	it("error: a file it could not read is not a clean file", async () => {
		const cell = await dispatchLane("tree-sitter", "gone.ts", CLEAN_TS, {
			vanish: "before-dispatch",
		});
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.skipFault).toBe("did-not-run");
		expect(cell.noVerdict).toBe(true);
	});
	// Recurrence: #6272 F6, no tree-sitter cell pinned a finding beside an
	// unfinished run (dropping the `inconclusive` marker left every tree-sitter
	// suite green); #6272 CR3, a rule lost to a compile trap read as a complete
	// run. The eval rule traps joined with the others (the first compile) and
	// alone (its probe); the debugger rule still matches.
	it("partial: a finding beside a rule lost to a trap is kept and the run is inconclusive", async () => {
		_resetSharedTreeSitterClientForTests();
		const { Query } = await loadWebTreeSitter();
		const real = Query.prototype.patternCount;
		let compiles = 0;
		vi.spyOn(Query.prototype, "patternCount").mockImplementation(function (
			this: InstanceType<typeof Query>,
		) {
			compiles++;
			const names = this.captureNames;
			if (
				compiles === 1 ||
				(names.length === 2 && names.includes("FUNC") && names.includes("ARGS"))
			)
				throw new (
					globalThis as unknown as {
						WebAssembly: { RuntimeError: new (m: string) => Error };
					}
				).WebAssembly.RuntimeError("table index is out of bounds");
			return real.call(this);
		});
		const cell = await dispatchLane("tree-sitter", "a.ts", DEBUGGER_TS);
		_resetSharedTreeSitterClientForTests();
		expect(cell.outcome?.diagnostics.map((d) => d.rule)).toContain(
			"debugger-statement",
		);
		expect(cell.outcome?.inconclusive).toBe(true);
		expect(cell.noVerdict).toBe(true);
	});
});

describe("fact-rules lane", () => {
	it("completed with findings: reads the finding", async () => {
		const cell = await dispatchLane("fact-rules", "a.ts", EMPTY_CATCH_TS, {
			providers: true,
		});
		expect(cell.outcome?.diagnostics.map((d) => d.rule)).toContain(
			"error-swallowing",
		);
		expect(cell.noVerdict).toBe(false);
	});

	it("completed clean: succeeded with no finding", async () => {
		const cell = await dispatchLane("fact-rules", "a.ts", CLEAN_TS, {
			providers: true,
		});
		expect(cell.outcome?.status).toBe("succeeded");
		expect(cell.noVerdict).toBe(false);
	});

	// Recurrence: a provider that could not read the file writes empty defaults,
	// and every rule answers `[]` for them, so an unreadable file read clean.
	it("error: a file the providers could not read is not a clean file", async () => {
		const cell = await dispatchLane("fact-rules", "gone.ts", EMPTY_CATCH_TS, {
			providers: true,
			vanish: "before-providers",
		});
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.skipFault).toBe("did-not-run");
		expect(cell.noVerdict).toBe(true);
	});

	// Recurrence: a rule whose required fact nobody wrote answers `[]`.
	it("error: facts that were never extracted are not a clean file", async () => {
		const cell = await dispatchLane("fact-rules", "a.ts", EMPTY_CATCH_TS);
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.skipFault).toBe("did-not-run");
		expect(cell.noVerdict).toBe(true);
	});

	// Recurrence: a provider that cannot state coverage (file content) writes
	// null for a file it could not read; the rules reading it ran on nothing.
	it("error: content the provider read as null is not a clean file", async () => {
		const cell = await dispatchLane("fact-rules", "a.ts", CLEAN_TS, {
			providers: true,
			spoil: { "file.content": null },
		});
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.skipFault).toBe("did-not-run");
		expect(cell.noVerdict).toBe(true);
	});

	// Recurrence: a rule that requires a fact nothing extracts passing on the
	// absence (a rule added before its provider).
	it("error: a rule whose required fact no provider extracts is unread", async () => {
		const filePath = path.join(env.tmpDir, "a.ts");
		fs.writeFileSync(filePath, CLEAN_TS);
		const ctx = createDispatchContext(
			filePath,
			env.tmpDir,
			{ getFlag: () => undefined },
			new FactStore(),
			false,
			undefined,
			env.tmpDir,
		);
		await runProviders(ctx);
		ctx.facts.setFileFact(filePath, "file.nobody-extracts", "x");
		const rule = {
			id: "rule.test.orphan",
			requires: ["file.nobody-extracts"],
			appliesTo: () => true,
			evaluate: () => [],
		};
		expect(factsRead(rule, ctx)).toBe(false);
	});

	// Recurrence: #6272 F4, the seam's default decided blocking from `semantic`
	// alone and dropped the `severity === "error"` term the lane had: a rule that
	// marks a finding `error` without `blocking` must still fail the run.
	it("completed with findings: severity error fails the run beside a non-blocking semantic", async () => {
		registerRule({
			id: "rule.test.error-severity",
			requires: ["file.content"],
			appliesTo: (ctx) => ctx.filePath.endsWith("severity-error.ts"),
			evaluate: (ctx) => [
				{
					id: "rule.test.error-severity:1",
					message: "an error finding with a warning semantic",
					filePath: ctx.filePath,
					line: 1,
					severity: "error",
					semantic: "warning",
					tool: "fact-rules",
					rule: "rule.test.error-severity",
				},
			],
		});
		const cell = await dispatchLane(
			"fact-rules",
			"severity-error.ts",
			CLEAN_TS,
			{
				providers: true,
			},
		);
		expect(cell.outcome?.status).toBe("failed");
		expect(cell.outcome?.semantic).toBe("blocking");
	});

	// Recurrence: a partial run (one provider's facts unread) that still found
	// something is a finding, but it is not a verdict about the file's recorded
	// blockers; without the marker it retires them (#5008, the inverse cell).
	it("partial: findings beside an unread provider keep the run inconclusive", async () => {
		const cell = await dispatchLane("fact-rules", "a.ts", EMPTY_CATCH_TS, {
			providers: true,
			spoil: { "file.functionFactsCoverage": "unavailable" },
		});
		expect(cell.outcome?.diagnostics.map((d) => d.rule)).toContain(
			"error-swallowing",
		);
		expect(cell.outcome?.inconclusive).toBe(true);
		expect(cell.noVerdict).toBe(true);
	});

	// Recurrence: a kind no rule applies to (a shell script) read as a file the
	// rules checked clean.
	it("not applicable: a kind no rule applies to is a stated skip", async () => {
		const cell = await dispatchLane("fact-rules", "run.sh", "echo ok\n", {
			providers: true,
		});
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.skipReason).toBe("no-files-matched");
		expect(cell.noVerdict).toBe(false);
	});
});

describe("language server lane", () => {
	const touchFile = vi.fn();
	beforeEach(() => {
		touchFile.mockReset();
		installLspService(
			makeLspServiceDouble({ supportsLSP: () => true, touchFile }) as never,
		);
	});

	const ERROR_ROW = {
		range: { start: { line: 1, character: 1 }, end: { line: 1, character: 5 } },
		severity: 1,
		message: "Type 'string' is not assignable to type 'number'.",
		code: 2322,
		source: "typescript",
	};
	const CONFIRMED = {
		confirmation: "confirmed",
		binding: { boundToCurrentDisk: true },
	};

	it("completed with findings: reads the finding, the file is checked", async () => {
		touchFile.mockResolvedValue({ diags: [ERROR_ROW], ...CONFIRMED });
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.diagnostics).toHaveLength(1);
		expect(cell.outcome?.status).toBe("failed");
		expect(cell.noVerdict).toBe(false);
		expect(cell.result.verdict.checked).toBe(true);
	});

	it("completed clean: a confirmed empty answer is checked", async () => {
		touchFile.mockResolvedValue({ diags: [], ...CONFIRMED });
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("succeeded");
		expect(cell.noVerdict).toBe(false);
		expect(cell.result.verdict.checked).toBe(true);
	});

	it.each([
		[
			"a wait that lapsed (timeout)",
			{ inconclusive: true, inconclusiveReason: "diagnostics-wait" },
		],
		[
			"a server still loading",
			{ inconclusive: true, inconclusiveReason: "server-loading" },
		],
	] as const)("timeout: %s is not a clean file", async (_label, gap) => {
		touchFile.mockResolvedValue({ diags: [], ...gap });
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.noVerdict).toBe(true);
		expect(cell.result.verdict.checked).toBe(false);
	});

	it("error: a server that threw is a fault, not a clean file", async () => {
		touchFile.mockRejectedValue(new Error("connection closed"));
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("failed");
		expect(cell.outcome?.failureKind).toBe("server_error");
		expect(cell.result.verdict.checked).toBe(false);
	});

	it("server not ready: no client answered, no clean file", async () => {
		touchFile.mockResolvedValue(undefined);
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.primaryUnavailableCause).toBe("unstarted");
		expect(cell.result.verdict.checked).toBe(false);
	});

	it("server absent: no server selects the file, a stated skip", async () => {
		installLspService(
			makeLspServiceDouble({ supportsLSP: () => false, touchFile }) as never,
		);
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.skipReason).toBe("no-files-matched");
		expect(cell.result.verdict.checked).toBe(false);
		expect(touchFile).not.toHaveBeenCalled();
	});

	async function staleCell(touch: Record<string, unknown>) {
		touchFile.mockResolvedValue(touch);
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.noVerdict).toBe(true);
		expect(cell.result.verdict.checked).toBe(false);
	}

	it("stale answer: a stale-bound answer is not a clean file", async () => {
		await staleCell({
			diags: [],
			confirmation: "confirmed",
			binding: { boundToCurrentDisk: false },
		});
	});

	it("stale answer: an answer with no confirmation is not a clean file", async () => {
		await staleCell({ diags: [] });
	});

	it("unconfirmed auxiliary: the primary's answer stands, the coverage claim is withdrawn", async () => {
		touchFile.mockResolvedValue({
			diags: [],
			confirmation: "partial",
			unconfirmedServerIds: ["opengrep"],
			binding: { boundToCurrentDisk: true },
		});
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("succeeded");
		expect(cell.outcome?.unconfirmedServerIds).toEqual(["opengrep"]);
		expect(cell.result.verdict.checked).toBe(false);
	});

	// Recurrence: the lane filtered every row it could not place (no range) and
	// then read the empty rest as a clean file, though the server had reported
	// something about it. The lane read none of the answer.
	it("error: an answer whose rows the lane cannot place is not a clean file", async () => {
		touchFile.mockResolvedValue({
			diags: [{ severity: 1, message: "a row with no range", source: "x" }],
			...CONFIRMED,
		});
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.skipFault).toBe("report-unreadable");
		expect(cell.noVerdict).toBe(true);
		expect(cell.result.verdict.checked).toBe(false);
	});

	// Recurrence: #6272 F3, the guard fired only when every row lacked a range, so
	// a range-less error beside a placed warning was dropped and the run read
	// checked.
	it("error: a row of the primary the lane cannot place withdraws the checked claim", async () => {
		touchFile.mockResolvedValue({
			diags: [
				{ ...ERROR_ROW, severity: 2, serverId: "typescript" },
				{ severity: 1, message: "a row with no range", serverId: "typescript" },
			],
			...CONFIRMED,
		});
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.diagnostics).toHaveLength(1);
		expect(cell.outcome?.inconclusive).toBe(true);
		expect(cell.result.verdict.checked).toBe(false);
	});

	// #6776: nothing recorded the ast-grep error the edit gate withheld, so
	// the write called the file clean.
	it("hands the error outside the edit on as an open error", async () => {
		touchFile.mockResolvedValue({
			diags: [
				{
					severity: 1,
					message: "probe",
					code: "no-unknown-returns",
					source: "ast-grep",
					serverId: "ast-grep",
					range: {
						start: { line: 2, character: 0 },
						end: { line: 2, character: 6 },
					},
				},
			],
			...CONFIRMED,
		});
		const { result } = await dispatchLane("lsp", "a.ts", CLEAN_TS, {
			editedLines: { start: 1, end: 1 },
		});
		expect(result.blockers).toEqual([]);
		expect(result.openErrors?.map((d) => [d.tool, d.line])).toEqual([
			["ast-grep", 3],
		]);
	});

	// Recurrence: #6272 F3, an auxiliary's malformed row alone withheld the
	// primary's confirmed clean answer.
	it("unconfirmed auxiliary: its unplaceable row is its own, the primary's clean answer stands", async () => {
		touchFile.mockResolvedValue({
			diags: [
				{ severity: 1, message: "a row with no range", serverId: "opengrep" },
			],
			...CONFIRMED,
		});
		const cell = await dispatchLane("lsp", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("succeeded");
		expect(cell.outcome?.unconfirmedServerIds).toEqual(["opengrep"]);
		expect(cell.noVerdict).toBe(false);
		expect(cell.result.verdict.checked).toBe(false);
	});
});

describe("ast-grep-napi lane", () => {
	const projectRule = (id: string, kind: string) => {
		const dir = path.join(env.tmpDir, "rules", "ast-grep-rules", "rules");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, `${id}.yml`),
			`id: ${id}\nlanguage: TypeScript\nseverity: error\nmessage: probe\nrule:\n  kind: ${kind}\n`,
		);
	};

	it("completed clean: succeeded with no finding", async () => {
		const cell = await dispatchLane("ast-grep-napi", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("succeeded");
		expect(cell.noVerdict).toBe(false);
	});

	// Recurrence: the lane swallowed a rule the engine rejected and answered
	// through `cleanResult`, so a file that rule never checked read clean.
	it("error: a rule the engine rejected is not a clean file", async () => {
		projectRule("probe-bad", "no_such_kind");
		const cell = await dispatchLane("ast-grep-napi", "a.ts", CLEAN_TS);
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.skipFault).toBe("did-not-run");
		expect(cell.noVerdict).toBe(true);
	});

	it("partial: a finding beside a rejected rule is kept and inconclusive", async () => {
		projectRule("probe-bad", "no_such_kind");
		projectRule("probe-good", "function_declaration");
		const cell = await dispatchLane("ast-grep-napi", "a.ts", CLEAN_TS);
		expect(cell.outcome?.diagnostics.map((d) => d.rule)).toContain(
			"probe-good",
		);
		expect(cell.outcome?.inconclusive).toBe(true);
		expect(cell.noVerdict).toBe(true);
	});

	// Recurrence: #6530 C1, the unchecked result dropped the blocker the edit
	// gate withheld, so a recorded blocker read as no longer observed.
	it("error: an unchecked run still carries the blocker outside the edit", async () => {
		projectRule("probe-bad", "no_such_kind");
		projectRule("probe-good", "debugger_statement");
		const cell = await dispatchLane(
			"ast-grep-napi",
			"a.ts",
			`const a = 1;\n\n\n\n${DEBUGGER_TS}`,
			{ editedLines: { start: 1, end: 1 } },
		);
		expect(cell.outcome?.status).toBe("skipped");
		expect(cell.outcome?.outOfEditScope?.map((d) => d.rule)).toContain(
			"probe-good",
		);
	});

	// #6776: nothing recorded the error the edit gate withheld, so the write
	// called the file clean.
	it("hands the error outside the edit on as an open error", async () => {
		projectRule("probe-good", "debugger_statement");
		const { result } = await dispatchLane(
			"ast-grep-napi",
			"a.ts",
			"const a = 1;\n\n\n\n" + DEBUGGER_TS,
			{ editedLines: { start: 1, end: 1 } },
		);
		expect(result.blockers).toEqual([]);
		expect(result.openErrors?.map((d) => d.rule)).toContain("probe-good");
	});

	// Recurrence: a duplicated rule id ends the pass early, so later rules
	// never ran while the duplicate report read as the whole answer.
	it("partial: duplicated rule ids leave the run inconclusive", async () => {
		const dir = path.join(env.tmpDir, "rules", "ast-grep-rules", "rules");
		fs.mkdirSync(dir, { recursive: true });
		const rule =
			"id: probe-dup\nlanguage: TypeScript\nseverity: error\nmessage: probe\nrule:\n  kind: function_declaration\n";
		fs.writeFileSync(path.join(dir, "one.yml"), rule);
		fs.writeFileSync(path.join(dir, "two.yml"), rule);
		const cell = await dispatchLane("ast-grep-napi", "a.ts", CLEAN_TS);
		expect(cell.outcome?.diagnostics.length).toBeGreaterThan(0);
		expect(cell.noVerdict).toBe(true);
	});

	// Recurrence: script bodies past the evaluation budget were never checked
	// and the HTML file read clean.
	it("partial: HTML script bodies past the budget are not a clean file", async () => {
		const html = [
			"<html>",
			...Array(65).fill("<script>var a = 1;</script>"),
			"</html>",
		].join("\n");
		const cell = await dispatchLane("ast-grep-napi", "a.html", html);
		expect(cell.noVerdict).toBe(true);
	});
});
