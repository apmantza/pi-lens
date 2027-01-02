/**
 * #6225: `settleTurn` (clients/turn-end/settle.ts) owns the cleanup of every
 * way out of `handleTurnEnd`. Each exit used to carry its own hand-written
 * list, and the lists drifted: a repeated message kept its warnings, a quiet
 * turn with cascade work kept the idle reset unarmed, and a turn end that
 * threw cleaned nothing and lost the findings it had already taken.
 *
 * Every case drives the real `handleTurnEnd` over the real stores. A fault is
 * a directory where a cache file goes, so the store's own atomic write fails
 * as it does on a full disk or a locked file. A new file because no existing
 * one covers the exits side by side: the cap suite is about what a message
 * keeps, the fixed-marks suite about whose marks a turn clears.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type Mock,
	vi,
} from "vitest";
import "../support/trusted-project.js";
import {
	CacheManager,
	DEFAULT_MAX_AGE_MS,
} from "../../clients/cache-manager.js";
import type { CascadeResult } from "../../clients/cascade-types.js";
import {
	listCascadePendingNeighbors,
	noteCascadeWrite,
	recordDeliveredCascadeNeighbor,
	resetCascadePendingNeighbors,
} from "../../clients/cascade-format.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	deferRunnerFindings,
	pendingRunnerFindingsSize,
	resetPendingRunnerFindings,
} from "../../clients/dispatch/pending-runner-findings.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import { writeGitGuardRecord } from "../../clients/git-guard.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { resetSessionScopedState } from "../../clients/runtime-session.js";
import {
	cancelLSPIdleReset,
	getEffectiveLspIdleResetMs,
	handleTurnEnd,
} from "../../clients/runtime-turn.js";
import { readDeliverySlot } from "../../clients/turn-end-deliveries.js";
import { settleTurn } from "../../clients/turn-end/settle.js";
import { setupTestEnvironment } from "./test-utils.js";

const SESSION = "session-6225";
const RUNNER_TEXT = "RUNNER-FINDING-6225";
const CASCADE_TEXT = "CASCADE-FINDING-6225";

const KNIP_CLEAN = {
	success: true,
	issues: [],
	unusedExports: [],
	unusedFiles: [],
	unusedDeps: [],
	unlistedDeps: [],
	summary: "clean",
};

let env: ReturnType<typeof setupTestEnvironment>;
let runtime: RuntimeCoordinator;
let cacheManager: CacheManager;
let resetFormatService: Mock<() => void>;
let resetLSPService: Mock<() => void>;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-6225-");
	resetSessionScopedState(env.tmpDir);
	resetDegradationLedger();
	resetPendingRunnerFindings();
	resetCascadePendingNeighbors();
	runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	runtime.beginTurn();
	cacheManager = new CacheManager(false);
	resetFormatService = vi.fn();
	resetLSPService = vi.fn();
});

afterEach(() => {
	cancelLSPIdleReset();
	vi.useRealTimers();
	resetPendingRunnerFindings();
	resetDegradationLedger();
	resetSessionScopedState(env.tmpDir);
	env.cleanup();
});

/** One turn end; `knip` runs the knip lane, whose scan is stored on disk. */
function endTurn(
	options: { knip?: boolean; lensGuard?: boolean } = {},
): Promise<void> {
	return handleTurnEnd({
		ctxCwd: env.tmpDir,
		getFlag: (name: string) =>
			options.lensGuard === true && name === "lens-guard",
		dbg: () => {},
		runtime,
		cacheManager,
		sessionId: SESSION,
		knipClient: {
			ensureAvailable: async () => options.knip === true,
			analyze: async () => KNIP_CLEAN,
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService,
		resetFormatService,
		// biome-ignore lint/suspicious/noExplicitAny: the dep surface is a dozen
		// client interfaces; these cells state only what they exercise.
	} as any);
}

/** What the agent's next request reads. */
const told = (): string =>
	consumeTurnEndFindings(cacheManager, env.tmpDir, runtime, SESSION)
		?.messages?.[0]?.content ?? "";

function edit(name: string): string {
	const file = path.join(env.tmpDir, name);
	fs.writeFileSync(file, `export const ${path.parse(name).name} = 1;\n`);
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(file, past, past);
	cacheManager.addModifiedRange(
		file,
		{ start: 1, end: 1 },
		false,
		env.tmpDir,
		SESSION,
	);
	noteCascadeWrite(file, ["lsp"]);
	return file;
}

const worklist = (): string[] =>
	Object.keys(cacheManager.readTurnState(env.tmpDir).files);

function mark(): string {
	const file = path.join(env.tmpDir, "marked.ts");
	runtime.fixedThisTurn.add(file, runtime.sessionScope.scopeId);
	return file;
}
const isMarked = (file: string): boolean =>
	runtime.fixedThisTurn.has(file, runtime.sessionScope.scopeId);

function blocker(file: string): void {
	runtime.blockers.recordInlineBlockers(
		file,
		"🔴 STOP — a live blocker",
		runtime.nextWriteIndex(),
		["eslint"],
		[1],
	);
}

function runnerFinding(file: string): void {
	const diagnostic: Diagnostic = {
		id: "rf",
		message: RUNNER_TEXT,
		filePath: file,
		line: 1,
		column: 1,
		severity: "warning",
		semantic: "warning",
		tool: "slow-runner",
		rule: "r1",
	};
	deferRunnerFindings({
		filePath: file,
		cwd: env.tmpDir,
		projectRoot: env.tmpDir,
		runnerId: "slow-runner",
		markedAtMs: Date.now(),
		promise: Promise.resolve({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [diagnostic],
		}),
	});
}

function cascadeRun(primary: string, neighbor: string): void {
	const result: CascadeResult = {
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
				diagnostics: [
					{
						id: "c1",
						message: CASCADE_TEXT,
						filePath: neighbor,
						line: 1,
						column: 1,
						severity: "error",
						semantic: "blocking",
						tool: "lsp",
						rule: "TS1",
					},
				],
				lspTouched: false,
			},
		],
		formatted: `Cascade errors in 1 dependent file\n${path.basename(neighbor)}: ${CASCADE_TEXT}`,
	};
	runtime.appendCascadeRun({
		filePath: primary,
		result,
		neighborCount: 1,
		diagnosticCount: 1,
	});
}

function warn(file: string): void {
	runtime.recordCodeQualityWarnings(
		[
			{
				id: "w1",
				filePath: file,
				displayPath: path.basename(file),
				line: 1,
				severity: "warning",
				tool: "eslint",
				rule: "r",
				message: "a warning",
				category: "style",
				origin: "dispatch",
			},
		],
		SESSION,
	);
	runtime.recordActionableWarnings(
		[
			{
				id: "aw1",
				filePath: file,
				displayPath: path.basename(file),
				severity: "warning",
				tool: "eslint",
				message: "an actionable warning",
				actions: [],
				suppressed: false,
				origin: "dispatch",
			},
		],
		SESSION,
	);
}
const warnings = (): number =>
	runtime.peekCodeQualityWarnings(SESSION).length +
	runtime.peekActionableWarnings(SESSION).length;

/** Make the store's write of `name` fail until the returned call. */
function breakWrite(name: string): () => void {
	const target = path.join(
		getProjectDataDir(env.tmpDir),
		"cache",
		`${name}.json`,
	);
	fs.rmSync(target, { force: true });
	fs.mkdirSync(path.join(target, "in-the-way"), { recursive: true });
	return () => fs.rmSync(target, { recursive: true, force: true });
}

/** The rows a throw recorded for the sections it put back. */
const heldOnThrow = (): string[] =>
	getDegradationSummary().flatMap((group) =>
		group.latestReasons.flatMap((row) =>
			row.subject === "turn-end-throw" ? [row.reason] : [],
		),
	);

describe("#6225 a turn end that throws puts back what it took", () => {
	// Recurrence: the runner and cascade stores are drained while the message
	// is composed; the knip store's write then failed and both were gone, with
	// no record of either.
	it.each([
		{
			store: "runner findings",
			text: RUNNER_TEXT,
			queue: (file: string) => runnerFinding(file),
		},
		{
			store: "cascade runs",
			text: CASCADE_TEXT,
			queue: (file: string) => cascadeRun(file, edit("dep.ts")),
		},
	])("$store: tells the finding at the next turn end", async (cell) => {
		cell.queue(edit("a.ts"));
		const repair = breakWrite("knip");
		await expect(endTurn({ knip: true })).rejects.toThrow();
		expect(told()).toBe("");
		expect(heldOnThrow()).toEqual([
			expect.stringContaining(
				"1 section(s) handed back to their stores, 0 dropped",
			),
		]);

		repair();
		runtime.beginTurn();
		await endTurn({ knip: true });
		expect(told().split(cell.text).length - 1).toBe(1);
		expect(pendingRunnerFindingsSize()).toBe(0);
		expect(runtime.hasCascadeRuns()).toBe(false);
	});

	// Recurrence guard for the put-back itself: once the message settled its
	// holds, a later throw must not hand the same findings back a second time.
	it("does not put back what the message already told", async () => {
		runnerFinding(edit("a.ts"));
		breakWrite("turn-end-findings");
		await expect(endTurn()).rejects.toThrow();
		expect(pendingRunnerFindingsSize()).toBe(0);
		expect(heldOnThrow()).toEqual([]);
		// The session's own slot was written before the record that failed.
		expect(told()).toContain(RUNNER_TEXT);
	});

	// The coordinator's store belongs to the successor once the session is
	// replaced; the put-back keeps the fence the delivery holds have.
	it("does not hand a replaced session's finding to its successor", async () => {
		const file = edit("a.ts");
		runnerFinding(file);
		cascadeRun(file, edit("dep.ts"));
		breakWrite("knip");
		const write = vi
			.spyOn(cacheManager, "writeCache")
			.mockImplementationOnce(() => {
				runtime.resetForSession();
				throw new Error("disk fault");
			});
		await expect(endTurn({ knip: true })).rejects.toThrow("disk fault");
		write.mockRestore();
		expect(pendingRunnerFindingsSize()).toBe(0);
		// The cascade store judges the hand-back itself and refuses it, so the row
		// says "handed back", never "kept".
		expect(runtime.hasCascadeRuns()).toBe(false);
		expect(heldOnThrow()).toEqual([
			expect.stringContaining(
				"1 section(s) handed back to their stores, 1 dropped",
			),
		]);
	});

	// A part that shows only items already offered twice cannot be kept
	// (#3901): its lane must record the loss instead of parking it for ever.
	// Scripted composer: the real path needs two checkouts' knip scans, the
	// first re-offering and the second failing its write.
	it("records a part that cannot be kept instead of keeping it", async () => {
		const onHeld = vi.fn();
		const onDropped = vi.fn();
		await expect(
			settleTurn(
				{
					runtime,
					cacheManager,
					getFlag: () => false,
					dbg: () => {},
					resetFormatService,
				},
				async (_turn, taken) => {
					taken.unsettled = {
						holds: [{ part: "p", canHold: () => false, onHeld, onDropped }],
						fence: runtime.captureSessionGeneration(),
					};
					throw new Error("composer fault");
				},
			),
		).rejects.toThrow("composer fault");
		expect(onHeld).not.toHaveBeenCalled();
		expect(onDropped).toHaveBeenCalledTimes(1);
	});

	// Recurrence: a mark left by the failed turn made the next edit of the file
	// skip its autofix, and the format service stayed held.
	it("clears the turn's marks, releases the formatter and keeps the worklist", async () => {
		edit("a.ts");
		const marked = mark();
		breakWrite("knip");
		await expect(endTurn({ knip: true })).rejects.toThrow();
		expect(isMarked(marked)).toBe(false);
		expect(resetFormatService).toHaveBeenCalledTimes(1);
		// The turn's files were not reported, so the next turn end reads them.
		expect(worklist()).toEqual(["a.ts"]);
		// It took nothing, so there is nothing to record as put back.
		expect(heldOnThrow()).toEqual([]);
	});
});

describe("#6225 what each exit cleans up", () => {
	it("read-only turn", async () => {
		const marked = mark();
		await endTurn();
		expect(isMarked(marked)).toBe(false);
		expect(resetFormatService).toHaveBeenCalledTimes(1);
	});

	it("max cycles: drops the worklist and settles its writes first", async () => {
		const file = edit("a.ts");
		const marked = mark();
		warn(file);
		recordDeliveredCascadeNeighbor(
			file,
			[
				{
					id: "c1",
					message: CASCADE_TEXT,
					filePath: file,
					line: 1,
					column: 1,
					severity: "error",
					semantic: "blocking",
					tool: "lsp",
					rule: "TS1",
				},
			],
			runtime.turnIndex,
			// Told before this turn's own check, which then answers for it (#6924).
			Date.now() - 1_000,
		);
		expect(listCascadePendingNeighbors()).toHaveLength(1);
		for (let i = 0; i < 3; i += 1)
			cacheManager.incrementTurnCycle(env.tmpDir, { kind: "pi", id: SESSION });
		await endTurn();
		expect(worklist()).toEqual([]);
		expect(listCascadePendingNeighbors()).toEqual([]);
		expect(isMarked(marked)).toBe(false);
		expect(resetFormatService).toHaveBeenCalledTimes(1);
		// Nothing was told, so the next turn still has both warnings to tell.
		expect(warnings()).toBe(2);
	});

	it("normal end without a blocker: drops worklist, warnings and marks", async () => {
		const file = edit("a.ts");
		const marked = mark();
		warn(file);
		await endTurn();
		expect(worklist()).toEqual([]);
		expect(warnings()).toBe(0);
		expect(isMarked(marked)).toBe(false);
		expect(resetFormatService).toHaveBeenCalledTimes(1);
	});

	it("normal end with a blocker: keeps the worklist for the cycle cap", async () => {
		const file = edit("a.ts");
		const marked = mark();
		warn(file);
		blocker(file);
		await endTurn();
		expect(told()).toContain("a live blocker");
		expect(worklist()).toEqual(["a.ts"]);
		expect(warnings()).toBe(0);
		expect(isMarked(marked)).toBe(false);
	});

	// The last two rows: a record the commit gate still needs must survive a
	// quiet turn end, or the next commit is judged as if nothing were owed.
	it.each([
		{ when: "under --lens-guard", lensGuard: true, latch: false, kept: "" },
		{
			when: "without --lens-guard",
			lensGuard: false,
			latch: false,
			kept: "an old message",
		},
		{
			when: "while a write's own blocker is held",
			lensGuard: true,
			latch: true,
			kept: "an old message",
		},
	])("normal end $when: settled record reads '$kept'", async (cell) => {
		writeGitGuardRecord(cacheManager, runtime, env.tmpDir, {
			content: "an old message",
			hasBlockers: false,
			sessionId: SESSION,
			affectedFiles: [],
			consumed: true,
		} as never);
		const stored = () =>
			cacheManager.readCache<{ content: string }>(
				"turn-end-findings",
				env.tmpDir,
				DEFAULT_MAX_AGE_MS,
			)?.data?.content;
		expect(stored()).toBe("an old message");
		edit("a.ts");
		if (cell.latch) runtime.updateGitGuardStatus(true, "a blocker, no file");
		await endTurn({ lensGuard: cell.lensGuard });
		expect(stored() ?? "").toBe(cell.kept);
	});

	// Recurrence: #1944. The signature of a message whose finding is retired
	// would silence a new report of the same text.
	it("normal end that retires a finding: forgets the told signature", async () => {
		const file = edit("a.ts");
		runtime.blockers.recordInlineBlockers(
			file,
			"🔴 L999 cited past the end of the file",
			runtime.nextWriteIndex(),
			["eslint"],
			[999],
		);
		await endTurn();
		expect(told()).toContain("cited past the end of the file");
		expect(readDeliverySlot(env.tmpDir, SESSION).last).toBeUndefined();
	});

	// Recurrence: #6599 cleared the warnings only when the slot's last message
	// was another one, so a plain repeat kept them and a later turn reported a
	// file nobody had touched since.
	it("repeated message: drops worklist, marks and the warnings it repeats", async () => {
		const file = edit("a.ts");
		blocker(file);
		warn(file);
		await endTurn();
		const first = told();
		expect(first).toContain("a live blocker");
		resetFormatService.mockClear();

		runtime.beginTurn();
		edit("a.ts");
		warn(file);
		const marked = mark();
		await endTurn();
		expect(told()).toBe("");
		expect(worklist()).toEqual([]);
		expect(isMarked(marked)).toBe(false);
		expect(resetFormatService).toHaveBeenCalledTimes(1);
		expect(warnings()).toBe(0);
	});
});

describe("#6225 the idle reset", () => {
	// Recurrence: only a quiet turn with no cascade work and an edit turn armed
	// it, so a quiet turn that told a carried run left the old deadline running.
	it("restarts at a read-only turn that delivers a carried cascade run", async () => {
		const primary = path.join(env.tmpDir, "p.ts");
		const neighbor = path.join(env.tmpDir, "n.ts");
		fs.writeFileSync(primary, "export const p = 1;\n");
		fs.writeFileSync(neighbor, "export const n = 1;\n");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		cascadeRun(primary, neighbor);
		await endTurn();
		expect(told()).toContain(CASCADE_TEXT);
		await vi.advanceTimersByTimeAsync(getEffectiveLspIdleResetMs());
		expect(resetLSPService).toHaveBeenCalledTimes(1);
	});
});
