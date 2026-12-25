// flake-shape: in-process-mock — the pipeline double returns the immediate/deferred autofix verdict this suite observes.
/**
 * #6296 slice 2: the per-turn collections on the coordinator's turn-state
 * cell belong to the session scope that owns them:
 * - `_writtenThisTurn` / `_autofixDemotedThisTurn`: a concurrent secondary's
 *   tool_result must not observe or demote the primary's write-to-edit state;
 * - `_reportedThisTurn`: a secondary's tool_result must not write into the
 *   primary's set;
 * - `_cutAdvisoryItems`: a secondary's turn-end parking must not evict the
 *   primary's parked lane, and the primary's reset must keep a live
 *   secondary's parked lane.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../support/trusted-project.js";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import {
	cascadeCellFor,
	RuntimeCoordinator,
} from "../../clients/runtime-coordinator.js";
import {
	flushDebouncedToolResults,
	handleToolResult,
} from "../../clients/runtime-tool-result.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import {
	beginScope,
	bindSessionId,
	retireScope,
	unbindScope,
	type SessionScope,
} from "../../clients/session-scope.js";
import { setupTestEnvironment } from "./test-utils.js";

vi.mock("../../clients/pipeline.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/pipeline.js")>();
	return { ...actual, runPipeline: vi.fn() };
});

const EMPTY_RESULT = {
	output: "",
	hasBlockers: false,
	isError: false,
	fileModified: false,
	checkedClean: false,
};

const EMPTY_KNIP = {
	success: true,
	issues: [] as Array<Record<string, unknown>>,
	unusedExports: [] as Array<Record<string, unknown>>,
	unusedFiles: [],
	unusedDeps: [],
	unlistedDeps: [],
	summary: "skipped",
};

const KNIP_EXPORT = {
	type: "export",
	name: "orphanFn",
	file: "edited.ts",
	line: 1,
};

type TurnStateOwnerArg = NonNullable<
	Parameters<RuntimeCoordinator["recordMutationToolReceipt"]>[2]
>;

describe("#6296 slice 2 turn state belongs to its session scope", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let runtime: RuntimeCoordinator;
	let cacheManager: CacheManager;
	let secondary: SessionScope;
	let contentSeq = 0;
	let previousDebounce: string | undefined;

	beforeEach(async () => {
		previousDebounce = process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS;
		process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS = "0";
		env = setupTestEnvironment("pi-lens-6296-s2-");
		resetDegradationLedger();
		runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "primary-session" });
		cacheManager = new CacheManager(false);
		secondary = beginScope({ role: "secondary" });
		bindSessionId(secondary, "secondary-session");
		const { runPipeline } = await import("../../clients/pipeline.js");
		vi.mocked(runPipeline).mockReset();
		vi.mocked(runPipeline).mockResolvedValue(EMPTY_RESULT);
	});

	afterEach(async () => {
		await flushDebouncedToolResults();
		if (previousDebounce === undefined)
			delete process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS;
		else process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS = previousDebounce;
		retireScope(secondary, "test");
		env.cleanup();
	});

	function newContent(): string {
		contentSeq += 1;
		return `export const v${contentSeq} = ${contentSeq};\n`;
	}

	async function toolResult(
		role: "primary" | "secondary",
		toolName: "write" | "edit",
		filePath: string,
	): Promise<void> {
		const content = newContent();
		fs.writeFileSync(filePath, content);
		const scope = role === "primary" ? runtime.sessionScope : secondary;
		await handleToolResult({
			event: {
				toolName,
				input:
					toolName === "write"
						? { path: filePath, content }
						: { path: filePath },
				content: [{ type: "text", text: "ok" }],
			},
			getFlag: (name: string) => name === "no-lsp" || name === "no-complexity",
			dbg: () => {},
			runtime,
			cacheManager,
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
			sessionId: role === "primary" ? "primary-session" : "secondary-session",
			advisoryScope: scope.capture(),
		} as unknown as Parameters<typeof handleToolResult>[0]);
	}

	async function autofixModes(): Promise<string[]> {
		const { runPipeline } = await import("../../clients/pipeline.js");
		return vi
			.mocked(runPipeline)
			.mock.calls.map((call) => call[0].autofixMode ?? "");
	}

	function touchSecondary(
		name: string,
		content = "export const s = 1;\n",
	): string {
		const file = path.join(env.tmpDir, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
		runtime.bumpFileSeq(file);
		cacheManager.addModifiedRange(
			file,
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"secondary-session",
		);
		return file;
	}

	function recordFillerBlocker(file: string, sessionId: string): void {
		const prefix = "Unresolved from this turn — filler.ts:\n";
		const header = "🔴 STOP — filler blocker";
		const lines: string[] = [];
		let remaining = 1000 - prefix.length - header.length;
		while (remaining > 1) {
			const n = Math.min(100, remaining - 1);
			lines.push("x".repeat(n));
			remaining -= n + 1;
		}
		const summary = [
			header + "x".repeat(Math.max(0, remaining)),
			...lines,
		].join("\n");
		runtime.blockers.recordInlineBlockers(
			file,
			summary,
			runtime.nextWriteIndex(),
			["eslint"],
			[1],
			undefined,
			undefined,
			undefined,
			Date.now(),
			sessionId,
		);
	}

	async function endSecondaryTurn(
		analyze: () => Promise<typeof EMPTY_KNIP>,
	): Promise<string> {
		await handleTurnEnd({
			ctxCwd: env.tmpDir,
			getFlag: (name: string) => name === "no-lsp" || name === "no-complexity",
			dbg: () => {},
			runtime,
			cacheManager,
			knipClient: { ensureAvailable: async () => false, analyze },
			deadCodeClients: [],
			depChecker: { ensureAvailable: async () => false },
			testRunnerClient: { getTestRunTarget: () => null },
			resetLSPService: () => {},
			resetFormatService: () => {},
			sessionId: "secondary-session",
			sessionScope: secondary,
		} as unknown as Parameters<typeof handleTurnEnd>[0]);
		return (
			consumeTurnEndFindings(
				cacheManager,
				env.tmpDir,
				runtime,
				"secondary-session",
			)?.messages?.[0]?.content ?? ""
		);
	}

	function bareTurnStateOwner(): TurnStateOwnerArg {
		return {
			generation: 1,
			isCurrent: () => true,
			guardedWrite: <T>(_subject: string, write: () => T): T => write(),
		} as unknown as TurnStateOwnerArg;
	}

	it("keeps a primary write out of the secondary's write-to-edit transition", async () => {
		const file = path.join(env.tmpDir, "written.ts");
		await toolResult("primary", "write", file);
		await toolResult("secondary", "edit", file);
		await toolResult("secondary", "write", file);
		expect(await autofixModes()).toEqual([
			"immediate",
			"deferred",
			"immediate",
		]);
	});

	it("keeps a primary's autofix demotion out of the secondary's writes", async () => {
		const file = path.join(env.tmpDir, "demoted.ts");
		await toolResult("primary", "write", file);
		await toolResult("primary", "edit", file);
		await toolResult("secondary", "write", file);
		expect(await autofixModes()).toEqual([
			"immediate",
			"deferred",
			"immediate",
		]);
	});

	it("keeps a secondary's tool_result out of the primary's reportedThisTurn", async () => {
		const primaryFile = path.join(env.tmpDir, "primary.ts");
		const secondaryFile = path.join(env.tmpDir, "secondary-file.ts");
		await toolResult("primary", "write", primaryFile);
		await toolResult("secondary", "write", secondaryFile);
		expect(
			[
				...(cascadeCellFor(runtime.sessionScope, false)?.reportedThisTurn ??
					[]),
			].map((file) => path.basename(file)),
		).toEqual(["primary.ts"]);
		expect(
			[...(cascadeCellFor(secondary, false)?.reportedThisTurn ?? [])].map(
				(file) => path.basename(file),
			),
		).toEqual(["secondary-file.ts"]);
	});

	it("keeps a secondary's parked lanes from evicting the primary's", () => {
		const primaryLane = "knip:root:blocker";
		runtime.parkCutAdvisoryItems(
			primaryLane,
			["primary-item"],
			runtime.sessionScope,
		);
		for (let i = 0; i < 16; i += 1)
			runtime.parkCutAdvisoryItems(`secondary-lane-${i}`, [i], secondary);
		expect(
			runtime.takeCutAdvisoryItems(primaryLane, runtime.sessionScope),
		).toEqual(["primary-item"]);
	});

	it("keeps a live secondary's parked lane across the primary's reset", () => {
		runtime.parkCutAdvisoryItems(
			"knip:root:blocker",
			["secondary-item"],
			secondary,
		);
		runtime.resetForSession();
		expect(
			runtime.takeCutAdvisoryItems("knip:root:blocker", secondary),
		).toEqual(["secondary-item"]);
	});

	it("takes a live secondary's parked lane through turn_end after the primary resets mid-turn", async () => {
		cacheManager.ensureSecondaryTurnStatePartition(
			env.tmpDir,
			"secondary-session",
		);
		const fillerFile = touchSecondary("filler.ts");
		recordFillerBlocker(fillerFile, "secondary-session");
		touchSecondary("edited.ts");
		const scan = async () => ({
			...EMPTY_KNIP,
			issues: [KNIP_EXPORT],
			unusedExports: [KNIP_EXPORT],
		});

		const first = await endSecondaryTurn(scan);
		expect(first).not.toContain("orphanFn");

		runtime.blockers.clearInlineBlockers(fillerFile, runtime.nextWriteIndex());
		runtime.beginTurn("secondary-session");
		touchSecondary("noise.ts", "export const noise = 1;\n");

		const second = await endSecondaryTurn(async () => {
			runtime.resetForSession();
			return scan();
		});
		expect(second).toContain("orphanFn");
	});

	it("parks a live secondary's cut advisory through turn_end after the primary resets mid-turn", async () => {
		cacheManager.ensureSecondaryTurnStatePartition(
			env.tmpDir,
			"secondary-session",
		);
		const fillerFile = touchSecondary("filler.ts");
		recordFillerBlocker(fillerFile, "secondary-session");
		touchSecondary("edited.ts");
		const scan = async () => ({
			...EMPTY_KNIP,
			issues: [KNIP_EXPORT],
			unusedExports: [KNIP_EXPORT],
		});

		const first = await endSecondaryTurn(async () => {
			runtime.resetForSession();
			return scan();
		});
		expect(first).not.toContain("orphanFn");

		runtime.beginTurn("secondary-session");
		touchSecondary("noise.ts", "export const noise = 1;\n");
		const second = await endSecondaryTurn(scan);
		expect(second).toContain("orphanFn");
	});

	it("drops a disposed unbound secondary's cut advisory instead of parking on the replaced cell", async () => {
		cacheManager.ensureSecondaryTurnStatePartition(
			env.tmpDir,
			"secondary-session",
		);
		const fillerFile = touchSecondary("filler.ts");
		recordFillerBlocker(fillerFile, "secondary-session");
		touchSecondary("edited.ts");
		const lane = `knip:${env.tmpDir}:advisory`;
		const newCellMarker = {
			type: "export",
			name: "new-cell-item",
			file: "edited.ts",
			line: 1,
		};
		const scan = async () => ({
			...EMPTY_KNIP,
			issues: [KNIP_EXPORT],
			unusedExports: [KNIP_EXPORT],
		});

		const first = await endSecondaryTurn(async () => {
			runtime.clearCascadeState(secondary);
			unbindScope(secondary);
			runtime.parkCutAdvisoryItems(lane, [newCellMarker], secondary);
			return scan();
		});
		expect(first).not.toContain("orphanFn");
		expect(secondary.isLive()).toBe(true);
		const replaced = cascadeCellFor(secondary, false);
		expect(replaced?.cutAdvisoryItems.get(lane)).toEqual([newCellMarker]);
		expect(replaced?.cutAdvisoryItems.size).toBe(1);
		expect(
			cascadeCellFor(runtime.sessionScope, false)?.cutAdvisoryItems.size ?? 0,
		).toBe(0);
		expect(
			getDegradationSummary()
				.find((group) => group.kind === "cascade-cell-stale")
				?.latestReasons.map((reason) => reason.subject),
		).toContain(`${secondary.scopeId}:turn-end:${lane}`);
	});

	it("records an unresolvable turn-state owner at the coordinator fallback per site", () => {
		resetDegradationLedger();
		const owner = bareTurnStateOwner();
		const file = path.join(env.tmpDir, "fallback.ts");
		runtime.recordMutationToolReceipt(file, "write", owner);
		runtime.recordReportedThisTurn(file, owner);
		expect(
			cascadeCellFor(runtime.sessionScope, false)?.writtenThisTurn.has(file),
		).toBe(true);
		expect(
			cascadeCellFor(runtime.sessionScope, false)?.reportedThisTurn.has(file),
		).toBe(true);
		const missed = getDegradationSummary().filter(
			(group) => group.kind === "session-scope-lookup-missed",
		);
		expect({
			count: missed[0]?.count,
			subjects: missed[0]?.latestReasons.map((r) => r.subject).sort(),
		}).toEqual({
			count: 2,
			subjects: [
				"turn-state:mutation-receipt:unresolved",
				"turn-state:reported-file:unresolved",
			],
		});
	});

	it("drops a retired turn-state owner per site without landing in the coordinator's cell", () => {
		resetDegradationLedger();
		const retired = beginScope({ role: "secondary" });
		bindSessionId(retired, "retired-turn-state");
		retireScope(retired, "shutdown");
		const file = path.join(env.tmpDir, "retired.ts");
		expect(runtime.parkCutAdvisoryItems("lane", ["item"], retired)).toEqual([]);
		expect(runtime.takeCutAdvisoryItems("lane", retired)).toEqual([]);
		runtime.recordReportedThisTurn(file, retired);
		runtime.recordMutationToolReceipt(file, "write", retired);
		expect(
			cascadeCellFor(runtime.sessionScope, false)?.writtenThisTurn.has(file) ??
				false,
		).toBe(false);
		expect(
			cascadeCellFor(runtime.sessionScope, false)?.reportedThisTurn.has(file) ??
				false,
		).toBe(false);
		expect(
			cascadeCellFor(retired, false)?.writtenThisTurn.has(file) ?? false,
		).toBe(false);
		const missed = getDegradationSummary().filter(
			(group) => group.kind === "session-scope-lookup-missed",
		);
		expect({
			count: missed[0]?.count,
			subjects: missed[0]?.latestReasons.map((r) => r.subject).sort(),
		}).toEqual({
			count: 3,
			subjects: [
				"turn-state:cut-advisory:retired",
				"turn-state:mutation-receipt:retired",
				"turn-state:reported-file:retired",
			],
		});
	});

	it("keeps a distinct degradation row per turn-state site and cause, once each per session", () => {
		resetDegradationLedger();
		const owner = bareTurnStateOwner();
		const retired = beginScope({ role: "secondary" });
		retireScope(retired, "shutdown");
		runtime.recordReportedThisTurn(path.join(env.tmpDir, "once-a.ts"), owner);
		runtime.recordReportedThisTurn(path.join(env.tmpDir, "once-b.ts"), owner);
		runtime.recordReportedThisTurn(
			path.join(env.tmpDir, "retired-reported.ts"),
			retired,
		);
		runtime.recordMutationToolReceipt(
			path.join(env.tmpDir, "retired-receipt.ts"),
			"write",
			retired,
		);
		const missed = getDegradationSummary().filter(
			(group) => group.kind === "session-scope-lookup-missed",
		);
		expect({
			count: missed[0]?.count,
			subjects: missed[0]?.latestReasons.map((r) => r.subject).sort(),
		}).toEqual({
			count: 3,
			subjects: [
				"turn-state:mutation-receipt:retired",
				"turn-state:reported-file:retired",
				"turn-state:reported-file:unresolved",
			],
		});
	});
});
