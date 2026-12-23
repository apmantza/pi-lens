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
import { resetOncePerSessionPhases } from "../../clients/latency-logger.js";
import { _setServersForFileForTests } from "../../clients/lsp/config.js";
import { LSP_SERVERS } from "../../clients/lsp/server.js";
import { getLSPService, resetLSPService } from "../../clients/lsp/index.js";
import {
	MAX_LATE_AUX_REARMS,
	owesAnswer,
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
 * lapsed wait can read clean (`judgeSilence`). `typescript` also answers
 * tsserver's direct command. `pull` is asked for a clean file and never
 * publishes.
 */
type Profile = string;

type Peer = ReturnType<typeof createMessageConnection>;

/** What the simulated server does on a request, beyond a changed text. */
interface PeerRequests {
	/** The liveness probe of a silence that may read clean. */
	onProbe?: () => Promise<void>;
	/** tsserver's direct command; a throw is a failed command. */
	onCommand?: (sub: string) => Promise<unknown[]>;
	/** A document pull; with it, the server advertises pull diagnostics. */
	onPull?: () => Promise<unknown[]>;
}

/** The only simulated part: a language server process, over two pipes. */
function simSpawn(
	onText: (peer: Peer, uri: string, text: string) => void,
	{ onProbe, onCommand, onPull }: PeerRequests = {},
) {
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
				...(onCommand && {
					executeCommandProvider: { commands: ["typescript.tsserverRequest"] },
				}),
				...(onPull && {
					diagnosticProvider: {
						interFileDependencies: false,
						workspaceDiagnostics: false,
					},
				}),
			},
		}));
		// The probe answers ahead of any diagnostics still owed.
		peer.onRequest("workspace/symbol", async () => {
			await onProbe?.();
			return [];
		});
		if (onCommand)
			peer.onRequest("workspace/executeCommand", async (p: any) => ({
				success: true,
				body: await onCommand(p.arguments[0]),
			}));
		if (onPull)
			peer.onRequest("textDocument/diagnostic", async () => ({
				kind: "full",
				items: await onPull(),
			}));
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
	let openOn: typeof sentTo;
	let findings = 0;
	let lastKey = "";
	/** The set a publish-on-change server left unsaid for the current text. */
	let unsaid: CurrentFinding[] = [];
	const keyOf = (found: CurrentFinding[]) =>
		found.map((item) => item.message).join();
	const codeOf = (item: CurrentFinding) => Number(item.message.split("-")[1]);
	const publishOnChange = profile === "marksman" || profile === "lua";
	let serverHolds: string | undefined;
	let held: (() => Promise<void>) | undefined;
	let sentThisEdit = false;
	let answered = false;
	let dead = false;
	/** Commands asked since the edit; the wait's own confirm asks the first 3. */
	let commands = 0;

	/** The held answer lands now, before any request that found it is answered. */
	let gap: Promise<void> | undefined;
	const publishInGap = async () => {
		if (reply !== "between") return;
		const send = held;
		held = undefined;
		if (send) gap = send().then(() => delivered());
		await gap;
	};
	const onCommand = async (sub: string) => {
		if (sub === "projectInfo") throw new Error("No Project.");
		commands += 1;
		if (commands > 3) await publishInGap();
		if (reply !== "command") throw new Error("No Project.");
		standing = current;
		sentTo = openOn;
		sentThisEdit = true;
		answered = true;
		if (sub !== "semanticDiagnosticsSync") return [];
		return current.map((item, line) => ({
			message: item.message,
			category: item.severity,
			code: codeOf(item),
			startLocation: { line: line + 1, offset: 1 },
			endLocation: { line: line + 1, offset: 5 },
		}));
	};

	const diagnosticOf = (item: CurrentFinding, line: number) => ({
		range: {
			start: { line, character: 0 },
			end: { line, character: 4 },
		},
		severity: item.severity === "error" ? 1 : 2,
		source: "typescript",
		code: codeOf(item),
		message: item.message,
	});
	const answer = async (peer: Peer, uri: string, found: CurrentFinding[]) => {
		lastKey = keyOf(found);
		standing = found;
		sentTo = { peer, uri };
		sentThisEdit = true;
		answered = true;
		// A pull server cannot send a set; it asks to be pulled again.
		if (profile === "pull")
			await peer.sendRequest("workspace/diagnostic/refresh");
		else
			await peer.sendNotification("textDocument/publishDiagnostics", {
				uri,
				diagnostics: found.map(diagnosticOf),
			});
	};

	const onText = (peer: Peer, uri: string, text: string) => {
		if (path.resolve(fileURLToPath(uri)) !== path.resolve(file)) return;
		// The same bytes again are no new work for a push server.
		if (text === serverHolds) return;
		serverHolds = text;
		openOn = { peer, uri };
		const found = current;
		// Publish-on-change servers say nothing for an unchanged set; an
		// answer they still owe stays owed.
		if (publishOnChange && keyOf(found) === lastKey) {
			unsaid = found;
			return;
		}
		held = undefined;
		unsaid = [];
		if (profile === "pull") return;
		const byCommand = reply === "command" && profile === "typescript";
		// typescript-language-server publishes nothing from clean to clean.
		if (byCommand && found.length === 0 && lastKey === "") return;
		if (reply === "now" || (reply === "command" && !byCommand))
			void answer(peer, uri, found);
		else if (reply !== "never") held = () => answer(peer, uri, found);
	};
	/** A pull the server does not answer is held until the driver closes. */
	let releasePulls = () => {};
	const closed = new Promise<void>((resolve) => {
		releasePulls = resolve;
	});
	const server = simSpawn(onText, {
		onProbe: publishInGap,
		...(profile === "typescript" && { onCommand }),
		...(profile === "pull" && {
			onPull: async () => {
				if (reply !== "now") await closed;
				// The first pull reads the edit's set; later ones a republished one.
				if (!sentThisEdit) standing = current;
				sentTo = openOn;
				sentThisEdit = true;
				answered = true;
				return standing.map(diagnosticOf);
			},
		}),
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
			sentTo = undefined;
			sentThisEdit = false;
			answered = false;
			commands = 0;
			gap = undefined;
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
			// The settle wall is 3 s; move the clock instead of waiting it out,
			// after the real file reads of a pass had time to finish.
			const realSetTimeout = setTimeout;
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
					await new Promise((resolve) => realSetTimeout(resolve, 10));
					if (!done) await vi.advanceTimersToNextTimerAsync();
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
		staleTouch: (sessionId: string | null = SESSION) =>
			service.touchFile(file, "stale\n", {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "dispatch",
				sessionId: sessionId ?? undefined,
				readStamp: 1,
			}),
		/** `lsp_diagnostics` on this one file: no edit, no session id. */
		query: () =>
			service.touchFile(file, fs.readFileSync(file, "utf8"), {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "lsp_diagnostics",
				explicitQuery: true,
				saved: true,
			}),
		beginProgress: async () => {
			await server.beginProgress();
			await untilEntry((entry) => entry?.hasSpoken === true);
		},
		abortSettle: () => {
			signal = AbortSignal.abort();
		},
		async close() {
			releasePulls();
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
		staleTouch: (sessionId?: string | null) => Promise<unknown>,
		beginProgress: () => Promise<void>,
		query: () => Promise<unknown>,
	) => Promise<void>,
): Promise<void> {
	resetPendingAuxiliaryCoverage();
	resetBoundedTelemetry();
	resetOncePerSessionPhases();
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
			sim.query,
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
	// Recurrence (#6514 r3): the mark read the client again after the answer was
	// frozen, so a finding published in between was recorded as told.
	"a first finding published after the answer was frozen": [
		edit("none", "now"),
		edit("warning", "between"),
	],
	"an owed finding published after the answer was frozen": [
		edit("none", "now"),
		edit("error", "late"),
		edit("keep", "between"),
		commit(),
	],
	// The other direction: the command returned it, and the mark did not say so.
	"a late finding the direct command returns is not told again": [
		edit("none", "now"),
		edit("warning", "late"),
		edit("keep", "command"),
		publish(),
		turnEnd(),
	],
	"a silent clean, then the error": [
		edit("none", "now"),
		edit("error", "late"),
		publish(),
		commit(),
		turnEnd(),
	],
	// Recurrence (#6423): elixir-ls published an empty set, the touch read the
	// file clean, and the errors that replaced the set reached nobody.
	"a clean answer replaced by an error, at turn end": [
		edit("none", "now"),
		republish("error"),
		turnEnd(),
		commit(),
	],
	"a clean answer replaced by an error, at commit": [
		edit("none", "now"),
		republish("error"),
		commit(),
	],
	"a clean answer replaced by a warning, at settle": [
		edit("none", "now"),
		republish("warning"),
		settle(),
		turnEnd(),
	],
	"a clean answer republished empty, read, then replaced": [
		edit("none", "now"),
		republish("none"),
		commit(),
		turnEnd(),
		republish("error"),
		turnEnd(),
	],
	"a late empty answer a commit read, then replaced": [
		edit("none", "late"),
		publish(),
		commit(),
		republish("error"),
		commit(),
	],
	"a late empty answer a turn end read, then replaced": [
		edit("none", "late"),
		publish(),
		turnEnd(),
		republish("warning"),
		turnEnd(),
	],
	"a finding added to an answer the touch returned": [
		edit("warning", "now"),
		republish("error"),
		turnEnd(),
	],
	// Recurrence (#6514 r2): marksman does not publish an unchanged set again.
	"an untold error the next edit keeps": [
		edit("error", "late"),
		publish(),
		edit("keep", "never"),
		turnEnd(),
		settle(),
	],
	"an untold warning two edits keep": [
		edit("warning", "late"),
		publish(),
		edit("keep", "never"),
		edit("keep", "never"),
		turnEnd(),
	],
	"an untold finding beside a told one the next edit keeps": [
		edit("warning", "late"),
		publish(),
		turnEnd(),
		republish("warning"),
		edit("keep", "never"),
		turnEnd(),
	],
	"an untold finding a newer answer replaces": [
		edit("warning", "late"),
		publish(),
		edit("none", "now"),
		turnEnd(),
	],
	"an untold finding a newer late answer replaces": [
		edit("warning", "late"),
		publish(),
		edit("none", "late"),
		publish(),
		turnEnd(),
	],
	"a told finding the next edit keeps is not told again": [
		edit("warning", "late"),
		publish(),
		turnEnd(),
		edit("keep", "never"),
		turnEnd(),
	],
	"a settle, then a turn end, tell a warning once": [
		edit("warning", "late"),
		publish(),
		settle(),
		turnEnd(),
	],
};

describe.each(["python", "marksman", "typescript"])(
	"late answers, simulated %s server (#6094)",
	(profile) => {
		it("holds the rules over the pinned sequences", async () => {
			const broken: string[] = [];
			for (const [name, commands] of Object.entries(PINNED)) {
				await withDriver(profile, async (driver, model) => {
					for (const command of commands) await command.run(model, driver);
					await assertDelivered(model, driver);
				}).catch((error: unknown) => {
					broken.push(`${name}: ${String(error)}`);
				});
			}
			expect(broken).toEqual([]);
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

describe("every registry primary, when its answer changes later (#6094)", () => {
	// Recurrence (#6423, #6094): elixir-ls and F# replaced an empty answer that
	// the touch had read as clean. The list is the registry's own, so a server
	// that joins it is covered, whatever its wait policy.
	it("delivers a replaced empty answer and an untold finding", async () => {
		const primaries = LSP_SERVERS.filter((s) => s.role !== "auxiliary");
		assertNonEmptyScan("registry primaries", primaries.length, 20);
		const lost: string[] = [];
		for (const { id } of primaries) {
			for (const [name, commands] of Object.entries({
				replaced: [edit("none", "now"), republish("error"), turnEnd()],
				untold: [edit("error", "late"), publish(), edit("keep", "never")],
			})) {
				await withDriver(id, async (driver, model) => {
					for (const command of commands) await command.run(model, driver);
					await assertDelivered(model, driver);
				}).catch((error: unknown) => {
					lost.push(`${id} ${name}: ${String(error)}`);
				});
			}
		}
		expect(lost).toEqual([]);
	}, 120_000);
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

	// Recurrence (#6514 F3): settle waited its whole 3 s, on every run, for a
	// server that never says anything.
	it("settle waits once a session for a server that has said nothing", async () => {
		await withDriver("python", async (driver, _model, settleMs) => {
			await driver.edit("error", "never");
			await driver.settle();
			expect(settleMs()).toBeGreaterThanOrEqual(2_900);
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

	// Recurrence (measured on a cold fsautocomplete with 2 CPUs): the first
	// answer came 0.5 to 1.2 s after the touch, and settle had not waited.
	it("settle delivers a cold server's first answer", async () => {
		await withDriver("python", async (driver) => {
			await driver.edit("error", "late");
			const settling = driver.settle();
			await driver.publish();
			expect(await settling).toContain("finding-1");
		});
	});

	// Recurrence it prevents: a silence nobody could judge (this touch started
	// the server) taken for an unchanged set, with no set published before.
	it("a cold marksman's silence stays owed", async () => {
		await withDriver("marksman", async (...sim) => {
			await sim[5]();
			const [pair] = peekLatePrimaryPairsToSettle();
			expect(pair && owesAnswer(pair)).toBe(true);
		});
	});

	// Recurrence (#6514 r3): the direct command read the file clean, and the
	// pair of the edit before stayed owed: settle waited its whole 3 s.
	it("a clean the direct command confirms leaves nothing owed", async () => {
		await withDriver("typescript", async (driver, _model, settleMs) => {
			await driver.edit("none", "now");
			await driver.edit("error", "late");
			expect(await driver.edit("none", "command")).toMatchObject({
				readClean: true,
			});
			expect(await driver.settle()).toBe("");
			expect(settleMs()).toBeLessThan(1_000);
			await driver.republish("error");
			expect(await driver.settle()).toContain("finding-2");
		});
	});

	// Recurrence (#6094, measured 2026-12-23): sourcekit-lsp answered the pull
	// empty while SwiftPM still read the manifest, then asked to be pulled again.
	it.each([
		["settle", (driver: LateAnswerDriver) => driver.settle()],
		["turn end", (driver: LateAnswerDriver) => driver.turnEnd()],
	] as const)(
		"%s tells what a second pull found after an empty one",
		async (_name, read) => {
			await withDriver("pull", async (driver, _model, settleMs) => {
				expect((await driver.edit("none", "now")).readClean).toBe(true);
				await driver.settle();
				expect(settleMs()).toBeLessThan(1_000);
				await driver.republish("error");
				expect((await driver.commit()).blocked).toBe(true);
				expect(await read(driver)).toContain("finding-1");
			});
		},
	);

	// Recurrence (#6094, the nightly's Swift row): `lsp_diagnostics` read a file
	// nobody had edited clean, and the answer that replaced it was never told.
	it("settle tells what replaced an empty answer to lsp_diagnostics", async () => {
		await withDriver("pull", async (driver, ...sim) => {
			await driver.edit("none", "now");
			resetPendingAuxiliaryCoverage();
			await sim[6]();
			await driver.republish("error");
			expect(await driver.settle()).toContain("finding-1");
			expect((await driver.commit()).blocked).toBe(true);
		});
	});

	// Recurrence (#6514 r3): the only answer was a pull, and the next edit
	// cleared its stamp, so the server read as one that never says anything.
	it("settle waits for a pull server whose only answer an edit cleared", async () => {
		await withDriver("pull", async (driver, _model, settleMs) => {
			expect(await driver.edit("none", "now")).toMatchObject({
				readClean: true,
			});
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

	// Recurrence (#6514 r2): settle waited its whole 3 s for a set marksman does
	// not publish again, and the finding was lost.
	it("an untold finding is told as a warning, blocks nothing, and is not waited for", async () => {
		await withDriver("marksman", async (driver, _model, settleMs) => {
			await driver.edit("none", "now");
			await driver.edit("error", "late");
			await driver.publish();
			expect(await driver.edit("keep", "now")).toMatchObject({
				readClean: false,
				pairOrGap: true,
			});
			expect((await driver.commit()).blocked).toBe(false);
			const told = await driver.settle();
			expect(told).toContain("before your last edit");
			expect(told).toContain("finding-1");
			expect(settleMs()).toBeLessThan(1_000);
			expect((await driver.commit()).blocked).toBe(false);
			expect(await driver.settle()).toBe("");
			expect(await driver.turnEnd()).not.toContain("finding-1");
		});
	});

	// Recurrence (measured on a cold marksman under load): its first answer was
	// received and not stored yet when the wait ran out. It read as a set that
	// stood before the edit, so settle did not wait for it.
	it("settle waits for an answer the client received and has not stored", async () => {
		await withDriver("marksman", async (driver) => {
			await driver.edit("none", "now");
			// Received inside the wait, and stored 150 ms later, after it.
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "100");
			const { inline } = await driver.edit("error", "now");
			const [pair] = peekLatePrimaryPairsToSettle();
			expect(inline.length > 0 || (pair && owesAnswer(pair))).toBe(true);
			expect(inline.join() + (await driver.settle())).toContain("finding-1");
		});
	});

	// Recurrence it prevents: a turn end that holds a finding it already has,
	// because the server's next set is on its way.
	it("turn end tells a finding while a newer set is not stored yet", async () => {
		await withDriver("marksman", async (driver) => {
			await driver.edit("error", "late");
			await driver.publish();
			const [{ filePath }] = peekLatePrimaryPairsToSettle();
			const client = (await getLSPService().getWarmClientForFile(filePath))!
				.client;
			const republishing = driver.republish("warning");
			while (!client.hasPendingPublication!(filePath))
				await new Promise((resolve) => setImmediate(resolve));
			expect(await driver.turnEnd()).toContain("finding-1");
			await republishing;
		});
	});

	it("a told set that is not published again owes nothing", async () => {
		await withDriver(
			"marksman",
			async (driver, _model, settleMs, _abort, touchTurn) => {
				await driver.edit("warning", "now");
				await driver.edit("keep", "now");
				expect(await driver.settle()).toBe("");
				expect(settleMs()).toBeLessThan(1_000);
				for (let turn = 0; turn < MAX_LATE_AUX_REARMS + 2; turn += 1) {
					touchTurn();
					await driver.turnEnd();
				}
				expect(
					getDegradationSummary().filter(
						(group) => group.kind === "lsp-scanner-coverage-gap",
					),
				).toEqual([]);
			},
		);
	}, 30_000);

	// A server that still owes its answer may be about to withdraw the finding,
	// so turn end waits for it and only the last read tells the old finding.
	it("an untold finding waits for the answer a server still owes", async () => {
		await withDriver("python", async (driver, _model, settleMs) => {
			await driver.edit("error", "late");
			await driver.publish();
			await driver.edit("none", "late");
			expect(await driver.turnEnd()).not.toContain("finding-1");
			const told = await driver.settle();
			expect(told).toContain("before your last edit");
			expect(told).toContain("finding-1");
			expect(settleMs()).toBeGreaterThanOrEqual(2_900);
		});
	});

	// Recurrence (#6514 review): a superseded touch rebuilt rust's pair without
	// its told set, so the finding the newer touch returned was told again.
	it("a superseded send of a server that checks under progress keeps the told set", async () => {
		await withDriver("rust", async (driver, _m, _s, _a, _t, staleTouch) => {
			await driver.edit("none", "late");
			await driver.publish();
			const [pair] = peekLatePrimaryPairsToSettle();
			expect(pair).toBeDefined();
			await staleTouch();
			expect(peekLatePrimaryPairsToSettle()[0]).toBe(pair);
			// With no pair to leave as it is, its running check is still owed.
			resetPendingAuxiliaryCoverage();
			await staleTouch();
			expect(peekLatePrimaryPairsToSettle()).toHaveLength(1);
		});
	});

	// A sweep reads many files and tells what it reads; a pair for each clean
	// one would push out the pairs of real edits at the cap.
	it("a touch with no session leaves no pair for an answer it received", async () => {
		await withDriver("python", async (driver, _m, _s, _a, _t, staleTouch) => {
			await driver.edit("none", "now");
			expect(peekLatePrimaryPairsToSettle()).toHaveLength(1);
			await staleTouch(null);
			expect(peekLatePrimaryPairsToSettle()).toHaveLength(1);
		});
	});

	// Recurrence (#6094): a finding an answer in between withdrew came back.
	it("an empty answer withdraws an untold finding for every later edit", async () => {
		await withDriver("marksman", async (driver) => {
			await driver.edit("none", "now");
			await driver.edit("error", "late");
			await driver.publish();
			await driver.edit("none", "late");
			await driver.publish();
			await driver.edit("none", "never");
			expect(await driver.turnEnd()).not.toContain("finding-1");
			expect(await driver.settle()).not.toContain("finding-1");
		});
	});

	// The old findings say nothing about the new text, so they release nothing.
	it("telling an untold finding keeps the blocker told beside it", async () => {
		await withDriver("marksman", async (driver) => {
			await driver.edit("none", "now");
			await driver.edit("error", "late");
			await driver.publish();
			expect(await driver.turnEnd()).toContain("finding-1");
			await driver.republish("error");
			await driver.edit("keep", "never");
			expect((await driver.commit()).blocked).toBe(true);
			expect(await driver.turnEnd()).toContain("finding-2");
			expect((await driver.commit()).blocked).toBe(true);
		});
	});

	it("turn end says that an untold finding is from before the edit", async () => {
		await withDriver("marksman", async (driver) => {
			await driver.edit("none", "now");
			await driver.edit("error", "late");
			await driver.publish();
			await driver.edit("keep", "never");
			const told = await driver.turnEnd();
			expect(told).toContain("before your last edit");
			expect(told).toContain("finding-1");
		});
	});
});
