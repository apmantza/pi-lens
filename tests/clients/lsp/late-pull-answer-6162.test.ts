// flake-shape: real-process-spawn — the late reply to a cancelled request comes from a real server over stdio; a stub cannot send that sequence
// flake-shape: raw-timer-wait — the sleeps wait out the child's own reply delay, which no fake clock can drive
/**
 * #6162: a primary that answers only on request (`textDocument/diagnostic`) and
 * answers after the write's budget was never asked again, so a blocking error
 * reached nobody while the file stayed open (nightly rows css, deno, json,
 * ruby, shuck, svelte, swift, typescript7, effect-tsgo, csharp).
 *
 * The real `LSPService` and client run over stdio against the fixture server,
 * which never publishes and answers its first pull late.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../../clients/cache-manager.js";
import {
	absorbLatePrimaryBlockers,
	collectSettledLateAnswers,
} from "../../../clients/late-answer-drain.js";
import { getLSPService } from "../../../clients/lsp/capabilities.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import type { LSPProcess } from "../../../clients/lsp/launch.js";
import {
	markPendingAuxiliaryCoverage,
	peekPendingLatePrimaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../../clients/lsp/pending-aux-coverage.js";
import { resetLateDelta } from "../../../clients/dispatch/late-delta.js";
import { RuntimeCoordinator } from "../../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../../clients/runtime-turn.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import {
	installLspService,
	installLspServiceDouble,
} from "../../support/lsp-service-seam.js";
import { removeTempDirSync } from "../test-utils.js";

const { getServersForFileWithConfig } = vi.hoisted(() => ({
	getServersForFileWithConfig: vi.fn(),
}));

const BROKEN = "let a = 1;\n";
const CLEAN = "// fake-lsp-clean\n";
const WRITE_BUDGET_MS = 300;

describe("a late answer to a diagnostic request is requested again (#6162)", () => {
	let tmp: string;
	let file: string;
	let main: string;
	let trace: string;
	let service: LSPService;
	let runtime: RuntimeCoordinator;
	let cacheManager: CacheManager;

	beforeEach(() => {
		resetLateDelta();
		resetPendingAuxiliaryCoverage();
		_setServersForFileForTests(getServersForFileWithConfig);
		tmp = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-late-pull-")),
		);
		main = path.join(tmp, "main.fkr");
		file = main;
		trace = path.join(tmp, "wire.log");
		service = new LSPService();
		installLspService(service);
		getLSPService(); // the absorb peeks the singleton; it never builds one
		runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmp;
		runtime.setTelemetryIdentity({ sessionId: "s6162" });
		runtime.beginTurn();
		cacheManager = new CacheManager(false);
	});
	afterEach(async () => {
		await installLspServiceDouble(null);
		await service.shutdown();
		resetPendingAuxiliaryCoverage();
		removeTempDirSync(tmp);
	});

	function register(env: Record<string, string>, id = "request-only") {
		const server = {
			id,
			name: "fake-request-only",
			extensions: [".fkr"],
			idleEviction: "resident" as const,
			root: async () => tmp,
			spawn: async () => {
				const proc: LSPProcess = await spawnFakeLspServer({
					cwd: tmp,
					env: {
						...process.env,
						FAKE_LSP_TRACE_URIS: "1",
						FAKE_LSP_TRACE_FILE: trace,
						...env,
					},
				});
				return { process: proc, source: "test" };
			},
		};
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".fkr") ? [server] : [],
		);
	}

	const requests = () =>
		fs
			.readFileSync(trace, "utf-8")
			.split("\n")
			.filter((line) => line.startsWith("uri textDocument/diagnostic ")).length;

	async function write(content: string, file = main) {
		fs.writeFileSync(file, content);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(file, past, past);
		cacheManager.addModifiedRange(
			file,
			{ start: 1, end: 1 },
			false,
			tmp,
			"s6162",
		);
		return service.touchFile(file, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "dispatch",
			maxClientWaitMs: WRITE_BUDGET_MS,
			maxDiagnosticsWaitMs: WRITE_BUDGET_MS,
		});
	}

	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const rows = () => runtime.blockers.getInlineBlockerDiagnostics(file) ?? [];

	async function turnEnd() {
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
					summary: "skipped",
				}),
			},
			deadCodeClients: [],
			depChecker: { ensureAvailable: async () => false },
			testRunnerClient: { getTestRunTarget: () => null },
			resetLSPService: () => {},
			resetFormatService: () => {},
		} as any);
		return (
			cacheManager.readCache<{ content: string }>("turn-end-findings", tmp)
				?.data?.content ?? ""
		);
	}

	it("turn end requests the late answer and tells the error once", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" });
		const first = await write(BROKEN);
		expect(first?.inconclusive).toBe(true);
		await sleep(1200);
		const content = await turnEnd();
		expect(content).toContain("actual diagnostic");
		expect(content.split("actual diagnostic").length - 1).toBe(1);
		expect(rows()).toHaveLength(1);
		expect(requests()).toBe(2);
		runtime.beginTurn();
		await turnEnd();
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(2);
		expect(rows()).toHaveLength(1);
	}, 30_000);

	it("the commit gate requests the late answer and records the blocker", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" });
		await write(BROKEN);
		await sleep(1200);
		const absorbed = await absorbLatePrimaryBlockers(runtime, tmp);
		expect(absorbed.recorded).toBe(1);
		expect(requests()).toBe(2);
	}, 30_000);

	it("a server that never answers is not sent the same question twice", async () => {
		register({ FAKE_LSP_RESPOND_PULL_WITH: "timeout" });
		await write(BROKEN);
		await absorbLatePrimaryBlockers(runtime, tmp);
		const afterFirstReader = requests();
		expect(afterFirstReader).toBe(2);
		await absorbLatePrimaryBlockers(runtime, tmp);
		await turnEnd();
		expect(requests()).toBe(afterFirstReader);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
	}, 30_000);

	it("requests for several files share the one deadline, side by side", async () => {
		register({
			FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900",
			FAKE_LSP_DELAY_AFTER_FIRST_PULL_MS: "500",
		});
		await write(BROKEN);
		await write(BROKEN, path.join(tmp, "other.fkr"));
		await sleep(1200);
		const absorbed = await absorbLatePrimaryBlockers(runtime, tmp);
		expect(absorbed.recorded).toBe(2);
	}, 30_000);

	it("settle sends one request however often it polls", async () => {
		register({
			FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "600",
			FAKE_LSP_DELAY_AFTER_FIRST_PULL_MS: "10000",
		});
		await write(BROKEN);
		await sleep(900);
		await collectSettledLateAnswers({
			cwd: tmp,
			sessionId: "s6162",
			signal: undefined,
			isCurrent: () => true,
			runtime,
			cacheManager,
			lensGuardEnabled: false,
		});
		expect(requests()).toBe(2);
	}, 30_000);

	it("nothing is requested about other bytes than the disk's", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" });
		await write(CLEAN);
		await sleep(1200);
		// The disk moved on without the server being sent the new text.
		fs.writeFileSync(file, BROKEN);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(file, past, past);
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(1);
		const [pair] = peekPendingLatePrimaryCoverage();
		expect(pair?.toldKeys).toBeUndefined();
	}, 30_000);

	it("settle requests once the write's own request has closed", async () => {
		register({
			FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "1200",
			FAKE_LSP_DELAY_ONLY_PULL_NUMBER: "2",
		});
		// Settle polls only a server that has answered before.
		await write(CLEAN);
		await write(BROKEN);
		await collectSettledLateAnswers({
			cwd: tmp,
			sessionId: "s6162",
			signal: undefined,
			isCurrent: () => true,
			runtime,
			cacheManager,
			lensGuardEnabled: false,
		});
		expect(requests()).toBe(3);
		expect(rows()).toHaveLength(1);
	}, 30_000);

	it("settle does not request again after a request that failed", async () => {
		register({
			FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "600",
			FAKE_LSP_DELAY_ONLY_PULL_NUMBER: "2",
			FAKE_LSP_ERROR_PULLS_AFTER_FIRST: "1",
		});
		// Settle polls only a server that has answered before.
		await write(CLEAN);
		await write(BROKEN);
		await sleep(900);
		await collectSettledLateAnswers({
			cwd: tmp,
			sessionId: "s6162",
			signal: undefined,
			isCurrent: () => true,
			runtime,
			cacheManager,
			lensGuardEnabled: false,
		});
		expect(requests()).toBe(3);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
	}, 30_000);

	// Nightly row typescript7: that id is also the one a tsserver check asks by.
	it("a document-pull server under the typescript id is requested too", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" }, "typescript");
		await write(BROKEN);
		await sleep(1200);
		const absorbed = await absorbLatePrimaryBlockers(runtime, tmp);
		expect(absorbed.recorded).toBe(1);
		expect(requests()).toBe(2);
	}, 30_000);

	it("a server without document pull is sent no request", async () => {
		register({ FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1" });
		await write(BROKEN);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		await absorbLatePrimaryBlockers(runtime, tmp);
		await turnEnd();
		expect(requests()).toBe(0);
	}, 30_000);

	it("an auxiliary still owed an answer is sent no request", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" });
		await write(BROKEN);
		await sleep(1200);
		// The same pair, registered as a scanner's instead of the primary's.
		resetPendingAuxiliaryCoverage();
		markPendingAuxiliaryCoverage(file, ["request-only"], Date.now());
		await turnEnd();
		expect(requests()).toBe(1);
	}, 30_000);

	it("an answered write is followed by no request", async () => {
		register({});
		await write(BROKEN);
		await absorbLatePrimaryBlockers(runtime, tmp);
		await turnEnd();
		expect(requests()).toBe(1);
	}, 30_000);
});
