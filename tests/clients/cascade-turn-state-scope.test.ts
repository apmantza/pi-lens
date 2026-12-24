/**
 * #6296: cascade runs and pending computes live on a per-session turn-state
 * cell (`clients/session-scope.ts` scope cells), so a turn end drains its own
 * session's work only. The defect: a secondary (subagent) turn end drained and
 * rendered the primary's cascade runs and settled the primary's pending
 * computes; the primary's next turn end saw neither.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../support/trusted-project.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { buildResolvedFoundCascadeRun } from "../../clients/cascade-format.js";
import {
	_getOutstandingCascadeTouchesForTests,
	_resetCascadeTierReconcileRegistrationForTests,
	_resetOutstandingCascadeTouchesForTests,
	recordOutstandingCascadeTouch,
	registerCascadeTierReconcileTask,
} from "../../clients/lsp/cascade-tier.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import {
	_resetBuiltinQuietWindowRegistrationForTests,
	_resetQuietWindowEnabledForTests,
	_resetQuietWindowTasksForTests,
	registerBuiltinQuietWindowTasks,
	runQuietWindow,
} from "../../clients/quiet-window.js";
import type { CascadeResult, CascadeRun } from "../../clients/cascade-types.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import {
	cascadeCellFor,
	RuntimeCoordinator,
} from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import {
	beginScope,
	bindSessionId,
	retireScope,
	unbindScope,
	type SessionScope,
} from "../../clients/session-scope.js";
import { gatedPromise } from "../support/fault-injection.js";
import { setupTestEnvironment } from "./test-utils.js";

const EMPTY_KNIP = {
	success: true,
	issues: [],
	unusedExports: [],
	unusedFiles: [],
	unusedDeps: [],
	unlistedDeps: [],
	summary: "skipped",
};

function diagnostic(filePath: string, message: string): Diagnostic {
	return {
		id: `lsp:test:${message}`,
		message,
		filePath,
		line: 1,
		column: 1,
		severity: "error",
		semantic: "blocking",
		tool: "lsp",
		rule: "cascade:test",
	};
}

function cascadeResult(
	primary: string,
	neighbor: string,
	message: string,
): CascadeResult {
	const neighborBase = path.basename(neighbor);
	return {
		filePath: primary,
		impact: {
			filePath: primary,
			changedSymbols: [],
			directImporters: [neighbor],
			directCallers: [],
			neighborFiles: [neighbor],
			riskFlags: [],
		},
		neighbors: [
			{
				filePath: neighbor,
				reason: "imports",
				diagnostics: [diagnostic(neighbor, message)],
				lspTouched: false,
			},
		],
		formatted: `Cascade errors in 1 dependent file\n${neighborBase}: ${message}`,
	};
}

function runFor(dir: string, name: string, message: string): CascadeRun {
	const primary = path.join(dir, `${name}.ts`);
	const neighbor = path.join(dir, `${name}-dep.ts`);
	fs.writeFileSync(primary, "export const primary = 1;\n");
	fs.writeFileSync(neighbor, "import { primary } from './primary';\n");
	return {
		filePath: primary,
		result: cascadeResult(primary, neighbor, message),
		neighborCount: 1,
		diagnosticCount: 1,
	};
}

describe("#6296 cascade turn state belongs to its session scope", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let runtime: RuntimeCoordinator;
	let cacheManager: CacheManager;
	let secondary: SessionScope;

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-6296-");
		resetDegradationLedger();
		_resetQuietWindowTasksForTests();
		_resetBuiltinQuietWindowRegistrationForTests();
		_resetQuietWindowEnabledForTests();
		_resetCascadeTierReconcileRegistrationForTests();
		_resetOutstandingCascadeTouchesForTests();
		runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		cacheManager = new CacheManager(false);
		secondary = beginScope({ role: "secondary" });
		bindSessionId(secondary, "secondary-session");
	});

	afterEach(() => {
		retireScope(secondary, "test");
		env.cleanup();
	});

	async function endTurn(
		role: "primary" | "secondary" | "unscoped",
		scope?: SessionScope,
		midTurn?: () => void,
	): Promise<string> {
		await handleTurnEnd({
			ctxCwd: env.tmpDir,
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager,
			knipClient: {
				ensureAvailable: async () => false,
				analyze: async () => {
					midTurn?.();
					return EMPTY_KNIP;
				},
			},
			deadCodeClients: [],
			depChecker: { ensureAvailable: async () => false },
			testRunnerClient: { getTestRunTarget: () => null },
			resetLSPService: () => {},
			resetFormatService: () => {},
			sessionId:
				role === "primary"
					? "primary-session"
					: role === "secondary"
						? "secondary-session"
						: "mcp-session",
			...(role === "secondary" && {
				sessionScope: scope ?? secondary,
			}),
		} as any);
		return (
			consumeTurnEndFindings(
				cacheManager,
				env.tmpDir,
				runtime,
				role === "primary"
					? "primary-session"
					: role === "secondary"
						? "secondary-session"
						: undefined,
			)?.messages?.[0]?.content ?? ""
		);
	}

	it("delivers the primary's cascade run only to the primary's turn end", async () => {
		const run = runFor(env.tmpDir, "primary", "primary cascade error");
		runtime.appendCascadeRun(run, runtime.sessionScope);

		const secondaryContent = await endTurn("secondary");
		expect(secondaryContent).not.toContain("primary cascade error");

		const primaryContent = await endTurn("primary");
		expect(primaryContent).toContain("primary cascade error");
	});

	it("settles and delivers the primary's pending compute only to the primary's turn end", async () => {
		const run = runFor(env.tmpDir, "pending", "primary pending error");
		runtime.appendCascadePromise(
			Promise.resolve(run),
			runtime.captureSessionGeneration(),
			run.filePath,
		);

		const secondaryContent = await endTurn("secondary");
		expect(secondaryContent).not.toContain("primary pending error");

		const touched = path.join(env.tmpDir, "pending-touched.ts");
		fs.writeFileSync(touched, "export const pending = 1;\n");
		runtime.bumpFileSeq(touched);
		cacheManager.addModifiedRange(
			touched,
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"primary-session",
		);
		const primaryContent = await endTurn("primary");
		expect(primaryContent).toContain("primary pending error");
	});

	it("settles and delivers a secondary's own pending compute only to that secondary", async () => {
		const run = runFor(env.tmpDir, "sub", "secondary pending error");
		runtime.appendCascadePromise(
			Promise.resolve(run),
			runtime.captureSessionGeneration(),
			run.filePath,
			"session",
			secondary,
		);

		const primaryContent = await endTurn("primary");
		expect(primaryContent).not.toContain("secondary pending error");

		const secondaryContent = await endTurn("secondary");
		expect(secondaryContent).toContain("secondary pending error");
	});

	it("keeps another live secondary's run out of a secondary turn end", async () => {
		const other = beginScope({ role: "secondary" });
		bindSessionId(other, "other-secondary-session");
		const own = runFor(env.tmpDir, "own", "own secondary error");
		const foreign = runFor(env.tmpDir, "foreign", "other secondary error");
		runtime.appendCascadeRun(own, secondary);
		runtime.appendCascadeRun(foreign, other);

		const secondaryContent = await endTurn("secondary");
		expect(secondaryContent).toContain("own secondary error");
		expect(secondaryContent).not.toContain("other secondary error");

		await handleTurnEnd({
			ctxCwd: env.tmpDir,
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager,
			knipClient: {
				ensureAvailable: async () => false,
				analyze: async () => EMPTY_KNIP,
			},
			deadCodeClients: [],
			depChecker: { ensureAvailable: async () => false },
			testRunnerClient: { getTestRunTarget: () => null },
			resetLSPService: () => {},
			resetFormatService: () => {},
			sessionId: "other-secondary-session",
			sessionScope: other,
		} as any);
		const otherContent =
			consumeTurnEndFindings(
				cacheManager,
				env.tmpDir,
				runtime,
				"other-secondary-session",
			)?.messages?.[0]?.content ?? "";
		expect(otherContent).toContain("other secondary error");
		retireScope(other, "shutdown");
	});

	it("lets an unscoped (MCP) turn end take the coordinator's state and not a live secondary's", async () => {
		const own = runFor(env.tmpDir, "coordinator", "coordinator error");
		const sub = runFor(env.tmpDir, "live-sub", "live secondary error");
		runtime.appendCascadeRun(own, runtime.sessionScope);
		runtime.appendCascadeRun(sub, secondary);

		const unscopedContent = await endTurn("unscoped");
		expect(unscopedContent).toContain("coordinator error");
		expect(unscopedContent).not.toContain("live secondary error");

		const secondaryContent = await endTurn("secondary");
		expect(secondaryContent).toContain("live secondary error");
		expect(secondaryContent).not.toContain("coordinator error");
	});

	it("drops the coordinator's runs and pending computes on resetForSession", async () => {
		const run = runFor(env.tmpDir, "reset-run", "reset run error");
		const pending = runFor(env.tmpDir, "reset-pending", "reset pending error");
		runtime.appendCascadeRun(run, runtime.sessionScope);
		runtime.appendCascadePromise(
			Promise.resolve(pending),
			runtime.captureSessionGeneration(),
			pending.filePath,
		);

		runtime.resetForSession();

		expect(runtime.consumeCascadeRuns()).toEqual([]);
		expect(await runtime.settleCascadeRuns(0)).toEqual({
			settled: 0,
			timedOut: 0,
		});
		const content = await endTurn("primary");
		expect(content).not.toContain("reset run error");
		expect(content).not.toContain("reset pending error");
	});

	it("drops a secondary's runs and pending computes on retireScope", async () => {
		const run = runFor(env.tmpDir, "retire-run", "retired run error");
		const pending = runFor(
			env.tmpDir,
			"retire-pending",
			"retired pending error",
		);
		runtime.appendCascadeRun(run, secondary);
		runtime.appendCascadePromise(
			Promise.resolve(pending),
			runtime.captureSessionGeneration(),
			pending.filePath,
			"session",
			secondary,
		);

		retireScope(secondary, "shutdown");

		expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
		expect(await runtime.settleCascadeRuns(0, {}, secondary)).toEqual({
			settled: 0,
			timedOut: 0,
		});
		const primaryContent = await endTurn("primary");
		expect(primaryContent).not.toContain("retired run error");
		expect(primaryContent).not.toContain("retired pending error");
	});

	it("drops a secondary's runs and pending computes on forgetTurnSession", async () => {
		const run = runFor(env.tmpDir, "forget-run", "forgotten run error");
		const pending = runFor(
			env.tmpDir,
			"forget-pending",
			"forgotten pending error",
		);
		runtime.appendCascadeRun(run, secondary);
		runtime.appendCascadePromise(
			Promise.resolve(pending),
			runtime.captureSessionGeneration(),
			pending.filePath,
			"session",
			secondary,
		);

		runtime.forgetTurnSession("secondary-session");

		expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
		expect(await runtime.settleCascadeRuns(0, {}, secondary)).toEqual({
			settled: 0,
			timedOut: 0,
		});
	});

	it("clears the departing primary's cascade cell on forgetTurnSession while a secondary stays live (#6296 r7 row 24)", async () => {
		runtime.beginTurn();
		const run = runFor(env.tmpDir, "departing-primary", "departing primary");
		const pending = runFor(
			env.tmpDir,
			"departing-primary-pending",
			"departing primary pending",
		);
		runtime.appendCascadeRun(run, runtime.sessionScope);
		runtime.appendCascadePromise(
			Promise.resolve(pending),
			runtime.captureSessionGeneration(),
			pending.filePath,
			"session",
			runtime.sessionScope,
		);
		const secondaryRun = runFor(env.tmpDir, "live-secondary", "live secondary");
		runtime.appendCascadeRun(secondaryRun, secondary);
		const primaryHold = runtime.sessionScope.capture();

		runtime.forgetTurnSession(runtime.telemetrySessionId);
		unbindScope(runtime.sessionScope);

		expect(runtime.sessionScope.isLive()).toBe(true);
		expect(primaryHold.isCurrent()).toBe(true);
		expect(runtime.consumeCascadeRuns(runtime.sessionScope)).toEqual([]);
		expect(
			await runtime.settleCascadeRuns(0, {}, runtime.sessionScope),
		).toEqual({
			settled: 0,
			timedOut: 0,
		});
		expect(
			runtime.consumeCascadeRuns(secondary).map((r) => r.filePath),
		).toEqual([secondaryRun.filePath]);
		retireScope(runtime.sessionScope, "test");
	});

	it("fails an ownerless append closed to the coordinator scope and records it once", async () => {
		const direct = runFor(env.tmpDir, "ownerless", "ownerless run error");
		const promised = runFor(
			env.tmpDir,
			"ownerless-pending",
			"ownerless pending error",
		);
		// No owner: the run fails closed to the coordinator's turn state.
		runtime.appendCascadeRun(direct);
		const bareHandle = {
			generation: 1,
			isCurrent: () => true,
			guardedWrite: <T>(_subject: string, write: () => T): T => write(),
		};
		runtime.appendCascadePromise(
			Promise.resolve(promised),
			bareHandle,
			promised.filePath,
		);
		runtime.appendCascadeRun(runFor(env.tmpDir, "ownerless-2", "second"));

		const secondaryContent = await endTurn("secondary");
		expect(secondaryContent).not.toContain("ownerless run error");
		expect(secondaryContent).not.toContain("ownerless pending error");

		const primaryContent = await endTurn("primary");
		expect(primaryContent).toContain("ownerless run error");
		expect(primaryContent).toContain("ownerless pending error");

		const groups = getDegradationSummary().filter(
			(group) => group.kind === "cascade-owner-unresolved",
		);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.count).toBe(1);
		expect(groups[0]?.latestReasons.map((reason) => reason.subject)).toEqual([
			"runtime-coordinator",
		]);
	});

	it("reconciles a secondary touch's answered turn_end peek into that secondary, not the primary (F1/F4)", async () => {
		const neighbor = path.join(env.tmpDir, "peek-neighbor.ts");
		fs.writeFileSync(neighbor, "export const n = 1;\n");
		registerCascadeTierReconcileTask(
			() => ({ getWarmClientForFile: async () => undefined }) as any,
			{
				onResolvedFound: (found) => {
					const run = buildResolvedFoundCascadeRun(env.tmpDir, found);
					if (run) runtime.appendCascadeRun(run, found.owner);
				},
			},
		);
		const touchedAt = Date.now() - 100;
		const client = {
			serverId: "typescript",
			getAllDiagnostics: () =>
				new Map([
					[
						normalizeMapKey(neighbor),
						{
							ts: touchedAt + 50,
							diags: [
								{
									severity: 1,
									message: "secondary peek error",
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 1 },
									},
								},
							],
						},
					],
				]),
		};
		recordOutstandingCascadeTouch({
			filePath: neighbor,
			serverId: "typescript",
			touchedAt,
			client: new WeakRef(client),
			owner: secondary,
		} as any);

		const secondaryContent = await endTurn("secondary");
		expect(secondaryContent).toContain("secondary peek error");
		const primaryContent = await endTurn("primary");
		expect(primaryContent).not.toContain("secondary peek error");
	});

	it("reconciles a secondary touch's answered quiet window into that secondary, not the primary (F1)", async () => {
		const neighbor = path.join(env.tmpDir, "quiet-neighbor.ts");
		fs.writeFileSync(neighbor, "export const n = 2;\n");
		registerBuiltinQuietWindowTasks(() => runtime);
		const touchedAt = Date.now() - 100;
		const warm = {
			getWarmClientForFile: async () => ({
				client: {
					serverId: "typescript",
					getAllDiagnostics: () =>
						new Map([
							[
								normalizeMapKey(neighbor),
								{
									ts: touchedAt + 50,
									diags: [
										{
											severity: 1,
											message: "secondary quiet error",
											range: {
												start: { line: 0, character: 0 },
												end: { line: 0, character: 1 },
											},
										},
									],
								},
							],
						]),
				},
			}),
		};
		registerCascadeTierReconcileTask(() => warm as any, {
			onResolvedFound: (found) => {
				const run = buildResolvedFoundCascadeRun(env.tmpDir, found);
				if (run) runtime.appendCascadeRun(run, found.owner);
			},
		});
		recordOutstandingCascadeTouch({
			filePath: neighbor,
			serverId: "typescript",
			touchedAt,
			owner: secondary,
		} as any);

		await runQuietWindow({
			runtime,
			dbg: () => {},
			sessionId: "secondary-session",
		});
		const secondaryContent = await endTurn("secondary");
		expect(secondaryContent).toContain("secondary quiet error");
		const primaryContent = await endTurn("primary");
		expect(primaryContent).not.toContain("secondary quiet error");
	});

	it("keeps both owners' claims when two scopes touch the same neighbour path (#6296 r4 F1)", async () => {
		const neighbor = path.join(env.tmpDir, "shared-neighbor.ts");
		fs.writeFileSync(neighbor, "export const shared = 1;\n");
		const touchedAt = Date.now() - 100;
		const client = {
			serverId: "typescript",
			getAllDiagnostics: () =>
				new Map([
					[
						normalizeMapKey(neighbor),
						{
							ts: touchedAt + 50,
							diags: [
								{
									severity: 1,
									message: "shared neighbor error",
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 1 },
									},
								},
							],
						},
					],
				]),
		};
		registerCascadeTierReconcileTask(
			() =>
				({
					getWarmClientForFile: async () => ({ client }),
				}) as any,
			{
				onResolvedFound: (found) => {
					const run = buildResolvedFoundCascadeRun(env.tmpDir, found);
					if (run && found.owner && found.ownerCell)
						runtime.appendCascadeRun(run, {
							scope: found.owner,
							cell: found.ownerCell,
						});
					else if (run) runtime.appendCascadeRun(run, found.owner);
				},
			},
		);
		for (const owner of [runtime.sessionScope, secondary]) {
			recordOutstandingCascadeTouch({
				filePath: neighbor,
				serverId: "typescript",
				touchedAt,
				client: new WeakRef(client),
				owner,
			} as any);
		}
		expect(_getOutstandingCascadeTouchesForTests()).toHaveLength(2);
		await runQuietWindow({
			runtime,
			dbg: () => {},
			sessionId: "primary-session",
		});
		expect(
			runtime.consumeCascadeRuns(runtime.sessionScope).map((r) => r.filePath),
		).toEqual([neighbor]);
		expect(
			runtime.consumeCascadeRuns(secondary).map((r) => r.filePath),
		).toEqual([neighbor]);
		retireScope(runtime.sessionScope, "test");
	});

	it("drops an active settle's run when clearCascadeState swaps its owner cell (#6296)", async () => {
		const run = runFor(env.tmpDir, "cleared-settle", "cleared settle error");
		const gate = gatedPromise<CascadeRun>();
		runtime.appendCascadePromise(
			gate.promise,
			runtime.captureSessionGeneration(),
			run.filePath,
			"session",
			secondary.capture(),
		);
		const settling = runtime.settleCascadeRuns(
			1_000,
			{ generation: secondary.capture() },
			secondary,
		);
		runtime.clearCascadeState(secondary);
		gate.resolve(run);
		expect(await settling).toEqual({ settled: 1, timedOut: 0 });
		expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
		const stale = getDegradationSummary().find(
			(group) => group.kind === "cascade-cell-stale",
		);
		expect(stale?.latestReasons.map((reason) => reason.subject)).toContain(
			`${secondary.scopeId}:settle run`,
		);
	});

	it("drops an outstanding touch recorded with a cleared owner's stale cell (#6296)", () => {
		const staleCell = cascadeCellFor(secondary, true);
		runtime.clearCascadeState(secondary);
		recordOutstandingCascadeTouch({
			filePath: path.join(env.tmpDir, "stale-touch.ts"),
			serverId: "typescript",
			touchedAt: Date.now() - 10,
			owner: secondary,
			ownerCell: staleCell,
		} as any);
		expect(_getOutstandingCascadeTouchesForTests()).toEqual([]);
		const stale = getDegradationSummary().find(
			(group) => group.kind === "cascade-cell-stale",
		);
		expect(stale?.latestReasons.map((reason) => reason.subject)).toContain(
			`${secondary.scopeId}:outstanding touch`,
		);
	});

	it("drops a cleared owner's outstanding touch at reconcile delivery (#6296)", async () => {
		const neighbor = path.join(env.tmpDir, "cleared-neighbor.ts");
		fs.writeFileSync(neighbor, "export const c = 1;\n");
		const touchedAt = Date.now() - 100;
		const warm = {
			getWarmClientForFile: async () => ({
				client: {
					serverId: "typescript",
					getAllDiagnostics: () =>
						new Map([
							[
								normalizeMapKey(neighbor),
								{
									ts: touchedAt + 50,
									diags: [
										{
											severity: 1,
											message: "cleared neighbor error",
											range: {
												start: { line: 0, character: 0 },
												end: { line: 0, character: 1 },
											},
										},
									],
								},
							],
						]),
				},
			}),
		};
		registerCascadeTierReconcileTask(() => warm as any, {
			onResolvedFound: (found) => {
				const run = buildResolvedFoundCascadeRun(env.tmpDir, found);
				if (run) runtime.appendCascadeRun(run, found.owner);
			},
		});
		recordOutstandingCascadeTouch({
			filePath: neighbor,
			serverId: "typescript",
			touchedAt,
			owner: secondary,
		} as any);
		runtime.clearCascadeState(secondary);
		await runQuietWindow({
			runtime,
			dbg: () => {},
			sessionId: "secondary-session",
		});
		expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
		expect(runtime.consumeCascadeRuns(runtime.sessionScope)).toEqual([]);
		const stale = getDegradationSummary().find(
			(group) => group.kind === "cascade-cell-stale",
		);
		expect(stale?.latestReasons.map((reason) => reason.subject)).toContain(
			`${secondary.scopeId}:reconcile delivery`,
		);
	});

	it("clearCascadeState drops pending computes so a cleared scope cannot settle them (#6296 r4 F4)", async () => {
		const run = runFor(env.tmpDir, "cleared-pending", "cleared pending error");
		runtime.appendCascadePromise(
			Promise.resolve(run),
			runtime.captureSessionGeneration(),
			run.filePath,
			"session",
			secondary,
		);
		runtime.appendCascadeRun(run, secondary);
		runtime.clearCascadeState(secondary);
		expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
		expect(await runtime.settleCascadeRuns(100, {}, secondary)).toEqual({
			settled: 0,
			timedOut: 0,
		});
	});

	it("quiet window settles a live secondary's pending computes (F5)", async () => {
		registerBuiltinQuietWindowTasks(() => runtime);
		const run = runFor(
			env.tmpDir,
			"quiet-settle",
			"quiet secondary pending error",
		);
		runtime.appendCascadePromise(
			Promise.resolve(run),
			runtime.captureSessionGeneration(),
			run.filePath,
			"session",
			secondary,
		);
		await runQuietWindow({
			runtime,
			dbg: () => {},
			sessionId: "secondary-session",
		});
		const settled = runtime.consumeCascadeRuns(secondary);
		expect(settled.map((r) => r.filePath)).toEqual([run.filePath]);
	});

	it("quiet window settles a live scope unbound from its session key (F5/F3)", async () => {
		registerBuiltinQuietWindowTasks(() => runtime);
		const run = runFor(env.tmpDir, "unbound-settle", "unbound pending error");
		runtime.appendCascadePromise(
			Promise.resolve(run),
			runtime.captureSessionGeneration(),
			run.filePath,
			"session",
			secondary,
		);
		unbindScope(secondary);
		expect(secondary.isLive()).toBe(true);
		await runQuietWindow({ runtime, dbg: () => {} });
		expect(
			runtime.consumeCascadeRuns(secondary).map((r) => r.filePath),
		).toEqual([run.filePath]);
	});

	it("applies the beginTurn carry bound to a secondary's cell (F6)", async () => {
		const run = runFor(
			env.tmpDir,
			"secondary-carry",
			"carried secondary error",
		);
		runtime.appendCascadeRun({ ...run, carriedTurns: 1 }, secondary);
		runtime.beginTurn("secondary-session");
		expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
	});

	it("drops appends to a retired scope and records the retired subject (F2)", () => {
		const run = runFor(env.tmpDir, "retired-append", "retired append error");
		const pending = runFor(
			env.tmpDir,
			"retired-pending",
			"retired pending error",
		);
		retireScope(secondary, "shutdown");
		runtime.appendCascadeRun(run, secondary);
		runtime.appendCascadePromise(
			Promise.resolve(pending),
			runtime.captureSessionGeneration(),
			pending.filePath,
			"session",
			secondary,
		);
		expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
		const groups = getDegradationSummary().filter(
			(group) => group.kind === "cascade-owner-unresolved",
		);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.latestReasons.map((reason) => reason.subject)).toEqual([
			"runtime-coordinator:retired",
		]);
	});

	it("drops a pending re-park when the settle scope retires mid-await under the production fence (F2)", async () => {
		const never = gatedPromise<CascadeRun>().promise;
		runtime.appendCascadePromise(
			never,
			runtime.captureSessionGeneration(),
			path.join(env.tmpDir, "never.ts"),
			"session",
			secondary,
		);
		const settling = runtime.settleCascadeRuns(
			0,
			{ generation: secondary.capture() },
			secondary,
		);
		retireScope(secondary, "shutdown");
		expect(await settling).toEqual({ settled: 0, timedOut: 1 });
		expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
		const retired = getDegradationSummary().filter(
			(group) => group.kind === "cascade-owner-unresolved",
		);
		expect(retired).toHaveLength(1);
		expect(retired[0]?.latestReasons.map((reason) => reason.subject)).toEqual([
			"runtime-coordinator:retired",
		]);
	});

	it("clearCascadeState on a live scope swaps only its cascade cell, not its generation (#6296 r5 row 20)", async () => {
		const { planDeliveryHolds } =
			await import("../../clients/turn-end/delivery-holds.js");
		runtime.beginTurn("secondary-session");
		const hold = secondary.capture();
		runtime.appendCascadeRun(
			runFor(env.tmpDir, "row20", "row20 error"),
			secondary,
		);
		runtime.clearCascadeState(secondary);
		expect(secondary.isLive()).toBe(true);
		expect(hold.isCurrent()).toBe(true);
		expect(hold.guardedWrite("probe:after", () => "written")).toBe("written");
		expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
		let onHeldRan = false;
		planDeliveryHolds({
			holds: [
				{
					part: "B",
					onHeld: () => {
						onHeldRan = true;
					},
				},
			],
			parts: [
				{ raw: "A", text: "A".repeat(100) },
				{ raw: "B", text: "B".repeat(100) },
			],
			keptChars: 10,
			separatorLength: 2,
		}).settle({
			suppressed: false,
			isCurrentSession: () => hold.isCurrent(),
			onFault: () => {},
		});
		expect(onHeldRan).toBe(true);
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "generation-guard-stale-write",
			),
		).toEqual([]);
	});

	it("ownerless cascade writes capture the coordinator cell at dispatch, not a handle generation (#6296 r5 row 22)", async () => {
		const first = runFor(env.tmpDir, "row22-a", "row22 first");
		const second = runFor(env.tmpDir, "row22-b", "row22 second");
		const staleHandle = runtime.captureSessionGeneration();
		runtime.appendCascadeRun(first);
		runtime.clearCascadeState(runtime.sessionScope);
		runtime.appendCascadeRun(second);
		runtime.appendCascadePromise(
			Promise.resolve(second),
			staleHandle,
			second.filePath,
			"session",
		);
		await runtime.settleCascadeRuns(100);
		expect(runtime.consumeCascadeRuns()).toEqual([second, second]);
	});

	it("fences a secondary turn-end settle with the secondary's scope, not the coordinator's (F8)", async () => {
		const run = runFor(env.tmpDir, "fence-settle", "fence settle error");
		const seen: number[] = [];
		const origSettle = runtime.settleCascadeRuns.bind(runtime);
		runtime.settleCascadeRuns = ((...args: Parameters<typeof origSettle>) => {
			const generation = args[1]?.generation;
			if (generation)
				seen.push((generation as { scopeId?: number }).scopeId ?? 0);
			return origSettle(...args);
		}) as typeof runtime.settleCascadeRuns;
		runtime.appendCascadePromise(
			Promise.resolve(run),
			runtime.captureSessionGeneration(),
			run.filePath,
			"session",
			secondary,
		);
		const content = await endTurn("secondary");
		expect(content).toContain("fence settle error");
		expect(seen).toEqual([secondary.scopeId]);
	});

	it("fences a secondary turn-end consume with the secondary's scope across a primary reset (F8)", async () => {
		const run = runFor(env.tmpDir, "fence-consume", "fence consume error");
		runtime.appendCascadeRun(run, secondary);
		const origSettle = runtime.settleCascadeRuns.bind(runtime);
		runtime.settleCascadeRuns = (async (
			...args: Parameters<typeof origSettle>
		) => {
			const result = await origSettle(...args);
			runtime.resetForSession();
			return result;
		}) as typeof runtime.settleCascadeRuns;
		const content = await endTurn("secondary");
		expect(content).toContain("fence consume error");
	});

	it("restores a secondary's cut cascade run into its own cell when the primary resets mid-turn (#6296 r6 row 23)", async () => {
		// The secondary's own blocker fills its message so the cascade section
		// is cut and its hold pending; the primary then resets while the
		// secondary's scope and captured cell stay live.
		const filler = path.join(env.tmpDir, "filler.ts");
		fs.writeFileSync(filler, "export const filler = 1;\n");
		runtime.bumpFileSeq(filler);
		cacheManager.addModifiedRange(
			filler,
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"secondary-session",
		);
		const chars = 1000;
		const prefix = "Unresolved from this turn — filler.ts:\n";
		const header = "🔴 STOP — filler blocker";
		const lines: string[] = [];
		let remaining = chars - prefix.length - header.length;
		while (remaining > 1) {
			const n = Math.min(100, remaining - 1);
			lines.push("x".repeat(n));
			remaining -= n + 1;
		}
		const summary = [header, ...lines].join("\n");
		runtime.blockers.recordInlineBlockers(
			filler,
			summary,
			runtime.nextWriteIndex(),
			["eslint"],
			[1],
			undefined,
			undefined,
			undefined,
			undefined,
			"secondary-session",
		);
		const run = runFor(env.tmpDir, "held-secondary", "held secondary error");
		runtime.appendCascadeRun(run, secondary);
		let reset = false;
		const content = await endTurn("secondary", undefined, () => {
			runtime.resetForSession();
			reset = true;
		});
		expect(reset).toBe(true);
		expect(content).not.toContain("held secondary error");
		expect(
			runtime.consumeCascadeRuns(secondary).map((r) => r.filePath),
		).toEqual([run.filePath]);
	});
});
