/**
 * #3813 — one-shot state a producer consumes while `handleTurnEnd` composes
 * the message must not be consumed for text `capTurnEndMessage` cut.
 *
 * Recurrence (PR #3776 verify V1, found while building the C1 fixture): four
 * past-EOF demoted records were retired "after this ONE delivery" inside the
 * per-record loop, before the cap ran; the delivered message showed two of
 * them and ended `... (truncated)`, so the other two were retired unseen and
 * never served again. The same shape rides every producer that drains or
 * counts before the cap: the dependency-drift delivery count, the cascade
 * runs, the late runner findings, the late auxiliary coverage pairs, and a
 * resolved retirement the signature dedupe suppresses (#3776 verify r3 F6).
 *
 * Every test drives the REAL `handleTurnEnd` and reads the delivered message
 * the way production does (`consumeTurnEndFindings`), then asserts the
 * producer's own state and the NEXT turn's message. The cap is never mocked.
 */
import { RUNTIME_CONFIG } from "../../clients/runtime-config.js";
import { createHash } from "node:crypto";
import {
	rememberLateDelta,
	resetLateDelta,
} from "../../clients/dispatch/late-delta.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeMapKey } from "../../clients/path-utils.js";
import "../support/trusted-project.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";

const readCachedDiagnosticsForServers = vi.hoisted(() => vi.fn());
// The process boundary: a real auxiliary client is an external child
// process. The double carries the full service surface (#2582).
const logLatency = vi.hoisted(() => vi.fn());
vi.mock("../../clients/latency-logger.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/latency-logger.js")>();
	// Spied AND passed through: the real sink still runs.
	return {
		...actual,
		logLatency: (entry: Parameters<typeof actual.logLatency>[0]) => {
			logLatency(entry);
			actual.logLatency(entry);
		},
	};
});

import { collectSettledLateAnswers } from "../../clients/late-answer-drain.js";
import type { ToldRow } from "../../clients/transcript-delivery.js";
import {
	CacheManager,
	DEFAULT_MAX_AGE_MS,
} from "../../clients/cache-manager.js";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { noteCascadeWrite } from "../../clients/cascade-format.js";
import type { CascadeResult } from "../../clients/cascade-types.js";
import { _resetSharedLineCountCacheForTests } from "../../clients/diagnostic-line-freshness.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	deferRunnerFindings,
	pendingRunnerFindingsSize,
	resetPendingRunnerFindings,
} from "../../clients/dispatch/pending-runner-findings.js";
import type {
	Diagnostic,
	DispatchContext,
} from "../../clients/dispatch/types.js";
import {
	carryUntoldFindings,
	markPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	MAX_LATE_AUX_REARMS,
	pendingAuxiliaryCoverageSize,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { DEPENDENCY_DRIFT_MAX_DELIVERIES } from "../../clients/finding-delivery-gate.js";
import {
	_resetStateCacheForTests,
	markDisposition,
} from "../../clients/diagnostic-dispositions.js";
import {
	clearGitGuardTestFailure,
	evaluateGitGuard,
	mergeGitGuardTestFailure,
	syncGitGuardRecord,
	writeGitGuardRecord,
} from "../../clients/git-guard.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import {
	readDeliverySlot,
	updateDeliverySlot,
} from "../../clients/turn-end-deliveries.js";
import {
	acknowledgeTurnEndFindings,
	consumeTurnEndFindings,
	hasDeferredSkipNoticed,
	peekTurnEndFindings,
	waitingTurnEnd,
	AUTOMATION_FRAMING,
} from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { beginScope, retireScope } from "../../clients/session-scope.js";
import {
	cancelLSPIdleReset,
	handleTurnEnd,
} from "../../clients/runtime-turn.js";
import {
	type FindingMessage,
	readTranscript,
	type TranscriptView,
} from "../../clients/transcript-delivery.js";
import {
	beginTurnDeferrals,
	commitTestRunRecord,
} from "../../clients/test-run-record.js";
import { createTranscriptEntries } from "../../clients/turn-finding-entries.js";
import { setupTestEnvironment } from "./test-utils.js";

const SESSION = "session-3813";

const EMPTY_KNIP_RESULT = {
	success: true,
	issues: [],
	unusedExports: [],
	unusedFiles: [],
	unusedDeps: [],
	unlistedDeps: [],
	summary: "skipped",
};

function makeDeps(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
	midTurn?: () => void,
	lensGuard = false,
) {
	return {
		ctxCwd: cwd,
		getFlag: (name: string) => lensGuard && name === "lens-guard",
		dbg: () => {},
		runtime,
		cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			// A real await inside the composer, where a test can change the world.
			analyze: async () => {
				midTurn?.();
				return EMPTY_KNIP_RESULT;
			},
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	} as any;
}

interface Rig {
	cwd: string;
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	/** `--lens-guard`: the flag the commit gate hangs off. */
	lensGuard: boolean;
	cleanup: () => void;
}

function makeRig(prefix: string): Rig {
	const env = setupTestEnvironment(prefix);
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	runtime.beginTurn();
	return {
		cwd: env.tmpDir,
		runtime,
		cacheManager: new CacheManager(false),
		lensGuard: false,
		cleanup: env.cleanup,
	};
}

/** Mark a file edited this turn so turn_end takes its main path. */
function touch(rig: Rig, name: string, content = "export const a = 1;\n") {
	const file = path.join(rig.cwd, name);
	fs.writeFileSync(file, content);
	rig.runtime.bumpFileSeq(file);
	rig.cacheManager.addModifiedRange(
		file,
		{ start: 1, end: 1 },
		false,
		rig.cwd,
		rig.runtime.telemetrySessionId,
	);
	// A pi write a language server answered for, so its own dispatch speaks
	// for the file's cascade record (#5804).
	noteCascadeWrite(file, ["lsp"]);
	return file;
}

/** End the turn; return what the agent receives, consumed like production. */
async function endTurn(rig: Rig, midTurn?: () => void): Promise<string> {
	await handleTurnEnd(
		makeDeps(rig.runtime, rig.cacheManager, rig.cwd, midTurn, rig.lensGuard),
	);
	return (
		consumeTurnEndFindings(rig.cacheManager, rig.cwd, rig.runtime)
			?.messages?.[0]?.content ?? ""
	);
}

/** Start the next turn with a fresh edit (and a noise file so the signature
 *  dedupe never hides a re-offer behind byte-identical text). */
function nextTurn(rig: Rig, turn: number): void {
	rig.runtime.beginTurn();
	touch(rig, `noise-${turn}.ts`, `export const n${turn} = ${turn};\n`);
}

/**
 * A live blocker whose "Unresolved from this turn" part is EXACTLY `chars`
 * long, so the parts after it start at `chars + 2` and the cell a later part
 * lands in (fits / partially cut / fully cut) is arithmetic, not luck. The cap
 * keeps 1000 chars and 20 lines; lines are long so the char axis cuts first.
 */
/**
 * `sessionId`: the turn session whose write recorded it (#4921: a turn end
 * shows only its own session's blockers); omitted, the coordinator's.
 */
function fillerBlocker(rig: Rig, chars: number, sessionId?: string): string {
	const file = touch(rig, "filler.ts");
	const prefix = "Unresolved from this turn — filler.ts:\n";
	const header = "🔴 STOP — filler blocker";
	const lines: string[] = [];
	let remaining = chars - prefix.length - header.length;
	while (remaining > 1) {
		const n = Math.min(100, remaining - 1);
		lines.push("x".repeat(n));
		remaining -= n + 1;
	}
	const summary = [header + "x".repeat(Math.max(0, remaining)), ...lines].join(
		"\n",
	);
	expect(prefix.length + summary.length).toBe(chars);
	rig.runtime.blockers.recordInlineBlockers(
		file,
		summary,
		rig.runtime.nextWriteIndex(),
		["eslint"],
		[1],
		undefined,
		undefined,
		undefined,
		undefined,
		sessionId,
	);
	return file;
}

/** Retire the filler so the next turn has room. */
function clearFiller(rig: Rig, file: string): void {
	rig.runtime.blockers.clearInlineBlockers(file, rig.runtime.nextWriteIndex());
}

function ledgerCount(kind: string): number {
	return getDegradationSummary()
		.filter((entry) => entry.kind === kind)
		.reduce((sum, entry) => sum + entry.count, 0);
}

beforeEach(async () => {
	await installLspServiceDouble({
		readCachedDiagnosticsForServers,
	});
	_resetStateCacheForTests();
	resetDegradationLedger();
	resetBoundedTelemetry();
	resetPendingRunnerFindings();
	resetPendingAuxiliaryCoverage();
	readCachedDiagnosticsForServers.mockReset();
	_resetSharedLineCountCacheForTests();
});

afterEach(() => {
	cancelLSPIdleReset();
	logLatency.mockClear();
	resetDegradationLedger();
	resetBoundedTelemetry();
	resetPendingRunnerFindings();
	resetPendingAuxiliaryCoverage();
});

/**
 * Where a part lands relative to the cap. `filler` is the length of the live
 * blocker part riding before it; the next part starts at `filler + 2` and the
 * cap keeps 1000 chars. Every fixture part below is 250-600 chars long, so
 * 300 fits it whole, 880 cuts it mid-text and 1000 cuts it away entirely.
 */
const CELLS = [
	{ cell: "fits", filler: 300, reached: true },
	{ cell: "partially cut", filler: 880, reached: false },
	{ cell: "fully cut", filler: 1000, reached: false },
] as const;

const PAD = "z".repeat(220);

/** A past-EOF demoted record: cites line 999 of a one-line file. */
function pastEofRecord(rig: Rig, name: string, pad = PAD): string {
	const file = touch(rig, name);
	rig.runtime.blockers.recordInlineBlockers(
		file,
		`🔴 L999 ${name} cited past EOF ${pad}`,
		rig.runtime.nextWriteIndex(),
		["eslint"],
		[999],
	);
	return file;
}

function pending(rig: Rig, file: string): boolean {
	return rig.runtime.blockers
		.getInlineBlockersSnapshot()
		.some((record) => record.filePath === file);
}

const RETIRED_NOTE = "Retired after this delivery";

beforeEach(() => resetLateDelta());

describe("M1: past-EOF retirement vs the cap (#3813)", () => {
	// Recurrence: #3776 C1 fixture. Four records, two shown, all four retired.
	it.each(CELLS)(
		"$cell: retires only a record whose whole advisory reached the message",
		async ({ filler, reached }) => {
			const rig = makeRig("pi-lens-3813-m1-");
			try {
				const fillerFile = fillerBlocker(rig, filler);
				const file = pastEofRecord(rig, "pe-a.ts");

				const first = await endTurn(rig);
				expect(first.includes(RETIRED_NOTE)).toBe(reached);
				expect(first.includes("(truncated")).toBe(!reached);
				expect(pending(rig, file)).toBe(!reached);

				if (!reached) {
					// Re-offered on the next turn, whole this time, then retired.
					clearFiller(rig, fillerFile);
					nextTurn(rig, 2);
					const second = await endTurn(rig);
					expect(second).toContain(RETIRED_NOTE);
					expect(second).toContain("pe-a.ts");
					expect(pending(rig, file)).toBe(false);
				}
			} finally {
				rig.cleanup();
			}
		},
	);

	// The cap cuts on lines too (20): a record that fits the char budget but
	// starts past line 20 was cut. Recurrence guard for the kept-length axis.
	it("holds a record the 20-line axis cut though the char budget had room", async () => {
		const rig = makeRig("pi-lens-3813-m1-lines-");
		try {
			const fillerFile = touch(rig, "filler.ts");
			// 19 short lines: ~100 chars, far under the char axis.
			rig.runtime.blockers.recordInlineBlockers(
				fillerFile,
				Array.from({ length: 18 }, (_, i) => `L${i}`).join("\n"),
				rig.runtime.nextWriteIndex(),
				["eslint"],
				[1],
			);
			const file = pastEofRecord(rig, "pe-a.ts", "z");
			const first = await endTurn(rig);
			expect(first).toContain("(truncated");
			expect(first).not.toContain(RETIRED_NOTE);
			expect(pending(rig, file)).toBe(true);
		} finally {
			rig.cleanup();
		}
	});

	it("holds each of four cut records for the next turn, not just the ones the agent never saw named", async () => {
		const rig = makeRig("pi-lens-3813-m1-four-");
		try {
			const fillerFile = fillerBlocker(rig, 330);
			const names = ["pe-a.ts", "pe-b.ts", "pe-c.ts", "pe-d.ts"];
			const files = names.map((name) =>
				pastEofRecord(rig, name, "z".repeat(60)),
			);
			const first = await endTurn(rig);
			const wholeShown = names.filter((name) =>
				first.includes(
					`${name} cited past EOF ${"z".repeat(60)}\n${RETIRED_NOTE}`,
				),
			);
			expect(wholeShown.length).toBeGreaterThan(0);
			expect(wholeShown.length).toBeLessThan(names.length);
			const held = names.filter((name) => !wholeShown.includes(name));
			expect(
				files.filter((file) => pending(rig, file)).map((f) => path.basename(f)),
			).toEqual(held);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 2);
			const second = await endTurn(rig);
			for (const name of held) expect(second).toContain(name);
			expect(files.some((file) => pending(rig, file))).toBe(false);
		} finally {
			rig.cleanup();
		}
	});

	// Guard for the floor, not a regression: an advisory too big for the cap
	// even as the first part can never "fit"; holding it would pin it forever.
	// It passes on the pre-fix code by design.
	it("retires a record whose advisory cannot fit the cap even alone (no starvation)", async () => {
		const rig = makeRig("pi-lens-3813-m1-oversize-");
		try {
			const file = pastEofRecord(
				rig,
				"pe-big.ts",
				Array.from({ length: 30 }, (_, i) => `L${i} ${"q".repeat(40)}`).join(
					"\n",
				),
			);
			const first = await endTurn(rig);
			expect(first).toContain("(truncated");
			expect(first).toContain("pe-big.ts");
			expect(pending(rig, file)).toBe(false);
		} finally {
			rig.cleanup();
		}
	});
});

describe("one bounded record and a held note (#3813)", () => {
	it("records ONE counted row per turn however many sections it held, and says so in the message", async () => {
		const rig = makeRig("pi-lens-3813-record-");
		try {
			fillerBlocker(rig, 1000);
			for (const name of ["pe-a.ts", "pe-b.ts", "pe-c.ts"])
				pastEofRecord(rig, name);

			const first = await endTurn(rig);
			expect(first).toContain("... (truncated; 3 held for the next turn)");
			expect(ledgerCount("turn-end-sections-held")).toBe(1);
			const row = logLatency.mock.calls
				.map((call) => call[0])
				.find(
					(entry: any) =>
						entry?.type === "tool_result" && entry?.toolName === "turn_end",
				);
			expect(row.metadata.heldSections).toBe(3);
		} finally {
			rig.cleanup();
		}
	});

	it("a turn that holds nothing writes no row and no note", async () => {
		const rig = makeRig("pi-lens-3813-record-none-");
		try {
			fillerBlocker(rig, 300);
			pastEofRecord(rig, "pe-a.ts");
			const first = await endTurn(rig);
			expect(first).not.toContain("held for the next turn");
			expect(ledgerCount("turn-end-sections-held")).toBe(0);
		} finally {
			rig.cleanup();
		}
	});
});

/** A record the freshness gate demoted for dependency drift. */
function driftRecord(rig: Rig, name: string): string {
	const file = touch(rig, name);
	rig.runtime.blockers.recordInlineBlockers(
		file,
		`🔴 L1 ${name} a real blocker ${PAD}`,
		rig.runtime.nextWriteIndex(),
		["eslint"],
		[1],
	);
	rig.runtime.blockers.markInlineBlockerStale(file, "dependency-drift");
	return file;
}

describe("M2: dependency-drift delivery count vs the cap (#3813)", () => {
	// Recurrence: a cut delivery was counted, so the record retired at
	// DEPENDENCY_DRIFT_MAX_DELIVERIES with fewer real deliveries.
	it.each(CELLS)(
		"$cell: counts a delivery only when the whole advisory reached the message",
		async ({ filler, reached }) => {
			const rig = makeRig("pi-lens-3813-m2-");
			try {
				fillerBlocker(rig, filler);
				const file = driftRecord(rig, "drift-a.ts");
				await endTurn(rig);
				expect(
					rig.runtime.blockers.peekInlineBlockerStaleDeliveryCount(file),
				).toBe(reached ? 1 : 0);
			} finally {
				rig.cleanup();
			}
		},
	);

	it("a cut delivery does not retire the record at the cap; the next whole one does", async () => {
		const rig = makeRig("pi-lens-3813-m2-cap-");
		try {
			const fillerFile = fillerBlocker(rig, 1000);
			const file = driftRecord(rig, "drift-a.ts");
			for (let i = 0; i < DEPENDENCY_DRIFT_MAX_DELIVERIES - 1; i++)
				rig.runtime.blockers.incrementInlineBlockerStaleDelivery(file);

			await endTurn(rig);
			expect(pending(rig, file)).toBe(true);
			expect(ledgerCount("demoted-finding-retired")).toBe(0);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 2);
			const second = await endTurn(rig);
			expect(second).toContain("drift-a.ts");
			expect(pending(rig, file)).toBe(false);
			expect(ledgerCount("demoted-finding-retired")).toBe(1);
		} finally {
			rig.cleanup();
		}
	});
});

function cascadeResult(primary: string, neighbor: string, text: string) {
	const diagnostic: Diagnostic = {
		id: "lsp:test:1",
		message: "cascade message",
		filePath: neighbor,
		line: 1,
		column: 1,
		severity: "error",
		semantic: "blocking",
		tool: "lsp",
		rule: "cascade:test",
	};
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
				diagnostics: [diagnostic],
				lspTouched: false,
			},
		],
		formatted: `Cascade errors in 1 dependent file\n${path.basename(neighbor)}: ${text}`,
	};
	return result;
}

const CASCADE_END = "ENDCASC";

describe("M3a: cascade runs vs the cap (#3813)", () => {
	// Recurrence: `consumeCascadeRuns` drains every run before the cap runs.
	it.each(CELLS)(
		"$cell: a run is consumed only when its whole section reached the message",
		async ({ filler, reached }) => {
			const rig = makeRig("pi-lens-3813-m3a-");
			try {
				const fillerFile = fillerBlocker(rig, filler);
				const primary = touch(rig, "casc-primary.ts");
				const neighbor = touch(rig, "casc-dep.ts");
				rig.runtime.appendCascadeRun({
					filePath: primary,
					result: cascadeResult(primary, neighbor, `${PAD}${CASCADE_END}`),
					neighborCount: 1,
					diagnosticCount: 1,
				});

				const first = await endTurn(rig);
				expect(first.includes(CASCADE_END)).toBe(reached);
				expect(rig.runtime.hasCascadeRuns()).toBe(!reached);

				if (!reached) {
					clearFiller(rig, fillerFile);
					nextTurn(rig, 2);
					const second = await endTurn(rig);
					expect(second).toContain(CASCADE_END);
					expect(rig.runtime.hasCascadeRuns()).toBe(false);
				}
			} finally {
				rig.cleanup();
			}
		},
	);

	// Recurrence guard for the new restore: it runs after awaits that can
	// outlive the session, so a replaced session must not receive the old
	// session's run (the shape #3512 closed for the cascade admission).
	it("does not hand a cut run back to a session that replaced the one it came from", async () => {
		const rig = makeRig("pi-lens-3813-m3a-session-");
		try {
			fillerBlocker(rig, 1000);
			const primary = touch(rig, "casc-primary.ts");
			const neighbor = touch(rig, "casc-dep.ts");
			rig.runtime.appendCascadeRun({
				filePath: primary,
				result: cascadeResult(primary, neighbor, `${PAD}${CASCADE_END}`),
				neighborCount: 1,
				diagnosticCount: 1,
			});
			await endTurn(rig, () => rig.runtime.resetForSession());
			expect(rig.runtime.hasCascadeRuns()).toBe(false);
		} finally {
			rig.cleanup();
		}
	});

	// A run feeding both the section and a coverage advisory: the advisory is
	// cut, the section fit. Only the advisory comes back; re-delivering the
	// section would show the agent the same blocker twice.
	it("re-offers only the cut coverage advisory of a run whose section was delivered", async () => {
		const rig = makeRig("pi-lens-3813-m3a-halves-");
		try {
			fillerBlocker(rig, 600);
			const primary = touch(rig, "casc-primary.ts");
			const neighbor = touch(rig, "casc-dep.ts");
			rig.runtime.appendCascadeRun({
				filePath: primary,
				result: cascadeResult(primary, neighbor, `${PAD}${CASCADE_END}`),
				neighborCount: 1,
				diagnosticCount: 1,
				indeterminate: {
					reason: "budget_truncated",
					detail: "cascade budget exhausted ENDBUD",
				},
			});
			const first = await endTurn(rig);
			expect(first).toContain(CASCADE_END);
			expect(first).not.toContain("ENDBUD");

			nextTurn(rig, 2);
			const second = await endTurn(rig);
			expect(second).toContain("ENDBUD");
			expect(second).not.toContain(CASCADE_END);
		} finally {
			rig.cleanup();
		}
	});

	// Pins the EXISTING one-turn carry bound (#1443): a run cut twice is
	// dropped by `beginTurn`, with its `cascade_carry_over_drop` record, never
	// replayed forever behind a persistent blocker.
	it("a run cut on two consecutive turns hits the carry bound instead of re-serving forever", async () => {
		const rig = makeRig("pi-lens-3813-m3a-bound-");
		try {
			const fillerFile = fillerBlocker(rig, 1000);
			const primary = touch(rig, "casc-primary.ts");
			const neighbor = touch(rig, "casc-dep.ts");
			rig.runtime.appendCascadeRun({
				filePath: primary,
				result: cascadeResult(primary, neighbor, `${PAD}${CASCADE_END}`),
				neighborCount: 1,
				diagnosticCount: 1,
			});
			await endTurn(rig);
			nextTurn(rig, 2);
			const second = await endTurn(rig);
			expect(second).not.toContain(CASCADE_END);
			expect(rig.runtime.hasCascadeRuns()).toBe(true);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 3);
			const third = await endTurn(rig);
			expect(third).not.toContain(CASCADE_END);
			expect(rig.runtime.hasCascadeRuns()).toBe(false);
		} finally {
			rig.cleanup();
		}
	});
});

const INDETERMINATE_END = "graph unavailable ENDIND: ind-primary.ts";

// #4495 round 3 (R2-2): a pending cascade neighbour whose file changed
// outside pi since its errors were checked is named once, "changed since
// checked, not re-checked", and forgotten. The forget is peek-then-commit.
describe("M3d: the cascade changed-since-checked line vs the cap (#4495)", () => {
	// Recurrence: forgetting at compose time would drop a line the cap cut,
	// and the neighbour would then go silent, which reads as resolved.
	it("a cut changed line keeps its entry and is named on the next turn, then forgotten", async () => {
		const rig = makeRig("pi-lens-4495-m3d-");
		const {
			listCascadePendingNeighbors,
			recordDeliveredCascadeNeighbor,
			resetCascadePendingNeighbors,
		} = await import("../../clients/cascade-format.js");
		// Earlier tests here deliver cascade sections into the same
		// process-wide record.
		resetCascadePendingNeighbors();
		try {
			// Written outside pi (not `touch`, which records a pi edit), after
			// the check below.
			const neighbor = path.join(rig.cwd, "casc-changed.ts");
			fs.writeFileSync(neighbor, "export const c = 1;\n");
			recordDeliveredCascadeNeighbor(
				neighbor,
				[
					{
						id: "lsp:test:1",
						message: "pending error",
						filePath: neighbor,
						line: 1,
						column: 1,
						severity: "error",
						semantic: "blocking",
						tool: "lsp",
					} as Diagnostic,
				],
				1,
				Date.now() - 60_000,
			);
			const fillerFile = fillerBlocker(rig, 1000);
			const first = await endTurn(rig);
			expect(first).not.toContain("changed since checked");
			expect(listCascadePendingNeighbors().map((e) => e.filePath)).toEqual([
				neighbor,
			]);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 2);
			const second = await endTurn(rig);
			expect(second).toContain(
				"casc-changed.ts: 1 error(s) changed since checked",
			);
			expect(listCascadePendingNeighbors()).toEqual([]);

			nextTurn(rig, 3);
			expect(await endTurn(rig)).not.toContain("casc-changed.ts");
		} finally {
			resetCascadePendingNeighbors();
			rig.cleanup();
		}
	});
});

describe("M3b: cascade coverage advisories vs the cap (#3813)", () => {
	// #5055 recurrence: each coverage bucket owns its own holdAdvisory call, so a
	// bucket added without one drops its advisory when the cap cuts it.
	it.each(
		CELLS.flatMap((cell) =>
			["graph_degraded", "unresolved_reference"].map((reason) => ({
				...cell,
				reason,
			})),
		),
	)(
		"$cell: a $reason run is consumed only when its advisory reached the message",
		async ({ filler, reached, reason }) => {
			const rig = makeRig("pi-lens-3813-m3b-");
			try {
				const fillerFile = fillerBlocker(rig, filler);
				const primary = touch(rig, "ind-primary.ts");
				rig.runtime.appendCascadeRun({
					filePath: primary,
					result: undefined,
					neighborCount: 0,
					diagnosticCount: 0,
					skipReason: "indeterminate",
					indeterminate: {
						reason: reason as "graph_degraded" | "unresolved_reference",
						detail: `graph unavailable ENDIND`,
					},
				});

				const first = await endTurn(rig);
				expect(first.includes(INDETERMINATE_END)).toBe(reached);
				expect(rig.runtime.hasCascadeRuns()).toBe(!reached);

				if (!reached) {
					clearFiller(rig, fillerFile);
					nextTurn(rig, 2);
					expect(await endTurn(rig)).toContain(INDETERMINATE_END);
				}
			} finally {
				rig.cleanup();
			}
		},
	);
});

const RUNNER_END = "ENDRUN";

function runnerDiagnostic(file: string, message: string): Diagnostic {
	return {
		id: "rf1",
		message,
		filePath: file,
		line: 1,
		column: 1,
		severity: "warning",
		semantic: "warning",
		tool: "slow-runner",
		rule: "r1",
	};
}

/** Defer a settled runner result for a file whose mtime predates the mark. */
function deferSettled(
	rig: Rig,
	name: string,
	result: Parameters<typeof deferRunnerFindings>[0]["promise"] extends Promise<
		infer R
	>
		? R
		: never,
	runnerId = "slow-runner",
): string {
	const file = touch(rig, name);
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(file, past, past);
	deferRunnerFindings({
		filePath: file,
		cwd: rig.cwd,
		projectRoot: rig.cwd,
		runnerId,
		markedAtMs: Date.now(),
		promise: Promise.resolve(result),
	});
	return file;
}

describe("M3c: late runner findings vs the cap (#3813)", () => {
	// Recurrence: `drainPendingRunnerFindings` removes a settled entry for good.
	it.each(CELLS)(
		"$cell: a settled result is consumed only when its whole part reached the message",
		async ({ filler, reached }) => {
			const rig = makeRig("pi-lens-3813-m3c-");
			try {
				const fillerFile = fillerBlocker(rig, filler);
				const file = path.join(rig.cwd, "run-a.ts");
				deferSettled(rig, "run-a.ts", {
					status: "succeeded",
					semantic: "warning",
					diagnostics: [runnerDiagnostic(file, `${PAD}${RUNNER_END}`)],
				});

				const first = await endTurn(rig);
				expect(first.includes(RUNNER_END)).toBe(reached);
				expect(pendingRunnerFindingsSize()).toBe(reached ? 0 : 1);

				if (!reached) {
					clearFiller(rig, fillerFile);
					nextTurn(rig, 2);
					expect(await endTurn(rig)).toContain(RUNNER_END);
					expect(pendingRunnerFindingsSize()).toBe(0);
				}
			} finally {
				rig.cleanup();
			}
		},
	);

	it("a cut broken-runner note is re-offered", async () => {
		const rig = makeRig("pi-lens-3813-m3c-failed-");
		try {
			const fillerFile = fillerBlocker(rig, 1000);
			deferSettled(rig, "run-a.ts", {
				status: "failed",
				semantic: "warning",
				diagnostics: [],
				failureKind: "timeout",
				failureMessage: `${PAD}ENDFAIL`,
			});
			expect(await endTurn(rig)).not.toContain("ENDFAIL");
			expect(pendingRunnerFindingsSize()).toBe(1);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 2);
			expect(await endTurn(rig)).toContain("ENDFAIL");
		} finally {
			rig.cleanup();
		}
	});

	it("a cut skipped-runner note is re-offered on the next turn (#6145)", async () => {
		const rig = makeRig("pi-lens-3813-m3c-skipped-");
		try {
			const fillerFile = fillerBlocker(rig, 1000);
			deferSettled(rig, "run-a.ts", {
				status: "skipped",
				semantic: "none",
				diagnostics: [],
				skipReason: "not-installed",
			});
			expect(await endTurn(rig)).not.toContain(
				"Deferred runner slow-runner skipped",
			);
			expect(pendingRunnerFindingsSize()).toBe(1);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 2);
			const second = await endTurn(rig);
			expect(second).toContain("Deferred runner slow-runner skipped");
			expect(second).toContain("not installed");

			// #6368 round 3 (V3-F2): once delivered, the same cause stays quiet on a
			// later turn; base's per-turn set rendered it again.
			nextTurn(rig, 3);
			deferSettled(rig, "run-b.ts", {
				status: "skipped",
				semantic: "none",
				diagnostics: [],
				skipReason: "not-installed",
			});
			deferSettled(
				rig,
				"run-c.ts",
				{
					status: "skipped",
					semantic: "none",
					diagnostics: [],
					skipReason: "not-installed",
				},
				"other-runner",
			);
			const third = await endTurn(rig);
			expect(third).toContain("Deferred runner other-runner skipped");
			expect(third).not.toContain("Deferred runner slow-runner skipped");
		} finally {
			rig.cleanup();
		}
	});

	it("re-offers a live secondary's cut skipped-runner note after the primary resets mid-turn (#6145)", async () => {
		const rig = makeRig("pi-lens-3813-m3c-skipped-secondary-");
		const secondary = beginScope({ role: "secondary" });
		const secondarySession = "secondary-3813-skip";
		try {
			const fillerFile = fillerBlocker(rig, 1000, secondarySession);
			rig.cacheManager.addModifiedRange(
				fillerFile,
				{ start: 1, end: 1 },
				false,
				rig.cwd,
				secondarySession,
			);
			deferSettled(rig, "run-a.ts", {
				status: "skipped",
				semantic: "none",
				diagnostics: [],
				skipReason: "not-installed",
			});
			const deps = {
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
				sessionId: secondarySession,
				sessionScope: secondary,
			};
			await handleTurnEnd({
				...deps,
				knipClient: {
					...deps.knipClient,
					analyze: async () => {
						rig.runtime.resetForSession();
						return EMPTY_KNIP_RESULT;
					},
				},
			});
			const first =
				consumeTurnEndFindings(
					rig.cacheManager,
					rig.cwd,
					rig.runtime,
					secondarySession,
				)?.messages?.[0]?.content ?? "";
			expect(first).not.toContain("Deferred runner slow-runner skipped");
			expect(pendingRunnerFindingsSize()).toBe(1);

			rig.runtime.blockers.clearInlineBlockers(
				fillerFile,
				rig.runtime.nextWriteIndex(),
			);
			rig.runtime.beginTurn(secondarySession);
			rig.cacheManager.addModifiedRange(
				fillerFile,
				{ start: 1, end: 1 },
				false,
				rig.cwd,
				secondarySession,
			);
			await handleTurnEnd(deps);
			const second =
				consumeTurnEndFindings(
					rig.cacheManager,
					rig.cwd,
					rig.runtime,
					secondarySession,
				)?.messages?.[0]?.content ?? "";
			expect(second).toContain("Deferred runner slow-runner skipped");
			expect(second).toContain("not installed");
		} finally {
			retireScope(secondary, "test");
			rig.cleanup();
		}
	});

	it("drops a cut skipped-runner note owned by the replaced primary but the next turn still renders it (#6145)", async () => {
		const rig = makeRig("pi-lens-3813-m3c-skipped-owner-");
		const secondary = beginScope({ role: "secondary" });
		const secondarySession = "secondary-3813-skip-owner";
		try {
			const fillerFile = fillerBlocker(rig, 1000, secondarySession);
			rig.cacheManager.addModifiedRange(
				fillerFile,
				{ start: 1, end: 1 },
				false,
				rig.cwd,
				secondarySession,
			);
			const owner = rig.runtime.captureSessionGeneration();
			const file = touch(rig, "run-a.ts");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
			deferRunnerFindings({
				filePath: file,
				cwd: rig.cwd,
				projectRoot: rig.cwd,
				runnerId: "slow-runner",
				markedAtMs: Date.now(),
				promise: Promise.resolve({
					status: "skipped",
					semantic: "none",
					diagnostics: [],
					skipReason: "not-installed",
				}),
				session: owner,
				sessionId: secondarySession,
			});
			const deps = {
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
				sessionId: secondarySession,
				sessionScope: secondary,
			};
			await handleTurnEnd({
				...deps,
				knipClient: {
					...deps.knipClient,
					analyze: async () => {
						rig.runtime.resetForSession();
						return EMPTY_KNIP_RESULT;
					},
				},
			});
			const first =
				consumeTurnEndFindings(
					rig.cacheManager,
					rig.cwd,
					rig.runtime,
					secondarySession,
				)?.messages?.[0]?.content ?? "";
			expect(first).not.toContain("Deferred runner slow-runner skipped");
			expect(pendingRunnerFindingsSize()).toBe(0);

			rig.runtime.blockers.clearInlineBlockers(
				fillerFile,
				rig.runtime.nextWriteIndex(),
			);
			rig.runtime.beginTurn(secondarySession);
			rig.cacheManager.addModifiedRange(
				fillerFile,
				{ start: 1, end: 1 },
				false,
				rig.cwd,
				secondarySession,
			);
			deferSettled(rig, "run-b.ts", {
				status: "skipped",
				semantic: "none",
				diagnostics: [],
				skipReason: "not-installed",
			});
			await handleTurnEnd(deps);
			const second =
				consumeTurnEndFindings(
					rig.cacheManager,
					rig.cwd,
					rig.runtime,
					secondarySession,
				)?.messages?.[0]?.content ?? "";
			expect(second).toContain("Deferred runner slow-runner skipped");
		} finally {
			retireScope(secondary, "test");
			rig.cleanup();
		}
	});

	it("an entry whose note fit and findings were cut re-offers only the findings", async () => {
		const rig = makeRig("pi-lens-3813-m3c-split-");
		try {
			// The broken-runner note is ~100 chars and fits; the findings do not.
			const fillerFile = fillerBlocker(rig, 760);
			const file = path.join(rig.cwd, "run-a.ts");
			deferSettled(rig, "run-a.ts", {
				status: "failed",
				semantic: "warning",
				failureKind: "timeout",
				failureMessage: "boom",
				diagnostics: [runnerDiagnostic(file, `${PAD}${RUNNER_END}`)],
			});
			const first = await endTurn(rig);
			expect(first).toContain("Deferred runner slow-runner failed");
			expect(first).not.toContain(RUNNER_END);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 2);
			const second = await endTurn(rig);
			expect(second).toContain(RUNNER_END);
			expect(second).not.toContain("Deferred runner slow-runner failed");
		} finally {
			rig.cleanup();
		}
	});
	// #3796 item 3. Recurrence prevented: the requeued findings kept `failed`
	// but lost the kind, so once a kindless `failed` read as broken the next
	// turn end announced a runner failure that never happened.
	it("re-offers a cut findings-failed entry's findings without a broken-runner note", async () => {
		const rig = makeRig("pi-lens-3813-m3c-findings-failed-");
		try {
			const fillerFile = fillerBlocker(rig, 1000);
			const file = path.join(rig.cwd, "run-a.ts");
			deferSettled(rig, "run-a.ts", {
				status: "failed",
				semantic: "warning",
				failureKind: "blocking_diagnostics",
				diagnostics: [runnerDiagnostic(file, `${PAD}${RUNNER_END}`)],
			});
			const first = await endTurn(rig);
			expect(first).not.toContain(RUNNER_END);
			expect(pendingRunnerFindingsSize()).toBe(1);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 2);
			const second = await endTurn(rig);
			expect(second).toContain(RUNNER_END);
			expect(second).not.toContain("Deferred runner slow-runner failed");
		} finally {
			rig.cleanup();
		}
	});

	it("re-offers a failed entry's note and findings once each when both were cut", async () => {
		const rig = makeRig("pi-lens-3813-m3c-both-");
		try {
			const fillerFile = fillerBlocker(rig, 1000);
			const file = path.join(rig.cwd, "run-a.ts");
			deferSettled(rig, "run-a.ts", {
				status: "failed",
				semantic: "warning",
				failureKind: "timeout",
				failureMessage: "boom",
				diagnostics: [runnerDiagnostic(file, `${PAD}${RUNNER_END}`)],
			});
			await endTurn(rig);
			expect(pendingRunnerFindingsSize()).toBe(2);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 2);
			const second = await endTurn(rig);
			expect(second.split(RUNNER_END)).toHaveLength(2);
			expect(second.split("Deferred runner slow-runner failed")).toHaveLength(
				2,
			);
		} finally {
			rig.cleanup();
		}
	});

	// The stale half of a result is dropped, and recorded, when it is drained.
	// A cut part hands back only the live half so the drop is not recorded
	// again on the next drain.
	it("does not record a result's stale findings a second time when the live part was cut", async () => {
		const rig = makeRig("pi-lens-3813-m3c-stale-");
		try {
			const fillerFile = fillerBlocker(rig, 1000);
			const live = touch(rig, "run-live.ts");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(live, past, past);
			// Marked now; the second file is edited AFTER the mark, so its
			// finding is stale at the freshness gate.
			const drifted = touch(rig, "run-drifted.ts");
			const future = new Date(Date.now() + 60_000);
			fs.utimesSync(drifted, future, future);
			deferRunnerFindings({
				filePath: live,
				cwd: rig.cwd,
				projectRoot: rig.cwd,
				runnerId: "slow-runner",
				markedAtMs: Date.now(),
				promise: Promise.resolve({
					status: "succeeded",
					semantic: "warning",
					diagnostics: [
						runnerDiagnostic(live, `${PAD}${RUNNER_END}`),
						{ ...runnerDiagnostic(drifted, "drifted"), id: "rf2" },
					],
				}),
			});
			await endTurn(rig);
			expect(ledgerCount("runner-findings-stale")).toBe(1);

			clearFiller(rig, fillerFile);
			nextTurn(rig, 2);
			expect(await endTurn(rig)).toContain(RUNNER_END);
			expect(ledgerCount("runner-findings-stale")).toBe(1);
		} finally {
			rig.cleanup();
		}
	});

	// Guard for the suppressed arm, not a regression: an identical message the
	// agent already holds still settles what fit in it (that IS delivered
	// text), so the result is not queued again to re-offer an identical
	// message forever. Passes on the pre-fix code by design.
	it("a dedupe-suppressed identical turn still consumes a fitting result", async () => {
		const rig = makeRig("pi-lens-3813-m3c-dedupe-");
		try {
			const run = () => {
				const file = path.join(rig.cwd, "run-a.ts");
				deferSettled(rig, "run-a.ts", {
					status: "succeeded",
					semantic: "warning",
					diagnostics: [runnerDiagnostic(file, `stable ${RUNNER_END}`)],
				});
			};
			run();
			expect(await endTurn(rig)).toContain(RUNNER_END);

			rig.runtime.beginTurn();
			run();
			expect(await endTurn(rig)).toBe("");
			expect(pendingRunnerFindingsSize()).toBe(0);
		} finally {
			rig.cleanup();
		}
	});

	// #3824 S3: the session-carry requeue through the REAL production trigger.
	// The unit replay in runner-collect-later.test.ts calls drain/requeue
	// directly; this drives the cap cut, the delivery hold's `onHeld` requeue
	// and the successor's own `handleTurnEnd`, so the scope fence is proven at
	// the entry point production uses, not a parallel helper.
	it("drops a requeued result at a successor scope's turn end after its owner retired (#3758/#3813)", async () => {
		const rig = makeRig("pi-lens-3813-m3c-scope-");
		try {
			const fillerFile = fillerBlocker(rig, 1000);
			const file = touch(rig, "run-scope.ts");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
			// The producer's captured handle, taken before its work settled.
			const handle = rig.runtime.captureSessionGeneration();
			deferRunnerFindings({
				filePath: file,
				cwd: rig.cwd,
				projectRoot: rig.cwd,
				runnerId: "slow-runner",
				markedAtMs: Date.now(),
				promise: Promise.resolve({
					status: "succeeded",
					semantic: "warning",
					diagnostics: [runnerDiagnostic(file, `${PAD}${RUNNER_END}`)],
				}),
				session: handle,
			});

			// The cap cut the part; the hold handed the settled result back.
			expect(await endTurn(rig)).not.toContain(RUNNER_END);
			expect(pendingRunnerFindingsSize()).toBe(1);
			clearFiller(rig, fillerFile);
			// `/new` retires the scope before the next session_start clears the
			// store. The successor's turn end drains an entry whose handle has
			// retired, so it must be dropped with its counted row, not delivered.
			rig.runtime.resetForSession();
			nextTurn(rig, 2);
			expect(await endTurn(rig)).not.toContain(RUNNER_END);
			expect(pendingRunnerFindingsSize()).toBe(0);
			expect(ledgerCount("generation-guard-stale-write")).toBeGreaterThan(0);
		} finally {
			rig.cleanup();
		}
	});
});

const AUX_END = "ENDAUX";

function auxDiag(line: number, message: string) {
	return {
		range: {
			start: { line, character: 0 },
			end: { line, character: 10 },
		},
		severity: 2 as const,
		code: "rule-x",
		source: "opengrep",
		message,
	};
}

function markAux(rig: Rig, name: string): string {
	const file = touch(rig, name);
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(file, past, past);
	markPendingAuxiliaryCoverage(file, ["opengrep"], Date.now() - 2000);
	readCachedDiagnosticsForServers.mockImplementation(
		async () =>
			new Map([
				[
					"opengrep",
					{
						diags: [auxDiag(0, `${PAD}${AUX_END}`)],
						publishedAt: Date.now(),
					},
				],
			]),
	);
	return file;
}

describe("M3d: late auxiliary coverage vs the cap (#3813)", () => {
	// Recurrence: `drainPendingAuxiliaryCoverage` clears the whole store.
	it.each(CELLS)(
		"$cell: a pair is consumed only when its whole part reached the message",
		async ({ filler, reached }) => {
			const rig = makeRig("pi-lens-3813-m3d-");
			try {
				const fillerFile = fillerBlocker(rig, filler);
				markAux(rig, "aux-a.ts");

				const first = await endTurn(rig);
				expect(first.includes(AUX_END)).toBe(reached);
				expect(pendingAuxiliaryCoverageSize()).toBe(reached ? 0 : 1);

				if (!reached) {
					clearFiller(rig, fillerFile);
					nextTurn(rig, 2);
					expect(await endTurn(rig)).toContain(AUX_END);
					expect(pendingAuxiliaryCoverageSize()).toBe(0);
				}
			} finally {
				rig.cleanup();
			}
		},
	);

	// RECURRENCE GUARDED: #6623 F2. A cut answer was put back under the re-arm
	// TTL and ceiling of an answer that is still due, so a row the agent had
	// never read was dropped after five minutes, or after eight full messages.
	it("keeps a cut answer past the re-arm time limit, and tells it", async () => {
		process.env.PI_LENS_LATE_AUX_REARM_TTL_MS = "1";
		try {
			const rig = makeRig("pi-lens-3813-m3d-ttl-");
			try {
				const filler = fillerBlocker(rig, 1000);
				// Marked two seconds ago, so one millisecond of TTL is long past.
				markAux(rig, "aux-a.ts");
				expect(await endTurn(rig)).toContain("held for the next turn");
				expect(pendingAuxiliaryCoverageSize()).toBe(1);
				clearFiller(rig, filler);
				nextTurn(rig, 2);
				expect(await endTurn(rig)).toContain(AUX_END);
				expect(pendingAuxiliaryCoverageSize()).toBe(0);
			} finally {
				rig.cleanup();
			}
		} finally {
			delete process.env.PI_LENS_LATE_AUX_REARM_TTL_MS;
		}
	});

	it("keeps an answer cut on every turn, and tells it once when there is room", async () => {
		const rig = makeRig("pi-lens-3813-m3d-bound-");
		try {
			markAux(rig, "aux-a.ts");
			const turns = MAX_LATE_AUX_REARMS + 2;
			let filler = "";
			for (let turn = 1; turn <= turns; turn++) {
				nextTurn(rig, turn);
				// A blocker delivered in full 3 times collapses to a one-line pointer
				// (#5532), which would free the pair; raising it afresh each turn keeps
				// the premise, a filler that fills the message on every turn.
				filler = fillerBlocker(rig, 1000);
				expect(await endTurn(rig)).not.toContain(AUX_END);
				expect(pendingAuxiliaryCoverageSize()).toBe(1);
			}
			clearFiller(rig, filler);
			nextTurn(rig, turns + 1);
			expect(await endTurn(rig)).toContain(AUX_END);
			expect(pendingAuxiliaryCoverageSize()).toBe(0);
			nextTurn(rig, turns + 2);
			expect(await endTurn(rig)).not.toContain(AUX_END);
		} finally {
			rig.cleanup();
		}
	});

	// r1 F3: the row that says what a turn did with its pairs is written
	// before the cap runs, so a re-arm made by a hold needs its own row, or
	// `pendingAfter` reads 0 for a pair that is still pending.
	it("logs the hold's re-arm and the store size after it settles", async () => {
		const rig = makeRig("pi-lens-3813-m3d-row-");
		try {
			fillerBlocker(rig, 1000);
			markAux(rig, "aux-a.ts");
			await endTurn(rig);
			const row = logLatency.mock.calls
				.map((call) => call[0])
				.find((entry: any) => entry?.phase === "late_auxiliary_holds");
			expect(row?.metadata).toMatchObject({ rearmed: 1, pendingAfter: 1 });
		} finally {
			rig.cleanup();
		}
	});
});

/**
 * #4161: `handleTurnEnd` captured its session at entry and drained the hold
 * stores after several awaits. A session replaced inside that window (`/new`,
 * a resume) left the old turn draining the NEW session's state; settle then
 * skipped the restore for the stale session, so a cut item was gone. Every
 * case replaces the session between the turn's entry and a drain, then asks
 * the successor's own stores and its next turn.
 */
describe("#4161: a turn whose session was replaced drains nothing of its successor's", () => {
	const SUCCESSOR = "session-4161-successor";
	const runEnd = (name: string) => `${PAD}END-${name}`;

	function cascadeRun(rig: Rig, name: string) {
		const primary = touch(rig, `${name}.ts`);
		const neighbor = touch(rig, `${name}-dep.ts`);
		return {
			filePath: primary,
			result: cascadeResult(primary, neighbor, runEnd(name)),
			neighborCount: 1,
			diagnosticCount: 1,
		};
	}

	/** The successor's `session_start` reset plus its own identity. */
	function replace(rig: Rig): void {
		rig.runtime.resetForSession();
		rig.runtime.setTelemetryIdentity({ sessionId: SUCCESSOR });
	}

	function staleWriteSubjects(): string[] {
		return getDegradationSummary()
			.filter((entry) => entry.kind === "generation-guard-stale-write")
			.flatMap((entry) => entry.latestReasons.map((r) => r.subject));
	}

	/** The drain's one `late_auxiliary_findings` row for the turn. */
	function lateAuxRow(): any {
		return logLatency.mock.calls
			.map((call) => call[0])
			.find((entry: any) => entry?.phase === "late_auxiliary_findings");
	}

	// Recurrence: REVIEW_4155 F1. The replacement lands at the turn's first
	// await; the successor records a blocker that cuts every later part, a
	// built cascade run, and a compute still parked for the settle.
	it("leaves the successor's cascade run and parked compute for the successor's own turn", async () => {
		const rig = makeRig("pi-lens-4161-cascade-");
		try {
			touch(rig, "old-edit.ts");
			let successorFiller = "";
			queueMicrotask(() => {
				replace(rig);
				successorFiller = fillerBlocker(rig, 1000);
				rig.runtime.appendCascadeRun(cascadeRun(rig, "succ-built"));
				rig.runtime.appendCascadePromise(
					Promise.resolve(cascadeRun(rig, "succ-pending")),
					rig.runtime.captureSessionGeneration(),
					path.join(rig.cwd, "succ-pending.ts"),
				);
			});
			await endTurn(rig);

			clearFiller(rig, successorFiller);
			nextTurn(rig, 2);
			const successorTurn = await endTurn(rig);
			expect(successorTurn).toContain("END-succ-built");
			expect(successorTurn).toContain("END-succ-pending");
			expect(staleWriteSubjects()).toEqual(
				expect.arrayContaining([
					"runtime-session:cascade-settle",
					"runtime-session:turn-end:cascade-runs",
				]),
			);
		} finally {
			rig.cleanup();
		}
	});

	// Recurrence: REVIEW_4155 F1, the reviewer's window. The replacement lands
	// inside the cascade settle's await: the old session's compute settles
	// there, and the successor appends its own run.
	it("keeps the successor's run and drops the replaced session's compute that settles inside the settle wait", async () => {
		const rig = makeRig("pi-lens-4161-settle-");
		try {
			fillerBlocker(rig, 1000);
			const oldRun = cascadeRun(rig, "old-pending");
			const settled = Promise.resolve(oldRun);
			// `settleCascadeRuns` attaches the first `.then` when it takes the
			// compute; the hook replaces the session in the next microtask, while
			// the settle awaits.
			const then = settled.then.bind(settled);
			let taken = false;
			(settled as any).then = (onFulfilled: any, onRejected: any) => {
				if (!taken) {
					taken = true;
					queueMicrotask(() => {
						replace(rig);
						rig.runtime.appendCascadeRun(cascadeRun(rig, "succ-built"));
					});
				}
				return then(onFulfilled, onRejected);
			};
			rig.runtime.appendCascadePromise(
				settled,
				rig.runtime.captureSessionGeneration(),
				oldRun.filePath,
			);
			await endTurn(rig);
			expect(taken).toBe(true);

			const pendingAfter = rig.runtime
				.consumeCascadeRuns()
				.map((run) => path.basename(run.filePath));
			expect(pendingAfter).toEqual(["succ-built.ts"]);
			expect(staleWriteSubjects()).toEqual(
				expect.arrayContaining(["runtime-session:turn-end:cascade-runs"]),
			);
			expect(
				getDegradationSummary()
					.find((entry) => entry.kind === "cascade-owner-unresolved")
					?.latestReasons.map((r) => r.subject),
			).toContain("runtime-coordinator:retired");
			expect(
				getDegradationSummary()
					.find((entry) => entry.kind === "generation-guard-stale-write")
					?.latestReasons.map((r) => r.subject),
			).not.toContain(`runtime-session:${oldRun.filePath}`);
		} finally {
			rig.cleanup();
		}
	});

	// Recurrence: the late-auxiliary drain sits after every scan await. The
	// replacement lands in the knip scan, after the old turn read its blocker
	// (which cuts the part), and the successor marks its own pair.
	it("leaves the successor's late-auxiliary pair pending", async () => {
		const rig = makeRig("pi-lens-4161-aux-drain-");
		try {
			fillerBlocker(rig, 1000);
			touch(rig, "old-edit.ts");
			await endTurn(rig, () => {
				replace(rig);
				markAux(rig, "succ-aux.ts");
			});
			expect(pendingAuxiliaryCoverageSize()).toBe(1);
			expect(staleWriteSubjects()).toContain(
				"runtime-session:turn-end:late-aux",
			);
		} finally {
			rig.cleanup();
		}
	});

	// Recurrence: the probe-failure re-arm runs after the probe's await. A
	// replacement inside it must not hand the old session's pair to the
	// successor, whose session_start emptied this store.
	it("does not re-arm the replaced session's pair into its successor", async () => {
		const rig = makeRig("pi-lens-4161-aux-rearm-");
		try {
			const file = markAux(rig, "old-aux.ts");
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				replace(rig);
				throw new Error("probe failed");
			});
			await endTurn(rig);
			expect(pendingAuxiliaryCoverageSize()).toBe(0);
			expect(staleWriteSubjects()).toContain(
				"runtime-session:turn-end:late-aux-rearm",
			);
			// Recurrence (#4168 review F2): the dropped re-arm was still counted,
			// so the row read `rearmed: 1` beside `pendingAfter: 0`.
			expect(lateAuxRow()?.metadata).toMatchObject({
				rearmed: 0,
				pendingAfter: 0,
			});
			expect(file).toContain("old-aux.ts");
		} finally {
			rig.cleanup();
		}
	});

	// Recurrence (#4168 review F3): one stale-write subject per pair let a
	// replaced turn's pairs push every other subject out of the kind's
	// 20-entry window. The store is one subject; its count carries N.
	it("records the replaced turn's dropped re-arms under one subject for the store", async () => {
		const rig = makeRig("pi-lens-4161-aux-rearm-subject-");
		try {
			markAux(rig, "old-aux-a.ts");
			markAux(rig, "old-aux-b.ts");
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				replace(rig);
				throw new Error("probe failed");
			});
			await endTurn(rig);
			expect(pendingAuxiliaryCoverageSize()).toBe(0);
			expect(
				staleWriteSubjects().filter((subject) =>
					subject.includes("late-aux-rearm"),
				),
			).toEqual(["runtime-session:turn-end:late-aux-rearm"]);
		} finally {
			rig.cleanup();
		}
	});

	// Recurrence (#4168 verify R2-F1, probe S1): round 2 judged a concurrent
	// secondary's drains AND settle by the secondary's own scope. A secondary
	// that drained the primary's run and then ended before settle skipped the
	// restore, so the primary's cut run was lost (head `[]`, master
	// `["primary-built.ts"]`). The store is the coordinator's, so its fence is
	// the coordinator's scope, which is live: settle restores it for the primary.
	it("a secondary that drained the primary's cut run and then ended before settle restores it for the primary", async () => {
		const rig = makeRig("pi-lens-4161-secondary-s1-");
		try {
			// The secondary's own blocker fills its message, so its part cuts the
			// run (#4921: the primary's would not reach the secondary's turn end).
			fillerBlocker(rig, 1000, "secondary-4161");
			rig.runtime.appendCascadeRun(cascadeRun(rig, "primary-built"));
			const secondary = beginScope({ role: "secondary" });
			await handleTurnEnd({
				// The knip await sits after `consumeCascadeRuns`, so the retirement
				// lands between the drain and settle.
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd, () =>
					retireScope(secondary, "shutdown"),
				),
				sessionId: "secondary-4161",
				sessionScope: secondary,
			});
			expect(
				rig.runtime
					.consumeCascadeRuns()
					.map((run) => path.basename(run.filePath)),
			).toEqual(["primary-built.ts"]);
			expect(staleWriteSubjects()).toEqual([]);
		} finally {
			rig.cleanup();
		}
	});

	// Recurrence (#4168 verify R2-F1, probe S4): the same window on the
	// late-auxiliary store. The secondary drained the primary's pair, its scope
	// ended inside the probe's await, and the still-scanning re-arm was fenced
	// off (head 0, master 1). The store is the module's, shared through the
	// coordinator, so the coordinator's live scope lets the re-arm land.
	it("a secondary that drained the primary's aux pair and then ended before settle re-arms it for the primary", async () => {
		const rig = makeRig("pi-lens-4161-secondary-s4-");
		try {
			markAux(rig, "primary-aux.ts");
			const secondary = beginScope({ role: "secondary" });
			// Alive but not yet published: the drain's own still-scanning branch
			// re-arms the pair after this await.
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				retireScope(secondary, "shutdown");
				return new Map([["opengrep", { diags: [] }]]);
			});
			await handleTurnEnd({
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
				sessionId: "secondary-4161",
				sessionScope: secondary,
			});
			expect(pendingAuxiliaryCoverageSize()).toBe(1);
			expect(lateAuxRow()?.metadata).toMatchObject({
				rearmed: 1,
				pendingAfter: 1,
			});
			expect(staleWriteSubjects()).toEqual([]);
		} finally {
			rig.cleanup();
		}
	});

	// Recurrence (#4168 verify R2-F2): the "re-arm counted only when it landed"
	// guard was pinned at the probe-failure site alone; making the count
	// unconditional at the other three sites stayed green. One row per site:
	// the replacement lands inside the probe's await, the probe's answer steers
	// the drain into that site's branch, and the row must not claim a re-arm
	// (or a stuck pair) the fence dropped.
	const REARM_SITES = [
		{
			site: "notify-stall",
			markedAgoMs: 2000,
			// The LSP service's teardown status for a pair marked before it.
			probe: () =>
				new Map([
					[
						"opengrep",
						{ diags: [], notifyStallDemoted: true, demotedAt: Date.now() },
					],
				]),
		},
		{
			site: "still-scanning",
			markedAgoMs: 2000,
			// Alive, nothing published yet.
			probe: () => new Map([["opengrep", { diags: [] }]]),
		},
		{
			site: "stale-gate",
			// The file's mtime (now) is past a mark this old, so every finding
			// the probe answers is stale and the drain re-arms with the baseline.
			markedAgoMs: 60_000,
			probe: () =>
				new Map([
					[
						"opengrep",
						{ diags: [auxDiag(0, "stale body")], publishedAt: Date.now() },
					],
				]),
		},
	] as const;

	it.each(REARM_SITES)(
		"does not count a re-arm the fence dropped at the $site site",
		async ({ site, markedAgoMs, probe }) => {
			const rig = makeRig(`pi-lens-4161-aux-rearm-${site}-`);
			try {
				const file = touch(rig, "old-aux.ts");
				markPendingAuxiliaryCoverage(
					file,
					["opengrep"],
					Date.now() - markedAgoMs,
				);
				readCachedDiagnosticsForServers.mockImplementation(async () => {
					replace(rig);
					return probe();
				});
				await endTurn(rig);
				expect(pendingAuxiliaryCoverageSize()).toBe(0);
				expect(staleWriteSubjects()).toContain(
					"runtime-session:turn-end:late-aux-rearm",
				);
				expect(lateAuxRow()?.metadata).toMatchObject({
					rearmed: 0,
					pendingAfter: 0,
					stuckPairs: [],
				});
			} finally {
				rig.cleanup();
			}
		},
	);

	// No-drop direction (shape 54): without a replacement the same turn still
	// drains, settles and restores (the reviewer's control, `[Y, X]`).
	it("restores both cut runs when no replacement lands", async () => {
		const rig = makeRig("pi-lens-4161-control-");
		try {
			fillerBlocker(rig, 1000);
			const oldRun = cascadeRun(rig, "old-pending");
			rig.runtime.appendCascadePromise(
				Promise.resolve(oldRun),
				rig.runtime.captureSessionGeneration(),
				oldRun.filePath,
			);
			rig.runtime.appendCascadeRun(cascadeRun(rig, "old-built"));
			await endTurn(rig);
			expect(
				rig.runtime
					.consumeCascadeRuns()
					.map((run) => path.basename(run.filePath))
					.sort(),
			).toEqual(["old-built.ts", "old-pending.ts"]);
			expect(staleWriteSubjects()).toEqual([]);
		} finally {
			rig.cleanup();
		}
	});
});

describe("F6: a resolved retirement the signature dedupe would suppress (#3813)", () => {
	// Recurrence (#3776 verify r3 F6): an identical second retirement on
	// consecutive turns (same file, count and ordinal) was consumed by the
	// coordinator and then silenced by the last-delivery signature.
	it("delivers the second identical retirement; it is a new event", async () => {
		const rig = makeRig("pi-lens-3813-f6-");
		try {
			const line =
				"Resolved this turn: a.ts (2 blocker(s) cleared by the 5th write)";
			const retire = () => {
				const target = touch(rig, "a.ts", "const a = 1;\nconst b = 2;\n");
				rig.runtime.blockers.recordInlineBlockers(
					target,
					"🔴 STOP — 2 issue(s) must be fixed:\n  L1: b0\n  L2: b1",
					3,
					["lsp"],
					[1, 2],
				);
				rig.runtime.blockers.clearInlineBlockers(target, 5);
			};
			retire();
			expect(await endTurn(rig)).toContain(line);

			rig.runtime.beginTurn();
			retire();
			expect(await endTurn(rig)).toContain(line);
		} finally {
			rig.cleanup();
		}
	});
});

describe("F21: the dedupe rewrite owns the record it writes (#4733 r5)", () => {
	// RECURRENCE GUARDED: #4733 r5 F21. The repeated-findings rewrite at turn end
	// kept the stored owner while it wrote only this session's sections. When
	// another session had written over the record, this session's own fix then
	// read the record as foreign, latched `session_mismatch`, and every commit
	// stayed refused.
	// #4738: the other session's section of the same file is that session's and
	// is carried, so this session's own fix leaves it; a whole-file clean check
	// of the file then clears it and opens the gate.
	it("a repeated turn end over another session's record stamps this session, so its own fix leaves only the other session's section", async () => {
		const rig = makeRig("pi-lens-4733-f21-");
		try {
			rig.lensGuard = true;
			const source = "eval(x);\n";
			const blocker = () => {
				const file = touch(rig, "a.ts", source);
				rig.runtime.blockers.recordInlineBlockers(
					file,
					"🔴 STOP — 1 issue(s) must be fixed:\n  L1: eval() is banned",
					rig.runtime.nextWriteIndex(),
					["ast-grep"],
					[1],
				);
				return file;
			};
			const file = blocker();
			expect(await endTurn(rig)).toContain("eval() is banned");
			const record = () =>
				rig.cacheManager.readCache<{
					sessionId?: string;
					carriedBlockers?: Array<{ sessionId: string }>;
				}>("turn-end-findings", rig.cwd, Number.POSITIVE_INFINITY)?.data;
			// Another session writes over the record after this turn end.
			rig.cacheManager.writeCache(
				"turn-end-findings",
				{ ...record(), sessionId: "another-session" },
				rig.cwd,
			);
			rig.runtime.beginTurn();
			blocker();
			// The same findings again: the dedupe rewrites the record.
			await endTurn(rig);
			expect(record()?.sessionId).toBe(SESSION);
			expect(
				record()?.carriedBlockers?.map((partition) => partition.sessionId),
			).toEqual(["another-session"]);
			// The fix: this session retires its own entry, with no whole-file verdict.
			rig.runtime.blockers.clearInlineBlockers(
				file,
				rig.runtime.nextWriteIndex(),
			);
			syncGitGuardRecord(rig.runtime, rig.cacheManager, rig.cwd, file);
			// Only the other session's section is left, and it is still theirs.
			expect(record()?.sessionId).toBe("another-session");
			expect(record()?.carriedBlockers).toBeUndefined();
			const refusal = evaluateGitGuard(rig.runtime, rig.cacheManager, rig.cwd);
			expect(refusal).toMatchObject({ block: true, unknown: true });
			expect(refusal.reason).toContain("The record names blockers in a.ts ");
			// A whole-file clean check of a.ts speaks for every session's section.
			syncGitGuardRecord(
				rig.runtime,
				rig.cacheManager,
				rig.cwd,
				file,
				"session",
				true,
			);
			expect(evaluateGitGuard(rig.runtime, rig.cacheManager, rig.cwd)).toEqual({
				block: false,
			});
		} finally {
			rig.cleanup();
		}
	});
});

describe("#4738: a --lens-guard-off turn end keeps another session's blocker", () => {
	// RECURRENCE GUARDED: #4738, the fourth replacing writer. With the flag off
	// the turn end wrote its delivery record over the stored one, so a guarded
	// session's blocker record became a record that claims nothing, and the
	// next settled turn end of any session retired it.
	it("keeps another session's blocker sections, owner and all, when a guard-off turn ends with findings", async () => {
		const rig = makeRig("pi-lens-4738-guard-off-");
		try {
			const theirs = touch(rig, "theirs.ts", "eval(y);\n");
			const theirText =
				"Unresolved from this turn — theirs.ts:\n🔴 STOP — 1 issue(s) must be fixed:\n  L1: eval() is banned";
			rig.cacheManager.writeCache(
				"turn-end-findings",
				{
					content: theirText,
					blockerContent: theirText,
					blockingFiles: [theirs],
					hasBlockers: true,
					affectedFiles: [theirs],
					sessionId: "another-session",
					projectSeqStart: 0,
					projectSeqEnd: 0,
					fileSeqByPath: {},
					fileContentHashes: {},
					consumed: true,
				},
				rig.cwd,
			);
			const file = touch(rig, "a.ts", "eval(x);\n");
			rig.runtime.blockers.recordInlineBlockers(
				file,
				"🔴 STOP — 1 issue(s) must be fixed:\n  L1: eval() is banned",
				rig.runtime.nextWriteIndex(),
				["ast-grep"],
				[1],
			);

			expect(await endTurn(rig)).toContain("a.ts");

			const after = rig.cacheManager.readCache<{
				sessionId?: string;
				blockerContent?: string;
				carriedBlockers?: unknown;
			}>("turn-end-findings", rig.cwd, Number.POSITIVE_INFINITY)?.data;
			// This session claims nothing with the flag off; theirs stays theirs.
			expect(after?.sessionId).toBe("another-session");
			expect(after?.blockerContent).toBe(theirText);
			expect(after?.carriedBlockers).toBeUndefined();
		} finally {
			rig.cleanup();
		}
	});
});

describe("#4738: the turn-end composer reads another session's record at any age", () => {
	// RECURRENCE GUARDED: #4738 (the #4725 read). The composer read the record
	// through the cache's freshness window, so a day-old record from another
	// session was invisible to it, and its write replaced the record whole: the
	// other session's blocker was gone without any re-check of its file.
	for (const lensGuard of [true, false]) {
		it(`keeps a day-old blocker of another session's (--lens-guard ${lensGuard ? "on" : "off"})`, async () => {
			const rig = makeRig(`pi-lens-4738-day-old-${lensGuard}-`);
			try {
				rig.lensGuard = lensGuard;
				const theirs = touch(rig, "theirs.ts", "eval(y);\n");
				const theirText =
					"Unresolved from this turn — theirs.ts:\n🔴 STOP — 1 issue(s) must be fixed:\n  L1: eval() is banned";
				rig.cacheManager.writeCache(
					"turn-end-findings",
					{
						content: theirText,
						blockerContent: theirText,
						blockingFiles: [theirs],
						hasBlockers: true,
						affectedFiles: [theirs],
						sessionId: "another-session",
						projectSeqStart: 0,
						projectSeqEnd: 0,
						fileSeqByPath: {},
						fileContentHashes: {},
						consumed: true,
					},
					rig.cwd,
				);
				fs.writeFileSync(
					path.join(
						getProjectDataDir(rig.cwd),
						"cache",
						"turn-end-findings.meta.json",
					),
					JSON.stringify({
						timestamp: new Date(Date.now() - 86_400_000).toISOString(),
					}),
				);
				const file = touch(rig, "a.ts", "eval(x);\n");
				rig.runtime.blockers.recordInlineBlockers(
					file,
					"🔴 STOP — 1 issue(s) must be fixed:\n  L1: eval() is banned",
					rig.runtime.nextWriteIndex(),
					["ast-grep"],
					[1],
				);

				expect(await endTurn(rig)).toContain("a.ts");

				const after = rig.cacheManager.readCache<{
					sessionId?: string;
					blockerContent?: string;
					carriedBlockers?: Array<{
						sessionId: string;
						blockerContent: string;
					}>;
				}>("turn-end-findings", rig.cwd, Number.POSITIVE_INFINITY)?.data;
				const sections = [
					[after?.sessionId, after?.blockerContent],
					...(after?.carriedBlockers ?? []).map((partition) => [
						partition.sessionId,
						partition.blockerContent,
					]),
				];
				// Theirs stays theirs, beside this session's own when it claims one.
				expect(sections).toContainEqual(["another-session", theirText]);
				expect(sections.map(([owner]) => owner)).toEqual(
					lensGuard ? [SESSION, "another-session"] : ["another-session"],
				);
			} finally {
				rig.cleanup();
			}
		});
	}
});

/** A second session on the same checkout: its own coordinator and identity. */
function secondSession(rig: Rig, lensGuard: boolean): Rig {
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: "session-B" });
	runtime.beginTurn();
	return { ...rig, runtime, lensGuard };
}

/** The record as stored, read at any age. */
function guardRecord(rig: Rig):
	| {
			sessionId?: string;
			blockerContent?: string;
			blockerWrittenAt?: number;
			carriedBlockers?: Array<{
				sessionId: string;
				blockerContent: string;
				blockerWrittenAt?: number;
			}>;
	  }
	| undefined {
	return rig.cacheManager.readCache<
		NonNullable<ReturnType<typeof guardRecord>>
	>("turn-end-findings", rig.cwd, Number.POSITIVE_INFINITY)?.data;
}

/** Every owner's blocker text in the stored record, top level first. */
function ownerSections(
	rig: Rig,
): Array<[string | undefined, string | undefined]> {
	const data = guardRecord(rig);
	return data
		? [
				[data.sessionId, data.blockerContent],
				...(data.carriedBlockers ?? []).map((partition): [string, string] => [
					partition.sessionId,
					partition.blockerContent,
				]),
			]
		: [];
}

/** The metadata of the `phase` rows the real sink was handed, oldest first. */
function phaseCalls(phase: string): unknown[] {
	return logLatency.mock.calls
		.map(([entry]) => entry as { phase?: string; metadata?: unknown })
		.filter((entry) => entry.phase === phase)
		.map((entry) => entry.metadata);
}

/**
 * Session A's real composer turn with a CRITICAL CVE in the trivy store: the
 * one blocker it records names no file. The store is then emptied, so no
 * other session's lanes report the CVE again.
 */
async function laneBlockerOfSessionA(rig: Rig): Promise<string> {
	rig.lensGuard = true;
	rig.cacheManager.writeCache(
		"trivy",
		{
			success: true,
			scannedAt: new Date().toISOString(),
			findings: [
				{
					vulnerabilityId: "CVE-2026-0001",
					pkgName: "left-pad",
					installedVersion: "1.0.0",
					fixedVersion: "1.0.1",
					severity: "CRITICAL",
				},
			],
			secrets: [],
			licenses: [],
		},
		rig.cwd,
	);
	touch(rig, "a.ts");
	const before = Date.now();
	expect(await endTurn(rig)).toContain("CVE-2026-0001");
	rig.cacheManager.clearCache("trivy", rig.cwd);
	const [[owner, text]] = ownerSections(rig);
	expect(owner).toBe(SESSION);
	// Its window runs from its own write (#4750).
	expect(guardRecord(rig)?.blockerWrittenAt).toBeGreaterThanOrEqual(before);
	expect(text).toContain("CRITICAL dependency CVEs (trivy");
	return text as string;
}

/** A findings turn with no blocker of its own: a retirement forces the write. */
function retirement(rig: Rig): void {
	const file = touch(rig, "noise.ts");
	rig.runtime.blockers.recordInlineBlockers(
		file,
		"🔴 STOP — 1 issue(s) must be fixed:\n  L1: b0",
		rig.runtime.nextWriteIndex(),
		["lsp"],
		[1],
	);
	rig.runtime.blockers.clearInlineBlockers(file, rig.runtime.nextWriteIndex());
}

/**
 * Move session A's own stamp back past the gate's freshness window, wherever
 * its partition sits: at the top, or carried under another session's.
 */
function expireSessionA(rig: Rig): void {
	const data = guardRecord(rig);
	const expired = Date.now() - DEFAULT_MAX_AGE_MS - 60_000;
	rig.cacheManager.writeCache(
		"turn-end-findings",
		data?.sessionId === SESSION
			? { ...data, blockerWrittenAt: expired }
			: {
					...data,
					carriedBlockers: data?.carriedBlockers?.map((partition) =>
						partition.sessionId === SESSION
							? { ...partition, blockerWrittenAt: expired }
							: partition,
					),
				},
		rig.cwd,
	);
}

const UNATTRIBUTABLE =
	"The record holds blockers pi-lens cannot attribute to a file, so no re-check of one file clears them; the session that wrote them replaces them at its next turn end, and once 30 minutes pass";

describe("#4750: another session's text no file owns stays until its owner re-runs or it expires", () => {
	// RECURRENCE GUARDED: #4750 (the #4749 review F1/F2). The composer carried
	// another session's file sections only: a project lane's report (a CRITICAL
	// CVE) that names no file was dropped by any other session's next turn end,
	// though no lane had re-checked it, and the commit gate then let that
	// session commit. The read logged the drop though no write had happened.
	for (const guardB of [true, false]) {
		it(`keeps session A's CVE report through session B's findings turn, and B's commit is refused (B --lens-guard ${guardB ? "on" : "off"})`, async () => {
			const rig = makeRig(`pi-lens-4750-kept-${guardB}-`);
			try {
				const laneText = await laneBlockerOfSessionA(rig);
				const b = secondSession(rig, guardB);
				retirement(b);
				logLatency.mockClear();

				expect(await endTurn(b)).toContain("Resolved this turn");

				expect(ownerSections(rig)).toEqual([[SESSION, laneText]]);
				expect(phaseCalls("sections_dropped")).toEqual([]);
				const refusal = evaluateGitGuard(b.runtime, b.cacheManager, b.cwd);
				expect(refusal).toMatchObject({ block: true, unknown: true });
				expect(refusal.reason).toContain("(session_mismatch)");
				expect(refusal.reason).toContain(UNATTRIBUTABLE);
			} finally {
				rig.cleanup();
			}
		});
	}

	it("keeps session A's CVE report through session B's repeated findings turn (the dedupe rewrite)", async () => {
		const rig = makeRig("pi-lens-4750-dedupe-");
		try {
			const laneText = await laneBlockerOfSessionA(rig);
			const b = secondSession(rig, true);
			const blocker = () => {
				const file = touch(b, "b.ts", "eval(x);\n");
				b.runtime.blockers.recordInlineBlockers(
					file,
					"🔴 STOP — 1 issue(s) must be fixed:\n  L1: eval() is banned",
					b.runtime.nextWriteIndex(),
					["ast-grep"],
					[1],
				);
			};
			blocker();
			expect(await endTurn(b)).toContain("eval() is banned");
			b.runtime.beginTurn();
			blocker();
			logLatency.mockClear();
			const before = Date.now();

			// The same findings again: the dedupe branch rewrites the record.
			await endTurn(b);

			const sections = ownerSections(rig);
			expect(sections.map(([owner]) => owner)).toEqual(["session-B", SESSION]);
			expect(sections[1]).toEqual([SESSION, laneText]);
			expect(phaseCalls("sections_dropped")).toEqual([]);
			// B's own partition is rewritten, so its window restarts.
			expect(guardRecord(rig)?.blockerWrittenAt).toBeGreaterThanOrEqual(before);
			expect(evaluateGitGuard(b.runtime, b.cacheManager, b.cwd)).toMatchObject({
				block: true,
			});
		} finally {
			rig.cleanup();
		}
	});

	it("the dedupe rewrite drops session A's expired report, with one drop row", async () => {
		const rig = makeRig("pi-lens-4750-dedupe-expired-");
		try {
			await laneBlockerOfSessionA(rig);
			const b = secondSession(rig, true);
			const blocker = () => {
				const file = touch(b, "b.ts", "eval(x);\n");
				b.runtime.blockers.recordInlineBlockers(
					file,
					"🔴 STOP — 1 issue(s) must be fixed:\n  L1: eval() is banned",
					b.runtime.nextWriteIndex(),
					["ast-grep"],
					[1],
				);
			};
			blocker();
			await endTurn(b);
			expireSessionA(rig);
			b.runtime.beginTurn();
			blocker();
			logLatency.mockClear();

			await endTurn(b);

			expect(ownerSections(rig).map(([owner]) => owner)).toEqual(["session-B"]);
			expect(phaseCalls("sections_dropped")).toEqual([
				{ by: "turn_end", basis: "no_file" },
			]);
		} finally {
			rig.cleanup();
		}
	});

	it("drops session A's report once its own stamp is past the window, with one drop row, and B may commit", async () => {
		const rig = makeRig("pi-lens-4750-expired-");
		try {
			await laneBlockerOfSessionA(rig);
			expireSessionA(rig);
			const b = secondSession(rig, true);
			retirement(b);
			logLatency.mockClear();

			await endTurn(b);

			// Nothing blocks after the write, so delivering it cleared the record.
			expect(ownerSections(rig)).toEqual([]);
			expect(phaseCalls("sections_dropped")).toEqual([
				{ by: "turn_end", basis: "no_file" },
			]);
			expect(evaluateGitGuard(b.runtime, b.cacheManager, b.cwd)).toEqual({
				block: false,
			});
		} finally {
			rig.cleanup();
		}
	});

	it("a settled turn end of session B keeps A's fresh report and retires an expired one, one row each way", async () => {
		const rig = makeRig("pi-lens-4750-settled-");
		try {
			const laneText = await laneBlockerOfSessionA(rig);
			const b = secondSession(rig, true);
			logLatency.mockClear();

			// No edit: the read-only turn end retires only what may go.
			await endTurn(b);

			expect(ownerSections(rig)).toEqual([[SESSION, laneText]]);
			expect(phaseCalls("sections_dropped")).toEqual([]);
			expect(phaseCalls("record_retired")).toEqual([]);

			expireSessionA(rig);
			b.runtime.beginTurn();
			logLatency.mockClear();

			await endTurn(b);

			expect(guardRecord(rig)).toBeUndefined();
			expect(phaseCalls("record_retired")).toEqual([
				{ by: "turn_end", basis: "no_file" },
			]);
			expect(phaseCalls("sections_dropped")).toEqual([]);
			expect(evaluateGitGuard(b.runtime, b.cacheManager, b.cwd)).toEqual({
				block: false,
			});
		} finally {
			rig.cleanup();
		}
	});
});

/** A blocker the agent marked false-positive: the policy suppresses it. */
function markedBlocker(rig: Rig, name: string): string {
	const file = touch(rig, name, "alpha();\n");
	const diagnostic: Diagnostic = {
		id: `ast-grep:${name}:1`,
		message: "alpha is unsafe",
		filePath: file,
		line: 1,
		severity: "error",
		semantic: "blocking",
		tool: "ast-grep",
		rule: "no-eval",
	};
	const bytes = fs.readFileSync(file);
	rig.runtime.blockers.recordInlineBlockers(
		file,
		"🔴 STOP — alpha is unsafe",
		rig.runtime.nextWriteIndex(),
		["ast-grep"],
		[1],
		{
			size: bytes.byteLength,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		},
		[diagnostic],
	);
	markDisposition(
		rig.cwd,
		{
			cwd: rig.cwd,
			filePath: file,
			tool: diagnostic.tool,
			rule: diagnostic.rule,
			message: diagnostic.message,
			line: 1,
			content: fs.readFileSync(file, "utf8"),
		},
		"false-positive",
	);
	return file;
}

describe("F1: a retire a hold commits re-derives the commit-gate latch (#3813 r1)", () => {
	// Recurrence (review r1 F1): `updateGitGuardStatus` counts every map entry,
	// and neither retire re-derived the latch. Moving the past-EOF retire behind
	// the policy re-derive turned a master-open gate (retire + policy suppression
	// in one turn) into a closed one. The same missing re-derive already left the
	// latch set on master after a lone retire.
	it.each([
		{ suppressed: true, what: "a retire and a policy suppression in one turn" },
		{ suppressed: false, what: "a retire alone" },
	])("$what leaves the commit gate open", async ({ suppressed }) => {
		const rig = makeRig("pi-lens-3813-f1-");
		try {
			rig.lensGuard = true;
			if (suppressed) markedBlocker(rig, "marked.ts");
			const file = pastEofRecord(rig, "pe.ts");
			rig.runtime.updateGitGuardStatus(false, "");
			expect(rig.runtime.gitGuardHasBlockers).toBe(true);

			const message = await endTurn(rig);
			expect(message).toContain(RETIRED_NOTE);
			expect(pending(rig, file)).toBe(false);
			expect(rig.runtime.gitGuardHasBlockers).toBe(false);
			expect(evaluateGitGuard(rig.runtime, rig.cacheManager, rig.cwd)).toEqual({
				block: false,
			});
		} finally {
			rig.cleanup();
		}
	});

	it("the dependency-drift cap retire re-derives the latch too", async () => {
		const rig = makeRig("pi-lens-3813-f1-drift-");
		try {
			rig.lensGuard = true;
			const file = driftRecord(rig, "drift-a.ts");
			for (let i = 0; i < DEPENDENCY_DRIFT_MAX_DELIVERIES - 1; i++)
				rig.runtime.blockers.incrementInlineBlockerStaleDelivery(file);
			rig.runtime.updateGitGuardStatus(false, "");
			expect(rig.runtime.gitGuardHasBlockers).toBe(true);

			await endTurn(rig);
			expect(pending(rig, file)).toBe(false);
			expect(rig.runtime.gitGuardHasBlockers).toBe(false);
		} finally {
			rig.cleanup();
		}
	});
});

/** `lineCount` lines totalling exactly `chars` chars of one blocker part. */
function linesBlocker(
	rig: Rig,
	name: string,
	chars: number,
	lineCount: number,
): string {
	const file = touch(rig, name);
	const prefix = `Unresolved from this turn — ${name}:\n`;
	const body = chars - prefix.length - (lineCount - 1);
	const base = Math.floor(body / lineCount);
	const extra = body - base * lineCount;
	const lines = Array.from({ length: lineCount }, (_, i) =>
		"y".repeat(base + (i < extra ? 1 : 0)),
	);
	const summary = lines.join("\n");
	expect(prefix.length + summary.length).toBe(chars);
	rig.runtime.blockers.recordInlineBlockers(
		file,
		summary,
		rig.runtime.nextWriteIndex(),
		["eslint"],
		[1],
	);
	return file;
}

const MARKERS = /\.\.\. \(/g;

describe("F5: the truncation marker never garbles the message (#3813 r1)", () => {
	// Recurrence (review r1 F5): the 20-line cut appended the marker and the
	// char axis then cut THAT, leaving a half-printed marker before a second
	// one. The band is a 20-line prefix of 985-1000 chars (held=0) or 959-1000
	// (the longer held marker).
	it.each([
		{ held: 1, chars: 960, what: "a held-count marker" },
		{ held: 0, chars: 990, what: "the plain marker" },
	])(
		"$what is printed once, whole, after a 20-line cut",
		async ({ held, chars }) => {
			const rig = makeRig("pi-lens-3813-f5-");
			try {
				// 19 lines + the blank separator = the 20 lines the cap keeps.
				linesBlocker(rig, "lines.ts", chars, 19);
				if (held > 0) pastEofRecord(rig, "pe-a.ts");
				else linesBlocker(rig, "more.ts", 300, 6);
				const message = await endTurn(rig);
				const body = message.slice(message.indexOf("Unresolved"));
				expect(body.match(MARKERS)).toHaveLength(1);
				expect(
					body.endsWith(
						held > 0 ? "(truncated; 1 held for the next turn)" : "(truncated)",
					),
				).toBe(true);
			} finally {
				rig.cleanup();
			}
		},
	);
});

describe("F2: an oversized part is reached only when it leads the message (#3813 r1)", () => {
	// Recurrence (review r1 F2): "its head is kept" held for one character.
	// A blocking cascade section was consumed with `Cascade error` shown, and a
	// past-EOF record retired with `ℹ️ Advisory —` shown.
	const BIG = Array.from(
		{ length: 40 },
		(_, i) => `L${i} ${"q".repeat(40)}`,
	).join("\n");

	async function drain(rig: Rig, fillerFile: string, done: () => boolean) {
		// The cleared filler leaves a one-line Resolved report ahead of the
		// part for one turn; the part leads the turn after.
		clearFiller(rig, fillerFile);
		for (let turn = 2; turn <= 4 && !done(); turn++) {
			nextTurn(rig, turn);
			await endTurn(rig);
		}
		expect(done()).toBe(true);
	}

	it("holds a past-EOF record shown only as a sliver, then retires it when it leads", async () => {
		const rig = makeRig("pi-lens-3813-f2-pe-");
		try {
			const fillerFile = fillerBlocker(rig, 985);
			const file = pastEofRecord(rig, "pe-big.ts", BIG);
			const first = await endTurn(rig);
			expect(first).toContain("ℹ️ Advisory");
			expect(first).not.toContain("pe-big.ts");
			expect(pending(rig, file)).toBe(true);
			await drain(rig, fillerFile, () => !pending(rig, file));
		} finally {
			rig.cleanup();
		}
	});

	it("holds a cascade section shown only as a sliver, then consumes it when it leads", async () => {
		const rig = makeRig("pi-lens-3813-f2-casc-");
		try {
			const fillerFile = fillerBlocker(rig, 985);
			const primary = touch(rig, "casc-primary.ts");
			const neighbor = touch(rig, "casc-dep.ts");
			rig.runtime.appendCascadeRun({
				filePath: primary,
				result: cascadeResult(primary, neighbor, BIG),
				neighborCount: 1,
				diagnosticCount: 1,
			});
			const first = await endTurn(rig);
			expect(first).toContain("Cascade");
			expect(first).not.toContain("casc-dep.ts");
			expect(rig.runtime.hasCascadeRuns()).toBe(true);
			await drain(rig, fillerFile, () => !rig.runtime.hasCascadeRuns());
		} finally {
			rig.cleanup();
		}
	});

	it("holds a runner result shown only as a sliver, then consumes it when it leads", async () => {
		const rig = makeRig("pi-lens-3813-f2-run-");
		try {
			const fillerFile = fillerBlocker(rig, 985);
			const file = path.join(rig.cwd, "run-a.ts");
			deferSettled(rig, "run-a.ts", {
				status: "succeeded",
				semantic: "warning",
				diagnostics: [
					runnerDiagnostic(file, `${"r".repeat(1500)}${RUNNER_END}`),
				],
			});
			const first = await endTurn(rig);
			expect(first).not.toContain("slow-runner found");
			expect(pendingRunnerFindingsSize()).toBe(1);
			await drain(rig, fillerFile, () => pendingRunnerFindingsSize() === 0);
		} finally {
			rig.cleanup();
		}
	});
});

describe("#4943: the composer addresses its message to its own session", () => {
	for (const lensGuard of [false, true]) {
		it(`addresses its message to the host's delivery address when the host names one (--lens-guard ${lensGuard ? "on" : "off"})`, async () => {
			// RECURRENCE GUARDED: #4943 R2. The MCP host's turn end addressed its
			// message to its coordinator id, which a session start reassigns, so the
			// address could not both outlive a server restart and set the MCP host's messages apart
			// from a pi session's. It now stages to the address the host passes.
			const rig = makeRig("pi-lens-4943-address-");
			rig.lensGuard = lensGuard;
			try {
				const file = path.join(rig.cwd, "run-a.ts");
				deferSettled(rig, "run-a.ts", {
					status: "succeeded",
					semantic: "warning",
					diagnostics: [runnerDiagnostic(file, `late ${RUNNER_END}`)],
				});
				await handleTurnEnd({
					...makeDeps(
						rig.runtime,
						rig.cacheManager,
						rig.cwd,
						undefined,
						lensGuard,
					),
					deliveryAddress: "host-address",
				});
				expect(
					rig.cacheManager.readCache<{ deliverTo?: string }>(
						"turn-end-findings",
						rig.cwd,
						Number.POSITIVE_INFINITY,
					)?.data?.deliverTo,
				).toBe("host-address");
				expect(
					consumeTurnEndFindings(
						rig.cacheManager,
						rig.cwd,
						rig.runtime,
						SESSION,
					),
				).toBeUndefined();
				expect(
					consumeTurnEndFindings(
						rig.cacheManager,
						rig.cwd,
						rig.runtime,
						"another-process",
						"host-address",
					)?.messages[0]?.content,
				).toContain(RUNNER_END);
			} finally {
				rig.cleanup();
			}
		});
	}

	it("hands this session its advisory-only message when the record leads with another session's blocker", async () => {
		// RECURRENCE GUARDED: #4943 R1. With no blocker of its own, a turn end
		// that carries another session's blocker writes that session as the
		// record's owner (`sessionId`), while `content` is this session's own
		// message. Keyed by the owner, the other session's request took this
		// session's advisory, and this session's request got nothing.
		const rig = makeRig("pi-lens-4943-composer-");
		rig.lensGuard = true;
		try {
			const other = "session-other";
			const theirs = path.join(rig.cwd, "theirs.ts");
			fs.writeFileSync(theirs, "export const t = 1;\n");
			const text = `Unresolved from this turn — theirs.ts:\n🔴 STOP — theirs is unsafe`;
			writeGitGuardRecord(rig.cacheManager, rig.runtime, rig.cwd, {
				content: text,
				blockerContent: text,
				hasBlockers: true,
				affectedFiles: [theirs],
				blockingFiles: [theirs],
				sessionId: other,
				projectSeqStart: 0,
				projectSeqEnd: 0,
				fileSeqByPath: {},
				fileContentHashes: {},
				consumed: true,
				deliverTo: other,
			});
			const file = path.join(rig.cwd, "run-a.ts");
			deferSettled(rig, "run-a.ts", {
				status: "succeeded",
				semantic: "warning",
				diagnostics: [runnerDiagnostic(file, `late ${RUNNER_END}`)],
			});

			await handleTurnEnd(
				makeDeps(rig.runtime, rig.cacheManager, rig.cwd, undefined, true),
			);
			const stored = rig.cacheManager.readCache<{ sessionId?: string }>(
				"turn-end-findings",
				rig.cwd,
				Number.POSITIVE_INFINITY,
			)?.data;
			// The cell: the record leads with the other session's blocker.
			expect(stored?.sessionId).toBe(other);
			expect(
				consumeTurnEndFindings(rig.cacheManager, rig.cwd, rig.runtime, other),
			).toBeUndefined();
			expect(
				consumeTurnEndFindings(rig.cacheManager, rig.cwd, rig.runtime, SESSION)
					?.messages[0]?.content,
			).toContain(RUNNER_END);
		} finally {
			rig.cleanup();
		}
	});
});

describe("a duplicate turn end tells nothing twice and loses nothing untold", () => {
	/** A read-only turn: no write, the blocker still held. */
	async function readOnlyTurn(
		rig: Rig,
		deliveryAddress?: string,
		transcript?: TranscriptView,
	) {
		rig.runtime.beginTurn();
		await handleTurnEnd({
			...makeDeps(
				rig.runtime,
				rig.cacheManager,
				rig.cwd,
				undefined,
				rig.lensGuard,
			),
			...(deliveryAddress === undefined ? {} : { deliveryAddress }),
			...(transcript === undefined ? {} : { transcript }),
		});
	}
	/** The next request of one named session (and address), as production reads. */
	const takeAs = (rig: Rig, session: string, address?: string) =>
		consumeTurnEndFindings(
			rig.cacheManager,
			rig.cwd,
			rig.runtime,
			session,
			address,
		)?.messages[0]?.content;
	it("lists as told only a blocker the turn end showed in full, not one it held back", async () => {
		// RECURRENCE GUARDED: #5532. A blocker cut whole by the turn-end cap was
		// recorded as told, so the agent got one line for a text it never saw.
		const rig = makeRig("pi-lens-5532-held-");
		try {
			const filler = fillerBlocker(rig, 1000);
			linesBlocker(rig, "second.ts", 400, 4);
			await readOnlyTurn(rig);
			const stored = rig.cacheManager.readCache<{
				blockerDeliveries?: { filePath: string }[];
			}>("turn-end-findings", rig.cwd, Number.POSITIVE_INFINITY)?.data;
			expect(stored?.blockerDeliveries?.map((row) => row.filePath)).toEqual([
				filler,
			]);
		} finally {
			rig.cleanup();
		}
	});

	it("keeps a blocker whole on every fresh turn end under the MCP address", async () => {
		// RECURRENCE GUARDED: #5532 review r1 F1, #6599. The MCP host has no
		// transcript that says what the agent still holds, so a short line there
		// could point at a text the agent lost.
		const rig = makeRig("pi-lens-5532-fresh-");
		try {
			fillerBlocker(rig, 300);
			for (let turn = 1; turn <= 4; turn++) {
				rig.cacheManager.clearTurnState(rig.cwd, { kind: "pi", id: SESSION });
				const side = touch(rig, `side-${turn}.ts`);
				rig.runtime.blockers.recordInlineBlockers(
					side,
					`side blocker ${turn}`,
					rig.runtime.nextWriteIndex(),
					["eslint"],
					[1],
				);
				await readOnlyTurn(rig, "host-address");
				expect(
					consumeTurnEndFindings(rig.cacheManager, rig.cwd, rig.runtime)
						?.messages[0]?.content,
				).toContain("Unresolved from this turn — filler.ts");
				rig.runtime.blockers.clearInlineBlockers(
					side,
					rig.runtime.nextWriteIndex(),
				);
			}
		} finally {
			rig.cleanup();
		}
	});

	/** A live blocker whose section is `Unresolved from this turn — <name>:\n<body>`, its body unique. */
	function namedBlocker(rig: Rig, name: string, chars: number) {
		const file = touch(rig, name);
		const prefix = `Unresolved from this turn — ${name}:\n`;
		const body = `${name} `.padEnd(chars - prefix.length, "z");
		rig.runtime.blockers.recordInlineBlockers(
			file,
			body,
			rig.runtime.nextWriteIndex(),
			["eslint"],
			[1],
		);
		return { file, section: `${prefix}${body}` };
	}

	it("stages nothing for a duplicate turn that holds no blocker", async () => {
		// RECURRENCE GUARDED: #5240. A drift-demoted blocker is an advisory, not a
		// blocker part; its identical re-serve is suppressed.
		const rig = makeRig("pi-lens-5240-advisory-");
		try {
			const consumer = touch(
				rig,
				"consumer.ts",
				'import { other } from "./dep.js";\nexport const t = other;\n',
			);
			const dep = path.join(rig.cwd, "dep.ts");
			fs.writeFileSync(dep, "export const other = 1;\n");
			rig.runtime.blockers.recordInlineBlockers(
				consumer,
				"🔴 L1 a real blocker",
				rig.runtime.nextWriteIndex(),
				["lsp"],
			);
			const future = new Date(Date.now() + 60_000);
			fs.utimesSync(dep, future, future);
			expect(await endTurn(rig)).toContain("[stale — re-run to confirm]");
			// The same file written again: the count-driven hold keys on the file
			// set, so an identical turn is the duplicate.
			rig.runtime.beginTurn();
			touch(
				rig,
				"consumer.ts",
				'import { other } from "./dep.js";\nexport const t = other;\n',
			);
			logLatency.mockClear();
			await handleTurnEnd(
				makeDeps(
					rig.runtime,
					rig.cacheManager,
					rig.cwd,
					undefined,
					rig.lensGuard,
				),
			);
			const row = logLatency.mock.calls
				.map(([entry]) => entry)
				.find((entry) => entry.toolName === "turn_end" && entry.result);
			expect(row?.metadata?.deliverySuppressed).toBe("duplicate");
			expect(takeAs(rig, SESSION)).toBeUndefined();
		} finally {
			rig.cleanup();
		}
	});

	for (const lensGuard of [false, true]) {
		it(`leaves the MCP host's duplicate turn suppressed (--lens-guard ${lensGuard ? "on" : "off"})`, async () => {
			// RECURRENCE GUARDED: #5240. The MCP Stop hook re-prompts on whatever is
			// staged for it; an identical message each stop would loop the agent.
			const rig = makeRig("pi-lens-5240-mcp-");
			rig.lensGuard = lensGuard;
			try {
				fillerBlocker(rig, 300);
				await handleTurnEnd({
					...makeDeps(
						rig.runtime,
						rig.cacheManager,
						rig.cwd,
						undefined,
						lensGuard,
					),
					deliveryAddress: "host-address",
				});
				const read = () =>
					consumeTurnEndFindings(
						rig.cacheManager,
						rig.cwd,
						rig.runtime,
						"another-process",
						"host-address",
					)?.messages[0]?.content;
				expect(read()).toContain("filler.ts");
				await readOnlyTurn(rig, "host-address");
				expect(read()).toBeUndefined();
			} finally {
				rig.cleanup();
			}
		});
	}

	for (const lensGuard of [false, true]) {
		it(`keeps a first delivery no request took across a duplicate turn (--lens-guard ${lensGuard ? "on" : "off"})`, async () => {
			// RECURRENCE GUARDED: #5999 S1. Under `--lens-guard` the duplicate turn
			// end marks the project's record consumed, so a first delivery no
			// request had taken reached nobody.
			const rig = makeRig("pi-lens-5999-untaken-");
			rig.lensGuard = lensGuard;
			try {
				fillerBlocker(rig, 300);
				await readOnlyTurn(rig);
				touch(rig, "filler.ts");
				await readOnlyTurn(rig);
				const taken = takeAs(rig, SESSION);
				expect(taken).toContain("Unresolved from this turn — filler.ts");
			} finally {
				rig.cleanup();
			}
		});
	}

	for (const lensGuard of [false, true]) {
		it(`stages the session's own copy before the record (--lens-guard ${lensGuard ? "on" : "off"})`, async () => {
			// RECURRENCE GUARDED: PR #6075 review F1's cause, two copies written in
			// two steps. Record first, a turn end that stopped between the two left
			// only the copy another session's turn end replaces.
			const rig = makeRig("pi-lens-5999-order-");
			rig.lensGuard = lensGuard;
			const atRecordWrite: Array<string | undefined> = [];
			const write = rig.cacheManager.writeCache.bind(rig.cacheManager);
			rig.cacheManager.writeCache = (scanner, data, cwd, meta) => {
				if (scanner === "turn-end-findings") {
					atRecordWrite.push(readDeliverySlot(cwd, SESSION).staged?.content);
					throw new Error("the disk refuses the record");
				}
				write(scanner, data, cwd, meta);
			};
			try {
				fillerBlocker(rig, 300);
				// Off the gate the turn end reports the refused write by throwing.
				await readOnlyTurn(rig).catch(() => undefined);
				expect(atRecordWrite).toEqual([
					expect.stringContaining("Unresolved from this turn — filler.ts"),
				]);
				rig.cacheManager.writeCache = write;
				write(
					"turn-end-findings",
					{ content: "OTHER-SESSION-BLOCKER", deliverTo: "other-session" },
					rig.cwd,
				);
				expect(takeAs(rig, SESSION)).toContain(
					"Unresolved from this turn — filler.ts",
				);
			} finally {
				rig.cleanup();
			}
		});
	}

	it("names one delivery by one id in the slot and in the record", async () => {
		// RECURRENCE GUARDED: #5905. With an id per copy, a gate that retired the
		// slot's copy and could not write the record left a record whose id the
		// branch did not hold, and the agent was told twice
		// (`formal/session-lifecycle/Mut5905IdPerCopy.cfg`).
		const rig = makeRig("pi-lens-5905-one-id-");
		try {
			fillerBlocker(rig, 300);
			await readOnlyTurn(rig);
			const both = waitingTurnEnd(rig.cacheManager, rig.cwd, SESSION);
			updateDeliverySlot(rig.cwd, SESSION, { staged: undefined });
			const recordAlone = waitingTurnEnd(rig.cacheManager, rig.cwd, SESSION);
			expect(recordAlone?.message.deliveryId).toBeTruthy();
			expect(recordAlone?.id).toBe(recordAlone?.message.deliveryId);
			expect(recordAlone?.id).toBe(both?.id);
		} finally {
			rig.cleanup();
		}
	});

	/** The pi host's hooks around one rig, against pi's own session manager. */
	const piHost = (rig: Rig) => {
		const entries = createTranscriptEntries({
			runtime: rig.runtime,
			cacheManager: rig.cacheManager,
			testRunnerOwnerId: "owner-3813",
			isShown: () => false,
		});
		let session = SessionManager.inMemory(rig.cwd);
		const reader = () => ({
			cwd: rig.cwd,
			sessionId: SESSION,
			scope: rig.runtime.sessionScope,
			transcript: readTranscript(session),
		});
		const commit = (entry: FindingMessage | undefined) => {
			if (entry)
				session.appendCustomMessageEntry(
					entry.customType,
					entry.content,
					entry.display,
					entry.details,
				);
			return entry;
		};
		return {
			reader,
			entries,
			commit,
			/** A compaction in the middle of a run: the entries are not replayed. */
			lose: () => {
				session = SessionManager.inMemory(rig.cwd);
			},
			/** One turn end, whose entry pi commits. */
			turnEnd: async () => {
				await readOnlyTurn(rig, undefined, readTranscript(session));
				return commit(entries.draft(reader()));
			},
		};
	};

	it("leaves out a blocker the transcript shows, and says it in full once the transcript lost it", async () => {
		// RECURRENCE GUARDED: #5905, #6599, #6815. An unwritten blocker the
		// transcript shows is left out; one the transcript lost comes back whole.
		const rig = makeRig("pi-lens-5905-pointer-");
		try {
			const host = piHost(rig);
			fillerBlocker(rig, 200);
			const told: Array<string[] | undefined> = [];
			const FULL = "STOP — filler blocker";
			for (const name of ["one.ts", "two.ts", "three.ts", "four.ts"]) {
				// A turn end past the cycle limit composes nothing; this is not one.
				rig.cacheManager.clearTurnState(rig.cwd, { kind: "pi", id: SESSION });
				linesBlocker(rig, name, 80, 1);
				const entry = await host.turnEnd();
				host.entries.settle(host.reader());
				told.push(
					entry?.details.blockers?.flatMap(({ file, id }) =>
						id ? [file] : [],
					),
				);
				expect(entry?.content.includes(FULL)).toBe(name === "one.ts");
				// #6815: not written since, so only the first message has it.
				expect(entry?.content.includes("filler.ts")).toBe(name === "one.ts");
			}
			expect(told).toEqual([
				["filler.ts", "one.ts"],
				["two.ts"],
				["three.ts"],
				["four.ts"],
			]);
			host.lose();
			rig.cacheManager.clearTurnState(rig.cwd, { kind: "pi", id: SESSION });
			touch(rig, "other.ts");
			const back = await host.turnEnd();
			expect(back?.content).toContain(FULL);
			expect(back?.details.blockers?.map(({ file }) => file)).toContain(
				"filler.ts",
			);
		} finally {
			rig.cleanup();
		}
	});

	it("says nothing on the quiet turn after a message that left a line out", async () => {
		// RECURRENCE GUARDED: #6832 review F1. The duplicate key left out the
		// dropped line, so a section no transcript entry answers for (a cascade
		// neighbour not re-checked) was sent again on the next quiet turn.
		const rig = makeRig("pi-lens-6815-quiet-");
		const { recordDeliveredCascadeNeighbor, resetCascadePendingNeighbors } =
			await import("../../clients/cascade-format.js");
		resetCascadePendingNeighbors();
		try {
			const neighbor = path.join(rig.cwd, "n.ts");
			fs.writeFileSync(neighbor, "export const c = 1;\n");
			const past = new Date(Date.now() - 120_000);
			fs.utimesSync(neighbor, past, past);
			recordDeliveredCascadeNeighbor(
				neighbor,
				[
					{
						id: "lsp:test:1",
						message: "pending error",
						filePath: neighbor,
						line: 1,
						column: 1,
						severity: "error",
						semantic: "blocking",
						tool: "lsp",
					} as Diagnostic,
				],
				1,
				Date.now() - 60_000,
			);
			const host = piHost(rig);
			const turn = async () => {
				const entry = await host.turnEnd();
				host.entries.settle(host.reader());
				return entry?.content ?? "";
			};
			touch(rig, "other.ts");
			expect(await turn()).toContain("n.ts");
			expect(await turn()).toBe("");
			linesBlocker(rig, "one.ts", 80, 1);
			expect(await turn()).toContain("one.ts");
			expect(await turn()).toBe("");
		} finally {
			resetCascadePendingNeighbors();
			rig.cleanup();
		}
	});

	it("sends a new advisory behind a left-out blocker longer than the cap", async () => {
		// RECURRENCE GUARDED: #6832 review. The duplicate key was cut at the
		// message cap, so a long left-out line pushed the advisory out of it and
		// two different advisories read as one message.
		const rig = makeRig("pi-lens-6815-cap-key-");
		try {
			const host = piHost(rig);
			const turn = async () => {
				const entry = await host.turnEnd();
				host.entries.settle(host.reader());
				return entry?.content ?? "";
			};
			const failed = (name: string, runnerId: string) =>
				deferSettled(
					rig,
					name,
					{
						status: "failed",
						semantic: "warning",
						failureKind: "timeout",
						failureMessage: "boom",
						diagnostics: [],
					},
					runnerId,
				);
			fillerBlocker(rig, 1200);
			expect(await turn()).toContain("filler.ts");
			failed("run-a.ts", "first-runner");
			const first = await turn();
			expect(first).toContain("Deferred runner first-runner failed");
			expect(first).not.toContain("filler.ts");
			failed("run-b.ts", "second-runner");
			expect(await turn()).toContain("Deferred runner second-runner failed");
		} finally {
			rig.cleanup();
		}
	});

	it.each([
		// On pi the transcript shows the line, so more room adds nothing.
		{ host: "pi", withRoom: false },
		{ host: "mcp", withRoom: true },
	])(
		"repeats an unchanged cut message only when more of it fits ($host)",
		async ({ host: kind, withRoom }) => {
			// RECURRENCE GUARDED: #6832 CI. The key names the uncut text, so a
			// message the cap cut silenced the next turn that could say the rest.
			const rig = makeRig("pi-lens-6815-cut-");
			const cap = RUNTIME_CONFIG.turnEnd as { maxChars: number };
			const saved = cap.maxChars;
			try {
				const host = piHost(rig);
				let turns = 0;
				const turn = async () => {
					nextTurn(rig, ++turns);
					if (kind === "mcp") return endTurn(rig);
					const entry = await host.turnEnd();
					host.entries.settle(host.reader());
					return entry?.content ?? "";
				};
				fillerBlocker(rig, 1200);
				expect(await turn()).toContain("truncated");
				expect(await turn()).toBe("");
				expect(await turn()).toBe("");
				cap.maxChars = 5000;
				expect((await turn()).includes("filler.ts")).toBe(withRoom);
				expect(await turn()).toBe("");
			} finally {
				cap.maxChars = saved;
				rig.cleanup();
			}
		},
	);

	/**
	 * A settled late runner result for `run.ts`, one row per `[line, rule,
	 * message]`. The file is written once: a second write would be an edit.
	 */
	const late = (
		rig: Rig,
		rows: ReadonlyArray<readonly [number, string, string]>,
		tool = "lsp",
		severity: "error" | "warning" = "warning",
	) => {
		const file = path.join(rig.cwd, "run.ts");
		if (!fs.existsSync(file)) {
			touch(rig, "run.ts", "export const a = 1;\n".repeat(20));
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
		}
		deferRunnerFindings({
			filePath: file,
			cwd: rig.cwd,
			projectRoot: rig.cwd,
			runnerId: tool,
			markedAtMs: Date.now(),
			promise: Promise.resolve({
				status: "succeeded",
				semantic: "warning",
				diagnostics: rows.map(([line, rule, message]) => ({
					...runnerDiagnostic(file, message),
					id: `${tool}-${line}-${rule}`,
					line,
					rule,
					tool,
					severity,
				})),
			}),
		});
	};
	const lateTurn = async (rig: Rig, host: ReturnType<typeof piHost>) => {
		rig.cacheManager.clearTurnState(rig.cwd, { kind: "pi", id: SESSION });
		const entry = await host.turnEnd();
		host.entries.settle(host.reader());
		return entry;
	};
	const count = (text: string | undefined, needle: string) =>
		(text ?? "").split(needle).length - 1;

	it("names and keys late runner rows by each row's own file", async () => {
		// RECURRENCE GUARDED: #6623 G1. splitLateRows named every row by
		// pending.filePath, so an equal row in another file was dropped as told,
		// and the row text named the pending file.
		const rig = makeRig("pi-lens-6623-g1-");
		try {
			const host = piHost(rig);
			const a = touch(rig, "run-a.ts", "export const a = 1;\n");
			const b = touch(rig, "run-b.ts", "export const b = 1;\n");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(a, past, past);
			fs.utimesSync(b, past, past);
			const defer = () => {
				deferRunnerFindings({
					filePath: a,
					cwd: rig.cwd,
					projectRoot: rig.cwd,
					runnerId: "slow-runner",
					markedAtMs: Date.now(),
					promise: Promise.resolve({
						status: "succeeded",
						semantic: "warning",
						diagnostics: [a, b].map((file, i) => ({
							...runnerDiagnostic(file, "same message"),
							id: `rf-${i}`,
							rule: "same-rule",
							line: 1,
							column: 1,
						})),
					}),
				});
			};
			defer();
			const first = await lateTurn(rig, host);
			expect(first?.content).toContain("run-a.ts:1:1 [same-rule] same message");
			expect(first?.content).toContain("run-b.ts:1:1 [same-rule] same message");
			// Same write repeats: both rows are told, so neither comes again.
			defer();
			const repeat = await lateTurn(rig, host);
			expect(repeat?.content ?? "").not.toContain("same-rule");
			// Next write to b only: a stays told, b is news (its own mtime moved).
			const later = new Date(Date.now() - 5_000);
			fs.writeFileSync(b, "export const b = 2;\n");
			fs.utimesSync(b, later, later);
			rig.runtime.bumpFileSeq(b);
			rig.cacheManager.addModifiedRange(
				b,
				{ start: 1, end: 1 },
				false,
				rig.cwd,
				rig.runtime.telemetrySessionId,
			);
			defer();
			const second = await lateTurn(rig, host);
			expect(second?.content).toContain(
				"run-b.ts:1:1 [same-rule] same message",
			);
			expect(second?.content).not.toContain("run-a.ts:1:1 [same-rule]");
		} finally {
			rig.cleanup();
		}
	});
	const LONG = (name: string) => `${name} ${"q".repeat(90)} ${name}-END`;

	it.each([
		// #6623 round 7: a row cut after its place and rule is cut before the
		// row and carried whole by the next message, not counted as told.
		{
			how: "cut after its rule waits whole for next turn",
			room: 720,
			again: true,
		},
		{ how: "cut away whole is told next turn", room: 800, again: true },
	])("a held part's second row $how", async ({ room, again }) => {
		// RECURRENCE GUARDED: #6623. The whole part was held and requeued, printed
		// rows too; a row cut mid-text was then sent a second time in full.
		const rig = makeRig("pi-lens-6623-held-");
		try {
			const host = piHost(rig);
			const filler = fillerBlocker(rig, room);
			late(rig, [
				[1, "r1", LONG("one")],
				[2, "r2", LONG("two")],
			]);
			const first = await lateTurn(rig, host);
			expect(first?.content).toContain("one-END");
			expect(first?.content).not.toContain("two-END");
			expect(first?.content?.includes("[r2] ")).toBe(!again);
			clearFiller(rig, filler);
			const second = (await lateTurn(rig, host))?.content ?? "";
			expect(second.includes("two-END")).toBe(again);
			expect(second).not.toContain("one-END");
		} finally {
			rig.cleanup();
		}
	});

	it("tells the second of two rows at one place and rule when the cap cut it", async () => {
		// RECURRENCE GUARDED: #6623 F4. Both rows print the same place and rule, so
		// the first one's text counted for the second, and that one was lost.
		const rig = makeRig("pi-lens-6623-place-");
		try {
			const host = piHost(rig);
			const filler = fillerBlocker(rig, 785);
			// Longer than what the cut heading adds, so the first row stays whole.
			const rule = "r".repeat(40);
			late(rig, [
				[1, rule, "one-END"],
				[1, rule, LONG("two")],
			]);
			const first = await lateTurn(rig, host);
			expect(first?.content).toContain("one-END");
			expect(first?.content).not.toContain("two ");
			clearFiller(rig, filler);
			const second = (await lateTurn(rig, host))?.content ?? "";
			expect(second).toContain("two-END");
			expect(second).not.toContain("one-END");
		} finally {
			rig.cleanup();
		}
	});

	it.each([
		{ how: "answered clean", status: "succeeded" as const, full: true },
		// A run with no verdict does not say that the error is gone.
		{ how: "was skipped", status: "skipped" as const, full: false },
	])(
		"an old error is told in full again only if the run between $how",
		async ({ status, full }) => {
			// RECURRENCE GUARDED: #6623, from the review of #6633. The transcript
			// still shows a fixed error's full text, so its return read as "the
			// same error as before".
			const rig = makeRig("pi-lens-6623-back-");
			try {
				const host = piHost(rig);
				const file = path.join(rig.cwd, "run.ts");
				touch(rig, "run.ts", "export const a = 1;\n".repeat(20));
				const runs = [["ts9"], [], ["ts9"]];
				const told: Array<string | undefined> = [];
				for (const [n, rules] of runs.entries()) {
					// Each run answers its own write of the file.
					const at = new Date(Date.now() - 60_000 + n * 10_000);
					fs.utimesSync(file, at, at);
					deferRunnerFindings({
						filePath: file,
						cwd: rig.cwd,
						projectRoot: rig.cwd,
						runnerId: "lsp",
						markedAtMs: Date.now(),
						promise: Promise.resolve({
							status: rules.length > 0 ? "succeeded" : status,
							semantic: "warning",
							diagnostics: rules.map((rule) => ({
								...runnerDiagnostic(file, LONG("bad")),
								id: rule,
								line: 1,
								rule,
								tool: "lsp",
								severity: "error" as const,
								lateDelta: "unknown" as const,
							})),
						}),
					});
					told.push((await lateTurn(rig, host))?.content);
				}
				expect(told[0]).toContain("bad-END");
				expect(told[2]?.includes("bad-END")).toBe(full);
				expect(told[2]?.includes("The same 1 error as before")).toBe(!full);
			} finally {
				rig.cleanup();
			}
		},
	);

	it("never turns a clipped first error into the short line after the next write", async () => {
		// RECURRENCE GUARDED: #6623 G2. Turn-end fitting accepted the first listed
		// row with only its place and rule, then recorded it as a full error row,
		// so after the next write the agent got the short line pointing at text
		// the transcript never held.
		const rig = makeRig("pi-lens-6623-first-cut-");
		try {
			const host = piHost(rig);
			const filler = fillerBlocker(rig, 780);
			const message = `bad ${"k".repeat(250)} END`;
			const defer = () => {
				const file = path.join(rig.cwd, "run.ts");
				deferRunnerFindings({
					filePath: file,
					cwd: rig.cwd,
					projectRoot: rig.cwd,
					runnerId: "lsp",
					markedAtMs: Date.now(),
					promise: Promise.resolve({
						status: "succeeded",
						semantic: "warning",
						diagnostics: [
							{
								...runnerDiagnostic(file, message),
								id: "lsp-1-r1",
								rule: "r1",
								line: 1,
								severity: "error",
								lateDelta: "unknown",
							},
						],
					}),
				});
			};
			const file = touch(rig, "run.ts", "export const a = 1;\n".repeat(20));
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
			defer();
			const first = await lateTurn(rig, host);
			expect(first?.content).toContain("run.ts:1:1 [r1] ");
			expect(first?.content).not.toContain(" END");
			expect(first?.details.rows).toHaveLength(1);
			// Same write repeats: counts as told, so it does not come again.
			defer();
			const repeat = await lateTurn(rig, host);
			expect(repeat?.content ?? "").not.toContain("run.ts:1:1 [r1]");
			// Next write: the full text is not in the transcript, so it is told in
			// full again, never as the short line.
			clearFiller(rig, filler);
			touch(rig, "run.ts", "export const a = 2;\n");
			defer();
			const second = await lateTurn(rig, host);
			expect(second?.content).toContain(" END");
			expect(second?.content).not.toContain("The same 1 error as before");
		} finally {
			rig.cleanup();
		}
	});

	it("ends a result whose first row alone cannot fit", async () => {
		// RECURRENCE GUARDED: #6623 F6. With no row printed there is nothing to
		// advance past: requeued, it would lead every message from then on.
		const rig = makeRig("pi-lens-6623-too-long-");
		try {
			const host = piHost(rig);
			late(rig, [[1, "r".repeat(1300), "bad thing"]]);
			const first = await lateTurn(rig, host);
			expect(first?.content).toContain("rrr");
			// The accepted leading residual: no 0-of-N promise, and the row is
			// not marked told (`details.rows` stays empty).
			expect(first?.content).not.toContain("0 of 1 here");
			expect(first?.details.rows ?? []).toEqual([]);
			expect(pendingRunnerFindingsSize()).toBe(0);
			expect(await lateTurn(rig, host)).toBeUndefined();
		} finally {
			rig.cleanup();
		}
	});
	it("leaves a leading part whose row cannot fit heading-only, without a count", async () => {
		// RECURRENCE GUARDED: #6623 F2. A leading part with a short heading and a
		// long rule prints no row; it keeps its heading as the accepted residual,
		// never `(0 of N here, the rest comes next)`, and its row is not told.
		const rig = makeRig("pi-lens-6623-leading-no-row-");
		try {
			const host = piHost(rig);
			late(rig, [[1, "r".repeat(1300), "bad thing"]], "semgrep");
			const first = await lateTurn(rig, host);
			expect(first?.content).toContain("semgrep found 1 warning:");
			expect(first?.content).not.toContain("0 of 1 here");
			expect(first?.details.rows ?? []).toEqual([]);
			expect(pendingRunnerFindingsSize()).toBe(0);
			expect(await lateTurn(rig, host)).toBeUndefined();
		} finally {
			rig.cleanup();
		}
	});

	it("a leading answer whose row cannot fit does not hold later answers", async () => {
		// RECURRENCE GUARDED: #6623. A heading-only leading auxiliary answer was
		// restored every turn, so later ready answers never reached the addressee.
		const rig = makeRig("pi-lens-6623-oversized-aux-");
		try {
			const longFile = touch(rig, "aux-long.ts", "export const a = 1;\n");
			const nextFile = touch(rig, "aux-next.ts", "export const b = 1;\n");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(longFile, past, past);
			fs.utimesSync(nextFile, past, past);
			markPendingAuxiliaryCoverage(longFile, ["opengrep"], Date.now() - 2_000);
			markPendingAuxiliaryCoverage(nextFile, ["opengrep"], Date.now() - 2_000);
			readCachedDiagnosticsForServers.mockImplementation(
				async (asked: string) => {
					const name = path.basename(asked);
					if (name === "aux-long.ts")
						return new Map([
							[
								"opengrep",
								{
									diags: [
										{ ...auxDiag(0, "long row"), code: "r".repeat(1300) },
									],
									publishedAt: Date.now(),
								},
							],
						]);
					if (name === "aux-next.ts")
						return new Map([
							[
								"opengrep",
								{ diags: [auxDiag(0, "next-END")], publishedAt: Date.now() },
							],
						]);
					return new Map();
				},
			);
			const first = await endTurn(rig);
			expect(first).toContain("opengrep found 1 warning:");
			expect(first).not.toContain("next-END");
			expect(pendingAuxiliaryCoverageSize()).toBe(1);
			nextTurn(rig, 2);
			const second = await endTurn(rig);
			expect(second).toContain("next-END");
			expect(pendingAuxiliaryCoverageSize()).toBe(0);
		} finally {
			rig.cleanup();
		}
	});

	describe("#6623: a cut head row does not starve the rows behind it", () => {
		type CellRow = {
			tag: string;
			line: number;
			rule: string;
			message: string;
			severity: "error" | "warning";
			long: boolean;
		};
		const longMessage = (tag: string) =>
			`${tag} ${"k".repeat(1400)} ${tag}-END`;
		const sizedMessage = (tag: string, chars: number) => {
			const head = `${tag} `;
			const tail = ` ${tag}-END`;
			return `${head}${"k".repeat(chars - head.length - tail.length)}${tail}`;
		};
		const cellRow = (
			tag: string,
			line: number,
			{
				long = false,
				severity = "error",
				chars,
			}: {
				long?: boolean;
				severity?: "error" | "warning";
				chars?: number;
			} = {},
		): CellRow => ({
			tag,
			line,
			rule: `rule-${tag}`,
			message:
				chars !== undefined
					? sizedMessage(tag, chars)
					: long
						? longMessage(tag)
						: `${tag}-END`,
			severity,
			long,
		});
		const cells: Array<{ name: string; rows: CellRow[] }> = [
			{ name: "A alone", rows: [cellRow("A", 1, { long: true })] },
			{
				name: "A before B, C",
				rows: [
					cellRow("A", 1, { long: true }),
					cellRow("B", 2),
					cellRow("C", 3),
				],
			},
			{
				name: "A, B, C where two are too long",
				rows: [
					cellRow("A", 1, { long: true }),
					cellRow("B", 2, { long: true }),
					cellRow("C", 3),
				],
			},
			{
				name: "A too long as the last of several",
				rows: [
					cellRow("B", 1),
					cellRow("C", 2),
					cellRow("A", 3, { long: true }),
				],
			},
			{
				name: "a warning behind them",
				rows: [
					cellRow("A", 1, { long: true }),
					cellRow("B", 2),
					cellRow("C", 3),
					cellRow("W", 4, { severity: "warning" }),
				],
			},
		];
		const head = (row: CellRow) =>
			`run.ts:${row.line}:1 [opengrep:${row.rule}]`;
		const opengrepDiag = (row: CellRow) => ({
			range: {
				start: { line: row.line - 1, character: 0 },
				end: { line: row.line - 1, character: 4 },
			},
			severity: row.severity === "error" ? (1 as const) : (2 as const),
			code: row.rule,
			source: "opengrep",
			message: row.message,
		});
		const editRun = (rig: Rig, turn: number, edit: boolean, namedLine = 4) => {
			const file = path.join(rig.cwd, "run.ts");
			if (turn === 1) {
				fs.writeFileSync(file, "export const a = 1;\n".repeat(20));
				const at = new Date(Date.now() - 60_000);
				fs.utimesSync(file, at, at);
			}
			if (!edit) {
				touch(rig, `noise-${turn}.ts`, `export const n${turn} = ${turn};\n`);
				return;
			}
			fs.writeFileSync(file, `export const v${turn} = ${turn};\n`.repeat(20));
			const at = new Date(Date.now() - 60_000 + turn * 1_000);
			fs.utimesSync(file, at, at);
			rig.runtime.bumpFileSeq(file);
			// The edit names `namedLine`; rows on other lines stay unknown.
			rig.cacheManager.addModifiedRange(
				file,
				{ start: namedLine, end: namedLine },
				false,
				rig.cwd,
				rig.runtime.telemetrySessionId,
			);
			noteCascadeWrite(file, ["lsp"]);
		};
		const headingHasRow = (text: string) => {
			if (!/found \d+ (?:error|warning)/.test(text)) return true;
			return /run\.ts:\d+:\d+ \[/.test(text);
		};
		/**
		 * The late-answer mark a real dispatch leaves: rows off the edit's named
		 * lines are `unknown` (hidden unless unread), rows on them are new. A real
		 * context carries its path already normalized (#2016).
		 */
		const markLateAnswer = (
			file: string,
			ranges?: ReadonlyArray<{ start: number; end: number }>,
		) =>
			rememberLateDelta(
				{
					filePath: normalizeMapKey(file),
					deltaMode: true,
					...(ranges ? { modifiedRanges: ranges } : {}),
				} as DispatchContext,
				(result) => ({
					...result,
					diagnostics: result.diagnostics.map((one) =>
						ranges?.some(
							(at) =>
								one.line !== undefined &&
								one.line >= at.start &&
								one.line <= at.end,
						)
							? one
							: { ...one, lateDelta: "unknown" as const },
					),
				}),
			);
		const scannerTurn = async (
			rig: Rig,
			host: ReturnType<typeof piHost>,
			rows: readonly CellRow[],
			turn: number,
			edit: boolean,
			options: { namedLine?: number; noDelta?: boolean } = {},
		) => {
			const namedLine = options.namedLine ?? 4;
			editRun(rig, turn, edit, namedLine);
			const file = path.join(rig.cwd, "run.ts");
			if (options.noDelta)
				rememberLateDelta(
					{
						filePath: normalizeMapKey(file),
						deltaMode: false,
					} as DispatchContext,
					(result) => result,
				);
			else
				markLateAnswer(
					file,
					edit ? [{ start: namedLine, end: namedLine }] : undefined,
				);
			markPendingAuxiliaryCoverage(file, ["opengrep"], Date.now() - 1_000);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([
						[
							"opengrep",
							{
								diags: rows.map(opengrepDiag),
								publishedAt: Date.now(),
							},
						],
					]),
			);
			await handleTurnEnd({
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
				transcript: host.reader().transcript,
			});
			const entry = host.commit(host.entries.draft(host.reader()));
			host.entries.settle(host.reader());
			return entry?.content ?? "";
		};

		it.each(
			cells.flatMap((cell) => [true, false].map((edit) => ({ ...cell, edit }))),
		)(
			"$name, $edit edit: every row is told within its bound",
			async ({ name, rows, edit }) => {
				const rig = makeRig(
					`pi-lens-6623-starve-${name.replace(/\W+/g, "-")}-${edit}-`,
				);
				try {
					const host = piHost(rig);
					const bound = rows.length;
					const told: string[] = [];
					for (let turn = 1; turn <= bound; turn++)
						told.push(await scannerTurn(rig, host, rows, turn, edit));
					const all = told.join("\n");
					for (const row of rows) {
						const heads = count(all, head(row));
						const whole = count(all, `${row.tag}-END`);
						if (!edit && row.severity === "warning") {
							// A warning on a line no edit named is `unknown`: pi-lens
							// cannot tell whether it is new, so it is not listed.
							expect(heads, `${row.tag} unplaced is not listed`).toBe(0);
							expect(whole, `${row.tag} unplaced is not listed`).toBe(0);
							continue;
						}
						expect(
							heads,
							`${name} ${edit}: ${row.tag} told by place and rule`,
						).toBeGreaterThanOrEqual(1);
						if (row.long)
							expect(whole, `${row.tag} longer than a message`).toBe(0);
						else
							expect(
								whole,
								`${name} ${edit}: ${row.tag} told whole`,
							).toBeGreaterThanOrEqual(1);
						if (!edit) {
							expect(
								heads,
								`${name}: ${row.tag} told once without an edit`,
							).toBe(1);
							expect(
								whole,
								`${row.tag} full once without an edit`,
							).toBeLessThanOrEqual(1);
						}
					}
					for (const text of told)
						expect(
							headingHasRow(text),
							`${name} ${edit}: a heading has a row`,
						).toBe(true);
				} finally {
					rig.cleanup();
				}
			},
		);

		it("a long row of part 1 does not starve part 2 (two servers)", async () => {
			const rig = makeRig("pi-lens-6623-starve-two-servers-");
			try {
				const host = piHost(rig);
				const file = path.join(rig.cwd, "run.ts");
				const a = cellRow("A", 1, { long: true });
				const b = cellRow("B", 2);
				const told: string[] = [];
				for (let turn = 1; turn <= 2; turn++) {
					editRun(rig, turn, true);
					markLateAnswer(file, [{ start: 1, end: 1 }]);
					markPendingAuxiliaryCoverage(
						file,
						["opengrep", "ast-grep"],
						Date.now() - 1_000,
					);
					readCachedDiagnosticsForServers.mockImplementation(
						async () =>
							new Map([
								[
									"opengrep",
									{
										diags: [opengrepDiag(a)],
										publishedAt: Date.now(),
									},
								],
								[
									"ast-grep",
									{
										diags: [
											{
												...opengrepDiag(b),
												source: "ast-grep",
											},
										],
										publishedAt: Date.now(),
									},
								],
							]),
					);
					await handleTurnEnd({
						...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
						transcript: host.reader().transcript,
					});
					const entry = host.commit(host.entries.draft(host.reader()));
					host.entries.settle(host.reader());
					told.push(entry?.content ?? "");
				}
				const all = told.join("\n");
				expect(count(all, "run.ts:1:1 [")).toBeGreaterThanOrEqual(1);
				expect(count(all, "B-END")).toBeGreaterThanOrEqual(1);
				for (const text of told)
					expect(headingHasRow(text), "a heading has a row").toBe(true);
			} finally {
				rig.cleanup();
			}
		});

		it("the idle message tells the rows a cut head row hid, once", async () => {
			const rig = makeRig("pi-lens-6623-starve-idle-");
			try {
				const host = piHost(rig);
				const file = touch(rig, "run.ts", "export const a = 1;\n".repeat(20));
				const past = new Date(Date.now() - 10_000);
				fs.utimesSync(file, past, past);
				const rows = [
					cellRow("A", 1, { long: true }),
					cellRow("B", 2),
					cellRow("C", 3),
				];
				markLateAnswer(file);
				markPendingAuxiliaryCoverage(file, ["opengrep"], Date.now() - 2_000);
				readCachedDiagnosticsForServers.mockImplementation(
					async () =>
						new Map([
							[
								"opengrep",
								{
									diags: rows.map(opengrepDiag),
									publishedAt: Date.now(),
								},
							],
						]),
				);
				await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));
				const atTurnEnd =
					host.commit(host.entries.draft(host.reader()))?.content ?? "";
				expect(atTurnEnd).toContain("run.ts:1:1 [opengrep:rule-A] ");
				expect(atTurnEnd).not.toContain("B-END");
				const told: ToldRow[] = [];
				const idle = await collectSettledLateAnswers({
					cwd: rig.cwd,
					sessionId: SESSION,
					signal: undefined,
					isCurrent: () => true,
					runtime: rig.runtime,
					cacheManager: rig.cacheManager,
					lensGuardEnabled: false,
					transcript: host.reader().transcript,
					rows: told,
				});
				expect(idle).toContain("B-END");
				expect(idle).toContain("C-END");
				expect(idle).not.toContain("A-END");
				expect(count(idle, "B-END")).toBe(1);
				expect(count(idle, "C-END")).toBe(1);
				expect(headingHasRow(idle ?? ""), "a heading has a row").toBe(true);
				const again = await collectSettledLateAnswers({
					cwd: rig.cwd,
					sessionId: SESSION,
					signal: undefined,
					isCurrent: () => true,
					runtime: rig.runtime,
					cacheManager: rig.cacheManager,
					lensGuardEnabled: false,
					transcript: host.reader().transcript,
				});
				expect(again).toBeUndefined();
			} finally {
				rig.cleanup();
			}
		});

		it.each([
			{ how: "edit names A's line", noDelta: false },
			{ how: "--no-delta", noDelta: true },
		])(
			"a row of 870 characters told whole waits behind B and C ($how)",
			async ({ noDelta }) => {
				// RECURRENCE GUARDED: #6623 F1. A told whole and new again after
				// every edit still led every message, so B and C never came.
				const rig = makeRig(`pi-lens-6623-whole-${noDelta}-`);
				try {
					const host = piHost(rig);
					const rows = [
						cellRow("A", 1, { chars: 870 }),
						cellRow("B", 2),
						cellRow("C", 3),
					];
					const options = { namedLine: 1, noDelta };
					const bound = rows.length;
					const told: string[] = [];
					for (let turn = 1; turn <= bound; turn++)
						told.push(await scannerTurn(rig, host, rows, turn, true, options));
					const all = told.join("\n");
					for (const row of rows) {
						expect(
							count(all, head(row)),
							`${row.tag} head`,
						).toBeGreaterThanOrEqual(1);
						expect(
							count(all, `${row.tag}-END`),
							`${row.tag} whole`,
						).toBeGreaterThanOrEqual(1);
					}
					for (const text of told)
						expect(headingHasRow(text), "a heading has a row").toBe(true);
					// Nothing repeats without an edit: the first quiet turn may
					// tell what the last edit ended, the second tells nothing.
					const quiet = [
						await scannerTurn(rig, host, rows, bound + 1, false, options),
						await scannerTurn(rig, host, rows, bound + 2, false, options),
					];
					const quietAll = quiet.join("\n");
					for (const row of rows) {
						expect(
							count(quietAll, head(row)),
							`${row.tag} quiet once`,
						).toBeLessThanOrEqual(1);
						expect(
							count(quietAll, `${row.tag}-END`),
							`${row.tag} quiet whole`,
						).toBeLessThanOrEqual(1);
					}
					expect(quiet[1]).not.toMatch(/run\.ts:\d+:\d+ \[|The same \d+ error/);
				} finally {
					rig.cleanup();
				}
			},
		);

		it.each([
			{ how: "edit names A's line", noDelta: false },
			{ how: "--no-delta", noDelta: true },
		])(
			"three servers' parts of 870 characters each are told within 3 turns ($how)",
			async ({ noDelta }) => {
				// RECURRENCE GUARDED: #6623 F1. Three all-untold late parts of a
				// whole-long row each starved parts 2 and 3.
				const rig = makeRig(`pi-lens-6623-parts-${noDelta}-`);
				try {
					const host = piHost(rig);
					const rows = [
						cellRow("A", 1, { chars: 870 }),
						cellRow("B", 2, { chars: 870 }),
						cellRow("C", 3, { chars: 870 }),
					];
					// Advisory with no project config: a late blocker (`ast-grep`) is told
					// by the blocker replay, not as one of these parts (#3897).
					const servers = ["opengrep", "typos", "zizmor"] as const;
					const bound = servers.length;
					const told: string[] = [];
					for (let turn = 1; turn <= bound; turn++) {
						editRun(rig, turn, true, 1);
						const file = path.join(rig.cwd, "run.ts");
						if (noDelta)
							rememberLateDelta(
								{
									filePath: normalizeMapKey(file),
									deltaMode: false,
								} as DispatchContext,
								(result) => result,
							);
						else markLateAnswer(file, [{ start: 1, end: 1 }]);
						markPendingAuxiliaryCoverage(
							file,
							[...servers],
							Date.now() - 1_000,
						);
						readCachedDiagnosticsForServers.mockImplementation(
							async () =>
								new Map(
									servers.map((server, i) => [
										server,
										{
											diags: [
												{
													...opengrepDiag(rows[i]!),
													source: server,
												},
											],
											publishedAt: Date.now(),
										},
									]),
								),
						);
						await handleTurnEnd({
							...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
							transcript: host.reader().transcript,
						});
						const entry = host.commit(host.entries.draft(host.reader()));
						host.entries.settle(host.reader());
						told.push(entry?.content ?? "");
					}
					const all = told.join("\n");
					for (const row of rows) {
						expect(
							count(all, `run.ts:${row.line}:1 [`),
							`${row.tag} head`,
						).toBeGreaterThanOrEqual(1);
						expect(
							count(all, `${row.tag}-END`),
							`${row.tag} whole`,
						).toBeGreaterThanOrEqual(1);
					}
					for (const text of told)
						expect(headingHasRow(text), "a heading has a row").toBe(true);
				} finally {
					rig.cleanup();
				}
			},
		);

		it("one finding at two places, one cut and one whole, tells both whole within 3 turns", async () => {
			// RECURRENCE GUARDED: #6623 F2. The cut place was short-lined from
			// the other place's full text and never told whole after the edit.
			const rig = makeRig("pi-lens-6623-two-places-");
			try {
				const host = piHost(rig);
				const file = path.join(rig.cwd, "run.ts");
				const message = sizedMessage("F", 500);
				const rows = [
					{ ...cellRow("A", 1), rule: "rule-dup", message },
					{ ...cellRow("B", 2), rule: "rule-dup", message },
				];
				const wholeAt = (text: string, line: number) =>
					text
						.split("\n")
						.some(
							(one) =>
								one.includes(`run.ts:${line}:1 [opengrep:rule-dup]`) &&
								one.includes("F-END"),
						);
				const filler = fillerBlocker(rig, 720);
				const run = async (turn: number, edit: boolean) => {
					editRun(rig, turn, edit, 2);
					if (edit) markLateAnswer(file, [{ start: 2, end: 2 }]);
					else markLateAnswer(file, undefined);
					markPendingAuxiliaryCoverage(file, ["opengrep"], Date.now() - 1_000);
					readCachedDiagnosticsForServers.mockImplementation(
						async () =>
							new Map([
								[
									"opengrep",
									{
										diags: rows.map(opengrepDiag),
										publishedAt: Date.now(),
									},
								],
							]),
					);
					await handleTurnEnd({
						...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
						transcript: host.reader().transcript,
					});
					const entry = host.commit(host.entries.draft(host.reader()));
					host.entries.settle(host.reader());
					return entry?.content ?? "";
				};
				const told: string[] = [];
				told.push(await run(1, true));
				clearFiller(rig, filler);
				// Same write: place 2 is told whole beside place 1's cut mark.
				told.push(await run(2, false));
				told.push(await run(3, true));
				const all = told.join("\n");
				for (const row of rows) {
					expect(
						count(all, `run.ts:${row.line}:1 [`),
						`${row.tag} head`,
					).toBeGreaterThanOrEqual(1);
					expect(wholeAt(all, row.line), `${row.tag} whole at its place`).toBe(
						true,
					);
				}
				for (const text of told)
					expect(headingHasRow(text), "a heading has a row").toBe(true);
				const quiet = [await run(4, false), await run(5, false)];
				expect(quiet[1]).not.toMatch(/run\.ts:\d+:\d+ \[|The same \d+ error/);
			} finally {
				rig.cleanup();
			}
		});
	});

	it.each(["pi", "mcp"])(
		"a record of late rows and a blocker leaves the commit open after a clean turn (%s)",
		async (from) => {
			// RECURRENCE GUARDED: #6623 F3. The record's new fields read as a claim
			// nobody could end, so a commit stayed blocked after a clean turn.
			const rig = makeRig("pi-lens-6623-claim-");
			try {
				const filler = fillerBlocker(rig, 300);
				late(rig, [[1, "r1", "bad thing"]]);
				deferSettled(rig, "skipped.ts", {
					status: "skipped",
					semantic: "none",
					diagnostics: [],
					skipReason: "not-installed",
				});
				await handleTurnEnd({
					...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
					...(from === "mcp" ? { deliveryAddress: "mcp-host" } : {}),
				});
				const record = rig.cacheManager.readCache<Record<string, unknown>>(
					"turn-end-findings",
					rig.cwd,
				)?.data;
				expect(Object.keys(record ?? {})).toEqual(
					expect.arrayContaining(
						from === "pi"
							? ["rows", "blockerDeliveries", "skipCauses"]
							: ["rows", "skipCauses"],
					),
				);
				clearFiller(rig, filler);
				const other = new RuntimeCoordinator();
				other.setTelemetryIdentity({ sessionId: "other" });
				other.beginTurn();
				await handleTurnEnd(
					makeDeps(other, rig.cacheManager, rig.cwd, undefined, true),
				);
				expect(evaluateGitGuard(other, rig.cacheManager, rig.cwd)).toEqual({
					block: false,
				});
			} finally {
				rig.cleanup();
			}
		},
	);

	it("tells every row of a held part again when its entry was never delivered", async () => {
		// RECURRENCE GUARDED: #6623. A staged text pi never took told nothing.
		const rig = makeRig("pi-lens-6623-undelivered-");
		try {
			const host = piHost(rig);
			const filler = fillerBlocker(rig, 720);
			late(rig, [
				[1, "r1", LONG("one")],
				[2, "r2", LONG("two")],
			]);
			rig.cacheManager.clearTurnState(rig.cwd, { kind: "pi", id: SESSION });
			await readOnlyTurn(rig, undefined, host.reader().transcript);
			clearFiller(rig, filler);
			const second = await lateTurn(rig, host);
			expect(second?.content).toContain("one-END");
			expect(second?.content).toContain("two-END");
		} finally {
			rig.cleanup();
		}
	});

	it.each([
		{ how: "alone", blocker: false, asks: false },
		{ how: "beside a new blocker", blocker: true, asks: true },
		// #6878 review F1: the blocker was told, so #6815 leaves it out, and
		// the instruction still prints above what is left.
		{ how: "beside a blocker left out", blocker: true, told: true, asks: true },
		// #6878 r3: a standing test failure joins the message after the cut and
		// brings the instruction with it.
		{ how: "under a standing test failure", tests: true, asks: true },
	])("an advisory $how keeps its heading", async (cell) => {
		// RECURRENCE GUARDED: #6869. A warning without its heading read as the
		// thing the instruction above it asks to fix.
		const rig = makeRig("pi-lens-6869-framing-");
		try {
			const host = piHost(rig);
			if (cell.blocker) fillerBlocker(rig, 200);
			if (cell.told) {
				rig.cacheManager.clearTurnState(rig.cwd, { kind: "pi", id: SESSION });
				touch(rig, "other.ts");
				expect((await host.turnEnd())?.content).toContain("xxxx");
				host.entries.settle(host.reader());
				await lateTurn(rig, host);
			}
			if (cell.tests) {
				rig.lensGuard = true;
				mergeGitGuardTestFailure(
					rig.cacheManager,
					rig.cwd,
					rig.runtime,
					"❌ 1 test failed",
					[touch(rig, "t.test.ts")],
				);
			}
			late(rig, [[1, "r1", "a warning"]]);
			const told = (await lateTurn(rig, host))?.content ?? "";
			expect(told).toContain("ℹ️ Advisory (optional):\nr1 found 1 warning");
			expect(told.includes("Fix 🔴 blockers before continuing.")).toBe(
				cell.asks,
			);
			if (cell.told) expect(told).not.toContain("xxxx");
			if (cell.tests) expect(told).toContain("❌ 1 test failed");
		} finally {
			rig.cleanup();
		}
	});

	it("requeues the rows an oversized leading part could not print", async () => {
		// RECURRENCE GUARDED: #6623. A leading part counted as delivered, cut rows lost.
		const rig = makeRig("pi-lens-6623-leading-");
		try {
			const host = piHost(rig);
			late(
				rig,
				Array.from({ length: 12 }, (_, i) => [i + 1, "r1", LONG(`n${i}`)]),
			);
			let told = "";
			const headings: string[] = [];
			for (let turn = 0; turn < 6; turn++) {
				const content = (await lateTurn(rig, host))?.content ?? "";
				told += content;
				// A message of advisories alone opens with the framing (#6869).
				const body = content.replace(AUTOMATION_FRAMING, "");
				headings.push(...(body.match(/^\S+ found \d.*$/gm) ?? []));
			}
			// F5, #6623 round 7: whole rows only, so the cut row is not counted
			// in the heading and comes whole in the next message.
			expect(headings).toEqual([
				"r1 found 12 warnings (7 of 12 here, the rest comes next):",
				"r1 found 5 warnings:",
			]);
			for (let i = 0; i < 12; i++) expect(count(told, `] n${i} `)).toBe(1);
		} finally {
			rig.cleanup();
		}
	});
	it("fits a whole part before a cut part with fewer rows", async () => {
		// RECURRENCE GUARDED: #6623 F1. The refit guard belongs to the cut part
		// only: a whole part before it has more rows than the cut part prints, so
		// without `cutPart &&` the count oscillates between the two for ever. A
		// message getter bounds that loop so the mutation fails in bounded time
		// instead of hanging the worker.
		const rig = makeRig("pi-lens-6623-two-part-");
		try {
			const host = piHost(rig);
			const defer = (
				name: string,
				rule: string,
				rows: ReadonlyArray<readonly [number, string]>,
				reads?: { left: number },
			) => {
				const file = touch(rig, name, "export const a = 1;\n".repeat(20));
				const past = new Date(Date.now() - 10_000);
				fs.utimesSync(file, past, past);
				deferRunnerFindings({
					filePath: file,
					cwd: rig.cwd,
					projectRoot: rig.cwd,
					runnerId: "lsp",
					markedAtMs: Date.now(),
					promise: Promise.resolve({
						status: "succeeded",
						semantic: "warning",
						diagnostics: rows.map(([line, message]) => {
							const finding: Diagnostic = {
								...runnerDiagnostic(file, message),
								id: `lsp-${name}-${line}`,
								line,
								rule,
								tool: "lsp",
								severity: "warning",
							};
							if (!reads) return finding;
							const text = finding.message;
							Object.defineProperty(finding, "message", {
								get() {
									reads.left -= 1;
									if (reads.left < 0)
										throw new Error("the late-part refit did not settle");
									return text;
								},
							});
							return finding;
						}),
					}),
				});
			};
			defer(
				"first.ts",
				"r1",
				Array.from(
					{ length: 10 },
					(_, i) => [i + 1, `short ${i} ENDS${i}`] as const,
				),
			);
			const reads = { left: 200 };
			defer(
				"second.ts",
				"r2",
				Array.from(
					{ length: 20 },
					(_, i) => [i + 1, LONG(`long${i}`)] as const,
				),
				reads,
			);
			const first = await lateTurn(rig, host);
			expect(first?.content).toContain("ENDS0");
			expect(first?.content).toContain("r2 found 20 warnings (");
			expect(reads.left).toBeGreaterThan(0);
		} finally {
			rig.cleanup();
		}
	});

	it("leaves out a late part no row of which fits, heading and all", async () => {
		// RECURRENCE GUARDED: #6623 F2. A cut part that printed no row still
		// showed its heading, promising 0 of 5 here; it waits whole for next turn.
		const rig = makeRig("pi-lens-6623-zero-rows-");
		try {
			const host = piHost(rig);
			const filler = fillerBlocker(rig, 840);
			const rule = `r1${"r".repeat(78)}`;
			late(
				rig,
				Array.from(
					{ length: 5 },
					(_, i) => [i + 1, rule, `bad ${i} ENDZ${i}`] as const,
				),
				"semgrep",
			);
			const first = await lateTurn(rig, host);
			expect(first?.content).toContain("filler.ts");
			expect(first?.content).not.toContain("semgrep found 5 warnings");
			expect(first?.content).not.toContain("0 of 5 here");
			clearFiller(rig, filler);
			const second = await lateTurn(rig, host);
			expect(second?.content).toContain("semgrep found 5 warnings:");
			for (let i = 0; i < 5; i++)
				expect(count(second?.content, `ENDZ${i}`)).toBe(1);
		} finally {
			rig.cleanup();
		}
	});

	const twelve = Array.from({ length: 12 }, (_, i) =>
		auxDiag(i, LONG(`n${i}`)),
	);
	it.each([
		{ how: "with no transcript to read", mark: "aux" },
		{ how: "at its last re-arm", mark: "spent" },
		{ how: "of a language server", mark: "primary" },
		{ how: "found before the last edit", mark: "carried" },
	])("a scanner answer $how loses no row to the cap", async ({ mark }) => {
		// RECURRENCE GUARDED: #6623. A leading part counted as delivered, cut rows lost.
		const rig = makeRig("pi-lens-6623-cut-");
		try {
			const file = markAux(rig, "aux-a.ts");
			const primary = mark === "primary" || mark === "carried";
			const server = primary ? "rust-analyzer" : "opengrep";
			const at = Date.now() - 2000;
			if (primary) {
				resetPendingAuxiliaryCoverage();
				const again = () =>
					markPendingLatePrimaryCoverage(
						file,
						[server],
						at,
						undefined,
						SESSION,
						mark === "carried",
					);
				again();
				if (mark === "carried") {
					carryUntoldFindings(file, server, twelve, at + 1);
					again();
				}
			}
			if (mark === "spent")
				markPendingAuxiliaryCoverage(
					file,
					[server],
					at,
					Date.now(),
					MAX_LATE_AUX_REARMS,
				);
			const answer =
				mark === "carried"
					? { diags: [], publishedAt: undefined }
					: { diags: twelve, publishedAt: Date.now() };
			readCachedDiagnosticsForServers.mockImplementation(
				async () => new Map([[server, answer]]),
			);
			let told = "";
			for (let turn = 1; turn <= 5; turn++) {
				nextTurn(rig, turn);
				told += await endTurn(rig);
			}
			expect(twelve.map((_, i) => count(told, `] n${i} `))).toEqual(
				twelve.map(() => 1),
			);
		} finally {
			rig.cleanup();
		}
	});

	it.each([
		{ how: "printed in part by the turn end starts no request", room: 770 },
		{ how: "cut away by the turn end is told once when idle", room: 920 },
	])("a late scanner row $how", async ({ room }) => {
		// RECURRENCE GUARDED: #6623. One opengrep row, cut by the turn-end cap,
		// was sent again in full by the idle-time message.
		const rig = makeRig("pi-lens-6623-idle-");
		try {
			const host = piHost(rig);
			fillerBlocker(rig, room);
			markAux(rig, "aux-a.ts");
			const rule =
				"RegExp() called with a pattern function argument, this might allow an attacker to cause a Regular Expression Denial-of-Service (ReDoS) within your application.";
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([
						[
							"opengrep",
							{
								diags: [
									auxDiag(0, `${rule} For this reason, use a literal. ENDAUX`),
								],
								publishedAt: Date.now(),
							},
						],
					]),
			);
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));
			const atTurnEnd =
				host.commit(host.entries.draft(host.reader()))?.content ?? "";
			expect(atTurnEnd).toContain("STOP");
			const printed = atTurnEnd.includes("[opengrep:rule-x] ");
			expect(atTurnEnd).not.toContain("your application.");
			expect(printed).toBe(room < 800);
			const rows: ToldRow[] = [];
			const idle = await collectSettledLateAnswers({
				cwd: rig.cwd,
				sessionId: SESSION,
				signal: undefined,
				isCurrent: () => true,
				runtime: rig.runtime,
				cacheManager: rig.cacheManager,
				lensGuardEnabled: false,
				transcript: host.reader().transcript,
				rows,
			});
			if (printed) {
				expect(idle).toBeUndefined();
				return;
			}
			expect(idle).toContain(
				`opengrep found 1 warning:\n  aux-a.ts:1:1 [opengrep:rule-x] ${rule}`,
			);
			expect(idle).not.toContain("For this reason");
			expect(rows).toHaveLength(1);
		} finally {
			rig.cleanup();
		}
	});

	it("ends a past-EOF record although the transcript shows its note", async () => {
		// RECURRENCE GUARDED: #6623. Left out as told, the note never ended the
		// record, which then held the commit gate for the rest of the session.
		const rig = makeRig("pi-lens-6623-eof-");
		try {
			const host = piHost(rig);
			let told = "";
			for (const other of ["one.ts", "two.ts"]) {
				// Recorded again with no live text between: a late primary answer.
				const file = pastEofRecord(rig, "pe.ts", "z");
				// News, so that the second message is not a repeat of the first.
				late(rig, [[1, "r1", `news ${other}`]]);
				told += (await host.turnEnd())?.content ?? "";
				expect(pending(rig, file)).toBe(false);
				rig.cacheManager.clearTurnState(rig.cwd, { kind: "pi", id: SESSION });
			}
			expect(count(told, RETIRED_NOTE)).toBe(2);
			expect(count(told, "pe.ts cited past EOF z")).toBe(2);
		} finally {
			rig.cleanup();
		}
	});

	it.each([
		{ of: "a late warning", line: false },
		{ of: "a late error", severity: "error", line: true },
		{ of: "a late warning and a failed test", failed: "before", line: true },
		{ of: "a late warning, then a failed test", failed: "after", line: true },
		{ of: "a late warning an older slot holds", old: true, line: true },
		{ of: "a failed deferred runner note", runner: "failed", line: false },
		{ of: "a skipped deferred runner note", runner: "skipped", line: false },
	] as const)("the line about blockers and $of: $line", async (row) => {
		// RECURRENCE GUARDED: #6623. The line came with advisories alone; a text
		// check instead of the composer's own word lost it for unmarked blockers.
		const rig = makeRig("pi-lens-6623-line-");
		rig.lensGuard = true;
		try {
			const host = piHost(rig);
			const failed = "failed" in row ? row.failed : undefined;
			const fail = () => {
				const file = path.join(rig.cwd, "t.test.ts");
				fs.writeFileSync(file, "test();\n");
				mergeGitGuardTestFailure(
					rig.cacheManager,
					rig.cwd,
					rig.runtime,
					"T-FAILED",
					[file],
				);
			};
			late(
				rig,
				[[1, "r1", "bad"]],
				"lsp",
				"severity" in row ? row.severity : "warning",
			);
			if ("runner" in row) {
				const runnerFile = touch(
					rig,
					`runner-${row.runner}.ts`,
					"export const r = 1;\n",
				);
				const past = new Date(Date.now() - 10_000);
				fs.utimesSync(runnerFile, past, past);
				if (row.runner === "failed")
					deferRunnerFindings({
						filePath: runnerFile,
						cwd: rig.cwd,
						projectRoot: rig.cwd,
						runnerId: "broken-failed",
						markedAtMs: Date.now(),
						promise: Promise.resolve({
							status: "failed",
							failureKind: "spawn_failed",
							semantic: "warning",
							diagnostics: [],
						}),
					});
				else
					deferRunnerFindings({
						filePath: runnerFile,
						cwd: rig.cwd,
						projectRoot: rig.cwd,
						runnerId: "broken-skipped",
						markedAtMs: Date.now(),
						promise: Promise.resolve({
							status: "skipped",
							semantic: "none",
							diagnostics: [],
							skipReason: "not-installed",
						}),
					});
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			if (failed === "before") fail();
			await readOnlyTurn(rig, undefined, host.reader().transcript);
			if (failed === "after") fail();
			if ("old" in row) {
				const { staged } = readDeliverySlot(rig.cwd, SESSION);
				const { noBlocker, ...older } = staged ?? { content: "" };
				expect(noBlocker).toBe(true);
				updateDeliverySlot(rig.cwd, SESSION, { staged: older });
			}
			// The MCP host's reader, which leaves the message waiting.
			const peeked = peekTurnEndFindings(
				rig.cacheManager,
				rig.cwd,
				rig.runtime,
				false,
				SESSION,
			)?.messages[0]?.content;
			expect(peeked?.includes("Fix 🔴 blockers")).toBe(row.line);
			const told = host.entries.draft(host.reader())?.content;
			expect(told).toContain("[r1] bad");
			if ("runner" in row)
				expect(told).toContain(
					`Deferred runner broken-${row.runner} ${row.runner}`,
				);
			expect(told?.includes("T-FAILED")).toBe(failed !== undefined);
			expect(told?.includes("Fix 🔴 blockers")).toBe(row.line);
		} finally {
			rig.cleanup();
		}
	});

	it("tells a twin once, a turn later or in the same turn", async () => {
		// RECURRENCE GUARDED: #6623. `ast-grep:x` and `x` with `[slop]` were two rows.
		for (const sameTurn of [false, true]) {
			const rig = makeRig("pi-lens-6623-twin-");
			try {
				const host = piHost(rig);
				late(rig, [[3, "ast-grep:no-x", "Do not x"]], "lsp");
				if (!sameTurn) {
					const first = await lateTurn(rig, host);
					expect(count(first?.content, "Do not x")).toBe(1);
				}
				late(rig, [[3, "no-x", "[slop] Do not x"]], "ast-grep-napi");
				const next = await lateTurn(rig, host);
				expect(count(next?.content, "Do not x")).toBe(sameTurn ? 1 : 0);
				expect(next?.content ?? "").not.toContain("ast-grep-napi found");
			} finally {
				rig.cleanup();
			}
		}
	});

	it("tells a row again when its text changed, and after a compaction", async () => {
		const rig = makeRig("pi-lens-6623-again-");
		try {
			const host = piHost(rig);
			late(rig, [[3, "r1", "bad thing"]]);
			expect((await lateTurn(rig, host))?.content).toContain("bad thing");
			late(rig, [[3, "r1", "bad thing"]]);
			expect(await lateTurn(rig, host)).toBeUndefined();
			// #6623 F1: an edit of the file ends what was told, for every row of it.
			const now = new Date();
			fs.utimesSync(path.join(rig.cwd, "run.ts"), now, now);
			late(rig, [[3, "r1", "bad thing"]]);
			expect((await lateTurn(rig, host))?.content).toContain("run.ts:3:1");
			// A moved row names a place the agent does not hold.
			late(rig, [[4, "r1", "bad thing"]]);
			expect((await lateTurn(rig, host))?.content).toContain("run.ts:4:1");
			host.lose();
			late(rig, [[4, "r1", "bad thing"]]);
			expect((await lateTurn(rig, host))?.content).toContain("run.ts:4:1");
		} finally {
			rig.cleanup();
		}
	});

	it("records the rows it printed, with their kind and file", async () => {
		const rig = makeRig("pi-lens-6623-record-");
		try {
			const host = piHost(rig);
			late(rig, [
				[1, "typos:typo", "Typo"],
				[2, "r2", "warned"],
			]);
			const entry = await lateTurn(rig, host);
			expect(
				entry?.details.rows?.map(({ kind, file }) => [kind, file]),
			).toEqual([
				["typo", "run.ts"],
				["warn", "run.ts"],
			]);
		} finally {
			rig.cleanup();
		}
	});

	it("tells the same message again once the transcript lost it, and not before", async () => {
		// RECURRENCE GUARDED: #5905. Judged by its signature alone, a message
		// compacted away in the middle of a run read as told for 30 minutes.
		const rig = makeRig("pi-lens-5905-lost-");
		try {
			const host = piHost(rig);
			fillerBlocker(rig, 300);
			const first = await host.turnEnd();
			host.entries.settle(host.reader());
			touch(rig, "filler.ts");
			expect(await host.turnEnd()).toBeUndefined();
			host.lose();
			touch(rig, "filler.ts");
			const again = await host.turnEnd();
			expect(again?.content).toBe(first?.content);
			expect(again?.details.deliveries).not.toEqual(first?.details.deliveries);
		} finally {
			rig.cleanup();
		}
	});

	it("drafts nothing for a prompt that stopped waiting, and keeps it due", async () => {
		// RECURRENCE GUARDED: #5905. A draft past the hook's budget reaches nobody,
		// and the next hook would record an entry that pi refused.
		const rig = makeRig("pi-lens-5905-late-");
		try {
			const host = piHost(rig);
			fillerBlocker(rig, 300);
			const prompt = (inTime: boolean) =>
				host.entries.draftForPrompt(host.reader(), async (work) => {
					const answer = await work(undefined);
					return inTime ? answer : undefined;
				});
			expect(await prompt(false)).toBeUndefined();
			expect((await prompt(true))?.details.blockers).toHaveLength(1);
		} finally {
			rig.cleanup();
		}
	});

	it("does not tell a message again after a host died before it settled", async () => {
		// RECURRENCE GUARDED: #5905. The branch held the entry and the slot still
		// held the message, so the next process's first prompt told it twice.
		const rig = makeRig("pi-lens-5905-died-");
		try {
			const host = piHost(rig);
			fillerBlocker(rig, 300);
			expect(await host.turnEnd()).toBeDefined();
			expect(waitingTurnEnd(rig.cacheManager, rig.cwd, SESSION)).toBeDefined();
			// Not even a draft that no settle ran before tells it twice.
			expect(host.entries.draft(host.reader())).toBeUndefined();
			const prompt = () =>
				host.entries.draftForPrompt(host.reader(), (work) => work(undefined));
			expect(await prompt()).toBeUndefined();
			expect(
				waitingTurnEnd(rig.cacheManager, rig.cwd, SESSION),
			).toBeUndefined();
		} finally {
			rig.cleanup();
		}
	});

	it("tells a failed batch once when the commit gate's record repeats it", async () => {
		// RECURRENCE GUARDED: #5905. With `--lens-guard` the turn-end message
		// carries the record, so the batch came again as its own test finding.
		const rig = makeRig("pi-lens-5905-gate-batch-");
		rig.lensGuard = true;
		const FAILED = "FAIL tests/sum.test.ts > adds";
		try {
			const host = piHost(rig);
			mergeGitGuardTestFailure(rig.cacheManager, rig.cwd, rig.runtime, FAILED, [
				path.join(rig.cwd, "filler.ts"),
			]);
			commitTestRunRecord(rig.cacheManager, rig.cwd, {
				kind: "publish",
				turn: beginTurnDeferrals({
					cwd: rig.cwd,
					sessionId: SESSION,
					prior: undefined,
					dbg: () => undefined,
				}),
				cut: [],
				fields: { content: FAILED, testRunGeneration: 1 },
			});
			fillerBlocker(rig, 300);
			const entry = await host.turnEnd();
			expect(entry?.content.split(FAILED)).toHaveLength(2);
			commitTestRunRecord(rig.cacheManager, rig.cwd, {
				kind: "mark-eligible",
				sessionId: SESSION,
				generation: 1,
				eligibleAt: Date.now(),
			});
			expect(
				await host.entries.draftForPrompt(host.reader(), (work) =>
					work(undefined),
				),
			).toBeUndefined();
		} finally {
			rig.cleanup();
		}
	});

	it("tells a new MCP session its blockers though the address is the same", async () => {
		// RECURRENCE GUARDED: #5999 S1 keys the slot by address, and the MCP host
		// has one address for every session. Judged by address alone, the last
		// delivery of an ended session would silence the next one's first.
		const rig = makeRig("pi-lens-5999-mcp-session-");
		try {
			const tell = async (session: string): Promise<string | undefined> => {
				rig.runtime.setTelemetryIdentity({ sessionId: session });
				fillerBlocker(rig, 300);
				await readOnlyTurn(rig, "host-address");
				return takeAs(rig, session, "host-address");
			};
			expect(await tell("mcp-session-1")).toContain("filler.ts");
			expect(await tell("mcp-session-1")).toBeUndefined();
			expect(await tell("mcp-session-2")).toContain("filler.ts");
		} finally {
			rig.cleanup();
		}
	});

	it("does not claim old rows when a retirement rewrite replaces the record text", async () => {
		// RECURRENCE GUARDED: #6623 G3. Partition retirement spread the stored
		// record, replaced content with the surviving partition's text and kept
		// rows; a reader with no slot then recorded rows the text never held.
		const rig = makeRig("pi-lens-6623-rewrite-rows-");
		try {
			const own = touch(rig, "own.ts", "export const a = 1;\n");
			const otherFile = touch(rig, "other.ts", "export const b = 1;\n");
			const ownText =
				"Unresolved from this turn — own.ts:\n🔴 STOP — own blocker";
			const otherText =
				"Unresolved from this turn — other.ts:\n🔴 STOP — other blocker";
			const row: ToldRow = {
				id: "old-row@1:1",
				kind: "error",
				file: "run.ts",
			};
			rig.cacheManager.writeCache(
				"turn-end-findings",
				{
					content: `${ownText}\n\nrun.ts:1:1 [r] old row text`,
					blockerContent: ownText,
					blockingFiles: [own],
					carriedBlockers: [
						{
							sessionId: "other-session",
							blockerContent: otherText,
							blockingFiles: [otherFile],
							blockerWrittenAt: Date.now(),
						},
					],
					hasBlockers: true,
					affectedFiles: [own, otherFile],
					sessionId: SESSION,
					projectSeqStart: 0,
					projectSeqEnd: 0,
					fileSeqByPath: {},
					fileContentHashes: {},
					rows: [row],
					consumed: false,
				},
				rig.cwd,
			);
			rig.runtime.beginTurn();
			await handleTurnEnd({
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd, undefined, true),
			});
			const entries = createTranscriptEntries({
				runtime: rig.runtime,
				cacheManager: rig.cacheManager,
				testRunnerOwnerId: "owner-3813",
				isShown: () => false,
			});
			const entry = entries.draft({
				cwd: rig.cwd,
				sessionId: "other-session",
				scope: rig.runtime.sessionScope,
				transcript: readTranscript(SessionManager.inMemory(rig.cwd)),
			});
			expect(entry?.content).toContain("other blocker");
			expect(entry?.content).not.toContain("old row text");
			expect(entry?.details.rows ?? []).toEqual([]);
		} finally {
			rig.cleanup();
		}
	});

	it("drops staged slot rows when a gate rewrite shortens the staged text", async () => {
		// RECURRENCE GUARDED: #6623 G3. withoutGone spread the staged message,
		// replaced its content and kept the old rows.
		const rig = makeRig("pi-lens-6623-slot-rows-");
		try {
			rig.lensGuard = true;
			const filler = fillerBlocker(rig, 300);
			late(rig, [[1, "r1", "bad row END"]], "lsp", "error");
			await readOnlyTurn(rig);
			expect(
				readDeliverySlot(rig.cwd, SESSION).staged?.rows ?? [],
			).toHaveLength(1);
			const other = new RuntimeCoordinator();
			other.setTelemetryIdentity({ sessionId: "session-other" });
			other.beginTurn();
			syncGitGuardRecord(
				other,
				rig.cacheManager,
				rig.cwd,
				filler,
				undefined,
				true,
			);
			const staged = readDeliverySlot(rig.cwd, SESSION).staged;
			expect(staged?.content ?? "").not.toContain("filler blocker");
			expect(staged?.rows ?? []).toEqual([]);
		} finally {
			rig.cleanup();
		}
	});

	it("drops rows when a passing test run rewrites the record text", () => {
		// RECURRENCE GUARDED: #6623 G3. clearGitGuardTestFailure spread the old
		// record, replaced its content with the blocker text and kept rows.
		const rig = makeRig("pi-lens-6623-clear-rows-");
		try {
			const file = touch(rig, "own.ts");
			const testFile = path.join(rig.cwd, "t.test.ts");
			fs.writeFileSync(testFile, "test();\n");
			const ownText =
				"Unresolved from this turn — own.ts:\n🔴 STOP — own blocker";
			const FAILURE = "❌ 1 test failed\n  adds";
			const row: ToldRow = {
				id: "old-row@1:1",
				kind: "error",
				file: "run.ts",
			};
			rig.cacheManager.writeCache(
				"turn-end-findings",
				{
					content: `${ownText}\n\n${FAILURE}`,
					blockerContent: ownText,
					blockingFiles: [file],
					testFailures: true,
					testFailureContent: FAILURE,
					testFailureFiles: [testFile],
					hasBlockers: true,
					affectedFiles: [file, testFile],
					sessionId: SESSION,
					projectSeqStart: 0,
					projectSeqEnd: 0,
					fileSeqByPath: {},
					fileContentHashes: {},
					rows: [row],
				},
				rig.cwd,
			);
			clearGitGuardTestFailure(rig.cacheManager, rig.cwd, rig.runtime, [
				testFile,
			]);
			const data = rig.cacheManager.readCache<Record<string, unknown>>(
				"turn-end-findings",
				rig.cwd,
				Number.POSITIVE_INFINITY,
			)?.data;
			expect(data?.content).toBe(ownText);
			expect(data?.rows).toBeUndefined();
		} finally {
			rig.cleanup();
		}
	});

	// The slot owns P's message; the record only adds what the slot lacks.
	// RECURRENCE GUARDED, every cell below: PR #6075 verify r5 F8 and F9. The
	// reader compared write times, so a gate rewrite, always the newest, took
	// the place of a message it carried only the blockers of.
	describe("a gate rewrite never takes the place of the waiting message", () => {
		const FAILURE = "❌ 1 test failed\n  adds numbers";
		const other = (): RuntimeCoordinator => {
			const runtime = new RuntimeCoordinator();
			runtime.setTelemetryIdentity({ sessionId: "session-other" });
			runtime.beginTurn();
			return runtime;
		};
		const cleans = (rig: Rig, name: string): void =>
			syncGitGuardRecord(
				other(),
				rig.cacheManager,
				rig.cwd,
				path.join(rig.cwd, name),
				undefined,
				true,
			);
		const fails = (rig: Rig, runtime = rig.runtime): void => {
			fs.writeFileSync(path.join(rig.cwd, "t.test.ts"), "test();\n");
			mergeGitGuardTestFailure(rig.cacheManager, rig.cwd, runtime, FAILURE, [
				path.join(rig.cwd, "t.test.ts"),
			]);
		};
		/** Which parts of P's messages a text holds. */
		const parts = (text = "") =>
			["a.ts", "b.ts", "c.ts"]
				.filter((name) => text.includes(`Unresolved from this turn — ${name}`))
				.concat(
					text.includes("past.ts cited past EOF") ? ["advisory"] : [],
					text.includes("Resolved this turn: fixed.ts") ? ["resolved"] : [],
					text.includes(FAILURE) ? ["failure"] : [],
				);
		/** P, resumed in a new process, as each host reads its message. */
		const readers = {
			pi: {
				address: undefined,
				take: (rig: Rig): string | undefined => {
					const resumed = new RuntimeCoordinator();
					resumed.setTelemetryIdentity({ sessionId: SESSION });
					return consumeTurnEndFindings(
						rig.cacheManager,
						rig.cwd,
						resumed,
						SESSION,
						SESSION,
					)?.messages[0]?.content;
				},
			},
			mcp: {
				address: "host-address",
				take: (rig: Rig): string | undefined => {
					const args = [SESSION, "host-address"] as const;
					const told = peekTurnEndFindings(
						rig.cacheManager,
						rig.cwd,
						rig.runtime,
						false,
						...args,
					)?.messages[0]?.content;
					acknowledgeTurnEndFindings(rig.cacheManager, rig.cwd, ...args);
					return told;
				},
			},
		};
		const turnEnd = (rig: Rig, deliveryAddress?: string): Promise<void> =>
			handleTurnEnd({
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd, undefined, true),
				...(deliveryAddress === undefined ? {} : { deliveryAddress }),
			});

		for (const [host, { address, take: request }] of Object.entries(readers)) {
			for (const [write, act, expected] of [
				["nothing", () => {}, ["a.ts", "b.ts", "c.ts"]],
				[
					"a clean write of a.ts",
					(rig: Rig) => cleans(rig, "a.ts"),
					["b.ts", "c.ts"],
				],
				[
					"a failing run",
					(rig: Rig) => fails(rig),
					["a.ts", "b.ts", "c.ts", "failure"],
				],
			] as const) {
				it(`tells c.ts, staged in the slot alone, after ${write} (${host})`, async () => {
					const rig = makeRig("pi-lens-5999-slot-owns-");
					try {
						namedBlocker(rig, "a.ts", 60);
						namedBlocker(rig, "b.ts", 60);
						await turnEnd(rig, address);
						rig.runtime.beginTurn();
						namedBlocker(rig, "c.ts", 60);
						const store = rig.cacheManager.writeCache.bind(rig.cacheManager);
						rig.cacheManager.writeCache = (scanner, data, cwd, meta) => {
							if (scanner === "turn-end-findings")
								throw new Error("the disk refuses the record");
							store(scanner, data, cwd, meta);
						};
						await turnEnd(rig, address);
						rig.cacheManager.writeCache = store;
						act(rig);
						expect(parts(request(rig))).toEqual(expected);
						expect(request(rig)).toBeUndefined();
					} finally {
						rig.cleanup();
					}
				});
			}

			for (const [write, act, expected] of [
				[
					"a clean write of one blocker",
					(rig: Rig) => cleans(rig, "a.ts"),
					["b.ts", "resolved"],
				],
				[
					"a failing run",
					(rig: Rig) => fails(rig),
					["a.ts", "b.ts", "resolved", "failure"],
				],
				[
					"a failing run that passed since",
					(rig: Rig) => {
						fails(rig);
						clearGitGuardTestFailure(rig.cacheManager, rig.cwd, rig.runtime, [
							path.join(rig.cwd, "t.test.ts"),
						]);
					},
					["a.ts", "b.ts", "resolved"],
				],
			] as const) {
				it(`keeps the message's other parts after ${write} (${host})`, async () => {
					const rig = makeRig("pi-lens-5999-parts-");
					try {
						const { file } = namedBlocker(rig, "fixed.ts", 60);
						rig.runtime.blockers.clearInlineBlockers(
							file,
							rig.runtime.nextWriteIndex(),
						);
						namedBlocker(rig, "a.ts", 60);
						namedBlocker(rig, "b.ts", 60);
						await turnEnd(rig, address);
						act(rig);
						const told = request(rig);
						expect(parts(told)).toEqual(expected);
						// Nothing changed on disk since either copy was stamped.
						expect(told).toContain("Fix 🔴 blockers before continuing");
						expect(request(rig)).toBeUndefined();
					} finally {
						rig.cleanup();
					}
				});
			}
		}

		it("tells a one-shot advisory that no later turn end composes again", async () => {
			const rig = makeRig("pi-lens-5999-one-shot-");
			try {
				namedBlocker(rig, "a.ts", 60);
				namedBlocker(rig, "b.ts", 60);
				pastEofRecord(rig, "past.ts", "z");
				await turnEnd(rig);
				cleans(rig, "a.ts");
				expect(parts(readers.pi.take(rig))).toEqual(["b.ts", "advisory"]);
			} finally {
				rig.cleanup();
			}
		});

		it("tells a newer message the record alone holds, beside the slot's older one", async () => {
			// The turn end's slot write was refused and its process died, so the
			// slot's file has the message before it. A slot told alone would settle
			// the record with c.ts unread.
			const rig = makeRig("pi-lens-5999-record-only-");
			const store = path.join(
				getProjectDataDir(rig.cwd),
				"cache",
				"turn-end-deliveries.json",
			);
			try {
				namedBlocker(rig, "a.ts", 60);
				await turnEnd(rig);
				const older = fs.readFileSync(store, "utf8");
				rig.runtime.beginTurn();
				namedBlocker(rig, "c.ts", 60);
				await turnEnd(rig);
				fs.writeFileSync(store, older);
				expect(parts(readers.pi.take(rig))).toEqual(["a.ts", "c.ts"]);
				expect(readers.pi.take(rig)).toBeUndefined();
			} finally {
				rig.cleanup();
			}
		});

		it("tells what the record adds though every file the slot's message names is deleted", async () => {
			// A message whose every file is gone is settled untold. Judged by the
			// slot's stamp alone, the failure went with it.
			const rig = makeRig("pi-lens-5999-deleted-");
			try {
				namedBlocker(rig, "a.ts", 60);
				await turnEnd(rig);
				fails(rig);
				fs.rmSync(path.join(rig.cwd, "a.ts"));
				const told = readers.pi.take(rig);
				expect(parts(told)).toContain("failure");
				expect(told).toContain("Historical finding");
			} finally {
				rig.cleanup();
			}
		});

		it("reads historical when either copy's files moved on, or its stamp cannot say", async () => {
			const rig = makeRig("pi-lens-5999-stale-copy-");
			try {
				const { file } = namedBlocker(rig, "a.ts", 60);
				const cases: Array<() => void> = [
					// The slot's: edited after the turn end, before the rewrite.
					() => {
						fs.appendFileSync(file, "// since\n");
						fails(rig);
					},
					// The record's, by a writer that stamps nothing, or part of it.
					...[undefined, true].map((truncated) => () => {
						const stamp = readDeliverySlot(rig.cwd, SESSION).staged?.provenance;
						rig.cacheManager.writeCache(
							"turn-end-findings",
							{
								content: FAILURE,
								deliverTo: SESSION,
								provenance: truncated && stamp && { ...stamp, truncated },
							},
							rig.cwd,
						);
					}),
				];
				for (const [index, rewrite] of cases.entries()) {
					// A failure the record still holds would join the slot's message.
					rig.cacheManager.clearCache("turn-end-findings", rig.cwd);
					rig.runtime.beginTurn();
					namedBlocker(rig, "a.ts", 60 + index);
					await turnEnd(rig);
					rewrite();
					const told = readers.pi.take(rig);
					expect(parts(told)).toEqual(["a.ts", "failure"]);
					expect(told).toContain("Historical finding");
				}
			} finally {
				rig.cleanup();
			}
		});

		it("drops the message when the files of both copies are deleted", async () => {
			const rig = makeRig("pi-lens-5999-both-deleted-");
			try {
				namedBlocker(rig, "a.ts", 60);
				await turnEnd(rig);
				fails(rig);
				fs.rmSync(path.join(rig.cwd, "a.ts"));
				fs.rmSync(path.join(rig.cwd, "t.test.ts"));
				expect(readers.pi.take(rig)).toBeUndefined();
			} finally {
				rig.cleanup();
			}
		});
	});

	it("reads a record a release before #5240 wrote as an ordinary message", () => {
		// RECURRENCE GUARDED: a record of any released shape must still be read.
		const rig = makeRig("pi-lens-5240-old-");
		try {
			const old = JSON.parse(
				fs.readFileSync(
					path.join(
						import.meta.dirname,
						"../fixtures/turn-end-findings/4.4.8-turn-end-findings.json",
					),
					"utf-8",
				),
			) as Record<string, unknown> & {
				affectedFiles: string[];
				blockingFiles: string[];
				provenance?: { files: Array<{ path: string }> };
			};
			// The 4.4.8 writer stamps absolute paths; this project stands in for
			// the one it ran in, holding the bytes the stamp captured.
			const file = touch(rig, "a.ts");
			old.affectedFiles = [file];
			old.blockingFiles = [file];
			for (const stamped of old.provenance?.files ?? []) stamped.path = file;
			rig.cacheManager.writeCache("turn-end-findings", old, rig.cwd);
			const taken = takeAs(rig, SESSION);
			expect(taken).toContain("OLD-RECORD-BLOCKER");
			// #5254 r1 F7: the old record's provenance is validated, not skipped:
			// it matches the file, so the message is not labelled historical.
			expect(taken).toContain("Fix 🔴 blockers before continuing");
		} finally {
			rig.cleanup();
		}
	});
});

describe("#5790: the commit gate's record keeps only cascade sections that show a finding", () => {
	const NOTE = "CASCADE-5790-NOTE";
	const cleanLayout = (cwd: string) => ({
		cwd,
		noun: "neighbor",
		includeReason: true,
		header: "",
		truncationLine: "",
		coverageLine: "",
		policySuppressed: 0,
	});
	/**
	 * One cascade run in the clean form: a layout whose every field holds its
	 * clean value, and one inconclusive neighbour with no diagnostic. `patch`
	 * turns one field away from its clean value.
	 */
	function run(rig: Rig, patch: (result: CascadeResult) => CascadeResult) {
		const primary = touch(rig, "casc-5790.ts");
		const neighbor = touch(rig, "casc-5790-dep.ts");
		const base = cascadeResult(primary, neighbor, NOTE);
		const result = patch({
			...base,
			neighbors: base.neighbors.map((n) => ({
				...n,
				diagnostics: [],
				inconclusive: true,
			})),
			layout: cleanLayout(rig.cwd),
		});
		rig.runtime.appendCascadeRun({
			filePath: primary,
			result,
			neighborCount: result.neighbors.length,
			diagnosticCount: 0,
		});
	}
	/**
	 * F4: neighbour B's error belongs to run 1, but a later run observes B, so
	 * run 1's section renders only neighbour A, inconclusive.
	 */
	function supersededRun(rig: Rig) {
		const primary = touch(rig, "casc-5790.ts");
		const a = touch(rig, "casc-5790-a.ts");
		const b = touch(rig, "casc-5790-b.ts");
		const withError = cascadeResult(primary, b, NOTE);
		const result: CascadeResult = {
			...withError,
			neighbors: [
				{
					filePath: a,
					reason: "imports",
					diagnostics: [],
					lspTouched: true,
					inconclusive: true,
				},
				...withError.neighbors,
			],
			layout: cleanLayout(rig.cwd),
		};
		rig.runtime.appendCascadeRun({
			filePath: primary,
			result,
			neighborCount: 2,
			diagnosticCount: 1,
		});
		rig.runtime.appendCascadeRun({
			filePath: touch(rig, "casc-5790-later.ts"),
			result: undefined,
			neighborCount: 1,
			diagnosticCount: 0,
			observedNeighborPaths: [b],
		});
		return b;
	}
	const withLayout = (r: CascadeResult, extra: Record<string, unknown>) =>
		({
			...r,
			layout: { ...cleanLayout(r.layout?.cwd ?? ""), ...extra },
		}) as CascadeResult;
	const withNeighbor = (r: CascadeResult, extra: Record<string, unknown>) =>
		({
			...r,
			neighbors: r.neighbors.map((n) => ({ ...n, ...extra })),
		}) as CascadeResult;

	// Recurrence (#5790): a finding-free cascade note in the record held the
	// commit gate until the next turn end. Review r1 found the first recognizer
	// admitted a truncated section, a suppressed count and an unanswered
	// primary, and judged the neighbours the section does not render: each
	// field the render reads now has one cell, and only the clean form leaves
	// the record.
	it.each([
		{ cell: "the clean form", kept: false, patch: (r: CascadeResult) => r },
		{
			cell: "truncated dependents (F1)",
			kept: true,
			patch: (r: CascadeResult) =>
				withLayout(r, { truncationLine: "... and 5 more dependent file(s)" }),
		},
		{
			cell: "findings suppressed by disposition (F2)",
			kept: true,
			patch: (r: CascadeResult) => withLayout(r, { policySuppressed: 3 }),
		},
		{
			cell: "a coverage line",
			kept: true,
			patch: (r: CascadeResult) =>
				withLayout(r, {
					coverageLine: "⚠️ Cascade did not evaluate 3 finding(s)",
				}),
		},
		{
			cell: "an unknown layout key",
			kept: true,
			patch: (r: CascadeResult) => withLayout(r, { futureField: "x" }),
		},
		{
			cell: "no layout",
			kept: true,
			patch: (r: CascadeResult) => ({ ...r, layout: undefined }),
		},
		{
			cell: "an unanswered primary (F3)",
			kept: true,
			patch: (r: CascadeResult) => ({
				...r,
				unansweredPrimaries: {
					notes: [{ serverIds: ["typescript"], line: "no primary answered" }],
					formattedWithoutNotes: r.formatted,
				},
			}),
		},
		{
			cell: "a neighbour diagnostic",
			kept: true,
			patch: (r: CascadeResult) =>
				withNeighbor(r, {
					diagnostics: cascadeResult("p.ts", "n.ts", "").neighbors[0]
						?.diagnostics,
				}),
		},
		{
			cell: "a neighbour no scanner covered",
			kept: true,
			patch: (r: CascadeResult) =>
				withNeighbor(r, { unconfirmedServerIds: ["ast-grep"] }),
		},
		{
			cell: "a neighbour with no primary",
			kept: true,
			patch: (r: CascadeResult) =>
				withNeighbor(r, {
					primaryUnavailable: { serverIds: ["typescript"], cause: "unstarted" },
				}),
		},
		{
			cell: "an unknown neighbour key",
			kept: true,
			patch: (r: CascadeResult) => withNeighbor(r, { futureField: 1 }),
		},
	])("$cell: the record keeps the section = $kept", async ({ kept, patch }) => {
		const rig = makeRig("pi-lens-5790-");
		try {
			rig.lensGuard = true;
			run(rig, patch);
			// The agent is told in every cell.
			expect(await endTurn(rig)).toContain(NOTE);
			const record = rig.cacheManager.readCache<{ blockerContent?: string }>(
				"turn-end-findings",
				rig.cwd,
				Number.POSITIVE_INFINITY,
			)?.data;
			expect((record?.blockerContent ?? "").includes(NOTE)).toBe(kept);
			expect(
				evaluateGitGuard(rig.runtime, rig.cacheManager, rig.cwd).block,
			).toBe(kept);
		} finally {
			rig.cleanup();
		}
	});

	// F4 (CodeRabbit): the section renders the owned neighbours, so they are
	// what it is judged by; a test suggestion for the superseded error is a
	// part the clean form does not include, so it keeps the section.
	it.each([
		{
			cell: "a superseded neighbour's error (F4)",
			suggest: false,
			kept: false,
		},
		{ cell: "a test suggestion beside it", suggest: true, kept: true },
	])(
		"$cell: the record keeps the section = $kept",
		async ({ suggest, kept }) => {
			const rig = makeRig("pi-lens-5790-owned-");
			try {
				rig.lensGuard = true;
				const b = supersededRun(rig);
				const deps = makeDeps(
					rig.runtime,
					rig.cacheManager,
					rig.cwd,
					undefined,
					true,
				);
				if (suggest)
					deps.testRunnerClient = {
						getTestRunTarget: () => null,
						suggestTestFiles: () => [
							{
								testFile: path.join(rig.cwd, "b.test.ts"),
								sourceFile: b,
								runner: "vitest",
							},
						],
					};
				await handleTurnEnd(deps);
				const told =
					consumeTurnEndFindings(rig.cacheManager, rig.cwd, rig.runtime)
						?.messages?.[0]?.content ?? "";
				expect(told).toContain("casc-5790-a.ts");
				expect(told).not.toContain("cascade message");
				const record = rig.cacheManager.readCache<{ blockerContent?: string }>(
					"turn-end-findings",
					rig.cwd,
					Number.POSITIVE_INFINITY,
				)?.data;
				expect((record?.blockerContent ?? "").includes("casc-5790-a.ts")).toBe(
					kept,
				);
				expect(
					evaluateGitGuard(rig.runtime, rig.cacheManager, rig.cwd).block,
				).toBe(kept);
			} finally {
				rig.cleanup();
			}
		},
	);

	// The second writer: a turn end that repeats a message no request took yet
	// rewrites the record on its duplicate path (#5240), from the same parts.
	it("leaves the note out of the record a duplicate turn end rewrites", async () => {
		const rig = makeRig("pi-lens-5790-dup-");
		try {
			rig.lensGuard = true;
			const file = touch(rig, "a.ts", "eval(x);\n");
			rig.runtime.blockers.recordInlineBlockers(
				file,
				"🔴 STOP — 1 issue(s) must be fixed:\n  L1: eval() is banned",
				rig.runtime.nextWriteIndex(),
				["ast-grep"],
				[1],
			);
			const form = (r: CascadeResult) => r;
			const deps = () =>
				makeDeps(rig.runtime, rig.cacheManager, rig.cwd, undefined, true);
			run(rig, form);
			await handleTurnEnd(deps());
			run(rig, form);
			await handleTurnEnd(deps());
			const record = rig.cacheManager.readCache<{
				blockerContent?: string;
				consumed?: boolean;
			}>("turn-end-findings", rig.cwd, Number.POSITIVE_INFINITY)?.data;
			// The duplicate path marks the record consumed; the first write does not.
			expect(record?.consumed).toBe(true);
			expect(record?.blockerContent).toContain("eval() is banned");
			expect(record?.blockerContent).not.toContain(NOTE);
		} finally {
			rig.cleanup();
		}
	});
});

describe("#6368 r7: skip-note hold state table cells (T3-T6)", () => {
	const skipResult = {
		status: "skipped" as const,
		semantic: "none" as const,
		diagnostics: [],
		skipReason: "not-installed" as const,
	};

	it("drops a retired secondary's cut skip note instead of requeuing it under the live coordinator (T3)", async () => {
		const rig = makeRig("pi-lens-6368-t3-");
		const secondary = beginScope({ role: "secondary" });
		const secondarySession = "secondary-6368-t3";
		try {
			const fillerFile = fillerBlocker(rig, 1000, secondarySession);
			rig.cacheManager.addModifiedRange(
				fillerFile,
				{ start: 1, end: 1 },
				false,
				rig.cwd,
				secondarySession,
			);
			const owner = rig.runtime.captureSessionGeneration();
			const file = touch(rig, "run-t3.ts");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
			deferRunnerFindings({
				filePath: file,
				cwd: rig.cwd,
				projectRoot: rig.cwd,
				runnerId: "slow-runner",
				markedAtMs: Date.now(),
				promise: Promise.resolve(skipResult),
				session: owner,
			});
			const deps = {
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
				sessionId: secondarySession,
				sessionScope: secondary,
			};
			await handleTurnEnd({
				...deps,
				knipClient: {
					...deps.knipClient,
					analyze: async () => {
						retireScope(secondary, "shutdown");
						return EMPTY_KNIP_RESULT;
					},
				},
			});
			expect(pendingRunnerFindingsSize()).toBe(0);
			rig.runtime.beginTurn();
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));
			expect(pendingRunnerFindingsSize()).toBe(0);
		} finally {
			retireScope(secondary, "test");
			rig.cleanup();
		}
	});

	it("labels a note requeued across the primary reset carried, never current (T4)", async () => {
		const rig = makeRig("pi-lens-6368-t4-");
		const secondary = beginScope({ role: "secondary" });
		const secondarySession = "secondary-6368-t4";
		try {
			rig.runtime.beginTurn(secondarySession);
			rig.runtime.beginTurn(secondarySession);
			rig.runtime.beginTurn(secondarySession);
			const fillerFile = fillerBlocker(rig, 1000, secondarySession);
			rig.cacheManager.addModifiedRange(
				fillerFile,
				{ start: 1, end: 1 },
				false,
				rig.cwd,
				secondarySession,
			);
			deferSettled(rig, "run-t4.ts", skipResult);
			const deps = {
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
				sessionId: secondarySession,
				sessionScope: secondary,
			};
			await handleTurnEnd({
				...deps,
				knipClient: {
					...deps.knipClient,
					analyze: async () => {
						rig.runtime.resetForSession();
						return EMPTY_KNIP_RESULT;
					},
				},
			});
			expect(pendingRunnerFindingsSize()).toBe(1);

			rig.runtime.blockers.clearInlineBlockers(
				fillerFile,
				rig.runtime.nextWriteIndex(),
			);
			rig.runtime.beginTurn(secondarySession);
			rig.cacheManager.addModifiedRange(
				fillerFile,
				{ start: 1, end: 1 },
				false,
				rig.cwd,
				secondarySession,
			);
			await handleTurnEnd(deps);
			const staged = readDeliverySlot(rig.cwd, secondarySession).staged;
			expect(staged?.content).toContain("Deferred runner slow-runner skipped");
			expect(staged?.provenance?.truncated).toBe(true);
		} finally {
			retireScope(secondary, "test");
			rig.cleanup();
		}
	});

	it("does not promise or count a skip note as held when the pending entry's session is stale (T5)", async () => {
		const rig = makeRig("pi-lens-6368-t5-");
		const secondary = beginScope({ role: "secondary" });
		const secondarySession = "secondary-6368-t5";
		try {
			const fillerFile = fillerBlocker(rig, 1000, secondarySession);
			rig.cacheManager.addModifiedRange(
				fillerFile,
				{ start: 1, end: 1 },
				false,
				rig.cwd,
				secondarySession,
			);
			const owner = rig.runtime.captureSessionGeneration();
			const file = touch(rig, "run-t5.ts");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
			deferRunnerFindings({
				filePath: file,
				cwd: rig.cwd,
				projectRoot: rig.cwd,
				runnerId: "slow-runner",
				markedAtMs: Date.now(),
				promise: Promise.resolve(skipResult),
				session: owner,
			});
			const deps = {
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
				sessionId: secondarySession,
				sessionScope: secondary,
			};
			await handleTurnEnd({
				...deps,
				knipClient: {
					...deps.knipClient,
					analyze: async () => {
						rig.runtime.resetForSession();
						return EMPTY_KNIP_RESULT;
					},
				},
			});
			const first =
				consumeTurnEndFindings(
					rig.cacheManager,
					rig.cwd,
					rig.runtime,
					secondarySession,
				)?.messages?.[0]?.content ?? "";
			expect(first).toContain("(truncated");
			expect(first).not.toContain("held for the next turn");
			expect(pendingRunnerFindingsSize()).toBe(0);
			expect(ledgerCount("turn-end-sections-held")).toBe(0);
			expect(ledgerCount("deferred-runner-note-dropped")).toBe(1);
		} finally {
			retireScope(secondary, "test");
			rig.cleanup();
		}
	});

	it("keeps an acknowledged skip cause suppressed across a suppressed-as-identical delivery (T6)", async () => {
		const rig = makeRig("pi-lens-6368-t6-dup-");
		try {
			deferSettled(rig, "run-dup-a.ts", skipResult);
			await endTurn(rig);

			nextTurn(rig, 2);
			deferSettled(rig, "run-dup-b.ts", skipResult);
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));

			nextTurn(rig, 3);
			deferSettled(rig, "run-dup-c.ts", skipResult);
			deferSettled(
				rig,
				"run-dup-d.ts",
				{
					status: "skipped",
					semantic: "none",
					diagnostics: [],
					skipReason: "not-configured",
				},
				"other-runner",
			);
			const third = await endTurn(rig);
			expect(third).toContain("Deferred runner other-runner skipped");
			expect(third).not.toContain("Deferred runner slow-runner skipped");
		} finally {
			rig.cleanup();
		}
	});

	it("commits an MCP-addressed skip cause at the reading request through the coordinator's scope (T6)", async () => {
		const rig = makeRig("pi-lens-6368-t6-mcp-");
		try {
			const deps = () => ({
				...makeDeps(rig.runtime, rig.cacheManager, rig.cwd),
				deliveryAddress: "mcp-host",
			});
			deferSettled(rig, "run-mcp-a.ts", skipResult);
			await handleTurnEnd(deps());
			const peeked = peekTurnEndFindings(
				rig.cacheManager,
				rig.cwd,
				rig.runtime,
				false,
				SESSION,
				"mcp-host",
			);
			expect(peeked?.messages?.[0]?.content).toContain(
				"Deferred runner slow-runner skipped",
			);
			acknowledgeTurnEndFindings(
				rig.cacheManager,
				rig.cwd,
				SESSION,
				"mcp-host",
				rig.runtime,
			);

			nextTurn(rig, 2);
			deferSettled(rig, "run-mcp-b.ts", skipResult);
			deferSettled(
				rig,
				"run-mcp-c.ts",
				{
					status: "skipped",
					semantic: "none",
					diagnostics: [],
					skipReason: "not-configured",
				},
				"other-runner",
			);
			await handleTurnEnd(deps());
			const told =
				peekTurnEndFindings(
					rig.cacheManager,
					rig.cwd,
					rig.runtime,
					false,
					SESSION,
					"mcp-host",
				)?.messages?.[0]?.content ?? "";
			expect(told).toContain("Deferred runner other-runner skipped");
			expect(told).not.toContain("Deferred runner slow-runner skipped");
		} finally {
			rig.cleanup();
		}
	});

	it("renders a fresh same-cause skip after the staged notice expired unread (T6)", async () => {
		const rig = makeRig("pi-lens-6368-t6-");
		try {
			deferSettled(rig, "run-t6-a.ts", skipResult);
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));

			const realNow = Date.now();
			const now = vi
				.spyOn(Date, "now")
				.mockReturnValue(realNow + DEFAULT_MAX_AGE_MS + 60_000);
			try {
				readDeliverySlot(rig.cwd, SESSION);
			} finally {
				now.mockRestore();
			}

			nextTurn(rig, 2);
			deferSettled(rig, "run-t6-b.ts", skipResult);
			deferSettled(
				rig,
				"run-t6-c.ts",
				{
					status: "skipped",
					semantic: "none",
					diagnostics: [],
					skipReason: "not-configured",
				},
				"other-runner",
			);
			const text = await endTurn(rig);
			expect(text).toContain("Deferred runner slow-runner skipped");
			expect(text).toContain("Deferred runner other-runner skipped");
		} finally {
			rig.cleanup();
		}
	});

	it("leaves a skip cause uncommitted when a duplicate turn ends over an unread staged message (R8-F1)", async () => {
		const rig = makeRig("pi-lens-6368-r8-f1-");
		try {
			deferSettled(rig, "run-f1-a.ts", skipResult);
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));

			nextTurn(rig, 2);
			deferSettled(rig, "run-f1-b.ts", skipResult);
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));

			const realNow = Date.now();
			const now = vi
				.spyOn(Date, "now")
				.mockReturnValue(realNow + DEFAULT_MAX_AGE_MS + 60_000);
			try {
				readDeliverySlot(rig.cwd, SESSION);
			} finally {
				now.mockRestore();
			}

			nextTurn(rig, 3);
			deferSettled(rig, "run-f1-c.ts", skipResult);
			deferSettled(
				rig,
				"run-f1-d.ts",
				{
					status: "skipped",
					semantic: "none",
					diagnostics: [],
					skipReason: "not-configured",
				},
				"other-runner",
			);
			const third = await endTurn(rig);
			expect(third).toContain("Deferred runner slow-runner skipped");
			expect(third).toContain("Deferred runner other-runner skipped");
		} finally {
			rig.cleanup();
		}
	});

	it("refuses a retired session's skip-cause commit and records the stale write (R8-F2)", async () => {
		const rig = makeRig("pi-lens-6368-r8-f2-");
		try {
			deferSettled(rig, "run-f2-a.ts", skipResult);
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));
			const retired = rig.runtime.sessionScope;
			retireScope(retired, "shutdown");
			const text =
				consumeTurnEndFindings(rig.cacheManager, rig.cwd, rig.runtime)
					?.messages?.[0]?.content ?? "";
			expect(text).toContain("Deferred runner slow-runner skipped");
			expect(
				hasDeferredSkipNoticed(retired, "slow-runner\0not installed"),
			).toBe(false);
			expect(
				getDegradationSummary()
					.filter((entry) => entry.kind === "generation-guard-stale-write")
					.flatMap((entry) => entry.latestReasons.map((r) => r.subject)),
			).toContain("runtime-session:turn-end:deferred-skip-cause-ack:own");
		} finally {
			rig.cleanup();
		}
	});

	it("merges the record's skip causes with its news when the slot is told (B7)", async () => {
		const rig = makeRig("pi-lens-6368-b7-news-");
		try {
			deferSettled(rig, "run-b7-a.ts", skipResult);
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));
			const stored = rig.cacheManager.readCache<Record<string, unknown>>(
				"turn-end-findings",
				rig.cwd,
				Number.POSITIVE_INFINITY,
			)?.data;
			expect(stored).toBeDefined();
			rig.cacheManager.writeCache(
				"turn-end-findings",
				{
					...stored,
					content: `${String(stored?.content ?? "")}\n\nDeferred runner record-runner skipped: not configured`,
					skipCauses: ["record-runner\0not configured"],
				},
				rig.cwd,
			);

			const peeked = peekTurnEndFindings(
				rig.cacheManager,
				rig.cwd,
				rig.runtime,
				false,
				SESSION,
				SESSION,
			);
			expect(peeked?.skipCauses).toEqual([
				"slow-runner\0not installed",
				"record-runner\0not configured",
			]);

			const told =
				consumeTurnEndFindings(
					rig.cacheManager,
					rig.cwd,
					rig.runtime,
					SESSION,
					SESSION,
				)?.messages?.[0]?.content ?? "";
			expect(told).toContain("Deferred runner slow-runner skipped");
			expect(told).toContain("Deferred runner record-runner skipped");
			expect(
				hasDeferredSkipNoticed(
					rig.runtime.sessionScope,
					"slow-runner\0not installed",
				),
			).toBe(true);
			expect(
				hasDeferredSkipNoticed(
					rig.runtime.sessionScope,
					"record-runner\0not configured",
				),
			).toBe(true);
		} finally {
			rig.cleanup();
		}
	});

	it("merges the record's skip causes even when it adds no news paragraph (B7)", async () => {
		const rig = makeRig("pi-lens-6368-b7-same-");
		try {
			deferSettled(rig, "run-b7-b.ts", skipResult);
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));
			const staged = readDeliverySlot(rig.cwd, SESSION).staged;
			expect(staged?.content).toContain("Deferred runner slow-runner skipped");
			const stored = rig.cacheManager.readCache<Record<string, unknown>>(
				"turn-end-findings",
				rig.cwd,
				Number.POSITIVE_INFINITY,
			)?.data;
			rig.cacheManager.writeCache(
				"turn-end-findings",
				{
					...stored,
					content: staged?.content,
					skipCauses: ["record-runner\0not configured"],
				},
				rig.cwd,
			);

			const peeked = peekTurnEndFindings(
				rig.cacheManager,
				rig.cwd,
				rig.runtime,
				false,
				SESSION,
				SESSION,
			);
			expect(peeked?.skipCauses).toEqual([
				"slow-runner\0not installed",
				"record-runner\0not configured",
			]);

			consumeTurnEndFindings(
				rig.cacheManager,
				rig.cwd,
				rig.runtime,
				SESSION,
				SESSION,
			);
			expect(
				hasDeferredSkipNoticed(
					rig.runtime.sessionScope,
					"record-runner\0not configured",
				),
			).toBe(true);
		} finally {
			rig.cleanup();
		}
	});

	it("commits skip causes only after the blocker record is written (B3)", async () => {
		// RECURRENCE GUARDED: PR #6368 B3. settleWaiting committed the skip
		// causes before settleStagedTurnEnd rewrote the blocker record; a
		// throwing writeCache acknowledged causes for a message never returned.
		const rig = makeRig("pi-lens-6368-b3-");
		const key = "slow-runner\0not installed";
		try {
			fillerBlocker(rig, 80);
			deferSettled(rig, "run-b3.ts", skipResult);
			await handleTurnEnd(
				makeDeps(rig.runtime, rig.cacheManager, rig.cwd, undefined, true),
			);
			const store = rig.cacheManager.writeCache.bind(rig.cacheManager);
			rig.cacheManager.writeCache = (scanner, data, cwd, meta) => {
				if (scanner === "turn-end-findings")
					throw new Error("probe: turn-end record write failed");
				store(scanner, data, cwd, meta);
			};
			expect(() =>
				consumeTurnEndFindings(rig.cacheManager, rig.cwd, rig.runtime),
			).toThrow("probe: turn-end record write failed");
			expect(hasDeferredSkipNoticed(rig.runtime.sessionScope, key)).toBe(false);
			rig.cacheManager.writeCache = store;
			const retry =
				consumeTurnEndFindings(rig.cacheManager, rig.cwd, rig.runtime)
					?.messages?.[0]?.content ?? "";
			expect(retry).toContain("Deferred runner slow-runner skipped");
			expect(hasDeferredSkipNoticed(rig.runtime.sessionScope, key)).toBe(true);
		} finally {
			rig.cleanup();
		}
	});

	it("does not commit skip causes for a message discarded because every file was deleted (B4)", async () => {
		// RECURRENCE GUARDED: PR #6368 B4. consumeTurnEndFindings settled the
		// message (committing its skip causes) before validation.allFilesDeleted
		// returned nothing, suppressing the model's next same-cause notice.
		const rig = makeRig("pi-lens-6368-b4-");
		try {
			const file = deferSettled(rig, "run-b4.ts", skipResult);
			await handleTurnEnd(makeDeps(rig.runtime, rig.cacheManager, rig.cwd));
			fs.rmSync(file);
			expect(
				consumeTurnEndFindings(rig.cacheManager, rig.cwd, rig.runtime),
			).toBeUndefined();
			expect(
				hasDeferredSkipNoticed(
					rig.runtime.sessionScope,
					"slow-runner\0not installed",
				),
			).toBe(false);

			nextTurn(rig, 2);
			deferSettled(rig, "run-b4-b.ts", skipResult);
			deferSettled(
				rig,
				"run-b4-c.ts",
				{
					status: "skipped",
					semantic: "none",
					diagnostics: [],
					skipReason: "not-configured",
				},
				"other-runner",
			);
			const text = await endTurn(rig);
			expect(text).toContain("Deferred runner slow-runner skipped");
		} finally {
			rig.cleanup();
		}
	});
});
