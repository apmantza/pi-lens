import * as fs from "node:fs";
import {
	resetLateDelta,
	errorGoneAt,
	setRequirePreExistingFixes,
} from "../../clients/dispatch/late-delta.js";
import { resetDispatchBaselines } from "../../clients/dispatch/integration.js";
import { normalizeLoggedPath } from "../../clients/path-utils.js";
import { pendingAuxiliaryCoverageSize } from "../../clients/lsp/pending-aux-coverage.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	collectSettledLateAnswers,
	LATE_AUX_SETTLE_BOUND_MS,
} from "../../clients/late-answer-drain.js";
import {
	_resetAgentNudgeForTests,
	queueAgentAdvisory,
	agentAdvisoryStore,
	queueMissingAnswerLine,
} from "../../clients/agent-nudge.js";
import { takeAgentNudge } from "../support/agent-nudges.js";
import {
	adoptHandoff,
	beginScope,
	retireScope,
	snapshotSessionStores,
} from "../../clients/session-scope.js";
import {
	markPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	resetPendingAuxiliaryCoverage,
	peekPendingLatePrimaryCoverage,
	peekLatePrimaryPairsToSettle,
	drainPendingAuxiliaryCoverage,
	hasPendingAuxiliaryCoverage,
	pendingAuxiliaryCoverageClaimCountForTests,
	MAX_LATE_AUX_REARMS,
} from "../../clients/lsp/pending-aux-coverage.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	absorbLatePrimaryBlockers,
	recordLatePrimaryBlockers,
} from "../../clients/late-answer-drain.js";
import { convertLspDiagnostics } from "../../clients/dispatch/utils/lsp-diagnostics.js";
import {
	evaluateGitGuard,
	resolveCommitScope,
	syncGitGuardRecord,
} from "../../clients/git-guard.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";
import { dispatchEditedLine } from "../support/late-delta-dispatch.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	lateFindingsMessage,
	noteLateAnswer,
	readTranscript,
	toldRow,
	type ToldRow,
} from "../../clients/transcript-delivery.js";
import { lateAnswerBlockers } from "../../clients/open-blockers.js";
import { createTranscriptEntries } from "../../clients/turn-finding-entries.js";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
	resetOncePerSessionPhases,
} from "../../clients/latency-logger.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";

beforeEach(() => {
	vi.stubEnv("PI_LENS_TEST_MODE", "0");
	resetPendingAuxiliaryCoverage();
	resetBoundedTelemetry();
	resetDegradationLedger();
	resetOncePerSessionPhases();
	_resetAgentNudgeForTests();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	resetPendingAuxiliaryCoverage();
});

function fixture() {
	const env = setupTestEnvironment("pi-lens-settle-drain");
	const file = path.join(env.tmpDir, "code.py");
	fs.writeFileSync(file, "value = 1\n");
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(file, past, past);
	return {
		file,
		cwd: env.tmpDir,
		sessionId: "settle-test-session",
		signal: undefined,
		isCurrent: () => true,
		runtime: new RuntimeCoordinator(),
		cacheManager: new CacheManager(false),
		lensGuardEnabled: false,
	};
}

async function gaps() {
	await flushLatencyLog();
	const read = readNdjsonRows(getLatencyLogPath());
	expect(read.skipped).toBe(0);
	return read.rows.filter(
		(r) =>
			r.phase === "lsp_scanner_coverage_gap" &&
			String((r.metadata as any)?.source).startsWith("late-"),
	);
}

/** Every settle row, optionally only the delivery-disabled interrupt rows. */
async function settleRows(outcome?: "delivery-disabled") {
	await flushLatencyLog();
	const read = readNdjsonRows(getLatencyLogPath());
	expect(read.skipped).toBe(0);
	return read.rows.filter((r) => {
		if (r.phase !== "late_auxiliary_settle") return false;
		const metadata = r.metadata as Record<string, unknown> | undefined;
		return outcome === undefined ? true : metadata?.outcome === outcome;
	});
}

beforeEach(() => resetLateDelta());

describe("settlement late-answer drain", () => {
	it("C1.1 does not resurrect a blocker after a clean absorb during the next probe", async () => {
		const args = fixture();
		const other = path.join(args.cwd, "other.py");
		fs.copyFileSync(args.file, other);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(other, past, past);
		const mark = Date.now() - 2000;
		let phase = 0;
		let retiredDuringProbe = -1;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (file: string) => {
				if (phase === 2)
					return file === args.file
						? new Map([
								["rust-analyzer", { diags: [], publishedAt: mark + 2000 }],
							])
						: new Map();
				if (phase++ === 0)
					return new Map([
						[
							"rust-analyzer",
							{
								diags: [rustDiag("STALE_BLOCKER_C11")],
								publishedAt: mark + 1000,
							},
						],
					]);
				retiredDuringProbe = (
					await absorbLatePrimaryBlockers(
						args.runtime,
						args.cwd,
						args.sessionId,
					)
				).retired;
				return new Map([
					["rust-analyzer", { diags: [], publishedAt: mark + 1000 }],
				]);
			},
		});
		for (const file of [args.file, other])
			markPendingLatePrimaryCoverage(
				file,
				["rust-analyzer"],
				mark,
				undefined,
				args.sessionId,
			);
		await collectSettledLateAnswers(args);
		expect(retiredDuringProbe).toBe(1);
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file) ?? [],
		).toEqual([]);
		expect(
			evaluateGitGuard(
				args.runtime,
				args.cacheManager,
				args.cwd,
				"pi",
				args.sessionId,
			).block,
		).toBe(false);
	});

	it("C1.1 does not reconcile a pair cleared by clean absorb during its own probe", async () => {
		const args = fixture();
		const mark = Date.now() - 2000;
		let absorbing = false;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				if (absorbing)
					return new Map([
						["rust-analyzer", { diags: [], publishedAt: mark + 2000 }],
					]);
				absorbing = true;
				await absorbLatePrimaryBlockers(args.runtime, args.cwd, args.sessionId);
				return new Map([
					[
						"rust-analyzer",
						{
							diags: [rustDiag("CLEARED_DURING_PROBE")],
							publishedAt: mark + 1000,
						},
					],
				]);
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			mark,
			undefined,
			args.sessionId,
		);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file) ?? [],
		).toEqual([]);
	});

	it("C1.1 does not re-record a cleanly absorbed blocker after a same-probe producer re-mark", async () => {
		const args = fixture();
		const t0 = Date.now() - 4000;
		const t1 = t0 + 1000;
		const t2 = t0 + 2000;
		const t3 = t0 + 3000;
		recordLatePrimaryBlockers(
			args.runtime,
			args.file,
			"rust-analyzer",
			convertLspDiagnostics([rustDiag("OLD_BLOCKER_R7")], args.file),
			t0,
			fs.readFileSync(args.file),
			args.sessionId,
		);
		let phase = "settle";
		let retiredDuringProbe = -1;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				if (phase === "absorbing")
					return new Map([
						[
							"rust-analyzer",
							{ diags: [], publishedAt: t2, answerRecoveryOwed: false },
						],
					]);
				if (phase === "settle") {
					phase = "absorbing";
					retiredDuringProbe = (
						await absorbLatePrimaryBlockers(
							args.runtime,
							args.cwd,
							args.sessionId,
						)
					).retired;
					markPendingLatePrimaryCoverage(
						args.file,
						["rust-analyzer"],
						t3,
						undefined,
						args.sessionId,
					);
					phase = "returning";
					return new Map([
						[
							"rust-analyzer",
							{
								diags: [rustDiag("STALE_BLOCKER_AFTER_CLEAN_ABSORB_R7")],
								publishedAt: t1,
								answerRecoveryOwed: false,
							},
						],
					]);
				}
				return new Map();
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			t0,
			undefined,
			args.sessionId,
		);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		expect(retiredDuringProbe).toBe(1);
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file) ?? [],
		).toEqual([]);
		expect(
			evaluateGitGuard(
				args.runtime,
				args.cacheManager,
				args.cwd,
				"pi",
				args.sessionId,
			).block,
		).toBe(false);
		const pairs = peekLatePrimaryPairsToSettle();
		expect(pairs).toHaveLength(1);
		expect(pairs[0]?.markedAtMs).toBe(t3);
		expect(pairs[0]?.deliveredAnswerAtMs).toBeUndefined();
		expect(pendingAuxiliaryCoverageClaimCountForTests()).toBe(0);
	});

	it("C2.1 does not evict a live claim when a producer replaces the newest pair at cap", async () => {
		const args = fixture();
		const abortA = new AbortController();
		const abortB = new AbortController();
		let enter!: () => void;
		let release!: () => void;
		const entered = new Promise<void>((resolve) => {
			enter = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let first = true;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				if (first) {
					first = false;
					enter();
					await gate;
				} else abortB.abort();
				return new Map();
			},
		});
		const mark = Date.now() - 2000;
		for (let i = 1; i <= 50; i++)
			markPendingAuxiliaryCoverage(args.file, [`syn-aux-${i}`], mark);
		const settle = collectSettledLateAnswers({
			...args,
			signal: abortA.signal,
		});
		await entered;
		let drained: string[] = [];
		try {
			markPendingAuxiliaryCoverage(args.file, ["syn-aux-50"], mark + 500);
			await collectSettledLateAnswers({
				...args,
				sessionId: "B",
				signal: abortB.signal,
			});
			drained = drainPendingAuxiliaryCoverage().map((pair) => pair.serverId);
		} finally {
			abortA.abort();
			release();
			await settle;
		}
		expect(drained).not.toContain("syn-aux-1");
		expect(drained).toContain("syn-aux-50");
	});

	it("C3.1 does not restore a cap-evicted claimed pair over the new producer mark", async () => {
		const args = fixture();
		let enabled = true;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				markPendingAuxiliaryCoverage(args.file, ["syn-new"], Date.now());
				enabled = false;
				return new Map();
			},
		});
		for (let i = 1; i <= 50; i++)
			markPendingAuxiliaryCoverage(
				args.file,
				[`syn-aux-${i}`],
				Date.now() - 2000,
			);
		expect(
			await collectSettledLateAnswers({
				...args,
				isDeliveryEnabled: () => enabled,
			}),
		).toBeUndefined();
		expect(hasPendingAuxiliaryCoverage(args.file, "syn-new")).toBe(true);
		expect(hasPendingAuxiliaryCoverage(args.file, "syn-aux-1")).toBe(false);
	});

	it("pins the measured bound to all 66 raw extraction rows", () => {
		const read = readNdjsonRows(
			fileURLToPath(
				new URL(
					"../fixtures/lsp-ux/late-aux-latency-6369.jsonl",
					import.meta.url,
				),
			),
		);
		expect(read.skipped).toBe(0);
		expect(read.rows).toHaveLength(66);
		const samples = read.rows
			.flatMap((r) => (r.metadata as any).outcomes)
			.filter((o) => o.serverId === "opengrep" && o.outcome === "answered")
			.map((o) => o.elapsedSinceNotifyMs)
			.sort((a, b) => a - b);
		expect(samples).toHaveLength(46);
		expect(samples[Math.floor(samples.length * 0.95)]).toBe(2482);
		expect(samples.at(-1)).toBe(2502);
		expect(LATE_AUX_SETTLE_BOUND_MS).toBe(3000);
		expect(LATE_AUX_SETTLE_BOUND_MS - samples.at(-1)).toBeGreaterThan(250);
	});
	it("takes no foreign primary pair and does no probe without an auxiliary", async () => {
		const args = fixture();

		await installLspServiceDouble(null);
		markPendingLatePrimaryCoverage(
			args.file,
			["pyright"],
			Date.now() - 2000,
			undefined,
			"other-session",
		);
		const before = peekPendingLatePrimaryCoverage();
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		expect(peekPendingLatePrimaryCoverage()).toEqual(before);
	});
	it("collects the settling session's pending primary pair and delivers its superseding answer", async () => {
		const args = fixture();
		const publishedAt = Date.now() - 1000;
		const probe = vi.fn(
			async (_filePath: string, _serverIds: ReadonlySet<string>) =>
				new Map([
					[
						"rust-analyzer",
						{
							diags: [
								{
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 4 },
									},
									message: "late primary warning",
									severity: 2,
									code: "E0001",
									source: "rustc",
								},
							],
							publishedAt,
							answerRecoveryOwed: false,
						},
					],
				]),
		);
		await installLspServiceDouble({ readCachedDiagnosticsForServers: probe });
		const beforeRows = (await settleRows()).length;
		const markedAt = Date.now() - 2000;
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		const content = await collectSettledLateAnswers(args);
		expect(content).toContain("rust-analyzer found ");
		expect(content).toContain("late primary warning");
		expect(probe).toHaveBeenCalledTimes(1);
		expect(probe.mock.calls[0]?.[1]).toEqual(new Set(["rust-analyzer"]));
		expect(peekPendingLatePrimaryCoverage()).toEqual([]);
		// #6430 r9 G1: settle never consumes a primary pair; it stays watermarked
		// at the publication it judged.
		const [kept] = peekLatePrimaryPairsToSettle();
		expect(kept?.deliveredAnswerAtMs).toBe(publishedAt);
		const rows = (await settleRows()).slice(beforeRows);
		expect(rows).toHaveLength(1);
		const metadata = rows[0]!.metadata as Record<string, unknown>;
		expect(metadata.deliveredPrimaryParts).toBe(1);
		expect(metadata.deliveredParts).toBe(0);
		expect(metadata.restoredPrimaryPairs).toBe(0);
		expect(metadata.primaryGaps).toBe(0);
	});
	it("leaves a foreign session's primary pair verbatim and unprobed at settle", async () => {
		const args = fixture();
		const probe = vi.fn(async () => new Map());
		await installLspServiceDouble({ readCachedDiagnosticsForServers: probe });
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			Date.now() - 2000,
			undefined,
			"other-session",
		);
		const before = peekLatePrimaryPairsToSettle();
		expect(before).toHaveLength(1);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		expect(probe).not.toHaveBeenCalled();
		expect(peekLatePrimaryPairsToSettle()).toEqual(before);
	});
	it("leaves a foreign session's auxiliary pair verbatim and unprobed at settle (#6427 C3.1-SETTLE)", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const probe = vi.fn(
			async () =>
				new Map([
					[
						"opengrep",
						{
							diags: [
								{
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 4 },
									},
									message: "peer late auxiliary finding",
									severity: 2,
									code: "peer-rule",
									source: "opengrep",
								},
							],
							publishedAt: markedAt + 1000,
							answerRecoveryOwed: false,
						},
					],
				]),
		);
		await installLspServiceDouble({ readCachedDiagnosticsForServers: probe });
		markPendingAuxiliaryCoverage(
			args.file,
			["opengrep"],
			markedAt,
			undefined,
			undefined,
			undefined,
			"auxiliary",
			"peer-session",
		);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		expect(probe).not.toHaveBeenCalled();
		expect(
			hasPendingAuxiliaryCoverage(args.file, "opengrep", "peer-session"),
		).toBe(true);
		expect(
			hasPendingAuxiliaryCoverage(args.file, "opengrep", args.sessionId),
		).toBe(false);
		const [pair] = drainPendingAuxiliaryCoverage();
		expect(pair?.sessionId).toBe("peer-session");
		expect(pair?.markedAtMs).toBe(markedAt);
	});
	it("records a settle-delivered primary blocker and keeps the pair watermarked for release", async () => {
		const args = fixture();
		vi.useFakeTimers();
		const markedAt = Date.now() - 2000;
		const blockingPublishedAt = markedAt + 1000;
		const cleanPublishedAt = blockingPublishedAt + 1000;
		let answer: {
			diags: Array<Record<string, unknown>>;
			publishedAt: number;
			answerRecoveryOwed: boolean;
			progressActive?: boolean;
		} = {
			diags: [
				{
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 4 },
					},
					message: "borrow of moved value",
					severity: 1,
					code: "E0382",
					source: "rustc",
				},
			],
			publishedAt: blockingPublishedAt,
			answerRecoveryOwed: false,
		};
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", answer]]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		const content = await collectSettledLateAnswers(args);
		expect(content).toContain("rust-analyzer found ");
		expect(content).toContain("borrow of moved value");
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(1);
		const [kept] = peekLatePrimaryPairsToSettle();
		expect(kept?.deliveredAnswerAtMs).toBe(blockingPublishedAt);
		// An answer still under active progress does not settle the kept pair.
		answer = {
			diags: [],
			publishedAt: cleanPublishedAt,
			answerRecoveryOwed: false,
			progressActive: true,
		};
		const unsettled = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		expect(await unsettled).toBeUndefined();
		expect(peekLatePrimaryPairsToSettle()).toHaveLength(1);
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(1);
		// A settled newer clean publication retires the blocker. The pair stays
		// (#6430 r9 G1), watermarked with the clean it read (#6094).
		answer = {
			diags: [],
			publishedAt: cleanPublishedAt,
			answerRecoveryOwed: false,
		};
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		const [released] = peekLatePrimaryPairsToSettle();
		expect(released?.deliveredAnswerAtMs).toBe(cleanPublishedAt);
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(0);
	});
	// Recurrence: #6471, a missing answer was its own turn's news, once per
	// settle, and a primary was called "auxiliary".
	it("queues one missing-answer line per server for the next message, across settles and a reload", async () => {
		vi.useFakeTimers();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", { diags: [], answerRecoveryOwed: false }]]),
		});
		const args = fixture();
		const before = beginScope({ role: "primary" });
		const settle = async (scope: ReturnType<typeof beginScope>) => {
			markPendingLatePrimaryCoverage(
				args.file,
				["rust-analyzer"],
				Date.now() - 2000,
				undefined,
				args.sessionId,
			);
			const result = collectSettledLateAnswers({ ...args, scope });
			await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
			expect(await result).toBeUndefined();
			return (takeAgentNudge(scope)?.messages ?? []).map(
				(message) => message.content,
			);
		};

		const [line, ...more] = await settle(before);
		expect(more).toEqual([]);
		expect(line).toContain("No current answer from rust-analyzer:");
		expect(line).not.toMatch(/auxiliary/i);
		expect(await settle(before)).toEqual([]);

		const reloaded = beginScope({ role: "primary" });
		// The real hand-off, so the store's own policy decides what crosses.
		const stores = snapshotSessionStores(before);
		await adoptHandoff(reloaded, {
			reason: "reload",
			sessionFile: undefined,
			sessionManager: undefined,
			cwd: args.cwd,
			loadOwnSidecar: async () => ({ version: 1, savedAt: 1, stores }),
			loadParentSidecar: async () => undefined,
		});
		expect(await settle(reloaded)).toEqual([]);
		expect(await settle(beginScope({ role: "secondary" }))).toHaveLength(1);
	});

	// Recurrence: #6489 review, "told" was committed when the line was claimed,
	// so a line that never reached the agent stayed suppressed for good.
	async function missingPrimary() {
		vi.useFakeTimers();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", { diags: [], answerRecoveryOwed: false }]]),
		});
		const args = fixture();
		const settle = async (scope: ReturnType<typeof beginScope>) => {
			markPendingLatePrimaryCoverage(
				args.file,
				["rust-analyzer"],
				Date.now() - 2000,
				undefined,
				args.sessionId,
			);
			const result = collectSettledLateAnswers({ ...args, scope });
			await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
			expect(await result).toBeUndefined();
		};
		const carry = async (
			from: ReturnType<typeof beginScope>,
			reason: "startup" | "resume" | "reload",
			source: "own" | "parent",
		) => {
			const persisted = {
				version: 1,
				savedAt: 1,
				stores: snapshotSessionStores(from),
			};
			const next = beginScope({ role: "primary" });
			await adoptHandoff(next, {
				reason,
				sessionFile: undefined,
				sessionManager: undefined,
				cwd: args.cwd,
				loadOwnSidecar: async () => (source === "own" ? persisted : undefined),
				loadParentSidecar: async () =>
					source === "parent" ? persisted : undefined,
			});
			return next;
		};
		return { settle, carry };
	}
	const drain = (scope: ReturnType<typeof beginScope>) =>
		takeAgentNudge(scope)?.messages.length ?? 0;

	it("names a server again when the full advisory queue dropped its line", async () => {
		const { settle } = await missingPrimary();
		const scope = beginScope({ role: "primary" });
		for (let n = 0; n < 8; n++)
			queueAgentAdvisory("filler " + n, scope.capture());
		await settle(scope);
		expect(drain(scope)).toBe(8);
		await settle(scope);
		expect(drain(scope)).toBe(1);
	});

	it("names a server again when a resume lost the undelivered line", async () => {
		const { settle, carry } = await missingPrimary();
		const scope = beginScope({ role: "primary" });
		await settle(scope);
		const resumed = await carry(scope, "resume", "own");
		await settle(resumed);
		expect(drain(resumed)).toBe(1);
	});

	it.each([
		["startup", "own", 0],
		["resume", "own", 0],
		["startup", "parent", 1],
		["resume", "parent", 1],
	] as const)(
		"after a %s on the %s sidecar queues %i line for a delivered server",
		async (reason, source, lines) => {
			const { settle, carry } = await missingPrimary();
			const scope = beginScope({ role: "primary" });
			await settle(scope);
			expect(drain(scope)).toBe(1);
			const next = await carry(scope, reason, source);
			await settle(next);
			expect(drain(next)).toBe(lines);
		},
	);

	it("keeps one line queued across misses, and a reload moves it with its servers", async () => {
		const { settle } = await missingPrimary();
		const scope = beginScope({ role: "primary" });
		await settle(scope);
		await settle(scope);
		const payload = agentAdvisoryStore.snapshot(scope);
		expect(payload).toHaveLength(1);
		retireScope(scope, "reload");
		const reloaded = beginScope({ role: "primary" });
		void agentAdvisoryStore.restore(reloaded, payload, {
			reason: "reload",
			source: "slot",
			savedAt: undefined,
			sessionManager: undefined,
			cwd: "/",
		});
		expect(drain(reloaded)).toBe(1);
		await settle(reloaded);
		expect(drain(reloaded)).toBe(0);
	});

	it("restores an unanswerable primary pair and records one role-true gap at the bound or an abort", async () => {
		vi.useFakeTimers();
		for (const abort of [false, true]) {
			resetPendingAuxiliaryCoverage();
			const base = fixture();
			const sessionId = abort ? "settle-abort-primary-session" : base.sessionId;
			const args = { ...base, sessionId };
			const controller = new AbortController();
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () => {
					if (abort) controller.abort();
					return new Map([
						["rust-analyzer", { diags: [], answerRecoveryOwed: false }],
					]);
				},
			});
			const markedAt = Date.now() - 2000;
			markPendingLatePrimaryCoverage(
				args.file,
				["rust-analyzer"],
				markedAt,
				undefined,
				args.sessionId,
			);
			const before = (await gaps()).length;
			const beforeRows = (await settleRows()).length;
			const result = collectSettledLateAnswers({
				...args,
				signal: controller.signal,
			});
			if (!abort) await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
			expect(await result).toBeUndefined();
			const rows = (await gaps()).slice(before);
			expect(rows).toHaveLength(1);
			expect((rows[0]!.metadata as any).reason).toBe(
				"late-primary-answer-never-published-at-settle-bound",
			);
			expect((rows[0]!.metadata as any).source).toBe("late-primary");
			// An abort is a transition too: the next message still says so.
			expect(takeAgentNudge(args.runtime.sessionScope)?.messages).toHaveLength(
				1,
			);
			if (!abort) {
				const settleMetadata = (await settleRows()).slice(beforeRows)[0]!
					.metadata as Record<string, unknown>;
				expect(settleMetadata.deliveredPrimaryParts).toBe(0);
				expect(settleMetadata.restoredPrimaryPairs).toBe(1);
				expect(settleMetadata.primaryGaps).toBe(1);
				expect(settleMetadata.gaps).toBe(0);
			}
			const [restored] = peekLatePrimaryPairsToSettle();
			expect(restored?.filePath).toBe(args.file);
			expect(restored?.serverId).toBe("rust-analyzer");
			expect(restored?.sessionId).toBe(args.sessionId);
			expect(restored?.markedAtMs).toBe(markedAt);
			// #6430 F2/C2.1: settle restores a primary pair verbatim, spending
			// none of the re-arm budget.
			expect(restored?.rearmCount).toBeUndefined();
			expect(restored?.lastRearmedAtMs).toBeUndefined();
		}
	});
	it("records one gap per session, server and file at the bound, with an unattributed reason", async () => {
		const args = fixture();
		vi.useFakeTimers();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"opengrep",
						{ diags: [], answerRecoveryOwed: false, unattributed: true },
					],
				]),
		});
		const before = (await gaps()).length;
		for (let round = 0; round < 2; round++) {
			markPendingAuxiliaryCoverage(
				args.file,
				["opengrep", "ast-grep"],
				Date.now() - 2000,
			);
			markPendingAuxiliaryCoverage(
				args.file + ".other",
				["opengrep"],
				Date.now() - 2000,
			);
			let finished = false;
			const result = collectSettledLateAnswers(args).then((value) => {
				finished = true;
				return value;
			});
			await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS - 1);
			expect(finished).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(await result).toBeUndefined();
		}
		const rows = (await gaps()).slice(before);
		expect(rows).toHaveLength(3);
		expect(
			(
				rows.find((r) => (r.metadata as any)?.serverIds?.includes("opengrep"))!
					.metadata as any
			).reason,
		).toBe("late-auxiliary-unattributed-publication-at-settle-bound");
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const other = collectSettledLateAnswers({
			...args,
			sessionId: "another-live-session",
		});
		await vi.advanceTimersByTimeAsync(3000);
		expect(await other).toBeUndefined();
		// The restored ast-grep pair now reaches the second session too: one gap
		// per session, server and file.
		expect((await gaps()).slice(before)).toHaveLength(6);

		expect(hasPendingAuxiliaryCoverage(args.file, "opengrep")).toBe(true);
		expect(hasPendingAuxiliaryCoverage(args.file, "ast-grep")).toBe(true);
		expect(hasPendingAuxiliaryCoverage(args.file + ".other", "opengrep")).toBe(
			true,
		);
	});
	it("keeps no-publication gaps distinct from unattributed answers", async () => {
		const args = fixture();
		vi.useFakeTimers();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["opengrep", { diags: [], answerRecoveryOwed: false }]]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const before = (await gaps()).length;
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await result).toBeUndefined();
		const rows = (await gaps()).slice(before);
		expect(rows).toHaveLength(1);
		expect((rows[0]!.metadata as any).reason).toBe(
			"late-auxiliary-no-current-answer-at-settle-bound",
		);
	});
	it("restores the unanswered pair at the settle bound so the next dispatch still sees it", async () => {
		const args = fixture();
		vi.useFakeTimers();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["ast-grep", { diags: [], answerRecoveryOwed: false }]]),
		});
		const markedAt = Date.now() - 2000;
		markPendingAuxiliaryCoverage(args.file, ["ast-grep"], markedAt);
		const before = (await gaps()).length;
		const beforeRows = (await settleRows()).length;
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		expect(await result).toBeUndefined();
		expect((await gaps()).slice(before)).toHaveLength(1);
		const settleMetadata = (await settleRows()).slice(beforeRows)[0]!
			.metadata as Record<string, unknown>;
		expect(settleMetadata.gaps).toBe(1);
		expect(settleMetadata.deliveredParts).toBe(0);
		expect(hasPendingAuxiliaryCoverage(args.file, "ast-grep")).toBe(true);
		const [restored] = drainPendingAuxiliaryCoverage();
		expect(restored?.filePath).toBe(args.file);
		expect(restored?.serverId).toBe("ast-grep");
		expect(restored?.markedAtMs).toBe(markedAt);
		expect(restored?.rearmCount).toBe(1);
		expect(restored?.lastRearmedAtMs).toBe(Date.now());
	});
	it("an aborted settle restores remaining pairs and records the gap", async () => {
		const args = fixture();
		const controller = new AbortController();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				controller.abort();
				return new Map([
					["opengrep", { diags: [], answerRecoveryOwed: false }],
				]);
			},
		});
		const markedAt = Date.now() - 2000;
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], markedAt);
		const before = (await gaps()).length;
		expect(
			await collectSettledLateAnswers({
				...args,
				signal: controller.signal,
			}),
		).toBeUndefined();
		expect((await gaps()).slice(before)).toHaveLength(1);
		expect(hasPendingAuxiliaryCoverage(args.file, "opengrep")).toBe(true);
		const [restored] = drainPendingAuxiliaryCoverage();
		expect(restored?.filePath).toBe(args.file);
		expect(restored?.markedAtMs).toBe(markedAt);
		expect(restored?.rearmCount).toBe(1);
	});
	it("an abort during the settle poll restores the pair and records the gap", async () => {
		const args = fixture();
		vi.useFakeTimers();
		const controller = new AbortController();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["opengrep", { diags: [], answerRecoveryOwed: false }]]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const before = (await gaps()).length;
		const result = collectSettledLateAnswers({
			...args,
			signal: controller.signal,
		});
		await vi.advanceTimersByTimeAsync(1);
		controller.abort();
		await vi.advanceTimersByTimeAsync(1);
		expect(await result).toBeUndefined();
		expect((await gaps()).slice(before)).toHaveLength(1);
		expect(hasPendingAuxiliaryCoverage(args.file, "opengrep")).toBe(true);
	});
	it("keeps a newer producer mark during the settle wait over the drained snapshot", async () => {
		const args = fixture();
		vi.useFakeTimers();
		let newerMarkedAt = 0;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				if (newerMarkedAt === 0) {
					newerMarkedAt = Date.now();
					markPendingAuxiliaryCoverage(args.file, ["opengrep"], newerMarkedAt);
				}
				return new Map([
					["opengrep", { diags: [], answerRecoveryOwed: false }],
				]);
			},
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		expect(await result).toBeUndefined();
		const [restored] = drainPendingAuxiliaryCoverage();
		expect(restored?.markedAtMs).toBe(newerMarkedAt);
		expect(restored?.rearmCount).toBeUndefined();
	});
	it("a wedged probe spends one shared bound across all pending pairs", async () => {
		const args = fixture();
		vi.useFakeTimers();
		const probe = vi.fn(() => new Promise<Map<string, never>>(() => {}));
		await installLspServiceDouble({ readCachedDiagnosticsForServers: probe });
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		markPendingAuxiliaryCoverage(
			args.file + ".other",
			["opengrep"],
			Date.now() - 2000,
		);
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await result).toBeUndefined();
		expect(probe).toHaveBeenCalledTimes(1);
	});

	it("a stale publication is not delivered and leaves a current-answer gap", async () => {
		const args = fixture();
		vi.useFakeTimers();
		fs.utimesSync(args.file, new Date(), new Date());
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"opengrep",
						{
							diags: [
								{
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 4 },
									},
									message: "stale must not deliver",
									severity: 2,
									code: "rule-x",
									source: "opengrep",
								},
							],
							publishedAt: Date.now(),
							answerRecoveryOwed: false,
						},
					],
				]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 5000);
		const before = (await gaps()).length;
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await result).toBeUndefined();
		expect((await gaps()).slice(before)).toHaveLength(1);
	});

	it("recovers ambiguous latest content through the notify owner before delivering", async () => {
		const args = fixture();
		vi.useFakeTimers();
		let recovered = false;
		const recover = vi.fn(
			async (
				_file: string,
				_serverId: string,
				_content: string,
				_readStamp: number,
			) => {
				recovered = true;
				return true;
			},
		);
		await installLspServiceDouble({
			recoverUnattributedAnswer: recover,
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"opengrep",
						recovered
							? {
									diags: [
										{
											range: {
												start: { line: 0, character: 0 },
												end: { line: 0, character: 4 },
											},
											message: "RECOVERED_SETTLE_FINDING",
											severity: 2,
											code: "rule-x",
											source: "opengrep",
										},
									],
									publishedAt: Date.now(),
									answerRecoveryOwed: false,
								}
							: { diags: [], answerRecoveryOwed: true, unattributed: true },
					],
				]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(250);
		expect(await result).toContain("RECOVERED_SETTLE_FINDING");
		expect(recover).toHaveBeenCalledTimes(1);
		expect(recover.mock.calls[0]?.[0]).toBe(args.file);
	});
	it("does not recover a file whose content cannot be read", async () => {
		const args = fixture();
		vi.useFakeTimers();
		fs.unlinkSync(args.file);
		const recover = vi.fn(async () => false);
		await installLspServiceDouble({
			recoverUnattributedAnswer: recover,
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"opengrep",
						{ diags: [], answerRecoveryOwed: true, unattributed: true },
					],
				]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await result).toBeUndefined();
		expect(recover).not.toHaveBeenCalled();
	});

	it("settlement preserves policy suppression and its delivery note", async () => {
		const args = fixture();
		fs.writeFileSync(
			path.join(args.cwd, ".pi-lens.json"),
			JSON.stringify({ rules: { security: { disable: ["opengrep:rule-x"] } } }),
		);
		const d = (code: string, message: string) => ({
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 4 },
			},
			message,
			severity: 2,
			code,
			source: "opengrep",
		});
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"opengrep",
						{
							diags: [
								d("rule-x", "suppressed finding"),
								d("other-rule", "kept finding"),
							],
							publishedAt: Date.now(),
							answerRecoveryOwed: false,
						},
					],
				]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const beforeRows = (await settleRows()).length;
		const content = await collectSettledLateAnswers(args);
		expect(content).toContain("kept finding");
		expect(content).not.toContain("suppressed finding");
		expect(content).toContain("; 1 hidden because you marked it");
		const settleMetadata = (await settleRows()).slice(beforeRows)[0]!
			.metadata as Record<string, unknown>;
		expect(settleMetadata.deliveredParts).toBe(1);
		expect(settleMetadata.gaps).toBe(0);
	});

	it("a delivery switch off during the settle wait records one delivery-disabled row", async () => {
		const args = fixture();
		let enabled = true;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				enabled = false;
				return new Map([
					["opengrep", { diags: [], answerRecoveryOwed: false }],
				]);
			},
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const before = (await settleRows()).length;
		expect(
			await collectSettledLateAnswers({
				...args,
				isDeliveryEnabled: () => enabled,
			}),
		).toBeUndefined();
		const rows = (await settleRows()).slice(before);
		expect(rows).toHaveLength(1);
		expect((rows[0]!.metadata as any).outcome).toBe("delivery-disabled");
		expect((rows[0]!.metadata as any).restoredPairs).toBe(1);
		expect(hasPendingAuxiliaryCoverage(args.file, "opengrep")).toBe(true);
	});
	it("a second delivery-disabled settle in the same session adds no second row", async () => {
		const args = fixture();
		let calls = 0;
		let enabled = true;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				calls += 1;
				if (calls <= 2) {
					enabled = false;
					return new Map([
						["opengrep", { diags: [], answerRecoveryOwed: false }],
					]);
				}
				return new Map([
					[
						"opengrep",
						{
							diags: [],
							answerRecoveryOwed: false,
							publishedAt: Date.now(),
						},
					],
				]);
			},
		});
		const before = (await settleRows()).length;
		for (let round = 0; round < 2; round++) {
			enabled = true;
			markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
			expect(
				await collectSettledLateAnswers({
					...args,
					isDeliveryEnabled: () => enabled,
				}),
			).toBeUndefined();
		}
		expect(
			(await settleRows())
				.slice(before)
				.filter((r) => (r.metadata as any).outcome === "delivery-disabled"),
		).toHaveLength(1);
		// The claim is event-scoped: an uninterrupted settle after the interrupt
		// still records its normal row shape.
		enabled = true;
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		await collectSettledLateAnswers({
			...args,
			isDeliveryEnabled: () => enabled,
		});
		const rows = (await settleRows()).slice(before);
		expect(rows).toHaveLength(2);
		expect((rows[0]!.metadata as any).outcome).toBe("delivery-disabled");
		expect((rows[1]!.metadata as any).outcome).toBeUndefined();
		expect((rows[1]!.metadata as any).gaps).toBe(0);
	});
	it("discloses incomplete coverage in the one entry when another server is still pending", async () => {
		const args = fixture();
		vi.useFakeTimers();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"opengrep",
						{
							diags: [
								{
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 4 },
									},
									message: "partial finding",
									severity: 2,
									code: "rule-x",
									source: "opengrep",
								},
							],
							publishedAt: Date.now(),
							answerRecoveryOwed: false,
						},
					],
					["ast-grep", { diags: [], answerRecoveryOwed: false }],
				]),
		});
		markPendingAuxiliaryCoverage(
			args.file,
			["opengrep", "ast-grep"],
			Date.now() - 2000,
		);
		// A turn end already queued this server's line: the entry takes it over.
		queueMissingAnswerLine(args.runtime.sessionScope, ["ast-grep"]);
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(3000);
		const content = await result;
		expect(content).toContain("partial finding");
		expect(content).toContain("No current answer from ast-grep:");
		// Riding with a finding is the session's one notice for that server.
		const again = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await again).toBeUndefined();
		expect(takeAgentNudge(args.runtime.sessionScope)).toBeUndefined();
	});

	it("a scope retired during recovery emits no bound gap", async () => {
		const args = fixture();
		vi.useFakeTimers();
		let current = true;
		await installLspServiceDouble({
			recoverUnattributedAnswer: async () => {
				current = false;
				vi.setSystemTime(Date.now() + 3000);
				return false;
			},
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"opengrep",
						{ diags: [], answerRecoveryOwed: true, unattributed: true },
					],
				]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const before = (await gaps()).length;
		expect(
			await collectSettledLateAnswers({ ...args, isCurrent: () => current }),
		).toBeUndefined();
		expect((await gaps()).slice(before)).toHaveLength(0);
		// The stale-scope exit released the claim, so a later drain still sees the pair.
		expect(
			drainPendingAuxiliaryCoverage().map((pair) => pair.serverId),
		).toEqual(["opengrep"]);
	});

	it("a clean publication adds no entry and stops polling", async () => {
		const args = fixture();
		const probe = vi.fn(
			async () =>
				new Map([
					[
						"opengrep",
						{ diags: [], answerRecoveryOwed: false, publishedAt: Date.now() },
					],
				]),
		);
		await installLspServiceDouble({ readCachedDiagnosticsForServers: probe });
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		expect(probe).toHaveBeenCalledTimes(1);
	});
	it.each([false, true])(
		"discards an answer after interruption (abort=%s)",
		async (abort) => {
			const args = fixture();
			const controller = new AbortController();
			let current = true;
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () => {
					if (abort) controller.abort();
					else current = false;
					return new Map([
						[
							"opengrep",
							{
								diags: [
									{
										range: {
											start: { line: 0, character: 0 },
											end: { line: 0, character: 4 },
										},
										message: "must not deliver",
										severity: 2,
										code: "rule-x",
										source: "opengrep",
									},
								],
								publishedAt: Date.now(),
								answerRecoveryOwed: false,
							},
						],
					]);
				},
			});
			markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
			expect(
				await collectSettledLateAnswers({
					...args,
					signal: controller.signal,
					isCurrent: () => current,
				}),
			).toBeUndefined();
		},
	);

	const rustDiag = (message: string, severity: 1 | 2 | 3 | 4 = 1) => ({
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 4 },
		},
		message,
		severity,
		code: "E0382",
		source: "rustc",
	});

	it("delivers a kept primary pair's republished blocker once across two settles", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		const t2 = t1 + 1000;
		let publishedAt = t1;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"rust-analyzer",
						{
							diags: [rustDiag("borrow of moved value")],
							publishedAt,
							answerRecoveryOwed: false,
						},
					],
				]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		const first = await collectSettledLateAnswers(args);
		expect(first).toContain("rust-analyzer found ");
		const beforeRows = (await settleRows()).length;
		publishedAt = t2;
		const second = await collectSettledLateAnswers(args);
		expect(second).toBeUndefined();
		const [kept] = peekLatePrimaryPairsToSettle();
		expect(kept?.deliveredAnswerAtMs).toBe(t2);
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(1);
		const metadata = (await settleRows()).slice(beforeRows)[0]!
			.metadata as Record<string, unknown>;
		expect(metadata.deliveredPrimaryParts).toBe(0);
		expect(metadata.primaryGaps).toBe(0);
	});

	it("does not poll or gap a kept primary pair with no newer publication", async () => {
		const args = fixture();
		vi.useFakeTimers();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		const answer = {
			diags: [rustDiag("borrow of moved value")],
			publishedAt: t1,
			answerRecoveryOwed: false,
		};
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", answer]]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		const first = await collectSettledLateAnswers(args);
		expect(first).toContain("borrow of moved value");
		const beforeGaps = (await gaps()).length;
		const second = collectSettledLateAnswers(args);
		let finished = false;
		void second.then(() => {
			finished = true;
		});
		await vi.advanceTimersByTimeAsync(1);
		const finishedEarly = finished;
		if (!finished) await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		expect(await second).toBeUndefined();
		expect(finishedEarly).toBe(true);
		expect((await gaps()).slice(beforeGaps)).toHaveLength(0);
		const [kept] = peekLatePrimaryPairsToSettle();
		expect(kept?.deliveredAnswerAtMs).toBe(t1);
		expect(kept?.rearmCount).toBeUndefined();
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(1);
	});

	it("nine delivery-disabled settles leave a primary pair's re-arm budget unchanged", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		let enabled = true;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				enabled = false;
				return new Map([
					["rust-analyzer", { diags: [], answerRecoveryOwed: false }],
				]);
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		for (let call = 1; call <= 9; call++) {
			enabled = true;
			await collectSettledLateAnswers({
				...args,
				isDeliveryEnabled: () => enabled,
			});
			const pairs = peekLatePrimaryPairsToSettle();
			expect(pairs, `call ${call}`).toHaveLength(1);
			expect(pairs[0]?.rearmCount).toBeUndefined();
			expect(pairs[0]?.lastRearmedAtMs).toBeUndefined();
		}
	});

	it("keeps a primary pair at the re-arm ceiling through a settle abort and retires its blocker on a newer clean absorb", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		const t2 = t1 + 1000;
		let answer = {
			diags: [rustDiag("borrow of moved value")],
			publishedAt: t1,
			answerRecoveryOwed: false,
		};
		const controller = new AbortController();
		let abortOnProbe = false;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				if (abortOnProbe) controller.abort();
				return new Map([["rust-analyzer", answer]]);
			},
		});
		markPendingAuxiliaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			Date.now() - 1000,
			MAX_LATE_AUX_REARMS,
			undefined,
			"primary",
			args.sessionId,
		);
		expect(await collectSettledLateAnswers(args)).toContain(
			"borrow of moved value",
		);
		let kept = peekLatePrimaryPairsToSettle();
		expect(kept).toHaveLength(1);
		expect(kept[0]?.rearmCount).toBe(MAX_LATE_AUX_REARMS);
		expect(kept[0]?.deliveredAnswerAtMs).toBe(t1);
		const gapsBeforeAbort = (await gaps()).length;
		abortOnProbe = true;
		expect(
			await collectSettledLateAnswers({ ...args, signal: controller.signal }),
		).toBeUndefined();
		abortOnProbe = false;
		expect((await gaps()).slice(gapsBeforeAbort)).toHaveLength(0);
		kept = peekLatePrimaryPairsToSettle();
		expect(kept).toHaveLength(1);
		expect(kept[0]?.rearmCount).toBe(MAX_LATE_AUX_REARMS);
		answer = { diags: [], publishedAt: t2, answerRecoveryOwed: false };
		const absorbed = await absorbLatePrimaryBlockers(
			args.runtime,
			args.cwd,
			args.sessionId,
		);
		expect(absorbed.retired).toBe(1);
		// #6094: kept for a finding that may replace the clean, with its budget.
		kept = peekLatePrimaryPairsToSettle();
		expect(kept).toHaveLength(1);
		expect(kept[0]?.deliveredAnswerAtMs).toBe(t2);
		expect(kept[0]?.rearmCount).toBe(MAX_LATE_AUX_REARMS);
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(0);
	});

	it("keeps an answered primary pair through another pair's abort and delivers it on the next settle", async () => {
		const args = fixture();
		const otherFile = path.join(args.cwd, "other.py");
		fs.writeFileSync(otherFile, "value = 2\n");
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(otherFile, past, past);
		const controller = new AbortController();
		const markedAt = Date.now() - 2000;
		const tWarn = markedAt + 1000;
		const warning = {
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 4 },
			},
			message: "LOST_ON_ABORT",
			severity: 2,
			code: "P1",
			source: "pyright",
		};
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (filePath: string) => {
				if (filePath === args.file) {
					return new Map([
						[
							"pyright",
							{
								diags: [warning],
								publishedAt: tWarn,
								answerRecoveryOwed: false,
							},
						],
					]);
				}
				controller.abort();
				return new Map([
					["rust-analyzer", { diags: [], answerRecoveryOwed: false }],
				]);
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["pyright"],
			markedAt,
			undefined,
			args.sessionId,
		);
		markPendingLatePrimaryCoverage(
			otherFile,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		expect(
			await collectSettledLateAnswers({ ...args, signal: controller.signal }),
		).toBeUndefined();
		expect(
			peekLatePrimaryPairsToSettle()
				.map((pair) => pair.serverId)
				.sort(),
		).toEqual(["pyright", "rust-analyzer"]);
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (filePath: string) => {
				if (filePath === args.file) {
					return new Map([
						[
							"pyright",
							{
								diags: [warning],
								publishedAt: tWarn,
								answerRecoveryOwed: false,
							},
						],
					]);
				}
				return new Map([
					[
						"rust-analyzer",
						{
							diags: [],
							publishedAt: tWarn,
							answerRecoveryOwed: false,
						},
					],
				]);
			},
		});
		const second = await collectSettledLateAnswers(args);
		expect(second).toContain("LOST_ON_ABORT");
		// Both pairs stay, watermarked with the answer settle read.
		const kept = peekLatePrimaryPairsToSettle();
		expect(kept.map((pair) => pair.serverId).sort()).toEqual([
			"pyright",
			"rust-analyzer",
		]);
		const byServer = new Map(kept.map((pair) => [pair.serverId, pair]));
		expect(byServer.get("pyright")?.deliveredAnswerAtMs).toBe(tWarn);
		expect(byServer.get("rust-analyzer")?.deliveredAnswerAtMs).toBe(tWarn);
	});

	it("keeps a claimed primary pair visible and unclaimed while settle waits on a probe", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		let calls = 0;
		let releaseGate: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		let enteredResolve: (() => void) | undefined;
		const entered = new Promise<void>((resolve) => {
			enteredResolve = resolve;
		});
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				calls += 1;
				if (calls === 1) {
					enteredResolve?.();
					await gate;
				}
				return new Map([
					[
						"rust-analyzer",
						{
							diags: [rustDiag("borrow of moved value")],
							publishedAt: t1,
							answerRecoveryOwed: false,
						},
					],
				]);
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			"sess-A",
		);
		const settlePromise = collectSettledLateAnswers({
			...args,
			sessionId: "sess-A",
		});
		await entered;
		expect(peekLatePrimaryPairsToSettle()).toHaveLength(1);
		expect(drainPendingAuxiliaryCoverage()).toEqual([]);
		expect(
			await collectSettledLateAnswers({ ...args, sessionId: "sess-A" }),
		).toBeUndefined();
		expect(calls).toBe(1);
		const absorbedDuringWait = await absorbLatePrimaryBlockers(
			args.runtime,
			args.cwd,
			"sess-B",
		);
		expect(absorbedDuringWait.recorded).toBeGreaterThan(0);
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(1);
		const guardDuringWait = evaluateGitGuard(
			args.runtime,
			args.cacheManager,
			args.cwd,
			"pi",
			"sess-B",
		);
		expect(guardDuringWait.block).toBe(true);
		releaseGate?.();
		expect(await settlePromise).toContain("rust-analyzer found ");
	});

	it("retires the persisted git-guard record when a settle clean answer clears a primary blocker", async () => {
		const args = fixture();
		args.lensGuardEnabled = true;
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		const t2 = t1 + 1000;
		let answer = {
			diags: [rustDiag("borrow of moved value")],
			publishedAt: t1,
			answerRecoveryOwed: false,
		};
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", answer]]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		const delivered = await collectSettledLateAnswers(args);
		expect(delivered).toContain("borrow of moved value");
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(1);
		syncGitGuardRecord(
			args.runtime,
			args.cacheManager,
			args.cwd,
			undefined,
			"session",
			false,
			args.sessionId,
		);
		expect(
			evaluateGitGuard(
				args.runtime,
				args.cacheManager,
				args.cwd,
				"pi",
				args.sessionId,
			).block,
		).toBe(true);
		answer = { diags: [], publishedAt: t2, answerRecoveryOwed: false };
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", answer]]),
		});
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		const [released] = peekLatePrimaryPairsToSettle();
		expect(released?.deliveredAnswerAtMs).toBe(t2);
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(0);
		expect(
			evaluateGitGuard(
				args.runtime,
				args.cacheManager,
				args.cwd,
				"pi",
				args.sessionId,
			).block,
		).toBe(false);
	});

	it("takes a session-less primary pair at settle and delivers its answer", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"rust-analyzer",
						{
							diags: [rustDiag("late primary warning", 2)],
							publishedAt: t1,
							answerRecoveryOwed: false,
						},
					],
				]),
		});
		markPendingLatePrimaryCoverage(args.file, ["rust-analyzer"], markedAt);
		const content = await collectSettledLateAnswers({
			...args,
			sessionId: "settling-session-B",
		});
		expect(content).toContain("rust-analyzer found ");
		expect(content).toContain("late primary warning");
		const [kept] = peekLatePrimaryPairsToSettle();
		expect(kept?.deliveredAnswerAtMs).toBe(t1);
	});

	it("retires an auxiliary pair at the re-arm ceiling at the settle bound", async () => {
		const args = fixture();
		vi.useFakeTimers();
		const markedAt = Date.now() - 2000;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["opengrep", { diags: [], answerRecoveryOwed: false }]]),
		});
		markPendingAuxiliaryCoverage(
			args.file,
			["opengrep"],
			markedAt,
			Date.now() - 1000,
			MAX_LATE_AUX_REARMS,
		);
		const before = (await gaps()).length;
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		expect(await result).toBeUndefined();
		expect((await gaps()).slice(before)).toHaveLength(1);
		expect(peekLatePrimaryPairsToSettle()).toEqual([]);
		expect(drainPendingAuxiliaryCoverage()).toEqual([]);
	});

	it("drops a replaced pair's saved answer and keeps a newer primary producer mark", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		let newMarkedAt = 0;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				if (newMarkedAt === 0) {
					newMarkedAt = Date.now();
					markPendingLatePrimaryCoverage(
						args.file,
						["rust-analyzer"],
						newMarkedAt,
						undefined,
						args.sessionId,
					);
				}
				return new Map([
					[
						"rust-analyzer",
						{
							diags: [rustDiag("borrow of moved value")],
							publishedAt: t1,
							answerRecoveryOwed: false,
						},
					],
				]);
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		const [remaining] = peekLatePrimaryPairsToSettle();
		expect(remaining?.markedAtMs).toBe(newMarkedAt);
		expect(remaining?.deliveredAnswerAtMs).toBeUndefined();
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file) ?? [],
		).toEqual([]);
	});

	it("keeps a newer primary producer mark when a clean settle processes the old pair", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		let newMarkedAt = 0;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				if (newMarkedAt === 0) {
					newMarkedAt = Date.now();
					markPendingLatePrimaryCoverage(
						args.file,
						["rust-analyzer"],
						newMarkedAt,
						undefined,
						args.sessionId,
					);
				}
				return new Map([
					[
						"rust-analyzer",
						{ diags: [], publishedAt: t1, answerRecoveryOwed: false },
					],
				]);
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		const remaining = peekLatePrimaryPairsToSettle();
		expect(remaining).toHaveLength(1);
		expect(remaining[0]?.markedAtMs).toBe(newMarkedAt);
	});

	it("keeps a blocking pair's newer producer mark when another pair's probe await re-marks it", async () => {
		const args = fixture();
		const other = path.join(args.cwd, "other.py");
		fs.copyFileSync(args.file, other);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(other, past, past);
		const t0 = Date.now() - 4000;
		const t1 = t0 + 1000;
		const newMarkedAt = Date.now() - 500;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (file: string) => {
				if (file === args.file)
					return new Map([
						[
							"rust-analyzer",
							{
								diags: [rustDiag("blocking A")],
								publishedAt: t1,
								answerRecoveryOwed: false,
							},
						],
					]);
				if (file === other) {
					markPendingLatePrimaryCoverage(
						args.file,
						["rust-analyzer"],
						newMarkedAt,
						undefined,
						args.sessionId,
					);
					return new Map([
						[
							"rust-analyzer",
							{ diags: [], publishedAt: t1, answerRecoveryOwed: false },
						],
					]);
				}
				return new Map();
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			t0,
			undefined,
			args.sessionId,
		);
		markPendingLatePrimaryCoverage(
			other,
			["rust-analyzer"],
			t0,
			undefined,
			args.sessionId,
		);
		const text = await collectSettledLateAnswers(args);
		expect(text).toContain("rust-analyzer found ");
		expect(text).toContain("blocking A");
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(1);
		const pairsA = peekLatePrimaryPairsToSettle().filter(
			(pair) => pair.filePath === args.file,
		);
		expect(pairsA).toHaveLength(1);
		expect(pairsA[0]?.markedAtMs).toBe(newMarkedAt);
		expect(pairsA[0]?.deliveredAnswerAtMs).toBeUndefined();
		expect(pendingAuxiliaryCoverageClaimCountForTests()).toBe(0);
	});

	it("keeps a non-blocking pair's newer producer mark when another pair's probe await re-marks it", async () => {
		const args = fixture();
		const other = path.join(args.cwd, "other.py");
		fs.copyFileSync(args.file, other);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(other, past, past);
		const t0 = Date.now() - 4000;
		const t1 = t0 + 1000;
		const newMarkedAt = Date.now() - 500;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (file: string) => {
				if (file === args.file)
					return new Map([
						[
							"rust-analyzer",
							{
								diags: [rustDiag("warning A", 2)],
								publishedAt: t1,
								answerRecoveryOwed: false,
							},
						],
					]);
				if (file === other) {
					markPendingLatePrimaryCoverage(
						args.file,
						["rust-analyzer"],
						newMarkedAt,
						undefined,
						args.sessionId,
					);
					return new Map([
						[
							"rust-analyzer",
							{ diags: [], publishedAt: t1, answerRecoveryOwed: false },
						],
					]);
				}
				return new Map();
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			t0,
			undefined,
			args.sessionId,
		);
		markPendingLatePrimaryCoverage(
			other,
			["rust-analyzer"],
			t0,
			undefined,
			args.sessionId,
		);
		const text = await collectSettledLateAnswers(args);
		expect(text).toContain("rust-analyzer found ");
		expect(text).toContain("warning A");
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file) ?? [],
		).toEqual([]);
		const pairsA = peekLatePrimaryPairsToSettle().filter(
			(pair) => pair.filePath === args.file,
		);
		expect(pairsA).toHaveLength(1);
		expect(pairsA[0]?.markedAtMs).toBe(newMarkedAt);
		expect(pairsA[0]?.deliveredAnswerAtMs).toBeUndefined();
		expect(pendingAuxiliaryCoverageClaimCountForTests()).toBe(0);
	});

	it("keeps an auxiliary pair's newer producer mark when another pair's probe await re-marks it", async () => {
		const args = fixture();
		const t0 = Date.now() - 4000;
		const t1 = t0 + 1000;
		const newMarkedAt = Date.now() - 500;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (
				_file: string,
				serverIds: ReadonlySet<string>,
			) => {
				if (serverIds.has("ast-grep")) {
					markPendingAuxiliaryCoverage(args.file, ["opengrep"], newMarkedAt);
					return new Map([
						[
							"ast-grep",
							{ diags: [], publishedAt: t1, answerRecoveryOwed: false },
						],
					]);
				}
				return new Map([
					[
						"opengrep",
						{ diags: [], publishedAt: t1, answerRecoveryOwed: false },
					],
				]);
			},
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], t0);
		markPendingAuxiliaryCoverage(args.file, ["ast-grep"], t0);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		const remaining = drainPendingAuxiliaryCoverage();
		expect(remaining.map((pair) => pair.serverId)).toEqual(["opengrep"]);
		expect(remaining[0]?.markedAtMs).toBe(newMarkedAt);
		expect(remaining[0]?.rearmCount).toBeUndefined();
	});

	it("releases its claim when the LSP service factory throws so a later drain sees the pair", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		await installLspServiceDouble(null);
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		await expect(collectSettledLateAnswers(args)).rejects.toThrow(
			"no LSP service installed",
		);
		expect(
			drainPendingAuxiliaryCoverage().map((pair) => pair.serverId),
		).toEqual(["rust-analyzer"]);
	});

	it("releases its claim when the scope retires after the probe so a later drain sees the pair", async () => {
		const args = fixture();
		let current = true;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				current = false;
				return new Map([
					["opengrep", { diags: [], answerRecoveryOwed: false }],
				]);
			},
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		expect(
			await collectSettledLateAnswers({ ...args, isCurrent: () => current }),
		).toBeUndefined();
		expect(
			drainPendingAuxiliaryCoverage().map((pair) => pair.serverId),
		).toEqual(["opengrep"]);
	});

	it("releases its claim when the scope retires during the poll sleep so a later drain sees the pair", async () => {
		const args = fixture();
		vi.useFakeTimers();
		const controller = new AbortController();
		let current = true;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["opengrep", { diags: [], answerRecoveryOwed: false }]]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const result = collectSettledLateAnswers({
			...args,
			signal: controller.signal,
			isCurrent: () => current,
		});
		await vi.advanceTimersByTimeAsync(1);
		current = false;
		controller.abort();
		await vi.advanceTimersByTimeAsync(1);
		expect(await result).toBeUndefined();
		expect(
			drainPendingAuxiliaryCoverage().map((pair) => pair.serverId),
		).toEqual(["opengrep"]);
	});

	it("releases its claim when the scope retires after the loop so a later drain sees the pair", async () => {
		const args = fixture();
		vi.useFakeTimers();
		const started = Date.now();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["opengrep", { diags: [], answerRecoveryOwed: false }]]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const result = collectSettledLateAnswers({
			...args,
			isCurrent: () => Date.now() < started + LATE_AUX_SETTLE_BOUND_MS,
		});
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		expect(await result).toBeUndefined();
		expect(
			drainPendingAuxiliaryCoverage().map((pair) => pair.serverId),
		).toEqual(["opengrep"]);
	});

	it("unclaims a kept primary pair so turn-end drain still sees it", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"rust-analyzer",
						{
							diags: [rustDiag("borrow of moved value")],
							publishedAt: t1,
							answerRecoveryOwed: false,
						},
					],
				]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		expect(await collectSettledLateAnswers(args)).toContain(
			"borrow of moved value",
		);
		const drained = drainPendingAuxiliaryCoverage();
		expect(drained.map((pair) => pair.serverId)).toEqual(["rust-analyzer"]);
		expect(drained[0]?.deliveredAnswerAtMs).toBe(t1);
	});

	it("keeps a clean-settled primary pair, watermarked, so a later settle probes it again", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		const answer = {
			diags: [],
			publishedAt: t1,
			answerRecoveryOwed: false,
		};
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", answer]]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		const [kept] = peekLatePrimaryPairsToSettle();
		expect(kept?.deliveredAnswerAtMs).toBe(t1);
		const probe = vi.fn(async () => new Map([["rust-analyzer", answer]]));
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: probe,
		});
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		// The pair stays, so a later settle probes again and a newer publication
		// will be delivered.
		expect(probe).toHaveBeenCalledTimes(1);
		const [stillKept] = peekLatePrimaryPairsToSettle();
		expect(stillKept?.deliveredAnswerAtMs).toBe(t1);
	});

	it("delivers a newer warning after a clean settle and watermarks it once", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		const t2 = t1 + 1000;
		let answer: {
			diags: Array<ReturnType<typeof rustDiag>>;
			publishedAt: number;
			answerRecoveryOwed: boolean;
		} = { diags: [], publishedAt: t1, answerRecoveryOwed: false };
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", answer]]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		answer = {
			diags: [rustDiag("LATE_WARNING_AFTER_CLEAN", 2)],
			publishedAt: t2,
			answerRecoveryOwed: false,
		};
		const delivered = await collectSettledLateAnswers(args);
		expect(delivered).toContain("rust-analyzer found ");
		expect(delivered).toContain("LATE_WARNING_AFTER_CLEAN");
		const [kept] = peekLatePrimaryPairsToSettle();
		expect(kept?.deliveredAnswerAtMs).toBe(t2);
		// The delivered publication is watermarked, so the same warning is not re-sent.
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
	});

	it("clears an in-flight claim at session reset so a new mark and settle see the new pair", async () => {
		const args = fixture();
		const markedAt = Date.now() - 2000;
		let releaseGate: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		let enteredResolve: (() => void) | undefined;
		const entered = new Promise<void>((resolve) => {
			enteredResolve = resolve;
		});
		let calls = 0;
		const newPublishedAt = Date.now();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				calls += 1;
				if (calls === 1) {
					enteredResolve?.();
					await gate;
					return new Map([
						[
							"rust-analyzer",
							{
								diags: [rustDiag("old blocker")],
								publishedAt: markedAt + 1000,
								answerRecoveryOwed: false,
							},
						],
					]);
				}
				return new Map([
					[
						"rust-analyzer",
						{
							diags: [rustDiag("new warning", 2)],
							publishedAt: newPublishedAt,
							answerRecoveryOwed: false,
						},
					],
				]);
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			"sess-old",
		);
		let current = true;
		const oldSettle = collectSettledLateAnswers({
			...args,
			sessionId: "sess-old",
			isCurrent: () => current,
		});
		await entered;
		expect(pendingAuxiliaryCoverageClaimCountForTests()).toBe(1);
		resetPendingAuxiliaryCoverage();
		expect(pendingAuxiliaryCoverageClaimCountForTests()).toBe(0);
		expect(peekLatePrimaryPairsToSettle()).toEqual([]);
		current = false;
		const newMarkedAt = Date.now() - 1000;
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			newMarkedAt,
			undefined,
			"sess-new",
		);
		const newResult = await collectSettledLateAnswers({
			...args,
			sessionId: "sess-new",
		});
		releaseGate?.();
		expect(await oldSettle).toBeUndefined();
		expect(newResult).toContain("new warning");
		const [keptNew] = peekLatePrimaryPairsToSettle();
		expect(keptNew?.sessionId).toBe("sess-new");
		expect(keptNew?.deliveredAnswerAtMs).toBe(newPublishedAt);
		expect(pendingAuxiliaryCoverageClaimCountForTests()).toBe(0);
	});

	it("does not persist another checkout's blocker when a settle resync retires a primary blocker", async () => {
		const base = fixture();
		const mainDir = path.join(base.cwd, "main");
		const otherDir = path.join(base.cwd, "other-checkout");
		for (const dir of [mainDir, otherDir]) {
			fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
			fs.writeFileSync(
				path.join(dir, ".git", "HEAD"),
				"ref: refs/heads/main\n",
			);
		}
		const fileA = path.join(mainDir, "code.ts");
		const fileC = path.join(otherDir, "foreign.ts");
		for (const file of [fileA, fileC]) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "export const value = 1;\n");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
		}
		const args = { ...base, cwd: mainDir, lensGuardEnabled: true };
		const sessionId = "sess-cross-checkout";
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		const t2 = t1 + 1000;
		const lspDiag = (message: string) => ({
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 4 },
			},
			message,
			severity: 1 as const,
			code: "E0382",
			source: "rustc",
		});
		const answer = (
			diags: Array<ReturnType<typeof lspDiag>>,
			publishedAt: number,
		) =>
			new Map([
				["rust-analyzer", { diags, publishedAt, answerRecoveryOwed: false }],
			]);
		recordLatePrimaryBlockers(
			args.runtime,
			fileA,
			"rust-analyzer",
			convertLspDiagnostics([lspDiag("blocker A in main")], fileA),
			markedAt,
			fs.readFileSync(fileA),
			sessionId,
		);
		recordLatePrimaryBlockers(
			args.runtime,
			fileC,
			"rust-analyzer",
			convertLspDiagnostics([lspDiag("blocker C in other checkout")], fileC),
			markedAt,
			fs.readFileSync(fileC),
			sessionId,
		);
		const scope = resolveCommitScope(
			"bash",
			{ command: "git commit -m x" },
			mainDir,
		);
		expect(scope).toBeDefined();
		const inMain = (target: string) =>
			scope!.contains(path.resolve(mainDir, target));
		syncGitGuardRecord(
			args.runtime,
			args.cacheManager,
			mainDir,
			undefined,
			"session",
			false,
			sessionId,
			inMain,
		);
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				answer([lspDiag("blocker A in main")], t1),
		});
		markPendingLatePrimaryCoverage(
			fileA,
			["rust-analyzer"],
			markedAt,
			undefined,
			sessionId,
		);
		await collectSettledLateAnswers({ ...args, sessionId });
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => answer([], t2),
		});
		await collectSettledLateAnswers({ ...args, sessionId });
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(fileA)?.length ?? 0,
		).toBe(0);
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(fileC)?.length ?? 0,
		).toBe(1);
		expect(
			evaluateGitGuard(
				args.runtime,
				args.cacheManager,
				mainDir,
				"pi",
				sessionId,
				{
					toolName: "bash",
					input: { command: "git commit -m x" },
				},
			).block,
		).toBe(false);
		expect(
			evaluateGitGuard(
				args.runtime,
				args.cacheManager,
				otherDir,
				"pi",
				sessionId,
				{
					toolName: "bash",
					input: { command: "git commit -m x" },
				},
			).block,
		).toBe(true);
	});

	it("G1 keeps a clean primary pair visible so a blocker published during another probe await blocks the commit", async () => {
		const args = fixture();
		const other = path.join(args.cwd, "other.py");
		fs.copyFileSync(args.file, other);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(other, past, past);
		const markedAt = Date.now() - 4000;
		const t1 = markedAt + 1000;
		const t2 = markedAt + 2000;
		let primaryAnswer: {
			diags: Array<Record<string, unknown>>;
			publishedAt: number;
			answerRecoveryOwed: boolean;
		} = { diags: [], publishedAt: t1, answerRecoveryOwed: false };
		let probedOther = false;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (file: string) => {
				if (file === args.file)
					return new Map([["rust-analyzer", primaryAnswer]]);
				if (file === other) {
					if (!probedOther) {
						probedOther = true;
						primaryAnswer = {
							diags: [rustDiag("LATE_NEW_BLOCKER_G1")],
							publishedAt: t2,
							answerRecoveryOwed: false,
						};
					}
					return new Map([
						[
							"opengrep",
							{ diags: [], publishedAt: t1, answerRecoveryOwed: false },
						],
					]);
				}
				return new Map();
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		markPendingAuxiliaryCoverage(other, ["opengrep"], markedAt);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		expect(probedOther).toBe(true);
		const kept = peekLatePrimaryPairsToSettle();
		expect(kept).toHaveLength(1);
		expect(kept[0]?.deliveredAnswerAtMs).toBe(t1);
		const absorbed = await absorbLatePrimaryBlockers(
			args.runtime,
			args.cwd,
			args.sessionId,
		);
		expect(absorbed.recorded).toBe(1);
		expect(
			evaluateGitGuard(
				args.runtime,
				args.cacheManager,
				args.cwd,
				"pi",
				args.sessionId,
			).block,
		).toBe(true);
	});

	it("G2 persists a settle-recorded primary blocker so a fresh coordinator still blocks after restart", async () => {
		const args = fixture();
		args.lensGuardEnabled = true;
		const markedAt = Date.now() - 2000;
		const t1 = markedAt + 1000;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"rust-analyzer",
						{
							diags: [rustDiag("LATE_BLOCKER_G2")],
							publishedAt: t1,
							answerRecoveryOwed: false,
						},
					],
				]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			markedAt,
			undefined,
			args.sessionId,
		);
		const delivered = await collectSettledLateAnswers(args);
		expect(delivered).toContain("LATE_BLOCKER_G2");
		expect(
			args.runtime.blockers.getInlineBlockerDiagnostics(args.file)?.length ?? 0,
		).toBe(1);
		// Commit-hook order: absorb the late primary blockers, then a fresh
		// process reads only the persisted git-guard record.
		await absorbLatePrimaryBlockers(args.runtime, args.cwd, args.sessionId);
		const freshRuntime = new RuntimeCoordinator();
		freshRuntime.projectRoot = args.cwd;
		const freshCacheManager = new CacheManager(false);
		expect(
			evaluateGitGuard(
				freshRuntime,
				freshCacheManager,
				args.cwd,
				"pi",
				args.sessionId,
			).block,
		).toBe(true);
	});
});

// Recurrence (#6369, 2026-12-21): the edit gave up on ast-grep, then settle
// started a fresh 3000 ms clock for the same send and waited it out.
describe("an auxiliary's one allowance per send (#6369)", () => {
	/** A live client's answer for a send that nothing has answered yet. */
	const unpublished = (serverId: string, sentAtMs: number) =>
		new Map([[serverId, { diags: [], answerRecoveryOwed: false, sentAtMs }]]);
	const markAux = (file: string, sessionId: string) =>
		markPendingAuxiliaryCoverage(
			file,
			["opengrep"],
			Date.now() - 2000,
			undefined,
			undefined,
			undefined,
			undefined,
			sessionId,
		);
	const reasons = async (file: string) =>
		(await gaps())
			.filter((row) => row.filePath === normalizeLoggedPath(file))
			.map((row) => (row.metadata as any).reason);

	it("reads an expired auxiliary on each poll a primary pays for", async () => {
		vi.useFakeTimers();
		const args = fixture();
		const probed: string[] = [];
		const sentAtMs = Date.now() - 4000;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (
				_file: string,
				ids: Iterable<string>,
			) => {
				probed.push(...ids);
				return unpublished([...ids][0]!, sentAtMs);
			},
		});
		markAux(args.file, args.sessionId);
		markPendingLatePrimaryCoverage(
			args.file,
			["typescript"],
			Date.now() - 2000,
			undefined,
			args.sessionId,
		);
		const settle = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		await settle;
		const primaryReads = probed.filter((id) => id === "typescript").length;
		expect(primaryReads).toBeGreaterThan(1);
		expect(probed.filter((id) => id === "opengrep")).toHaveLength(primaryReads);
		expect((await reasons(args.file)).sort()).toEqual([
			"late-auxiliary-send-allowance-spent-at-settle",
			"late-primary-answer-never-published-at-settle-bound",
		]);
	});

	// #6460 F1: A's allowance was spent, B's was not; A published while settle
	// waited on B and was never read again.
	it("delivers an expired pair's answer inside another pair's wait, adding none", async () => {
		vi.useFakeTimers();
		const args = fixture();
		const other = path.join(args.cwd, "other.py");
		fs.writeFileSync(other, "value = 2\n");
		const startedAt = Date.now();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (file: string) =>
				file !== args.file
					? unpublished("opengrep", startedAt - 2400)
					: Date.now() - startedAt < 300
						? unpublished("opengrep", startedAt - 4000)
						: new Map([
								[
									"opengrep",
									{
										diags: [
											{
												range: {
													start: { line: 0, character: 0 },
													end: { line: 0, character: 4 },
												},
												message: "EXPIRED_PAIR_FINDING",
												severity: 2,
												code: "rule-x",
												source: "opengrep",
											},
										],
										publishedAt: Date.now(),
										answerRecoveryOwed: false,
										sentAtMs: startedAt - 4000,
									},
								],
							]),
		});
		markAux(args.file, args.sessionId);
		markAux(other, args.sessionId);
		let text: string | undefined;
		let done = false;
		const settle = collectSettledLateAnswers(args).then((value) => {
			text = value;
			done = true;
		});
		await vi.advanceTimersByTimeAsync(599);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toBe(true);
		await settle;
		expect(text).toContain("EXPIRED_PAIR_FINDING");
		expect(await reasons(args.file)).toEqual([]);
		expect(await reasons(other)).toEqual([
			"late-auxiliary-send-allowance-spent-at-settle",
		]);
	});

	// #6460 F3: the abort-during-sleep exit dropped the expired pairs' gap and
	// re-arm with no test failing.
	it("gaps and re-arms an expired pair on an abort during the poll sleep", async () => {
		vi.useFakeTimers();
		const args = fixture();
		const controller = new AbortController();
		const sentAtMs = Date.now() - 4000;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (
				_file: string,
				ids: Iterable<string>,
			) => unpublished([...ids][0]!, sentAtMs),
		});
		markAux(args.file, args.sessionId);
		markPendingLatePrimaryCoverage(
			args.file,
			["typescript"],
			Date.now(),
			undefined,
			args.sessionId,
		);
		const settle = collectSettledLateAnswers({
			...args,
			signal: controller.signal,
		});
		await vi.advanceTimersByTimeAsync(1);
		controller.abort();
		expect(await settle).toBeUndefined();
		expect((await reasons(args.file)).sort()).toEqual([
			"late-auxiliary-send-allowance-spent-at-settle",
			"late-primary-answer-never-published-at-settle-bound",
		]);
		const restored = drainPendingAuxiliaryCoverage().find(
			(pair) => pair.serverId === "opengrep",
		);
		expect(restored?.rearmCount).toBe(1);
	});

	it("stops polling an auxiliary at its remaining time", async () => {
		vi.useFakeTimers();
		const args = fixture();
		let probes = 0;
		const sentAtMs = Date.now() - 2400;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				probes += 1;
				return unpublished("opengrep", sentAtMs);
			},
		});
		markAux(args.file, args.sessionId);
		let done = false;
		const settle = collectSettledLateAnswers(args).then(() => {
			done = true;
		});
		await vi.advanceTimersByTimeAsync(599);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toBe(true);
		expect(probes).toBe(4);
		await settle;
	});

	it("records no gap for an expired pair a newer send replaced mid-wait", async () => {
		vi.useFakeTimers();
		const args = fixture();
		const sentAtMs = Date.now() - 4000;
		let primaryProbes = 0;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (
				_file: string,
				ids: Iterable<string>,
			) => {
				// The second primary poll comes after the auxiliary expired.
				if ([...ids].includes("typescript") && ++primaryProbes === 2)
					markAux(args.file, args.sessionId);
				return unpublished([...ids][0]!, sentAtMs);
			},
		});
		markAux(args.file, args.sessionId);
		markPendingLatePrimaryCoverage(
			args.file,
			["typescript"],
			Date.now(),
			undefined,
			args.sessionId,
		);
		const settle = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		await settle;
		expect(await reasons(args.file)).toEqual([
			"late-primary-answer-never-published-at-settle-bound",
		]);
	});

	// #6460 V2: a pair replaced after its last read was gapped as unanswered,
	// naming a scanner incomplete for a send that had moved on.
	it("records no gap for a pair replaced after its last read", async () => {
		const args = fixture();
		const other = path.join(args.cwd, "other.py");
		fs.writeFileSync(other, "value = 2\n");
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (file: string) => {
				if (file === other) markAux(args.file, args.sessionId);
				return unpublished("opengrep", Date.now() - 4000);
			},
		});
		markAux(args.file, args.sessionId);
		markAux(other, args.sessionId);
		await collectSettledLateAnswers(args);
		expect(await reasons(args.file)).toEqual([]);
		expect(await reasons(other)).toEqual([
			"late-auxiliary-send-allowance-spent-at-settle",
		]);
	});

	// #6460 V2: primary pairs are exempt from that filter; their gap follows
	// the settle that waited on them, not the stored object.
	it("still records the gap of a primary replaced after its last read", async () => {
		vi.useFakeTimers();
		const args = fixture();
		const other = path.join(args.cwd, "other.py");
		fs.writeFileSync(other, "value = 2\n");
		const wall = Date.now() + LATE_AUX_SETTLE_BOUND_MS;
		const markPrimary = () =>
			markPendingLatePrimaryCoverage(
				args.file,
				["typescript"],
				Date.now(),
				undefined,
				args.sessionId,
			);
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (file: string) => {
				// The pair is replaced after its own read in the pass at the wall, so
				// no later poll drops it first.
				if (file === other) {
					if (Date.now() >= wall) markPrimary();
					else vi.setSystemTime(wall);
				}
				return unpublished("typescript", Date.now());
			},
		});
		markPrimary();
		markAux(other, args.sessionId);
		const settle = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		await settle;
		expect(await reasons(args.file)).toEqual([
			"late-primary-answer-never-published-at-settle-bound",
		]);
	});

	// #6369: a primary has no allowance; one that took the send time would be
	// dropped from polling before the settle wall.
	it("polls a primary to the wall whatever its send time", async () => {
		vi.useFakeTimers();
		const args = fixture();
		const sentAtMs = Date.now() - 9000;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				unpublished("typescript", sentAtMs),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["typescript"],
			Date.now(),
			undefined,
			args.sessionId,
		);
		let done = false;
		const settle = collectSettledLateAnswers(args).then(() => {
			done = true;
		});
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS - 1);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await settle;
	});

	it("waits for the answer to a recovery send it issued", async () => {
		vi.useFakeTimers();
		const args = fixture();
		let resentAtMs: number | undefined;
		let probes = 0;
		const sentAtMs = Date.now() - 4000;
		await installLspServiceDouble({
			recoverUnattributedAnswer: async () => {
				resentAtMs = Date.now();
				return true;
			},
			readCachedDiagnosticsForServers: async () => {
				probes += 1;
				return new Map([
					[
						"opengrep",
						{
							diags: [],
							answerRecoveryOwed: resentAtMs === undefined,
							sentAtMs: resentAtMs ?? sentAtMs,
						},
					],
				]);
			},
		});
		markAux(args.file, args.sessionId);
		const settle = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		await settle;
		expect(probes).toBeGreaterThan(2);
		expect(await reasons(args.file)).toEqual([
			"late-auxiliary-no-current-answer-at-settle-bound",
		]);
	});
});

describe("#6625 an idle-time scanner answer obeys delta", () => {
	/** What the settle drain says for one opengrep answer, unedited line 3. */
	async function idle(
		severity: 1 | 2,
		reportedBefore: boolean,
		dispatched = "",
		beforeAnswer = () => {},
	) {
		const args = fixture();
		const content = "value = 1\n".repeat(4);
		fs.writeFileSync(args.file, content);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(args.file, past, past);
		const found = {
			severity,
			message: "from july",
			code: "rule-x",
			source: "opengrep",
			range: {
				start: { line: 2, character: 0 },
				end: { line: 2, character: 5 },
			},
		};
		await dispatchEditedLine(
			dispatched ? path.join(args.cwd, dispatched) : args.file,
			args.cwd,
			content,
			1,
			reportedBefore
				? convertLspDiagnostics([found], args.file, { tool: "opengrep" })
				: [],
		);
		beforeAnswer();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["opengrep", { diags: [found], publishedAt: Date.now() }]]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		return JSON.stringify((await collectSettledLateAnswers(args)) ?? null);
	}

	it.each([
		["a warning in the baseline", true],
		["a warning pi-lens cannot place", false],
	])("starts no request for %s", async (_name, reportedBefore) => {
		expect(await idle(2, reportedBefore)).toBe("null");
	});

	it("starts no request for a warning on a file no dispatch has seen", async () => {
		// RECURRENCE GUARDED: the bounded map dropped the file's evidence, and its
		// old warnings came back as new.
		expect(await idle(2, false, "other.py")).toBe("null");
	});

	it("judges nothing by the last session's writes", async () => {
		// RECURRENCE GUARDED: the map has no session in its key, so a missing or
		// partial reset hides a finding the new session was never told.
		const text = await idle(2, true, "", resetDispatchBaselines);
		expect(text).toContain("from july");
	});

	it("starts no request for an old error when the setting is false, and keeps it for turn end", async () => {
		setRequirePreExistingFixes(false);
		try {
			expect(await idle(1, true)).toBe("null");
			expect(pendingAuxiliaryCoverageSize()).toBe(1);
		} finally {
			setRequirePreExistingFixes(true);
		}
	});

	it("still starts a request for an error of unknown age when the setting is false", async () => {
		setRequirePreExistingFixes(false);
		try {
			const text = await idle(1, false);
			expect(text).toContain("from july");
			expect(text).not.toContain("already in the file");
		} finally {
			setRequirePreExistingFixes(true);
		}
	});

	it("starts a request for an error the file already had, and asks for a fix", async () => {
		expect(await idle(1, true)).toContain(
			"from july (already in the file before this edit; fix it too)",
		);
	});

	it("marks an old error old when the answer names the file under another spelling", async () => {
		const args = fixture();
		const content = "value = 1\n".repeat(4);
		fs.writeFileSync(args.file, content);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(args.file, past, past);
		const found = {
			severity: 1 as const,
			message: "from july",
			code: "rule-x",
			source: "opengrep",
			range: {
				start: { line: 2, character: 0 },
				end: { line: 2, character: 5 },
			},
		};
		await dispatchEditedLine(
			args.file,
			args.cwd,
			content,
			1,
			convertLspDiagnostics([found], args.file, { tool: "opengrep" }),
		);
		const nested = `${args.cwd}${path.sep}sub`;
		fs.mkdirSync(nested, { recursive: true });
		const spelling = `${nested}${path.sep}..${path.sep}${path.basename(args.file)}`;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["opengrep", { diags: [found], publishedAt: Date.now() }]]),
		});
		markPendingAuxiliaryCoverage(spelling, ["opengrep"], Date.now() - 2000);
		noteLateAnswer(spelling, "opengrep", []);
		const text = JSON.stringify(
			(await collectSettledLateAnswers(args)) ?? null,
		);
		expect(text).toContain(
			"from july (already in the file before this edit; fix it too)",
		);
		expect(text).toContain("code.py:3:1");
		expect(text).not.toContain(args.cwd);
		const error = convertLspDiagnostics([found], args.file, {
			tool: "opengrep",
		})[0]!;
		expect(
			errorGoneAt(spelling, toldRow(error, "", args.file).id.split("@")[0]!),
		).toBeDefined();
	});
});

describe("#6644 a late primary answer obeys the same delta rule", () => {
	async function primaryIdle(
		severities: Array<1 | 2>,
		{ reported = false }: { reported?: boolean } = {},
	) {
		const args = fixture();
		const content = "value = 1\n".repeat(4);
		fs.writeFileSync(args.file, content);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(args.file, past, past);
		const found = severities.map((severity, index) => ({
			severity,
			message: severity === 1 ? "ERR-LATE-6644" : "WARN-LATE-6644",
			code: "rule-x",
			source: "rustc",
			range: {
				start: { line: 2, character: index },
				end: { line: 2, character: index + 1 },
			},
		}));
		await dispatchEditedLine(
			args.file,
			args.cwd,
			content,
			1,
			reported ? convertLspDiagnostics(found, args.file) : [],
		);
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", { diags: found, publishedAt: Date.now() }]]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			Date.now() - 2000,
			undefined,
			args.sessionId,
		);
		return {
			args,
			text: await collectSettledLateAnswers(args),
		};
	}

	it("lists the unedited line 3 error and holds the warning", async () => {
		const { text } = await primaryIdle([1, 2]);
		expect(text).toContain("ERR-LATE-6644");
		expect(text).not.toContain("WARN-LATE-6644");
	});

	it("starts no request for an old primary warning on an unedited line", async () => {
		const { text } = await primaryIdle([2]);
		expect(text).toBeUndefined();
		expect(pendingAuxiliaryCoverageSize()).toBe(1);
	});

	it("holds an old primary error when requirePreExistingFixes is false", async () => {
		setRequirePreExistingFixes(false);
		try {
			const { text } = await primaryIdle([1], { reported: true });
			expect(text).toBeUndefined();
			expect(pendingAuxiliaryCoverageSize()).toBe(1);
		} finally {
			setRequirePreExistingFixes(true);
		}
	});
	it("tells a returning primary error in full after a clean answer and a new prompt", async () => {
		const args = fixture();
		const content = "value = 1\n".repeat(4);
		fs.writeFileSync(args.file, content);
		const t0 = new Date(Date.now() - 5_000);
		fs.utimesSync(args.file, t0, t0);
		const found = {
			severity: 1 as const,
			message: "ERR-BACK-6645",
			code: "rule-x",
			source: "rustc",
			range: {
				start: { line: 2, character: 0 },
				end: { line: 2, character: 1 },
			},
		};
		const error = convertLspDiagnostics([found], args.file)[0]!;
		const session = SessionManager.inMemory(args.cwd);
		session.appendCustomMessageEntry("pilens:finding", "old text", false, {
			deliveries: [{ id: "d", source: "turn-end" }],
			rows: [
				{ ...toldRow(error, "code.py", args.file), mtimeMs: t0.getTime() },
			],
		});
		session.appendMessage({
			role: "user",
			content: "new prompt",
			timestamp: Date.now(),
		} as never);
		const transcript = readTranscript(session);
		await dispatchEditedLine(args.file, args.cwd, content, 1, [error]);
		const t1 = new Date(Date.now() - 2_000);
		fs.utimesSync(args.file, t1, t1);
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["rust-analyzer", { diags: [], publishedAt: t1.getTime() }]]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			t0.getTime() - 1000,
			undefined,
			args.sessionId,
		);
		await collectSettledLateAnswers({ ...args, transcript });
		const t2 = new Date(t1.getTime() + 200);
		fs.utimesSync(args.file, t2, t2);
		await dispatchEditedLine(args.file, args.cwd, content, 1, [error]);
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"rust-analyzer",
						{ diags: [found], publishedAt: t2.getTime() + 100 },
					],
				]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["rust-analyzer"],
			t2.getTime(),
			undefined,
			args.sessionId,
		);
		const text = await collectSettledLateAnswers({ ...args, transcript });
		expect(text).toContain("ERR-BACK-6645");
	});
});

describe("#6722 a late primary error is told once under the commit gate", () => {
	// RECURRENCE GUARDED: the settle drain's gate resync left the record as a
	// waiting turn-end message, so Lean's error came in the late entry and again
	// at the next turn end.
	const settleLate = async (args: ReturnType<typeof fixture>) => {
		const mark = Date.now() - 2000;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"lean",
						{
							diags: [
								{
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 4 },
									},
									message: "Type mismatch\n  has type\n    String",
									severity: 1,
									source: "Lean 4",
								},
							],
							publishedAt: mark + 1000,
						},
					],
				]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			["lean"],
			mark,
			undefined,
			args.sessionId,
		);
		const session = SessionManager.inMemory(args.cwd);
		const reader = () => ({
			cwd: args.cwd,
			sessionId: args.sessionId,
			scope: args.runtime.sessionScope,
			transcript: readTranscript(session),
		});
		const toldBy = lateAnswerBlockers(args.runtime, reader());
		const rows: ToldRow[] = [];
		const content = await collectSettledLateAnswers({
			...args,
			lensGuardEnabled: true,
			transcript: reader().transcript,
			rows,
		});
		const message = lateFindingsMessage(
			content ?? "",
			toldBy(content ?? ""),
			rows,
		);
		session.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
			message.details,
		);
		const next = createTranscriptEntries({
			runtime: args.runtime,
			cacheManager: args.cacheManager,
			testRunnerOwnerId: "none",
			isShown: () => false,
		}).draft(reader());
		return { content, next };
	};
	const gate = (args: ReturnType<typeof fixture>) =>
		evaluateGitGuard(
			args.runtime,
			args.cacheManager,
			args.cwd,
			"pi",
			args.sessionId,
		).block;

	it("drafts no second message, and the gate holds", async () => {
		const args = fixture();
		const { content, next } = await settleLate(args);
		expect(content).toContain("Type mismatch");
		expect(next).toBeUndefined();
		expect(gate(args)).toBe(true);
	});

	it("keeps a turn-end message that was already waiting", async () => {
		const args = fixture();
		const other = path.join(args.cwd, "other.py");
		fs.writeFileSync(other, "x = 1\n");
		args.runtime.setTelemetryIdentity({ sessionId: args.sessionId });
		args.runtime.blockers.recordInlineBlockers(
			other,
			"earlier error",
			args.runtime.nextWriteIndex(),
			["eslint"],
			[1],
		);
		syncGitGuardRecord(args.runtime, args.cacheManager, args.cwd, other);
		const { next } = await settleLate(args);
		expect(next?.content).toContain("earlier error");
		expect(gate(args)).toBe(true);
	});
});
