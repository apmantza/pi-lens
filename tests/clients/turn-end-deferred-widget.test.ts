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
import {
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
	recordDiagnostics,
} from "../../clients/widget-state.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";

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
	return getFileDiagnosticSummaries().find((s) => s.filePath === filePath);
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
		registry.register({
			id: "lsp",
			appliesTo: ["jsts"],
			priority: 1,
			run: () => new Promise<RunnerResult>((resolve) => (settleRun = resolve)),
		});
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
		expect(drainTurnEndText()).toContain("Late runner diagnostics");
	});

	it("a skipped settle keeps an unchecked reason naming the cause", async () => {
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
		deferSettled(filePath, "opengrep", {
			status: "skipped",
			diagnostics: [],
			semantic: "none",
			skipReason: "not-installed",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const summary = summaryOf(filePath);
		expect(summary?.uncheckedReason).toBeDefined();
		expect(summary?.uncheckedReason).toContain("opengrep");
		expect(summary?.uncheckedReason).toContain("not installed");
		expect(summary?.uncheckedReason).not.toBe(DEFERRED_REASON);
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
		runtime.recordInlineBlockers(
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
		runtime.clearInlineBlockers(fillerPath, runtime.nextWriteIndex());
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		expect(
			summaryOf(filePath)
				?.diagnostics.map((d) => d.message)
				.sort(),
		).toEqual(["the blocker", "the warning"]);
	});
});
