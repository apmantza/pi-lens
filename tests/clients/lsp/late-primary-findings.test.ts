// flake-shape: real-process-spawn — the progress/publish order comes from a real server over stdio; a stub cannot send that sequence
// flake-shape: elapsed-time-assertion — five bounds, each the behaviour itself (the edit adds no begin-window wait or wait for a late begin; an abort ends the window wait; the tool returns at the check's publish, not the window's end; the window wait never outlives the touch budget, read as two touches under one load) and each at least 2x clear of the warm measurement and of the wait it pins; spawn and import sit before every clock, and a fake clock cannot time a child's publish
// flake-shape: raw-timer-wait — the sleeps order the test against the fixture's own windows (the real 1500 ms begin grace, the publish times), which no fake clock can do for a child's progress token
/**
 * #6094: a primary server's error that arrives after the clean verdict
 * reaches nobody.
 *
 * The fixture server (`tests/fixtures/fake-lsp-server.mjs`,
 * `FAKE_LSP_PROGRESS_CHECK=1`) models rust-analyzer without clippy: it
 * announces `window.workDoneProgress`-gated `$/progress`, answers the pull
 * empty at once (native analysis), and publishes the flycheck error
 * 1200 ms later, then ends progress. The real `LSPService` and
 * `createLSPClient` run over stdio; the
 * server id is the registry id `rust`, whose strategy row declares the progress trait.
 *
 * Channels pinned through the real session path:
 *  - inline/next edit: the first touch is inconclusive (`server-progress`),
 *    never clean, and returns before the check publishes (no extra wait);
 *  - next edit: a re-touch after the publish returns the error (a staged
 *    finding reaching the next request is witnessed in
 *    `tests/index-two-session-blockers.test.ts`, not here);
 *  - turn end: the marked primary pair drains through `handleTurnEnd` and
 *    delivers, recording the blocker;
 *  - commit gate: `absorbLatePrimaryBlockers` records it and
 *    `evaluateGitGuard` blocks while it holds.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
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
import { CacheManager } from "../../../clients/cache-manager.js";
import {
	absorbLatePrimaryBlockers,
	collectSettledLateAnswers,
	LATE_AUX_SETTLE_BOUND_MS,
	LATE_CONFIRM_BUDGET_MS,
	reconcileLateAnswer,
	recordLateAnswerBlockers,
} from "../../../clients/late-answer-drain.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { resetPendingRunnerFindings } from "../../../clients/dispatch/pending-runner-findings.js";
import { MTIME_DRIFT_TOLERANCE_MS } from "../../../clients/freshness.js";
import { convertLspDiagnostics } from "../../../clients/dispatch/utils/lsp-diagnostics.js";
import {
	evaluateGitGuard,
	retireInlineBlockerAndResyncGuard,
} from "../../../clients/git-guard.js";
import { getLSPService } from "../../../clients/lsp/capabilities.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { hasResolvableNodeModules } from "../../../clients/lsp/environment-gap.js";
import { LSPService } from "../../../clients/lsp/index.js";
import {
	resetWorkspaceDiagnosticsCacheSession,
	workspaceFileCreatedAtFor,
} from "../../../clients/lsp/workspace-diagnostics-session.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import { fingerprintDocumentContent } from "../../../clients/lsp/document-drift.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	noteLateAnswer,
	readTranscript,
	splitLateRows,
	toldRow,
} from "../../../clients/transcript-delivery.js";
import type { LSPProcess } from "../../../clients/lsp/launch.js";
import {
	canRearmPendingAuxiliary,
	consumeSettledPendingPair,
	drainPendingAuxiliaryCoverage,
	MAX_LATE_AUX_REARMS,
	markPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	oweDependentAnswer,
	pendingPairServed,
	keepSettledPrimaryPair,
	peekLatePrimaryPairsToSettle,
	peekPendingLatePrimaryCoverage,
	rearmPendingAuxiliaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../../clients/lsp/pending-aux-coverage.js";
import {
	_setRecentPhasesForTest,
	flushLatencyLog,
	getLatencyLogPath,
	getRecentLoggedPhases,
} from "../../../clients/latency-logger.js";
import { resetBoundedTelemetry } from "../../../clients/bounded-telemetry.js";
import { readNdjsonRows } from "../../support/ndjson-rows.js";
// #6206: read through the namespace so this file still loads on a tree
// without the settle peek, where the Y_ cells then fail on their assertions.
import * as pairStore from "../../../clients/lsp/pending-aux-coverage.js";
import {
	errorGoneAt,
	resetLateDelta,
} from "../../../clients/dispatch/late-delta.js";
import { takeAgentNudge } from "../../support/agent-nudges.js";
import { RuntimeCoordinator } from "../../../clients/runtime-coordinator.js";
import { setAmbientAbortSignal } from "../../../clients/safe-spawn.js";
import type { Diagnostic } from "../../../clients/dispatch/types.js";
import { handleToolResult } from "../../../clients/runtime-tool-result.js";
import { HOOK_WALL_BUDGET_MS } from "../../../clients/hook-budgets.js";
import {
	getFileDiagnostics,
	isBlocking,
	reconcileScanDiagnostics,
} from "../../../clients/widget-state.js";
import { handleToolCall } from "../../../clients/runtime-tool-call.js";
import { handleTurnEnd } from "../../../clients/runtime-turn.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import {
	onFakedClock,
	type Peer,
	simSpawn,
} from "../../support/sim-lsp-server.js";
import { runHandlerExpectingNoThrow } from "../../support/handler-verdict.js";
import { dispatchEditedLine } from "../../support/late-delta-dispatch.js";
import { waitFor } from "../interleaving-kit.js";
import { until } from "../../support/marker-lsp-project.js";
import {
	installLspService,
	installLspServiceDouble,
} from "../../support/lsp-service-seam.js";
import { removeTempDirSync, setupTestEnvironment } from "../test-utils.js";

const { getServersForFileWithConfig } = vi.hoisted(() => ({
	getServersForFileWithConfig: vi.fn(),
}));

/** A fixture server with `env` on top of this process's own. */
const fakeLsp = (cwd: string, env: Record<string, string>) =>
	spawnFakeLspServer({ cwd, env: { ...process.env, ...env } });

beforeEach(() => {
	resetLateDelta();
	// #6804: a deferred runner an earlier test left keeps a later quiet turn
	// going, and that turn then asks for proof.
	resetPendingRunnerFindings();
});

const DIRTY =
	"let v = Vec::new();\nlet w = v;\nuse(v);\nfn use(_: Vec<i32>) {}\n";
const CLEAN = "// fake-lsp-clean\nfn main() {}\n";

describe("a primary still checking is not a clean file (#6094)", () => {
	let tmp: string;
	let service: LSPService;
	const procs: LSPProcess[] = [];
	// Recurrence (#6174 r14, R14-F2): the first dynamic import of the tool sat
	// inside the timed region of the WIN cells, so a loaded runner spent the
	// bound on module loading. It is imported once, before any clock starts.
	let createLspDiagnosticsTool: typeof import("../../../tools/lsp-diagnostics.js").createLspDiagnosticsTool;
	beforeAll(async () => {
		({ createLspDiagnosticsTool } =
			await import("../../../tools/lsp-diagnostics.js"));
	});

	beforeEach(() => {
		_setServersForFileForTests(getServersForFileWithConfig);
		tmp = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-late-primary-")),
		);
		service = new LSPService();
		resetPendingAuxiliaryCoverage();
	});
	afterEach(async () => {
		await service.shutdown();
		procs.length = 0;
		resetPendingAuxiliaryCoverage();
		removeTempDirSync(tmp);
	});

	function register(extraEnv: Record<string, string>): string {
		const filePath = path.join(tmp, "main.fkr");
		const server = {
			id: "rust",
			name: "fake-rust-progress",
			extensions: [".fkr"],
			idleEviction: "resident" as const,
			root: async () => tmp,
			spawn: async () => {
				const proc = await fakeLsp(tmp, {
					FAKE_LSP_PROGRESS_CHECK: "1",
					FAKE_LSP_PROGRESS_PUBLISH_MS: "1200",
					FAKE_LSP_RESPOND_PULL_WITH: "empty",
					...extraEnv,
				});
				procs.push(proc);
				return { process: proc, source: "test" };
			},
		};
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".fkr") ? [server] : [],
		);
		return filePath;
	}

	const touch = (filePath: string, content: string, sessionId?: string) => {
		fs.writeFileSync(filePath, content);
		return service.touchFile(filePath, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "dispatch",
			...(sessionId !== undefined && { sessionId }),
		});
	};

	/**
	 * Spawn and initialize the server before a clock starts (#6174 r14,
	 * R14-F2). Acquiring the client opens no document, so no check cycle
	 * begins: the timed touch that follows is the first to send bytes, as
	 * before, and the child's start-up (a node process under whatever load
	 * the runner has) is not part of any bound.
	 */
	async function spawnServerBeforeTiming(filePath: string) {
		expect(await service.getClientForFile(filePath)).toBeDefined();
	}

	/**
	 * Warm the spawn: touch until the first check's publish lands, so no
	 * earlier cycle's progress or publish overlaps the check under test.
	 */
	async function warmUntilCheckPublished(filePath: string) {
		const warmDeadline = Date.now() + 15_000;
		let warmed: Awaited<ReturnType<typeof touch>> | undefined;
		while (Date.now() < warmDeadline) {
			warmed = await touch(filePath, CLEAN);
			if ((warmed?.diags ?? []).some((d: any) => d.code === "FAKE6094")) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		expect(warmed?.diags ?? []).toEqual([
			expect.objectContaining({ code: "FAKE6094" }),
		]);
	}

	it("reads not-finished while the check runs, then a re-touch after the publish returns the late error (#6094 CR ZG)", async () => {
		const filePath = register({ FAKE_LSP_PROGRESS_DIRTY: "1" });
		await spawnServerBeforeTiming(filePath);
		const first = await touch(filePath, DIRTY);
		// The verdict never reads clean while the check runs…
		expect(first?.inconclusive).toBe(true);
		expect(first?.inconclusiveReason).toBe("server-progress");
		expect(first?.inconclusiveServerIds).toEqual(["rust"]);
		// …and it costs no extra wait: a touch that waited for the check would
		// carry its error. No wall bound (#6174 r14): the empty answer is the
		// event that the touch returned before the 1200 ms publish.
		expect(first?.diags ?? []).toEqual([]);

		// Re-touch: once the check publishes and progress ends, a re-touch
		// of the unchanged bytes returns the error.
		const deadline = Date.now() + 10_000;
		let again: Awaited<ReturnType<typeof touch>> | undefined;
		while (Date.now() < deadline) {
			again = await touch(filePath, DIRTY);
			if ((again?.diags ?? []).some((d: any) => d.code === "FAKE6094")) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		expect(again?.diags ?? []).toEqual([
			expect.objectContaining({ code: "FAKE6094" }),
		]);
		expect(again?.inconclusive).toBeUndefined();
	}, 30_000);

	// Recurrence (#6174 r12, CodeRabbit FB): every wire case read its verdict
	// inside the 1500 ms begin grace, which answers `server-progress` alone,
	// so forcing `hasActiveProgress()` false left the file green. Here the
	// check stays open 5 s and the touch reads past the grace: only the
	// active-token arm can keep the empty answer unconfirmed.
	it("an active progress token keeps the empty answer unconfirmed past the begin grace (#6094 CR FB)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "1",
			FAKE_LSP_PROGRESS_PUBLISH_MS: "5000",
		});
		await spawnServerBeforeTiming(filePath);
		const first = await touch(filePath, DIRTY);
		const firstReturned = Date.now();
		expect(first?.inconclusiveReason).toBe("server-progress");
		// The change was sent before the first touch returned, so 1600 ms
		// after that return the begin grace has passed. The bytes do not
		// change, so the re-touch moves no change stamp.
		await new Promise((r) =>
			setTimeout(r, Math.max(0, 1600 - (Date.now() - firstReturned))),
		);
		const later = await touch(filePath, DIRTY);
		// Still before the 5 s publish: a read after it would carry the error,
		// so the empty answer below is the event, not a wall bound.
		expect(later?.inconclusive).toBe(true);
		expect(later?.inconclusiveReason).toBe("server-progress");
		expect(later?.inconclusiveServerIds).toEqual(["rust"]);
		expect(later?.diags ?? []).toEqual([]);
	}, 30_000);

	it("a clean check costs no extra wait on the edit (#6094)", async () => {
		const filePath = register({ FAKE_LSP_PROGRESS_DIRTY: "0" });
		await spawnServerBeforeTiming(filePath);
		const started = Date.now();
		const first = await touch(filePath, CLEAN);
		const elapsed = Date.now() - started;
		// Not finished, but fast: the edit did not wait out the 1500 ms begin
		// window. Warm, it returns in ~300 ms (measured, 1 core + 8 burners);
		// the wait this pins would take the whole window, so 700 ms keeps
		// more than 2x on both sides.
		expect(first?.inconclusive).toBe(true);
		expect(elapsed).toBeLessThan(700);

		// Once the check ends empty, the file reads confirmed clean.
		const deadline = Date.now() + 10_000;
		let again: Awaited<ReturnType<typeof touch>> | undefined;
		while (Date.now() < deadline) {
			again = await touch(filePath, CLEAN);
			if (again && !again.inconclusive) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		expect(again).toBeDefined();
		expect(again?.inconclusive).toBeUndefined();
		expect(again?.diags ?? []).toEqual([]);
	}, 30_000);

	it("a warm save whose progress begins after the pull never reads clean (#6094 r3)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "1",
			FAKE_LSP_PROGRESS_BEGIN_MS: "1400",
			FAKE_LSP_PROGRESS_PUBLISH_MS: "400",
		});
		// Warm the spawn: poll until the first check's publish lands.
		await warmUntilCheckPublished(filePath);
		// The warm dirty save: the pull answers empty before progress begins
		// (1400 ms later), so the verdict must not read clean — and must not
		// wait for the begin either (warm ~300 ms, a wait for the begin 1400).
		const started = Date.now();
		const first = await touch(filePath, DIRTY);
		const elapsed = Date.now() - started;
		expect(first).toBeDefined();
		expect(first?.inconclusive).toBe(true);
		expect(first?.inconclusiveReason).toBe("server-progress");
		expect(first?.diags ?? []).toEqual([]);
		expect(elapsed).toBeLessThan(700);
		// Once the delayed check publishes, a re-touch returns the error.
		const deadline = Date.now() + 10_000;
		let again: Awaited<ReturnType<typeof touch>> | undefined;
		while (Date.now() < deadline) {
			again = await touch(filePath, DIRTY);
			if ((again?.diags ?? []).some((d: any) => d.code === "FAKE6094")) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		expect(again?.diags ?? []).toEqual([
			expect.objectContaining({ code: "FAKE6094" }),
		]);
	}, 30_000);

	it("an abort during the progress-begin window wait ends the touch promptly (#6094 CR fW)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "1",
			FAKE_LSP_PROGRESS_BEGIN_MS: "700",
			FAKE_LSP_PROGRESS_PUBLISH_MS: "400",
		});
		await warmUntilCheckPublished(filePath);
		fs.writeFileSync(filePath, DIRTY);
		const controller = new AbortController();
		setAmbientAbortSignal(controller.signal);
		const abortTimer = setTimeout(() => controller.abort(), 150);
		const started = Date.now();
		let result: Awaited<ReturnType<typeof touch>> | undefined;
		try {
			result = await service.touchFile(filePath, DIRTY, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "dispatch",
				waitOutProgressBeginWindow: true,
			});
		} finally {
			clearTimeout(abortTimer);
			setAmbientAbortSignal(undefined);
		}
		const elapsed = Date.now() - started;
		expect(result).toBeDefined();
		// The window remainder is up to the 1500 ms grace; the abort at ~150 ms
		// must end the touch well before it expires (measured ~280 ms warm; an
		// ignored abort runs the window out, so 700 ms keeps 2x on both sides).
		expect(elapsed).toBeLessThan(700);
	}, 30_000);

	it("a server that never sends progress keeps its measured clean (#6094 inverse)", async () => {
		// No FAKE_LSP_PROGRESS_CHECK: the fixture publishes nothing and sends
		// no progress; the empty pull is the measured complete answer.
		const filePath = path.join(tmp, "main.fkr");
		const server = {
			id: "rust",
			name: "fake-rust-quiet",
			extensions: [".fkr"],
			idleEviction: "resident" as const,
			root: async () => tmp,
			spawn: async () => {
				const proc = await spawnFakeLspServer({
					cwd: tmp,
					env: {
						...process.env,
						FAKE_LSP_RESPOND_PULL_WITH: "empty",
					},
				});
				procs.push(proc);
				return { process: proc, source: "test" };
			},
		};
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".fkr") ? [server] : [],
		);
		// Inside the trait's begin window the first touch is unsettled
		// (#6094 r3); with no progress ever arriving it settles clean once
		// the window passes — never permanently inconclusive.
		const deadline = Date.now() + 10_000;
		let result: Awaited<ReturnType<typeof touch>> | undefined;
		while (Date.now() < deadline) {
			result = await touch(filePath, CLEAN);
			if (result && !result.inconclusive) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		expect(result).toBeDefined();
		expect(result?.inconclusive).toBeUndefined();
		expect(result?.diags ?? []).toEqual([]);
	}, 30_000);

	// Recurrence (#6174 r11, CodeRabbit ETUr2): the producer call in touchFile
	// and its sessionId, backlog and startedAt arguments had no test. Every
	// consumer case inserts its pair by hand, so deleting the call or any
	// argument left all 23 cases green. This case drives a real touch with a
	// sessionId and reads back the pair that touch leaves.
	//
	// Recurrence (#6174 r12, CodeRabbit FG): with an instant pull the mark ran
	// inside the same window as the touch start, so dropping `startedAt` (the
	// mark then defaults to its own clock) stayed green. The pull is delayed
	// 600 ms here, so the touch start and the mark fall in disjoint intervals.
	it("a touch that marks a late primary pair records its session, backlog and start (#6094 CR ETUr2)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "1",
			FAKE_LSP_DELAY_FIRST_PULL: "1",
			FAKE_LSP_DELAY_AFTER_FIRST_PULL_MS: "600",
		});
		const before = Date.now();
		const first = await touch(filePath, DIRTY, "session-p");
		const after = Date.now();
		// The mark is taken after the delayed pull answered.
		expect(after - before).toBeGreaterThanOrEqual(600);
		expect(first?.inconclusive).toBe(true);
		const pairs = peekPendingLatePrimaryCoverage();
		expect(pairs).toHaveLength(1);
		expect(pairs[0]?.serverId).toBe("rust");
		expect(pairs[0]?.sessionId).toBe("session-p");
		expect(pairs[0]?.backlog?.readPublished()).toEqual(expect.any(Number));
		// The baseline is the touch start, not the mark time: it sits in the
		// start interval, well before the pull answered.
		expect(pairs[0]?.markedAtMs).toBeGreaterThanOrEqual(before);
		expect(pairs[0]?.markedAtMs).toBeLessThan(before + 300);
	}, 30_000);

	// Recurrence (#6174 r12, CodeRabbit FS): the begin-window wait was capped
	// at the whole `maxClientWaitMs`, not what the pull left of it, so a
	// touch whose pull spent the budget slept up to one budget more
	// (measured: 307 ms without the wait, 409 ms with it, budget 100).
	it("the progress-begin window wait never runs past the touch budget (#6094 CR FS)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "1",
			FAKE_LSP_DELAY_FIRST_PULL: "1",
			FAKE_LSP_DELAY_AFTER_FIRST_PULL_MS: "600",
		});
		await touch(filePath, DIRTY);
		const timed = async (content: string, waitOut: boolean) => {
			fs.writeFileSync(filePath, content);
			const started = Date.now();
			const result = await service.touchFile(filePath, content, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "lsp_diagnostics",
				maxClientWaitMs: 400,
				waitOutProgressBeginWindow: waitOut,
			});
			return { result, elapsed: Date.now() - started };
		};
		// Each change restarts the begin window, and the 600 ms pull spends
		// the 400 ms budget, so the window wait has nothing left to spend.
		const without = await timed(`// change 1\n`, false);
		const withWait = await timed(`// change 2\n`, true);
		// The bug added min(window remainder, 400) ms here (measured
		// 1057 ms without the wait, 1455 ms with it).
		expect(withWait.elapsed).toBeLessThan(without.elapsed + 200);
		expect(withWait.result?.inconclusiveReason).toBe("server-progress");
	}, 30_000);

	// Recurrence (#6257): the begin-window wait resolved on its timer alone, and
	// a timer can fire a millisecond before `Date.now()` reaches the deadline
	// (5 of 167 waits under 8 burners). The verdict read right after asks
	// `Date.now() - changedAtMs < 1500`, so the empty answer of a clean rust
	// file read unsettled and the tool printed "Primary LSP: check timed out"
	// (master run 49753512287). The real client's wait runs; only the two clocks
	// are doubles: the timer fires on the fake queue, `Date.now()` is a value
	// this cell moves, so "the timer fired a millisecond early" is stated.
	it("the begin-window wait stays pending when its timer fires a millisecond before the deadline (#6257)", async () => {
		const filePath = register({});
		const served = await service.getClientForFile(filePath);
		expect(served).toBeDefined();
		const client = served!.client;
		let now = 1_000_000;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			let ended = false;
			const wait = client.waitForStoredFindings?.(filePath, now + 1_500);
			void wait?.then(() => {
				ended = true;
			});

			now += 1_499;
			await vi.advanceTimersByTimeAsync(1_500);
			expect(ended).toBe(false);

			now += 1;
			await vi.advanceTimersByTimeAsync(1);
			expect(ended).toBe(true);
		} finally {
			dateNow.mockRestore();
			vi.useRealTimers();
		}
	});

	/** The real `lsp_diagnostics` handler on this describe's service. */
	async function runDiagnosticsTool(filePath: string) {
		const result = (await createLspDiagnosticsTool(
			undefined,
			undefined,
			() => service as never,
		).execute(
			"probe-6094-window",
			{ path: filePath, waitMs: 3000, serverScope: "primary" },
			undefined,
			null,
			{ cwd: tmp },
		)) as { content: Array<{ text?: string }> };
		return String(result.content[0]?.text);
	}

	// Recurrence (#6174 r13, R13-WIN): the begin-window wait slept blind
	// after the merge had already read the cache, so a check that published
	// inside the 1500 ms window was dropped and the tool printed "Primary LSP
	// (rust): confirmed clean." with the error stored. The fixture publishes at
	// 600 ms, not the verifier's 1200 ms (#6174 r14, R14-F2): at 1200 ms a
	// loaded runner pushed the publish past the window and the tool rightly
	// read "check timed out", a margin red and not a verdict. Any publish
	// before the window ends reproduces the old drop.
	it("lsp_diagnostics returns a check error published inside the begin window, never confirmed clean (#6094 r13 WIN)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "1",
			FAKE_LSP_PROGRESS_PUBLISH_MS: "600",
		});
		await spawnServerBeforeTiming(filePath);
		fs.writeFileSync(filePath, DIRTY);
		const text = await runDiagnosticsTool(filePath);
		expect(text).not.toContain("confirmed clean");
		expect(text).toContain("FAKE6094");
	}, 30_000);

	// The begin-window wait ends on the first stored finding, not at the
	// window's end (state table P2; the r13 brief's "one wait primitive"):
	// a check that publishes 100 ms after the change is the answer at
	// ~250 ms (150 ms quiet window), while a wait that ran out the 1500 ms
	// window would return past it. Placement alone (wait before the merge)
	// keeps the answer right; only this bound pins the early end. Spawn and
	// the tool import sit before the clock; measured warm ~330 ms at 1 core
	// plus 8 burners, so 750 ms keeps 2x on both sides of the 1500 ms window.
	it("lsp_diagnostics returns at the check's publish, not at the end of the begin window (#6094 r13 WIN early)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "1",
			FAKE_LSP_PROGRESS_PUBLISH_MS: "100",
		});
		await spawnServerBeforeTiming(filePath);
		fs.writeFileSync(filePath, DIRTY);
		const started = Date.now();
		const text = await runDiagnosticsTool(filePath);
		const elapsed = Date.now() - started;
		expect(text).toContain("FAKE6094");
		expect(elapsed).toBeLessThan(750);
	}, 30_000);

	// The inverse cell (state table P2e): an EMPTY check published inside
	// the window does not end the wait early (the r3 grace rule would read
	// it not-finished); the window expires and the file reads clean. The
	// check publishes 600 ms in, not at the 1200 ms default: under a loaded
	// pre-push run the fixture's progress end landed past the 1500 ms window
	// and the touch rightly read not-finished, a timing red, not a verdict.
	it("lsp_diagnostics reads a clean check published inside the begin window as confirmed clean (#6094 r13 WIN inverse)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "0",
			FAKE_LSP_PROGRESS_PUBLISH_MS: "600",
		});
		await spawnServerBeforeTiming(filePath);
		fs.writeFileSync(filePath, CLEAN);
		const text = await runDiagnosticsTool(filePath);
		expect(text).toContain("Primary LSP (rust): confirmed clean.");
	}, 30_000);

	// Recurrence (#6174 r13, state table P3): between progress end and the
	// client storing the debounced publish (rust: 150 ms), the cache still
	// holds the earlier empty pull with no token active and the begin window
	// gone, so a touch read confirmed clean with the error in flight.
	it("a touch while the check's publish waits in the quiet window never reads clean (#6094 r13 P3)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "1",
			FAKE_LSP_PROGRESS_PUBLISH_MS: "2000",
		});
		const retouch = () =>
			service.touchFile(filePath, DIRTY, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "dispatch",
			});
		await warmUntilCheckPublished(filePath);
		fs.writeFileSync(filePath, DIRTY);
		const started = Date.now();
		await retouch();
		// The check publishes at ~2000 ms and ends progress 5 ms later; the
		// client stores the receipt 150 ms after it. A re-touch spends ~255 ms
		// in its pull retry, so one started at 1820 ms reads inside that gap
		// (pre-fix: 4/4 runs read clean at ~2078 ms).
		await new Promise((r) =>
			setTimeout(r, Math.max(0, 1820 - (Date.now() - started))),
		);
		const falseCleans: number[] = [];
		let found = false;
		while (!found && Date.now() - started < 6000) {
			const again = await retouch();
			found = (again?.diags ?? []).some((d: any) => d.code === "FAKE6094");
			// Each re-touch spends its own pull retry, so no sleep paces it.
			if (!found && again?.inconclusive !== true)
				falseCleans.push(Date.now() - started);
		}
		expect(falseCleans).toEqual([]);
		expect(found).toBe(true);
	}, 30_000);

	// Recurrence (#6174 r13, CodeRabbit Db3): the same quiet-window gap
	// reached the commit-gate absorb, which read the earlier empty pull as
	// the check's clean answer and consumed the pair with no record
	// (verifier: `2661:p0:rec0:ret0:rows0`, then a re-touch returned the
	// error). The absorb is polled across the 2500 ms publish.
	it("the commit-gate absorb polled across the check's publish never consumes the pair without a record (#6094 r13 Db3)", async () => {
		const filePath = register({
			FAKE_LSP_PROGRESS_DIRTY: "1",
			FAKE_LSP_PROGRESS_PUBLISH_MS: "2500",
		});
		// The absorb reads the process singleton; install this case's real
		// service there. A shuffled run that met the second block's double
		// first failed on `owned.shutdown is not a function` when the case
		// built its own service through the installed lifecycle.
		installLspService(service);
		getLSPService(); // the absorb peeks the singleton; it never builds one
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmp;
		try {
			fs.writeFileSync(filePath, DIRTY);
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(filePath, past, past);
			const first = await service.touchFile(filePath, DIRTY, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "dispatch",
			});
			expect(first?.inconclusive).toBe(true);
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
			const silentConsumes: number[] = [];
			const started = Date.now();
			while (
				peekPendingLatePrimaryCoverage().length > 0 &&
				Date.now() - started < 8000
			) {
				const absorbed = await absorbLatePrimaryBlockers(runtime, tmp);
				const rows =
					runtime.blockers.getInlineBlockerDiagnostics?.(filePath) ?? [];
				if (
					peekPendingLatePrimaryCoverage().length === 0 &&
					absorbed.recorded === 0 &&
					absorbed.retired === 0 &&
					rows.length === 0
				)
					silentConsumes.push(Date.now() - started);
				if (rows.length > 0) break;
				await new Promise((r) => setTimeout(r, 5));
			}
			expect(silentConsumes).toEqual([]);
			expect(
				(runtime.blockers.getInlineBlockerDiagnostics?.(filePath) ?? []).length,
			).toBeGreaterThan(0);
		} finally {
			await installLspServiceDouble(null);
		}
	}, 30_000);
});

const readCachedDiagnosticsForServers = vi.hoisted(() => vi.fn());

describe("turn end and the commit gate read a late primary answer (#6094)", () => {
	beforeEach(async () => {
		await installLspServiceDouble({ readCachedDiagnosticsForServers });
		readCachedDiagnosticsForServers.mockReset();
		resetPendingAuxiliaryCoverage();
	});
	afterEach(() => {
		resetPendingAuxiliaryCoverage();
	});

	function lateError() {
		return [
			{
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 5 },
				},
				severity: 1,
				code: "E0382",
				source: "rustc",
				message: "borrow of moved value: `v`",
			},
		];
	}

	it("turn end delivers the late primary error and records its blocker", async () => {
		const env = setupTestEnvironment("pi-lens-late-primary-turn-") as any;
		try {
			const runtime = new RuntimeCoordinator();
			runtime.setTelemetryIdentity({ sessionId: "late-primary-turn" });
			runtime.beginTurn();
			const cacheManager = new CacheManager(false);
			const file = path.join(env.tmpDir, "src", "main.rs");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, DIRTY);
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"late-primary-turn",
			);
			markPendingLatePrimaryCoverage(file, ["rust"], Date.now() - 2000);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: Date.now() }]]),
			);
			// The touch that marked the pair created the service; mirror that here
			// so the pre-snapshot absorb's peek finds the installed double.
			getLSPService();
			await handleTurnEnd({
				ctxCwd: env.tmpDir,
				// lens-guard on: the writer branch that stamps hasBlockers on the record.
				getFlag: (name: string) => name === "lens-guard",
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
						summary: "skipped",
					}),
				},
				deadCodeClients: [],
				depChecker: { ensureAvailable: async () => false },
				testRunnerClient: { getTestRunTarget: () => null },
				resetLSPService: () => {},
				resetFormatService: () => {},
			} as any);
			const stored = cacheManager.readCache<{
				content: string;
				hasBlockers?: boolean;
			}>("turn-end-findings", env.tmpDir)?.data;
			const content = stored?.content ?? "";
			// CR J3: the blocking survivor is delivered by the blocker replay
			// and the persisted record claims it — not advisory-only text.
			expect(stored?.hasBlockers).toBe(true);
			expect(content).not.toContain(" found ");
			expect(content).toContain("borrow of moved value");
			// The same record the commit gate reads now holds the blocker.
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBeGreaterThan(0);
		} finally {
			env.cleanup();
		}
	});

	it("the commit gate blocks while the late primary error holds, and only then", async () => {
		const env = setupTestEnvironment("pi-lens-late-primary-gate-") as any;
		try {
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			const cacheManager = new CacheManager(false);
			const file = path.join(env.tmpDir, "main.rs");
			fs.writeFileSync(file, DIRTY);
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
			markPendingLatePrimaryCoverage(file, ["rust"], Date.now() - 500);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: Date.now() }]]),
			);
			// The touch that marked the pair created the service; mirror that
			// here so the absorb's peek finds the installed double.
			getLSPService();
			const absorbed = await absorbLatePrimaryBlockers(runtime, env.tmpDir);
			expect(absorbed.recorded).toBeGreaterThan(0);
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				true,
			);
		} finally {
			env.cleanup();
		}
	});

	// #4532, moved here from the quiet-window lane #6745 deleted: a dependent's
	// environment gap holds nothing, and the real error beside it stays.
	it("does not record a dependent's missing install in a root with none (#4532)", async () => {
		const env = setupTestEnvironment("pi-lens-late-dependent-gap-") as any;
		try {
			expect(hasResolvableNodeModules(env.tmpDir)).toBe(false);
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			const cacheManager = new CacheManager(false);
			const file = path.join(env.tmpDir, "neighbor.ts");
			fs.writeFileSync(file, "const marked = 1;\nconst other = 2;\n");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
			const row = (line: number, code: number, message: string) => ({
				severity: 1,
				source: "typescript",
				code,
				message,
				range: { start: { line, character: 0 }, end: { line, character: 5 } },
			});
			const gap = row(
				0,
				2307,
				"Cannot find module 'node:crypto' or its corresponding type declarations.",
			);
			let diags = [gap];
			oweDependentAnswer(file, "typescript", Date.now() - 500, "s4532");
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["typescript", { diags, publishedAt: Date.now() }]]),
			);
			getLSPService();
			const absorb = () =>
				absorbLatePrimaryBlockers(runtime, env.tmpDir, "s4532");
			await absorb();
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
			diags = [gap, row(1, 2345, "nobody marked this")];
			await absorb();
			expect(
				runtime.blockers
					.getInlineBlockerDiagnostics(file)
					?.map((d) => d.message),
			).toEqual(["nobody marked this"]);
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#6745): an answer to the first of two questions was dated by
	// the second, so a change between them did not count.
	it.each([
		{ answers: "first", publishedAgoMs: 1_500, holds: false },
		{ answers: "second", publishedAgoMs: 100, holds: true },
	])(
		"an answer to the $answers of two questions is dated by that question (#6745)",
		async ({ publishedAgoMs, holds }) => {
			const env = setupTestEnvironment("pi-lens-late-two-questions-") as any;
			try {
				const runtime = new RuntimeCoordinator();
				runtime.projectRoot = env.tmpDir;
				const file = path.join(env.tmpDir, "main.rs");
				fs.writeFileSync(file, "fn main() {}\n");
				const now = Date.now();
				const changed = new Date(now - 2_000);
				fs.utimesSync(file, changed, changed);
				oweDependentAnswer(file, "rust", now - 3_000, "s2q");
				oweDependentAnswer(file, "rust", now - 1_000, "s2q");
				const range = {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 2 },
				};
				readCachedDiagnosticsForServers.mockImplementation(
					async () =>
						new Map([
							[
								"rust",
								{
									diags: [{ severity: 1, message: "late error", range }],
									publishedAt: now - publishedAgoMs,
								},
							],
						]),
				);
				getLSPService();
				await absorbLatePrimaryBlockers(runtime, env.tmpDir, "s2q");
				expect(
					evaluateGitGuard(runtime, new CacheManager(false), env.tmpDir).block,
				).toBe(holds);
			} finally {
				env.cleanup();
			}
		},
	);

	it("the tool_call commit path absorbs the late primary error before the guard (#6094)", async () => {
		const env = setupTestEnvironment("pi-lens-late-primary-toolcall-") as any;
		try {
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			const cacheManager = new CacheManager(false);
			const file = path.join(env.tmpDir, "main.rs");
			fs.writeFileSync(file, DIRTY);
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(file, past, past);
			markPendingLatePrimaryCoverage(file, ["rust"], Date.now() - 500);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: Date.now() }]]),
			);
			getLSPService();
			// The production commit path: handleToolCall awaits the absorb
			// before evaluateGitGuard, so a neutered call site reds here.
			const result = await runHandlerExpectingNoThrow(() =>
				handleToolCall({
					event: {
						toolName: "bash",
						input: { command: "git commit -m probe" },
					},
					ctx: { signal: new AbortController().signal, cwd: env.tmpDir },
					lensEnabled: true,
					getFlag: (name: string) => name === "lens-guard",
					dbg: () => {},
					runtime,
					cacheManager,
					ensureLSPConfigInitialized: async () => {},
					updateLspStatus: () => {},
				} as any),
			);
			expect((result as any).block).toBe(true);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBeGreaterThan(0);
			// CR Js: the absorb's blocker is persisted in the guard record, so
			// a fresh process still sees it.
			expect(
				cacheManager.readCache<{ hasBlockers?: boolean }>(
					"turn-end-findings",
					env.tmpDir,
				)?.data?.hasBlockers,
			).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	function turnDeps(
		env: any,
		runtime: any,
		cacheManager: any,
		extra: any = {},
	) {
		return {
			ctxCwd: env.tmpDir,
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
					summary: "skipped",
				}),
			},
			deadCodeClients: [],
			depChecker: { ensureAvailable: async () => false },
			testRunnerClient: { getTestRunTarget: () => null },
			resetLSPService: () => {},
			resetFormatService: () => {},
			...extra,
		} as any;
	}

	function setupGateEnv(prefix: string) {
		const env = setupTestEnvironment(prefix) as any;
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		const cacheManager = new CacheManager(false);
		const file = path.join(env.tmpDir, "main.rs");
		fs.writeFileSync(file, DIRTY);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(file, past, past);
		getLSPService();
		return { env, runtime, cacheManager, file };
	}

	it("absorb stamps the publishing server, and a warning-only answer reconciles the recorded error away (#6094 CR)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-reconcile-",
		);
		try {
			// Past the window in which rust's own check may still begin: before it,
			// the answer is a part and retires nothing (#6471).
			markPendingLatePrimaryCoverage(file, ["rust"], Date.now() - 2000);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: Date.now() }]]),
			);
			const first = await absorbLatePrimaryBlockers(runtime, env.tmpDir);
			expect(first.recorded).toBeGreaterThan(0);
			const row = runtime.blockers.getInlineBlockerDiagnostics?.(
				file,
			)?.[0] as any;
			expect(row?.runnerId).toBe("rust");
			expect(row?.serverId).toBe("rust");
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				true,
			);
			// The repair lands as a warning-only publish for the same bytes.
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([
						[
							"rust",
							{
								diags: [
									{
										range: {
											start: { line: 0, character: 0 },
											end: { line: 0, character: 2 },
										},
										severity: 2,
										code: "W6094",
										source: "rustc",
										message: "unused variable",
									},
								],
								publishedAt: Date.now(),
							},
						],
					]),
			);
			await absorbLatePrimaryBlockers(runtime, env.tmpDir);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(0);
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
		} finally {
			env.cleanup();
		}
	});

	it("absorb records a clean primary answer in error history", async () => {
		const { env, runtime, file } = setupGateEnv(
			"pi-lens-late-primary-absorb-history-",
		);
		try {
			const t0 = new Date(Date.now() - 5_000);
			fs.utimesSync(file, t0, t0);
			const error = convertLspDiagnostics(lateError() as any, file)[0]!;
			noteLateAnswer(file, "rust", [error]);
			const id = toldRow(error, "", file).id.split("@")[0]!;
			expect(errorGoneAt(file, id)).toBeUndefined();
			const t1 = new Date(t0.getTime() + 1000);
			fs.utimesSync(file, t1, t1);
			markPendingLatePrimaryCoverage(
				file,
				["rust"],
				t1.getTime(),
				undefined,
				"session-a",
			);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: [], publishedAt: t1.getTime() + 100 }]]),
			);
			await absorbLatePrimaryBlockers(runtime, env.tmpDir, "session-a");
			const t2 = new Date(t1.getTime() + 1000);
			fs.utimesSync(file, t2, t2);
			noteLateAnswer(file, "rust", [error]);
			expect(errorGoneAt(file, id)).toBeGreaterThanOrEqual(t1.getTime() - 1);
		} finally {
			env.cleanup();
		}
	});

	it("absorb does not clear a pair re-marked during its probe (#6094 CR)", async () => {
		const { env, runtime, file } = setupGateEnv("pi-lens-late-primary-remark-");
		try {
			const mark = Date.now() - 5000;
			markPendingLatePrimaryCoverage(file, ["rust"], mark);
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				// A collecting touch re-marks the same pair while the probe awaits.
				markPendingLatePrimaryCoverage(file, ["rust"], Date.now());
				return new Map([["rust", { diags: [], publishedAt: mark + 1000 }]]);
			});
			await absorbLatePrimaryBlockers(runtime, env.tmpDir);
			const pairs = peekPendingLatePrimaryCoverage();
			expect(pairs).toHaveLength(1);
			expect(pairs[0].markedAtMs).toBeGreaterThan(mark);
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#6174 r14, R14-F4 / CodeRabbit Yj): the absorb's probe catch
	// recorded nothing, so a commit gate that could not read the server's cache
	// looked the same as one whose pair had no answer yet; the silent-catch
	// admission said the failure "is counted there" (the drain), which is false
	// whenever the drain's own probe succeeds.
	it("a failed absorb probe keeps the pair and records one degradation per file (#6094 r14 R14-F4)", async () => {
		const { env, runtime, file } = setupGateEnv("pi-lens-late-primary-probe-");
		resetDegradationLedger();
		try {
			const other = path.join(env.tmpDir, "other.rs");
			fs.writeFileSync(other, DIRTY);
			markPendingLatePrimaryCoverage(file, ["rust"], Date.now() - 5000);
			markPendingLatePrimaryCoverage(other, ["rust"], Date.now() - 5000);
			readCachedDiagnosticsForServers.mockRejectedValue(
				new Error("pipe closed"),
			);
			// Three commit attempts: the same failing files are one event each.
			for (let attempt = 0; attempt < 3; attempt += 1)
				await absorbLatePrimaryBlockers(runtime, env.tmpDir);
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(2);
			const group = getDegradationSummary().find(
				(g) => g.kind === "late-primary-probe-failed",
			);
			expect(group?.count).toBe(2);
			expect(group?.latestReasons.map((r) => r.subject).sort()).toEqual([
				"absorb:main.rs",
				"absorb:other.rs",
			]);
			expect(group?.latestReasons[0]?.reason).toContain("pipe closed");
		} finally {
			resetDegradationLedger();
			env.cleanup();
		}
	});

	it("absorb and turn end do not retire on an empty answer given under active progress (#6094 CR)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-progress-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "prog" });
			runtime.beginTurn();
			// CR R7-T4: mark older than rust's 1500 ms progressBeginGraceMs so
			// only the progressActive guard keeps the pair pending.
			markPendingLatePrimaryCoverage(
				file,
				["rust"],
				Date.now() - 5000,
				undefined,
				"prog",
			);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: Date.now() }]]),
			);
			await absorbLatePrimaryBlockers(runtime, env.tmpDir, "prog");
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			// The provisional native pull: empty, newer than the mark, but the
			// deferred check is still running.
			let progressProbeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				progressProbeCalls += 1;
				return new Map([
					[
						"rust",
						{ diags: [], publishedAt: Date.now(), progressActive: true },
					],
				]);
			});
			await absorbLatePrimaryBlockers(runtime, env.tmpDir, "prog");
			expect(progressProbeCalls).toBe(1);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
			// CR R7-T4: record a modified range so handleTurnEnd reaches the drain
			// instead of taking the #4698 quiet-turn early return.
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"prog",
			);
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "prog" }),
			);
			// Call 2 is turn-end absorb, call 3 is turn-end drain.
			expect(progressProbeCalls).toBe(3);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			const remaining = peekPendingLatePrimaryCoverage();
			expect(remaining).toHaveLength(1);
			expect(remaining[0]?.rearmCount).toBe(1);
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#6745): the empty set a server sends before its check ended an
	// error when the grace counted from the first of two questions.
	it.each([
		{ askedAgainAgoMs: 100, keeps: true },
		{ askedAgainAgoMs: 4_000, keeps: false },
	])(
		"the begin grace counts from the last question, asked $askedAgainAgoMs ms ago (#6745)",
		async ({ askedAgainAgoMs, keeps }) => {
			const { env, runtime, file } = setupGateEnv("pi-lens-late-grace-");
			try {
				const now = Date.now();
				let diags = lateError();
				readCachedDiagnosticsForServers.mockImplementation(
					async () => new Map([["rust", { diags, publishedAt: Date.now() }]]),
				);
				oweDependentAnswer(file, "rust", now - 5_000, "grace");
				await absorbLatePrimaryBlockers(runtime, env.tmpDir, "grace");
				const held = () =>
					runtime.blockers.getInlineBlockerDiagnostics(file)?.length ?? 0;
				expect(held()).toBe(1);
				oweDependentAnswer(file, "rust", now - askedAgainAgoMs, "grace");
				diags = [];
				await absorbLatePrimaryBlockers(runtime, env.tmpDir, "grace");
				expect(held()).toBe(keeps ? 1 : 0);
			} finally {
				env.cleanup();
			}
		},
	);

	it("a primary pair keeps its producing session across drains (#6094 CR)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-session-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-b" });
			runtime.beginTurn();
			(markPendingLatePrimaryCoverage as any)(
				file,
				["rust"],
				// Past the begin window: turn end consumes no answer inside it (#6471).
				Date.now() - 5000,
				undefined,
				"session-a",
			);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: Date.now() }]]),
			);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-b",
			);
			// Session B's turn end does not consume session A's pair.
			await handleTurnEnd(turnDeps(env, runtime, cacheManager));
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
			expect(peekPendingLatePrimaryCoverage()[0].sessionId).toBe("session-a");
			// CR Ea6XG: B's commit-gate absorb already recorded the blocker under
			// A, so the snapshot alone passes without A's turn end. Only A's turn
			// end delivers A's answer and stages delivery to A; since #6206 it
			// keeps the delivered blocker's pair for a later clean publish, so
			// the pair is no longer pending (owed an answer). The modified range
			// keeps A's turn end past the #4698 quiet-turn return.
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-a",
			);
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "session-a" }),
			);
			expect(
				peekPendingLatePrimaryCoverage().some(
					(p) => p.sessionId === "session-a",
				),
			).toBe(false);
			const owned = runtime.blockers.getInlineBlockersSnapshot({
				sessionId: "session-a",
			});
			expect(owned.length).toBeGreaterThan(0);
			const staged = cacheManager.readCache<{
				content?: string;
				deliverTo?: string;
			}>("turn-end-findings", env.tmpDir)?.data;
			expect(staged?.deliverTo).toBe("session-a");
			expect(staged?.content).toContain("borrow of moved value");
		} finally {
			env.cleanup();
		}
	});

	it("two sessions keep separate pending primary pairs, and a foreign turn end spends none of the owner's retry budget (#6094 CR)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-partition-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-b" });
			runtime.beginTurn();
			const markedAt = Date.now() - 500;
			(markPendingLatePrimaryCoverage as any)(
				file,
				["rust"],
				markedAt,
				undefined,
				"session-a",
			);
			// Session A has already spent 7 of its 8 re-arms on its own probes.
			markPendingAuxiliaryCoverage(
				file,
				["rust"],
				markedAt,
				Date.now(),
				7,
				undefined,
				"primary",
				"session-a",
			);
			(markPendingLatePrimaryCoverage as any)(
				file,
				["rust"],
				markedAt,
				undefined,
				"session-b",
			);
			// EHS3J: B's mark must not overwrite A's ownership.
			const both = peekPendingLatePrimaryCoverage();
			expect(both).toHaveLength(2);
			expect(both.map((p) => p.sessionId).sort()).toEqual([
				"session-a",
				"session-b",
			]);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-b",
			);
			// Still waiting: nothing published yet for either session.
			readCachedDiagnosticsForServers.mockImplementation(
				async () => new Map([["rust", { diags: [], publishedAt: undefined }]]),
			);
			// EHS3S: B's turn end drains B (re-arming its own pair) and must
			// leave A's pair verbatim — no rearmCount spent, no TTL moved.
			await handleTurnEnd(turnDeps(env, runtime, cacheManager));
			const afterForeign = peekPendingLatePrimaryCoverage();
			const aPair = afterForeign.find((p) => p.sessionId === "session-a");
			expect(aPair).toBeDefined();
			expect(aPair?.rearmCount).toBe(7);
			// CR Ea6XQ: clearing is partitioned. Clearing B's exact pair returns
			// true and removes B, and A's entry stays the same object, so a no-op
			// clear and a clear that drops every session's pair both fail here.
			const bPair = afterForeign.find((p) => p.sessionId === "session-b");
			expect(bPair).toBeDefined();
			expect(consumeSettledPendingPair(bPair!)).toBe(true);
			const afterClear = peekPendingLatePrimaryCoverage();
			expect(afterClear.some((p) => p.sessionId === "session-b")).toBe(false);
			expect(afterClear.find((p) => p.sessionId === "session-a")).toBe(aPair);
			// A's own turn end can still spend its last re-arm and keep waiting.
			// CR FM: A's modified range keeps its turn end past the #4698
			// quiet-turn return, so it reaches A's drain; the pair surviving
			// with 8 proves that drain ran and spent the last re-arm (removing
			// the call left the pair at 7, green).
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-a",
			);
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "session-a" }),
			);
			const aAfterOwn = peekPendingLatePrimaryCoverage().find(
				(p) => p.sessionId === "session-a",
			);
			expect(aAfterOwn?.rearmCount).toBe(8);
		} finally {
			env.cleanup();
		}
	});

	it("a foreign drain does not overwrite the owner's newer pair marked during its probe (#6094 CR fn)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-restore-race-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-b" });
			runtime.beginTurn();
			const oldMarkedAt = Date.now() - 5000;
			markPendingAuxiliaryCoverage(
				file,
				["rust"],
				oldMarkedAt,
				Date.now() - 1000,
				7,
				undefined,
				"primary",
				"session-a",
			);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-b",
			);
			const newerMarkedAt = Date.now() - 100;
			// The drain's probe await is the interleaving point: the turn-end
			// absorb probes first (call 1, still waiting), then the drain probes
			// (call 2) — and session A's collecting touch re-marks its pair
			// (newer baseline) while B's drain waits on that probe.
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				if (probeCalls === 2)
					(markPendingLatePrimaryCoverage as any)(
						file,
						["rust"],
						newerMarkedAt,
						undefined,
						"session-a",
					);
				return new Map([
					["rust", { diags: [], publishedAt: undefined }] as any,
				]);
			});
			await handleTurnEnd(turnDeps(env, runtime, cacheManager));
			const aPair = peekPendingLatePrimaryCoverage().find(
				(p) => p.sessionId === "session-a",
			);
			expect(aPair).toBeDefined();
			expect(aPair?.markedAtMs).toBe(newerMarkedAt);
			expect(aPair?.rearmCount).not.toBe(7);
		} finally {
			env.cleanup();
		}
	});

	it("the absorb does not retire on an empty answer while the pair's publication backlog is outstanding (#6094 CR)", async () => {
		const { env, runtime, file } = setupGateEnv(
			"pi-lens-late-primary-backlog-",
		);
		try {
			let published = 1;
			(markPendingLatePrimaryCoverage as any)(
				file,
				["rust"],
				Date.now() - 5000,
				{
					unpublished: 1,
					publishedAtMark: 0,
					readPublished: () => published,
				},
				undefined,
			);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: Date.now() }]]),
			);
			await absorbLatePrimaryBlockers(runtime, env.tmpDir);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			published = 0;
			// A newer EMPTY answer, outside the begin window — but the send
			// this pair was marked with has not published yet (EHS3F), so it
			// cannot be the deferred check's completion.
			readCachedDiagnosticsForServers.mockImplementation(
				async () => new Map([["rust", { diags: [], publishedAt: Date.now() }]]),
			);
			await absorbLatePrimaryBlockers(runtime, env.tmpDir);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
			// Once the backlog publishes, the same empty answer retires.
			published = 1;
			await absorbLatePrimaryBlockers(runtime, env.tmpDir);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(0);
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(0);
		} finally {
			env.cleanup();
		}
	});

	it("a confirmed clean primary check retires a delivered late primary blocker (#6094 CR ETUq4)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-retire-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-a",
			);
			markPendingLatePrimaryCoverage(
				file,
				["rust"],
				Date.now() - 2000,
				undefined,
				"session-a",
			);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: Date.now() }]]),
			);
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, {
					sessionId: "session-a",
					getFlag: (name: string) => name === "lens-guard",
				}),
			);
			const row = runtime.blockers.getInlineBlockerDiagnostics?.(file)?.[0];
			expect(row?.runnerId).toBe("rust");
			expect(row?.serverId).toBe("rust");
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				true,
			);
			// Server clears; a confirmed clean primary check covers ["lsp"]
			// (coveredSourcesForCheck) and must retire the late primary row.
			const retired = retireInlineBlockerAndResyncGuard({
				runtime,
				cacheManager,
				cwd: env.tmpDir,
				filePath: file,
				coveredSources: ["lsp"],
				lensGuardEnabled: true,
			});
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
			expect(retired).toBe(true);
			expect(row?.tool).toBe("lsp");
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();

			// Same primary tool convention when the error arrives between absorb
			// and the turn-end drain (runtime-turn.ts convertLspDiagnostics).
			markPendingLatePrimaryCoverage(
				file,
				["rust"],
				Date.now() - 2000,
				undefined,
				"session-a",
			);
			let calls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				calls += 1;
				if (calls === 1) {
					return new Map([
						["rust", { diags: [], publishedAt: undefined }] as any,
					]);
				}
				return new Map([
					["rust", { diags: lateError(), publishedAt: Date.now() }],
				]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, {
					sessionId: "session-a",
					getFlag: (name: string) => name === "lens-guard",
				}),
			);
			const drainRow =
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.[0];
			expect(drainRow?.tool).toBe("lsp");
			expect(
				retireInlineBlockerAndResyncGuard({
					runtime,
					cacheManager,
					cwd: env.tmpDir,
					filePath: file,
					coveredSources: ["lsp"],
					lensGuardEnabled: true,
				}),
			).toBe(true);
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
		} finally {
			env.cleanup();
		}
	});

	it("an owner drain re-arm does not overwrite or charge a replacement marked during its probe (#6094 CR ETUrf)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-rearm-race-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			const oldMarkedAt = Date.now() - 5000;
			markPendingAuxiliaryCoverage(
				file,
				["rust"],
				oldMarkedAt,
				Date.now() - 1000,
				7,
				undefined,
				"primary",
				"session-a",
			);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-a",
			);
			const newerMarkedAt = Date.now() - 100;
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				// Call 1 is turn-end absorb; call 2 is the drain probe.
				if (probeCalls === 2) {
					markPendingLatePrimaryCoverage(
						file,
						["rust"],
						newerMarkedAt,
						undefined,
						"session-a",
					);
				}
				return new Map([
					["rust", { diags: [], publishedAt: undefined }] as any,
				]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "session-a" }),
			);
			const aPair = peekPendingLatePrimaryCoverage().find(
				(p) => p.sessionId === "session-a",
			);
			expect(aPair).toBeDefined();
			expect(aPair?.markedAtMs).toBe(newerMarkedAt);
			expect(aPair?.rearmCount).toBeUndefined();
			expect(aPair ? canRearmPendingAuxiliary(aPair) : false).toBe(true);
			// Direct re-arm (the #3813 delivery hold's onHeld form) also refuses
			// to overwrite the distinct replacement object.
			expect(
				rearmPendingAuxiliaryCoverage({
					filePath: file,
					serverId: "rust",
					role: "primary",
					sessionId: "session-a",
					markedAtMs: oldMarkedAt,
					rearmCount: 7,
				}),
			).toBe(false);
			expect(peekPendingLatePrimaryCoverage()[0]?.rearmCount).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	it("a foreign drain whose probe rejects restores the owner's pair verbatim without spending its retry budget (#6094 CR ETUrf)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-foreign-catch-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-b" });
			runtime.beginTurn();
			const oldMarkedAt = Date.now() - 5000;
			markPendingAuxiliaryCoverage(
				file,
				["rust"],
				oldMarkedAt,
				Date.now() - 1000,
				7,
				undefined,
				"primary",
				"session-a",
			);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-b",
			);
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				if (probeCalls === 2) throw new Error("transient cache probe failure");
				return new Map([
					["rust", { diags: [], publishedAt: undefined }] as any,
				]);
			});
			// CR DcN: the surviving pair must be this exact object, put back
			// after the rejecting probe actually ran (call 2, the drain).
			const original = peekPendingLatePrimaryCoverage().find(
				(p) => p.sessionId === "session-a",
			);
			await handleTurnEnd(turnDeps(env, runtime, cacheManager));
			expect(probeCalls).toBe(2);
			const aPair = peekPendingLatePrimaryCoverage().find(
				(p) => p.sessionId === "session-a",
			);
			expect(aPair).toBe(original);
			expect(aPair?.rearmCount).toBe(7);
		} finally {
			env.cleanup();
		}
	});

	it("absorb empty-answer clear does not delete a same-millisecond replacement marked during its probe (#6094 CR ETUrL)", async () => {
		const { env, runtime, file } = setupGateEnv(
			"pi-lens-late-primary-same-ms-",
		);
		try {
			const sameMs = Date.now() - 5000;
			markPendingLatePrimaryCoverage(
				file,
				["rust"],
				sameMs,
				undefined,
				"session-a",
			);
			const initial = peekPendingLatePrimaryCoverage()[0];
			let replacement: typeof initial | undefined;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				// Distinct replacement object stamped with the SAME millisecond.
				markPendingLatePrimaryCoverage(
					file,
					["rust"],
					sameMs,
					undefined,
					"session-a",
				);
				replacement = peekPendingLatePrimaryCoverage()[0];
				return new Map([["rust", { diags: [], publishedAt: sameMs + 1000 }]]);
			});
			await absorbLatePrimaryBlockers(runtime, env.tmpDir, "session-a");
			const remaining = peekPendingLatePrimaryCoverage();
			expect(replacement).toBeDefined();
			expect(replacement).not.toBe(initial);
			expect(remaining).toHaveLength(1);
			expect(remaining[0]).toBe(replacement);
		} finally {
			env.cleanup();
		}
	});

	it("absorb bails when the coordinator resets to a new session mid-probe (#6094 CR ETUqz)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-gen-reset-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			const mark = Date.now() - 5000;
			markPendingLatePrimaryCoverage(
				file,
				["rust"],
				mark,
				undefined,
				"session-a",
			);
			let resolveProbe: ((value: unknown) => void) | undefined;
			readCachedDiagnosticsForServers.mockImplementation(
				() =>
					new Promise((resolve) => {
						resolveProbe = resolve;
					}),
			);
			const absorbPromise = absorbLatePrimaryBlockers(
				runtime,
				env.tmpDir,
				"session-a",
			);
			runtime.resetForSession(Date.now() + 1000);
			resetPendingAuxiliaryCoverage();
			resolveProbe?.(
				new Map([["rust", { diags: lateError(), publishedAt: Date.now() }]]),
			);
			const result = await absorbPromise;
			expect(result.recorded).toBe(0);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
		} finally {
			env.cleanup();
		}
	});

	it("turn-end drain retires a recorded late primary blocker when its probe settles clean (#6094 CR R7-T3)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-drain-clean-retire-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			const mark = Date.now() - 5000;
			markPendingLatePrimaryCoverage(
				file,
				["rust"],
				mark,
				undefined,
				"session-a",
			);
			keepSettledPrimaryPair(peekLatePrimaryPairsToSettle()[0]!, {
				publishedAtMs: mark + 1,
				keys: ["told before"],
			});
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-a",
			);
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				// Call 1 is turn-end absorb: sees the late error and records it.
				if (probeCalls === 1) {
					return new Map([
						["rust", { diags: lateError(), publishedAt: Date.now() }],
					]);
				}
				// Call 2 is the turn-end drain: a repair settled clean before drain.
				return new Map([["rust", { diags: [], publishedAt: Date.now() }]]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, {
					sessionId: "session-a",
					getFlag: (name: string) => name === "lens-guard",
				}),
			);
			expect(probeCalls).toBe(2);
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(0);
			// #6745: the server took the error back, so it is news if it returns.
			expect(
				peekLatePrimaryPairsToSettle().map((p) => [...(p.toldKeys ?? [])]),
			).toEqual([[]]);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
		} finally {
			env.cleanup();
		}
	});

	it("turn-end drain delivers the resolution notice in the message its prune removed the blocker from (#6094 CR Ea6W7)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-drain-clean-notice-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markPendingLatePrimaryCoverage(
				file,
				["rust"],
				Date.now() - 5000,
				undefined,
				"session-a",
			);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-a",
			);
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				// Call 1, the absorb, records the error before the replay snapshot;
				// call 2, the drain, settles clean and prunes the replay part.
				if (probeCalls === 1) {
					return new Map([
						["rust", { diags: lateError(), publishedAt: Date.now() }],
					]);
				}
				return new Map([["rust", { diags: [], publishedAt: Date.now() }]]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "session-a" }),
			);
			expect(probeCalls).toBe(2);
			// The message no longer lists the file as unresolved, so its notice
			// is not held for the next turn end: it rides this message.
			const staged = cacheManager.readCache<{ content?: string }>(
				"turn-end-findings",
				env.tmpDir,
			)?.data;
			expect(staged?.content ?? "").toContain("Resolved this turn");
			expect(staged?.content ?? "").not.toContain("borrow of moved value");
			expect(
				runtime.blockers.consumeResolvedBlockerFiles(() => false, {
					sessionId: "session-a",
				}).files,
			).toHaveLength(0);
		} finally {
			env.cleanup();
		}
	});

	it("turn-end drain delivers the resolution notice when the pair spells the file differently (#6122)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-alt-prune-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			const nested = path.join(env.tmpDir, "nested");
			fs.mkdirSync(nested, { recursive: true });
			const spelling = `${env.tmpDir}${path.sep}nested${path.sep}..${path.sep}${path.basename(file)}`;
			const recorded = convertLspDiagnostics(lateError() as any, file);
			expect(
				recordLateAnswerBlockers(
					runtime,
					file,
					"rust",
					recorded,
					Date.now() - 10_000,
					fs.readFileSync(file),
					"session-a",
				),
			).toBe(1);
			markPendingLatePrimaryCoverage(
				spelling,
				["rust"],
				Date.now() - 5000,
				undefined,
				"session-a",
			);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-a",
			);
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				return new Map([
					[
						"rust",
						{
							diags: probeCalls === 1 ? lateError() : [],
							publishedAt: Date.now(),
						},
					],
				]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "session-a" }),
			);
			expect(probeCalls).toBe(2);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
			const staged = cacheManager.readCache<{ content?: string }>(
				"turn-end-findings",
				env.tmpDir,
			)?.data;
			expect(staged?.content ?? "").toContain("Resolved this turn");
			expect(staged?.content ?? "").not.toContain("borrow of moved value");
		} finally {
			env.cleanup();
		}
	});

	it("turn-end drain does not record a late primary blocker when the coordinator resets mid-probe (#6094 CR R7-M7)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-drain-gen-reset-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			const mark = Date.now() - 5000;
			markPendingLatePrimaryCoverage(
				file,
				["rust"],
				mark,
				undefined,
				"session-a",
			);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-a",
			);
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				// Call 1 is turn-end absorb: unpublished, leaves pair pending for drain.
				if (probeCalls === 1) {
					return new Map([
						["rust", { diags: [], publishedAt: undefined }] as any,
					]);
				}
				// Call 2 is the turn-end drain probe: coordinator resets to a new
				// session while the probe is in flight.
				runtime.resetForSession(Date.now() + 1000);
				resetPendingAuxiliaryCoverage();
				return new Map([
					["rust", { diags: lateError(), publishedAt: Date.now() }],
				]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "session-a" }),
			);
			expect(probeCalls).toBe(2);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
		} finally {
			env.cleanup();
		}
	});

	/** A pending session-a primary pair, five seconds old (past the grace). */
	function markOwnPair(env: any, cacheManager: any, file: string) {
		markPendingLatePrimaryCoverage(
			file,
			["rust"],
			Date.now() - 5000,
			undefined,
			"session-a",
		);
		cacheManager.addModifiedRange(
			file,
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"session-a",
		);
	}

	function lateWarning() {
		return [
			{
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 2 },
				},
				severity: 2,
				code: "W6094",
				source: "rustc",
				message: "unused variable",
			},
		];
	}

	// Recurrence (#6174 r13, Db3 at the drain, state table P6d): the drain
	// shares the absorb's empty-settle condition, so a probe answered while
	// the check's publish sat in the client's quiet window consumed the pair
	// as clean. Call 1 (the absorb) sees nothing published; call 2 (the
	// drain) sees the earlier empty pull with the receipt still pending.
	it("turn-end drain keeps the pair while the check's publish waits in the quiet window (#6094 r13 Db3 drain)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-drain-receipt-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markOwnPair(env, cacheManager, file);
			const original = peekPendingLatePrimaryCoverage()[0];
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				if (probeCalls === 1) {
					return new Map([
						["rust", { diags: [], publishedAt: undefined }] as any,
					]);
				}
				return new Map([
					[
						"rust",
						{ diags: [], publishedAt: Date.now(), publishPending: true },
					],
				]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "session-a" }),
			);
			expect(probeCalls).toBe(2);
			const pairs = peekPendingLatePrimaryCoverage();
			expect(pairs).toHaveLength(1);
			expect(pairs[0]?.markedAtMs).toBe(original?.markedAtMs);
			expect(pairs[0]?.rearmCount).toBe(1);
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#6174 r13, CodeRabbit Ez): the drain recorded a
	// warning-only answer's blockers (none) but never reconciled the error
	// the absorb had recorded, so the gate kept blocking on an error the
	// server no longer reports (verifier: rowsAfterDrain=1 gateBlocks=true,
	// "STOP" beside the warning). The absorb already reconciles it.
	it("turn-end drain reconciles a recorded error away on a warning-only answer (#6094 r13 Ez)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-drain-warning-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markOwnPair(env, cacheManager, file);
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				return new Map([
					[
						"rust",
						{
							diags: probeCalls === 1 ? lateError() : lateWarning(),
							publishedAt: Date.now(),
						},
					],
				]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, {
					sessionId: "session-a",
					getFlag: (name: string) => name === "lens-guard",
				}),
			);
			expect(probeCalls).toBe(2);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
			const staged = cacheManager.readCache<{ content?: string }>(
				"turn-end-findings",
				env.tmpDir,
			)?.data;
			expect(staged?.content ?? "").not.toContain("borrow of moved value");
			expect(staged?.content ?? "").toContain("unused variable");
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#6174 r13, CodeRabbit E8): a blocker the drain recorded
	// for a publish after the replay snapshot was kept out of the advisory
	// (the replay owns blockers) but was not in the replay either, so this
	// turn's message and persisted record omitted it until the next turn.
	it("turn-end drain delivers a blocker it records after the replay snapshot in this turn's message (#6094 r13 E8)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-drain-late-blocker-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markOwnPair(env, cacheManager, file);
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				if (probeCalls === 1) {
					return new Map([
						["rust", { diags: [], publishedAt: undefined }] as any,
					]);
				}
				return new Map([
					["rust", { diags: lateError(), publishedAt: Date.now() }],
				]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, {
					sessionId: "session-a",
					getFlag: (name: string) => name === "lens-guard",
				}),
			);
			expect(probeCalls).toBe(2);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			const staged = cacheManager.readCache<{
				content?: string;
				hasBlockers?: boolean;
			}>("turn-end-findings", env.tmpDir)?.data;
			expect(staged?.content ?? "").toContain("borrow of moved value");
			expect(staged?.hasBlockers).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#6174 r13, CodeRabbit Et): a clean settle that retired
	// only the rust row of a file that also held another runner's blocker
	// left the retired error in this turn's replay part (verifier:
	// rowsAfter=['ruff:OTHER-RUNNER-BLOCKER'] contentHasRetiredRust=true).
	// The drain now re-renders the part from the live record.
	it("turn-end drain re-renders a partly retired file's replay from the live record (#6094 r13 Et)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-drain-partial-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markOwnPair(env, cacheManager, file);
			const other = convertLspDiagnostics(
				[
					{
						...lateError()[0]!,
						severity: 1 as const,
						code: "R1",
						message: "OTHER-RUNNER-BLOCKER",
					},
				],
				file,
			);
			expect(
				recordLateAnswerBlockers(
					runtime,
					file,
					"ruff",
					other,
					// Older than the rust pair's mark, so the drain's settle is
					// newer than every row it may retire.
					Date.now() - 10_000,
					fs.readFileSync(file),
					"session-a",
				),
			).toBe(1);
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				return new Map([
					[
						"rust",
						{
							diags: probeCalls === 1 ? lateError() : [],
							publishedAt: Date.now(),
						},
					],
				]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "session-a" }),
			);
			expect(probeCalls).toBe(2);
			expect(
				(runtime.blockers.getInlineBlockerDiagnostics?.(file) ?? []).map(
					(d: any) => d.runnerId,
				),
			).toEqual(["ruff"]);
			const staged = cacheManager.readCache<{ content?: string }>(
				"turn-end-findings",
				env.tmpDir,
			)?.data;
			expect(staged?.content ?? "").toContain("OTHER-RUNNER-BLOCKER");
			expect(staged?.content ?? "").not.toContain("borrow of moved value");
		} finally {
			env.cleanup();
		}
	});

	it("turn-end drain re-renders a partly retired replay part under another pair spelling (#6122)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-alt-replay-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			const nested = path.join(env.tmpDir, "nested");
			fs.mkdirSync(nested, { recursive: true });
			const spelling = `${env.tmpDir}${path.sep}nested${path.sep}..${path.sep}${path.basename(file)}`;
			markPendingLatePrimaryCoverage(
				spelling,
				["rust"],
				Date.now() - 5000,
				undefined,
				"session-a",
			);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"session-a",
			);
			const other = convertLspDiagnostics(
				[
					{
						...lateError()[0]!,
						severity: 1 as const,
						code: "R1",
						message: "OTHER-RUNNER-BLOCKER",
					},
				],
				file,
			);
			expect(
				recordLateAnswerBlockers(
					runtime,
					file,
					"ruff",
					other,
					Date.now() - 10_000,
					fs.readFileSync(file),
					"session-a",
				),
			).toBe(1);
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				return new Map([
					[
						"rust",
						{
							diags: probeCalls === 1 ? lateError() : [],
							publishedAt: Date.now(),
						},
					],
				]);
			});
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, { sessionId: "session-a" }),
			);
			expect(probeCalls).toBe(2);
			expect(
				(runtime.blockers.getInlineBlockerDiagnostics?.(file) ?? []).map(
					(d: any) => d.runnerId,
				),
			).toEqual(["ruff"]);
			const staged = cacheManager.readCache<{ content?: string }>(
				"turn-end-findings",
				env.tmpDir,
			)?.data;
			expect(staged?.content ?? "").toContain("OTHER-RUNNER-BLOCKER");
			expect(staged?.content ?? "").not.toContain("borrow of moved value");
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#6206, CodeRabbit Ea6Y_ on #6174): the turn-end drain
	// consumed the pair of the blocker it delivered, so a later clean
	// publish from the same primary had no pair to settle and the gate kept
	// blocking (r14 verifier: pairs=0 rows=1 gateBlock=true after the clean
	// publish). The delivered pair now stays, watermarked with the answer it
	// delivered, until a newer answer settles it.
	it("a clean publish after a delivered late primary blocker releases the commit gate (#6206 Y_)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-delivered-absorb-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markOwnPair(env, cacheManager, file);
			const errorAt = Date.now() - 1000;
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: errorAt }]]),
			);
			await handleTurnEnd(
				turnDeps(env, runtime, cacheManager, {
					sessionId: "session-a",
					getFlag: (name: string) => name === "lens-guard",
				}),
			);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			// Delivered, so no longer pending; kept for its release.
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(0);
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
			// The production commit path: handleToolCall absorbs, then guards.
			const commit = () =>
				runHandlerExpectingNoThrow(() =>
					handleToolCall({
						event: {
							toolName: "bash",
							input: { command: "git commit -m probe" },
						},
						ctx: { signal: new AbortController().signal, cwd: env.tmpDir },
						lensEnabled: true,
						getFlag: (name: string) => name === "lens-guard",
						dbg: () => {},
						runtime,
						cacheManager,
						sessionId: "session-a",
						ensureLSPConfigInitialized: async () => {},
						updateLspStatus: () => {},
					} as any),
				);
			// The answer it already delivered settles nothing: still blocked.
			expect(((await commit()) as any)?.block).toBe(true);
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
			// Same bytes; the server checks again and publishes clean.
			readCachedDiagnosticsForServers.mockImplementation(
				async () => new Map([["rust", { diags: [], publishedAt: Date.now() }]]),
			);
			expect(((await commit()) as any)?.block).not.toBe(true);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
			// #6094: the pair stays for a finding that may replace the clean.
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
		} finally {
			env.cleanup();
		}
	});

	// Recurrence: as above, read by the other consumer. The clean publish
	// lands between the next turn end's absorb (which still reads the
	// delivered error) and its drain.
	it("a clean publish after a delivered late primary blocker releases the gate at the next turn-end drain (#6206 Y_)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-delivered-drain-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markOwnPair(env, cacheManager, file);
			const errorAt = Date.now() - 1000;
			let cleanAt: number | undefined;
			let probeCalls = 0;
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				probeCalls += 1;
				if (cleanAt !== undefined && probeCalls === 4) {
					return new Map([["rust", { diags: [], publishedAt: cleanAt }]]);
				}
				return new Map([
					["rust", { diags: lateError(), publishedAt: errorAt }],
				]);
			});
			const deps = turnDeps(env, runtime, cacheManager, {
				sessionId: "session-a",
				getFlag: (name: string) => name === "lens-guard",
			});
			await handleTurnEnd(deps);
			expect(probeCalls).toBe(2);
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				true,
			);
			cleanAt = Date.now();
			runtime.beginTurn();
			await handleTurnEnd(deps);
			expect(probeCalls).toBe(4);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (#6206): the delivered pair is kept only within the waiting
	// pair's budget. A warning-only answer keeps it too: the check may publish
	// the rest later (#6471). A kept pair that outlives its re-arm ceiling stays
	// while its server's blocker is recorded, so that answer can still release it.
	it("a delivered late primary pair is kept within its re-arm budget (#6206 Y_ bound)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-delivered-bound-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markOwnPair(env, cacheManager, file);
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([
						["rust", { diags: lateWarning(), publishedAt: Date.now() }],
					]),
			);
			const deps = turnDeps(env, runtime, cacheManager, {
				sessionId: "session-a",
				getFlag: (name: string) => name === "lens-guard",
			});
			await handleTurnEnd(deps);
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);

			// A blocker with a warning beside it: the advisory part carries the
			// warning, and the pair is kept once that part is delivered.
			markOwnPair(env, cacheManager, file);
			const errorAt = Date.now() - 1000;
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([
						[
							"rust",
							{
								diags: [...lateError(), ...lateWarning()],
								publishedAt: errorAt,
							},
						],
					]),
			);
			runtime.beginTurn();
			await handleTurnEnd(deps);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
			for (let turn = 0; turn < MAX_LATE_AUX_REARMS + 1; turn += 1) {
				runtime.beginTurn();
				await handleTurnEnd(deps);
			}
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				true,
			);
		} finally {
			env.cleanup();
		}
	});

	/** This turn end's row of `phase`, read back from the phase ring. */
	function phaseRow(phase: string): Record<string, unknown> | undefined {
		return getRecentLoggedPhases().find((entry) => entry.phase === phase)
			?.metadata;
	}

	// Recurrence (6249 F1, F4): a kept pair re-sent its late-primary advisory
	// on every newer republish of the same answer (rust-analyzer republishes
	// on every flycheck), up to the re-arm ceiling, and each turn counted it
	// as a scanner still owing an answer. Base sent the advisory once.
	it("a delivered late primary answer is not sent again on a republish or a quiet turn (#6206 Y_-dup)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-delivered-dup-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markOwnPair(env, cacheManager, file);
			let publishedAt = Date.now() - 1000;
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([
						[
							"rust",
							{ diags: [...lateError(), ...lateWarning()], publishedAt },
						],
					]),
			);
			const deps = turnDeps(env, runtime, cacheManager, {
				sessionId: "session-a",
				getFlag: (name: string) => name === "lens-guard",
			});
			const advisories: boolean[] = [];
			const rows: Array<Record<string, unknown> | undefined> = [];
			const holdRows: Array<Record<string, unknown> | undefined> = [];
			// Turn 0 delivers; turns 1 and 2 see a newer republish of the same
			// answer; turn 3 sees no new publication at all.
			for (let turn = 0; turn < 4; turn += 1) {
				if (turn > 0) {
					if (turn < 3) publishedAt = Date.now() + turn;
					runtime.beginTurn();
					cacheManager.addModifiedRange(
						file,
						{ start: 1, end: 1 },
						false,
						env.tmpDir,
						"session-a",
					);
				}
				cacheManager.writeCache?.(
					"turn-end-findings",
					{ content: "" },
					env.tmpDir,
				);
				_setRecentPhasesForTest([]);
				await handleTurnEnd(deps);
				const content =
					cacheManager.readCache<{ content?: string }>(
						"turn-end-findings",
						env.tmpDir,
					)?.data?.content ?? "";
				advisories.push(content.includes("unused variable"));
				rows.push(phaseRow("late_auxiliary_findings"));
				holdRows.push(phaseRow("late_auxiliary_holds"));
			}
			expect(advisories).toEqual([true, false, false, false]);
			// Turn 0's part carried the warning beside the blocker; its
			// delivery kept the pair.
			expect(holdRows[0]).toMatchObject({ kept: 1 });
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
			// Kept, never a scanner still scanning.
			for (const row of rows.slice(1)) {
				expect(row).toMatchObject({ kept: 1, rearmed: 0, stuckPairs: [] });
			}
		} finally {
			env.cleanup();
		}
	});

	// Recurrence (6249 F3, mutations D and E): each consumer reads a kept
	// pair's watermark, not its mark. An answer already delivered and then
	// cleared (a fresh clean run cleared the row) must not be recorded again
	// when the same publication is read once more.
	it("a delivered answer read again after its row was cleared records nothing (#6206 Y_ watermark)", async () => {
		const { env, runtime, cacheManager, file } = setupGateEnv(
			"pi-lens-late-primary-delivered-cleared-",
		);
		try {
			runtime.setTelemetryIdentity({ sessionId: "session-a" });
			runtime.beginTurn();
			markOwnPair(env, cacheManager, file);
			const errorAt = Date.now() - 1000;
			readCachedDiagnosticsForServers.mockImplementation(
				async () =>
					new Map([["rust", { diags: lateError(), publishedAt: errorAt }]]),
			);
			const deps = turnDeps(env, runtime, cacheManager, {
				sessionId: "session-a",
				getFlag: (name: string) => name === "lens-guard",
			});
			await handleTurnEnd(deps);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file)?.length ?? 0,
			).toBe(1);
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
			runtime.blockers.clearInlineBlockers(file);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
			// The commit gate's absorb reads the same publication.
			const absorbed = await absorbLatePrimaryBlockers(runtime, env.tmpDir);
			expect(absorbed.recorded).toBe(0);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
			// And so does the next turn end's drain.
			runtime.beginTurn();
			await handleTurnEnd(deps);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics?.(file),
			).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	/**
	 * #6471 (PR #6489 F6): a partial answer retires no blocker, so the pair is
	 * the only thing that can release it later. Recurrence: the pair left at
	 * its re-arm bound while its server's error stayed recorded, and a fixed
	 * error blocked the commit after the check ended.
	 */
	describe("a primary pair past its bound keeps a recorded blocker's release (#6471)", () => {
		const SESSION = "session-a";
		type Read =
			| { diags: unknown[]; publishedAt?: number; progressActive?: boolean }
			| "gone"
			| "fail";

		async function held(prefix: string) {
			const gate = setupGateEnv(prefix);
			const { env, runtime, cacheManager, file } = gate;
			runtime.setTelemetryIdentity({ sessionId: SESSION });
			runtime.beginTurn();
			let read: Read = { diags: lateError(), publishedAt: Date.now() - 1000 };
			readCachedDiagnosticsForServers.mockImplementation(async () => {
				if (read === "fail") throw new Error("pipe closed");
				return read === "gone" ? new Map() : new Map([["rust", read]]);
			});
			const messages: string[] = [];
			const turnEnd = async () => {
				runtime.beginTurn();
				cacheManager.addModifiedRange(
					file,
					{ start: 1, end: 1 },
					false,
					env.tmpDir,
					SESSION,
				);
				await handleTurnEnd(
					turnDeps(env, runtime, cacheManager, {
						sessionId: SESSION,
						getFlag: (name: string) => name === "lens-guard",
					}),
				);
				messages.push(
					cacheManager.readCache<{ content: string }>(
						"turn-end-findings",
						env.tmpDir,
					)?.data?.content ?? "",
				);
			};
			const pastBound = async () => {
				for (let turn = 0; turn <= MAX_LATE_AUX_REARMS; turn += 1)
					await turnEnd();
			};
			const commitBlocked = async () =>
				(
					(await runHandlerExpectingNoThrow(() =>
						handleToolCall({
							event: {
								toolName: "bash",
								input: { command: "git commit -m probe" },
							},
							ctx: { signal: new AbortController().signal, cwd: env.tmpDir },
							lensEnabled: true,
							getFlag: (name: string) => name === "lens-guard",
							dbg: () => {},
							runtime,
							cacheManager,
							sessionId: SESSION,
							ensureLSPConfigInitialized: async () => {},
							updateLspStatus: () => {},
						} as any),
					)) as any
				)?.block === true;
			const answer = (next: Read) => {
				read = next;
			};
			const checking = (diags: unknown[] = lateWarning()) =>
				answer({ diags, publishedAt: Date.now(), progressActive: true });
			const pairs = () => pairStore.peekLatePrimaryPairsToSettle();
			const blockers = () =>
				runtime.blockers.getInlineBlockerDiagnostics(file)?.length ?? 0;
			/** A marked pair whose error is recorded as this session's blocker. */
			const recordError = async () => {
				markOwnPair(env, cacheManager, file);
				expect(await commitBlocked()).toBe(true);
				expect(blockers()).toBe(1);
			};
			return {
				...gate,
				answer,
				checking,
				turnEnd,
				pastBound,
				commitBlocked,
				pairs,
				blockers,
				recordError,
				messages,
			};
		}

		/** The gap records and the queued missing-answer line. */
		const missingAnswer = (runtime: any) => [
			getDegradationSummary().find(
				(group) => group.kind === "lsp-scanner-coverage-gap",
			)?.count ?? 0,
			takeAgentNudge(runtime.sessionScope)?.messages[0]?.content,
		];

		// Recurrence (CodeRabbit, runtime-turn.ts): only the ceiling recorded a
		// gap, so a primary that left by its TTL with no answer left no record.
		it.each([
			["with no answer records the gap and queues the line", false],
			["after a told finding records none", true],
		])("a primary pair that leaves by the TTL %s", async (_name, tells) => {
			const t = await held("pi-lens-f6-ttl-gap-");
			resetDegradationLedger();
			try {
				vi.stubEnv("PI_LENS_LATE_AUX_REARM_TTL_MS", "1000");
				markOwnPair(t.env, t.cacheManager, t.file);
				if (tells) t.checking();
				else t.answer({ diags: [], publishedAt: 0 });
				await t.turnEnd();
				expect(t.pairs()).toHaveLength(0);
				const [gaps, line] = missingAnswer(t.runtime);
				expect(gaps).toBe(tells ? 0 : 1);
				if (tells) expect(line).toBeUndefined();
				else expect(line).toContain("No current answer from rust");
			} finally {
				vi.unstubAllEnvs();
				resetDegradationLedger();
				t.env.cleanup();
			}
		});

		it("an auxiliary pair that leaves by the TTL records no gap", async () => {
			const t = await held("pi-lens-f6-ttl-aux-");
			resetDegradationLedger();
			try {
				vi.stubEnv("PI_LENS_LATE_AUX_REARM_TTL_MS", "1000");
				markOwnPair(t.env, t.cacheManager, t.file);
				consumeSettledPendingPair(t.pairs()[0]!);
				markPendingAuxiliaryCoverage(t.file, ["rust"], Date.now() - 5000);
				t.answer({ diags: [] });
				await t.turnEnd();
				expect(pairStore.hasPendingAuxiliaryCoverage(t.file, "rust")).toBe(
					false,
				);
				expect(missingAnswer(t.runtime)).toEqual([0, undefined]);
			} finally {
				vi.unstubAllEnvs();
				resetDegradationLedger();
				t.env.cleanup();
			}
		});

		const told = (messages: string[]) =>
			messages.filter((m) => m.includes("unused variable")).length;

		it("releases the commit gate once a check that outlasted the bound ends", async () => {
			const t = await held("pi-lens-f6-release-");
			try {
				await t.recordError();
				t.checking();
				await t.pastBound();
				const warning = {
					diags: lateWarning(),
					publishedAt: Date.now(),
				};
				t.answer(warning);
				await t.turnEnd();
				expect(await t.commitBlocked()).toBe(false);
			} finally {
				t.env.cleanup();
			}
		});

		it.each(["the re-arm count", "the TTL"])(
			"past %s with a recorded blocker, a partial read tells once, keeps the pair and retires nothing",
			async (bound) => {
				const t = await held("pi-lens-f6-partial-");
				try {
					await t.recordError();
					if (bound === "the TTL")
						vi.stubEnv("PI_LENS_LATE_AUX_REARM_TTL_MS", "0");
					t.checking();
					await t.pastBound();
					expect(t.pairs()).toHaveLength(1);
					expect(t.blockers()).toBe(1);
					expect(told(t.messages)).toBe(1);
					expect(await t.commitBlocked()).toBe(true);
				} finally {
					vi.unstubAllEnvs();
					t.env.cleanup();
				}
			},
		);

		it("past the bound with no recorded blocker, a partial read tells and the pair leaves", async () => {
			const t = await held("pi-lens-f6-unblocked-");
			try {
				markOwnPair(t.env, t.cacheManager, t.file);
				t.checking();
				await t.pastBound();
				expect(t.pairs()).toHaveLength(0);
				expect(told(t.messages)).toBe(1);
			} finally {
				t.env.cleanup();
			}
		});

		it("a complete read without the error retires the blocker", async () => {
			const t = await held("pi-lens-f6-fixed-");
			try {
				await t.recordError();
				t.checking();
				await t.pastBound();
				t.answer({ diags: [], publishedAt: Date.now() });
				await t.turnEnd();
				expect(t.blockers()).toBe(0);
				expect(await t.commitBlocked()).toBe(false);
			} finally {
				t.env.cleanup();
			}
		});

		it("a complete read with the error still there keeps the blocker and the pair", async () => {
			const t = await held("pi-lens-f6-still-");
			try {
				await t.recordError();
				t.checking();
				await t.pastBound();
				t.answer({ diags: lateError(), publishedAt: Date.now() });
				await t.turnEnd();
				await t.turnEnd();
				expect(t.blockers()).toBe(1);
				expect(t.pairs()).toHaveLength(1);
			} finally {
				t.env.cleanup();
			}
		});

		it.each([
			["nothing newer", { diags: [], publishedAt: 0 } as const],
			["a failed probe", "fail" as const],
		])(
			"past the bound, %s keeps the pair, retires nothing and reports no missing answer",
			async (_name, read) => {
				const t = await held("pi-lens-f6-nothing-");
				_setRecentPhasesForTest([]);
				resetDegradationLedger();
				try {
					await t.recordError();
					t.answer(read as Read);
					await t.pastBound();
					expect(t.pairs()).toHaveLength(1);
					expect(t.blockers()).toBe(1);
					const row = phaseRow("late_auxiliary_findings");
					expect(row?.expired).toBe(0);
					expect(row?.ceilingExhausted).toBe(0);
					expect(missingAnswer(t.runtime)).toEqual([0, undefined]);
				} finally {
					t.env.cleanup();
				}
			},
		);

		it("a gone client drops the held pair", async () => {
			const t = await held("pi-lens-f6-gone-");
			try {
				await t.recordError();
				t.checking();
				await t.pastBound();
				t.answer("gone");
				await t.turnEnd();
				expect(t.pairs()).toHaveLength(0);
			} finally {
				t.env.cleanup();
			}
		});

		it("another server's blocker on the file does not hold the pair", async () => {
			const t = await held("pi-lens-f6-other-server-");
			try {
				recordLateAnswerBlockers(
					t.runtime,
					t.file,
					"other-server",
					convertLspDiagnostics(lateError() as any, t.file),
					Date.now(),
					Buffer.from(DIRTY),
					SESSION,
				);
				markOwnPair(t.env, t.cacheManager, t.file);
				t.checking();
				await t.pastBound();
				expect(t.blockers()).toBe(1);
				expect(t.pairs()).toHaveLength(0);
			} finally {
				t.env.cleanup();
			}
		});

		it("another session's blocker does not hold the pair", async () => {
			const t = await held("pi-lens-f6-other-session-");
			try {
				recordLateAnswerBlockers(
					t.runtime,
					t.file,
					"rust",
					convertLspDiagnostics(lateError() as any, t.file),
					Date.now(),
					Buffer.from(DIRTY),
					"session-b",
				);
				markOwnPair(t.env, t.cacheManager, t.file);
				t.checking();
				await t.pastBound();
				expect(t.blockers()).toBe(1);
				expect(t.pairs()).toHaveLength(0);
			} finally {
				t.env.cleanup();
			}
		});

		// Recurrence: a held pair charged like a waiting one reopens its TTL
		// window, so the next partial read is no longer the last one and its new
		// finding is not told.
		it("a held pair past its TTL tells the next new finding of a partial read", async () => {
			const t = await held("pi-lens-f6-ttl-window-");
			try {
				await t.recordError();
				vi.stubEnv("PI_LENS_LATE_AUX_REARM_TTL_MS", "1000");
				t.checking();
				await t.turnEnd();
				t.checking(
					lateWarning().map((d) => ({ ...d, message: "second finding" })),
				);
				await t.turnEnd();
				expect(t.messages.at(-1)).toContain("second finding");
			} finally {
				vi.unstubAllEnvs();
				t.env.cleanup();
			}
		});

		it("a blocker on another file does not hold the pair", async () => {
			const t = await held("pi-lens-f6-other-file-");
			try {
				fs.writeFileSync(path.join(t.env.tmpDir, "other.rs"), DIRTY);
				recordLateAnswerBlockers(
					t.runtime,
					path.join(t.env.tmpDir, "other.rs"),
					"rust",
					convertLspDiagnostics(
						lateError() as any,
						path.join(t.env.tmpDir, "other.rs"),
					),
					Date.now(),
					Buffer.from(DIRTY),
					SESSION,
				);
				markOwnPair(t.env, t.cacheManager, t.file);
				t.checking();
				await t.pastBound();
				expect(t.pairs()).toHaveLength(0);
			} finally {
				t.env.cleanup();
			}
		});

		// An answer with nothing on a line names no finding, so it concludes
		// nothing. The pair stays either way: a complete answer may be replaced
		// by one that has a line (#6094).
		it.each([
			["partial", true],
			["complete", false],
		])(
			"a %s answer with no finding on a line, past the bound, keeps the pair",
			async (_name, progressActive) => {
				const t = await held("pi-lens-f6-lineless-");
				try {
					await t.recordError();
					t.answer({ diags: [], publishedAt: 0 });
					await t.pastBound();
					t.answer({
						diags: [{ severity: 2, message: "no line" }],
						publishedAt: Date.now(),
						progressActive,
					});
					await t.turnEnd();
					expect(t.blockers()).toBe(1);
					expect(t.pairs()).toHaveLength(1);
				} finally {
					t.env.cleanup();
				}
			},
		);

		it("a blocker recorded while the drain's probe runs holds the pair", async () => {
			const t = await held("pi-lens-f6-during-probe-");
			try {
				markOwnPair(t.env, t.cacheManager, t.file);
				t.answer({ diags: [], publishedAt: 0 });
				for (let turn = 0; turn < MAX_LATE_AUX_REARMS; turn += 1)
					await t.turnEnd();
				// The turn end's absorb reads first; the drain's own read is the second.
				let reads = 0;
				readCachedDiagnosticsForServers.mockImplementation(async () => {
					reads += 1;
					if (reads === 2)
						recordLateAnswerBlockers(
							t.runtime,
							t.file,
							"rust",
							convertLspDiagnostics(lateError() as any, t.file),
							Date.now(),
							Buffer.from(DIRTY),
							SESSION,
						);
					return new Map([["rust", { diags: [], publishedAt: 0 }]]);
				});
				await t.turnEnd();
				await t.turnEnd();
				expect(t.blockers()).toBe(1);
				expect(t.pairs()).toHaveLength(1);
			} finally {
				t.env.cleanup();
			}
		});

		it("an auxiliary pair still leaves at its bound beside a recorded blocker", async () => {
			const t = await held("pi-lens-f6-aux-");
			try {
				await t.recordError();
				consumeSettledPendingPair(t.pairs()[0]!);
				markPendingAuxiliaryCoverage(
					t.file,
					["rust"],
					Date.now() - 5000,
					undefined,
					undefined,
					undefined,
					undefined,
					SESSION,
				);
				t.answer({ diags: [], publishedAt: 0 });
				await t.pastBound();
				expect(t.blockers()).toBe(1);
				expect(
					pairStore.hasPendingAuxiliaryCoverage(t.file, "rust", SESSION),
				).toBe(false);
			} finally {
				t.env.cleanup();
			}
		});

		it("a held pair's part that the turn-end cap cuts is kept and told later", async () => {
			const t = await held("pi-lens-f6-cut-");
			try {
				await t.recordError();
				t.answer({ diags: [], publishedAt: 0 });
				await t.pastBound();
				const filler = path.join(t.env.tmpDir, "filler.rs");
				fs.writeFileSync(filler, DIRTY);
				const past = new Date(Date.now() - 10_000);
				fs.utimesSync(filler, past, past);
				const long = lateWarning().map((d) => ({
					...d,
					message: "y".repeat(20_000),
				}));
				// The drain reads in store order, so the long part comes first.
				const [kept] = drainPendingAuxiliaryCoverage();
				markPendingAuxiliaryCoverage(filler, ["scan"], Date.now() - 5000);
				pairStore.settleDrainedPendingPair(kept!, {
					drainSessionId: SESSION,
					holdsRecordedBlocker: () => true,
				});
				const warning = {
					diags: lateWarning(),
					publishedAt: Date.now(),
					progressActive: true,
				};
				readCachedDiagnosticsForServers.mockImplementation(
					async (filePath: string) =>
						new Map<string, unknown>(
							filePath === filler
								? [["scan", { diags: long, publishedAt: Date.now() }]]
								: [["rust", warning]],
						),
				);
				await t.turnEnd();
				expect(told(t.messages.slice(-1))).toBe(0);
				expect(t.pairs()).toHaveLength(1);
				// The filler's own cut part is held too; drop it so ours fits.
				pairStore.clearPendingAuxiliaryCoverage(filler, "scan");
				await t.turnEnd();
				expect(told(t.messages.slice(-1))).toBe(1);
				expect(t.pairs()).toHaveLength(1);
			} finally {
				t.env.cleanup();
			}
		});
	});
});

// Recurrence (#6417): an edit records its error as `runnerId: "lsp"`, and the
// late path retired by `runnerId: <server id>`, so a fix whose clean answer came
// late stayed recorded: the commit gate blocked and turn end replayed it.
// The #6417 cells run a simulated server in this process, on a faked clock
// from the first late edit on: each late answer waits seconds by design.
/** What the server says of a text holding `when`, `atMs` after it arrives. A
 *  message that starts with `WARN` is a warning, any other an error. */
interface ReplayStep {
	when: string;
	atMs: number;
	messages: string[];
	/** The code of every message; "1" by default. */
	code?: number;
	/** The one 0-based span every message is at; else message N is on line N. */
	at?: { line: number; endLine: number };
	/** A second publication for the same text, after a progress that begins
	 *  with the title `notice`. */
	then?: { atMs: number; messages: string[]; notice?: string };
	/** What tsserver's sync command says, when it differs from the publish.
	 *  `asVtsls`: `null`, as vtsls 0.3.0 replies to every ask. */
	sync?: {
		messages?: string[];
		refused?: boolean;
		atMs?: number;
		asVtsls?: boolean;
	};
}

/**
 * A one-document server that plays `steps`. With `syncCommand` it also answers
 * tsserver's sync command, right after the step publishes, or at `sync.atMs`.
 * After it, not at the same time: of two timers for one moment a stall can end
 * the sync's first, and then an edit is over before its publication arrives. The
 * next edit reads that one as its own answer (#6549).
 */
function simReplayServer(
	steps: ReplayStep[],
	{
		versionless,
		syncCommand,
		source = "sim",
	}: { versionless: boolean; syncCommand: boolean; source?: string },
) {
	let open: { text: string; at: number; published: Promise<void> } | undefined;
	const stepFor = (text: string) =>
		steps.find((step) => text.includes(step.when));
	const onText = (peer: Peer, uri: string, text: string, version: number) => {
		let published = () => {};
		open = {
			text,
			at: Date.now(),
			published: new Promise((resolve) => (published = resolve)),
		};
		const step = stepFor(text);
		if (!step) return;
		const publish = (messages: string[]) =>
			void peer.sendNotification("textDocument/publishDiagnostics", {
				uri,
				...(!versionless && { version }),
				diagnostics: messages.map((message, row) => ({
					severity: message.startsWith("WARN") ? 2 : 1,
					source,
					code: step.code ?? "1",
					message,
					range: {
						start: { line: step.at?.line ?? row, character: 0 },
						end: { line: step.at?.endLine ?? row, character: 1 },
					},
				})),
			});
		const answers: NonNullable<ReplayStep["then"]>[] = [step];
		if (step.then) answers.push(step.then);
		for (const { atMs, messages, notice } of answers)
			setTimeout(() => {
				if (notice !== undefined)
					void peer.sendNotification("$/progress", {
						token: 1,
						value: { kind: "begin", title: notice },
					});
				publish(messages);
				published();
			}, atMs);
	};
	const onCommand = async (sub: string) => {
		if (!open || sub === "projectInfo") throw new Error("No Project.");
		const said = stepFor(open.text);
		const asVtsls = said?.sync?.asVtsls === true;
		const step =
			asVtsls || sub === "semanticDiagnosticsSync" ? said : undefined;
		if (step && step.sync?.atMs === undefined) await open.published;
		const waitMs = step?.sync?.atMs ? open.at + step.sync.atMs - Date.now() : 0;
		if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
		if (asVtsls) return null;
		const messages = step?.sync?.messages ?? step?.messages ?? [];
		return {
			success: step?.sync?.refused !== true,
			body: messages.map((message) => ({
				message,
				category: message.startsWith("WARN") ? "warning" : "error",
				code: 1,
				startLocation: { line: 1, offset: 1 },
				endLocation: { line: 1, offset: 2 },
			})),
		};
	};
	return simSpawn(onText, { ...(syncCommand && { onCommand }) });
}

describe("a late answer settles the error an edit recorded (#6417)", () => {
	const BROKEN = "export const a: number = 'x';\n";
	const FIXED = "export const a: number = 2;\n";
	/** Past the edit's LSP wait, so the answer is late. */
	const LATE_MS = 4500;
	let env: ReturnType<typeof setupTestEnvironment>;
	let service: LSPService;
	let runtime: RuntimeCoordinator;
	let cacheManager: CacheManager;
	let file: string;
	/** The running simulated servers, to end them with the test. */
	let servers: ReturnType<typeof simReplayServer>[] = [];
	/** `push-only` only publishes; a server under any other id can be asked. */
	let serverId: string;
	let offersCommand: boolean;
	/** Run the edit without delta marks, for #6534's unconfirmed-warning cells. */
	let noDelta: boolean;

	beforeEach(() => {
		serverId = "typescript";
		offersCommand = true;
		noDelta = false;
		_setServersForFileForTests(getServersForFileWithConfig);
		env = setupTestEnvironment("pi-lens-6417-");
		service = new LSPService();
		installLspService(service);
		resetPendingAuxiliaryCoverage();
		runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "s6417" });
		runtime.beginTurn();
		cacheManager = new CacheManager(false);
		file = path.join(env.tmpDir, "main.ts");
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await clocked(service.shutdown());
		for (const sim of servers) sim.dispose();
		servers = [];
		vi.useRealTimers();
		resetPendingAuxiliaryCoverage();
		resetLateDelta();
		env.cleanup();
	});

	/**
	 * What the server publishes for a document holding `when`, and what its sync
	 * command says of it (the same by default). A server with no version has that
	 * command, as typescript-language-server does, unless it is `push-only`.
	 */
	function serve(steps: ReplayStep[], versionless = false, source?: string) {
		const sim = simReplayServer(steps, {
			versionless,
			...(source && { source }),
			syncCommand: versionless && offersCommand && serverId !== "push-only",
		});
		servers.push(sim);
		const server = {
			id: serverId,
			name: "fake-" + serverId,
			extensions: [".ts"],
			idleEviction: "resident" as const,
			root: async () => env.tmpDir,
			spawn: sim.spawn,
		};
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".ts") ? [server] : [],
		);
	}

	// `performance` stays real: the faked one restarts at zero, before every
	// stamp the edits so far have taken.
	const fakeClock = () =>
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

	/** A step that may wait, on the faked clock once a server is simulated. */
	const clocked = <T>(step: Promise<T>): Promise<T> =>
		vi.isFakeTimers() ? onFakedClock(step) : step;

	async function edit(content: string, changed?: number[]): Promise<string> {
		// The faked clock runs ahead of the disk: give the write its time, past
		// what the freshness gate forgives, as a real write leaves it.
		if (vi.isFakeTimers())
			await vi.advanceTimersByTimeAsync(MTIME_DRIFT_TOLERANCE_MS + 10);
		fs.writeFileSync(file, content);
		if (vi.isFakeTimers()) fs.utimesSync(file, new Date(), new Date());
		// A write names the whole file; an edit names `changed` (1-based).
		const lines = content.split("\n");
		const returned = await clocked(
			handleToolResult({
				event: {
					toolName: changed ? "edit" : "write",
					input: { path: file, content },
					content: [{ type: "text", text: "ok" }],
					...(changed && {
						details: {
							diff: changed.map((n) => `+  ${n} ${lines[n - 1]}`).join("\n"),
						},
					}),
				},
				getFlag: (name: string) =>
					name === "lens-guard" || (noDelta && name === "no-delta"),
				dbg: () => {},
				runtime,
				cacheManager,
				biomeClient: {
					isSupportedFile: () => false,
					ensureAvailable: async () => false,
				},
				ruffClient: {
					isPythonFile: () => false,
					ensureAvailable: async () => false,
				},
				resetLSPService: () => {},
				agentBehaviorRecord: () => [],
				formatBehaviorWarnings: () => "",
			} as any),
		);
		return JSON.stringify(returned?.content ?? []);
	}

	const rows = () =>
		(runtime.blockers.getInlineBlockerDiagnostics(file) ?? []).map(
			(d) => d.runnerId + "/" + d.serverId + ": " + d.message,
		);

	async function turnEnd(): Promise<string> {
		await clocked(
			handleTurnEnd({
				ctxCwd: env.tmpDir,
				getFlag: (name: string) => name === "lens-guard",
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
						summary: "skipped",
					}),
				},
				deadCodeClients: [],
				depChecker: { ensureAvailable: async () => false },
				testRunnerClient: { getTestRunTarget: () => null },
				resetLSPService: () => {},
				resetFormatService: () => {},
			} as any),
		);
		return (
			cacheManager.readCache<{ content: string }>(
				"turn-end-findings",
				env.tmpDir,
			)?.data?.content ?? ""
		);
	}

	/** Through the real tool call, which also brings the stored record in step. */
	const commitBlocked = async (): Promise<boolean> => {
		const call = runHandlerExpectingNoThrow(() =>
			handleToolCall({
				event: {
					toolName: "bash",
					input: { command: "git commit -m probe" },
				},
				ctx: { signal: new AbortController().signal, cwd: env.tmpDir },
				lensEnabled: true,
				getFlag: (name: string) => name === "lens-guard",
				dbg: () => {},
				runtime,
				cacheManager,
				sessionId: "s6417",
				ensureLSPConfigInitialized: async () => {},
				updateLspStatus: () => {},
			} as any),
		);
		return ((await clocked(call)) as any)?.block === true;
	};

	/** A clean edit the server says nothing about, on a short wait. */
	async function warmPipeline() {
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "300");
		await edit("export const a: number = 1;\n");
		vi.unstubAllEnvs();
	}

	/** An in-time error, then a write whose answer lands after its wait. */
	async function errorThenLateAnswer(
		late: string[],
		versionless = false,
		more: Parameters<typeof serve>[0] = [],
		sync?: Parameters<typeof serve>[0][number]["sync"],
	) {
		serve(
			[
				{ when: "'x'", atMs: 50, messages: ["ERR-ONE"] },
				{ when: "= 2", atMs: LATE_MS, messages: late, ...(sync && { sync }) },
				...more,
			],
			versionless,
		);
		// Spawn before the first wait, so the first answer is in time under load.
		fs.writeFileSync(file, BROKEN);
		expect(await clocked(service.getClientForFile(file))).toBeDefined();
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "15000");
		expect(await edit(BROKEN)).toContain("ERR-ONE");
		vi.unstubAllEnvs();
		expect(rows()).toEqual([`lsp/${serverId}: ERR-ONE`]);
		// Faked from here, not before: the first edit loads the pipeline's
		// modules, which the clock cannot see and would run past.
		fakeClock();
		await edit(FIXED);
		// The answer is late: the row is carried and the pair owes it.
		expect(rows()).toEqual([`lsp/${serverId}: ERR-ONE`]);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
	}
	/** Until the client holds the answer the pair is still owed. */
	async function published() {
		const [pair] = peekPendingLatePrimaryCoverage();
		let publishedAt = 0;
		const read = async () => {
			const cached = await service.readCachedDiagnosticsForServers(
				file,
				new Set([serverId]),
			);
			const entry = cached.get(serverId);
			publishedAt = entry?.publishedAt ?? 0;
			// Held, and not proven to be about the latest text.
			if (entry?.unattributed === true) publishedAt = Date.now();
		};
		expect(
			await clocked(
				until(() => {
					void read();
					return publishedAt > pair!.markedAtMs;
				}, 15_000),
			),
		).toBe(true);
	}

	let latest: number | undefined;
	const cachedAnswer = async () =>
		(
			await service.readCachedDiagnosticsForServers(file, new Set([serverId]))
		).get(serverId);

	// Recurrence (#6734): the report read a primary's late error as holding the
	// commit after an on-time fix in the same turn.
	it("releases the commit in the same turn when a primary's late error is fixed on time", async () => {
		serve([
			{ when: "'x'", atMs: 50, messages: ["ERR-ONE"] },
			{ when: "'yy'", atMs: LATE_MS, messages: ["ERR-TWO"] },
			{ when: "= 2", atMs: 5, messages: [] },
		]);
		fs.writeFileSync(file, BROKEN);
		expect(await clocked(service.getClientForFile(file))).toBeDefined();
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "15000");
		expect(await edit(BROKEN)).toContain("ERR-ONE");
		vi.unstubAllEnvs();
		fakeClock();
		await edit("export const a: number = 'yy';\n");
		await published();
		expect(await commitBlocked()).toBe(true);
		expect(rows()).toEqual(["typescript/typescript: ERR-TWO"]);
		await edit(FIXED);
		expect(rows()).toEqual([]);
		expect(await commitBlocked()).toBe(false);
	}, 40_000);

	// Recurrence (#6634): Expert answered an edit during its engine's start with
	// an empty publish after 1 ms. It read confirmed clean, so nothing was owed
	// and the compile error never reached the agent.
	it("an edit while Expert starts: unconfirmed, and the late error is told once", async () => {
		serverId = "expert";
		offersCommand = false;
		serve(
			[
				{
					when: "'x'",
					atMs: 1,
					messages: [],
					then: {
						atMs: LATE_MS,
						messages: ["ERR-ONE"],
						notice: "Finding Completion Candidates",
					},
				},
			],
			true,
		);
		await warmPipeline();
		fakeClock();
		expect(await edit(BROKEN)).not.toContain("ERR-ONE");
		expect(rows()).toEqual([]);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		await published();
		expect(await turnEnd()).toContain("ERR-ONE");
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(0);
		expect((await settle()) ?? "").not.toContain("ERR-ONE");
	}, 40_000);

	// Recurrence (#4532, #6769 review F3): a missing install refused the commit
	// when the server said it late, and passed when it said it in time.
	it.each(["late", "in time, and again late"])(
		"a missing install the server names %s holds no commit and is no blocker (#4532)",
		async (when) => {
			const GAP =
				"Cannot find module 'node:crypto' or its corresponding types.";
			const inTime = when !== "late";
			serve(
				[
					{
						when: "'x'",
						atMs: inTime ? 50 : LATE_MS,
						messages: [GAP],
						code: 2307,
						...(inTime && { then: { atMs: LATE_MS, messages: [GAP] } }),
					},
				],
				false,
				"typescript",
			);
			expect(hasResolvableNodeModules(env.tmpDir)).toBe(false);
			await warmPipeline();
			if (inTime) vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "3000");
			else fakeClock();
			const told = await edit(BROKEN);
			expect(told.includes("node:crypto")).toBe(inTime);
			vi.unstubAllEnvs();
			if (inTime) {
				expect(await commitBlocked()).toBe(false);
				const first = (await cachedAnswer())!.publishedAt!;
				expect(
					await until(() => {
						void cachedAnswer().then((now) => (latest = now?.publishedAt));
						return (latest ?? 0) > first;
					}, 15_000),
				).toBe(true);
			} else await published();
			expect(await commitBlocked()).toBe(false);
			expect(rows()).toEqual([]);
			const text = await turnEnd();
			expect(text).not.toContain("STOP");
			// Told in time, so it is not said again, nor counted as a new note.
			if (inTime) expect(text).not.toContain("typescript on main.ts");
		},
		40_000,
	);

	it("fix, clean answer late: turn end drops it and says Resolved once", async () => {
		await errorThenLateAnswer([]);
		await published();
		const text = await turnEnd();
		expect(rows()).toEqual([]);
		expect(text).not.toContain("ERR-ONE");
		expect(text.match(/Resolved/g)).toHaveLength(1);
		expect(await commitBlocked()).toBe(false);
	}, 30_000);

	it("fix, clean answer late: the commit gate opens, in the stored record too", async () => {
		const stored = () =>
			cacheManager.readCache<{ hasBlockers?: boolean }>(
				"turn-end-findings",
				env.tmpDir,
			)?.data?.hasBlockers;
		await errorThenLateAnswer([]);
		await turnEnd();
		expect(stored()).toBe(true);
		await published();
		expect(await commitBlocked()).toBe(false);
		// A process started after this reads the record, not this session's map.
		expect(stored()).not.toBe(true);
		expect(rows()).toEqual([]);
		expect(await turnEnd()).not.toContain("ERR-ONE");
	}, 30_000);

	it("fix, clean answer late: settle drops it", async () => {
		await errorThenLateAnswer([]);
		await published();
		await settle();
		expect(rows()).toEqual([]);
		expect(await commitBlocked()).toBe(false);
	}, 30_000);

	it("late answer with the same error: the row stays and blocks", async () => {
		await errorThenLateAnswer(["ERR-ONE"]);
		await published();
		expect(await turnEnd()).toContain("ERR-ONE");
		expect(rows()).toEqual(["lsp/typescript: ERR-ONE"]);
		expect(await commitBlocked()).toBe(true);
	}, 30_000);

	it("late answer with a different error: only the new one stays", async () => {
		await errorThenLateAnswer(["ERR-TWO"]);
		await published();
		const text = await turnEnd();
		expect(text).toContain("ERR-TWO");
		expect(text).not.toContain("ERR-ONE");
		expect(rows()).toEqual(["typescript/typescript: ERR-TWO"]);
	}, 30_000);

	const settle = () =>
		clocked(
			collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "s6417",
				signal: new AbortController().signal,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: true,
				isDeliveryEnabled: () => true,
			}),
		);

	// Recurrence (#6534 review 1): the file broke again before the clean answer
	// for the fixed bytes landed, and that answer opened the commit gate. The
	// server names no version and cannot be asked.
	it("a clean answer about older bytes keeps the row of a file that broke again, for every reader", async () => {
		serverId = "push-only";
		await errorThenLateAnswer([], true, [
			{ when: "'yy'", atMs: 60_000, messages: ["ERR-TWO"] },
		]);
		await edit("export const a: number = 'yy';\n");
		await published();
		for (const read of [commitBlocked, turnEnd, settle]) {
			await read();
			expect(rows(), read.name).toEqual(["lsp/push-only: ERR-ONE"]);
			expect(await commitBlocked(), read.name).toBe(true);
			// The pair stays, so the answer about these bytes can still settle it.
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
		}
	}, 40_000);

	it.each(["typescript", "my-tsls", "push-only"])(
		"%s with no version: one late clean answer drops the row",
		async (id) => {
			serverId = id;
			await errorThenLateAnswer([], true);
			await published();
			expect(await commitBlocked()).toBe(false);
			expect(rows()).toEqual([]);
			// Its next publication for the same bytes may still bring an error.
			expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
		},
		30_000,
	);

	// Recurrence (#6534 review 2, F6): typescript-language-server publishes its
	// syntax verdict alone first, empty and with no version. Read as the answer,
	// it opened the commit gate on a type error the fix had left.
	it.each([
		["the commit gate", commitBlocked],
		["turn end", turnEnd],
		["settle", () => settle()],
	])(
		"the syntax verdict of a file that still has a type error, read by %s",
		async (_reader, read) => {
			await errorThenLateAnswer([], true, [], { messages: ["ERR-TYPE"] });
			await published();
			const text = String(await read());
			expect(text).not.toContain("Resolved");
			expect(rows()).toEqual(["typescript/typescript: ERR-TYPE"]);
			expect(await commitBlocked()).toBe(true);
		},
		30_000,
	);

	// #6162: a turn that edited nothing reads what is stored and sends nothing,
	// the proof request included. The unproven answer retires no row.
	it("a quiet turn asks for no proof, and the recorded error stays", async () => {
		await errorThenLateAnswer([], true, [], { refused: true });
		await published();
		const ask = vi.spyOn(service, "confirmCachedAnswer");
		cacheManager.clearTurnState(
			env.tmpDir,
			{ kind: "pi", id: runtime.telemetrySessionId },
			runtime.telemetrySessionId,
		);
		runtime.beginTurn();
		await turnEnd();
		expect(ask).not.toHaveBeenCalled();
		expect(rows()).toEqual(["lsp/typescript: ERR-ONE"]);
		expect(await commitBlocked()).toBe(true);
	}, 30_000);

	it("a sync ask the server refuses keeps the row, and the next reader asks again", async () => {
		await errorThenLateAnswer([], true, [], { refused: true });
		await published();
		const ask = vi.spyOn(service, "confirmCachedAnswer");
		resetDegradationLedger();
		expect(await commitBlocked()).toBe(true);
		expect(await commitBlocked()).toBe(true);
		expect(rows()).toEqual(["lsp/typescript: ERR-ONE"]);
		expect(ask).toHaveBeenCalledTimes(2);
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "late-answer-unconfirmed",
			),
		).toMatchObject([{ count: 1 }]);
		ask.mockRestore();
		vi.spyOn(service, "confirmCachedAnswer").mockResolvedValueOnce({
			diags: [],
			aboutHash: createHash("sha256").update(FIXED).digest("hex"),
		});
		expect(await commitBlocked()).toBe(false);
	}, 30_000);

	it("a finding the server did not confirm is still told, and drops nothing", async () => {
		const sync = { refused: true };
		await errorThenLateAnswer(["ERR-TWO"], true, [], sync);
		await published();
		expect(await commitBlocked()).toBe(true);
		expect(rows()).toEqual([
			"lsp/typescript: ERR-ONE",
			"typescript/typescript: ERR-TWO",
		]);
		await turnEnd();
		// Once it confirms, only the error that stands is left, and the read that
		// told it ends the asking.
		sync.refused = false;
		await turnEnd();
		expect(rows()).toEqual(["typescript/typescript: ERR-TWO"]);
		const ask = vi.spyOn(service, "confirmCachedAnswer");
		expect(await commitBlocked()).toBe(true);
		expect(ask).not.toHaveBeenCalled();
	}, 30_000);

	// Recurrence (#6534, CodeRabbit): telling the warning marked the answer as
	// read, so nobody asked again and the fixed error blocked until the next edit.
	it.each([
		["turn end", turnEnd],
		["settle", () => settle()],
	])(
		"a warning the server did not confirm, told by %s: told once, asked about again",
		async (_reader, read) => {
			noDelta = true;
			const sync = { refused: true };
			await errorThenLateAnswer(["WARN-ONE"], true, [], sync);
			await published();
			expect(await read()).toContain("WARN-ONE");
			expect(rows()).toEqual(["lsp/typescript: ERR-ONE"]);
			expect((await read()) ?? "").not.toContain("WARN-ONE");
			sync.refused = false;
			expect(await commitBlocked()).toBe(false);
			expect(rows()).toEqual([]);
			expect((await settle()) ?? "").not.toContain("WARN-ONE");
		},
		30_000,
	);

	// Recurrence (#6534, CodeRabbit): the reply about another text carried the
	// hash of the text sent before it, and retired the error still on disk.
	it.each([
		["is being written when the ask starts", "before"],
		["goes out during the ask", "during"],
		["goes out during the ask, and then the first text again", "and back"],
	])(
		"another text %s: its clean reply drops nothing",
		async (_case, when) => {
			await errorThenLateAnswer(
				[],
				true,
				[{ when: "= 3", atMs: 60_000, messages: [], sync: { atMs: 200 } }],
				{ messages: ["ERR-TYPE"] },
			);
			await published();
			const { client } = (await service.getWarmClientForFile(file))!;
			const send = (content: string) =>
				service.touchFile(file, content, {
					diagnostics: "none",
					clientScope: "primary",
					source: "lsp_sync",
				});
			const OTHER = "export const a: number = 3;\n";
			const request = client.executeReadOnlyCommand.bind(client);
			let sent: Promise<unknown> = Promise.resolve();
			if (when === "before") {
				const confirm = service.confirmCachedAnswer.bind(service);
				vi.spyOn(service, "confirmCachedAnswer").mockImplementationOnce(
					async (...args) => {
						const count = () => client.getPublicationCountsForPath!(file).sent;
						const before = count();
						const held = client.getSentContent!(file)?.hash;
						sent = send(OTHER);
						const giveUpAt = performance.now() + 5000;
						while (count() === before && performance.now() < giveUpAt)
							await Promise.resolve();
						// Counted, and being written: the held hash is still the old one.
						expect(count()).toBe(before + 1);
						expect(client.getSentContent!(file)?.hash).toBe(held);
						return confirm(...args);
					},
				);
			} else {
				// The ask has read what is held; its requests are not out yet.
				vi.spyOn(client, "executeReadOnlyCommand").mockImplementationOnce(
					(async (...args: Parameters<typeof request>) => {
						await send(OTHER);
						if (when === "and back")
							sent = new Promise((r) => setTimeout(r, 50)).then(() =>
								send(FIXED),
							);
						return request(...args);
					}) as never,
				);
			}
			expect(await commitBlocked()).toBe(true);
			await clocked(sent);
			expect(rows()).toEqual(["lsp/typescript: ERR-ONE"]);
			if (when !== "and back") return;
			// The next reader asks about the text on disk, and gets its error once the
			// server has checked that text again.
			await clocked(new Promise((r) => setTimeout(r, LATE_MS + 100)));
			expect(await commitBlocked()).toBe(true);
			expect(rows()).toEqual(["typescript/typescript: ERR-TYPE"]);
		},
		30_000,
	);

	// Recurrence (#6597): under any id but `typescript` the empty publication
	// was the answer, and dropped the row.
	it.each(["typescript", "my-tsls"])(
		"%s, too busy to confirm, keeps the row, inside the gate's second",
		async (id) => {
			serverId = id;
			await errorThenLateAnswer([], true, [], { atMs: 600_000 });
			await published();
			expect(LATE_CONFIRM_BUDGET_MS).toBeLessThan(
				HOOK_WALL_BUDGET_MS.agent_end,
			);
			// The ask takes ten minutes: waiting it out would read its clean answer.
			expect(await commitBlocked()).toBe(true);
			expect(rows()).toEqual([`lsp/${serverId}: ERR-ONE`]);
		},
		30_000,
	);

	/** How the last turn end counted the late answers it read. */
	const lastDrain = () =>
		getRecentLoggedPhases()
			.filter((entry) => entry.phase === "late_auxiliary_findings")
			.at(-1)?.metadata;
	const errorPublished = async () => {
		let held = 0;
		const read = async () => {
			const cached = await service.readCachedDiagnosticsForServers(
				file,
				new Set([serverId]),
			);
			held = cached.get(serverId)?.diags.length ?? 0;
		};
		expect(
			await clocked(
				until(() => {
					void read();
					return held > 0;
				}, 15_000),
			),
		).toBe(true);
	};

	// Recurrence (#6597): a typescript-language-server under a custom id. Its
	// empty publication before the error read as the clean answer at turn end.
	it.each(["typescript", "my-tsls"])(
		"%s: an empty publication before the error is not clean while the ask has no reply",
		async (id) => {
			serverId = id;
			serve(
				[
					{
						when: "'x'",
						atMs: 1300,
						messages: [],
						then: { atMs: 6000, messages: ["ERR-ONE"] },
						sync: { atMs: 600_000 },
					},
				],
				true,
			);
			await clocked(service.getClientForFile(file));
			await warmPipeline();
			fakeClock();
			expect(await edit(BROKEN)).not.toContain("clean ·");
			await published();
			const requests = vi.spyOn(
				(await service.getWarmClientForFile(file))!.client,
				"executeReadOnlyCommand",
			);
			expect(await turnEnd()).not.toContain("ERR");
			expect(lastDrain()).toMatchObject({ cleanConfirmed: 0, unconfirmed: 1 });
			expect(requests).not.toHaveBeenCalled();
			await errorPublished();
			// No edit since, so the settle at the end of the run is what tells it.
			expect(await settle()).toContain("ERR-ONE");
			expect(await commitBlocked()).toBe(true);
		},
		40_000,
	);

	// Recurrence (#6094): a read answer that left no mark was told as missing.
	it("settle marks an unconfirmed answer as read, and keeps the pair", async () => {
		serverId = "my-tsls";
		serve([{ when: "= 2", atMs: LATE_MS, messages: [] }], true);
		await clocked(service.getClientForFile(file));
		await warmPipeline();
		fakeClock();
		await edit(FIXED);
		await published();
		expect(await settle()).toBeUndefined();
		expect(peekPendingLatePrimaryCoverage()).toEqual([]);
		expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
	}, 30_000);

	// Recurrence (#6597): the file was broken before and still is. Its empty
	// early publication said "Resolved" and opened the commit gate.
	it.each(["typescript", "my-tsls"])(
		"%s: an empty publication before the error drops no recorded error",
		async (id) => {
			serverId = id;
			await errorThenLateAnswer([], true, [
				{
					when: "'yy'",
					atMs: 1300,
					messages: [],
					then: { atMs: 6000, messages: ["ERR-TWO"] },
					sync: { atMs: 600_000 },
				},
			]);
			await edit("export const a: number = 'yy';\n");
			await published();
			expect(await turnEnd()).not.toContain("Resolved");
			expect(rows()).toEqual([`lsp/${serverId}: ERR-ONE`]);
			expect(await commitBlocked()).toBe(true);
			await errorPublished();
			expect(await settle()).toContain("ERR-TWO");
			expect(await commitBlocked()).toBe(true);
		},
		40_000,
	);

	// Recurrence (#6534 review 2, F6): a typescript-language-server too old to
	// offer the command publishes its syntax verdict first all the same.
	it("the built-in server without the command: an empty publication drops no row", async () => {
		offersCommand = false;
		await errorThenLateAnswer([], true);
		await published();
		await turnEnd();
		expect(rows()).toEqual(["lsp/typescript: ERR-ONE"]);
		expect(await commitBlocked()).toBe(true);
	}, 30_000);

	// vtsls 0.3.0 offers the command and replies `null` to every ask, so its
	// publication is all there will be (#6597). The built-in id runs it through
	// `serverOverrides.typescript.command`.
	describe("a server that replied null to the ask", () => {
		const asVtsls = { asVtsls: true, atMs: 0 };

		it.each(["vtsls", "typescript"])(
			"%s: its late clean publication drops the row, and nobody asks again",
			async (id) => {
				serverId = id;
				await errorThenLateAnswer([], true, [], asVtsls);
				await published();
				const ask = vi.spyOn(service, "confirmCachedAnswer");
				await turnEnd();
				expect(rows()).toEqual([]);
				expect(lastDrain()).toMatchObject({ unconfirmed: 0 });
				expect(await commitBlocked()).toBe(false);
				expect(ask).not.toHaveBeenCalled();
			},
			30_000,
		);

		// Without the second look one commit of a fixed file is refused.
		it.each([
			["the commit gate", commitBlocked],
			["turn end", turnEnd],
			["settle", settle],
		])(
			"a first null, heard by %s, lets that same read take the publication",
			async (_reader, read) => {
				serverId = "vtsls";
				// Too slow for the touch to hear it, as while a project loads.
				const sync = { ...asVtsls, atMs: 600_000 };
				await errorThenLateAnswer([], true, [], sync);
				await published();
				sync.atMs = 0;
				const ask = vi.spyOn(service, "confirmCachedAnswer");
				await read();
				expect(rows()).toEqual([]);
				expect(ask).toHaveBeenCalledTimes(1);
			},
			30_000,
		);

		const confirmable = async () =>
			(
				await service.readCachedDiagnosticsForServers(file, new Set([serverId]))
			).get(serverId)?.confirmable === true;
		const askAgain = () =>
			clocked(service.confirmCachedAnswer(file, serverId, Date.now() + 1000));

		it("an ask with no reply keeps what the last reply showed, and a response replaces it", async () => {
			serverId = "vtsls";
			const sync: NonNullable<ReplayStep["sync"]> = { ...asVtsls };
			await errorThenLateAnswer([], true, [], sync);
			await published();
			expect(await confirmable()).toBe(false);
			sync.atMs = 600_000;
			expect(await askAgain()).toBeUndefined();
			expect(await confirmable()).toBe(false);
			sync.atMs = 0;
			sync.asVtsls = false;
			expect(await askAgain()).toMatchObject({ diags: [] });
			expect(await confirmable()).toBe(true);
		}, 30_000);

		it("a restarted server is asked anew", async () => {
			serverId = "vtsls";
			await errorThenLateAnswer([], true, [], asVtsls);
			await published();
			expect(await confirmable()).toBe(false);
			await clocked(service.restartPrimaryClientsUnder(env.tmpDir));
			expect(await clocked(service.getClientForFile(file))).toBeDefined();
			expect(await confirmable()).toBe(true);
		}, 30_000);
	});

	it("an answer that did not come yet costs no ask", async () => {
		await errorThenLateAnswer([], true);
		const ask = vi.spyOn(service, "confirmCachedAnswer");
		expect(await commitBlocked()).toBe(true);
		expect(ask).not.toHaveBeenCalled();
	}, 30_000);

	it("a file with no recorded row costs no ask", async () => {
		serve([{ when: "= 2", atMs: LATE_MS, messages: [] }], true);
		await clocked(service.getClientForFile(file));
		await warmPipeline();
		fakeClock();
		await edit(FIXED);
		await published();
		const ask = vi.spyOn(service, "confirmCachedAnswer");
		expect(await turnEnd()).not.toContain("ERR");
		expect(ask).not.toHaveBeenCalled();
	}, 30_000);

	// typescript-language-server publishes nothing for a clean edit after a clean
	// one, so the count of its answers never closes again.
	it("a clean edit the server stayed silent on does not keep the next fixed error", async () => {
		serve(
			[
				{ when: "'x'", atMs: 50, messages: ["ERR-ONE"] },
				{ when: "= 2", atMs: LATE_MS, messages: [] },
			],
			true,
		);
		await clocked(service.getClientForFile(file));
		await warmPipeline();
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "15000");
		expect(await edit(BROKEN)).toContain("ERR-ONE");
		vi.unstubAllEnvs();
		fakeClock();
		await edit(FIXED);
		expect(rows()).toEqual(["lsp/typescript: ERR-ONE"]);
		await published();
		expect(await commitBlocked()).toBe(false);
	}, 40_000);

	// #6549. Recurrence: the answer to one edit arrived in the wait of the next
	// one, and read as clean for a text the server had not judged.
	describe("an answer counts as clean only for the edit it belongs to", () => {
		const NEXT = "export const a: number = 'y';\n";
		/** The late clean answer lands `inMs` into the wait of the next edit. */
		async function lateCleanLandsInTheNextWait(errorAtMs: number, inMs = 300) {
			await errorThenLateAnswer([], true, [
				{ when: "'y'", atMs: errorAtMs, messages: ["ERR-TWO"] },
			]);
			const sentAt = (await clocked(service.getClientForFile(file)))!.client
				.getSentContent!(file)!.sentAtMs!;
			await vi.advanceTimersByTimeAsync(
				sentAt + LATE_MS - inMs - MTIME_DRIFT_TOLERANCE_MS - 10 - Date.now(),
			);
			return edit(NEXT);
		}

		it.each(["typescript", "push-only"])(
			"%s: the next edit is not clean, and the gate blocks on its error",
			async (id) => {
				serverId = id;
				const text = await lateCleanLandsInTheNextWait(6_000);
				expect(text).not.toContain("clean ·");
				expect(rows()).toEqual(["lsp/" + id + ": ERR-ONE"]);
				expect(await commitBlocked()).toBe(true);
				await clocked(new Promise((r) => setTimeout(r, 7_000)));
				const told = await turnEnd();
				expect(told).toContain("ERR-TWO");
				expect(await commitBlocked()).toBe(true);
			},
			40_000,
		);

		it("push-only: the edit's own answer in the same wait decides", async () => {
			serverId = "push-only";
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "3000");
			expect(await lateCleanLandsInTheNextWait(600)).toContain("ERR-TWO");
		}, 40_000);

		/** The verdict on `BROKEN` with `FIXED` sent `afterMs` behind it. The
		 *  touch of `BROKEN` goes on `sendTakesMs` after its text went out, as
		 *  when another server's send is slow. */
		async function overlapping(
			afterMs: number,
			syncAtMs: number,
			sendTakesMs = 0,
		) {
			serve(
				[
					{
						when: "'x'",
						atMs: 600_000,
						messages: ["ERR-ONE"],
						sync: { atMs: syncAtMs, messages: ["ERR-ONE"] },
					},
					{ when: "= 2", atMs: 50, messages: [] },
				],
				true,
			);
			const notify = (await service.getClientForFile(file))!.client.notify;
			fakeClock();
			const touch = (content: string) =>
				service.touchFile(file, content, {
					diagnostics: "document",
					collectDiagnostics: true,
					clientScope: "primary",
					source: "dispatch",
				});
			// Its first check, so neither touch below is a cold one.
			await clocked(touch("export const a: number = 2; // warm\n"));
			const open = notify.open;
			vi.spyOn(notify, "open").mockImplementation(async (...args) => {
				const sent = await open(...args);
				if (sendTakesMs && args[1] === BROKEN)
					await new Promise((r) => setTimeout(r, sendTakesMs));
				return sent;
			});
			const broken = touch(BROKEN);
			const fixed =
				afterMs === 0
					? touch(FIXED)
					: new Promise((r) => setTimeout(r, afterMs)).then(() => touch(FIXED));
			const [first] = await clocked(Promise.all([broken, fixed]));
			return first?.inconclusive === true
				? "unconfirmed"
				: first?.diags.map((d) => d.message);
		}

		it("the ask beside the wait takes no answer about a text sent with it", async () => {
			expect(await overlapping(0, 50)).toBe("unconfirmed");
		}, 40_000);

		it("the ask beside the wait takes no answer about a text sent before it", async () => {
			expect(await overlapping(100, 50, 300)).toBe("unconfirmed");
		}, 40_000);

		it("the ask at the end of the wait takes no answer about a later text", async () => {
			expect(await overlapping(500, 5_000)).toBe("unconfirmed");
		}, 40_000);

		it("the ask beside the wait answers for its own text", async () => {
			expect(await overlapping(500, 50)).toEqual(["ERR-ONE"]);
		}, 40_000);
	});

	it("one answer for two edits: the row stays, and the next edit drops it once the server was quiet", async () => {
		serverId = "push-only";
		await errorThenLateAnswer([], true, [
			{ when: "= 3", atMs: 600_000, messages: [] },
			{ when: "= 4", atMs: 50, messages: [] },
		]);
		await edit("export const a: number = 3;\n");
		await published();
		expect(await commitBlocked()).toBe(true);
		await vi.advanceTimersByTimeAsync(10_000);
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "15000");
		await edit("export const a: number = 4;\n");
		vi.unstubAllEnvs();
		expect(rows()).toEqual([]);
		expect(await commitBlocked()).toBe(false);
	}, 40_000);

	it("one answer for two edits of a server that can be asked: the row leaves", async () => {
		await errorThenLateAnswer([], true, [
			{ when: "= 3", atMs: 600_000, messages: [], sync: { atMs: LATE_MS } },
		]);
		// End this edit's wait before the older answer lands in it.
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "500");
		await edit("export const a: number = 3;\n");
		await published();
		let blocked = await commitBlocked();
		for (const by = Date.now() + 10_000; blocked && Date.now() < by;) {
			await vi.advanceTimersByTimeAsync(50);
			blocked = await commitBlocked();
		}
		expect(blocked).toBe(false);
		expect(rows()).toEqual([]);
	}, 40_000);

	it("a pair past its re-arm bound still drops the row on its answer", async () => {
		await errorThenLateAnswer([], true);
		for (let turn = 0; turn < MAX_LATE_AUX_REARMS + 1; turn += 1)
			await turnEnd();
		expect(rows()).toEqual(["lsp/typescript: ERR-ONE"]);
		expect(pairStore.peekLatePrimaryPairsToSettle()).toHaveLength(1);
		await published();
		expect(await turnEnd()).not.toContain("ERR-ONE");
		expect(rows()).toEqual([]);
	}, 40_000);

	const listed = async () => {
		const { createLensDiagnosticsTool } =
			await import("../../../tools/lens-diagnostics.js");
		const tool = createLensDiagnosticsTool(cacheManager, () => env.tmpDir);
		const result = await clocked(
			tool.execute(
				"t",
				{ mode: "all" },
				new AbortController().signal,
				() => {},
				{ cwd: env.tmpDir } as any,
			),
		);
		return JSON.stringify(result.content);
	};

	it("lens_diagnostics mode=all stops listing the error its answer dropped", async () => {
		await errorThenLateAnswer([], true);
		expect(await listed()).toContain("ERR-ONE");
		await published();
		await turnEnd();
		expect(await listed()).not.toContain("ERR-ONE");
	}, 30_000);

	// Recurrence (#6534, CodeRabbit): the answer that dropped the older ledger row
	// also replaced the widget rows a later scan had found.
	it.each([
		["the edit recorded", false],
		["a late answer recorded", true],
	])(
		"a scan's newer error stays listed when a clean answer drops a row %s",
		async (_case, lateRow) => {
			await errorThenLateAnswer([], true);
			let diags: unknown[] = [];
			let publishedAt = Date.now();
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () =>
					new Map([[serverId, { diags, publishedAt }]]),
			});
			// The gate only peeks at a service that is already built.
			getLSPService();
			const answer = async (next: unknown[]) => {
				diags = next;
				publishedAt += 1;
				return commitBlocked();
			};
			if (lateRow) {
				expect(await answer([])).toBe(false);
				const at = { line: 0, character: 0 };
				const range = { start: at, end: { line: 0, character: 1 } };
				expect(await answer([{ severity: 1, message: "ERR-TWO", range }])).toBe(
					true,
				);
				expect(rows()).toEqual(["typescript/typescript: ERR-TWO"]);
			}
			const scanned = {
				tool: "lsp",
				message: "ERR-SCAN",
				line: 1,
				severity: "error",
				semantic: "blocking",
				runnerId: "lsp",
				serverId,
			};
			const order = runtime.nextWriteOrderToken();
			expect(reconcileScanDiagnostics(file, [scanned], true, order)).toBe(true);
			expect(await answer([])).toBe(false);
			expect(await listed()).toContain("ERR-SCAN");
		},
		30_000,
	);

	// Recurrence (#6534, CodeRabbit): turn end read the file once for all its
	// pairs. Another writer broke it again while the first pair's resend was
	// awaited, and the second pair's clean answer dropped the row.
	it.each([
		["another program writes the file", BROKEN, true],
		["control: nobody writes it", FIXED, false],
	])(
		"during another pair's resend %s, then a clean answer at turn end",
		async (_case, content, blocked) => {
			await errorThenLateAnswer([], true);
			const [pair] = pairStore.peekLatePrimaryPairsToSettle();
			// The resend's pair is judged first.
			consumeSettledPendingPair(pair!);
			const mark = (id: string, role?: "primary") =>
				markPendingAuxiliaryCoverage(
					file,
					[id],
					pair!.markedAtMs,
					undefined,
					undefined,
					undefined,
					role,
					pair!.sessionId,
				);
			mark("ast-grep");
			mark(serverId, "primary");
			const entry = { diags: [], publishedAt: Date.now() + 1 };
			const resend = vi.fn(async () => {
				fs.writeFileSync(file, content);
				return true;
			});
			const aboutHash = createHash("sha256").update(FIXED).digest("hex");
			const read = vi.fn(async (_file: string, asked: ReadonlySet<string>) =>
				// The first read is the absorb's: too early for either answer.
				asked.has("ast-grep") && read.mock.calls.length > 1
					? new Map([
							["ast-grep", { ...entry, answerRecoveryOwed: true }],
							[serverId, { ...entry, aboutHash }],
						])
					: new Map(),
			);
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: read,
				recoverUnattributedAnswer: resend,
			});
			// The gate's absorb only peeks at a built service: build it, so the
			// absorb always makes the first read.
			getLSPService();
			await turnEnd();
			expect(resend).toHaveBeenCalledOnce();
			expect(rows()).toEqual(blocked ? ["lsp/typescript: ERR-ONE"] : []);
			expect(await commitBlocked()).toBe(blocked);
		},
		30_000,
	);

	it("a file deleted and created again: its late clean answer drops the row", async () => {
		await errorThenLateAnswer([], true, [
			{ when: "= 5", atMs: LATE_MS, messages: [] },
		]);
		await published();
		fs.rmSync(file);
		await clocked(
			service
				.getClientForFile(file)
				.then((served) => served?.client.closeDocument(file)),
		);
		await edit("export const a: number = 5;\n");
		await published();
		await turnEnd();
		expect(await commitBlocked()).toBe(false);
	}, 40_000);

	it("a server that went away keeps the row, and its replacement's clean verdict drops it", async () => {
		await errorThenLateAnswer([], true, [
			{ when: "= 5", atMs: 50, messages: [] },
		]);
		await clocked(service.shutdown());
		service = new LSPService();
		installLspService(service);
		expect(await commitBlocked()).toBe(true);
		await edit("export const a: number = 5;\n");
		expect(await commitBlocked()).toBe(false);
	}, 40_000);

	// Recurrence (#6534 review 1): only a primary's answer reached the blocker
	// record, so a helper server's fixed error blocked for good.
	describe.each([
		["the commit gate", commitBlocked],
		["turn end", turnEnd],
		["settle", settle],
	])("a helper server's late answer, read by %s", (_reader, read) => {
		const AUX = "ast-grep";
		async function answered(entry: Record<string, unknown>, silentReads = 0) {
			fs.writeFileSync(file, FIXED);
			const past = new Date(Date.now() - 60_000);
			fs.utimesSync(file, past, past);
			runtime.blockers.recordDeferredInlineBlockers(
				file,
				[
					{
						id: "aux",
						message: "AUX",
						filePath: file,
						line: 1,
						severity: "error",
						semantic: "blocking",
						tool: AUX,
						runnerId: "lsp",
						serverId: AUX,
					} as Diagnostic,
				],
				{
					recordedAtMs: Date.now() - 1_000,
					contentBaseline: {
						size: FIXED.length,
						sha256: createHash("sha256").update(FIXED).digest("hex"),
					},
				},
				"s6417",
			);
			markPendingAuxiliaryCoverage(
				file,
				[AUX],
				Date.now() - 500,
				undefined,
				undefined,
				undefined,
				undefined,
				"s6417",
			);
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () =>
					silentReads-- > 0
						? new Map()
						: new Map([
								[AUX, { diags: [], publishedAt: Date.now(), ...entry }],
							]),
			});
			// The gate only peeks at a service that is already built.
			getLSPService();
			// A turn with an edited file, so its end runs past the quiet exit.
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"s6417",
			);
			await read();
			return rows();
		}

		it("drops its fixed error", async () => {
			expect(await answered({})).toEqual([]);
			// The gate leaves the pair to turn end, which counts and consumes it.
			if (read === commitBlocked)
				expect(pairStore.peekLatePrimaryPairsToSettle(true)).toHaveLength(1);
			expect(await commitBlocked()).toBe(false);
		});

		it("drops its fixed error when only a warning is left", async () => {
			const warning = {
				severity: 2,
				message: "AUX-WARN",
				code: "no-eval",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
			};
			expect(await answered({ diags: [warning] })).toEqual([]);
		});

		// Turn end reads the server twice: the gate's absorb, then its drain.
		if (read === turnEnd)
			it("drops its fixed error when the answer lands between the two reads", async () => {
				expect(await answered({}, 1)).toEqual([]);
			});
		if (read === turnEnd)
			it("drops it on a warning-only answer that lands between the two reads", async () => {
				const range = {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				};
				expect(
					await answered(
						{
							diags: [
								{ severity: 2, message: "AUX-WARN", code: "no-eval", range },
							],
						},
						1,
					),
				).toEqual([]);
			});

		it.each([
			["it did not cover the file", { notCovered: true }],
			["its bytes are not known", { aboutHash: undefined }],
		])("keeps the row when %s", async (_case, entry) => {
			expect(await answered(entry)).toEqual(["lsp/ast-grep: AUX"]);
		});

		// Recurrence (#3897): the late error was recorded nowhere, so the old row
		// stayed in its place.
		it("replaces the row with the blocking error it still reports", async () => {
			const error = {
				severity: 1,
				message: "AUX-TWO",
				code: "no-eval",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
			};
			expect(await answered({ diags: [error] })).toEqual([
				"ast-grep/ast-grep: AUX-TWO",
			]);
		});
	});

	// Recurrence (#6734): a late blocker that joined a stale record was in
	// neither the replay nor the advisory of the turn that received it.
	describe("a late blocker on a file whose record is stale", () => {
		async function told(message: string, stale = true): Promise<string> {
			fs.writeFileSync(file, FIXED);
			const past = new Date(Date.now() - 60_000);
			fs.utimesSync(file, past, past);
			runtime.blockers.recordDeferredInlineBlockers(
				file,
				[
					{
						id: "ast-grep:no-eval:1",
						rule: "ast-grep:no-eval",
						message: "OLD-ERR",
						filePath: file,
						line: 1,
						column: 1,
						severity: "error",
						semantic: "blocking",
						tool: "ast-grep",
						runnerId: "lsp",
						serverId: "ast-grep",
					} as Diagnostic,
				],
				{ recordedAtMs: Date.now() - 1_000 },
				"s6417",
			);
			if (stale) runtime.blockers.markInlineBlockerStale(file);
			markPendingAuxiliaryCoverage(
				file,
				["ast-grep"],
				Date.now() - 500,
				undefined,
				undefined,
				undefined,
				undefined,
				"s6417",
			);
			let silentReads = 1;
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () =>
					silentReads-- > 0
						? new Map()
						: new Map([
								[
									"ast-grep",
									{
										diags: [
											{
												severity: 1,
												message,
												code: "no-eval",
												source: "ast-grep",
												range: {
													start: { line: 0, character: 0 },
													end: { line: 0, character: 1 },
												},
											},
										],
										publishedAt: Date.now(),
									},
								],
							]),
			});
			getLSPService();
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"s6417",
			);
			return await turnEnd();
		}

		it("names the new error in that turn's message", async () => {
			expect((await told("NEW-ERR")).split("NEW-ERR")).toHaveLength(2);
		});

		it("tells a new error on a live record once", async () => {
			const out = await told("NEW-ERR", false);
			expect(out.split("NEW-ERR")).toHaveLength(2);
		});

		it("tells an error the stale replay already names once", async () => {
			expect((await told("OLD-ERR")).split("OLD-ERR")).toHaveLength(2);
		});
	});

	describe("what a late clean answer must not retire", () => {
		const hash = (text: string) =>
			createHash("sha256").update(text).digest("hex");

		/** Rows recorded as an edit records them, then one late answer. */
		function retireAfter(
			recorded: Partial<Diagnostic>[],
			answer: {
				partial?: boolean;
				bytes?: string;
				markedAtMs?: number;
				aboutHash?: string | undefined;
				unread?: boolean;
			} = {},
		) {
			fs.writeFileSync(file, FIXED);
			runtime.blockers.recordDeferredInlineBlockers(
				file,
				recorded.map((row, index) => ({
					id: "row-" + index,
					message: "ROW-" + index,
					filePath: file,
					line: index + 1,
					severity: "error" as const,
					semantic: "blocking" as const,
					tool: "lsp",
					...row,
				})),
				{
					recordedAtMs: 1_000,
					contentBaseline: { size: FIXED.length, sha256: hash(FIXED) },
				},
			);
			// A path that is there and cannot be read as a file.
			if (answer.unread) {
				fs.rmSync(file);
				fs.mkdirSync(file);
			}
			if (!answer.unread) fs.writeFileSync(file, answer.bytes ?? FIXED);
			reconcileLateAnswer(
				runtime,
				{
					filePath: file,
					serverId: "typescript",
					role: "primary",
					markedAtMs: answer.markedAtMs ?? 2_000,
				},
				{
					kept: [],
					partial: answer.partial ?? false,
					aboutHash:
						"aboutHash" in answer
							? answer.aboutHash
							: hash(answer.bytes ?? FIXED),
				},
			);
			return rows();
		}
		const own = { runnerId: "lsp", serverId: "typescript" };

		it("drops the server's own row (control)", () => {
			expect(retireAfter([own])).toEqual([]);
		});

		it("keeps another server's row, a row with no server and another runner's", () => {
			expect(
				retireAfter([
					own,
					{ runnerId: "lsp", serverId: "opengrep" },
					{ runnerId: "lsp" },
					{ runnerId: "eslint", serverId: "typescript" },
				]),
			).toEqual([
				"lsp/opengrep: ROW-1",
				"lsp/undefined: ROW-2",
				"eslint/typescript: ROW-3",
			]);
		});

		it.each([
			["a partial answer", { partial: true }],
			["an answer about older bytes", { bytes: BROKEN }],
			["an answer older than the row", { markedAtMs: 999 }],
			[
				"an answer about other bytes than the disk holds",
				{ aboutHash: hash(BROKEN) },
			],
			["an answer whose bytes are not known", { aboutHash: undefined }],
			[
				"an unnamed answer about a file nobody could read",
				{ aboutHash: undefined, unread: true },
			],
		])("keeps the row on %s", (_name, answer) => {
			expect(retireAfter([own], answer)).toEqual(["lsp/typescript: ROW-0"]);
		});
	});

	// Recurrence (#3897): an extra server's error that arrived after the edit
	// result was told as an advisory and recorded nowhere, so `git commit` went
	// through while the same error on time blocks.
	describe("an extra server's late error holds the commit gate (#3897)", () => {
		/** `'x'` holds the error; `= 2` is fixed; `= 3` is still broken. */
		const SOURCES: Record<string, string> = {
			"ast-grep": "ast-grep",
			opengrep: "Semgrep",
		};
		function serveAux(
			auxId: string,
			steps: ReplayStep[],
			primary: ReplayStep[] = [{ when: "const", atMs: 5, messages: [] }],
		) {
			const specs = [
				{
					id: "typescript",
					steps: primary,
					source: "typescript",
				},
				{
					id: auxId,
					// Published once before the late answer, so ast-grep's in-process
					// fallback stands down as it does after a server's first scan.
					steps: [{ when: "= 1", atMs: 5, messages: [] }, ...steps],
					source: SOURCES[auxId]!,
					role: "auxiliary",
				},
			].map(({ id, steps, source, role }) => {
				const sim = simReplayServer(steps, {
					versionless: false,
					syncCommand: false,
					source,
				});
				servers.push(sim);
				return {
					id,
					name: "fake-" + id,
					extensions: [".ts"],
					...(role && { role }),
					idleEviction: "resident" as const,
					root: async () => env.tmpDir,
					spawn: sim.spawn,
				};
			});
			getServersForFileWithConfig.mockImplementation((fp: string) =>
				fp.endsWith(".ts") ? specs : [],
			);
		}
		const auxRows = () =>
			(runtime.blockers.getInlineBlockerDiagnostics(file) ?? []).map(
				(d) => d.serverId + ": " + d.message,
			);
		/** Spawn both, then fake the clock the late answers run on. */
		async function start(
			auxId: string,
			steps: ReplayStep[],
			primary?: ReplayStep[],
		) {
			serveAux(auxId, steps, primary);
			fs.writeFileSync(file, "export const a = 0;\n");
			expect(await clocked(service.getClientForFile(file))).toBeDefined();
			await warmPipeline();
			fakeClock();
		}
		/** Until the client holds the answer the aux pair is still owed. */
		async function release() {
			const pair = pairStore
				.peekLatePrimaryPairsToSettle(true)
				.find((candidate) => candidate.role !== "primary")!;
			let publishedAt = 0;
			const read = async () => {
				const cached = await service.readCachedDiagnosticsForServers(
					file,
					new Set([pair.serverId]),
				);
				publishedAt = cached.get(pair.serverId)?.publishedAt ?? 0;
			};
			expect(
				await clocked(
					until(() => {
						void read();
						return publishedAt > pair.markedAtMs;
					}, 15_000),
				),
			).toBe(true);
		}
		const late = (when: string, messages: string[]): ReplayStep => ({
			when,
			atMs: LATE_MS,
			messages,
		});

		it("refuses the commit on a late ast-grep error, and tells it once", async () => {
			await start("ast-grep", [late("'x'", ["ERR-ONE"])]);
			expect(await edit(BROKEN)).not.toContain("ERR-ONE");
			await release();
			expect(await commitBlocked()).toBe(true);
			expect(auxRows()).toEqual(["ast-grep: ERR-ONE"]);
			const told = await turnEnd();
			expect(told.split("ERR-ONE")).toHaveLength(2);
			expect(auxRows()).toEqual(["ast-grep: ERR-ONE"]);
		});

		it("records and tells the error at turn end when no commit asked first", async () => {
			await start("ast-grep", [late("'x'", ["ERR-ONE"])]);
			await edit(BROKEN);
			await release();
			const told = await turnEnd();
			expect(told.split("ERR-ONE")).toHaveLength(2);
			expect(auxRows()).toEqual(["ast-grep: ERR-ONE"]);
			expect(await commitBlocked()).toBe(true);
		});

		it("records the error at settle", async () => {
			await start("ast-grep", [late("'x'", ["ERR-ONE"])]);
			await edit(BROKEN);
			await release();
			await clocked(
				collectSettledLateAnswers({
					cwd: env.tmpDir,
					sessionId: "s6417",
					signal: undefined,
					isCurrent: () => true,
					runtime,
					cacheManager,
					lensGuardEnabled: true,
				}),
			);
			expect(auxRows()).toEqual(["ast-grep: ERR-ONE"]);
			expect(await commitBlocked()).toBe(true);
		});

		it("does not hold the commit while the answer has not arrived", async () => {
			await start("ast-grep", [late("'x'", ["ERR-ONE"])]);
			await edit(BROKEN);
			expect(await commitBlocked()).toBe(false);
		});

		it.each([
			["without a project config", false],
			["with a project config", true],
		])("holds for opengrep %s: %s", async (_name, configured) => {
			if (configured)
				fs.writeFileSync(path.join(env.tmpDir, ".opengrep.yml"), "rules: []\n");
			await start("opengrep", [late("'x'", ["ERR-ONE"])]);
			await edit(BROKEN);
			await release();
			expect(await commitBlocked()).toBe(configured);
		});

		it.each([
			["a clean answer", []],
			["a warning-only answer", ["WARN-ONE"]],
		])("releases the commit on %s", async (_name, messages) => {
			await start("ast-grep", [
				late("'x'", ["ERR-ONE"]),
				late("= 2", messages),
			]);
			await edit(BROKEN);
			await release();
			expect(await commitBlocked()).toBe(true);
			await edit(FIXED);
			await release();
			expect(await commitBlocked()).toBe(false);
			expect(auxRows()).toEqual([]);
		});

		it("replaces the old error with the late answer's new one", async () => {
			await start("ast-grep", [
				late("'x'", ["ERR-ONE"]),
				late("= 3", ["ERR-TWO"]),
			]);
			await edit(BROKEN);
			await release();
			expect(await commitBlocked()).toBe(true);
			await edit("export const a: number = 3;\n");
			await release();
			expect(await commitBlocked()).toBe(true);
			expect(auxRows()).toEqual(["ast-grep: ERR-TWO"]);
		});

		// Recurrence (#3897, #4481): a late `ast-grep` error on a line the write
		// did not change held the commit, which the same error on time does not.
		const lines = (b: string) =>
			`export const a: number = 'x';\nexport const b = ${b};\nexport const c = 0;\n`;
		const spanned = (line: number, endLine = line): ReplayStep => ({
			...late("'x'", ["ERR-ONE"]),
			at: { line, endLine },
		});

		it.each([
			["an untouched line", spanned(0), [2], false],
			["an edited line", spanned(0), [1], true],
			["a match the edit sits inside", spanned(0, 2), [2], true],
		])(
			"asks the edit-scope rule of a late ast-grep error on %s",
			async (_name, step, changed, held) => {
				await start("ast-grep", [step]);
				await edit(lines("7"), changed);
				await release();
				expect(await commitBlocked()).toBe(held);
				expect(auxRows()).toEqual(held ? ["ast-grep: ERR-ONE"] : []);
				expect(await turnEnd()).toContain("ERR-ONE");
				expect(await commitBlocked()).toBe(held);
			},
		);

		it("counts the lines of every write the answer is still owed for", async () => {
			// Else the in-process scan stands in at the second write and drops the
			// pair; it does not for a language ast-grep's server has and it lacks.
			fs.writeFileSync(
				path.join(env.tmpDir, ".pi-lens.json"),
				JSON.stringify({ dispatch: { disabledRunners: ["ast-grep-napi"] } }),
			);
			await start("ast-grep", [spanned(0)]);
			await edit(lines("7"), [1]);
			await edit(lines("8"), [2]);
			await release();
			expect(await commitBlocked()).toBe(true);
		});

		it("keeps a recorded error that a later answer reports outside the edit", async () => {
			await start("ast-grep", [
				{ when: "b = 7", atMs: 5, messages: ["ERR-ONE", "ERR-TWO"] },
				late("b = 8", ["ERR-ONE"]),
			]);
			await edit(lines("7"), [1, 2]);
			expect(auxRows()).toEqual(["ast-grep: ERR-ONE", "ast-grep: ERR-TWO"]);
			await edit(lines("8"), [3]);
			await release();
			expect(await commitBlocked()).toBe(true);
			expect(auxRows()).toEqual(["ast-grep: ERR-ONE"]);
			// The footer's row stays the blocker: the advisory copy is not its
			// replacement.
			expect(
				getFileDiagnostics(file)
					?.filter(isBlocking)
					.map((d) => d.message),
			).toEqual(["ERR-ONE"]);
		});

		it("keeps one row for an error told on time and then late", async () => {
			await start("ast-grep", [
				{ when: "'x'", atMs: 5, messages: ["ERR-ONE"] },
				late("'y'", ["ERR-ONE"]),
			]);
			expect(await edit(BROKEN)).toContain("ERR-ONE");
			expect(auxRows()).toEqual(["ast-grep: ERR-ONE"]);
			await edit("export const a: number = 'y';\n");
			await release();
			expect(await commitBlocked()).toBe(true);
			const told = await turnEnd();
			expect(told.split("ERR-ONE")).toHaveLength(2);
			expect(auxRows()).toEqual(["ast-grep: ERR-ONE"]);
		});

		// Recurrence (#6734): the rig's write ran with `--lens-guard` off, so it
		// never re-wrote the record the late error had made, and the commit read a
		// stale one. With the flag on, the write itself releases the commit.
		it("releases the commit in the same turn when a late error is fixed on time", async () => {
			await start("ast-grep", [
				late("'x'", ["ERR-ONE"]),
				{ when: "= 2", atMs: 5, messages: [] },
			]);
			await edit(BROKEN);
			await release();
			expect(await commitBlocked()).toBe(true);
			await edit(FIXED);
			expect(auxRows()).toEqual([]);
			expect(await commitBlocked()).toBe(false);
		});

		it("keeps the commit refused after another file is written", async () => {
			await start("ast-grep", [late("'x'", ["ERR-ONE"])]);
			await edit(BROKEN);
			await release();
			expect(await commitBlocked()).toBe(true);
			const other = path.join(env.tmpDir, "other.ts");
			const own = file;
			file = other;
			await edit("export const o = 1;\n");
			file = own;
			expect(await commitBlocked()).toBe(true);
		});

		it("keeps the commit refused while the file still holds a second error", async () => {
			await start("ast-grep", [
				late("'x'", ["ERR-ONE", "ERR-TWO"]),
				{ when: "= 3", atMs: 5, messages: ["ERR-TWO"] },
			]);
			await edit(BROKEN);
			await release();
			expect(await commitBlocked()).toBe(true);
			await edit("export const a: number = 3;\n");
			expect(await commitBlocked()).toBe(true);
		});

		// #6734 acceptance 4: the refusal says to write the affected files again.
		// A resumed session holds the record and no row, and another write moved
		// the sequence.
		it("releases a sequence mismatch when the message is followed", async () => {
			await start("ast-grep", [
				late("'x'", ["ERR-ONE"]),
				{ when: "= 2", atMs: 5, messages: [] },
			]);
			await edit(BROKEN);
			await release();
			expect(await commitBlocked()).toBe(true);
			runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			runtime.setTelemetryIdentity({ sessionId: "s6417" });
			runtime.beginTurn();
			runtime.bumpFileSeq(path.join(env.tmpDir, "elsewhere.ts"));
			const refusal = evaluateGitGuard(runtime, cacheManager, env.tmpDir);
			expect(refusal.reason).toContain("(project_sequence_mismatch)");
			expect(refusal.reason).toContain("Write the affected files again");
			await edit(FIXED);
			expect(await commitBlocked()).toBe(false);
		});

		// Recurrence (#6734): a second write that started before the first one's
		// check ended replaced the lines, so the first write's error read as
		// outside the edit.
		it("counts the lines of a write whose check has not ended", async () => {
			fs.writeFileSync(
				path.join(env.tmpDir, ".pi-lens.json"),
				JSON.stringify({ dispatch: { disabledRunners: ["ast-grep-napi"] } }),
			);
			await start("ast-grep", [spanned(0)]);
			const first = edit(lines("7"), [1]);
			const second = edit(lines("8"), [2]);
			await Promise.all([first, second]);
			await release();
			expect(await commitBlocked()).toBe(true);
		});

		it("does not count the lines of a write whose check ended", async () => {
			fs.writeFileSync(
				path.join(env.tmpDir, ".pi-lens.json"),
				JSON.stringify({ dispatch: { disabledRunners: ["ast-grep-napi"] } }),
			);
			await start("ast-grep", [
				{ when: "= 1;", atMs: 5, messages: [] },
				spanned(0),
			]);
			await edit(lines("7").replace("'x'", "1"), [1]);
			await edit(lines("8"), [2]);
			await release();
			expect(await commitBlocked()).toBe(false);
		});

		it("retires a late row on a later on-time clean answer", async () => {
			await start("ast-grep", [
				late("'x'", ["ERR-ONE"]),
				{ when: "= 2", atMs: 5, messages: [] },
			]);
			await edit(BROKEN);
			await release();
			expect(await commitBlocked()).toBe(true);
			await edit(FIXED);
			expect(auxRows()).toEqual([]);
			await turnEnd();
			expect(await commitBlocked()).toBe(false);
		});
	});
});

describe("a primary that starts after the edit wait delivers its first answer (#6644)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let service: LSPService;
	let runtime: RuntimeCoordinator;
	let cacheManager: CacheManager;
	let file: string;
	const sims: ReturnType<typeof simSpawn>[] = [];
	const gates: Array<ReturnType<typeof deferred<void>>> = [];
	function deferred<T = void>() {
		let resolve!: (value: T | Promise<T>) => void;
		let reject!: (reason: unknown) => void;
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	}

	function coldServer(opts: {
		id: string;
		gate: ReturnType<typeof deferred<void>>;
		role?: "auxiliary";
		pull?: boolean;
		message?: string;
		diagnostics?: boolean;
		severity?: 1 | 2;
		line?: number;
		hangPull?: boolean;
		onPull?: () => void;
		save?: boolean;
		saveOnly?: boolean;
		includeText?: boolean;
		didCreate?: boolean;
		quietOpen?: boolean;
		onInitialize?: () => void;
	}) {
		gates.push(opts.gate);
		const didOpens: Array<{ uri: string; text: string }> = [];
		const didSaves: Array<{ uri: string; text?: string }> = [];
		const notifications: Array<{ method: string; params: any }> = [];
		const pulls: string[] = [];
		const texts: string[] = [];
		const saveTexts: string[] = [];
		let lastText: string | undefined;
		let lastOpen: { peer: any; uri: string; version: number } | undefined;
		const message = opts.message ?? "COLD-ERR";
		const line = opts.line ?? 0;
		const diag = {
			range: {
				start: { line, character: 0 },
				end: { line, character: 1 },
			},
			severity: opts.severity ?? 1,
			code: "E6644",
			source: "sim",
			message,
		};
		const sim = simSpawn(
			(peer, uri, text, version) => {
				lastOpen = { peer, uri, version };
				lastText = text;
				texts.push(text);
				if (opts.pull || opts.quietOpen || opts.saveOnly) return;
				void peer.sendNotification("textDocument/publishDiagnostics", {
					uri,
					version,
					diagnostics: opts.diagnostics === false ? [] : [diag],
				});
			},
			{
				onInitialize: opts.onInitialize,
				onDidOpen: (uri, text) => {
					didOpens.push({ uri, text });
				},
				onDidSave: (uri, text) => {
					didSaves.push({ uri, text });
					saveTexts.push(lastText ?? "");
					if (opts.saveOnly && lastOpen !== undefined)
						void lastOpen.peer.sendNotification(
							"textDocument/publishDiagnostics",
							{
								uri: lastOpen.uri,
								version: lastOpen.version,
								diagnostics: opts.diagnostics === false ? [] : [diag],
							},
						);
				},
				onNotification: (method, params) => {
					notifications.push({ method, params });
				},
				...(opts.save && {
					textDocumentSync: {
						openClose: true,
						change: 1,
						save: opts.includeText ? { includeText: true } : true,
					},
				}),
				...(opts.didCreate && {
					extraCapabilities: {
						workspace: {
							fileOperations: {
								didCreate: {
									filters: [
										{
											scheme: "file",
											pattern: { glob: "**/*.ts" },
										},
									],
								},
							},
						},
					},
				}),
				...(opts.pull && {
					onPull: async (uri: string) => {
						pulls.push(uri);
						opts.onPull?.();
						if (opts.hangPull) await new Promise<never>(() => {});
						return opts.diagnostics === false ? [] : [diag];
					},
				}),
			},
		);
		sims.push(sim);
		const server = {
			id: opts.id,
			name: "fake-" + opts.id,
			extensions: [".ts"],
			...(opts.role && { role: opts.role }),
			idleEviction: "resident" as const,
			root: async () => env.tmpDir,
			spawn: async () => {
				await opts.gate.promise;
				return sim.spawn();
			},
		};
		const publish = (version?: number, diagnostics?: unknown[]) => {
			if (lastOpen === undefined) return;
			void lastOpen.peer.sendNotification("textDocument/publishDiagnostics", {
				uri: lastOpen.uri,
				version: version ?? lastOpen.version,
				diagnostics: diagnostics ?? [diag],
			});
		};
		return {
			server,
			didOpens,
			didSaves,
			saveTexts,
			texts,
			pulls,
			notifications,
			publish,
		};
	}

	function register(servers: ReturnType<typeof coldServer>["server"][]) {
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".ts") ? servers : [],
		);
	}

	function writeDisk(content: string) {
		fs.writeFileSync(file, content);
	}

	async function touch(filePath: string, content: string, extra: any = {}) {
		return service.touchFile(filePath, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "dispatch",
			maxClientWaitMs: 50,
			sessionId: "cold",
			...extra,
		});
	}

	async function touchWritten(content: string, extra: any = {}) {
		writeDisk(content);
		return touch(file, content, extra);
	}

	async function readOnlyOpen(content: string, extra: any = {}) {
		return service.touchFile(file, content, {
			diagnostics: "none",
			saved: false,
			clientScope: "primary",
			source: "lsp_navigation",
			sessionId: "reader",
			...extra,
		});
	}

	function holderStamp(filePath: string, serverId?: string): number {
		return workspaceFileCreatedAtFor(
			(id) => serverId === undefined || id === serverId,
			(candidate) => normalizeMapKey(candidate) === normalizeMapKey(env.tmpDir),
			(creation) =>
				creation.path === normalizeMapKey(filePath) &&
				creation.sentTo === "holders",
		);
	}

	function failDidSave(client: any) {
		const original = client.connection.sendNotification.bind(client.connection);
		const spy = vi
			.spyOn(client.connection, "sendNotification")
			.mockImplementation(((method: string, params: unknown) => {
				if (method === "textDocument/didSave")
					return Promise.reject(
						Object.assign(new Error("stream write failed"), {
							code: "ERR_STREAM_WRITE_AFTER_END",
						}),
					);
				return original(method, params);
			}) as never);
		return () => spy.mockRestore();
	}

	async function turnEnd() {
		await handleTurnEnd({
			ctxCwd: env.tmpDir,
			getFlag: (name: string) => name === "lens-guard",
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
					summary: "skipped",
				}),
			},
			deadCodeClients: [],
			depChecker: { ensureAvailable: async () => false },
			testRunnerClient: { getTestRunTarget: () => null },
			resetLSPService: () => {},
			resetFormatService: () => {},
			sessionId: "cold",
		} as any);
		return (
			cacheManager.readCache<{ content: string }>(
				"turn-end-findings",
				env.tmpDir,
			)?.data?.content ?? ""
		);
	}

	function markEdit(files: string[] = [file]) {
		for (const path of files)
			cacheManager.addModifiedRange(
				path,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"cold",
			);
	}

	const missingLine = () =>
		takeAgentNudge(runtime.sessionScope)
			?.messages.map((message) => message.content)
			.join("\n") ?? "";
	/** Text other than the fixed "not clean" warning claiming a clean result. */
	const claimsClean = (text: string) =>
		/\bclean\b/i.test(text.replace(/\bnot clean\b/gi, ""));
	const gapRows = async (serverId: string) => {
		await flushLatencyLog();
		const read = readNdjsonRows(getLatencyLogPath());
		expect(read.skipped).toBe(0);
		return read.rows.filter(
			(row) =>
				row.phase === "lsp_scanner_coverage_gap" &&
				(row.metadata as any)?.serverIds?.includes(serverId),
		);
	};
	const pairGivenUpReason = (pair: {
		filePath: string;
		serverId: string;
		markedAtMs: number;
	}) =>
		(pairStore as any).pendingPairGivenUpReason?.(pair) as string | undefined;
	const givenUpReason = (serverId: string) => {
		const pair = peekPendingLatePrimaryCoverage().find(
			(candidate) => candidate.serverId === serverId,
		);
		return pair ? pairGivenUpReason(pair) : undefined;
	};

	async function waitForPublished(
		serverId: string,
		filePath: string,
		after: number,
	) {
		let at = 0;
		const read = async () => {
			const entry = (
				await service.readCachedDiagnosticsForServers(
					filePath,
					new Set([serverId]),
				)
			).get(serverId);
			at = entry?.publishedAt ?? 0;
		};
		const ok = await until(() => {
			void read();
			return at > after;
		}, 5_000);
		expect(ok).toBe(true);
	}

	async function pauseFileOpen() {
		const fsPromises = fs.promises;
		const original = fsPromises.open;
		const entered = deferred<void>();
		const release = deferred<void>();
		let paused = false;
		const spy = vi.spyOn(fsPromises, "open").mockImplementation(((
			target: any,
			...args: any[]
		) => {
			const invoke = () =>
				(original as (...a: any[]) => Promise<any>).call(
					fsPromises,
					target,
					...args,
				);
			if (!paused && target === file) {
				paused = true;
				entered.resolve();
				return release.promise.then(invoke);
			}
			return invoke();
		}) as typeof fsPromises.open);
		return { entered, release, restore: () => spy.mockRestore() };
	}

	async function pauseAfterFileOpen() {
		const fsPromises = fs.promises;
		const original = fsPromises.open;
		const entered = deferred<void>();
		const release = deferred<void>();
		let paused = false;
		const spy = vi.spyOn(fsPromises, "open").mockImplementation(((
			target: any,
			...args: any[]
		) => {
			const invoke = async () => {
				const handle = await (original as (...a: any[]) => Promise<any>).call(
					fsPromises,
					target,
					...args,
				);
				if (!paused && target === file) {
					paused = true;
					entered.resolve();
					await release.promise;
				}
				return handle;
			};
			return invoke();
		}) as typeof fsPromises.open);
		return { entered, release, restore: () => spy.mockRestore() };
	}

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-cold-primary-");
		service = new LSPService();
		installLspService(service);
		resetPendingAuxiliaryCoverage();
		resetDegradationLedger();
		resetBoundedTelemetry();
		runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "cold" });
		runtime.beginTurn();
		cacheManager = new CacheManager(false);
		file = path.join(env.tmpDir, "main.ts");
		_setServersForFileForTests(getServersForFileWithConfig);
	});

	afterEach(async () => {
		for (const gate of gates) gate.reject(new Error("test cleanup"));
		gates.length = 0;
		await service.shutdown();
		for (const sim of sims) sim.dispose();
		sims.length = 0;
		vi.useRealTimers();
		vi.unstubAllEnvs();
		getServersForFileWithConfig.mockReset();
		resetPendingAuxiliaryCoverage();
		resetLateDelta();
		resetDegradationLedger();
		env.cleanup();
	});

	it("a cold push primary that starts after the edit wait delivers its first answer at turn end", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-push",
			gate,
			message: "COLD-PUSH-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		expect(cold.didOpens).toHaveLength(0);
		const mark = peekPendingLatePrimaryCoverage()[0]!.markedAtMs;
		gate.resolve();
		const opened = await until(() => cold.didOpens.length > 0, 5_000);
		expect(opened).toBe(true);
		await waitForPublished("cold-push", file, mark);
		markEdit();
		const text = await turnEnd();
		expect(text).toContain("COLD-PUSH-ERR");
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didOpens[0]?.text).toBe(content);
		expect(
			runtime.blockers.getInlineBlockerDiagnostics(file)?.length ?? 0,
		).toBeGreaterThan(0);
	}, 30_000);

	it("a cold pull-only primary finishes after the edit wait and its first pull is delivered", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-pull",
			gate,
			pull: true,
			message: "COLD-PULL-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		expect(cold.pulls).toHaveLength(0);
		const mark = peekPendingLatePrimaryCoverage()[0]!.markedAtMs;
		gate.resolve();
		const opened = await until(() => cold.didOpens.length > 0, 5_000);
		expect(opened).toBe(true);
		const pulled = await until(() => cold.pulls.length > 0, 5_000);
		expect(pulled).toBe(true);
		await waitForPublished("cold-pull", file, mark);
		markEdit();
		const text = await turnEnd();
		expect(text).toContain("COLD-PULL-ERR");
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.pulls).toHaveLength(1);
	}, 30_000);

	it("a with-auxiliary edit marks a spawning primary while the warm auxiliary answers", async () => {
		const gate = deferred<void>();
		const primary = coldServer({
			id: "cold-primary",
			gate,
			message: "COLD-WITH-AUX-ERR",
		});
		const warmGate = deferred<void>();
		warmGate.resolve();
		const aux = coldServer({
			id: "aux-cold",
			gate: warmGate,
			role: "auxiliary",
			diagnostics: false,
		});
		register([primary.server, aux.server]);
		const content = "export const a: number = 1;\n";
		writeDisk(content);
		const warmed = await service.getAuxiliaryClientsForFile(
			file,
			new Set(["aux-cold"]),
		);
		expect(warmed).toHaveLength(1);
		await touch(file, content, {
			clientScope: "with-auxiliary",
			auxiliaryServerIds: ["aux-cold"],
		});
		const pairs = peekPendingLatePrimaryCoverage();
		expect(pairs).toHaveLength(1);
		expect(pairs[0]?.serverId).toBe("cold-primary");
		const mark = pairs[0]!.markedAtMs;
		gate.resolve();
		const opened = await until(() => primary.didOpens.length > 0, 5_000);
		expect(opened).toBe(true);
		await waitForPublished("cold-primary", file, mark);
		markEdit();
		const text = await turnEnd();
		expect(text).toContain("COLD-WITH-AUX-ERR");
	}, 30_000);

	it("two files waiting on one spawn open current bytes, skip a deleted file, and never send stale text", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-multi",
			gate,
			message: "COLD-MULTI-ERR",
		});
		register([cold.server]);
		const fileB = path.join(env.tmpDir, "other.ts");
		const oldText = "export const a: number = 1;\n";
		const newText = "export const a: number = 2;\n";
		const bText = "export const b: number = 1;\n";
		await touchWritten(oldText);
		writeDisk(newText);
		await touch(file, newText);
		fs.writeFileSync(fileB, bText);
		fs.utimesSync(fileB, new Date(), new Date());
		await touch(fileB, bText);
		expect(peekPendingLatePrimaryCoverage().length).toBeGreaterThanOrEqual(2);
		fs.unlinkSync(fileB);
		const mark = peekPendingLatePrimaryCoverage().find(
			(p) => p.filePath === file,
		)!.markedAtMs;
		gate.resolve();
		const opened = await until(() => cold.didOpens.length > 0, 5_000);
		expect(opened).toBe(true);
		const opensForA = cold.didOpens.filter((o) => o.uri.endsWith("main.ts"));
		const opensForB = cold.didOpens.filter((o) => o.uri.endsWith("other.ts"));
		expect(opensForA).toHaveLength(1);
		expect(opensForA[0]?.text).toBe(newText);
		await waitForPublished("cold-multi", file, mark);
		markEdit([file]);
		expect(await turnEnd()).toContain("COLD-MULTI-ERR");
		expect(opensForB).toHaveLength(0);
	}, 30_000);

	it("a file deleted before its primary is up drops its pair with no gap or missing-answer message", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-deleted",
			gate,
			message: "COLD-DELETED-ERR",
		});
		register([cold.server]);
		const fileB = path.join(env.tmpDir, "deleted.ts");
		const content = "export const a: number = 1;\n";
		const bText = "export const b: number = 1;\n";
		await touchWritten(content);
		fs.writeFileSync(fileB, bText);
		fs.utimesSync(fileB, new Date(), new Date());
		await touch(fileB, bText);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(2);
		fs.unlinkSync(fileB);
		const mark = peekPendingLatePrimaryCoverage().find(
			(p) => p.filePath === file,
		)!.markedAtMs;
		gate.resolve();
		const opened = await until(() => cold.didOpens.length > 0, 5_000);
		expect(opened).toBe(true);
		await waitForPublished("cold-deleted", file, mark);
		markEdit([file, fileB]);
		const text = await turnEnd();
		expect(text).toContain("COLD-DELETED-ERR");
		expect(
			peekPendingLatePrimaryCoverage().filter((p) => p.filePath === fileB),
		).toEqual([]);
		markPendingLatePrimaryCoverage(
			fileB,
			["cold-deleted"],
			Date.now(),
			undefined,
			"cold",
		);
		await collectSettledLateAnswers({
			cwd: env.tmpDir,
			sessionId: "cold",
			signal: undefined,
			isCurrent: () => true,
			runtime,
			cacheManager,
			lensGuardEnabled: false,
		});
		expect(
			peekPendingLatePrimaryCoverage().filter((p) => p.filePath === fileB),
		).toEqual([]);
		await flushLatencyLog();
		const read = readNdjsonRows(getLatencyLogPath());
		expect(read.skipped).toBe(0);
		const gaps = read.rows.filter(
			(r) =>
				r.phase === "lsp_scanner_coverage_gap" &&
				(r.metadata as any)?.serverIds?.includes("cold-deleted"),
		);
		expect(gaps).toEqual([]);
		const nudge = takeAgentNudge(runtime.sessionScope);
		const message = nudge?.messages.map((m) => m.content).join("\n") ?? "";
		expect(message).not.toContain("No current answer from cold-deleted");
	}, 30_000);

	it("a touch racing the ready hook sends one didOpen for the file", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-race",
			gate,
			message: "COLD-RACE-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		const racing = touch(file, content);
		gate.resolve();
		await racing;
		const opened = await until(() => cold.didOpens.length > 0, 5_000);
		expect(opened).toBe(true);
		await until(() => cold.didOpens.length > 1, 200);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didOpens[0]?.text).toBe(content);
	}, 30_000);

	it("turn end and settle re-arm a pair whose spawn is still in flight, then the first answer delivers", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-flight",
			gate,
			message: "COLD-FLIGHT-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content);
		const mark = Date.now();
		markPendingLatePrimaryCoverage(
			file,
			["cold-flight"],
			mark,
			undefined,
			"cold",
		);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		markEdit();
		const first = await turnEnd();
		expect(first).not.toContain("COLD-FLIGHT-ERR");
		const afterTurn = peekPendingLatePrimaryCoverage();
		expect(afterTurn).toHaveLength(1);
		expect(afterTurn[0]?.rearmCount).toBe(1);
		const settled = await collectSettledLateAnswers({
			cwd: env.tmpDir,
			sessionId: "cold",
			signal: undefined,
			isCurrent: () => true,
			runtime,
			cacheManager,
			lensGuardEnabled: false,
		});
		expect(settled).toBeUndefined();
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		gate.resolve();
		const opened = await until(() => cold.didOpens.length > 0, 5_000);
		expect(opened).toBe(true);
		await waitForPublished("cold-flight", file, mark);
		markEdit();
		expect(await turnEnd()).toContain("COLD-FLIGHT-ERR");
	}, 30_000);

	it("a late primary warning on an unedited line is held at turn end in delta mode", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-warn",
			gate,
			severity: 2,
			line: 2,
			message: "COLD-WARN",
		});
		register([cold.server]);
		const content = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
		await touchWritten(content);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		const mark = peekPendingLatePrimaryCoverage()[0]!.markedAtMs;
		gate.resolve();
		const opened = await until(() => cold.didOpens.length > 0, 5_000);
		expect(opened).toBe(true);
		await waitForPublished("cold-warn", file, mark);
		await dispatchEditedLine(file, env.tmpDir, content, 1);
		markEdit();
		const text = await turnEnd();
		expect(text).not.toContain("COLD-WARN");
	}, 30_000);

	it("records a degradation when the late open cannot read the file", async () => {
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-read", gate });
		register([cold.server]);
		await touchWritten("export const a: number = 1;\n");
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		fs.unlinkSync(file);
		fs.mkdirSync(file);
		gate.resolve();
		const recorded = await until(
			() =>
				getDegradationSummary().some(
					(group) => group.kind === "lsp-late-primary-open",
				),
			5_000,
		);
		expect(recorded).toBe(true);
		const summary = getDegradationSummary();
		expect(
			summary.filter((group) => group.kind === "lsp-late-primary-open"),
		).toMatchObject([{ count: 1 }]);
		expect(
			summary.filter((group) => group.kind === "project-file-unreadable"),
		).toEqual([]);
		expect(givenUpReason("cold-read")).toBeUndefined();
		expect(cold.didOpens).toHaveLength(0);
	}, 30_000);

	it("shutdown during the ready hook's hanging pull settles the hook with no pending timer or rejection", async () => {
		const gate = deferred<void>();
		const pullStarted = deferred<void>();
		const cold = coldServer({
			id: "cold-hang",
			gate,
			pull: true,
			hangPull: true,
			onPull: () => pullStarted.resolve(),
		});
		register([cold.server]);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		const registry = (service as any).clientRegistry;
		const originalRelease = registry.releaseClientLease.bind(registry);
		const released = deferred<void>();
		const releaseSpy = vi
			.spyOn(registry, "releaseClientLease")
			.mockImplementation((...args: unknown[]) => {
				(originalRelease as (...a: unknown[]) => void)(...args);
				released.resolve();
			});
		try {
			await touchWritten("export const a: number = 1;\n");
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			gate.resolve();
			await onFakedClock(pullStarted.promise);
			expect(cold.pulls).toHaveLength(1);
			expect(vi.getTimerCount()).toBeGreaterThan(0);
			let shutdownDone = false;
			let releasedDone = false;
			void service.shutdown().then(() => {
				shutdownDone = true;
			});
			void released.promise.then(() => {
				releasedDone = true;
			});
			await waitFor(
				() => shutdownDone && releasedDone,
				(settled) => settled,
				{
					timeoutMs: 4_000,
					yieldControl: () => new Promise((resolve) => setImmediate(resolve)),
				},
			);
			expect(shutdownDone).toBe(true);
			expect(releasedDone).toBe(true);
			// The two timers the ready hook armed are the watched-files debounce
			// (WatchedFilesQueue, 100 ms) and the hanging pull's safeSendRequest
			// timeout (10 s). Shutdown cancels both; wait for that cleanup event
			// rather than reading the count before its callbacks have run.
			await waitFor(
				() => vi.getTimerCount(),
				(count) => count === 0,
				{
					timeoutMs: 1_000,
					yieldControl: () => new Promise((resolve) => setImmediate(resolve)),
				},
			);
			expect(vi.getTimerCount()).toBe(0);
			await new Promise((resolve) => setImmediate(resolve));
			expect(unhandled).toEqual([]);
		} finally {
			releaseSpy.mockRestore();
			vi.useRealTimers();
			process.off("unhandledRejection", onUnhandled);
		}
	}, 30_000);

	it("a spawned primary that never comes up ends as a recorded coverage gap, not clean", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-fail", gate });
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content);
		markPendingLatePrimaryCoverage(
			file,
			["cold-fail"],
			Date.now(),
			undefined,
			"cold",
		);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		gate.reject(new Error("spawn failed for #6644"));
		await until(() => false, 100);
		markEdit();
		await turnEnd();
		await flushLatencyLog();
		const read = readNdjsonRows(getLatencyLogPath());
		expect(read.skipped).toBe(0);
		const gaps = read.rows.filter(
			(r) =>
				r.phase === "lsp_scanner_coverage_gap" &&
				(r.metadata as any)?.source === "late-primary",
		);
		expect(gaps.length).toBeGreaterThanOrEqual(1);
		expect(
			gaps.some(
				(r) => (r.metadata as any)?.reason === "late-primary-client-gone",
			),
		).toBe(true);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(0);
	}, 30_000);
	it("a primary ready between selection and the mark is opened from state", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-miss",
			gate,
			message: "COLD-MISS-ERR",
		});
		register([cold.server]);
		gate.resolve();
		const registry = (service as any).clientRegistry;
		const original = service.getClientForFile.bind(service);
		let missed = false;
		const spy = vi
			.spyOn(service, "getClientForFile")
			.mockImplementation(async (...args: any[]) => {
				if (!missed) {
					missed = true;
					const server = getServersForFileWithConfig(args[0]).find(
						(candidate: any) => candidate.id === "cold-miss",
					);
					if (server)
						await registry.ensureClientForServer(args[0], server, args[3]);
					return undefined;
				}
				return (original as any)(...args);
			});
		try {
			await touchWritten("export const a: number = 1;\n");
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
			const opened = await until(() => cold.didOpens.length > 0, 2_000);
			expect(opened).toBe(true);
		} finally {
			spy.mockRestore();
		}
	}, 30_000);

	it("a primary ready while turn end holds the drained pair is opened after the re-arm", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-rearm",
			gate,
			message: "COLD-REARM-ERR",
		});
		register([cold.server]);
		await touchWritten("export const a: number = 1;\n");
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		markEdit();
		const entered = deferred<void>();
		const release = deferred<void>();
		const originalRead = service.readCachedDiagnosticsForServers.bind(service);
		const spy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(async (filePath, serverIds) => {
				entered.resolve();
				await release.promise;
				return originalRead(filePath, serverIds);
			});
		try {
			const pending = turnEnd();
			await entered.promise;
			gate.resolve();
			const alive = await until(() => service.getAliveClientCount() > 0, 5_000);
			expect(alive).toBe(true);
			await new Promise((resolve) => setImmediate(resolve));
			release.resolve();
			await pending;
			const opened = await until(() => cold.didOpens.length > 0, 2_000);
			expect(opened).toBe(true);
		} finally {
			spy.mockRestore();
		}
	}, 30_000);

	it("a primary ready while settle holds the pair is opened without waiting for release", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-settle",
			gate,
			message: "COLD-SETTLE-ERR",
		});
		register([cold.server]);
		await touchWritten("export const a: number = 1;\n");
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		const entered = deferred<void>();
		const release = deferred<void>();
		const originalRead = service.readCachedDiagnosticsForServers.bind(service);
		const spy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(async (filePath, serverIds) => {
				entered.resolve();
				await release.promise;
				return originalRead(filePath, serverIds);
			});
		try {
			const pending = collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "cold",
				signal: undefined,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: false,
			});
			await entered.promise;
			gate.resolve();
			const alive = await until(() => service.getAliveClientCount() > 0, 5_000);
			expect(alive).toBe(true);
			const opened = await until(() => cold.didOpens.length > 0, 2_000);
			expect(opened).toBe(true);
			release.resolve();
			await pending;
		} finally {
			spy.mockRestore();
		}
	}, 30_000);

	it("records a fully covered sync after a late open", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-sync",
			gate,
			message: "COLD-SYNC-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		gate.resolve();
		const recorded = await until(
			() => (service as any).documentDrift.peek(file) !== undefined,
			5_000,
		);
		expect(recorded).toBe(true);
		expect((service as any).documentDrift.peek(file)?.fingerprint).toBe(
			fingerprintDocumentContent(content),
		);
	}, 30_000);

	it("an over-limit late open tells the agent once at turn end, never clean, with no didOpen", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-limit-turn", gate });
		register([cold.server]);
		await touchWritten("const a = 1;\n");
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		fs.writeFileSync(file, "const a = 1;\n".repeat(5001));
		gate.resolve();
		const marked = await until(
			() => givenUpReason("cold-limit-turn") === "late-primary-sync-limit",
			5_000,
		);
		expect(marked).toBe(true);
		expect(cold.didOpens).toHaveLength(0);
		const givenUp = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.serverId === "cold-limit-turn",
		)!;
		const rootSpy = vi.spyOn(
			(service as any).clientRegistry,
			"resolveServerRoot",
		);
		rootSpy.mockClear();
		await service.reconcilePendingPrimaryOpen(file, "cold-limit-turn");
		await service.reconcilePendingPrimaryOpen(undefined, "cold-limit-turn");
		expect(rootSpy).not.toHaveBeenCalled();
		rootSpy.mockRestore();
		expect(
			peekPendingLatePrimaryCoverage().find(
				(pair) => pair.serverId === "cold-limit-turn",
			),
		).toBe(givenUp);
		markEdit();
		const text = await turnEnd();
		const line = missingLine();
		expect(line).toContain("No current answer from cold-limit-turn");
		expect(claimsClean(line)).toBe(false);
		expect(claimsClean(text)).toBe(false);
		const gaps = await gapRows("cold-limit-turn");
		expect(gaps).toHaveLength(1);
		expect((gaps[0]?.metadata as any)?.reason).toBe("late-primary-sync-limit");
		markEdit();
		await turnEnd();
		expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
		expect(await gapRows("cold-limit-turn")).toHaveLength(1);
		expect(
			peekPendingLatePrimaryCoverage().filter(
				(pair) => pair.serverId === "cold-limit-turn",
			),
		).toEqual([]);
		expect(cold.didOpens).toHaveLength(0);
	}, 30_000);

	it("an over-limit late open at settle then turn end tells and records once", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-limit-settle", gate });
		register([cold.server]);
		await touchWritten("const a = 1;\n");
		fs.writeFileSync(file, "const a = 1;\n".repeat(5001));
		gate.resolve();
		const marked = await until(
			() => givenUpReason("cold-limit-settle") === "late-primary-sync-limit",
			5_000,
		);
		expect(marked).toBe(true);
		markEdit();
		await collectSettledLateAnswers({
			cwd: env.tmpDir,
			sessionId: "cold",
			signal: undefined,
			isCurrent: () => true,
			runtime,
			cacheManager,
			lensGuardEnabled: false,
		});
		const line = missingLine();
		expect(line).toContain("No current answer from cold-limit-settle");
		expect(claimsClean(line)).toBe(false);
		const gaps = await gapRows("cold-limit-settle");
		expect(gaps).toHaveLength(1);
		expect((gaps[0]?.metadata as any)?.reason).toBe("late-primary-sync-limit");
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "lsp-scanner-coverage-gap",
			)?.count,
		).toBe(1);
		markEdit();
		await turnEnd();
		expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
		expect(await gapRows("cold-limit-settle")).toHaveLength(1);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "lsp-scanner-coverage-gap",
			)?.count,
		).toBe(1);
		expect(cold.didOpens).toHaveLength(0);
	}, 30_000);

	it("a declined late document tells the agent once at turn end, never clean, with no didOpen", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-declined-turn", gate });
		register([Object.assign(cold.server, { servesDocument: () => false })]);
		await touchWritten("const a = 1;\n");
		gate.resolve();
		const marked = await until(
			() =>
				givenUpReason("cold-declined-turn") ===
				"late-primary-document-declined",
			5_000,
		);
		expect(marked).toBe(true);
		markEdit();
		const text = await turnEnd();
		const line = missingLine();
		expect(line).toContain("No current answer from cold-declined-turn");
		expect(claimsClean(line)).toBe(false);
		expect(claimsClean(text)).toBe(false);
		const gaps = await gapRows("cold-declined-turn");
		expect(gaps).toHaveLength(1);
		expect((gaps[0]?.metadata as any)?.reason).toBe(
			"late-primary-document-declined",
		);
		markEdit();
		await turnEnd();
		expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
		expect(await gapRows("cold-declined-turn")).toHaveLength(1);
		expect(cold.didOpens).toHaveLength(0);
	}, 30_000);

	it("given up while turn end holds the drained pair still tells the agent once", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-held-up", gate });
		register([cold.server]);
		await touchWritten("const a = 1;\n");
		const held = peekPendingLatePrimaryCoverage()[0]!;
		const enteredRoot = deferred<void>();
		const releaseRoot = deferred<void>();
		(cold.server as any).root = async () => {
			enteredRoot.resolve();
			await releaseRoot.promise;
			return env.tmpDir;
		};
		gate.resolve();
		await enteredRoot.promise;
		const enteredProbe = deferred<void>();
		const releaseProbe = deferred<void>();
		const spy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(async () => {
				enteredProbe.resolve();
				await releaseProbe.promise;
				return new Map([
					[
						"cold-held-up",
						{ diags: [], answerRecoveryOwed: false, hasSpoken: true },
					],
				]);
			});
		try {
			markEdit();
			const pending = turnEnd();
			await enteredProbe.promise;
			fs.writeFileSync(file, "const a = 1;\n".repeat(5001));
			releaseRoot.resolve();
			const marked = await until(
				() => pairGivenUpReason(held) !== undefined,
				2_000,
			);
			expect(marked).toBe(true);
			releaseProbe.resolve();
			await pending;
			const line = missingLine();
			expect(line).toContain("No current answer from cold-held-up");
			expect(claimsClean(line)).toBe(false);
			const gaps = await gapRows("cold-held-up");
			expect(gaps).toHaveLength(1);
			expect((gaps[0]?.metadata as any)?.reason).toBe(
				"late-primary-sync-limit",
			);
			expect(cold.didOpens).toHaveLength(0);
			expect(
				peekPendingLatePrimaryCoverage().filter(
					(pair) => pair.serverId === "cold-held-up",
				),
			).toEqual([]);
			markEdit();
			await turnEnd();
			expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
			expect(await gapRows("cold-held-up")).toHaveLength(1);
		} finally {
			spy.mockRestore();
		}
	}, 30_000);

	it("given up while settle holds the claimed pair still tells the agent once", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-claim-up", gate });
		register([cold.server]);
		await touchWritten("const a = 1;\n");
		const held = peekPendingLatePrimaryCoverage()[0]!;
		const enteredProbe = deferred<void>();
		const releaseProbe = deferred<void>();
		const spy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(async () => {
				enteredProbe.resolve();
				await releaseProbe.promise;
				return new Map([
					[
						"cold-claim-up",
						{ diags: [], answerRecoveryOwed: false, hasSpoken: true },
					],
				]);
			});
		try {
			markEdit();
			const pending = collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "cold",
				signal: undefined,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: false,
			});
			await enteredProbe.promise;
			fs.writeFileSync(file, "const a = 1;\n".repeat(5001));
			gate.resolve();
			const marked = await until(
				() => pairGivenUpReason(held) === "late-primary-sync-limit",
				5_000,
			);
			expect(marked).toBe(true);
			releaseProbe.resolve();
			await pending;
			const line = missingLine();
			expect(line).toContain("No current answer from cold-claim-up");
			expect(claimsClean(line)).toBe(false);
			const gaps = await gapRows("cold-claim-up");
			expect(gaps).toHaveLength(1);
			expect((gaps[0]?.metadata as any)?.reason).toBe(
				"late-primary-sync-limit",
			);
			expect(
				peekPendingLatePrimaryCoverage().filter(
					(pair) => pair.serverId === "cold-claim-up",
				),
			).toEqual([]);
			expect(cold.didOpens).toHaveLength(0);
		} finally {
			spy.mockRestore();
		}
	}, 30_000);

	it("an over-limit file shrunk and edited again gets a normal answer on the next touch", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-recover",
			gate,
			message: "COLD-RECOVER-ERR",
		});
		register([cold.server]);
		await touchWritten("const a = 1;\n");
		fs.writeFileSync(file, "const a = 1;\n".repeat(5001));
		gate.resolve();
		const marked = await until(
			() => givenUpReason("cold-recover") === "late-primary-sync-limit",
			5_000,
		);
		expect(marked).toBe(true);
		expect(cold.didOpens).toHaveLength(0);
		const recovered = "const a = 2;\n";
		await touchWritten(recovered);
		const opened = await until(() => cold.didOpens.length > 0, 2_000);
		expect(opened).toBe(true);
		expect(cold.didOpens.at(-1)?.text).toBe(recovered);
		const mark = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.serverId === "cold-recover",
		)?.markedAtMs;
		if (mark !== undefined) await waitForPublished("cold-recover", file, mark);
		markEdit();
		const text = await turnEnd();
		expect(text).toContain("COLD-RECOVER-ERR");
		expect(missingLine()).not.toContain("No current answer from cold-recover");
		expect(await gapRows("cold-recover")).toHaveLength(0);
	}, 30_000);

	it("a late open past the sync limit ends given up and no longer opens", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-limit", gate });
		register([cold.server]);
		await touchWritten("const a = 1;\n");
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		fs.writeFileSync(file, "const a = 1;\n".repeat(5001));
		gate.resolve();
		const marked = await until(
			() => givenUpReason("cold-limit") === "late-primary-sync-limit",
			5_000,
		);
		expect(marked).toBe(true);
		expect(cold.didOpens).toHaveLength(0);
		expect(
			peekPendingLatePrimaryCoverage().filter(
				(pair) => pair.serverId === "cold-limit",
			),
		).toHaveLength(1);
		await flushLatencyLog();
		expect(await gapRows("cold-limit")).toEqual([]);
		markEdit();
		await turnEnd();
		expect(missingLine()).toContain("No current answer from cold-limit");
		const gaps = await gapRows("cold-limit");
		expect(gaps).toHaveLength(1);
		expect((gaps[0]?.metadata as any)?.reason).toBe("late-primary-sync-limit");
	}, 30_000);
	it("a late open whose read is refused as too large ends given up as a sync limit", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-read-limit", gate });
		register([cold.server]);
		await touchWritten("const a = 1;\n");
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		fs.truncateSync(file, 8 * 1024 * 1024 + 1);
		gate.resolve();
		const marked = await until(
			() => givenUpReason("cold-read-limit") === "late-primary-sync-limit",
			5_000,
		);
		expect(marked).toBe(true);
		expect(cold.didOpens).toHaveLength(0);
		markEdit();
		await turnEnd();
		expect(missingLine()).toContain("No current answer from cold-read-limit");
		const gaps = await gapRows("cold-read-limit");
		expect(gaps).toHaveLength(1);
		expect((gaps[0]?.metadata as any)?.reason).toBe("late-primary-sync-limit");
	}, 30_000);

	it("a late open sends no didSave when its collecting touch did not request a save", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-unsaved",
			gate,
			save: true,
		});
		register([cold.server]);
		await touchWritten("export const a: number = 1;\n");
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		gate.resolve();
		const recorded = await until(
			() => (service as any).documentDrift.peek(file) !== undefined,
			5_000,
		);
		expect(recorded).toBe(true);
		const client = [...(service as any).state.clients.values()][0] as any;
		expect(client).toBeDefined();
		await client.pingLiveness?.(5_000);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didSaves).toEqual([]);
	}, 30_000);

	it("a late open sends didSave when its collecting touch requested a save", async () => {
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-saved", gate, save: true });
		register([cold.server]);
		await touchWritten("export const a: number = 1;\n", { saved: true });
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		gate.resolve();
		const recorded = await until(
			() => (service as any).documentDrift.peek(file) !== undefined,
			5_000,
		);
		expect(recorded).toBe(true);
		const client = [...(service as any).state.clients.values()][0] as any;
		expect(client).toBeDefined();
		await client.pingLiveness?.(5_000);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didSaves).toHaveLength(1);
	}, 30_000);

	// #5957: plugin-less TypeScript received a Vue file through the late open.
	it("a server that starts late and declines the document is never sent it", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-declines", gate });
		register([Object.assign(cold.server, { servesDocument: () => false })]);
		await touchWritten("const a = 1;\n");
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		gate.resolve();
		const marked = await until(
			() => givenUpReason("cold-declines") === "late-primary-document-declined",
			5_000,
		);
		expect(marked).toBe(true);
		expect(cold.didOpens).toHaveLength(0);
		expect(
			peekPendingLatePrimaryCoverage().filter(
				(pair) => pair.serverId === "cold-declines",
			),
		).toHaveLength(1);
		await touchWritten("const a = 2;\n");
		expect(cold.didOpens).toHaveLength(0);
		const gaveUpAgain = await until(
			() => givenUpReason("cold-declines") === "late-primary-document-declined",
			2_000,
		);
		expect(gaveUpAgain).toBe(true);
		await flushLatencyLog();
		expect(await gapRows("cold-declines")).toEqual([]);
	}, 30_000);
	it("turn end records a primary clean answer so a later returning error is told", async () => {
		const content = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
		fs.writeFileSync(file, content);
		const t0 = new Date(Date.now() - 5_000);
		fs.utimesSync(file, t0, t0);
		const found = {
			severity: 1 as const,
			message: "ERR-TURN-BACK",
			code: "rule-x",
			source: "rustc",
			range: {
				start: { line: 2, character: 0 },
				end: { line: 2, character: 1 },
			},
		};
		const error = convertLspDiagnostics([found], file)[0]!;
		const session = SessionManager.inMemory(env.tmpDir);
		session.appendCustomMessageEntry("pilens:finding", "old", false, {
			deliveries: [{ id: "d", source: "turn-end" }],
			rows: [{ ...toldRow(error, "main.ts", file), mtimeMs: t0.getTime() }],
		});
		session.appendMessage({
			role: "user",
			content: "new prompt",
			timestamp: Date.now(),
		} as never);
		const transcript = readTranscript(session);
		await dispatchEditedLine(file, env.tmpDir, content, 1, [error]);
		const t1 = new Date(t0.getTime() + 2_000);
		fs.utimesSync(file, t1, t1);
		const readSpy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(
				async () =>
					new Map([
						[
							"cold-turn",
							{
								diags: [],
								answerRecoveryOwed: false,
								publishedAt: t1.getTime(),
							},
						],
					]),
			);
		try {
			markPendingLatePrimaryCoverage(
				file,
				["cold-turn"],
				t0.getTime() + 1_000,
				undefined,
				"cold",
			);
			markEdit();
			await turnEnd();
			const t2 = new Date(t1.getTime() + 200);
			fs.utimesSync(file, t2, t2);
			await dispatchEditedLine(file, env.tmpDir, content, 1, [error]);
			readSpy.mockImplementation(
				async () =>
					new Map([
						[
							"cold-turn",
							{
								diags: [found],
								answerRecoveryOwed: false,
								publishedAt: t2.getTime() + 100,
							},
						],
					]),
			);
			markPendingLatePrimaryCoverage(
				file,
				["cold-turn"],
				t2.getTime(),
				undefined,
				"cold",
			);
			const text = await collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "cold",
				signal: undefined,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: false,
				transcript,
			});
			expect(text).toContain("ERR-TURN-BACK");
		} finally {
			readSpy.mockRestore();
		}
	}, 30_000);

	it("turn end records a primary error answer so the error history knows it returned", async () => {
		const content = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
		fs.writeFileSync(file, content);
		const t0 = new Date(Date.now() - 5_000);
		fs.utimesSync(file, t0, t0);
		const found = {
			severity: 1 as const,
			message: "ERR-TURN-NOTE",
			code: "rule-x",
			source: "rustc",
			range: {
				start: { line: 2, character: 0 },
				end: { line: 2, character: 1 },
			},
		};
		const error = convertLspDiagnostics([found], file)[0]!;
		const session = SessionManager.inMemory(env.tmpDir);
		session.appendCustomMessageEntry("pilens:finding", "old", false, {
			deliveries: [{ id: "d", source: "turn-end" }],
			rows: [{ ...toldRow(error, "main.ts", file), mtimeMs: t0.getTime() }],
		});
		session.appendMessage({
			role: "user",
			content: "new prompt",
			timestamp: Date.now(),
		} as never);
		const transcript = readTranscript(session);
		await dispatchEditedLine(file, env.tmpDir, content, 1, [error]);
		const t1 = new Date(t0.getTime() + 2_000);
		fs.utimesSync(file, t1, t1);
		const readSpy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(
				async () =>
					new Map([
						[
							"cold-turn2",
							{
								diags: [],
								answerRecoveryOwed: false,
								publishedAt: t1.getTime(),
							},
						],
					]),
			);
		try {
			markPendingLatePrimaryCoverage(
				file,
				["cold-turn2"],
				t0.getTime() + 1_000,
				undefined,
				"cold",
			);
			await collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "cold",
				signal: undefined,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: false,
				transcript,
			});
			const t2 = new Date(t1.getTime() + 200);
			fs.utimesSync(file, t2, t2);
			await dispatchEditedLine(file, env.tmpDir, content, 1, [error]);
			readSpy.mockImplementation(
				async () =>
					new Map([
						[
							"cold-turn2",
							{
								diags: [found],
								answerRecoveryOwed: false,
								publishedAt: t2.getTime() + 100,
							},
						],
					]),
			);
			markPendingLatePrimaryCoverage(
				file,
				["cold-turn2"],
				t2.getTime(),
				undefined,
				"cold",
			);
			markEdit();
			await turnEnd();
			const split = splitLateRows([{ ...error, lateDelta: "old" }], {
				file: "main.ts",
				filePath: file,
				transcript,
			});
			expect(split.listed.map((row) => row.message)).toContain("ERR-TURN-NOTE");
		} finally {
			readSpy.mockRestore();
		}
	}, 30_000);

	it("a partial primary answer at settle leaves the earlier error in history", async () => {
		const content = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
		fs.writeFileSync(file, content);
		const t0 = new Date(Date.now() - 5_000);
		fs.utimesSync(file, t0, t0);
		const found = {
			severity: 1 as const,
			message: "ERR-PARTIAL-SETTLE",
			code: "rule-x",
			source: "rustc",
			range: {
				start: { line: 2, character: 0 },
				end: { line: 2, character: 1 },
			},
		};
		const error = convertLspDiagnostics([found], file)[0]!;
		noteLateAnswer(file, "cold-partial-settle", [error]);
		const id = toldRow(error, "", file).id.split("@")[0]!;
		expect(errorGoneAt(file, id)).toBeUndefined();
		const t1 = new Date(t0.getTime() + 1000);
		fs.utimesSync(file, t1, t1);
		const warning = {
			...found,
			severity: 2 as const,
			message: "WARN-PARTIAL-SETTLE",
			code: "warn-x",
		};
		const readSpy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(
				async () =>
					new Map([
						[
							"cold-partial-settle",
							{
								diags: [warning],
								answerRecoveryOwed: false,
								publishedAt: t1.getTime() + 100,
								progressActive: true,
							},
						],
					]),
			);
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		try {
			markPendingLatePrimaryCoverage(
				file,
				["cold-partial-settle"],
				t1.getTime(),
				undefined,
				"cold",
			);
			const pending = collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "cold",
				signal: undefined,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: false,
			});
			await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS + 10);
			await pending;
			const t2 = new Date(t1.getTime() + 1000);
			fs.utimesSync(file, t2, t2);
			noteLateAnswer(file, "cold-partial-settle", [error]);
			expect(errorGoneAt(file, id)).toBeUndefined();
		} finally {
			readSpy.mockRestore();
		}
	}, 30_000);

	it("a partial primary answer at turn end leaves the earlier error in history", async () => {
		const content = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
		fs.writeFileSync(file, content);
		const t0 = new Date(Date.now() - 5_000);
		fs.utimesSync(file, t0, t0);
		const found = {
			severity: 1 as const,
			message: "ERR-PARTIAL-TURN",
			code: "rule-x",
			source: "rustc",
			range: {
				start: { line: 2, character: 0 },
				end: { line: 2, character: 1 },
			},
		};
		const error = convertLspDiagnostics([found], file)[0]!;
		noteLateAnswer(file, "cold-partial-turn", [error]);
		const id = toldRow(error, "", file).id.split("@")[0]!;
		expect(errorGoneAt(file, id)).toBeUndefined();
		const t1 = new Date(t0.getTime() + 1000);
		fs.utimesSync(file, t1, t1);
		const warning = {
			...found,
			severity: 2 as const,
			message: "WARN-PARTIAL-TURN",
			code: "warn-x",
		};
		const readSpy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(
				async () =>
					new Map([
						[
							"cold-partial-turn",
							{
								diags: [warning],
								answerRecoveryOwed: false,
								publishedAt: t1.getTime() + 100,
								progressActive: true,
							},
						],
					]),
			);
		vi.stubEnv("PI_LENS_LATE_AUX_REARM_TTL_MS", "0");
		try {
			markPendingLatePrimaryCoverage(
				file,
				["cold-partial-turn"],
				t1.getTime(),
				undefined,
				"cold",
			);
			markEdit();
			await turnEnd();
			const t2 = new Date(t1.getTime() + 1000);
			fs.utimesSync(file, t2, t2);
			noteLateAnswer(file, "cold-partial-turn", [error]);
			expect(errorGoneAt(file, id)).toBeUndefined();
		} finally {
			readSpy.mockRestore();
		}
	}, 30_000);

	it("saved then unsaved touch keeps the save request for the late open", async () => {
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-save-merge", gate, save: true });
		register([cold.server]);
		const first = "export const a: number = 1;\n";
		const second = "export const a: number = 2;\n";
		await touchWritten(first, { saved: true });
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		await touchWritten(second, { saved: false });
		expect(peekPendingLatePrimaryCoverage()[0]?.intent).toEqual({
			saved: true,
			silent: false,
		});
		gate.resolve();
		const recorded = await until(
			() => (service as any).documentDrift.peek(file) !== undefined,
			5_000,
		);
		expect(recorded).toBe(true);
		const client = [...(service as any).state.clients.values()][0] as any;
		await client.pingLiveness?.(5_000);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didOpens[0]?.text).toBe(second);
		expect(cold.didSaves).toHaveLength(1);
	}, 30_000);

	it("a silent-only cascade late open stays silent", async () => {
		const gate = deferred<void>();
		const content = "export const a: number = 1;\n";
		const createdFile = path.join(env.tmpDir, "silent-only.ts");
		const cold = coldServer({
			id: "cold-silent-only",
			gate,
			didCreate: true,
			onInitialize: () => {
				fs.writeFileSync(createdFile, content);
			},
		});
		register([cold.server]);
		await touch(createdFile, content, { silent: true, source: "cascade" });
		expect(peekPendingLatePrimaryCoverage()[0]?.intent).toEqual({
			saved: false,
			silent: true,
		});
		gate.resolve();
		const recorded = await until(
			() => (service as any).documentDrift.peek(createdFile) !== undefined,
			5_000,
		);
		expect(recorded).toBe(true);
		const client = [...(service as any).state.clients.values()][0] as any;
		await client.pingLiveness?.(5_000);
		expect(cold.didOpens).toHaveLength(1);
		expect(
			cold.notifications.filter(
				(row) => row.method === "workspace/didCreateFiles",
			),
		).toHaveLength(0);
	}, 30_000);

	it("a normal touch beside a silent one makes the late open visible", async () => {
		const gate = deferred<void>();
		const content = "export const a: number = 1;\n";
		const createdFile = path.join(env.tmpDir, "silent-mixed.ts");
		const cold = coldServer({
			id: "cold-silent-mixed",
			gate,
			didCreate: true,
			onInitialize: () => {
				fs.writeFileSync(createdFile, content);
			},
		});
		register([cold.server]);
		await touch(createdFile, content, { silent: true, source: "cascade" });
		await touch(createdFile, content, { silent: false, source: "dispatch" });
		expect(peekPendingLatePrimaryCoverage()[0]?.intent).toEqual({
			saved: false,
			silent: false,
		});
		gate.resolve();
		const recorded = await until(
			() => (service as any).documentDrift.peek(createdFile) !== undefined,
			5_000,
		);
		expect(recorded).toBe(true);
		const client = [...(service as any).state.clients.values()][0] as any;
		await client.pingLiveness?.(5_000);
		expect(cold.didOpens).toHaveLength(1);
		const created = cold.notifications.filter(
			(row) => row.method === "workspace/didCreateFiles",
		);
		expect(created).toHaveLength(1);
	}, 30_000);

	it("a touch replaced during the read supplies the send intent", async () => {
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-read-replace", gate, save: true });
		register([cold.server]);
		const first = "export const a: number = 1;\n";
		const second = "export const a: number = 2;\n";
		await touchWritten(first, { saved: false });
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		const pause = await pauseFileOpen();
		try {
			gate.resolve();
			await pause.entered.promise;
			fs.writeFileSync(file, second);
			markPendingLatePrimaryCoverage(
				file,
				["cold-read-replace"],
				Date.now(),
				undefined,
				"cold",
				undefined,
				undefined,
				undefined,
				{ saved: true, silent: false },
			);
			pause.release.resolve();
			const recorded = await until(
				() => (service as any).documentDrift.peek(file) !== undefined,
				5_000,
			);
			expect(recorded).toBe(true);
			const client = [...(service as any).state.clients.values()][0] as any;
			await client.pingLiveness?.(5_000);
			expect(cold.didOpens).toHaveLength(1);
			expect(cold.didOpens[0]?.text).toBe(second);
			expect(cold.didSaves).toHaveLength(1);
		} finally {
			pause.restore();
		}
	}, 30_000);

	it("a re-arm during an over-limit read carries the give-up reason", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-read-rearm", gate });
		register([cold.server]);
		await touchWritten("const a = 1;\n");
		fs.writeFileSync(file, "const a = 1;\n".repeat(5001));
		const pause = await pauseFileOpen();
		try {
			gate.resolve();
			await pause.entered.promise;
			const drained = drainPendingAuxiliaryCoverage();
			expect(drained).toHaveLength(1);
			const settled = pairStore.settleDrainedPendingPair(drained[0]!, {
				drainSessionId: "cold",
				nowMs: Date.now(),
			});
			expect(settled).toBe("rearmed");
			const clone = peekPendingLatePrimaryCoverage().find(
				(pair) => pair.serverId === "cold-read-rearm",
			)!;
			expect(clone).not.toBe(drained[0]);
			pause.release.resolve();
			const marked = await until(
				() => givenUpReason("cold-read-rearm") === "late-primary-sync-limit",
				5_000,
			);
			expect(marked).toBe(true);
			expect(
				pairStore.pendingPairGivenUpReason(
					peekPendingLatePrimaryCoverage().find(
						(pair) => pair.serverId === "cold-read-rearm",
					)!,
				),
			).toBe("late-primary-sync-limit");
		} finally {
			pause.restore();
		}
	}, 30_000);

	it("a pair consumed during the read sends nothing when the read returns", async () => {
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-read-consumed", gate });
		register([cold.server]);
		await touchWritten("const a = 1;\n");
		const held = peekPendingLatePrimaryCoverage()[0]!;
		const pause = await pauseFileOpen();
		const registry = (service as any).clientRegistry;
		const originalRelease = registry.releaseClientLease.bind(registry);
		const released = deferred<void>();
		const releaseSpy = vi
			.spyOn(registry, "releaseClientLease")
			.mockImplementation((...args: any[]) => {
				originalRelease(...args);
				released.resolve();
			});
		try {
			gate.resolve();
			await pause.entered.promise;
			expect(consumeSettledPendingPair(held)).toBe(true);
			pause.release.resolve();
			await released.promise;
			const client = [...(service as any).state.clients.values()][0] as any;
			await client.pingLiveness?.(5_000);
			expect(cold.didOpens).toHaveLength(0);
		} finally {
			releaseSpy.mockRestore();
			pause.restore();
		}
	}, 30_000);

	it("a touch after the late open sent starts from its own intent", async () => {
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-served", gate, save: true });
		register([cold.server]);
		const first = "export const a: number = 1;\n";
		const second = "export const a: number = 2;\n";
		await touchWritten(first, { saved: true });
		gate.resolve();
		const recorded = await until(
			() => (service as any).documentDrift.peek(file) !== undefined,
			5_000,
		);
		expect(recorded).toBe(true);
		const opened = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.serverId === "cold-served",
		)!;
		expect(pairStore.pendingPairServed(opened)).toBe(true);
		await touchWritten(second, { saved: false });
		const after = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.serverId === "cold-served",
		)!;
		expect(after.intent).toEqual({ saved: false, silent: false });
		expect(pairStore.pendingPairServed(after)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
	}, 30_000);

	it("a touch opening the document during an over-limit read suppresses the give-up", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-live-open",
			gate,
			save: true,
			quietOpen: true,
		});
		register([cold.server]);
		const huge = "const a = 1;\n".repeat(5001);
		const small = "export const a: number = 2;\n";
		await touchWritten("const a = 1;\n");
		const oldPair = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.serverId === "cold-live-open",
		)!;
		fs.writeFileSync(file, huge);
		const pause = await pauseAfterFileOpen();
		const registry = (service as any).clientRegistry;
		const originalRelease = registry.releaseClientLease.bind(registry);
		const openReleased = deferred<void>();
		let watchingRelease = false;
		const releaseSpy = vi
			.spyOn(registry, "releaseClientLease")
			.mockImplementation((...args: any[]) => {
				originalRelease(...args);
				if (watchingRelease) openReleased.resolve();
			});
		const tempPath = path.join(env.tmpDir, "small.tmp.ts");
		try {
			gate.resolve();
			await pause.entered.promise;
			// Replace the path with a small file while the open descriptor still
			// reads the old over-limit inode. Windows cannot replace a file held
			// open (rename EPERM); the descriptor still reads the huge file and the
			// touch supplies the small text.
			if (process.platform !== "win32") {
				fs.writeFileSync(tempPath, small);
				fs.renameSync(tempPath, file);
			}
			await touch(file, small, { sessionId: "other" });
			const livePair = peekPendingLatePrimaryCoverage().find(
				(pair) =>
					pair.serverId === "cold-live-open" && pair.sessionId === "other",
			)!;
			expect(pairStore.pendingPairServed(livePair)).toBe(true);
			watchingRelease = true;
			pause.release.resolve();
			await openReleased.promise;
			expect(pairStore.pendingPairGivenUpReason(oldPair)).toBeUndefined();
			expect(pairStore.pendingPairGivenUpReason(livePair)).toBeUndefined();
			await flushLatencyLog();
			const read = readNdjsonRows(getLatencyLogPath());
			expect(read.skipped).toBe(0);
			expect(
				read.rows.filter(
					(row) =>
						row.phase === "lsp_scanner_coverage_gap" &&
						(row.metadata as any)?.serverIds?.includes("cold-live-open"),
				),
			).toEqual([]);
		} finally {
			releaseSpy.mockRestore();
			pause.restore();
		}
	}, 30_000);

	it("a restarted server resets served on the new touch and keeps merged save", async () => {
		const gate1 = deferred<void>();
		const first = coldServer({
			id: "cold-restart",
			gate: gate1,
			save: true,
			quietOpen: true,
		});
		register([first.server]);
		await touchWritten("export const a: number = 1;\n", { saved: true });
		gate1.resolve();
		const recorded = await until(
			() => (service as any).documentDrift.peek(file) !== undefined,
			5_000,
		);
		expect(recorded).toBe(true);
		const served = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.serverId === "cold-restart",
		)!;
		expect(pairStore.pendingPairServed(served)).toBe(true);
		await service.restartPrimaryClientsUnder(env.tmpDir);
		const gate2 = deferred<void>();
		const second = coldServer({
			id: "cold-restart",
			gate: gate2,
			save: true,
			quietOpen: true,
		});
		register([second.server]);
		await touchWritten("export const a: number = 2;\n", { saved: true });
		const afterSecond = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.serverId === "cold-restart",
		)!;
		expect(pairStore.pendingPairServed(afterSecond)).toBe(false);
		expect(afterSecond.intent).toEqual({ saved: true, silent: false });
		await touchWritten("export const a: number = 3;\n", { saved: false });
		const afterThird = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.serverId === "cold-restart",
		)!;
		expect(pairStore.pendingPairServed(afterThird)).toBe(false);
		expect(afterThird.intent).toEqual({ saved: true, silent: false });
		gate2.resolve();
		const opened = await until(() => second.didOpens.length > 0, 5_000);
		expect(opened).toBe(true);
		const saved = await until(() => second.didSaves.length > 0, 5_000);
		expect(saved).toBe(true);
		expect(second.didOpens).toHaveLength(1);
		expect(second.didSaves).toHaveLength(1);
	}, 30_000);

	it("a restarted over-limit file marks the served pair and settle tells once", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate1 = deferred<void>();
		const first = coldServer({
			id: "cold-served-limit",
			gate: gate1,
			quietOpen: true,
		});
		register([first.server]);
		await touchWritten("const a = 1;\n");
		gate1.resolve();
		const recorded = await until(
			() => (service as any).documentDrift.peek(file) !== undefined,
			5_000,
		);
		expect(recorded).toBe(true);
		const served = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.serverId === "cold-served-limit",
		)!;
		expect(pairStore.pendingPairServed(served)).toBe(true);
		await service.restartPrimaryClientsUnder(env.tmpDir);
		fs.writeFileSync(file, "const a = 1;\n".repeat(5001));
		const gate2 = deferred<void>();
		const second = coldServer({
			id: "cold-served-limit",
			gate: gate2,
			quietOpen: true,
		});
		register([second.server]);
		gate2.resolve();
		const registry = (service as any).clientRegistry;
		const originalRelease = registry.releaseClientLease.bind(registry);
		const openReleased = deferred<void>();
		const releaseSpy = vi
			.spyOn(registry, "releaseClientLease")
			.mockImplementation((...args: any[]) => {
				originalRelease(...args);
				openReleased.resolve();
			});
		try {
			await service.getClientForFile(file);
			await openReleased.promise;
			expect(pairStore.pendingPairGivenUpReason(served)).toBe(
				"late-primary-sync-limit",
			);
		} finally {
			releaseSpy.mockRestore();
		}
		markEdit();
		await collectSettledLateAnswers({
			cwd: env.tmpDir,
			sessionId: "cold",
			signal: undefined,
			isCurrent: () => true,
			runtime,
			cacheManager,
			lensGuardEnabled: false,
		});
		const line = missingLine();
		expect(line).toContain("No current answer from cold-served-limit");
		const gaps = await gapRows("cold-served-limit");
		expect(gaps).toHaveLength(1);
		expect((gaps[0]?.metadata as any)?.reason).toBe("late-primary-sync-limit");
		expect(
			peekPendingLatePrimaryCoverage().filter(
				(pair) => pair.serverId === "cold-served-limit",
			),
		).toEqual([]);
		expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
	}, 30_000);

	it("a touch opening the document during root resolve keeps the late open from declining", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-root-open", gate, quietOpen: true });
		register([cold.server]);
		const content = "const a = 1;\n";
		await touchWritten(content);
		const initial = peekPendingLatePrimaryCoverage()[0]!;
		const enteredRoot = deferred<void>();
		const releaseRoot = deferred<void>();
		let rootCalls = 0;
		(cold.server as any).root = async () => {
			rootCalls += 1;
			if (rootCalls === 1) {
				enteredRoot.resolve();
				await releaseRoot.promise;
			}
			return env.tmpDir;
		};
		gate.resolve();
		await enteredRoot.promise;
		await touch(file, content, { sessionId: "other" });
		const live = peekPendingLatePrimaryCoverage().find(
			(pair) => pair.sessionId === "other",
		)!;
		expect(pairStore.pendingPairServed(live)).toBe(true);
		Object.assign(cold.server, { servesDocument: () => false });
		releaseRoot.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		expect(pairStore.pendingPairGivenUpReason(initial)).toBeUndefined();
		expect(pairStore.pendingPairGivenUpReason(live)).toBeUndefined();
	}, 30_000);

	it("a touch opening the document during lease wait leaves the read and give-up unsent", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({ id: "cold-lease-open", gate, quietOpen: true });
		register([cold.server]);
		const content = "const a = 1;\n";
		await touchWritten(content);
		const initial = peekPendingLatePrimaryCoverage()[0]!;
		const registry = (service as any).clientRegistry;
		const originalAcquire = registry.acquireClientLease.bind(registry);
		const enteredLease = deferred<void>();
		const releaseLease = deferred<void>();
		const acquireSpy = vi
			.spyOn(registry, "acquireClientLease")
			.mockImplementation(async (...args: any[]) => {
				const acquired = await originalAcquire(...args);
				enteredLease.resolve();
				await releaseLease.promise;
				return acquired;
			});
		const originalRelease = registry.releaseClientLease.bind(registry);
		const openReleased = deferred<void>();
		let watchingRelease = false;
		const releaseSpy = vi
			.spyOn(registry, "releaseClientLease")
			.mockImplementation((...args: any[]) => {
				originalRelease(...args);
				if (watchingRelease) openReleased.resolve();
			});
		const originalOpen = fs.promises.open;
		let readAttempts = 0;
		const readSpy = vi.spyOn(fs.promises, "open").mockImplementation(((
			target: any,
			...args: any[]
		) => {
			if (target === file) readAttempts += 1;
			return (originalOpen as (...a: any[]) => Promise<any>).call(
				fs.promises,
				target,
				...args,
			);
		}) as typeof fs.promises.open);
		try {
			gate.resolve();
			await enteredLease.promise;
			await touch(file, content, { sessionId: "other" });
			const live = peekPendingLatePrimaryCoverage().find(
				(pair) => pair.sessionId === "other",
			)!;
			expect(pairStore.pendingPairServed(live)).toBe(true);
			watchingRelease = true;
			releaseLease.resolve();
			await openReleased.promise;
			expect(pairStore.pendingPairGivenUpReason(initial)).toBeUndefined();
			expect(pairStore.pendingPairGivenUpReason(live)).toBeUndefined();
			expect(cold.didOpens).toHaveLength(1);
			expect(readAttempts).toBe(0);
		} finally {
			acquireSpy.mockRestore();
			releaseSpy.mockRestore();
			readSpy.mockRestore();
		}
	}, 30_000);

	it("a late open sent while settle holds its probe delivers the answer in that settle", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-settle-open",
			gate,
			message: "ERR-SETTLE-RACE",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content);
		const pair = peekPendingLatePrimaryCoverage().find(
			(candidate) => candidate.serverId === "cold-settle-open",
		)!;
		const originalRead = service.readCachedDiagnosticsForServers.bind(service);
		const enteredProbe = deferred<void>();
		const releaseProbe = deferred<void>();
		let pauseFirst = true;
		const readSpy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(async (filePath, serverIds) => {
				if (
					pauseFirst &&
					filePath === file &&
					serverIds.has("cold-settle-open")
				) {
					pauseFirst = false;
					enteredProbe.resolve();
					await releaseProbe.promise;
				}
				return originalRead(filePath, serverIds);
			});
		try {
			markEdit();
			const settling = collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "cold",
				signal: undefined,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: false,
			});
			await enteredProbe.promise;
			gate.resolve();
			const opened = await until(() => cold.didOpens.length > 0, 5_000);
			expect(opened).toBe(true);
			await waitForPublished("cold-settle-open", file, 0);
			releaseProbe.resolve();
			const text = await settling;
			expect(text).toContain("ERR-SETTLE-RACE");
			expect(text?.match(/ERR-SETTLE-RACE/g) ?? []).toHaveLength(1);
			// The pair's own served status no longer replaces the claimed object.
			expect(pair).toBeDefined();
		} finally {
			readSpy.mockRestore();
		}
	}, 30_000);

	it("a newer touch during the settle probe keeps its own pair for the next reader", async () => {
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-settle-replaced",
			gate,
			message: "ERR-SETTLE-NEW",
		});
		register([cold.server]);
		const first = "export const a: number = 1;\n";
		const second = "export const a: number = 2;\n";
		await touchWritten(first);
		const oldPair = peekPendingLatePrimaryCoverage().find(
			(candidate) => candidate.serverId === "cold-settle-replaced",
		)!;
		const originalRead = service.readCachedDiagnosticsForServers.bind(service);
		const enteredProbe = deferred<void>();
		const releaseProbe = deferred<void>();
		let pauseFirst = true;
		const readSpy = vi
			.spyOn(service, "readCachedDiagnosticsForServers")
			.mockImplementation(async (filePath, serverIds) => {
				if (
					pauseFirst &&
					filePath === file &&
					serverIds.has("cold-settle-replaced")
				) {
					pauseFirst = false;
					enteredProbe.resolve();
					await releaseProbe.promise;
				}
				return originalRead(filePath, serverIds);
			});
		try {
			markEdit();
			const settling = collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "cold",
				signal: undefined,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: false,
			});
			await enteredProbe.promise;
			await touchWritten(second);
			const newerPair = peekPendingLatePrimaryCoverage().find(
				(candidate) => candidate.serverId === "cold-settle-replaced",
			)!;
			expect(newerPair).not.toBe(oldPair);
			gate.resolve();
			const opened = await until(() => cold.didOpens.length > 0, 5_000);
			expect(opened).toBe(true);
			await waitForPublished("cold-settle-replaced", file, 0);
			releaseProbe.resolve();
			expect(await settling).toBeUndefined();
			const left = peekPendingLatePrimaryCoverage().find(
				(candidate) => candidate.serverId === "cold-settle-replaced",
			)!;
			expect(left).toBe(newerPair);
			expect(left.markedAtMs).toBe(newerPair.markedAtMs);
			const next = await collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: "cold",
				signal: undefined,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: false,
			});
			expect(next).toContain("ERR-SETTLE-NEW");
		} finally {
			readSpy.mockRestore();
		}
	}, 30_000);
	it("a waiting edit saves on a save-only server another session opened read-only first", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-readonly-save",
			gate,
			save: true,
			saveOnly: true,
			message: "COLD-READONLY-SAVE-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content, { saved: true });
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		const enteredRoot = deferred<void>();
		const releaseRoot = deferred<void>();
		let rootCalls = 0;
		(cold.server as any).root = async () => {
			rootCalls += 1;
			if (rootCalls === 1) {
				enteredRoot.resolve();
				await releaseRoot.promise;
			}
			return env.tmpDir;
		};
		gate.resolve();
		await enteredRoot.promise;
		await readOnlyOpen(content);
		const readerOpened = await until(() => cold.didOpens.length > 0, 2_000);
		expect(readerOpened).toBe(true);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didSaves).toHaveLength(0);
		releaseRoot.resolve();
		const saved = await until(() => cold.didSaves.length > 0, 5_000);
		expect(saved).toBe(true);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.texts).toEqual([content]);
		await waitForPublished("cold-readonly-save", file, 0);
		markEdit();
		const text = await turnEnd();
		expect(text).toContain("COLD-READONLY-SAVE-ERR");
		expect(await gapRows("cold-readonly-save")).toEqual([]);
	}, 30_000);

	it("a waiting edit pulls on a pull server another session opened read-only first", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-readonly-pull",
			gate,
			pull: true,
			message: "COLD-READONLY-PULL-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content, { saved: true });
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		const enteredRoot = deferred<void>();
		const releaseRoot = deferred<void>();
		let rootCalls = 0;
		(cold.server as any).root = async () => {
			rootCalls += 1;
			if (rootCalls === 1) {
				enteredRoot.resolve();
				await releaseRoot.promise;
			}
			return env.tmpDir;
		};
		gate.resolve();
		await enteredRoot.promise;
		await readOnlyOpen(content);
		const readerOpened = await until(() => cold.didOpens.length > 0, 2_000);
		expect(readerOpened).toBe(true);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.pulls).toHaveLength(0);
		releaseRoot.resolve();
		const pulled = await until(() => cold.pulls.length > 0, 5_000);
		expect(pulled).toBe(true);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.pulls).toHaveLength(1);
		expect(cold.didSaves).toEqual([]);
		expect(cold.texts).toEqual([content]);
		await waitForPublished("cold-readonly-pull", file, 0);
		markEdit();
		const text = await turnEnd();
		expect(text).toContain("COLD-READONLY-PULL-ERR");
		expect(await gapRows("cold-readonly-pull")).toEqual([]);
	}, 30_000);
	it("another session opening read-only before the late open still gets its save", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const cold = coldServer({
			id: "cold-readonly-pre-save",
			gate,
			save: true,
			saveOnly: true,
			message: "COLD-READONLY-PRE-SAVE-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		writeDisk(content);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		expect(cold.didSaves).toEqual([]);
		markPendingLatePrimaryCoverage(
			file,
			["cold-readonly-pre-save"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(file, "cold-readonly-pre-save");
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.texts).toEqual([content]);
		await waitForPublished("cold-readonly-pre-save", file, 0);
		markEdit();
		const text = await turnEnd();
		expect(text).toContain("COLD-READONLY-PRE-SAVE-ERR");
	}, 30_000);

	it("a save-only late open on an includeText server carries the text the server holds", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "cold-readonly-pre-save-text";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			includeText: true,
			message: "COLD-READONLY-PRE-SAVE-TEXT-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		writeDisk(content);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		expect(cold.didSaves).toEqual([]);
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.didSaves[0]?.text).toBe(content);
	}, 30_000);

	it("a save owed after an unsaved round trip back to saved bytes sends once", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "cold-saved-hash-restore";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			saveOnly: true,
			message: "COLD-SAVED-HASH-RESTORE-ERR",
		});
		register([cold.server]);
		const savedText = "export const a: number = 1;\n";
		const unsavedText = "export const a: number = 2;\n";
		writeDisk(savedText);
		expect(await service.getClientForFile(file)).toBeDefined();
		await touch(file, savedText, {
			saved: true,
			diagnostics: "none",
			collectDiagnostics: false,
		});
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		writeDisk(unsavedText);
		await readOnlyOpen(unsavedText);
		expect(await until(() => cold.texts.length === 2, 2_000)).toBe(true);
		writeDisk(savedText);
		await readOnlyOpen(savedText);
		expect(await until(() => cold.texts.length === 3, 2_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.didSaves.length === 2, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(2);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId && pair.sessionId === "cold",
				)!,
			),
		).toBe(true);
		// A second save asked for the same bytes sends nothing. Asked at the client,
		// because the reconcile stops earlier when the document is already open.
		const client = [...(service as any).state.clients.values()][0];
		const repeated = await client.notify.save(file, true, savedText);
		expect(repeated?.save).toBe("satisfied");
		expect(cold.didSaves).toHaveLength(2);
	}, 30_000);

	it("a refused didSave on the open branch retries with the text on an includeText server", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "cold-did-save-open-refused-text";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			includeText: true,
			message: "COLD-DID-SAVE-OPEN-TEXT-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		writeDisk(content);
		expect(await service.getClientForFile(file)).toBeDefined();
		await service.openFile(file, content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const client = [...(service as any).state.clients.values()][0] as any;
		const restore = failDidSave(client);
		try {
			await service.reconcilePendingPrimaryOpen(file, serverId);
			expect(cold.didSaves).toHaveLength(0);
		} finally {
			restore();
		}
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.didSaves[0]?.text).toBe(editText);
		expect(cold.texts).toEqual([content, editText]);
	}, 30_000);

	it("a save-only late open on a server without includeText sends no text", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "cold-readonly-pre-save-no-text";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			message: "COLD-READONLY-PRE-SAVE-NO-TEXT-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		writeDisk(content);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.didSaves[0]?.text).toBeUndefined();
	}, 30_000);

	it("a debounced saved touch on an includeText server carries the text", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "cold-debounced-save-text";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			includeText: true,
			message: "COLD-DEBOUNCED-SAVE-TEXT-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		writeDisk(content);
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		expect(cold.didSaves).toEqual([]);
		await touch(file, content, {
			saved: true,
			diagnostics: "none",
			collectDiagnostics: false,
		});
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.didSaves[0]?.text).toBe(content);
	}, 30_000);

	it("another session opening read-only before the late open still gets its pull", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const cold = coldServer({
			id: "cold-readonly-pre-pull",
			gate,
			pull: true,
			message: "COLD-READONLY-PRE-PULL-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		writeDisk(content);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		expect(cold.pulls).toEqual([]);
		markPendingLatePrimaryCoverage(
			file,
			["cold-readonly-pre-pull"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(file, "cold-readonly-pre-pull");
		expect(await until(() => cold.pulls.length > 0, 5_000)).toBe(true);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.pulls).toHaveLength(1);
		expect(cold.didSaves).toEqual([]);
		expect(cold.texts).toEqual([content]);
		await waitForPublished("cold-readonly-pre-pull", file, 0);
		markEdit();
		const text = await turnEnd();
		expect(text).toContain("COLD-READONLY-PRE-PULL-ERR");
	}, 30_000);

	it("an open document with older text receives the edit's text before the late save", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-readonly-older",
			gate,
			save: true,
			saveOnly: true,
			message: "COLD-READONLY-OLDER-ERR",
		});
		register([cold.server]);
		const oldText = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		await touchWritten(editText, { saved: true });
		const enteredRoot = deferred<void>();
		const releaseRoot = deferred<void>();
		let rootCalls = 0;
		(cold.server as any).root = async () => {
			rootCalls += 1;
			if (rootCalls === 1) {
				enteredRoot.resolve();
				await releaseRoot.promise;
			}
			return env.tmpDir;
		};
		gate.resolve();
		await enteredRoot.promise;
		await readOnlyOpen(oldText);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		expect(cold.didOpens[0]?.text).toBe(oldText);
		releaseRoot.resolve();
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.texts).toEqual([oldText, editText]);
		expect(cold.saveTexts).toEqual([editText]);
	}, 30_000);

	it("an open document whose answer never comes tells once and sends its save once", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-readonly-no-answer",
			gate,
			save: true,
			quietOpen: true,
			message: "COLD-READONLY-NO-ANSWER-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content, { saved: true });
		const enteredRoot = deferred<void>();
		const releaseRoot = deferred<void>();
		let rootCalls = 0;
		(cold.server as any).root = async () => {
			rootCalls += 1;
			if (rootCalls === 1) {
				enteredRoot.resolve();
				await releaseRoot.promise;
			}
			return env.tmpDir;
		};
		gate.resolve();
		await enteredRoot.promise;
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		releaseRoot.resolve();
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		expect(
			await until(
				() =>
					pendingPairServed(
						peekPendingLatePrimaryCoverage().find(
							(pair) => pair.serverId === "cold-readonly-no-answer",
						)!,
					),
				5_000,
			),
		).toBe(true);
		await service.reconcilePendingPrimaryOpen(file, "cold-readonly-no-answer");
		expect(cold.didSaves).toHaveLength(1);
		for (let turn = 0; turn < MAX_LATE_AUX_REARMS + 1; turn += 1) {
			markEdit();
			await turnEnd();
		}
		const line = missingLine();
		expect(line).toContain("No current answer from cold-readonly-no-answer");
		expect(await gapRows("cold-readonly-no-answer")).toHaveLength(1);
		expect(cold.didSaves).toHaveLength(1);
		markEdit();
		await turnEnd();
		expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
		expect(await gapRows("cold-readonly-no-answer")).toHaveLength(1);
	}, 30_000);

	it("a single-session late open sends exactly one open, one save and one pull", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		const cold = coldServer({
			id: "cold-single-open",
			gate,
			save: true,
			pull: true,
			message: "COLD-SINGLE-OPEN-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		await touchWritten(content, { saved: true });
		gate.resolve();
		expect(await until(() => cold.didOpens.length > 0, 5_000)).toBe(true);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(await until(() => cold.pulls.length > 0, 5_000)).toBe(true);
		const client = [...(service as any).state.clients.values()][0] as any;
		await client.pingLiveness?.(5_000);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.pulls).toHaveLength(1);
		expect(holderStamp(file)).toBeGreaterThan(0);
		await waitForPublished("cold-single-open", file, 0);
		markEdit();
		const text = await turnEnd();
		expect(text).toContain("COLD-SINGLE-OPEN-ERR");
	}, 30_000);

	it("a newer edit during the late open's read is not overwritten by the older text", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const cold = coldServer({
			id: "cold-stamp",
			gate,
			save: true,
			message: "COLD-STAMP-ERR",
		});
		register([cold.server]);
		const openText = "export const a: number = 1;\n";
		const readText = "export const a: number = 2;\n";
		const newText = "export const a: number = 3;\n";
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(openText);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(readText);
		markPendingLatePrimaryCoverage(
			file,
			["cold-stamp"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const client = [...(service as any).state.clients.values()][0] as any;
		const originalOpen = client.notify.open.bind(client.notify);
		const entered = deferred<void>();
		const release = deferred<void>();
		let paused = false;
		const openSpy = vi
			.spyOn(client.notify, "open")
			.mockImplementation(async (...args: any[]) => {
				if (!paused && args[1] === readText) {
					paused = true;
					entered.resolve();
					await release.promise;
				}
				return originalOpen(...args);
			});
		try {
			const reconciling = service.reconcilePendingPrimaryOpen(
				file,
				"cold-stamp",
			);
			await entered.promise;
			writeDisk(newText);
			await service.touchFile(file, newText, {
				diagnostics: "none",
				collectDiagnostics: false,
				clientScope: "primary",
				source: "resync",
				maxClientWaitMs: 50,
				sessionId: "other",
				saved: false,
				readStamp: performance.now(),
			});
			await client.pingLiveness?.(5_000);
			release.resolve();
			await reconciling;
			await client.pingLiveness?.(5_000);
			expect(cold.texts.at(-1)).toBe(newText);
			expect(
				pendingPairServed(
					peekPendingLatePrimaryCoverage().find(
						(pair) => pair.serverId === "cold-stamp",
					)!,
				),
			).toBe(false);
		} finally {
			release.resolve();
			openSpy.mockRestore();
		}
		await service.reconcilePendingPrimaryOpen(file, "cold-stamp");
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.texts.at(-1)).toBe(newText);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === "cold-stamp",
				)!,
			),
		).toBe(true);
	}, 30_000);

	it("a late open sends to the leased primary, not the first primary in registration order", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const owedGate = deferred<void>();
		owedGate.resolve();
		const owed = coldServer({
			id: "cold-owed",
			gate: owedGate,
			save: true,
			message: "COLD-OWED-ERR",
		});
		const otherGate = deferred<void>();
		otherGate.resolve();
		const other = coldServer({
			id: "cold-other",
			gate: otherGate,
			message: "COLD-OTHER-ERR",
		});
		const content = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		writeDisk(editText);
		register([owed.server]);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => owed.didOpens.length > 0, 2_000)).toBe(true);
		register([other.server, owed.server]);
		expect(await service.getClientForFile(file)).toBeDefined();
		expect([...(service as any).state.clients.values()]).toHaveLength(2);
		markPendingLatePrimaryCoverage(
			file,
			["cold-owed"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const announceSpy = vi.spyOn(
			(service as any).fileChanges,
			"announceToSiblings",
		);
		const markTouchedSpy = vi.spyOn(service as any, "markTouched");
		const ensureSpy = vi.spyOn(
			(service as any).clientRegistry,
			"ensureClientForServer",
		);
		try {
			await service.reconcilePendingPrimaryOpen(file, "cold-owed");
			expect(announceSpy).not.toHaveBeenCalled();
			expect(markTouchedSpy).not.toHaveBeenCalled();
			expect(ensureSpy).not.toHaveBeenCalled();
		} finally {
			announceSpy.mockRestore();
			markTouchedSpy.mockRestore();
			ensureSpy.mockRestore();
		}
		const owedClient = [...(service as any).state.clients.values()].find(
			(c: any) => c.serverId === "cold-owed",
		) as any;
		await owedClient.pingLiveness?.(5_000);
		expect(owed.didSaves).toHaveLength(1);
		expect(owed.didOpens).toHaveLength(1);
		expect(owed.texts.at(-1)).toBe(editText);
		expect(other.didOpens).toEqual([]);
		expect(other.texts).toEqual([]);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === "cold-owed",
				)!,
			),
		).toBe(true);
	}, 30_000);

	it("a refused or rejected late open send is not marked served, asks no pull, and retries at the next reconcile", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const cold = coldServer({
			id: "cold-reject",
			gate,
			save: true,
			pull: true,
			message: "COLD-REJECT-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		markPendingLatePrimaryCoverage(
			file,
			["cold-reject"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const client = [...(service as any).state.clients.values()][0] as any;
		const originalOpen = client.notify.open.bind(client.notify);
		let attempt = 0;
		const openSpy = vi
			.spyOn(client.notify, "open")
			.mockImplementation((...args: any[]) => {
				attempt += 1;
				if (attempt === 1) return Promise.resolve(false);
				if (attempt === 2) {
					return Promise.reject(new Error("PROBE: rejected write"));
				}
				return originalOpen(...args);
			});
		try {
			await service.reconcilePendingPrimaryOpen(file, "cold-reject");
			expect(
				pendingPairServed(
					peekPendingLatePrimaryCoverage().find(
						(pair) => pair.serverId === "cold-reject",
					)!,
				),
			).toBe(false);
			expect(cold.didSaves).toHaveLength(0);
			expect(cold.pulls).toHaveLength(0);
			expect(cold.texts).toEqual([content]);
			await service.reconcilePendingPrimaryOpen(file, "cold-reject");
		} finally {
			openSpy.mockRestore();
		}
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === "cold-reject",
				)!,
			),
		).toBe(false);
		expect(cold.didSaves).toHaveLength(0);
		expect(cold.pulls).toHaveLength(0);
		expect(cold.texts).toEqual([content]);
		await service.reconcilePendingPrimaryOpen(file, "cold-reject");
		expect(await until(() => cold.pulls.length > 0, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.texts.at(-1)).toBe(editText);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === "cold-reject",
				)!,
			),
		).toBe(true);
	}, 30_000);

	it("a failed standalone late save is not marked served and retries at the next reconcile", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const gate = deferred<void>();
		gate.resolve();
		const cold = coldServer({
			id: "cold-save-retry",
			gate,
			save: true,
			message: "COLD-SAVE-RETRY-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		writeDisk(content);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		markPendingLatePrimaryCoverage(
			file,
			["cold-save-retry"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const client = [...(service as any).state.clients.values()][0] as any;
		const saveSpy = vi
			.spyOn(client.notify, "save")
			.mockResolvedValueOnce(false);
		try {
			await service.reconcilePendingPrimaryOpen(file, "cold-save-retry");
		} finally {
			saveSpy.mockRestore();
		}
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === "cold-save-retry",
				)!,
			),
		).toBe(false);
		expect(cold.didSaves).toHaveLength(0);
		await service.reconcilePendingPrimaryOpen(file, "cold-save-retry");
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === "cold-save-retry",
				)!,
			),
		).toBe(true);
	}, 30_000);

	it("a timed-out late open send is not marked served and retries at the next reconcile", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		vi.stubEnv("PI_LENS_LSP_NOTIFY_BUDGET_MS", "50");
		const gate = deferred<void>();
		gate.resolve();
		const cold = coldServer({
			id: "cold-timeout",
			gate,
			save: true,
			message: "COLD-TIMEOUT-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		markPendingLatePrimaryCoverage(
			file,
			["cold-timeout"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const client = [...(service as any).state.clients.values()][0] as any;
		const originalOpen = client.notify.open.bind(client.notify);
		let hangOnce = true;
		const openSpy = vi
			.spyOn(client.notify, "open")
			.mockImplementation((...args: any[]) => {
				if (hangOnce) {
					hangOnce = false;
					return new Promise<boolean>(() => {});
				}
				return originalOpen(...args);
			});
		try {
			await service.reconcilePendingPrimaryOpen(file, "cold-timeout");
		} finally {
			openSpy.mockRestore();
			vi.unstubAllEnvs();
		}
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === "cold-timeout",
				)!,
			),
		).toBe(false);
		expect(cold.didSaves).toHaveLength(0);
		expect(cold.texts).toEqual([content]);
		await service.reconcilePendingPrimaryOpen(file, "cold-timeout");
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.texts.at(-1)).toBe(editText);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === "cold-timeout",
				)!,
			),
		).toBe(true);
	}, 30_000);

	it("a late open's landed save makes a dependent's next touch ask again", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const cold = coldServer({
			id: "cold-save-freshness-open",
			gate,
			save: true,
			message: "COLD-DEP-OPEN-ERR",
		});
		register([cold.server]);
		const dependent = path.join(env.tmpDir, "dependent.ts");
		const header = path.join(env.tmpDir, "header.ts");
		const dependentText = "export const dep: number = 1;\n";
		const headerText = "export const header: number = 1;\n";
		fs.writeFileSync(dependent, dependentText);
		fs.writeFileSync(header, headerText);
		const first = await service.touchFile(dependent, dependentText, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "dispatch",
			// Covers the server's start, which can outlast 500 ms (#4909).
			maxClientWaitMs: 10_000,
			sessionId: "reader",
		});
		expect(first?.confirmation).toBe("confirmed");
		expect(first?.diags.length).toBeGreaterThan(0);
		markPendingLatePrimaryCoverage(
			header,
			["cold-save-freshness-open"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		expect(holderStamp(header)).toBe(0);
		await service.reconcilePendingPrimaryOpen(
			header,
			"cold-save-freshness-open",
		);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(holderStamp(header)).toBeGreaterThan(0);
		const client = [...(service as any).state.clients.values()][0] as any;
		const versionBefore = client.getDiagnosticsVersionForPath(dependent);
		const waitSpy = vi.spyOn(client, "waitForDiagnostics");
		try {
			await service.touchFile(dependent, dependentText, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "dispatch",
				maxClientWaitMs: 300,
				sessionId: "reader",
			});
			// The re-check wait waits for the server's NEXT answer: an options
			// `minVersion`, not the stored answer's own version.
			expect(waitSpy).toHaveBeenCalledWith(
				dependent,
				expect.any(Number),
				expect.objectContaining({ minVersion: versionBefore }),
			);
		} finally {
			waitSpy.mockRestore();
		}
	}, 30_000);

	it("a late open's held-bytes save makes a dependent's next touch ask again", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const cold = coldServer({
			id: "cold-save-freshness-skip",
			gate,
			save: true,
			message: "COLD-DEP-SKIP-ERR",
		});
		register([cold.server]);
		const dependent = path.join(env.tmpDir, "dependent.ts");
		const header = path.join(env.tmpDir, "header.ts");
		const dependentText = "export const dep: number = 1;\n";
		const headerText = "export const header: number = 1;\n";
		fs.writeFileSync(dependent, dependentText);
		fs.writeFileSync(header, headerText);
		const first = await service.touchFile(dependent, dependentText, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "dispatch",
			maxClientWaitMs: 500,
			sessionId: "reader",
		});
		expect(first?.confirmation).toBe("confirmed");
		expect(first?.diags.length).toBeGreaterThan(0);
		await service.touchFile(header, headerText, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "dispatch",
			maxClientWaitMs: 500,
			sessionId: "reader",
		});
		markPendingLatePrimaryCoverage(
			header,
			["cold-save-freshness-skip"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		expect(holderStamp(header)).toBe(0);
		await service.reconcilePendingPrimaryOpen(
			header,
			"cold-save-freshness-skip",
		);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didOpens).toHaveLength(2);
		expect(holderStamp(header)).toBeGreaterThan(0);
		const client = [...(service as any).state.clients.values()][0] as any;
		const versionBefore = client.getDiagnosticsVersionForPath(dependent);
		const waitSpy = vi.spyOn(client, "waitForDiagnostics");
		try {
			await service.touchFile(dependent, dependentText, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "dispatch",
				maxClientWaitMs: 300,
				sessionId: "reader",
			});
			expect(waitSpy).toHaveBeenCalledWith(
				dependent,
				expect.any(Number),
				expect.objectContaining({ minVersion: versionBefore }),
			);
		} finally {
			waitSpy.mockRestore();
		}
	}, 30_000);

	it("a refused didSave on the open branch leaves the pair unserved and records no freshness", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "cold-did-save-open-refused";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			message: "COLD-DID-SAVE-OPEN-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		writeDisk(content);
		expect(await service.getClientForFile(file)).toBeDefined();
		await service.openFile(file, content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const client = [...(service as any).state.clients.values()][0] as any;
		const restore = failDidSave(client);
		try {
			await service.reconcilePendingPrimaryOpen(file, serverId);
			expect(
				pendingPairServed(
					peekPendingLatePrimaryCoverage().find(
						(pair) => pair.serverId === serverId,
					)!,
				),
			).toBe(false);
			expect(cold.didSaves).toHaveLength(0);
			expect(holderStamp(file)).toBe(0);
			expect(client.getSentContent?.(file)?.hash).toBe(
				hashDiagnosticContent(editText),
			);
			expect(client.getSentContent?.(file)?.savedHash).not.toBe(
				hashDiagnosticContent(editText),
			);
		} finally {
			restore();
		}
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId,
				)!,
			),
		).toBe(true);
		expect(holderStamp(file)).toBeGreaterThan(0);
		await client.pingLiveness?.(5_000);
		// #6676 r5: the retry sends the refused save alone, never the same text
		// again (a second didChange would clear the answer the server holds).
		expect(cold.texts).toHaveLength(2);
	}, 30_000);

	it("a refused didSave on the save-alone branch leaves the pair unserved and records no freshness", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "cold-did-save-save-alone-refused";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			message: "COLD-DID-SAVE-SAVE-ALONE-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		writeDisk(content);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const client = [...(service as any).state.clients.values()][0] as any;
		const restore = failDidSave(client);
		try {
			await service.reconcilePendingPrimaryOpen(file, serverId);
			expect(
				pendingPairServed(
					peekPendingLatePrimaryCoverage().find(
						(pair) => pair.serverId === serverId,
					)!,
				),
			).toBe(false);
			expect(cold.didSaves).toHaveLength(0);
			expect(holderStamp(file)).toBe(0);
		} finally {
			restore();
		}
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId,
				)!,
			),
		).toBe(true);
		expect(holderStamp(file)).toBeGreaterThan(0);
	}, 30_000);

	it("two sessions on one server share one sent save and its freshness stamp", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "cold-two-sessions-save";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			message: "COLD-TWO-SESSIONS-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		writeDisk(content);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(content);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		for (const sessionId of ["cold", "second"])
			markPendingLatePrimaryCoverage(
				file,
				[serverId],
				Date.now(),
				undefined,
				sessionId,
				undefined,
				undefined,
				undefined,
				{ saved: true, silent: false },
			);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		expect(holderStamp(file)).toBeGreaterThan(0);
		const pairs = peekPendingLatePrimaryCoverage().filter(
			(pair) => pair.serverId === serverId,
		);
		expect(pairs).toHaveLength(2);
		expect(pairs.every((pair) => pendingPairServed(pair))).toBe(true);
	}, 30_000);

	it("a held save leaves the pair unserved and records freshness when the release sends it", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "fsharp";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			quietOpen: true,
			message: "COLD-HELD-ERR",
		});
		register([cold.server]);
		const oldText = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		writeDisk(oldText);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(oldText);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(cold.didOpens).toHaveLength(1);
		expect(cold.didSaves).toHaveLength(0);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId,
				)!,
			),
		).toBe(false);
		expect(holderStamp(file)).toBe(0);
		cold.publish(1);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(holderStamp(file)).toBeGreaterThan(0);
		const stamped = holderStamp(file);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId,
				)!,
			),
		).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		expect(holderStamp(file)).toBe(stamped);
	}, 30_000);

	it("a held save is not pushed again by the next reconcile before its publication", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "fsharp";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			quietOpen: true,
			message: "COLD-HELD-RECONCILE-ERR",
		});
		register([cold.server]);
		const oldText = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		writeDisk(oldText);
		expect(await service.getClientForFile(file)).toBeDefined();
		await service.openFile(file, oldText);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		const client = [...(service as any).state.clients.values()][0] as any;
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.texts.length === 2, 2_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(0);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		await client.pingLiveness?.(5_000);
		expect(cold.texts).toHaveLength(2);
		expect(cold.didSaves).toHaveLength(0);
		cold.publish(1);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		expect(cold.saveTexts).toEqual([editText]);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		await client.pingLiveness?.(5_000);
		expect(cold.texts).toHaveLength(2);
		expect(cold.didSaves).toHaveLength(1);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId,
				)!,
			),
		).toBe(true);
	}, 30_000);

	it("a held save released before the next reconcile serves without a resend", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "fsharp";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			quietOpen: true,
			message: "COLD-HELD-BEFORE-ERR",
		});
		register([cold.server]);
		const oldText = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		writeDisk(oldText);
		expect(await service.getClientForFile(file)).toBeDefined();
		await service.openFile(file, oldText);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		const client = [...(service as any).state.clients.values()][0] as any;
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.texts.length === 2, 2_000)).toBe(true);
		cold.publish(1);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		await client.pingLiveness?.(5_000);
		expect(cold.texts).toHaveLength(2);
		expect(cold.didSaves).toHaveLength(1);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId,
				)!,
			),
		).toBe(true);
	}, 30_000);

	it("a client closed while a save is held receives the text and save on reopen", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "fsharp";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			quietOpen: true,
			message: "COLD-HELD-CLOSED-ERR",
		});
		register([cold.server]);
		const oldText = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		writeDisk(oldText);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(oldText);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(cold.didSaves).toHaveLength(0);
		const client = [...(service as any).state.clients.values()][0] as any;
		await client.closeDocument(file);
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didOpens).toHaveLength(2);
		expect(cold.didSaves).toHaveLength(1);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId,
				)!,
			),
		).toBe(true);
	}, 30_000);

	it("a save on one server at a root does not mark another server's answer stale", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gateA = deferred<void>();
		const gateB = deferred<void>();
		gateA.resolve();
		gateB.resolve();
		const a = coldServer({
			id: "cold-peer-save-a",
			gate: gateA,
			save: true,
			message: "COLD-PEER-A-ERR",
		});
		const b = coldServer({
			id: "cold-peer-save-b",
			gate: gateB,
			save: true,
			message: "COLD-PEER-B-ERR",
		});
		register([a.server, b.server]);
		const dependent = path.join(env.tmpDir, "dependent.ts");
		const header = path.join(env.tmpDir, "header.ts");
		const dependentText = "export const dep: number = 1;\n";
		const headerText = "export const header: number = 1;\n";
		fs.writeFileSync(dependent, dependentText);
		fs.writeFileSync(header, headerText);
		await service.touchFile(dependent, dependentText, {
			diagnostics: "none",
			saved: false,
			clientScope: "all",
			source: "lsp_navigation",
			sessionId: "reader",
		});
		expect(
			await until(() => a.didOpens.length > 0 && b.didOpens.length > 0, 2_000),
		).toBe(true);
		markPendingLatePrimaryCoverage(
			header,
			["cold-peer-save-a"],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		await service.reconcilePendingPrimaryOpen(header, "cold-peer-save-a");
		expect(await until(() => a.didSaves.length > 0, 5_000)).toBe(true);
		const clients = [...(service as any).state.clients.entries()] as Array<
			[string, any]
		>;
		const aClient = clients.find(([key]) =>
			key.startsWith("cold-peer-save-a:"),
		)?.[1];
		const bClient = clients.find(([key]) =>
			key.startsWith("cold-peer-save-b:"),
		)?.[1];
		expect(aClient).toBeDefined();
		expect(bClient).toBeDefined();
		expect(
			(service as any).otherFileSavedAt(aClient, dependent),
		).toBeGreaterThan(0);
		expect((service as any).otherFileSavedAt(bClient, dependent)).toBe(0);
	}, 30_000);

	it("an already-satisfied save serves the pair without a new freshness stamp", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "cold-save-already-satisfied";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			quietOpen: true,
			message: "COLD-ALREADY-ERR",
		});
		register([cold.server]);
		const content = "export const a: number = 1;\n";
		const header = path.join(env.tmpDir, "header.ts");
		fs.writeFileSync(header, content);
		await service.touchFile(header, content, {
			diagnostics: "none",
			collectDiagnostics: false,
			clientScope: "primary",
			source: "dispatch",
			maxClientWaitMs: 500,
			sessionId: "cold",
			saved: true,
		});
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		const firstStamp = holderStamp(header);
		expect(firstStamp).toBeGreaterThan(0);
		vi.useFakeTimers({ toFake: ["Date"], now: firstStamp + 1000 });
		try {
			markPendingLatePrimaryCoverage(
				header,
				[serverId],
				Date.now(),
				undefined,
				"cold",
				undefined,
				undefined,
				undefined,
				{ saved: true, silent: false },
			);
			await service.reconcilePendingPrimaryOpen(header, serverId);
		} finally {
			vi.useRealTimers();
		}
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId,
				)!,
			),
		).toBe(true);
		expect(cold.didSaves).toHaveLength(1);
		expect(holderStamp(header)).toBe(firstStamp);
	}, 30_000);

	it("a refused didSave on the reopen path leaves the pair unserved and records no freshness", async () => {
		resetWorkspaceDiagnosticsCacheSession();
		const gate = deferred<void>();
		gate.resolve();
		const serverId = "docker-official";
		const cold = coldServer({
			id: serverId,
			gate,
			save: true,
			quietOpen: true,
			message: "COLD-REOPEN-ERR",
		});
		register([cold.server]);
		const oldText = "export const a: number = 1;\n";
		const editText = "export const a: number = 2;\n";
		writeDisk(oldText);
		expect(await service.getClientForFile(file)).toBeDefined();
		await readOnlyOpen(oldText);
		expect(await until(() => cold.didOpens.length > 0, 2_000)).toBe(true);
		writeDisk(editText);
		markPendingLatePrimaryCoverage(
			file,
			[serverId],
			Date.now(),
			undefined,
			"cold",
			undefined,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const client = [...(service as any).state.clients.values()][0] as any;
		const restore = failDidSave(client);
		try {
			await service.reconcilePendingPrimaryOpen(file, serverId);
			expect(await until(() => cold.didOpens.length >= 2, 2_000)).toBe(true);
			expect(cold.didOpens).toHaveLength(2);
			expect(cold.didSaves).toHaveLength(0);
			expect(
				pendingPairServed(
					peekPendingLatePrimaryCoverage().find(
						(pair) => pair.serverId === serverId,
					)!,
				),
			).toBe(false);
			expect(holderStamp(file)).toBe(0);
		} finally {
			restore();
		}
		await service.reconcilePendingPrimaryOpen(file, serverId);
		expect(await until(() => cold.didSaves.length > 0, 5_000)).toBe(true);
		expect(cold.didOpens).toHaveLength(2);
		expect(
			pendingPairServed(
				peekPendingLatePrimaryCoverage().find(
					(pair) => pair.serverId === serverId,
				)!,
			),
		).toBe(true);
		expect(holderStamp(file)).toBeGreaterThan(0);
	}, 30_000);
});
