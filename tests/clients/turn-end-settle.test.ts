/**
 * #6225: `settleTurn` (clients/turn-end/settle.ts) owns the cleanup of every
 * way out of `handleTurnEnd`. Each exit used to carry its own hand-written
 * list.
 *
 * Every case drives the real `handleTurnEnd` over the real stores. A new file
 * because no existing one covers the exits side by side: the cap suite is about
 * what a message keeps, the fixed-marks suite about whose marks a turn clears.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../support/trusted-project.js";
import {
	CacheManager,
	DEFAULT_MAX_AGE_MS,
} from "../../clients/cache-manager.js";
import {
	listCascadePendingNeighbors,
	noteCascadeWrite,
	recordDeliveredCascadeNeighbor,
} from "../../clients/cascade-format.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { resetPendingRunnerFindings } from "../../clients/dispatch/pending-runner-findings.js";
import { writeGitGuardRecord } from "../../clients/git-guard.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { resetSessionScopedState } from "../../clients/runtime-session.js";
import {
	cancelLSPIdleReset,
	handleTurnEnd,
} from "../../clients/runtime-turn.js";
import { setupTestEnvironment } from "./test-utils.js";

const SESSION = "session-6225";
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
let resetFormatService: ReturnType<typeof vi.fn>;
let resetLSPService: ReturnType<typeof vi.fn>;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-6225-");
	resetSessionScopedState(env.tmpDir);
	resetDegradationLedger();
	resetPendingRunnerFindings();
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
}
const warnings = (): number => runtime.peekCodeQualityWarnings(SESSION).length;

describe("#6225 what each exit cleans up", () => {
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
			Date.now(),
		);
		expect(listCascadePendingNeighbors()).toHaveLength(1);
		for (let i = 0; i < 3; i += 1)
			cacheManager.incrementTurnCycle(env.tmpDir, { kind: "pi", id: SESSION });
		await endTurn();
		expect(worklist()).toEqual([]);
		expect(listCascadePendingNeighbors()).toEqual([]);
		expect(isMarked(marked)).toBe(false);
		expect(resetFormatService).toHaveBeenCalledTimes(1);
		// Nothing was told, so the next turn still has the warning to tell.
		expect(warnings()).toBe(1);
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

	it("normal end under --lens-guard: retires a settled record", async () => {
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
		await endTurn({ lensGuard: true });
		expect(stored() ?? "").toBe("");
	});

	it("repeated message: drops worklist and marks", async () => {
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
	});
});
