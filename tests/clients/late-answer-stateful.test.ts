/**
 * #6094 slice 3: random sequences of edits, server answers, turn ends,
 * settles and commits over the real late-answer code. Only the language
 * server process is simulated: an in-process JSON-RPC peer behind the
 * `spawn` of a registry entry. The rules live in
 * `tests/support/late-answer-model.ts`.
 *
 * Recurrence this file guards: a late answer no reader delivers, or delivers
 * twice (#6094 slice 3, #6430, #6471, #6489).
 */
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { convertLspDiagnostics } from "../../clients/dispatch/utils/lsp-diagnostics.js";
import { evaluateGitGuard } from "../../clients/git-guard.js";
import {
	absorbLatePrimaryBlockers,
	collectSettledLateAnswers,
	type LateAnswerEntry,
	recordLatePrimaryBlockers,
} from "../../clients/late-answer-drain.js";
import { _setServersForFileForTests } from "../../clients/lsp/config.js";
import { LSP_SERVERS } from "../../clients/lsp/server.js";
import { getLSPService, resetLSPService } from "../../clients/lsp/index.js";
import {
	MAX_LATE_AUX_REARMS,
	peekLatePrimaryPairsToSettle,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import {
	assertDelivered,
	commit,
	edit,
	type CurrentFinding,
	type Finding,
	type LateAnswerDriver,
	LateAnswerModel,
	lateAnswerCommands,
	publish,
	republish,
	type Reply,
	settle,
	turnEnd,
} from "../support/late-answer-model.js";
import { assertNonEmptyScan } from "../support/sweep-kit.js";
import { setupTestEnvironment } from "./test-utils.js";

const SESSION = "stateful-6094";
/** A wait that lapses fast; the production env knob. */
const WAIT_MS = "250";

/**
 * How a simulated server behaves. `python` misses its wait and reads
 * unconfirmed. `marksman` publishes only when a file's findings change, so a
 * lapsed wait can read clean (`judgeSilence`).
 */
type Profile = string;

type Peer = ReturnType<typeof createMessageConnection>;

/** The only simulated part: a language server process, over two pipes. */
function simSpawn(onText: (peer: Peer, uri: string, text: string) => void) {
	const peers: Peer[] = [];
	const exits: Array<() => void> = [];
	const spawn = async () => {
		const toServer = new PassThrough();
		const toClient = new PassThrough();
		const peer = createMessageConnection(
			new StreamMessageReader(toServer),
			new StreamMessageWriter(toClient),
		);
		let exited = false;
		const exit = () => {
			if (exited) return;
			exited = true;
			child.exitCode = 1;
			child.emit("exit", 1, null);
			toClient.end();
			child.emit("close", 1, null);
		};
		const child = Object.assign(new EventEmitter(), {
			killed: false,
			exitCode: null as number | null,
			signalCode: null,
			pid: 0,
			kill: () => {
				exit();
				return true;
			},
			unref: () => {},
			ref: () => {},
		});
		peer.onRequest("initialize", () => ({
			capabilities: {
				textDocumentSync: 1,
				documentSymbolProvider: true,
				workspaceSymbolProvider: true,
			},
		}));
		// The probe answers at once, ahead of any diagnostics still owed.
		peer.onRequest("workspace/symbol", () => []);
		peer.onRequest("textDocument/documentSymbol", () => []);
		peer.onRequest("shutdown", () => null);
		peer.onNotification("exit", exit);
		peer.onNotification("textDocument/didOpen", (p: any) => {
			onText(peer, p.textDocument.uri, p.textDocument.text);
		});
		peer.onNotification("textDocument/didChange", (p: any) => {
			onText(peer, p.textDocument.uri, p.contentChanges.at(-1).text);
		});
		peer.listen();
		peers.push(peer);
		exits.push(exit);
		return {
			process: {
				process: child,
				stdin: toServer,
				stdout: toClient,
				stderr: new PassThrough(),
				pid: 0,
				command: "sim",
				args: [],
			} as never,
			source: "direct" as const,
		};
	};
	return {
		spawn,
		kill: () => {
			for (const exit of exits) exit();
		},
		/** An open check, from a server that has published nothing. */
		beginProgress: () =>
			peers.at(-1)!.sendNotification("$/progress", {
				token: "check",
				value: { kind: "begin", title: "check" },
			}),
		dispose: () => {
			for (const peer of peers) peer.dispose();
		},
	};
}

/** Reusable per run: one workspace, one service, one simulated server. */
function simulatedDriver(profile: Profile) {
	const env = setupTestEnvironment("pi-lens-late-stateful");
	const file = path.join(env.tmpDir, "code.sim");
	const cacheManager = new CacheManager(false);
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	runtime.beginTurn();
	// The process singleton, so the commit gate peeks the service that touched.
	// It outlives the run (a reset costs a second of teardown); each run has its
	// own workspace, so its own client.
	const service = getLSPService();

	let revision = 0;
	let reply: Reply = "never";
	let current: CurrentFinding[] = [];
	let standing: CurrentFinding[] = [];
	let sentTo: { peer: Peer; uri: string } | undefined;
	let findings = 0;
	let lastKey = "";
	/** The set a publish-on-change server left unsaid for the current text. */
	let unsaid: CurrentFinding[] = [];
	let late = false;
	const keyOf = (found: CurrentFinding[]) =>
		found.map((item) => item.message).join();
	const publishOnChange = profile === "marksman" || profile === "lua";
	let serverHolds: string | undefined;
	let held: (() => Promise<void>) | undefined;
	let sentThisEdit = false;
	let answered = false;
	let dead = false;

	const answer = async (peer: Peer, uri: string, found: CurrentFinding[]) => {
		lastKey = keyOf(found);
		standing = found;
		sentTo = { peer, uri };
		sentThisEdit = true;
		answered = true;
		await peer.sendNotification("textDocument/publishDiagnostics", {
			uri,
			diagnostics: found.map((item, line) => ({
				range: {
					start: { line, character: 0 },
					end: { line, character: 4 },
				},
				severity: item.severity === "error" ? 1 : 2,
				source: "sim",
				code: item.message,
				message: item.message,
			})),
		});
	};

	const server = simSpawn((peer, uri, text) => {
		if (path.resolve(fileURLToPath(uri)) !== path.resolve(file)) return;
		// The same bytes again are no new work for a push server.
		if (text === serverHolds) return;
		serverHolds = text;
		const found = current;
		// Publish-on-change servers say nothing for an unchanged set; an
		// answer they still owe stays owed.
		if (publishOnChange && keyOf(found) === lastKey) {
			unsaid = found;
			return;
		}
		held = undefined;
		unsaid = [];
		if (reply === "now") void answer(peer, uri, found);
		if (reply === "late")
			held = () => {
				late = true;
				return answer(peer, uri, found);
			};
	});

	_setServersForFileForTests(() => [
		{
			id: profile,
			name: `sim-${profile}`,
			extensions: [".sim"],
			idleEviction: "resident" as const,
			role: "language" as const,
			root: async () => env.tmpDir,
			spawn: server.spawn,
		},
	]);

	const turnEndDeps = {
		ctxCwd: env.tmpDir,
		getFlag: (name: string) => name === "lens-guard",
		dbg: () => {},
		runtime,
		cacheManager,
		sessionId: SESSION,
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
	} as never;

	/** Wait until the client's cache holds what the server last sent. */
	const publishedAt = async () =>
		(
			await service.readCachedDiagnosticsForServers(file, new Set([profile]))
		).get(profile)?.publishedAt ?? 0;
	/** Wait, one event loop turn at a time, until the client's entry fits. */
	const untilEntry = async (
		fits: (entry: LateAnswerEntry | undefined) => boolean,
	) => {
		const deadline = Date.now() + 10_000;
		for (;;) {
			const entry = (
				await service.readCachedDiagnosticsForServers(file, new Set([profile]))
			).get(profile);
			if (fits(entry)) return;
			if (Date.now() > deadline)
				throw new Error("the client never took what the server sent");
			await new Promise((resolve) => setImmediate(resolve));
		}
	};
	/** `after`: the publication time the new one must pass. */
	const delivered = (after = 0) =>
		untilEntry((entry) =>
			dead
				? entry === undefined
				: (entry?.publishedAt ?? 0) > after &&
					entry?.publishPending === false &&
					entry?.diags.length === standing.length,
		);

	/** Aborted: the next settle is cut before its first probe. */
	let signal: AbortSignal | undefined;
	/** The settle's own wall time, on the faked clock. */
	let settleMs = 0;
	const driver: LateAnswerDriver = {
		async edit(nextFinding, nextReply) {
			revision += 1;
			reply = nextReply;
			if (nextFinding !== "keep") {
				current =
					nextFinding === "none"
						? []
						: [{ message: `finding-${++findings}`, severity: nextFinding }];
			}
			standing = [];
			unsaid = [];
			late = false;
			sentTo = undefined;
			sentThisEdit = false;
			answered = false;
			// A line per finding a republish may add.
			const content = `revision ${revision}\n`.repeat(10);
			fs.writeFileSync(file, content);
			// Older than the touch, so the freshness gate reads it as this text.
			const past = new Date(Date.now() - 2_000 + revision);
			fs.utimesSync(file, past, past);
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				SESSION,
			);
			// The write path's order (`resyncLspFile`, then the dispatch runner).
			const readStamp = performance.now();
			const readAtMs = Date.now();
			await service.touchFile(file, content, {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
				saved: true,
				readStamp,
			});
			const result = await service.touchFile(file, content, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "dispatch",
				sessionId: SESSION,
				readStamp,
			});
			const inline = (result?.diags ?? []).map((d) => d.message);
			const readClean =
				result !== undefined && !result.inconclusive && inline.length === 0;
			// No driver runs the dispatch pipeline. Its last step is this
			// (`runtime-tool-result.ts`): a clean write drops the file's blockers,
			// and any other records what it saw, or what it could not re-check,
			// against the new bytes.
			const blockers = inline.length
				? convertLspDiagnostics(result!.diags, file).filter(
						(d) => d.semantic === "blocking",
					)
				: (runtime.blockers.getInlineBlockerDiagnostics(file) ?? []);
			runtime.blockers.clearInlineBlockers(file);
			if (!readClean && blockers.length > 0)
				recordLatePrimaryBlockers(
					runtime,
					file,
					profile,
					blockers,
					readAtMs,
					Buffer.from(content),
					SESSION,
				);
			return {
				inline,
				readClean,
				missedWait: !dead && !sentThisEdit,
				pairOrGap: peekLatePrimaryPairsToSettle().some(
					(pair) => pair.serverId === profile,
				),
			};
		},
		async publish() {
			const send = held;
			held = undefined;
			if (!send) return;
			await send();
			await delivered();
		},
		async republish(more) {
			if (dead || !sentTo) return;
			const added: CurrentFinding[] =
				more === "none"
					? []
					: [{ message: `finding-${++findings}`, severity: more }];
			const before = await publishedAt();
			// The stamp is in milliseconds; a republish must read as newer.
			while (Date.now() <= before)
				await new Promise((resolve) => setImmediate(resolve));
			await answer(sentTo.peer, sentTo.uri, [...standing, ...added]);
			await delivered(before);
		},
		async crash() {
			if (dead || serverHolds === undefined) return;
			dead = true;
			held = undefined;
			server.kill();
			await delivered();
		},
		async turnEnd() {
			cacheManager.writeCache("turn-end-findings", { content: "" }, env.tmpDir);
			await handleTurnEnd(turnEndDeps);
			return (
				cacheManager.readCache<{ content: string }>(
					"turn-end-findings",
					env.tmpDir,
				)?.data?.content ?? ""
			);
		},
		async settle() {
			// The settle wall is 3 s; move the clock instead of waiting it out.
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
			const started = Date.now();
			try {
				let done = false;
				const run = collectSettledLateAnswers({
					cwd: env.tmpDir,
					sessionId: SESSION,
					signal,
					isCurrent: () => true,
					runtime,
					cacheManager,
					lensGuardEnabled: true,
				}).finally(() => {
					done = true;
				});
				while (!done) {
					await new Promise((resolve) => setImmediate(resolve));
					await vi.advanceTimersToNextTimerAsync();
				}
				settleMs = Date.now() - started;
				return (await run) ?? "";
			} finally {
				vi.useRealTimers();
			}
		},
		async commit() {
			await absorbLatePrimaryBlockers(runtime, env.tmpDir, SESSION);
			return {
				blocked: evaluateGitGuard(runtime, cacheManager, env.tmpDir).block,
			};
		},
		published: () => standing,
		answered: () => answered,
		stillFound: () => [...standing, ...unsaid],
		alive: () => !dead,
		answeredLate: () => late,
	};

	return {
		driver,
		settleMs: () => settleMs,
		/** Record an edit, as each turn of a working session does. */
		touchTurn: () =>
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				SESSION,
			),
		/** A touch whose content was read before the one the server holds. */
		staleTouch: () =>
			service.touchFile(file, "stale\n", {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "dispatch",
				sessionId: SESSION,
				readStamp: 1,
			}),
		beginProgress: async () => {
			await server.beginProgress();
			await untilEntry((entry) => entry?.hasSpoken === true);
		},
		abortSettle: () => {
			signal = AbortSignal.abort();
		},
		async close() {
			server.kill();
			server.dispose();
			env.cleanup();
		},
	};
}

async function withDriver(
	profile: Profile,
	body: (
		driver: LateAnswerDriver,
		model: LateAnswerModel,
		settleMs: () => number,
		abortSettle: () => void,
		touchTurn: () => void,
		staleTouch: () => Promise<unknown>,
		beginProgress: () => Promise<void>,
	) => Promise<void>,
): Promise<void> {
	resetPendingAuxiliaryCoverage();
	resetBoundedTelemetry();
	resetDegradationLedger();
	const sim = simulatedDriver(profile);
	try {
		await body(
			sim.driver,
			new LateAnswerModel(),
			sim.settleMs,
			sim.abortSettle,
			sim.touchTurn,
			sim.staleTouch,
			sim.beginProgress,
		);
	} finally {
		await sim.close();
		_setServersForFileForTests(undefined);
	}
}

beforeEach(() => {
	vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", WAIT_MS);
});
afterAll(() => resetLSPService());
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	resetPendingAuxiliaryCoverage();
});

/** The sequences the random run must not be trusted to draw. */
const PINNED: Record<string, ReturnType<typeof edit>[]> = {
	"a warning published after a turn end that missed it": [
		edit("warning", "late"),
		turnEnd(),
		publish(),
		turnEnd(),
	],
	// Recurrence (#6514 F1): the server publishes less often than it is sent to,
	// so its backlog never closes, and a fixed error blocked every later commit.
	"an error recorded at a commit, then fixed": [
		edit("none", "now"),
		edit("none", "now"),
		edit("error", "late"),
		publish(),
		commit(),
		edit("none", "now"),
		commit(),
		turnEnd(),
		commit(),
	],
	"an error recorded at a commit, then fixed, answered late": [
		edit("none", "now"),
		edit("none", "now"),
		edit("error", "late"),
		publish(),
		commit(),
		edit("none", "late"),
		publish(),
		commit(),
		turnEnd(),
		commit(),
	],
	// Recurrence (#6514 F4): the touch returned the warning and turn end told it
	// again as late, from the pair the edit before had left.
	"a late warning the next touch returns is not told again": [
		edit("warning", "late"),
		edit("keep", "now"),
		turnEnd(),
	],
	"a late warning the next touch returns, then settle": [
		edit("warning", "late"),
		edit("keep", "now"),
		settle(),
		turnEnd(),
	],
	// Recurrence (#6514 F6, seed 14): the commit gate records the error first, and
	// the turn that follows wrote no file, so its turn end tells nothing.
	"an error first recorded at a commit is told once the run ends": [
		edit("error", "late"),
		turnEnd(),
		publish(),
		commit(),
	],
	"an untold finding an edit leaves is in the next answer": [
		edit("error", "late"),
		edit("keep", "late"),
		publish(),
		commit(),
		turnEnd(),
	],
	"a warning beside a blocker is told once across republishes": [
		edit("error", "late"),
		publish(),
		turnEnd(),
		republish("warning"),
		turnEnd(),
		republish("none"),
		turnEnd(),
	],
	"a delivered answer published again is told once": [
		edit("warning", "late"),
		publish(),
		turnEnd(),
		republish("none"),
		turnEnd(),
	],
	"a finding added after an error was told arrives": [
		edit("error", "late"),
		publish(),
		turnEnd(),
		republish("error"),
		turnEnd(),
	],
	"a missed wait, then the error, at turn end": [
		edit("error", "late"),
		publish(),
		turnEnd(),
		commit(),
	],
	"a missed wait, then the error, at settle": [
		edit("error", "late"),
		publish(),
		settle(),
		turnEnd(),
	],
	"a missed wait, then the error, at commit": [
		edit("error", "late"),
		publish(),
		commit(),
	],
	"a silent clean, then the error": [
		edit("none", "now"),
		edit("error", "late"),
		publish(),
		commit(),
		turnEnd(),
	],
	"a settle, then a turn end, tell a warning once": [
		edit("warning", "late"),
		publish(),
		settle(),
		turnEnd(),
	],
};

describe.each(["python", "marksman"])(
	"late answers, simulated %s server (#6094)",
	(profile) => {
		it("holds the rules over the pinned sequences", async () => {
			for (const [name, commands] of Object.entries(PINNED)) {
				await withDriver(profile, async (driver, model) => {
					for (const command of commands) await command.run(model, driver);
					await assertDelivered(model, driver);
				}).catch((error: unknown) => {
					throw new Error(`${name}: ${String(error)}`, { cause: error });
				});
			}
		}, 60_000);

		it("holds the rules over random sequences", async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.commands(lateAnswerCommands, { maxCommands: 8, size: "max" }),
					async (commands) => {
						await withDriver(profile, async (driver, model) => {
							await fc.asyncModelRun(() => ({ model, real: driver }), commands);
							await assertDelivered(model, driver);
						});
					},
				),
				{ seed: 6094, numRuns: 12, endOnFailure: false },
			);
		}, 60_000);
	},
);

describe("every registry primary that misses its wait (#6094)", () => {
	// Recurrence: the mark was limited to one strategy trait, so only rust's
	// late answer was ever collected. The list is the registry's own.
	it("leaves a pair", async () => {
		const primaries = LSP_SERVERS.filter((s) => s.role !== "auxiliary");
		assertNonEmptyScan("registry primaries", primaries.length, 20);
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "100");
		const env = setupTestEnvironment("pi-lens-late-registry");
		const silent = simSpawn(() => {});
		_setServersForFileForTests((filePath) =>
			primaries
				.filter((s) => filePath.endsWith(`.${s.id}`))
				.map((s) => ({
					id: s.id,
					name: s.name,
					extensions: [`.${s.id}`],
					idleEviction: "resident" as const,
					role: s.role,
					root: async () => env.tmpDir,
					spawn: silent.spawn,
				})),
		);
		resetLSPService();
		const service = getLSPService();
		try {
			// One at a time: a burst of cold spawns outruns the spawn budget.
			for (const { id } of primaries) {
				const file = path.join(env.tmpDir, `code.${id}`);
				fs.writeFileSync(file, "text\n");
				await service.touchFile(file, "text\n", {
					diagnostics: "document",
					collectDiagnostics: true,
					clientScope: "primary",
					source: "dispatch",
					sessionId: SESSION,
				});
			}
			const marked = new Set(
				peekLatePrimaryPairsToSettle().map((pair) => pair.serverId),
			);
			expect(
				primaries.map((s) => s.id).filter((id) => !marked.has(id)),
			).toEqual([]);
		} finally {
			resetLSPService();
			silent.dispose();
			_setServersForFileForTests(undefined);
			env.cleanup();
		}
	}, 30_000);
});

describe("a finding after a silent clean (#6094)", () => {
	// Recurrence: marksman and lua read "clean" while they still owed the
	// finding, and no reader looked again. The read must stay clean: the fix
	// adds no wait, only the pair.
	it.each<[string, Finding]>([
		["marksman", "error"],
		["lua", "warning"],
	])(
		"%s reads clean, then its %s is delivered",
		async (profile, severity) => {
			await withDriver(profile, async (driver, model) => {
				await driver.edit("none", "now");
				const seen = await driver.edit(severity, "late");
				expect(seen).toMatchObject({ readClean: true, pairOrGap: true });
				await driver.publish();
				const { blocked } = await driver.commit();
				expect(blocked).toBe(severity === "error");
				await assertDelivered(model, driver);
				expect(model.reached.size).toBe(1);
			});
		},
		30_000,
	);

	// Recurrence: a mark on every silent clean would make each clean edit wait
	// at settle, and end in a "no answer" line at the re-arm ceiling.
	it("a true clean costs no settle wait and reports no missing answer", async () => {
		await withDriver(
			"marksman",
			async (driver, _model, settleMs, abortSettle, touchTurn) => {
				await driver.edit("none", "now");
				const seen = await driver.edit("none", "now");
				expect(seen).toMatchObject({ readClean: true, pairOrGap: true });
				expect(await driver.settle()).toBe("");
				expect(settleMs()).toBeLessThan(1_000);
				const told: string[] = [];
				for (let turn = 0; turn < MAX_LATE_AUX_REARMS + 2; turn += 1)
					told.push((touchTurn(), await driver.turnEnd()));
				expect(told.join("")).toBe("");
				await driver.edit("none", "now");
				abortSettle();
				await driver.settle();
				expect(
					getDegradationSummary().filter(
						(group) => group.kind === "lsp-scanner-coverage-gap",
					),
				).toEqual([]);
			},
		);
	}, 30_000);
});

describe("which touch owns the pair, and what settle waits for (#6094)", () => {
	// Recurrence (#6514 F8): a mark for a send the server never got would move
	// the newer touch's baseline past the answer that touch is owed.
	it("a superseded send leaves the newer touch's pair as it is", async () => {
		await withDriver("python", async (driver, _m, _s, _a, _t, staleTouch) => {
			await driver.edit("error", "late");
			const [pair] = peekLatePrimaryPairsToSettle();
			expect(pair).toBeDefined();
			expect(await staleTouch()).toMatchObject({
				supersededServerIds: ["python"],
			});
			expect(peekLatePrimaryPairsToSettle()[0]).toBe(pair);
		});
	});

	// Recurrence (#6514 F3): settle waited its whole 3 s for a server that never
	// says anything, and a quit in that wait lost pi's shutdown.
	it("settle waits only for a server that has said something", async () => {
		await withDriver("python", async (driver, _model, settleMs) => {
			await driver.edit("error", "never");
			await driver.settle();
			expect(settleMs()).toBeLessThan(1_000);
			expect(peekLatePrimaryPairsToSettle()).toHaveLength(1);
			await driver.edit("none", "now");
			await driver.edit("error", "never");
			await driver.settle();
			expect(settleMs()).toBeGreaterThanOrEqual(2_900);
		});
	});

	it("settle waits for a server that has only reported progress", async () => {
		await withDriver(
			"python",
			async (driver, _m, settleMs, _a, _t, _s, beginProgress) => {
				await driver.edit("error", "never");
				await beginProgress();
				await driver.settle();
				expect(settleMs()).toBeGreaterThanOrEqual(2_900);
			},
		);
	});

	// Accepted: a publish-on-change server says nothing for an unchanged set, so
	// an edit made before the finding was told leaves it untold. The file must
	// then not read clean, and the pair must stay owed.
	it("a set left unsaid reads unconfirmed and stays owed", async () => {
		await withDriver("marksman", async (driver) => {
			await driver.edit("none", "now");
			await driver.edit("error", "late");
			await driver.publish();
			expect(await driver.edit("keep", "now")).toMatchObject({
				readClean: false,
				pairOrGap: true,
			});
			expect(peekLatePrimaryPairsToSettle()[0]?.silentClean).toBeUndefined();
		});
	});
});

// #6094 slice 2: an answer the touch took, replaced later, owes no pair.
it.fails("#6094 slice 2: an empty answer replaced by an error is delivered", async () => {
	await withDriver("python", async (driver, model) => {
		await driver.edit("none", "now");
		await driver.republish("error");
		await assertDelivered(model, driver);
	});
});
