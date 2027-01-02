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
import {
	onTestFinished,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { CacheManager } from "../../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	absorbLatePrimaryBlockers,
	collectSettledLateAnswers,
	hasStoredLateAnswer,
} from "../../../clients/late-answer-drain.js";
import { getLSPService } from "../../../clients/lsp/capabilities.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import type { LSPProcess } from "../../../clients/lsp/launch.js";
import {
	drainPendingAuxiliaryCoverage,
	keepCutPair,
	markPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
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
		resetDegradationLedger();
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
			// Covers the server's start, which the write budget does not (#4909).
			maxClientWaitMs: 10_000,
			maxDiagnosticsWaitMs: WRITE_BUDGET_MS,
		});
	}

	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const rows = () => runtime.blockers.getInlineBlockerDiagnostics(file) ?? [];

	async function turnEnd(
		edits = true,
		started?: Record<"knip" | "madge" | "dead", () => unknown>,
	) {
		// An edit of its own, so this turn end does not depend on the quiet one.
		if (edits)
			cacheManager.addModifiedRange(
				path.join(tmp, "notes.txt"),
				{ start: 1, end: 1 },
				false,
				tmp,
				"s6162",
			);
		await handleTurnEnd({
			ctxCwd: tmp,
			getFlag: (name: string) =>
				started !== undefined &&
				(name === "lens-turn-end-madge" || name === "lens-actionable-warnings"),
			dbg: () => {},
			runtime,
			cacheManager,
			knipClient: {
				ensureAvailable: async () => false,
				analyze: async () => {
					await started?.knip();
					return {
						success: true,
						issues: [],
						unusedExports: [],
						unusedFiles: [],
						unusedDeps: [],
						summary: "skipped",
					};
				},
			},
			deadCodeClients: started
				? [{ id: "dead", detect: () => started.dead() }]
				: [],
			depChecker: {
				ensureAvailable: async () => (await started?.madge()) === true,
			},
			testRunnerClient: { getTestRunTarget: () => null },
			resetLSPService: () => {},
			resetFormatService: () => {},
		} as any);
		return (
			cacheManager.readCache<{ content: string }>("turn-end-findings", tmp)
				?.data?.content ?? ""
		);
	}

	it("turn end reads the late answer and tells the error once", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" });
		const first = await write(BROKEN);
		expect(first?.inconclusive).toBe(true);
		await sleep(1200);
		const content = await turnEnd();
		expect(content).toContain("actual diagnostic");
		expect(content.split("actual diagnostic").length - 1).toBe(1);
		expect(rows()).toHaveLength(1);
		expect(requests()).toBe(1);
		runtime.beginTurn();
		await turnEnd();
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(1);
		expect(rows()).toHaveLength(1);
	}, 30_000);

	// #6162: an answer stored after the write reached nobody while the agent
	// only read: a turn with no edit returned before the late reads. That turn
	// reads what is stored and asks no server for the other owed file.
	it("a turn that edits nothing tells the stored late answer and asks nothing", async () => {
		register({
			FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900",
			FAKE_LSP_SILENT_PULL_FROM: "2",
			FAKE_LSP_SILENT_PULL_TO: "2",
			FAKE_LSP_SILENT_PULL_ERROR: "1",
		});
		await write(BROKEN);
		await write(BROKEN, path.join(tmp, "other.fkr"));
		cacheManager.clearTurnState(tmp, { kind: "pi", id: "s6162" }, "s6162");
		await sleep(1200);
		runtime.beginTurn();
		const before = requests();
		setProjectTrustState("trusted");
		onTestFinished(resetProjectTrust);
		const started = {
			knip: vi.fn(async () => false),
			madge: vi.fn(async () => false),
			dead: vi.fn(() => false),
			reopen: vi.spyOn(service, "reconcilePendingPrimaryOpen"),
			touch: vi.spyOn(service, "touchFile"),
		};
		cacheManager.writeCache(
			"actionable-warnings",
			{
				files: [
					{
						filePath: main,
						displayPath: "main.ts",
						origin: "deferred",
						generatedAt: new Date().toISOString(),
						warnings: [],
					},
				],
			},
			tmp,
		);
		const content = await turnEnd(false, started);
		expect(content.split("actual diagnostic").length - 1).toBe(1);
		expect(requests()).toBe(before);
		// Nothing else starts a tool or sends a request on that turn either.
		for (const spy of Object.values(started))
			expect(spy).not.toHaveBeenCalled();
		// Read once: the next quiet turn returns early again.
		expect(await hasStoredLateAnswer(undefined)).toBe(false);
	}, 30_000);

	it("the stored-answer record names the server", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" });
		await write(BROKEN);
		await sleep(1200);
		const group = getDegradationSummary().find(
			(one) => one.kind === "lsp-pull-late-answer-stored",
		);
		expect(group?.latestReasons[0]?.subject).toMatch(/^request-only::/);
	}, 30_000);

	// Recurrence (#6740 review): a pair whose rows the message cap cut has told
	// keys, so it read as told and no quiet turn came back for the rest.
	it("an answer cut by the message cap is still owed to a quiet turn", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" });
		await write(BROKEN);
		await sleep(1200);
		const [pair] = drainPendingAuxiliaryCoverage();
		expect(keepCutPair(pair!, [])).toBe(true);
		expect(await hasStoredLateAnswer(undefined)).toBe(true);
	}, 30_000);

	it("the commit gate reads the late answer and records the blocker", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" });
		await write(BROKEN);
		await sleep(1200);
		const absorbed = await absorbLatePrimaryBlockers(runtime, tmp);
		expect(absorbed.recorded).toBe(1);
		expect(requests()).toBe(1);
	}, 30_000);

	it("a server that never answers is not sent the same question twice", async () => {
		register({ FAKE_LSP_RESPOND_PULL_WITH: "timeout" });
		await write(BROKEN);
		await absorbLatePrimaryBlockers(runtime, tmp);
		const afterFirstReader = requests();
		// The write's created-file notice is newer than its request, so one
		// reader asks anew; that one stays open.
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

	const settle = () =>
		collectSettledLateAnswers({
			cwd: tmp,
			sessionId: "s6162",
			signal: undefined,
			isCurrent: () => true,
			runtime,
			cacheManager,
			lensGuardEnabled: false,
		});
	const unconfirmed = () =>
		getDegradationSummary().find(
			(group) => group.kind === "late-answer-unconfirmed",
		)?.count ?? 0;
	async function turns(count: number) {
		for (let i = 0; i < count; i++) {
			runtime.beginTurn();
			await turnEnd();
		}
	}
	/** Closes every pull from the given one on with no answer. */
	const silentFrom = (from: number, to?: number) => ({
		FAKE_LSP_SILENT_PULL_ERROR: "1",
		FAKE_LSP_SILENT_PULL_FROM: String(from),
		...(to !== undefined && { FAKE_LSP_SILENT_PULL_TO: String(to) }),
	});

	// #6162 r2: settle paid 750 ms per file, up to its 3 s wall, for a server
	// that had never said anything (#6094: settle adds no wait for it).
	it("settle reads a server that never spoke once and sends it no request", async () => {
		register(silentFrom(1));
		await write(BROKEN);
		await settle();
		expect(requests()).toBe(1);
	}, 30_000);

	// The poll loop asked again on every pass while the server stayed silent.
	it("settle sends a server that has spoken one request over all its polls", async () => {
		register(silentFrom(2));
		await write(CLEAN);
		await write(BROKEN);
		await settle();
		expect(requests()).toBe(3);
	}, 30_000);

	// The turn end's absorb and its drain each asked, so a turn end cost twice.
	// The error reply closes the request, so nothing else holds the second back.
	it("a turn end sends one request across its absorb and its drain", async () => {
		register({
			...silentFrom(1),
		});
		await write(BROKEN);
		await turnEnd();
		expect(requests()).toBe(2);
	}, 30_000);

	// Every reader asked on every turn, with no end.
	it("asking ends after two unanswered requests until the bytes change", async () => {
		register(silentFrom(1));
		await write(BROKEN);
		await turns(4);
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(3);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		expect(rows()).toHaveLength(0);
		expect(unconfirmed()).toBe(1);
		// A new write of the same bytes changes nothing about the question.
		await write(BROKEN);
		const afterSame = requests();
		await turns(1);
		expect(requests()).toBe(afterSame);
		// New bytes are a new question.
		await write(BROKEN + "let b = 2;\n");
		const afterNew = requests();
		await turns(1);
		expect(requests()).toBe(afterNew + 1);
	}, 30_000);

	it("readers wait on the open request and send nothing", async () => {
		const release = path.join(tmp, "release");
		register({
			FAKE_LSP_SILENT_PULL_FROM: "1",
			FAKE_LSP_SILENT_PULL_TO: "1",
			FAKE_LSP_HOLD_PULL_NUMBER: "2",
			FAKE_LSP_HOLD_PULL_UNTIL_FILE: release,
		});
		await write(BROKEN);
		await sleep(100);
		await absorbLatePrimaryBlockers(runtime, tmp);
		// The write's created-file notice makes the first read a new question.
		expect(requests()).toBe(2);
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(2);
		// The reply is released while a reader waits: only a reader that joined
		// the open request has it when it returns.
		const reader = absorbLatePrimaryBlockers(runtime, tmp);
		await sleep(150);
		fs.writeFileSync(release, "");
		expect((await reader).recorded).toBe(1);
		expect(requests()).toBe(2);
	}, 30_000);

	it("a request cancelled before its send reports none", async () => {
		register(silentFrom(1));
		await write(BROKEN);
		const sent = await service.confirmCachedAnswer(
			main,
			"request-only",
			Date.now() + 750,
			AbortSignal.abort(),
		);
		expect(sent).toBeUndefined();
		expect(requests()).toBe(1);
	}, 30_000);

	it("a server that answers the second request is delivered once", async () => {
		register(silentFrom(1, 2));
		await write(BROKEN);
		const first = await turnEnd();
		runtime.beginTurn();
		const second = await turnEnd();
		runtime.beginTurn();
		await turnEnd();
		expect(first).not.toContain("actual diagnostic");
		expect(second.split("actual diagnostic").length - 1).toBe(1);
		expect(requests()).toBe(3);
		expect(unconfirmed()).toBe(0);
	}, 30_000);

	// Recurrence (#6717 verify): answered requests spent the limit too, so an
	// error written back a third time was never asked for.
	it("an answered request does not count toward the limit", async () => {
		register(silentFrom(1, 2));
		await write(BROKEN);
		await turns(2);
		expect(requests()).toBe(3);
		markPendingLatePrimaryCoverage(main, ["request-only"], Date.now());
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(4);
		expect(rows()).toHaveLength(1);
	}, 30_000);

	// Recurrence (#6717 bot review): a report that nothing changed is an answer,
	// yet it counted as silence, so the third wait sent no request.
	it("an unchanged report does not count toward the limit", async () => {
		register({
			FAKE_LSP_WIRE_SCRIPT: JSON.stringify({ pulls: ["finding", "unchanged"] }),
		});
		await write(BROKEN);
		for (let i = 0; i < 4; i++) {
			const before = requests();
			markPendingLatePrimaryCoverage(main, ["request-only"], Date.now());
			await absorbLatePrimaryBlockers(runtime, tmp);
			expect(requests()).toBe(before + 1);
		}
	}, 30_000);

	// Recurrence (#6717 bot review): a loading server's empty replies are
	// refused (#5487), yet each spent one of the two requests, so its error was
	// never asked for once it was ready.
	it("a server that is still loading spends no request", async () => {
		register({ FAKE_LSP_LOADING_MS: "5000" });
		await write(BROKEN);
		const before = requests();
		for (let i = 0; i < 3; i++) await absorbLatePrimaryBlockers(runtime, tmp);
		// Recurrence (#6717 review F7): the request waited for the load to end, so
		// every commit gate paid its whole budget. With time to spare for the
		// load, a wait would come back with a request sent.
		const roomy = Date.now() + 30_000;
		expect(
			await service.confirmCachedAnswer(main, "request-only", roomy),
		).not.toBe("requested");
		expect(requests()).toBe(before);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		await sleep(5000);
		const absorbed = await absorbLatePrimaryBlockers(runtime, tmp);
		expect(absorbed.recorded).toBe(1);
		expect(requests()).toBe(before + 1);
		expect(unconfirmed()).toBe(0);
	}, 30_000);

	it("a workspace that failed to load is still asked at most twice", async () => {
		register({ FAKE_LSP_LOADING_MS: "50", FAKE_LSP_LOADING_HEALTH: "error" });
		await write(BROKEN);
		await sleep(200);
		for (let i = 0; i < 4; i++) await absorbLatePrimaryBlockers(runtime, tmp);
		expect(unconfirmed()).toBe(1);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		const spent = requests();
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(spent);
	}, 30_000);

	it("an answer that arrives by itself after the limit is delivered", async () => {
		register({
			...silentFrom(1),
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:0",
			FAKE_LSP_PUSH_DIAGNOSTIC_DELAY_MS: "4000",
		});
		await write(BROKEN);
		await turns(2);
		expect(requests()).toBe(3);
		expect(unconfirmed()).toBe(1);
		await sleep(4500);
		runtime.beginTurn();
		expect(await turnEnd()).toContain("finding after a multibyte glyph");
		expect(requests()).toBe(3);
		// Recurrence (#6717 bot review): that answer left the count at its limit,
		// so the same bytes were never asked about again.
		markPendingLatePrimaryCoverage(main, ["request-only"], Date.now());
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(4);
	}, 30_000);

	// Recurrence (#6717 bot review): the next send cleared the answer's time, so
	// the old count held again once the file was changed back.
	it("an answer after the limit counts once the file is changed back", async () => {
		register({
			...silentFrom(1),
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:0",
			FAKE_LSP_PUSH_DIAGNOSTIC_DELAY_MS: "4000",
		});
		await write(BROKEN);
		await turns(2);
		expect(unconfirmed()).toBe(1);
		await sleep(4500);
		await write(BROKEN + "let b = 2;\n");
		await write(BROKEN);
		// The write's own request is still closing.
		await sleep(100);
		const before = requests();
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(before + 1);
	}, 30_000);

	// Recurrence (#6717 bot review): a client that owes a refresh reported a
	// request it never sent, which spent one of the two.
	it("a request cancelled while a refresh is owed reports none", async () => {
		register({ FAKE_LSP_REFRESH_GATE_MS: "never" }, "swift");
		// Only a package root owes the refresh.
		fs.writeFileSync(path.join(tmp, "Package.swift"), "");
		await write(CLEAN);
		const before = requests();
		const sent = await service.confirmCachedAnswer(
			main,
			"swift",
			Date.now() + 750,
			AbortSignal.abort(),
		);
		expect(sent).toBeUndefined();
		expect(requests()).toBe(before);
	}, 30_000);

	it("a new session asks again about the same bytes", async () => {
		register(silentFrom(1));
		await write(BROKEN);
		for (let i = 0; i < 3; i++) {
			await absorbLatePrimaryBlockers(runtime, tmp);
			await sleep(100);
		}
		expect(requests()).toBe(3);
		resetPendingAuxiliaryCoverage();
		markPendingLatePrimaryCoverage(main, ["request-only"], Date.now());
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(4);
	}, 30_000);

	// Each request makes the reply to the one before it stale, so two sessions
	// that wait on one file must not each send one.
	it("two sessions waiting on one file share one request", async () => {
		register(silentFrom(1));
		await write(BROKEN);
		resetPendingAuxiliaryCoverage();
		const at = Date.now();
		for (const session of ["one", "two"])
			markPendingLatePrimaryCoverage(
				main,
				["request-only"],
				at,
				undefined,
				session,
			);
		await absorbLatePrimaryBlockers(runtime, tmp);
		expect(requests()).toBe(2);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(2);
	}, 30_000);

	// Settle reads one session's pairs, the commit gate every session's.
	it("one session's old answer does not lift the limit for another's wait", async () => {
		register(silentFrom(2));
		await write(BROKEN);
		resetPendingAuxiliaryCoverage();
		const mark = (at: number, session: string) =>
			markPendingLatePrimaryCoverage(
				main,
				["request-only"],
				at,
				undefined,
				session,
			);
		const old = Date.now() - 60_000;
		mark(old, "s6162");
		mark(Date.now(), "two");
		for (let i = 0; i < 4; i++) {
			await absorbLatePrimaryBlockers(runtime, tmp);
			mark(old, "s6162");
			await settle();
			await sleep(100);
		}
		expect(requests()).toBe(3);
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
		// #6094: the stored clean answer is about the text before, so the pair
		// is not done with it: that text may come back.
		const [pair] = peekPendingLatePrimaryCoverage();
		expect(pair?.toldKeys?.size).toBe(0);
		expect(pair?.deliveredAnswerAtMs).toBeUndefined();
	}, 30_000);

	it("settle reads the answer of the write's open request", async () => {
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
		expect(requests()).toBe(2);
		expect(rows()).toHaveLength(1);
	}, 30_000);

	it("settle does not request again after a request that failed", async () => {
		register(silentFrom(2));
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
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
	}, 30_000);

	// Nightly row typescript7: that id is also the one a tsserver check asks by.
	it("a document-pull server under the typescript id is read late too", async () => {
		register({ FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS: "900" }, "typescript");
		await write(BROKEN);
		await sleep(1200);
		const absorbed = await absorbLatePrimaryBlockers(runtime, tmp);
		expect(absorbed.recorded).toBe(1);
		expect(requests()).toBe(1);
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
