/**
 * #6146 — the footer widget's `uncheckedReason` never clears when a deferred
 * runner settles at turn end.
 *
 * The write path stores the deferred verdict's reason ("opengrep deferred
 * (diagnostics are incomplete)") on the file's widget record through
 * `recordDiagnostics` (clients/pipeline.ts). `clients/widget-state.ts`
 * documents that only a later completed write, or a scan answering through
 * `recordDiagnostics`, clears it — and the turn-end drain that delivers
 * deferred runner results (`clients/runtime-turn.ts`) never called either.
 * So a clean, findings-bearing or skipped settle left the warning showing
 * for the rest of the session.
 *
 * Every case drives the real turn-end drain (`handleTurnEnd`) over the real
 * pending-runner store; the premise case drives the real dispatcher
 * (`dispatchForFile` with a collect-later runner) and stores its verdict
 * through the pipeline's own `recordedUnchecked` seam, then settles the run
 * and reads the widget record.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CacheManager } from "../../clients/cache-manager.js";
import { normalizeEphemeralMapKey } from "../../clients/path-utils.js";
import {
	COLLECT_LATER_THRESHOLD_MS,
	observeRunnerLatency,
	resetObservedRunnerLatency,
} from "../../clients/dispatch/collect-later-tier.js";
import {
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import {
	deferRunnerFindings,
	resetPendingRunnerFindings,
} from "../../clients/dispatch/pending-runner-findings.js";
import { recordDeferredRunnerBlockers } from "../../clients/deferred-runner-blockers.js";
import { WARNINGS_AS_ERRORS_PROMOTION_NOTE } from "../../clients/dispatch/utils/format-utils.js";
import {
	faultSkip,
	IN_FLIGHT_REASON,
	noPrimaryCheckerReason,
	recordedUnchecked,
	type RunnerResult,
} from "../../clients/dispatch/types.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	cancelLSPIdleReset,
	handleTurnEnd,
} from "../../clients/runtime-turn.js";
import {
	clearWidgetState,
	getFileDiagnosticSummaries,
	exportWidgetState,
	getWidgetSummary,
	recordDeferredRunnerOutcome,
	recordDiagnostics,
	renderWidget,
} from "../../clients/widget-state.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";
import { asRunner } from "../support/runner-double.js";

const SESSION_ID = "turn-end-deferred-widget-session";

// biome-ignore lint/suspicious/noExplicitAny: the dep surface is a dozen
// client interfaces; these tests state only what they exercise.
type Deps = any;

function makeTurnEndDeps(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
): Deps {
	return {
		ctxCwd: cwd,
		getFlag: () => false,
		dbg: () => {},
		runtime,
		cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => ({
				success: true,
				issues: [],
				unusedExports: [],
				unusedFiles: [],
				unusedDeps: [],
				unlistedDeps: [],
				summary: "skipped",
			}),
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	};
}

function drainTurnEndText(): string {
	return (
		consumeTurnEndFindings(cacheManager, cwd, runtime)?.messages?.[0]
			?.content ?? ""
	);
}

function deferSettled(
	filePath: string,
	runnerId: string,
	result: RunnerResult,
): void {
	deferRunnerFindings({
		filePath,
		cwd,
		projectRoot: cwd,
		runnerId,
		markedAtMs: Date.now(),
		promise: Promise.resolve(result),
	});
}

async function settle(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
}

function summaryOf(filePath: string) {
	// The record keeps the first writer's display spelling, so the file is found
	// by its map key, not by string equality (`C:/...` against `C:\\...`, #6122).
	return getFileDiagnosticSummaries().find(
		(s) =>
			normalizeEphemeralMapKey(s.filePath) ===
			normalizeEphemeralMapKey(filePath),
	);
}

let env: ReturnType<typeof setupTestEnvironment>;
let cwd: string;
let runtime: RuntimeCoordinator;
let cacheManager: CacheManager;

beforeEach(async () => {
	await installLspServiceDouble();
	env = setupTestEnvironment("pi-lens-6146-deferred-widget-");
	cwd = env.tmpDir;
	runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION_ID });
	cacheManager = new CacheManager(false);
	clearWidgetState();
});

afterEach(() => {
	cancelLSPIdleReset();
	resetPendingRunnerFindings();
	resetObservedRunnerLatency();
	clearWidgetState();
	env.cleanup();
});

const DEFERRED_REASON = "opengrep deferred (diagnostics are incomplete)";

describe("a deferred runner settling at turn end updates the widget record (#6146)", () => {
	it("the premise: a collect-later runner defers off the edit, settles clean, and the reason clears", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		observeRunnerLatency({
			projectRoot: cwd,
			runnerId: "lsp",
			durationMs: COLLECT_LATER_THRESHOLD_MS + 1,
		});
		let settleRun!: (result: RunnerResult) => void;
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: "lsp",
				appliesTo: ["jsts"],
				priority: 1,
				run: () =>
					new Promise<RunnerResult>((resolve) => (settleRun = resolve)),
			}),
		);
		const ctx = createDispatchContext(
			filePath,
			cwd,
			{ getFlag: () => false },
			new FactStore(),
		);
		Object.defineProperty(ctx, "writeIndex", { value: 1 });
		const edit = await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: ["lsp"] }],
			registry,
		);
		expect(edit.output).toContain("Pending runners (reported at turn end)");

		// The pipeline stores the dispatch verdict's unchecked reason exactly
		// this way (clients/pipeline.ts).
		recordDiagnostics(
			filePath,
			[],
			undefined,
			undefined,
			recordedUnchecked(edit.verdict),
		);
		expect(summaryOf(filePath)?.uncheckedReason).toBeDefined();

		settleRun({ status: "succeeded", diagnostics: [], semantic: "none" });
		await settle();
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const summary = summaryOf(filePath);
		expect(summary?.uncheckedReason).toBeUndefined();
		expect(summary?.hasFinalSnapshot).toBe(true);
		expect(summary?.diagnostics).toHaveLength(0);
	});

	it("a settle with findings publishes their counts and clears the reason", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		// The deferred write's record, as the pipeline left it.
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				{
					id: "opengrep:rule-1",
					message: "late finding",
					filePath,
					line: 1,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool: "opengrep",
					rule: "rule-1",
				},
			],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const summary = summaryOf(filePath);
		expect(summary?.uncheckedReason).toBeUndefined();
		expect(summary?.warnings).toBe(1);
		expect(summary?.diagnostics).toHaveLength(1);
		expect(summary?.diagnostics[0]?.message).toBe("late finding");
		// #6626: the on-demand tool reads the same record.
		const listed = await createLensDiagnosticsTool(
			cacheManager,
			() => cwd,
		).execute(
			"call",
			{ mode: "all" },
			new AbortController().signal,
			undefined,
			{ cwd },
		);
		// #6680: the mode=all listing presents the settled auxiliary row
		// through the default summary; its exact header and rule line pin
		// the same record `summaryOf` pinned message-exact above.
		const listedText = JSON.stringify(listed.content);
		expect(listedText).toContain(
			"Auxiliary summary (1 remaining \u2014 1 warning across 1 file):",
		);
		expect(listedText).toContain("- opengrep:rule-1 [warning] \u00d71");
		expect(drainTurnEndText()).toContain(" found ");
	});

	it("F13: a non-owner skipped settle keeps the deferred-servers reason verbatim", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: DEFERRED_REASON,
		});
		// eslint does not own the deferred-servers coverage (`lsp` does):
		// its no-verdict skip must not rename the reason naming what the
		// file still waits for. Owner-skip cause naming stays pinned by
		// D-r6- and F2.
		deferSettled(filePath, "eslint", {
			status: "skipped",
			diagnostics: [],
			semantic: "none",
			skipReason: "not-installed",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const summary = summaryOf(filePath);
		expect(summary?.uncheckedReason).toBe(DEFERRED_REASON);
	});

	it("a deferred runner that never settles keeps the deferred reason", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: DEFERRED_REASON,
		});
		let settleRun!: (result: RunnerResult) => void;
		deferRunnerFindings({
			filePath,
			cwd,
			projectRoot: cwd,
			runnerId: "opengrep",
			markedAtMs: Date.now(),
			promise: new Promise<RunnerResult>((resolve) => (settleRun = resolve)),
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		expect(summaryOf(filePath)?.uncheckedReason).toBe(DEFERRED_REASON);
		settleRun({ status: "succeeded", diagnostics: [], semantic: "none" });
		await settle();
	});

	it("a clean settle preserves another runner's findings already on the record", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "warning",
					semantic: "warning",
					message: "eslint finding",
					line: 1,
					rule: "no-unused-vars",
					tool: "eslint",
				},
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const summary = summaryOf(filePath);
		expect(summary?.uncheckedReason).toBeUndefined();
		expect(summary?.warnings).toBe(1);
		expect(summary?.diagnostics.map((d) => d.message)).toEqual([
			"eslint finding",
		]);
	});
});

describe("round 2 (CodeRabbit threads on the widget fold)", () => {
	it("thread 1: an empty clean settle does not clear the reason when the file changed after the run was marked", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		// An external edit after the scanner read the file: no newer widget token.
		const future = new Date(Date.now() + 60_000);
		fs.utimesSync(filePath, future, future);
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBe(IN_FLIGHT_REASON);
	});

	it("thread 2: a structural runner's clean settle does not clear the no-primary-checker reason", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		const reason = noPrimaryCheckerReason(false);
		recordDiagnostics(filePath, [], undefined, undefined, { reason });
		deferSettled(filePath, "tree-sitter", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBe(reason);
	});

	it("thread 2: findings from a non-covering runner still merge while the no-primary reason stands", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		const reason = noPrimaryCheckerReason(false);
		recordDiagnostics(filePath, [], undefined, undefined, { reason });
		deferSettled(filePath, "tree-sitter", {
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				{
					id: "ts:1",
					message: "structural finding",
					filePath,
					line: 1,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool: "tree-sitter",
					rule: "r1",
				},
			],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const summary = summaryOf(filePath);
		expect(summary?.uncheckedReason).toBe(reason);
		expect(summary?.diagnostics.map((d) => d.message)).toEqual([
			"structural finding",
		]);
	});

	it("thread 4: a no-verdict re-check settle preserves the carried unconfirmed blocker row", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "type error stands",
					line: 1,
					rule: "ts2304",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "typescript",
					unconfirmedBy: "typescript",
					recheckRunning: true,
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "lsp", {
			status: "failed",
			diagnostics: [],
			semantic: "none",
			failureKind: "timeout",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const summary = summaryOf(filePath);
		expect(summary?.diagnostics.map((d) => d.message)).toEqual([
			"type error stands",
		]);
		expect(summary?.uncheckedReason).toContain("lsp failed");
	});

	it("thread 5: a clean settle retires the runner's rows matched by runnerId, not tool name", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "biome blocker",
					line: 1,
					rule: "organizeImports",
					tool: "biome",
					runnerId: "biome-check-json",
				} as never,
				{
					severity: "warning",
					semantic: "warning",
					message: "other biome row",
					line: 1,
					rule: "other",
					tool: "biome",
					runnerId: "other-runner",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "biome-check-json", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.diagnostics.map((d) => d.message)).toEqual([
			"other biome row",
		]);
	});

	it("thread 3: a capped advisory replay does not replace the complete widget rows with its warning subset", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		// Filler blocker sized so the 1000-char turn-end cap cuts the late-runner advisory.
		const fillerPath = path.join(cwd, "filler.ts");
		fs.writeFileSync(fillerPath, "export const f = 1;\n");
		runtime.bumpFileSeq(fillerPath);
		cacheManager.addModifiedRange(
			fillerPath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		const header = "🔴 STOP — filler blocker";
		const summary = [header, "x".repeat(900)].join("\n");
		runtime.blockers.recordInlineBlockers(
			fillerPath,
			summary,
			runtime.nextWriteIndex(),
			["eslint"],
			[1],
		);
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				{
					id: "lsp:block",
					message: "the blocker",
					filePath,
					line: 1,
					column: 1,
					severity: "error",
					semantic: "blocking",
					tool: "lsp",
					rule: "block-rule",
				},
				{
					id: "lsp:warn",
					message: "the warning",
					filePath,
					line: 1,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool: "lsp",
					rule: "warn-rule",
				},
			],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const afterFirst = summaryOf(filePath);
		expect(afterFirst?.diagnostics.map((d) => d.message).sort()).toEqual([
			"the blocker",
			"the warning",
		]);
		// The advisory holding the warning was cut by the cap and requeued; clear the filler and drain again.
		runtime.blockers.clearInlineBlockers(fillerPath, runtime.nextWriteIndex());
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(
			summaryOf(filePath)
				?.diagnostics.map((d) => d.message)
				.sort(),
		).toEqual(["the blocker", "the warning"]);
	});
});

describe("round 3 state table (F1/F2 and the D4r* threads)", () => {
	function seedAndRange(filePath: string, reason?: string): void {
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		if (reason !== undefined)
			recordDiagnostics(filePath, [], undefined, undefined, { reason });
	}

	it("F2: a no-verdict failure from the first of two deferred primaries does not lose the owed coverage; the second primary's clean settle clears", async () => {
		const filePath = path.join(cwd, "fixture.py");
		fs.writeFileSync(filePath, "x = 1\n");
		seedAndRange(filePath, IN_FLIGHT_REASON);
		deferSettled(filePath, "lsp", {
			status: "failed",
			diagnostics: [],
			semantic: "none",
			failureKind: "timeout",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toContain("lsp failed");
		deferSettled(filePath, "pyright", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBeUndefined();
		expect(summaryOf(filePath)?.hasFinalSnapshot).toBe(true);
	});

	it("F2 reverse order: a clean first primary clears, a later no-verdict second primary invents no reason", async () => {
		const filePath = path.join(cwd, "fixture.py");
		fs.writeFileSync(filePath, "x = 1\n");
		seedAndRange(filePath, IN_FLIGHT_REASON);
		deferSettled(filePath, "pyright", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBeUndefined();
		deferSettled(filePath, "lsp", {
			status: "failed",
			diagnostics: [],
			semantic: "none",
			failureKind: "timeout",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBeUndefined();
	});

	it("F13: an unrelated runner's fault skip keeps the owed primary reason while the primary is still running", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		seedAndRange(filePath, IN_FLIGHT_REASON);
		// eslint is a fallback-group runner on a TS edit, not the owed
		// primary: its no-verdict settle must not rename the reason the
		// file is still waiting on.
		deferSettled(filePath, "eslint", faultSkip("did-not-run"));
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBe(IN_FLIGHT_REASON);
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBeUndefined();
	});

	it("deferred-servers reason: only the lsp runner's usable settle clears it", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		seedAndRange(filePath, DEFERRED_REASON);
		deferSettled(filePath, "opengrep", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBe(DEFERRED_REASON);
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBeUndefined();
	});

	it("verdict skip: a no-files-matched settle keeps the deferred reason verbatim and retires the runner's own rows", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "warning",
					semantic: "warning",
					message: "own row",
					line: 1,
					rule: "r",
					tool: "opengrep",
					runnerId: "opengrep",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "opengrep", {
			status: "skipped",
			diagnostics: [],
			semantic: "none",
			skipReason: "no-files-matched",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.uncheckedReason).toBe(IN_FLIGHT_REASON);
		expect(s?.diagnostics).toHaveLength(0);
	});

	it("verdict skip covered-by-primary: reason kept and the runner's recorded rows preserved", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "lane row",
					line: 1,
					rule: "r",
					tool: "opengrep",
					runnerId: "opengrep",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "opengrep", {
			status: "skipped",
			diagnostics: [],
			semantic: "none",
			skipReason: "covered-by-primary",
			coveredBy: { runnerId: "lsp", serverId: "typescript" },
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.uncheckedReason).toBe(IN_FLIGHT_REASON);
		expect(s?.diagnostics.map((d) => d.message)).toEqual(["lane row"]);
	});

	it("D4r7-: a succeeded settle carrying unconfirmed/deferred servers does not clear the reason and leaves the record unfinished", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		seedAndRange(filePath, IN_FLIGHT_REASON);
		// D-r7j: the real producer shape — a clean typescript answer with the
		// auxiliary opengrep server unconfirmed and deferred for late delivery.
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			answeredServerIds: ["typescript"],
			unconfirmedServerIds: ["opengrep"],
			deferredServerIds: ["opengrep"],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.uncheckedReason).toBeDefined();
		expect(s?.uncheckedReason).toContain("opengrep");
		expect(s?.uncheckedReason).toContain("incomplete");
		expect(s?.hasFinalSnapshot).toBe(false);
	});

	it("D4r8i: a verdict settle preserves rows of servers the run left unconfirmed", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "unconfirmed row",
					line: 1,
					rule: "r1",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "typescript",
				} as never,
				{
					severity: "error",
					semantic: "blocking",
					message: "answered row",
					line: 1,
					rule: "r2",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "eslint",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			unconfirmedServerIds: ["typescript"],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.diagnostics.map((d) => d.message)).toEqual([
			"unconfirmed row",
		]);
	});

	it("D4r8K: a verdict settle preserves a recorded row the run reports in outOfEditScope", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		const row = {
			severity: "error",
			semantic: "blocking",
			message: "withheld row",
			line: 1,
			column: 1,
			rule: "r1",
			tool: "lsp",
			runnerId: "lsp",
			serverId: "typescript",
		} as never;
		recordDiagnostics(filePath, [row], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			outOfEditScope: [
				{
					id: "lsp:r1",
					message: "withheld row",
					filePath,
					line: 1,
					column: 1,
					severity: "error",
					semantic: "blocking",
					tool: "lsp",
					rule: "r1",
					serverId: "typescript",
				},
			],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.uncheckedReason).toBeUndefined();
		expect(s?.diagnostics.map((d) => d.message)).toEqual(["withheld row"]);
	});

	it("D4r8z: a no-verdict settle re-reporting a recorded finding does not duplicate it", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "warning",
					semantic: "warning",
					message: "dup row",
					line: 1,
					column: 1,
					rule: "r1",
					tool: "opengrep",
					runnerId: "opengrep",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "opengrep", {
			status: "failed",
			failureKind: "timeout",
			semantic: "warning",
			diagnostics: [
				{
					id: "opengrep:r1",
					message: "dup row",
					filePath,
					line: 1,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool: "opengrep",
					rule: "r1",
				},
			],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.diagnostics.map((d) => d.message)).toEqual([
			"dup row",
		]);
	});

	it("answered servers: a no-verdict settle retires only its own runner's answered-server row", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "own answered",
					line: 1,
					rule: "r1",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "typescript",
				} as never,
				{
					severity: "error",
					semantic: "blocking",
					message: "own unanswered",
					line: 1,
					rule: "r2",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "eslint",
				} as never,
				{
					severity: "error",
					semantic: "blocking",
					message: "own no-server",
					line: 1,
					rule: "r3",
					tool: "lsp",
					runnerId: "lsp",
				} as never,
				{
					severity: "error",
					semantic: "blocking",
					message: "other runner answered-server",
					line: 1,
					rule: "r4",
					tool: "lsp",
					runnerId: "other-runner",
					serverId: "typescript",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "lsp", {
			status: "failed",
			diagnostics: [],
			semantic: "none",
			failureKind: "timeout",
			answeredServerIds: ["typescript"],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(
			summaryOf(filePath)
				?.diagnostics.map((d) => d.message)
				.sort(),
		).toEqual([
			"other runner answered-server",
			"own no-server",
			"own unanswered",
		]);
	});

	it("wholly stale: a settle whose findings are all stale touches nothing", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		const otherPath = path.join(cwd, "other.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		fs.writeFileSync(otherPath, "const y = 1;\n");
		const past = new Date(Date.now() - 120_000);
		fs.utimesSync(filePath, past, past);
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "warning",
					semantic: "warning",
					message: "prior row",
					line: 1,
					rule: "r0",
					tool: "lsp",
					runnerId: "lsp",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferRunnerFindings({
			filePath,
			cwd,
			projectRoot: cwd,
			runnerId: "lsp",
			markedAtMs: Date.now() - 60_000,
			promise: Promise.resolve({
				status: "succeeded",
				semantic: "warning",
				diagnostics: [
					{
						id: "lsp:r1",
						message: "stale finding",
						filePath: otherPath,
						line: 1,
						column: 1,
						severity: "warning",
						semantic: "warning",
						tool: "lsp",
						rule: "r1",
					},
				],
			}),
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.uncheckedReason).toBe(IN_FLIGHT_REASON);
		expect(s?.diagnostics.map((d) => d.message)).toEqual(["prior row"]);
	});

	it("write ordering: a settle carrying an older writeIndex than the record refuses to fold", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], 10, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferRunnerFindings({
			filePath,
			cwd,
			projectRoot: cwd,
			runnerId: "lsp",
			markedAtMs: Date.now(),
			writeIndex: 5,
			promise: Promise.resolve({
				status: "succeeded",
				diagnostics: [],
				semantic: "none",
			}),
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBe(IN_FLIGHT_REASON);
	});

	it("inconclusive succeeded: no clear, rows preserved, reason names the no-verdict cause", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "warning",
					semantic: "warning",
					message: "prior",
					line: 1,
					rule: "r0",
					tool: "lsp",
					runnerId: "lsp",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			inconclusive: true,
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.uncheckedReason).toContain("reached no verdict");
		expect(s?.diagnostics.map((d) => d.message)).toEqual(["prior"]);
		expect(s?.hasFinalSnapshot).toBe(false);
	});

	it("a failure with findings (blocking_diagnostics) is a findings verdict: publishes and clears", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		seedAndRange(filePath, IN_FLIGHT_REASON);
		deferSettled(filePath, "lsp", {
			status: "failed",
			failureKind: "blocking_diagnostics",
			semantic: "blocking",
			diagnostics: [
				{
					id: "lsp:r1",
					message: "found blocker",
					filePath,
					line: 1,
					column: 1,
					severity: "error",
					semantic: "blocking",
					tool: "lsp",
					rule: "r1",
				},
			],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.uncheckedReason).toBeUndefined();
		expect(s?.diagnostics.map((d) => d.message)).toEqual(["found blocker"]);
	});

	it("a no-verdict settle with no reason owed invents no reason", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		seedAndRange(filePath);
		deferSettled(filePath, "lsp", {
			status: "failed",
			diagnostics: [],
			semantic: "none",
			failureKind: "timeout",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBeUndefined();
	});

	it("D4r7x: a cap-held advisory replay does not reopen a completed record", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		seedAndRange(filePath, IN_FLIGHT_REASON);
		const fillerPath = path.join(cwd, "filler.ts");
		fs.writeFileSync(fillerPath, "export const f = 1;\n");
		runtime.bumpFileSeq(fillerPath);
		cacheManager.addModifiedRange(
			fillerPath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		runtime.blockers.recordInlineBlockers(
			fillerPath,
			["🔴 STOP — filler blocker", "x".repeat(900)].join("\n"),
			runtime.nextWriteIndex(),
			["eslint"],
			[1],
		);
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				{
					id: "lsp:warn",
					message: "the warning",
					filePath,
					line: 1,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool: "lsp",
					rule: "warn-rule",
				},
			],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.hasFinalSnapshot).toBe(true);
		runtime.blockers.clearInlineBlockers(fillerPath, runtime.nextWriteIndex());
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.hasFinalSnapshot).toBe(true);
		expect(summaryOf(filePath)?.diagnostics.map((d) => d.message)).toEqual([
			"the warning",
		]);
	});
});

describe("round 5 (CodeRabbit F4 threads on the r4 head)", () => {
	it("D-r6s: a live finding on another file does not clear the edited file's reason when the edited file went stale", async () => {
		// F7: the producer shape a real multi-file settle has — helm-lint
		// cites the template its lint location names, not the edited file
		// (the lsp runner always assigns the edited file's path).
		const filePath = path.join(cwd, "templates", "deployment.yaml");
		const otherPath = path.join(cwd, "templates", "service.yaml");
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, "apiVersion: apps/v1\n");
		fs.writeFileSync(otherPath, "apiVersion: v1\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "helm-lint", {
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				{
					id: "helm-lint-warning",
					message: "finding on other file",
					filePath: otherPath,
					line: 1,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool: "helm-lint",
					rule: "warning",
				},
			],
		});
		const future = new Date(Date.now() + 60_000);
		fs.utimesSync(filePath, future, future);
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBe(IN_FLIGHT_REASON);
		expect(drainTurnEndText()).toContain("finding on other file");
	});

	it("D-r6y: a fault skip names its fault in the widget reason and the turn-end note", async () => {
		const filePath = path.join(cwd, "fixture.py");
		fs.writeFileSync(filePath, "x = 1\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "pyright", faultSkip("did-not-run"));
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toContain("did not run");
		expect(drainTurnEndText()).toContain("did not run");
	});

	it("D-r65: a silent (unconfirmed, not deferred) server is not called deferred in the widget reason", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			answeredServerIds: ["typescript"],
			unconfirmedServerIds: ["opengrep"],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const reason = summaryOf(filePath)?.uncheckedReason ?? "";
		expect(reason).toContain("opengrep");
		expect(reason).toContain("silent");
		expect(reason).not.toContain("deferred");
	});

	it("D-r6-: the owed primary's no-files-matched verdict skip replaces the in-flight reason", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "lsp", {
			status: "skipped",
			diagnostics: [],
			semantic: "none",
			skipReason: "no-files-matched",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const reason = summaryOf(filePath)?.uncheckedReason ?? "";
		expect(reason).not.toBe(IN_FLIGHT_REASON);
		expect(reason).toContain("no file matched");
	});

	it("D-r7I: an incomplete settle keeps the unchecked notice in the summary and the rendered widget", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			answeredServerIds: ["typescript"],
			unconfirmedServerIds: ["opengrep"],
			deferredServerIds: ["opengrep"],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.hasFinalSnapshot).toBe(false);
		expect(getWidgetSummary().uncheckedCount).toBe(1);
		const frame = renderWidget(100, { fg: (_: string, s: string) => s }).join(
			"\n",
		);
		expect(frame).toContain("opengrep");
	});

	it("D-r7L: an identical finding from an answered server does not consume an unconfirmed server's row", async () => {
		// F8: the shape the lsp runner emits — blocking findings as `failed`
		// + `blocking_diagnostics`, a confirmed primary (typescript), one
		// silent auxiliary (opengrep) holding the preserved row, and one
		// reporting auxiliary (eslint) with the matching blocker.
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "shared finding",
					line: 1,
					column: 1,
					rule: "r1",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "opengrep",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "lsp", {
			status: "failed",
			failureKind: "blocking_diagnostics",
			semantic: "blocking",
			diagnostics: [
				{
					id: "lsp:r1",
					message: "shared finding",
					filePath,
					line: 1,
					column: 1,
					severity: "error",
					semantic: "blocking",
					tool: "lsp",
					rule: "r1",
					serverId: "eslint",
				},
			],
			answeredServerIds: ["typescript", "eslint"],
			unconfirmedServerIds: ["opengrep"],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const servers = summaryOf(filePath)?.diagnostics.map((d) => d.serverId);
		expect(servers).toContain("opengrep");
		expect(servers).toContain("eslint");
	});

	it("D-r7T: a re-reported promoted warning stays one blocking row in the widget", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "let alpha = 1;\n");
		const bytes = fs.readFileSync(filePath);
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "promoted warning",
					line: 1,
					column: 1,
					rule: "prefer-const",
					tool: "eslint",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		const promoted = {
			id: "eslint:prefer-const:1",
			message: "promoted warning",
			filePath,
			line: 1,
			column: 1,
			severity: "error" as const,
			semantic: "blocking" as const,
			tool: "eslint",
			rule: "prefer-const",
			promotionNote: WARNINGS_AS_ERRORS_PROMOTION_NOTE,
		};
		recordDeferredRunnerBlockers(
			runtime,
			{
				filePath,
				cwd,
				projectRoot: cwd,
				runnerId: "eslint",
				markedAtMs: Date.now() - 1000,
				result: { status: "succeeded", diagnostics: [], semantic: "none" },
			} as never,
			[promoted],
			bytes,
		);
		deferSettled(filePath, "eslint", {
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				{
					id: "eslint:prefer-const:1",
					message: "promoted warning",
					filePath,
					line: 1,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool: "eslint",
					rule: "prefer-const",
				},
			],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.blocking).toBe(1);
		expect(s?.diagnostics).toHaveLength(1);
	});

	it("D-r7b: a failed re-check clears recheckRunning but keeps unconfirmedBy on the preserved row", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		// F12: queue the re-check unresolved BEFORE seeding, so the stored
		// row carries the flag from the queue owner's answer (the raw row
		// carries no copy) and the strip under test happens at settle.
		let settleRecheck!: (result: RunnerResult) => void;
		deferRunnerFindings({
			filePath,
			cwd,
			projectRoot: cwd,
			runnerId: "lsp",
			markedAtMs: Date.now(),
			promise: new Promise<RunnerResult>((resolve) => {
				settleRecheck = resolve;
			}),
		});
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "type error stands",
					line: 1,
					rule: "ts2304",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "typescript",
					unconfirmedBy: "typescript",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		expect(summaryOf(filePath)?.diagnostics[0]?.recheckRunning).toBe(true);
		settleRecheck({
			status: "failed",
			diagnostics: [],
			semantic: "none",
			failureKind: "timeout",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const row = summaryOf(filePath)?.diagnostics[0];
		expect(row?.message).toBe("type error stands");
		expect(row?.recheckRunning).toBeUndefined();
		expect(row?.unconfirmedBy).toBe("typescript");
	});
});

describe("round 6 (Qwen verify F5-F10 on df842b1ef5)", () => {
	it("F9: a deleted file's clean settle publishes no clean record and stamps no runner", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
		});
		fs.unlinkSync(filePath);
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(summaryOf(filePath)?.uncheckedReason).toBe(IN_FLIGHT_REASON);
		const persisted = exportWidgetState().files.find(
			(f) => f.filePath === filePath,
		);
		expect(persisted?.runners.map(([id]) => id)).not.toContain("lsp");
	});

	it("F6: a verdict settle preserving a silent server's row clears recheckRunning from the queue", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		// F12: same queue-first shape as D-r7b — the flag is present after
		// seeding (stamped from the queue, no raw copy) and cleared at settle.
		let settleRecheck!: (result: RunnerResult) => void;
		deferRunnerFindings({
			filePath,
			cwd,
			projectRoot: cwd,
			runnerId: "lsp",
			markedAtMs: Date.now(),
			promise: new Promise<RunnerResult>((resolve) => {
				settleRecheck = resolve;
			}),
		});
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "type error stands",
					line: 1,
					column: 1,
					rule: "ts2304",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "typescript",
					unconfirmedBy: "typescript",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		expect(summaryOf(filePath)?.diagnostics[0]?.recheckRunning).toBe(true);
		settleRecheck({
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			answeredServerIds: ["eslint"],
			unconfirmedServerIds: ["typescript"],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const row = summaryOf(filePath)?.diagnostics[0];
		expect(row?.message).toBe("type error stands");
		expect(row?.recheckRunning).toBeUndefined();
		expect(row?.unconfirmedBy).toBe("typescript");
	});

	it("F6-queue: a verdict settle keeps recheckRunning while the queue still holds the re-check", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "type error stands",
					line: 1,
					column: 1,
					rule: "ts2304",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "typescript",
					unconfirmedBy: "typescript",
					recheckRunning: true,
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		deferSettled(filePath, "lsp", {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			answeredServerIds: ["eslint"],
			unconfirmedServerIds: ["typescript"],
		});
		// A second, still-running re-check for the same file and runner: the
		// queue owns the answer, so the preserved row keeps its flag.
		let settleRecheck!: (result: RunnerResult) => void;
		deferRunnerFindings({
			filePath,
			cwd,
			projectRoot: cwd,
			runnerId: "lsp",
			markedAtMs: Date.now(),
			promise: new Promise<RunnerResult>((resolve) => {
				settleRecheck = resolve;
			}),
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const row = summaryOf(filePath)?.diagnostics[0];
		expect(row?.message).toBe("type error stands");
		expect(row?.recheckRunning).toBe(true);
		expect(row?.unconfirmedBy).toBe("typescript");
		settleRecheck({ status: "succeeded", diagnostics: [], semantic: "none" });
		await settle();
	});

	it("F14: a no-verdict settle keeps an answered server's row it still reports out of edit scope", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(
			filePath,
			Array.from({ length: 10 }, (_, i) => `const v${i} = ${i};`).join("\n") +
				"\n",
		);
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "still observed blocker",
					line: 10,
					rule: "sg1",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "ast-grep",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		// Reviewer probe shape through the real seam: no-verdict settle,
		// answered server is ast-grep, same finding still reported out of
		// edit scope — the row must survive as the usable-verdict tail keeps it.
		recordDeferredRunnerOutcome(filePath, "lsp", [], undefined, "keep", {
			replaceRunnerRows: false,
			answeredServerIds: ["ast-grep"],
			outOfEditScope: [
				{
					id: "lsp:sg1",
					message: "still observed blocker",
					filePath,
					line: 10,
					column: 1,
					severity: "error",
					semantic: "blocking",
					tool: "lsp",
					rule: "sg1",
					serverId: "ast-grep",
				} as never,
			],
		});
		const messages = summaryOf(filePath)?.diagnostics.map((d) => d.message);
		expect(messages).toEqual(["still observed blocker"]);
	});

	it("F5: a promoted warning that moved lines stays one blocking row at the observed line", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "let alpha = 1;\nlet beta = 2;\n");
		const bytes = fs.readFileSync(filePath);
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "promoted warning",
					line: 1,
					column: 1,
					rule: "prefer-const",
					tool: "eslint",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		const promoted = {
			id: "eslint:prefer-const:1",
			message: "promoted warning",
			filePath,
			line: 1,
			column: 1,
			positionStale: true as const,
			severity: "error" as const,
			semantic: "blocking" as const,
			tool: "eslint",
			rule: "prefer-const",
			promotionNote: WARNINGS_AS_ERRORS_PROMOTION_NOTE,
		};
		recordDeferredRunnerBlockers(
			runtime,
			{
				filePath,
				cwd,
				projectRoot: cwd,
				runnerId: "eslint",
				markedAtMs: Date.now() - 1000,
				result: { status: "succeeded", diagnostics: [], semantic: "none" },
			} as never,
			[promoted],
			bytes,
		);
		deferSettled(filePath, "eslint", {
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				{
					id: "eslint:prefer-const:2",
					message: "promoted warning",
					filePath,
					line: 2,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool: "eslint",
					rule: "prefer-const",
				},
			],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.blocking).toBe(1);
		expect(s?.diagnostics).toHaveLength(1);
		expect(s?.diagnostics[0]?.line).toBe(2);
	});

	it("F10: a no-verdict deferred settle names the deferred server without finalising the snapshot", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		recordDiagnostics(filePath, [], undefined, undefined, {
			reason: IN_FLIGHT_REASON,
		});
		deferSettled(filePath, "lsp", {
			status: "deferred",
			diagnostics: [],
			semantic: "none",
			unconfirmedServerIds: ["opengrep"],
			deferredServerIds: ["opengrep"],
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const s = summaryOf(filePath);
		expect(s?.uncheckedReason).toContain("opengrep");
		expect(s?.uncheckedReason).toContain("deferred");
		expect(s?.hasFinalSnapshot).toBe(false);
	});
});
