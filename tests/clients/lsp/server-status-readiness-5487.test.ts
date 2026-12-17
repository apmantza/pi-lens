// flake-shape: real-process-spawn — the order of the readiness notice, the empty pull and the empty publish comes from a real server over stdio; a stub cannot send that sequence
// flake-shape: elapsed-time-assertion — a fake clock cannot time the child’s replies. A failed load must return promptly, silence after loading must not restart the budget, and the #6114 replacement must finish below 1000 ms rather than at the 1500 ms deadline, excluding a measured worker pause.
// flake-shape: raw-timer-wait — the two clean-signal probe cases (#6014) sleep on the real clock between touches and poll for a pull that lands after the touch, against a fixture server whose loading window is wall-clock; they assert the mode written, not elapsed time
/**
 * #5487: a cold rust-analyzer touch read clean while the server was still
 * loading.
 *
 * Recurrence this file prevents: rust-analyzer answers `textDocument/diagnostic`
 * with an empty authoritative report (and publishes an empty set) about 12 ms
 * after the request while it loads its workspace, and pi-lens read that as a
 * clean file: 2 of 5 cold `pilens_diagnostics` calls on a file with a real
 * E0308 returned `clean=1` (review of #5486, F3). The server announces its
 * readiness through `experimental/serverStatus` (`quiescent`) to a client that
 * asks for it in `CLIENT_CAPABILITIES.experimental`.
 *
 * The real `LSPService` and `createLSPClient` run over the fixture server
 * (`tests/fixtures/fake-lsp-server.mjs`, `FAKE_LSP_LOADING_*`), which models
 * that cold start: empty answers until its loading window ends, and the status
 * notices only when the client asked. The server id is not in the strategy
 * table, so the touch budget is the default 1500 ms (a case caps it lower).
 * Ordering is by the fixture's own window and the touch's budget, never a
 * sleep in the test.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBoundedTelemetry } from "../../../clients/bounded-telemetry.js";
import { CacheManager } from "../../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { computeCascadeForFile } from "../../../clients/dispatch/integration.js";
import {
	clearLatencyLog,
	flushLatencyLog,
	getLatencyLogPath,
} from "../../../clients/latency-logger.js";
import {
	checkCrossProcessLspBudget,
	_resetLspBudgetDecisionForTests,
} from "../../../clients/lsp-budget.js";
import { _resetInstanceRegistryEnabledForTests } from "../../../clients/instance-registry.js";
import { createLSPClient } from "../../../clients/lsp/client.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { MarksmanServer } from "../../../clients/lsp/servers/simple.js";
import { LSPService } from "../../../clients/lsp/index.js";
import type { LSPProcess } from "../../../clients/lsp/launch.js";
import type { LSPServerInfo } from "../../../clients/lsp/server.js";
import {
	markPendingAuxiliaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../../clients/lsp/pending-aux-coverage.js";
import {
	normalizeLoggedPath,
	normalizeMapKey,
} from "../../../clients/path-utils.js";
import { RuntimeCoordinator } from "../../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../../clients/runtime-turn.js";
import { createProbeFixture } from "../../../scripts/lib/probe-fixture.mjs";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { installLspService } from "../../support/lsp-service-seam.js";
import { makeLspServiceDouble } from "../../support/lsp-service-double.js";
import { readNdjsonRows } from "../../support/ndjson-rows.js";
import { measureMaxSyncBlockMs } from "../../support/perf-harness.js";
import { waitFor } from "../interleaving-kit.js";
import { removeTempDirSync } from "../test-utils.js";

const { getServersForFileWithConfig } = vi.hoisted(() => ({
	getServersForFileWithConfig: vi.fn(),
}));

/** The fixture finds an error in any document without this marker. */
const DIRTY = "let v: Vec<i32> = 1;\n";
const CLEAN = "// fake-lsp-clean\nfn main() {}\n";

/** The durable `latency.log` rows of the gated phase, drained first (shape 67). */
async function gatedRows() {
	await flushLatencyLog();
	return readNdjsonRows<{ phase?: string; metadata?: Record<string, unknown> }>(
		getLatencyLogPath(),
	).rows.filter((row) => row.phase === "lsp_server_loading_gated");
}

function gatedLedgerCount(): number {
	return (
		getDegradationSummary().find(
			(entry) => entry.kind === "lsp-server-loading-gated",
		)?.count ?? 0
	);
}

describe("a server that is still loading is not a clean file (#5487)", () => {
	let tmp: string;
	let service: LSPService;
	const procs: LSPProcess[] = [];
	// The durable sink is off in test mode; the rows case turns it on.
	const writeDurableLatencyRows = () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
	};

	beforeEach(() => {
		_setServersForFileForTests(getServersForFileWithConfig);
		tmp = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-status-5487-")),
		);
		resetDegradationLedger();
		resetBoundedTelemetry();
		clearLatencyLog();
		service = new LSPService();
	});
	afterEach(async () => {
		_resetLspBudgetDecisionForTests();
		_resetInstanceRegistryEnabledForTests();
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		vi.unstubAllEnvs();
		await service.shutdown();
		procs.length = 0;
		removeTempDirSync(tmp);
	});

	async function spawnFixture(fixtureEnv: Record<string, string>) {
		const proc = await spawnFakeLspServer({
			cwd: tmp,
			env: { ...process.env, ...fixtureEnv },
		});
		procs.push(proc);
		return proc;
	}

	/** One pull-mode "rust" server on `.fkr` files whose fixture env is `fixtureEnv`. */
	function register(
		fixtureEnv: Record<string, string>,
		extension = ".fkr",
		serverId = "fake-rust",
	): string {
		const filePath = path.join(tmp, `main${extension}`);
		const server = {
			id: serverId,
			name: "fake-rust",
			extensions: [extension],
			idleEviction: "resident",
			// The cascade reads a TypeScript neighbour from the client's store.
			autoPropagateDiagnostics: extension === ".ts",
			root: async () => tmp,
			spawn: async () => ({
				process: await spawnFixture(fixtureEnv),
				source: "test",
			}),
		};
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(extension) ? [server] : [],
		);
		return filePath;
	}

	const touch = (
		filePath: string,
		content: string,
		extra: { maxDiagnosticsWaitMs?: number } = {},
	) => {
		fs.writeFileSync(filePath, content);
		return service.touchFile(filePath, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "dispatch",
			...extra,
		});
	};

	// #6110: an empty publish is narrower evidence than the pull still due.
	it.each([1200, 1500, 3000])(
		"an empty push cannot replace the pull due at %i ms (#6110)",
		async (delay) => {
			writeDurableLatencyRows();
			const filePath = register({
				FAKE_LSP_PUBLISH_SEQUENCE: "empty",
				FAKE_LSP_PUBLISH_SEQUENCE_FIRST_MS: "60",
				FAKE_LSP_DELAY_FIRST_PULL: "1",
				FAKE_LSP_DELAY_AFTER_FIRST_PULL_MS: String(delay),
			});
			const result = await touch(filePath, DIRTY);
			if (delay === 1200) {
				expect(result?.diags).toEqual([
					expect.objectContaining({ code: "FAKE1001" }),
				]);
				expect(result?.confirmation).toBe("confirmed");
			} else {
				expect(result?.inconclusive).toBe(true);
				expect(result?.inconclusiveServerIds).toEqual(["fake-rust"]);
				await flushLatencyLog();
				const { rows, skipped } = readNdjsonRows<{
					phase?: string;
					metadata?: Record<string, unknown>;
				}>(getLatencyLogPath());
				expect(skipped).toBe(0);
				expect(rows).toContainEqual(
					expect.objectContaining({
						phase: "lsp_diagnostics_timeout",
						metadata: expect.objectContaining({
							unansweredServerIds: ["fake-rust"],
							attributedToPrimary: true,
						}),
					}),
				);
			}
		},
		30_000,
	);

	it.each(["", "dirty"])(
		"an unanswered pull keeps the %s push control (#6110)",
		async (push) => {
			const filePath = register({
				FAKE_LSP_PUBLISH_SEQUENCE: push,
				FAKE_LSP_PUBLISH_SEQUENCE_FIRST_MS: "60",
				FAKE_LSP_DELAY_FIRST_PULL: "1",
				FAKE_LSP_DELAY_AFTER_FIRST_PULL_MS: "3000",
			});
			const result = await touch(filePath, DIRTY);
			if (push) expect(result?.confirmation).toBe("confirmed");
			else expect(result?.inconclusive).toBe(true);
			if (push)
				expect(result?.diags).toEqual([
					expect.objectContaining({ code: "P3310" }),
				]);
			else expect(result?.inconclusiveServerIds).toEqual(["fake-rust"]);
		},
		30_000,
	);

	// Before the fix the first pull's empty report was the verdict: `diags` [],
	// `confirmation: "confirmed"`, while the server was still loading.
	it("returns the error once the server reports quiescent, not a clean read", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "500",
			FAKE_LSP_LOADING_REFRESH: "1",
			FAKE_LSP_LOADING_PUSH_EMPTY: "1",
		});
		const result = await touch(filePath, DIRTY);

		expect(result?.diags).toEqual([
			expect.objectContaining({ code: "FAKE1001" }),
		]);
		expect(result?.inconclusive).not.toBe(true);
		expect(result?.confirmation).toBe("confirmed");
	}, 30_000);

	// Same cold start, a budget that ends first: the touch must say it does not
	// know, with the cause, instead of the clean read the empty answer would give.
	it("reports inconclusive with a loading reason when the budget ends first", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "20000",
			FAKE_LSP_LOADING_REFRESH: "1",
			FAKE_LSP_LOADING_PUSH_EMPTY: "1",
		});
		const result = await touch(filePath, DIRTY, { maxDiagnosticsWaitMs: 600 });

		expect(result?.diags).toEqual([]);
		expect(result?.inconclusive).toBe(true);
		expect(result?.inconclusiveReason).toBe("server-loading");
		expect(result?.inconclusiveServerIds).toEqual(["fake-rust"]);
		expect(result?.confirmation).not.toBe("confirmed");
	}, 30_000);

	it("confirms a genuinely clean file only after the server is quiescent, and a warm touch is not gated again", async () => {
		const filePath = register({ FAKE_LSP_LOADING_MS: "500" });

		const cold = await touch(filePath, CLEAN);
		expect(cold?.diags).toEqual([]);
		expect(cold?.confirmation).toBe("confirmed");
		const gatedAfterCold = gatedLedgerCount();
		expect(gatedAfterCold).toBeGreaterThan(0);

		const warm = await touch(filePath, `${CLEAN}// edit\n`);
		expect(warm?.confirmation).toBe("confirmed");
		expect(gatedLedgerCount()).toBe(gatedAfterCold);
	}, 30_000);

	// The recurrence guard for observability: many gated pulls, one record per
	// server per session, every occurrence counted in the ledger.
	it("writes one gated record per server per session while the ledger counts every occurrence", async () => {
		writeDurableLatencyRows();
		clearLatencyLog();
		const filePath = register({
			FAKE_LSP_LOADING_MS: "20000",
			FAKE_LSP_LOADING_REFRESH: "1",
			FAKE_LSP_LOADING_PUSH_EMPTY: "1",
		});
		await touch(filePath, DIRTY, { maxDiagnosticsWaitMs: 400 });
		await touch(filePath, `${DIRTY}// again\n`, { maxDiagnosticsWaitMs: 400 });

		const rows = await gatedRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.metadata).toMatchObject({
			serverId: "fake-rust",
			quiescent: false,
		});
		expect(gatedLedgerCount()).toBeGreaterThan(1);
	}, 30_000);

	// rust-analyzer cancels the pulls it had queued when it goes quiescent
	// (-32802, measured on 1.99.1). The first pull after the wait is such a pull:
	// it must be asked again, not read as a server that went silent.
	it("asks again when the first pull after quiescence is cancelled", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "500",
			FAKE_LSP_LOADING_CANCEL_FIRST_PULL_AFTER: "1",
		});
		const result = await touch(filePath, DIRTY);

		expect(result?.diags).toEqual([
			expect.objectContaining({ code: "FAKE1001" }),
		]);
		expect(result?.confirmation).toBe("confirmed");
	}, 30_000);

	// The whole loading window passes inside one pull's flight: status false,
	// status true, then the empty reply it computed while loading. No status reads
	// loading when the reply is processed, so only the changed revision tells the
	// reply was not given by a ready server.
	it("distrusts an empty reply that was in flight across a status change", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "20000",
			FAKE_LSP_LOADING_FLIP_AROUND_FIRST_PULL: "1",
		});
		const result = await touch(filePath, DIRTY);

		expect(result?.diags).toEqual([
			expect.objectContaining({ code: "FAKE1001" }),
		]);
		expect(result?.confirmation).toBe("confirmed");
	}, 30_000);

	// A ready server that repeats its unchanged notice before each answer is not
	// changing readiness: a repeat must not read as a status change, or every pull
	// in flight across one is asked again and a warm touch never settles.
	it("does not treat a repeated quiescent notice as a status change", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "300",
			FAKE_LSP_LOADING_REPEAT_STATUS: "1",
		});
		const result = await touch(filePath, CLEAN);

		expect(result?.diags).toEqual([]);
		expect(result?.inconclusive).not.toBe(true);
		expect(result?.confirmation).toBe("confirmed");
	}, 30_000);

	// The gate applies only to a server that announces. This shape (loads, answers
	// empty, announces nothing) is today's behaviour and must not move: it is the
	// "every other server keeps its behaviour" half of the acceptance.
	it("leaves a server that never announces readiness alone", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "20000",
			FAKE_LSP_LOADING_NO_STATUS: "1",
		});
		const result = await touch(filePath, DIRTY);

		expect(result?.diags).toEqual([]);
		expect(result?.confirmation).toBe("confirmed");
		expect(await gatedRows()).toHaveLength(0);
		expect(gatedLedgerCount()).toBe(0);
	}, 30_000);

	// A notice whose `quiescent` is not a boolean says nothing: it must read as
	// "announced nothing", never as loading (a hang) or as ready.
	it("ignores a status notice without a boolean quiescent", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "20000",
			FAKE_LSP_LOADING_MALFORMED_STATUS: "1",
		});
		const result = await touch(filePath, DIRTY);

		expect(result?.confirmation).toBe("confirmed");
		expect(await gatedRows()).toHaveLength(0);
	}, 30_000);

	// Recurrence: a handler that took any notice at face value would let a garbled
	// completion notice replace the real `quiescent:false` and read the server
	// as ready while it is still loading (a false clean).
	it("does not let a garbled notice replace a real loading status", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "500",
			FAKE_LSP_LOADING_MALFORMED_STATUS: "done",
		});
		const result = await touch(filePath, DIRTY, { maxDiagnosticsWaitMs: 1500 });

		expect(result?.inconclusive).toBe(true);
		expect(result?.inconclusiveReason).toBe("server-loading");
		expect(result?.confirmation).not.toBe("confirmed");
	}, 30_000);

	// The server dies while the wait is held on its quiescence: the wait ends
	// with the connection, not at its budget, and the touch is not clean. Nor is
	// it "still loading" (state table of #5495 r3): the last notice a dead server
	// sent says nothing now, and "retry shortly" is the wrong advice for a crash.
	it("ends the wait when the server dies while loading", async () => {
		// The flat env cap is the touch budget (a strategy row's 1500 ms would end
		// the wait first and hide the dead-connection exit).
		process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "60000";
		const filePath = register({ FAKE_LSP_LOADING_MS: "20000" });
		let result: Awaited<ReturnType<typeof touch>> | undefined;
		let settled = false;
		const pending = touch(filePath, DIRTY);
		void pending.then((value) => {
			result = value;
			settled = true;
		});
		await waitFor(() => procs.length === 1 && gatedLedgerCount() > 0, Boolean, {
			timeoutMs: 10_000,
		});
		expect(settled).toBe(false);
		procs[0].process.kill("SIGKILL");

		// The touch budget is 60 s; the wait must end with the connection.
		await waitFor(() => settled, Boolean, { timeoutMs: 10_000 });
		expect(result?.confirmation).not.toBe("confirmed");
		expect(result?.diags).toEqual([]);
		expect(result?.inconclusive).toBe(true);
		expect(result?.inconclusiveReason).toBe("diagnostics-wait");
	}, 40_000);

	// Recurrence (review of #5495, F1): rust-analyzer reports a workspace it
	// could not load (a broken Cargo.toml) as `health:"error"` with
	// `quiescent:true`, and answers every pull empty. The client read that as a
	// ready server's clean file. The failure is its own reason, reported at
	// once (no budget is spent waiting for a manifest nobody is fixing), with the
	// server's message.
	it("reports a failed workspace load as inconclusive with the server's message, at once", async () => {
		writeDurableLatencyRows();
		// The flat env cap is the touch budget (a strategy row's 1500 ms would
		// end the wait first and hide whether a failed load is waited on).
		process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "60000";
		const filePath = register({
			FAKE_LSP_LOADING_MS: "200",
			FAKE_LSP_LOADING_HEALTH: "error",
		});
		const started = Date.now();
		const first = await touch(filePath, DIRTY, {
			maxDiagnosticsWaitMs: 20_000,
		});
		const elapsedMs = Date.now() - started;

		expect(first?.diags).toEqual([]);
		expect(first?.inconclusive).toBe(true);
		expect(first?.inconclusiveReason).toBe("server-load-failed");
		expect(first?.inconclusiveDetail).toBe("Failed to load workspaces.");
		expect(first?.confirmation).not.toBe("confirmed");
		// Loading takes 200 ms; the 20 s budget is not spent on a failed load.
		expect(elapsedMs).toBeLessThan(8_000);

		// A second touch is as inconclusive, and the session has ONE failure record.
		const second = await touch(filePath, CLEAN, {
			maxDiagnosticsWaitMs: 20_000,
		});
		expect(second?.inconclusiveReason).toBe("server-load-failed");
		const failedRows = (await gatedRows()).filter(
			(row) => row.metadata?.loadFailed === true,
		);
		expect(failedRows).toHaveLength(1);
		expect(failedRows[0]?.metadata).toMatchObject({
			serverId: "fake-rust",
			message: "Failed to load workspaces.",
		});
	}, 40_000);

	// `health:"warning"` is a ready server (rust-analyzer says so for proc-macro
	// and build-script problems): its answers stay verdicts. Recurrence (verify
	// of #5495 r2, M13): reading `warning` as a failed load passed with an error
	// file, because a finding passes any gate; only a CLEAN file shows it, as an
	// unconfirmed touch where the server confirmed clean.
	it("treats health warning as ready, so a clean file confirms clean", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "200",
			FAKE_LSP_LOADING_HEALTH: "warning",
		});
		const clean = await touch(filePath, CLEAN);

		expect(clean?.diags).toEqual([]);
		expect(clean?.inconclusive).not.toBe(true);
		expect(clean?.confirmation).toBe("confirmed");

		const dirty = await touch(filePath, DIRTY);
		expect(dirty?.diags).toEqual([
			expect.objectContaining({ code: "FAKE1001" }),
		]);
	}, 30_000);

	// Recurrence (verify of #5495 r2, M14): a server can go from a failed load
	// straight to a healthy one with `quiescent` true throughout. A handler that
	// treated that notice as a repeat kept the failed state, and every later
	// clean file read as a failed load until a restart.
	it("clears a failed load when the server reports healthy without a loading phase", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "200",
			FAKE_LSP_LOADING_HEALTH: "error",
			FAKE_LSP_LOADING_HEALTH_RECOVERS: "1",
		});
		const failed = await touch(filePath, CLEAN);
		expect(failed?.inconclusiveReason).toBe("server-load-failed");

		const fixed = await touch(
			filePath,
			`${CLEAN}// fake-lsp-workspace-fixed
`,
		);
		expect(fixed?.inconclusive).not.toBe(true);
		expect(fixed?.diags).toEqual([]);
		expect(fixed?.confirmation).toBe("confirmed");
	}, 30_000);

	// Recurrence (review of #5495, F6): a loading server's empty report that
	// carries a finding for ANOTHER document (`relatedDocuments`) was stored as
	// the answer and the file read clean while the server was loading. The gate
	// only sees such a reply when the request left before the client read any
	// notice, which is rust-analyzer's real cold order: the fixture holds its
	// `quiescent:false` until the first pull and sends it just before the reply.
	// With the notice sent at `initialized` instead, the client usually read it
	// first and never asked, so the test passed on the bug (verify of r2, R2-2).
	it("does not confirm a loading server's empty report because it carries a related finding", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "20000",
			FAKE_LSP_LOADING_ANNOUNCE_AT_FIRST_PULL: "1",
			FAKE_LSP_LOADING_RELATED: "1",
		});
		const result = await touch(filePath, DIRTY, { maxDiagnosticsWaitMs: 600 });

		expect(result?.inconclusive).toBe(true);
		expect(result?.inconclusiveReason).toBe("server-loading");
		expect(result?.confirmation).not.toBe("confirmed");
	}, 30_000);

	// Recurrence (review of #5495, F2, mutation M3): only EMPTY publishes from a
	// loading server are refused. A finding it pushes while loading is evidence
	// and must reach the touch; dropping every publish would hide it.
	it("keeps a finding a loading server pushes", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "20000",
			FAKE_LSP_LOADING_PUSH_FINDING: "1",
		});
		const result = await touch(filePath, DIRTY, { maxDiagnosticsWaitMs: 600 });

		expect(result?.diags).toEqual([
			expect.objectContaining({ code: "LOADPUSH1" }),
		]);
	}, 30_000);

	// Recurrence (review of #5495, F2, mutation M5): a lapse is named
	// `server-loading` only for a server that announced loading. A non-announcer
	// that never answers is a plain diagnostics-wait lapse.
	it("does not call a silent non-announcer's lapse a loading one", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "20000",
			FAKE_LSP_LOADING_NO_STATUS: "1",
			FAKE_LSP_IGNORE_PULL: "1",
		});
		const result = await touch(filePath, DIRTY, { maxDiagnosticsWaitMs: 600 });

		expect(result?.inconclusive).toBe(true);
		expect(result?.inconclusiveReason).toBe("diagnostics-wait");
	}, 30_000);

	// Recurrence (review of #5495, F2, mutation M7): a pull that was in flight
	// across the first status change is unsettled, so the pull after it is part
	// of a readiness wait; when that one is cancelled (-32802) it is asked again
	// like any cancelled post-quiescence pull, not read as a silent server.
	it("asks again when the pull after an unsettled one is cancelled", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "20000",
			FAKE_LSP_LOADING_FLIP_AROUND_FIRST_PULL: "1",
			FAKE_LSP_LOADING_CANCEL_FIRST_PULL_AFTER: "1",
		});
		const result = await touch(filePath, DIRTY);

		expect(result?.diags).toEqual([
			expect.objectContaining({ code: "FAKE1001" }),
		]);
		expect(result?.confirmation).toBe("confirmed");
	}, 30_000);

	// Recurrence (review of #5495, F2, mutation M11): the pull sent after the
	// readiness wait gets the budget that is LEFT, not the whole call's budget,
	// or a server that then goes silent holds the touch for loading time plus a
	// whole budget.
	it("spends no more than the touch budget when the server goes silent after loading", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "900",
			FAKE_LSP_LOADING_IGNORE_PULL_AFTER: "1",
		});
		const started = Date.now();
		const result = await touch(filePath, DIRTY, {
			maxDiagnosticsWaitMs: 1_000,
		});
		const elapsedMs = Date.now() - started;

		expect(result?.confirmation).not.toBe("confirmed");
		// Budget 1000 ms plus process start; the unfixed pull ran 900 + 1000 ms.
		expect(elapsedMs).toBeLessThan(1_900);
	}, 30_000);

	// Recurrence: #6073 review r1 F1. The server answers the first pull empty and
	// announces `quiescent:false` 20 ms later. The wait kept that answer across
	// the change, so a file with an error read `confirmed` clean after 250 ms.
	// Both ways a client reaches the pull share the wait, so each order runs on a
	// static provider and on a pull registered under the armed wait.
	describe.each([
		["a static pull provider", {}],
		[
			"a pull registered under the wait",
			{
				FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
				FAKE_LSP_REGISTER_PULL_AFTER_OPEN_MS: "50",
			},
		],
	] as const)("an empty answer given before loading starts: %s", (_, env) => {
		it("is inconclusive while the server is still loading", async () => {
			const filePath = register({
				...env,
				FAKE_LSP_LOADING_MS: "20000",
				FAKE_LSP_LOADING_AFTER_PULL_MS: "20",
			});
			const result = await touch(filePath, DIRTY);

			expect(result?.confirmation).not.toBe("confirmed");
			expect(result?.inconclusive).toBe(true);
			expect(result?.inconclusiveReason).toBe("server-loading");
			expect(gatedLedgerCount()).toBeGreaterThan(0);
		}, 30_000);

		// Loading starts and ends inside the 250 ms window, so no status reads
		// loading when the window ends: only the revision tells.
		it("is asked again when loading starts and ends within the retry window", async () => {
			const filePath = register({
				...env,
				FAKE_LSP_LOADING_MS: "40",
				FAKE_LSP_LOADING_AFTER_PULL_MS: "20",
			});
			const result = await touch(filePath, DIRTY);

			expect(result?.diags).toEqual([
				expect.objectContaining({ code: "FAKE1001" }),
			]);
			expect(result?.confirmation).toBe("confirmed");
		}, 30_000);

		// The same order on a clean file still ends in a clean answer: the one the
		// loaded server gives.
		it("confirms a clean file on the answer given after loading", async () => {
			const filePath = register({
				...env,
				FAKE_LSP_LOADING_MS: "40",
				FAKE_LSP_LOADING_AFTER_PULL_MS: "20",
			});
			const result = await touch(filePath, CLEAN);

			expect(result?.diags).toEqual([]);
			expect(result?.inconclusive).not.toBe(true);
			expect(result?.confirmation).toBe("confirmed");
		}, 30_000);

		// Every answer is followed by another loading phase, so no answer is ever
		// current. The wait ends inconclusive; `pull-registered-wait-6073.test.ts`
		// pins the deadline on a fake clock.
		it("ends at the deadline when every answer is followed by loading", async () => {
			const filePath = register({
				...env,
				FAKE_LSP_LOADING_MS: "40",
				FAKE_LSP_LOADING_AFTER_PULL_MS: "20",
				FAKE_LSP_LOADING_AFTER_EVERY_PULL: "1",
			});
			const result = await touch(filePath, DIRTY);

			expect(result?.diags).toEqual([]);
			expect(result?.confirmation).not.toBe("confirmed");
			expect(result?.inconclusive).toBe(true);
		}, 30_000);

		it("names the failed load when that is what followed the answer", async () => {
			const filePath = register({
				...env,
				FAKE_LSP_LOADING_MS: "40",
				FAKE_LSP_LOADING_AFTER_PULL_MS: "20",
				FAKE_LSP_LOADING_HEALTH: "error",
			});
			const result = await touch(filePath, DIRTY);

			expect(result?.confirmation).not.toBe("confirmed");
			expect(result?.inconclusiveReason).toBe("server-load-failed");
		}, 30_000);

		// The empty publish that came with the open is as old as the pull's answer
		// and leaves its debounce window after loading started. Stored then, it was
		// the touch's evidence that the server had answered.
		it("takes no empty publish received before loading as the answer", async () => {
			const filePath = register({
				...env,
				FAKE_LSP_LOADING_MS: "20000",
				FAKE_LSP_LOADING_AFTER_PULL_MS: "20",
				FAKE_LSP_LOADING_PUSH_EMPTY: "1",
			});
			const result = await touch(filePath, DIRTY);

			expect(result?.confirmation).not.toBe("confirmed");
			expect(result?.inconclusiveReason).toBe("server-loading");
		}, 30_000);

		// Received before the notice, stored after the wait dropped the pull's
		// answer: 150 ms after a publish that came 180 ms into the 250 ms window.
		it("refuses an empty publish whose quiet window ends after loading starts", async () => {
			const filePath = register({
				...env,
				FAKE_LSP_LOADING_MS: "20000",
				FAKE_LSP_LOADING_AFTER_PULL_MS: "180",
				FAKE_LSP_LOADING_PUBLISH_BEFORE_START: "1",
			});
			const result = await touch(filePath, DIRTY);

			expect(result?.confirmation).not.toBe("confirmed");
			expect(result?.inconclusiveReason).toBe("server-loading");
		}, 30_000);

		it("takes no earlier empty publish as the answer when the pull after loading fails", async () => {
			const filePath = register({
				...env,
				FAKE_LSP_LOADING_MS: "40",
				FAKE_LSP_LOADING_AFTER_PULL_MS: "20",
				FAKE_LSP_LOADING_PUSH_EMPTY: "1",
				FAKE_LSP_LOADING_IGNORE_PULL_AFTER: "1",
			});
			const result = await touch(filePath, DIRTY);

			expect(result?.confirmation).not.toBe("confirmed");
			expect(result?.inconclusive).toBe(true);
		}, 30_000);
	});

	// Recurrence: #6073 review r2. An empty answer was judged where an event
	// happened to look at it, so an order no branch had listed still read clean
	// while the server loaded (F3), and a server whose first notice was "ready"
	// lost its answer (F2). Each case is one order of the server's notices around
	// its answer; `empty` leaves the client's quiet window 150 ms after it is
	// sent, and the wait settles up to 150 ms after that.
	describe("an empty answer stands until the server says it was not ready", () => {
		type Steps = Array<[number, string]>;
		const script = (wire: {
			edits?: Steps[];
			firstPull?: Steps;
			pulls?: string[];
		}): Record<string, string> => ({
			FAKE_LSP_WIRE_SCRIPT: JSON.stringify(wire),
			...(wire.pulls === undefined && { FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1" }),
		});
		const heldPaths = async () => [
			...(await service.getAllDiagnostics()).keys(),
		];
		const heldNames = async () =>
			(await heldPaths()).map((held) => path.basename(held)).sort();
		const heldFindings = async () =>
			[...(await service.getAllDiagnostics())]
				.map(
					([held, { diags }]) =>
						`${path.basename(held)}:${diags.map((d) => d.code).join()}`,
				)
				.sort();
		/** The document pulls the server has received. */
		const pullsSeen = (trace: string) =>
			fs.readFileSync(trace, "utf8").match(/^recv textDocument\/diagnostic/gm)
				?.length ?? 0;

		async function applyPullOnlyPressure() {
			vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "1");
			vi.stubEnv("PI_LENS_CROSS_PROCESS_BUDGET", "1");
			vi.stubEnv("PI_LENS_LSP_BUDGET_CEILING", "1");
			_resetInstanceRegistryEnabledForTests();
			const now = new Date().toISOString();
			const childPid = procs[0].process.pid;
			if (!childPid) throw new Error("fixture pid missing");
			await checkCrossProcessLspBudget({
				registry: [
					{
						pid: process.pid,
						startedAt: now,
						heartbeatAt: now,
						projectRoot: tmp,
						rssBytes: 0,
						lspChildCount: 1,
						lspChildren: [
							{
								pid: childPid,
								serverId: "fake-rust",
								command: process.execPath,
								spawnedAt: now,
							},
						],
					},
				],
			});
		}

		// #6119 + #6114: a refresh withdraws the first pull; an empty publish
		// cannot answer for its replacement, but an empty replacement can.
		it.each([false, true])(
			"judges the refreshed pull after an empty push (answered %s, #6114)",
			async (answered) => {
				const trace = path.join(tmp, "refresh-empty.log");
				const file = register({
					FAKE_LSP_TRACE_FILE: trace,
					...script({
						edits: [
							[
								[10, "empty"],
								[30, "refresh"],
							],
						],
						pulls: [
							"empty+after100",
							answered ? "empty+after140" : "empty+after3000",
						],
					}),
				});
				fs.writeFileSync(file, CLEAN);
				const acquired = await service.getClientForFile(file);
				if (!acquired) throw new Error("client missing");
				const wait = vi.spyOn(acquired.client, "waitForDiagnostics");
				const check = async () => {
					const result = await touch(file, CLEAN);
					expect(await wait.mock.results[0].value).toBe(
						answered ? "answered" : "deadline-expired",
					);
					expect(pullsSeen(trace)).toBe(2);
					expect(result?.diags).toEqual([]);
					if (answered) expect(result?.confirmation).toBe("confirmed");
					else {
						expect(result?.inconclusive).toBe(true);
						expect(result?.inconclusiveServerIds).toEqual(["fake-rust"]);
					}
				};
				if (!answered) return check();

				// The sampler runs during async waits. Discount at most one gap
				// while descheduled, never CPU work or a wait for the deadline.
				const cpu = process.cpuUsage();
				const started = performance.now();
				const gapMs = await measureMaxSyncBlockMs(check);
				const elapsedMs = performance.now() - started;
				const { user, system } = process.cpuUsage(cpu);
				const offCpuMs = Math.max(0, elapsedMs - (user + system) / 1_000);
				expect(elapsedMs - Math.min(gapMs, offCpuMs)).toBeLessThan(1_000);
			},
			15_000,
		);

		// #6115 F1: an inherited slice predates the second touch; only a new
		// finding accepted while its failed pull is held can answer that wait.
		it.each([false, true])(
			"dates a finding slice against the real touch wait (replacement %s, #6114)",
			async (replacement) => {
				const trace = path.join(tmp, "finding-stamp.log");
				const file = register({
					FAKE_LSP_TRACE_FILE: trace,
					FAKE_LSP_REGISTER_PULL_DYNAMICALLY: "1",
					FAKE_LSP_PULL_IDENTIFIER: "semantic",
					...script({
						pulls: [
							"empty",
							"finding",
							"empty",
							replacement ? "refresh+fail" : "fail",
							"fail",
							"finding+new",
						],
					}),
				});
				const acquired = await service.getClientForFile(file);
				if (!acquired) throw new Error("client missing");
				await waitFor(
					() =>
						acquired.client.getWorkspaceDiagnosticsSupport()
							.diagnosticProviderKind,
					(kind) => kind === "dynamic",
				);
				// A disk Created in the seed's clock tick forces a resync and clears PUB1.
				const readBuffer = () =>
					service.touchFile(file, DIRTY, {
						silent: true,
						diagnostics: "document",
						collectDiagnostics: true,
						clientScope: "primary",
						source: "dispatch",
					});
				const seed = await readBuffer();
				expect(seed?.diags.map((d) => d.code)).toEqual(["PUB1"]);
				await applyPullOnlyPressure();
				writeDurableLatencyRows();
				await flushLatencyLog();
				const start = readNdjsonRows(getLatencyLogPath()).rows.length;
				expect(pullsSeen(trace)).toBe(2);
				const wait = vi.spyOn(acquired.client, "waitForDiagnostics");
				const result = await readBuffer();
				expect(fs.readFileSync(trace, "utf8")).not.toContain(
					"recv textDocument/didChange",
				);
				expect(wait).toHaveBeenCalledWith(
					file,
					expect.any(Number),
					expect.objectContaining({ pullOnly: true }),
				);
				expect(await wait.mock.results[0].value).toBe(
					replacement ? "answered" : "deadline-expired",
				);
				expect(result?.diags.map((d) => d.code)).toEqual([
					replacement ? "PUB2" : "PUB1",
				]);
				expect(pullsSeen(trace)).toBe(replacement ? 6 : 4);
				await flushLatencyLog();
				const rows = readNdjsonRows<{ phase?: string; filePath?: string }>(
					getLatencyLogPath(),
				);
				expect(rows.skipped).toBe(0);
				const ownRows = rows.rows
					.slice(start)
					.filter(
						(row) =>
							row.filePath === normalizeLoggedPath(normalizeMapKey(file)) ||
							row.filePath === normalizeLoggedPath(tmp),
					);
				expect(ownRows.some((row) => row.phase === "lsp_pull_failed")).toBe(
					true,
				);
				expect(
					ownRows.filter(
						(row) => row.phase === "lsp_pull_skipped_budget_exhausted",
					),
				).toHaveLength(0);
			},
			15_000,
		);

		// #6110 and #6114: the same empty push follows the foreground failure.
		// Only the replacement pull can confirm the touch.
		it.each(["fail", "empty"])(
			"touchFile with an empty push and refresh reply %s (#6114)",
			async (reply) => {
				const trace = path.join(tmp, "empty-push.log");
				const file = register({
					FAKE_LSP_TRACE_FILE: trace,
					...script({
						pulls: ["refresh+fail", reply],
						firstPull: [[0, "empty"]],
					}),
				});
				const result = await touch(file, CLEAN);
				expect(pullsSeen(trace)).toBe(2);
				expect(result?.diags).toEqual([]);
				if (reply === "empty") expect(result?.confirmation).toBe("confirmed");
				else {
					expect(result?.inconclusive).toBe(true);
					expect(result?.inconclusiveServerIds).toEqual(["fake-rust"]);
				}
			},
			15_000,
		);

		// #6114: a refresh supersedes the first pull. The replacement can arrive
		// during the command override's retry window, before the push wait arms.
		describe.each(["override", undefined] as const)(
			"Python refresh with launch variant %s (#6114)",
			(launchVariant) => {
				async function check(first: string, replacement: string) {
					const file = path.join(tmp, "main.py");
					const trace = path.join(tmp, "trace.log");
					const proc = await spawnFixture({
						FAKE_LSP_TRACE_FILE: trace,
						...script({
							edits: [[[30, "refresh"]]],
							pulls: [first, replacement],
						}),
					});
					const client = await createLSPClient({
						serverId: "python",
						launchVariant,
						process: proc,
						root: tmp,
					});
					try {
						const minVersion = client.diagnosticsVersion;
						await client.notify.open(file, "x = 1\n", "python");
						const outcome = await client.waitForDiagnostics(file, 10_000, {
							minVersion,
							pullSettleSource: "pull-warmup",
							abortSignal: AbortSignal.timeout(2_000),
						});
						expect(pullsSeen(trace)).toBe(2);
						return {
							outcome,
							fresh: client.getDiagnosticsVersionForPath(file) > minVersion,
							codes: client.getDiagnostics(file).map((d) => d.code),
						};
					} finally {
						await client.shutdown();
					}
				}

				it("takes the empty refresh answer without waiting for the deadline", async () => {
					expect(await check("empty+after100", "empty+after140")).toEqual({
						outcome: "answered",
						fresh: true,
						codes: [],
					});
				});

				it("ignores the obsolete finding even if it arrives last", async () => {
					expect(await check("finding+after180", "empty")).toEqual({
						outcome: "answered",
						fresh: true,
						codes: [],
					});
				});

				it("keeps an error that arrives after the stale empty reply", async () => {
					expect(await check("empty+after100", "finding+after420")).toEqual({
						outcome: "answered",
						fresh: true,
						codes: ["PUB1"],
					});
				});

				it("does not count the stale reply when the refresh fails", async () => {
					expect(await check("empty+after100", "fail")).toEqual({
						outcome: "aborted",
						fresh: false,
						codes: [],
					});
				});
			},
		);

		it.each<[string, Steps]>([
			[
				"its first notice is ready, inside the quiet window",
				[
					[10, "empty"],
					[60, "ready"],
				],
			],
			[
				"its first notice is ready, after the answer is stored",
				[
					[10, "empty"],
					[220, "ready"],
				],
			],
			[
				"its first notice is ready, with a second empty in its quiet window",
				[
					[10, "empty"],
					[250, "empty"],
					[270, "ready"],
				],
			],
			[
				"its health turns to warning and it stays ready",
				[
					[0, "ready"],
					[20, "empty"],
					[220, "warning"],
				],
			],
			[
				"it answers again after the loading phase",
				[
					[10, "empty"],
					[200, "loading"],
					[230, "ready"],
					[250, "empty"],
				],
			],
		])(
			"a push server is clean when %s",
			async (_, steps) => {
				const filePath = register(script({ edits: [steps] }));
				const result = await touch(filePath, CLEAN);

				expect(result?.diags).toEqual([]);
				expect(result?.inconclusive).not.toBe(true);
				expect(result?.confirmation).toBe("confirmed");
				expect(await heldPaths()).toHaveLength(1);
			},
			30_000,
		);

		it("a warm push check is clean when the first notice of the session is ready", async () => {
			const filePath = register(
				script({
					edits: [
						[[10, "empty"]],
						[
							[10, "empty"],
							[40, "ready"],
						],
					],
				}),
			);
			expect((await touch(filePath, CLEAN))?.confirmation).toBe("confirmed");

			const warm = await touch(filePath, `${CLEAN}// edit\n`);

			expect(warm?.inconclusive).not.toBe(true);
			expect(warm?.confirmation).toBe("confirmed");
		}, 30_000);

		it.each<[string, Steps, string]>([
			[
				"loading starts after the answer is stored",
				[
					[10, "empty"],
					[220, "loading"],
				],
				"server-loading",
			],
			[
				"loading starts with a second empty in its quiet window",
				[
					[10, "empty"],
					[250, "empty"],
					[270, "loading"],
				],
				"server-loading",
			],
			[
				"loading starts with a superseded empty in its quiet window",
				[
					[10, "empty"],
					[250, "superseded"],
					[270, "loading"],
				],
				"server-loading",
			],
			[
				"a whole loading phase follows and no answer does",
				[
					[0, "ready"],
					[20, "empty"],
					[200, "loading"],
					[230, "ready"],
				],
				"diagnostics-wait",
			],
			[
				"the workspace fails to load after the answer is stored",
				[
					[10, "empty"],
					[220, "failed"],
				],
				"server-load-failed",
			],
		])(
			"a push server is not clean when %s",
			async (_, steps, reason) => {
				const filePath = register(script({ edits: [steps] }));
				const result = await touch(filePath, DIRTY, {
					maxDiagnosticsWaitMs: 700,
				});

				expect(result?.confirmation).not.toBe("confirmed");
				expect(result?.inconclusive).toBe(true);
				expect(result?.inconclusiveReason).toBe(reason);
				// No reader of the client's store takes it for a clean file either.
				expect(await heldPaths()).toEqual([]);
			},
			30_000,
		);

		it.each(["empty", "superseded"])(
			"a stored finding answers when the second receipt (%s) is dropped while loading",
			async (second) => {
				const filePath = register(
					script({
						edits: [
							[
								[10, "finding"],
								[250, second],
								[270, "loading"],
							],
						],
					}),
				);
				const result = await touch(filePath, DIRTY);

				expect(result?.diags).toEqual([
					expect.objectContaining({ code: "PUB1" }),
				]);
				expect(result?.confirmation).toBe("confirmed");
			},
			30_000,
		);

		// The count shows that the first ready notice takes nothing back: a needless
		// second pull fails here and would leave the first answer clean all the same.
		it("a pull server is clean, with no second pull, when its first notice is ready", async () => {
			const trace = path.join(tmp, "trace.log");
			const filePath = register({
				...script({ pulls: ["empty", "fail"], firstPull: [[30, "ready"]] }),
				FAKE_LSP_TRACE_FILE: trace,
			});
			const result = await touch(filePath, CLEAN);

			expect(result?.inconclusive).not.toBe(true);
			expect(result?.confirmation).toBe("confirmed");
			expect(pullsSeen(trace)).toBe(1);
		}, 30_000);

		// The server vouches for its earlier empty report after it loaded, without
		// sending it again.
		it("an unchanged report given after loading makes the stored answer stand", async () => {
			const filePath = register(
				script({
					pulls: ["empty", "unchanged"],
					firstPull: [
						[10, "loading"],
						[40, "ready"],
					],
				}),
			);
			const result = await touch(filePath, CLEAN);

			expect(result?.confirmation).toBe("confirmed");
			expect(await heldPaths()).toHaveLength(1);
		}, 30_000);

		// F6: the related branch dated the confirmation and not the readiness it
		// was given under, so the confirmed file left `getAllDiagnostics`.
		it("an unchanged report about a related file, given after loading, makes its stored answer stand", async () => {
			const first = register(
				script({
					pulls: ["empty", "empty+related"],
					edits: [
						[],
						[
							[0, "loading"],
							[20, "ready"],
						],
					],
				}),
			);
			const second = path.join(tmp, "second.fkr");
			expect((await touch(first, CLEAN))?.confirmation).toBe("confirmed");

			const result = await touch(second, CLEAN);

			expect(result?.confirmation).toBe("confirmed");
			expect(
				(await heldPaths()).map((held) => path.basename(held)).sort(),
			).toEqual(["main.fkr", "second.fkr"]);
		}, 30_000);

		it("an unchanged report about a related file, given while loading, does not", async () => {
			const first = register(
				script({
					pulls: ["empty", "loading+finding+related", "finding"],
					edits: [[], [], [[0, "ready"]]],
				}),
			);
			const second = path.join(tmp, "second.fkr");
			expect((await touch(first, CLEAN))?.confirmation).toBe("confirmed");
			expect((await touch(second, DIRTY))?.diags).toHaveLength(1);

			// The server is ready again and said nothing more about the first file.
			expect((await touch(second, `${DIRTY}// edit\n`))?.diags).toHaveLength(1);

			expect((await heldPaths()).map((held) => path.basename(held))).toEqual([
				"second.fkr",
			]);
		}, 30_000);

		// F5: the wait went back to the readiness gate with the finding already
		// stored and delivered it at the deadline: 60 s here, past this case's own
		// timeout.
		it("a finding published during the hold answers when the hold ends", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "60000";
			const filePath = register(
				script({
					pulls: ["empty"],
					firstPull: [
						[10, "loading"],
						[30, "finding"],
					],
				}),
			);
			const result = await touch(filePath, DIRTY);

			expect(result?.diags).toEqual([
				expect.objectContaining({ code: "PUB1" }),
			]);
			expect(result?.confirmation).toBe("confirmed");
		}, 30_000);

		// F4: the interval is read when the module loads, so this touch runs on a
		// fresh copy. The second pull answers after the loading phase; every later
		// one fails, so only that answer can make the file clean.
		it("a later pull's empty answer is judged by its own readiness", async () => {
			vi.stubEnv("PI_LENS_LSP_PULL_RETRY_INTERVAL_MS", "50");
			vi.resetModules();
			const config =
				(await import("../../../clients/lsp/config.js")) as typeof import("../../../clients/lsp/config.js");
			const lsp =
				(await import("../../../clients/lsp/index.js")) as typeof import("../../../clients/lsp/index.js");
			config._setServersForFileForTests(getServersForFileWithConfig);
			service = new lsp.LSPService();
			const filePath = register(
				script({
					pulls: ["empty", "empty", "fail"],
					firstPull: [
						[10, "loading"],
						[20, "ready"],
					],
				}),
			);
			const result = await touch(filePath, CLEAN);

			expect(result?.inconclusive).not.toBe(true);
			expect(result?.confirmation).toBe("confirmed");
		}, 30_000);

		// F8 and CodeRabbit C2WUz (review r4): one date per path, taken when the
		// answer was stored, let an answer borrow the readiness of a later one.
		describe("a date belongs to one answer", () => {
			/** How often the real turn-end drain confirms `filePath` clean. */
			async function cleanConfirmed(
				filePath: string,
				markedAt: number,
				serverId = "fake-rust",
			) {
				writeDurableLatencyRows();
				installLspService(service);
				const runtime = new RuntimeCoordinator();
				runtime.setTelemetryIdentity({ sessionId: "dated-6073" });
				runtime.beginTurn();
				const cacheManager = new CacheManager(false);
				cacheManager.addModifiedRange(
					filePath,
					{ start: 1, end: 1 },
					false,
					tmp,
					"dated-6073",
				);
				markPendingAuxiliaryCoverage(filePath, [serverId], markedAt);
				await handleTurnEnd({
					ctxCwd: tmp,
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
				} as never);
				await flushLatencyLog();
				return readNdjsonRows<{
					phase?: string;
					metadata?: Record<string, unknown>;
				}>(getLatencyLogPath()).rows.find(
					(row) => row.phase === "late_auxiliary_findings",
				)?.metadata?.cleanConfirmed;
			}

			afterEach(() => resetPendingAuxiliaryCoverage());

			it.each(["related", "related-empty"])(
				"a %s report asked for before a loading cycle is no answer after it",
				async (related) => {
					const first = register(
						script({
							pulls: ["empty", `loading+ready+finding+${related}`, "fail"],
							firstPull: [[10, "ready"]],
						}),
					);
					expect((await touch(first, CLEAN))?.confirmation).toBe("confirmed");
					const markedAt = Date.now();

					const second = path.join(tmp, "second.fkr");
					expect((await touch(second, DIRTY))?.diags).toHaveLength(1);

					expect({
						held: await heldNames(),
						clean: await cleanConfirmed(first, markedAt),
					}).toEqual({ held: ["second.fkr"], clean: 0 });
				},
				30_000,
			);

			it.each(["related", "related-empty"])(
				"a %s report asked for after the loading cycle is a clean answer",
				async (related) => {
					// The second file's first pull crosses the cycle and is asked again.
					const first = register(
						script({
							pulls: ["empty", "after100+empty", `finding+${related}`, "fail"],
							edits: [
								[],
								[
									[0, "loading"],
									[20, "ready"],
								],
							],
						}),
					);
					expect((await touch(first, CLEAN))?.confirmation).toBe("confirmed");
					const markedAt = Date.now();

					const second = path.join(tmp, "second.fkr");
					expect((await touch(second, DIRTY))?.diags).toHaveLength(1);

					expect({
						held: await heldNames(),
						clean: await cleanConfirmed(first, markedAt),
					}).toEqual({ held: ["main.fkr", "second.fkr"], clean: 1 });
				},
				30_000,
			);

			it.each(["related", "related-empty"])(
				"a late %s report takes nothing from a newer answer",
				async (related) => {
					const trace = path.join(tmp, "trace.log");
					const first = register({
						...script({
							pulls: [
								"empty",
								`after800+finding+${related}`,
								"after100+empty",
								"empty",
								"fail",
							],
							edits: [
								[],
								[],
								[
									[0, "loading"],
									[20, "ready"],
								],
							],
						}),
						FAKE_LSP_TRACE_FILE: trace,
					});
					await touch(first, CLEAN);
					const second = path.join(tmp, "second.fkr");
					const late = touch(second, DIRTY);
					await waitFor(
						() => pullsSeen(trace),
						(n) => n === 2,
					);
					const markedAt = Date.now();
					expect((await touch(first, `${CLEAN}// edit\n`))?.confirmation).toBe(
						"confirmed",
					);
					expect((await late)?.diags).toHaveLength(1);

					expect({
						held: await heldNames(),
						clean: await cleanConfirmed(first, markedAt),
					}).toEqual({ held: ["main.fkr", "second.fkr"], clean: 1 });
				},
				30_000,
			);

			// #6104: an empty report the server no longer stood behind took a stored
			// finding away, and the file left `getAllDiagnostics` with its error.
			it.each<[string, string, string, string[]]>([
				[
					"that a loading cycle overtook takes no finding away",
					"ready+finding",
					"loading+ready+finding+related-empty",
					["main.fkr:PUB1", "second.fkr:PUB1"],
				],
				[
					"that the first notice overtook takes no finding away",
					"finding",
					"ready+finding+related-empty",
					["main.fkr:PUB1", "second.fkr:PUB1"],
				],
				[
					"of a server that stayed ready clears a finding",
					"ready+finding",
					"finding+related-empty",
					["main.fkr:", "second.fkr:PUB1"],
				],
			])(
				"a related empty report %s",
				async (_, firstAnswer, answer, held) => {
					const first = register(
						script({ pulls: [firstAnswer, answer, "fail"] }),
					);
					expect((await touch(first, DIRTY))?.diags).toHaveLength(1);

					const second = path.join(tmp, "second.fkr");
					expect((await touch(second, DIRTY))?.diags).toHaveLength(1);

					expect(await heldFindings()).toEqual(held);
				},
				30_000,
			);

			it.each<[string, string[], Steps, string[]]>([
				[
					"an empty publish older than the loading cycle is no answer",
					// The first pull crosses the cycle and is asked again after it.
					["after400+empty", "finding", "fail"],
					[
						[10, "empty"],
						[250, "loading"],
						[280, "ready"],
					],
					[],
				],
				[
					"an empty publish newer than the loading cycle still is one",
					["after600+empty", "finding", "fail"],
					[
						[0, "loading"],
						[20, "ready"],
						[60, "empty"],
					],
					["main.fkr"],
				],
			])(
				"when a refresh drops a pulled finding, %s",
				async (_, pulls, edit, held) => {
					const trace = path.join(tmp, "trace.log");
					// These readiness witnesses need a complete push: #6110
					// otherwise an empty partial push is never clean in pull mode.
					const filePath = register(
						{
							...script({
								pulls,
								edits: [edit],
								firstPull: [[100, "refresh"]],
							}),
							FAKE_LSP_TRACE_FILE: trace,
						},
						".fkr",
						"python",
					);
					const markedAt = Date.now();
					expect((await touch(filePath, DIRTY))?.diags).toHaveLength(1);
					// The pull that follows the refresh is sent after the drop.
					await waitFor(
						() => pullsSeen(trace),
						(n) => n === 3,
					);

					expect({
						held: await heldNames(),
						clean: await cleanConfirmed(filePath, markedAt, "python"),
					}).toEqual({ held: held, clean: held.length });
				},
				30_000,
			);

			it.each([
				["asked for before a loading cycle", "loading+ready+", false],
				["of a server that stayed ready", "", true],
			])(
				"the cascade reads a related empty report %s as it stands",
				async (_, cycle, clean) => {
					const importer = register(
						script({
							pulls: [
								"empty",
								`after100+${cycle}finding+related-empty`,
								"fail",
							],
							firstPull: [[10, "ready"]],
						}),
						".ts",
					);
					const edited = path.join(tmp, "edited.ts");
					fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");
					fs.writeFileSync(edited, "export const n = 1;\n");
					await touch(
						importer,
						'import { n } from "./edited";\nexport const m = n;\n',
					);
					installLspService(service);
					// The answer lands after the cascade starts and before it reads the
					// store: the order is fixed here, the store and the read are real.
					const read = service.getAllDiagnostics.bind(service);
					vi.spyOn(service, "getAllDiagnostics").mockImplementationOnce(
						async () => {
							await touch(path.join(tmp, "other.ts"), DIRTY);
							return read();
						},
					);

					const run = await computeCascadeForFile(edited, tmp);

					if (clean) {
						expect(run).toMatchObject({ skipReason: "clean" });
						return;
					}
					expect(run?.skipReason).toBeUndefined();
					expect(run?.result?.formatted).toContain("inconclusive");
				},
				60_000,
			);
		});
	});

	// #6230: a push-only primary that publishes with no `version` (the shape of
	// typescript-language-server 5.3.0, yaml-language-server 2.0.0 and marksman
	// in tests/fixtures/lsp-conformance: one publish per change, in send order,
	// `{ uri, diagnostics }` and nothing else). The change B2 goes out while B1's
	// answer is still owed; B1's answer then arrives. It names no version, so
	// only the send backlog can say it is B1's: the reading must not take it as
	// B2's answer. The store, the publish handler and the wait are real.
	describe("a version-less publish answers only the send that empties the backlog (#6230)", () => {
		type Steps = Array<[number, string]>;
		const KEY_FILE = "main.fk";
		/**
		 * Opens the file (the server answers with a finding), makes each of
		 * `sends` in turn, waiting up to `waitMs` for its answer (0: none; a
		 * send the server never answers holds the wait for all of it), takes
		 * the touch's baseline, then makes the touch's send and waits for it.
		 * `edits` is the server's script: one entry per send after the open,
		 * `[]` for a send it never answers.
		 */
		async function touch(
			edits: Steps[],
			sends: Array<{ waitMs: number }>,
			{
				serverId = "fake-versionless",
				budgetMs = 1500,
				versionless = true,
				role = undefined as "auxiliary" | undefined,
				silence = false,
				open = [[20, "finding"]] as Steps,
				firstSendAtMs = 0,
				deviations = undefined as LSPServerInfo["deviations"],
			} = {},
		) {
			const file = path.join(tmp, KEY_FILE);
			const proc = await spawnFixture({
				FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
				FAKE_LSP_WIRE_SCRIPT: JSON.stringify({
					versionless,
					edits: [open, ...edits],
				}),
			});
			const client = await createLSPClient({
				serverId,
				process: proc,
				root: tmp,
				...(role && { role }),
				...(deviations && { deviations }),
			});
			try {
				const opened = client.diagnosticsVersion;
				const openedAt = Date.now();
				await client.notify.open(file, "bad\n", "fake");
				expect(
					await client.waitForDiagnostics(file, 5_000, { minVersion: opened }),
				).toBe("answered");
				// The first send leaves this long after the open was sent.
				const pauseMs = openedAt + firstSendAtMs - Date.now();
				if (pauseMs > 0)
					await new Promise((resolve) => setTimeout(resolve, pauseMs));
				for (const [index, { waitMs }] of sends.entries()) {
					const before = client.getDiagnosticsVersionForPath(file);
					await client.notify.open(file, `send ${index}\n`, "fake");
					if (waitMs > 0)
						await client.waitForDiagnostics(file, waitMs, {
							minVersion: before,
						});
				}
				// The touch's baseline: read before its own send.
				const minVersion = client.getDiagnosticsVersionForPath(file);
				await client.notify.open(file, "last\n", "fake");
				const outcome = await client.waitForDiagnostics(file, budgetMs, {
					minVersion,
				});
				const entry = client.getAllDiagnostics().get(normalizeMapKey(file));
				return {
					outcome,
					listed: entry?.diags.map((d) => d.code ?? "") ?? null,
					pathVersion: client.getDiagnosticsVersionForPath(file) > minVersion,
					bound: client.getDiagnosticBinding(file) !== undefined,
					// What the silence fallback (`judgeSilence`) reads.
					...(silence && {
						unwithdrawn: client.hasUnwithdrawnPushFindings?.(file),
					}),
				};
			} finally {
				await client.shutdown();
			}
		}
		/** B1 then at once B2 (the touch's send); `b1` null: B2 alone. */
		const burst = (b1: Steps | null, b2: Steps, budgetMs = 1500) =>
			touch(b1 ? [b1, b2] : [b2], b1 ? [{ waitMs: 0 }] : [], { budgetMs });

		it("does not take B1's empty answer as B2's, and says why", async () => {
			expect(await burst([[300, "empty"]], [])).toEqual({
				outcome: "deadline-expired",
				listed: null,
				pathVersion: false,
				bound: false,
			});
			expect(
				getDegradationSummary().filter(
					(row) => row.kind === "lsp-empty-publish-unattributed",
				),
			).toEqual([
				expect.objectContaining({
					count: 1,
					latestReasons: [
						expect.objectContaining({ subject: "fake-versionless" }),
					],
				}),
			]);
		}, 15_000);

		it("takes B2's empty answer once it brings the backlog to zero", async () => {
			expect(await burst([[300, "empty"]], [[700, "empty"]])).toEqual({
				outcome: "answered",
				listed: [],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		it("takes B2's finding after B1's empty answer", async () => {
			expect(await burst([[300, "empty"]], [[700, "finding"]])).toEqual({
				outcome: "answered",
				listed: ["PUB1"],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		it("keeps B1's finding: a finding is never withheld (I1)", async () => {
			expect(await burst([[300, "finding"]], [])).toEqual({
				outcome: "answered",
				listed: ["PUB1"],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		// A server that declares it skips an equal republish
		// (REPUBLISH_ON_CHANGE; marksman's measured deviation) leaves a send
		// owed for good. Once the server's wait budget (DEFAULT_STRATEGY's 1500
		// ms aggregate here) passes with no answer, the next send presumes it
		// will not come, and later answers are attributed again.
		it("presumes a declared skipper's send unanswered for the wait budget will not be answered", async () => {
			expect(
				await touch(
					[[[300, "empty"]], [], [[300, "finding"]], [[300, "empty"]]],
					[{ waitMs: 2_000 }, { waitMs: 1_700 }, { waitMs: 2_000 }],
					{ deviations: MarksmanServer.deviations },
				),
			).toEqual({
				outcome: "answered",
				listed: [],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		// #6230 slice 2, F2 (real: tinymist 0.15.14, a 2.3 s compile; the
		// lsp-answer-binding slow-answer drive read the dirty B "confirmed
		// clean"). A clean send over a stored finding is answered slower than
		// its wait; B goes out after the lapse. A's empty answer is A's: a send
		// over a finding is no clean repeat, so the lapse keeps it owed.
		it("does not bind an answer slower than the lapse to the next send", async () => {
			expect(
				await touch(
					[[[2_200, "empty"]], [[1_000, "finding"]]],
					[{ waitMs: 1_600 }],
				),
			).toEqual({
				outcome: "answered",
				listed: ["PUB1"],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		// #6230 slice 2, F2 as tinymist 0.15.14 showed it on the wire (the
		// slow-answer drive): it publishes for a didOpen more than once, the last
		// about 380 ms later. That receipt was still in its quiet window when A
		// left, so it counted as A's answer, and A's late empty answer then read
		// as B's. A receipt answers no send made after it arrived. Here the open's
		// second receipt lands 400 ms after the open and A leaves at 470 ms,
		// inside that receipt's 150 ms quiet window; A's empty answer, slower
		// than A's wait, then lands inside B's wait, before B's finding.
		it("does not count a receipt against a send made after it arrived", async () => {
			expect(
				await touch(
					[[[2_200, "empty"]], [[1_000, "finding"]]],
					[{ waitMs: 1_600 }],
					{
						open: [
							[20, "finding"],
							[400, "finding"],
						],
						firstSendAtMs: 470,
					},
				),
			).toEqual({
				outcome: "answered",
				listed: ["PUB1"],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		// #6230 slice 2 round 2, F1 (real: marksman, the review's mdchain
		// "same" drive; round 3: on marksman's declared REPUBLISH_ON_CHANGE
		// deviation). marksman publishes nothing for an edit that keeps its
		// finding; LSP does not oblige a republish. The next send lapses it,
		// and once a send finds nothing owed the touch's clean answer binds
		// again (round 1 kept the skipped send owed while the last publish held
		// a finding, so the clean answer was refused until a clean publish).
		it("confirms clean after a skipped unchanged finding", async () => {
			expect(
				await touch(
					[[], [[200, "finding"]], [[200, "empty"]]],
					[{ waitMs: 1_700 }, { waitMs: 2_000 }],
					{ deviations: MarksmanServer.deviations },
				),
			).toEqual({
				outcome: "answered",
				listed: [],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		// #6230 slice 2 round 2, F1 (real: marksman, the mdchain "chain"
		// drive; round 3: on marksman's declared deviation). One publication for a burst of two sends, then single
		// sends: the first one after the lapse takes its finding at the
		// deadline, and the touch's own finding settles on arrival again. The
		// server republishes clean 900 ms after the touch's finding: a wait
		// that settles on arrival lists the finding, one that waits for its
		// deadline lists the clean republish (round 1: every later finding
		// waited out its deadline).
		it("settles on arrival again after a coalesced burst lapses", async () => {
			expect(
				await touch(
					[
						[],
						[[300, "finding"]],
						[[200, "finding"]],
						[
							[200, "finding"],
							[900, "empty"],
						],
					],
					[{ waitMs: 0 }, { waitMs: 1_700 }, { waitMs: 2_000 }],
					{ deviations: MarksmanServer.deviations },
				),
			).toEqual({
				outcome: "answered",
				listed: ["PUB1"],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		// #6230 round 3, the cost of the default, stated: LSP 3.18 obliges a
		// server to push after every change, so a conformant server's owed send
		// is a slow answer, not a lost one. The same sequence as the declared
		// skipper's cell above keeps the skipped send owed past the wait budget,
		// and the touch's empty answer is refused (recovery waits for the
		// late-aux re-arm TTL).
		it("keeps a conformant server's unanswered send owed past the wait budget", async () => {
			expect(
				await touch(
					[[[300, "empty"]], [], [[300, "finding"]], [[300, "empty"]]],
					[{ waitMs: 2_000 }, { waitMs: 1_700 }, { waitMs: 2_000 }],
				),
			).toEqual({
				outcome: "deadline-expired",
				listed: null,
				pathVersion: false,
				bound: false,
			});
		}, 15_000);

		// #6290 verify r2, V1 (real: tinymist 0.15.14, rprobe dcd: Z read
		// "confirmed clean" 5/5 on round 2, timed out 5/5 on master). A slow
		// dirty X, a slow clean Y, then the touch Z. X's finding lands in Y's
		// wait, Y's empty answer in Z's; Z's own answer comes after its
		// deadline. Round 2's lapse credited Y lost at Z's send, so Y's empty
		// answer read as Z's.
		it("binds no slow clean answer to the dirty send after it", async () => {
			expect(
				await touch(
					[[[2_300, "finding"]], [[2_300, "empty"]], [[5_000, "finding"]]],
					[{ waitMs: 1_600 }, { waitMs: 1_600 }],
				),
			).toEqual({
				outcome: "deadline-expired",
				listed: null,
				pathVersion: false,
				bound: false,
			});
		}, 20_000);

		// #6290 review probe-R1-twoback-dirty: two slow empty answers in a row;
		// B's lands in the touch C's wait (round 2 read C confirmed clean).
		it("binds no late empty answer to a send two sends later", async () => {
			expect(
				await touch(
					[[[2_300, "empty"]], [[2_700, "empty"]], [[5_000, "finding"]]],
					[{ waitMs: 1_600 }, { waitMs: 1_600 }],
				),
			).toEqual({
				outcome: "deadline-expired",
				listed: null,
				pathVersion: false,
				bound: false,
			});
		}, 20_000);

		// #6230 slice 2, the phantom blocker (real: tinymist, the
		// burst-finding drive listed A's finding for the clean B). B1's finding
		// lands while B2 is owed; B2's own answer follows inside the wait.
		it("does not settle the wait on B1's finding while B2's answer is owed", async () => {
			expect(await burst([[300, "finding"]], [[700, "empty"]])).toEqual({
				outcome: "answered",
				listed: [],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		// The cost, measured: marksman publishes once for a burst, so its one
		// finding answers B2 but stays unattributed; the wait still takes it,
		// at the deadline instead of on arrival (an "answered" outcome, not
		// "deadline-expired": the finding is the wait's answer, I1).
		it("takes one finding for a burst at the deadline", async () => {
			expect(await burst([], [[300, "finding"]])).toEqual({
				outcome: "answered",
				listed: ["PUB1"],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		// #6230 slice 2, CR5 (real: marksman on a 20000-line document, the
		// silence-refused drive read the dirty B "confirmed clean"). A's empty
		// answer lands after B left and is refused; B's finding comes after
		// the wait. A silent-on-clean primary's silence is then no clean answer.
		it("keeps a refused empty answer from clearing the silence check", async () => {
			expect(
				await touch([[[300, "empty"]], [[2_500, "finding"]]], [{ waitMs: 0 }], {
					serverId: "marksman",
					silence: true,
				}),
			).toEqual({
				outcome: "deadline-expired",
				listed: null,
				pathVersion: false,
				bound: false,
				unwithdrawn: true,
			});
		}, 15_000);

		// Once a later send over the stored empty answer lapses what was owed,
		// nothing older can still answer: a clean repeat's silence reads clean
		// again, as before the refusal. The refusal is read from the stored
		// answer, which a send clears; this cell reds if it is kept as a mark
		// that outlives the backlog that justified it.
		it("lets the refusal go once the backlog lapses over the empty answer", async () => {
			expect(
				await touch(
					[[[300, "empty"]], [], []],
					[{ waitMs: 0 }, { waitMs: 1_700 }],
					{
						serverId: "marksman",
						silence: true,
					},
				),
			).toEqual({
				outcome: "deadline-expired",
				listed: null,
				pathVersion: false,
				bound: false,
				unwithdrawn: false,
			});
		}, 15_000);

		// #6041: an auxiliary's late answer may come long after the wait for
		// it ended (the late-aux TTL, minutes), so its owed send does not lapse
		// at the wait budget: the same sequence keeps the unanswered send owed,
		// and the touch's empty answer stays unattributed. The lapse's measured
		// reasons (typescript-language-server, yaml-language-server) are
		// primaries.
		it("keeps an auxiliary's unanswered send owed past the wait budget", async () => {
			expect(
				await touch(
					[[[300, "empty"]], [], [[300, "finding"]], [[300, "empty"]]],
					[{ waitMs: 2_000 }, { waitMs: 1_700 }, { waitMs: 2_000 }],
					{ serverId: "fake-aux", role: "auxiliary" },
				),
			).toEqual({
				outcome: "deadline-expired",
				listed: null,
				pathVersion: false,
				bound: false,
			});
		}, 15_000);

		// #6230 F3: a finding stamped with a version older than the latest send
		// is not that send's answer. A preserveDiagnostics resync keeps the
		// store, and a wait with no baseline (the warm-up and debounced push-only
		// waits in index.ts) then sees the older finding.
		it("does not take a preserved older-version finding as the latest send's answer", async () => {
			const file = path.join(tmp, KEY_FILE);
			const proc = await spawnFixture({
				FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
				FAKE_LSP_WIRE_SCRIPT: JSON.stringify({
					edits: [[[20, "finding"]], []],
				}),
			});
			const client = await createLSPClient({
				serverId: "fake-versioned",
				process: proc,
				root: tmp,
			});
			try {
				const opened = client.diagnosticsVersion;
				await client.notify.open(file, "bad\n", "fake");
				expect(
					await client.waitForDiagnostics(file, 5_000, { minVersion: opened }),
				).toBe("answered");
				await client.notify.open(file, "bad v2\n", "fake", true);
				expect(await client.waitForDiagnostics(file, 800)).toBe(
					"deadline-expired",
				);
			} finally {
				await client.shutdown();
			}
		}, 15_000);

		// Measured: yaml-language-server 2.0.0 and intelephense publish once
		// for two sends in a row. Their diagnostics fence (reply-first) proves
		// the server read the touch's send before it published, so the one
		// publication answers it.
		it("takes a reply-first server's one answer to a burst once its fence replied", async () => {
			expect(
				await touch([[], [[300, "empty"]]], [{ waitMs: 0 }], {
					serverId: "yaml",
				}),
			).toEqual({
				outcome: "answered",
				listed: [],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);

		// The cost: with no fence, one publication for a burst cannot be told
		// from the late answer to its first send, so the touch reads unconfirmed.
		it("reads one answer to a burst from a server with no fence as unconfirmed", async () => {
			expect(await touch([[], [[300, "empty"]]], [{ waitMs: 0 }])).toEqual({
				outcome: "deadline-expired",
				listed: null,
				pathVersion: false,
				bound: false,
			});
		}, 15_000);

		// I3: an answer the reading refuses has no binding either. fsharp
		// publishes an empty set before it analyses a version, and says when it
		// has (#6050, `fsharp/documentAnalyzed`); this server never says so. Its
		// versioned empty answer names a version and bytes, but it is no answer,
		// so a touch must not read its binding as coverage of those bytes.
		it("gives no binding for a versioned empty answer the reading refuses", async () => {
			expect(
				await touch([[[300, "empty"]]], [], {
					serverId: "fsharp",
					versionless: false,
				}),
			).toEqual({
				outcome: "deadline-expired",
				listed: null,
				pathVersion: false,
				bound: false,
			});
		}, 15_000);

		it("takes the answer to a lone send at once", async () => {
			expect(await burst(null, [[300, "empty"]])).toEqual({
				outcome: "answered",
				listed: [],
				pathVersion: true,
				bound: false,
			});
		}, 15_000);
	});

	// #6104: `getAllDiagnostics` listed the stored files, awaited `access()` on
	// each, then dropped every file not found by that check, a first answer that
	// landed during the await included. The order is fixed by answering inside the
	// first `access()`; the store, the server and the prune are real.
	describe("an answer that lands while getAllDiagnostics checks the disk", () => {
		const access = fs.promises.access;
		const duringCheck = (during: () => Promise<unknown>) =>
			vi
				.spyOn(fs.promises, "access")
				.mockImplementationOnce(async (checked) => {
					const found = await access(checked).then(
						() => true,
						() => false,
					);
					await during();
					if (!found) throw new Error("ENOENT");
				});
		const held = async () =>
			[...(await service.getAllDiagnostics())]
				.map(([key, { diags }]) => `${path.basename(key)}:${diags.length}`)
				.sort();
		afterEach(() => {
			vi.restoreAllMocks();
		});

		it("keeps the first answer about a new file", async () => {
			const first = register({});
			await touch(first, DIRTY);
			const second = path.join(tmp, "second.fkr");
			duringCheck(() => touch(second, DIRTY));

			expect(await held()).toEqual(["main.fkr:1", "second.fkr:1"]);
			expect(await held()).toEqual(["main.fkr:1", "second.fkr:1"]);
		}, 30_000);

		it("drops only files it had listed", async () => {
			const first = register({});
			await touch(first, DIRTY);
			const second = path.join(tmp, "second.fkr");
			duringCheck(async () => {
				await touch(second, DIRTY);
				fs.rmSync(second);
			});

			expect(await held()).toEqual(["main.fkr:1", "second.fkr:1"]);
			// The next read lists it, and finds it gone.
			expect(await held()).toEqual(["main.fkr:1"]);
		}, 30_000);

		it("keeps the answer about a file that was gone and came back", async () => {
			const first = register({});
			await touch(first, DIRTY);
			fs.rmSync(first);
			duringCheck(() => touch(first, `${DIRTY}// again\n`));

			expect(await held()).toEqual(["main.fkr:1"]);

			// Still gone at the delete: its answer goes.
			fs.rmSync(first);
			expect(await held()).toEqual([]);
		}, 30_000);

		// The list spelled its paths with `\\` on Windows and the store's keys use
		// `/`, so no stored file was ever "found" and each read emptied the store.
		it("keeps a stored answer on Windows until its file is gone", async () => {
			const first = register({});
			await touch(first, DIRTY);
			vi.spyOn(fs.promises, "access").mockImplementation((checked) =>
				access(String(checked).replaceAll("\\", "/")),
			);
			const platform = vi
				.spyOn(process, "platform", "get")
				.mockReturnValue("win32");
			try {
				expect(await held()).toEqual(["main.fkr:1"]);
				fs.rmSync(first);
				expect(await held()).toEqual([]);
			} finally {
				platform.mockRestore();
			}
		}, 30_000);
	});

	// Recurrence (review of #5495, F3): `clientShutdownOnce` removed the emitter's
	// listeners before the dispose event, so a graceful shutdown never woke a wait
	// held on a loading server and the touch outlived it by its whole budget.
	it("ends a held wait when the service shuts down", async () => {
		process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "60000";
		const filePath = register({ FAKE_LSP_LOADING_MS: "20000" });
		let settled = false;
		const pending = touch(filePath, DIRTY).then((value) => {
			settled = true;
			return value;
		});
		await waitFor(() => procs.length === 1 && gatedLedgerCount() > 0, Boolean, {
			timeoutMs: 10_000,
		});
		expect(settled).toBe(false);
		void service.shutdown();

		// The budget is 60 s; the shutdown, not the budget, ends the touch.
		await waitFor(() => settled, Boolean, { timeoutMs: 10_000 });
		expect((await pending)?.confirmation).not.toBe("confirmed");
	}, 40_000);

	/**
	 * The clean-signal probe's per-fixture step (`createProbeFixture`) over the
	 * real service and the fixture server, its touch budget capped at 400 ms so
	 * a pull still in flight outlives the touch, as rust-analyzer's does.
	 */
	async function probeRow(filePath: string) {
		fs.writeFileSync(filePath, DIRTY);
		const lsp = makeLspServiceDouble({
			supportsLSP: (file: string) => service.supportsLSP(file),
			touchFile: (
				file: string,
				content: string,
				options: Parameters<typeof service.touchFile>[2],
			) =>
				service.touchFile(file, content, {
					...options,
					maxDiagnosticsWaitMs: 400,
				}),
			getWorkspaceDiagnosticsSupport: (file: string) =>
				service.getWorkspaceDiagnosticsSupport(file),
		});
		const probeFixture = createProbeFixture({
			lsp: lsp as never,
			repoRoot: process.cwd(),
			install: false,
			initLSPConfig: undefined,
			getServersForFileWithConfig: () => [{ id: "fake-rust" }],
			bootstrapFixtureWorkspace: async () => ({ absFile: filePath }),
			drainPublishTrace: Object.assign(
				(sink: Array<Record<string, unknown>>) => {
					// The server publishes once, on the dirty touch, then is silent.
					if (sink.length === 0)
						sink.push({ server: "fake-rust", diags: 1, versioned: false });
				},
				{ reset: () => undefined },
			),
			flushPublishTrace: async () => undefined,
			pubLogSize: () => 0,
			sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
		});
		const row = {
			lang: "fake-rust",
			behavior: "unknown",
			tier: 0,
			tierLabel: "",
			mode: "?",
			detail: "",
			firstPublish: "unknown",
			cleanFixture: false,
		};
		await probeFixture({ lang: "fake-rust", file: "main.fkr" }, tmp, row);
		return row;
	}

	// Recurrence: #6014 review r1 F1. rust-analyzer loads for seconds: its
	// pulls answer empty (no answer) until it is quiescent, and the real answer
	// lands after the touch returned inconclusive. The probe read the mode once,
	// found no pull outcome, and classified the server as a push server (clean
	// transition silent, tier 3, a false `silent-not-marked` drift).
	it("the clean-signal probe waits for a pull that lands after the touch", async () => {
		const filePath = register({
			FAKE_LSP_LOADING_MS: "3500",
			FAKE_LSP_LOADING_REFRESH_AT_END: "1",
			FAKE_LSP_LOADING_PUSH_EMPTY: "1",
		});

		const row = await probeRow(filePath);

		expect(row.mode).toBe("pull");
		expect(row.behavior).toBe("n/a (pull)");
	}, 40_000);

	// Recurrence: #6014 review r1 F7. The first pull errors (-32603) and the
	// second answers: the one read after the second touch says `pull`.
	it("the clean-signal probe reads pull for a first pull that errors and a second that answers", async () => {
		const filePath = register({ FAKE_LSP_ERROR_FIRST_PULL: "1" });

		const row = await probeRow(filePath);

		expect(row.mode).toBe("pull");
		expect(row.behavior).toBe("n/a (pull)");
	}, 40_000);
});
