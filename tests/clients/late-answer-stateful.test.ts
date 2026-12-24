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
import { MTIME_DRIFT_TOLERANCE_MS } from "../../clients/freshness.js";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { formatCascadeNeighborDiagnostics } from "../../clients/cascade-format.js";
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
import { GroovyServer } from "../../clients/lsp/servers/jvm.js";
import { getStrategy } from "../../clients/lsp/wait-policy/strategies.js";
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
	publishOld,
	republish,
	type Reply,
	sessionless,
	settle,
	siblingClear,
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
 * publishes. `groovy` clears a file nobody sent (#6524), and answers a second
 * send of the same bytes.
 */
type Profile = string;

const fakeClock = () =>
	vi.useFakeTimers({
		toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
	});

/** File and child process work, and messages on their way: not a timer. */
const REAL_WORK = /^(FSReq|ProcessWrap|Immediate)/;
/**
 * Run one step on the faked clock. The clock moves, to the next timer, only
 * when nothing else is left to happen, so a loaded machine uses up no wait.
 */
async function onFakedClock<T>(step: Promise<T>): Promise<T> {
	let done = false;
	const end = step.finally(() => {
		done = true;
	});
	end.catch(() => {});
	while (!done) {
		await new Promise((resolve) => setImmediate(resolve));
		if (done) break;
		const working = process
			.getActiveResourcesInfo()
			.some((name) => REAL_WORK.test(name));
		if (working) continue;
		if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
		else vi.advanceTimersByTime(1);
	}
	return end;
}

/** The same steps, each async one run by {@link onFakedClock}. */
const clocked = <T extends object>(steps: T): T =>
	Object.fromEntries(
		Object.entries(steps).map(([name, step]) => [
			name,
			typeof step !== "function"
				? step
				: (...args: unknown[]) => {
						const result: unknown = step(...args);
						return result instanceof Promise ? onFakedClock(result) : result;
					},
		]),
	) as T;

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
	onText: (peer: Peer, uri: string, text: string, version: number) => void,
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
			onText(
				peer,
				p.textDocument.uri,
				p.textDocument.text,
				p.textDocument.version,
			);
		});
		peer.onNotification("textDocument/didChange", (p: any) => {
			onText(
				peer,
				p.textDocument.uri,
				p.contentChanges.at(-1).text,
				p.textDocument.version,
			);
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
	/** Named by a server whose version-less publishes are only its closes. */
	let version: number | undefined;
	const versioned = getStrategy(profile).publishesOnClose === true;
	let openOn: typeof sentTo;
	let sentVersion = 0;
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

	/** The held publication goes out just ahead of the command's reply. */
	let pushesFirst = false;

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
		if (pushesFirst) await held?.();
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
		// An answer takes a server time; no stamp ties with what it answers.
		vi.advanceTimersByTime(1);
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
				...(version !== undefined && { version }),
				diagnostics: found.map(diagnosticOf),
			});
	};

	const onText = (peer: Peer, uri: string, text: string, sent: number) => {
		if (path.resolve(fileURLToPath(uri)) !== path.resolve(file)) return;
		sentVersion = sent;
		// The same bytes again are no new work for a push server.
		if (text === serverHolds && profile !== "groovy") return;
		serverHolds = text;
		openOn = { peer, uri };
		if (versioned) version = sent;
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
	let rootReads = 0;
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
			root: async () => {
				rootReads += 1;
				// A real lookup reads the disk between a touch's start and its send.
				// With no time there the text reads unchanged and #6528 V1 passes.
				vi.advanceTimersByTime(1);
				return env.tmpDir;
			},
			spawn: server.spawn,
			...(profile === "groovy" && { deviations: GroovyServer.deviations }),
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
	/** Wait, a millisecond of the faked clock at a time, until the client's entry fits. */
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
			await new Promise((resolve) => setTimeout(resolve, 1));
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

	/**
	 * The file gets the time of the write, as a real write leaves it, and it is
	 * later than the last touch by more than the freshness gate forgives: a pair
	 * marked before it reads stale.
	 */
	const write = async (content: string): Promise<void> => {
		await vi.advanceTimersByTimeAsync(MTIME_DRIFT_TOLERANCE_MS + 10);
		fs.writeFileSync(file, content);
		fs.utimesSync(file, new Date(), new Date());
	};

	/** Aborted: the next settle is cut before its first probe. */
	let signal: AbortSignal | undefined;
	/** The settle's own wall time, on the faked clock. */
	let settleMs = 0;
	const driver: LateAnswerDriver = clocked({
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
			await write(content);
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
			while (Date.now() <= before) vi.advanceTimersByTime(1);
			await answer(sentTo.peer, sentTo.uri, [...standing, ...added]);
			await delivered(before);
		},
		async publishOld() {
			if (dead || !openOn) return;
			const { peer, uri } = openOn;
			await peer.sendNotification("textDocument/publishDiagnostics", {
				uri,
				version: sentVersion - 1,
				diagnostics: [
					{ ...diagnosticOf({ message: "old text", severity: "warning" }, 0) },
				],
			});
			// Answered in order, so the client has the publication before this.
			await peer.sendRequest("workspace/configuration", { items: [] });
		},
		async sessionless(change, nextReply) {
			if (!fs.existsSync(file)) return;
			// Later than the publication before it, as any next step is.
			vi.advanceTimersByTime(1);
			let content = fs.readFileSync(file, "utf8");
			if (change) {
				revision += 1;
				reply = nextReply;
				standing = [];
				unsaid = [];
				sentTo = undefined;
				answered = false;
				content = `revision ${revision}\n`.repeat(10);
				await write(content);
			}
			await service.touchFile(file, content, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "cascade",
			});
		},
		async siblingClear() {
			if (dead || !sentTo || standing.length === 0) return { readClean: false };
			await sentTo.peer.sendNotification("textDocument/publishDiagnostics", {
				uri: sentTo.uri,
				diagnostics: [],
			});
			// Answered in order, so the client has the clear before this.
			await sentTo.peer.sendRequest("workspace/configuration", { items: [] });
			// Measured: the real server answers a second send of broken bytes.
			reply = "now";
			const result = await service.touchFile(
				file,
				fs.readFileSync(file, "utf8"),
				{
					diagnostics: "document",
					collectDiagnostics: true,
					clientScope: "primary",
					source: "cascade",
				},
			);
			return {
				readClean:
					result !== undefined &&
					!result.inconclusive &&
					result.diags.length === 0,
			};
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
			const started = Date.now();
			const told = await collectSettledLateAnswers({
				cwd: env.tmpDir,
				sessionId: SESSION,
				signal,
				isCurrent: () => true,
				runtime,
				cacheManager,
				lensGuardEnabled: true,
			});
			settleMs = Date.now() - started;
			return told ?? "";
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
	});

	return clocked({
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
		/** `lsp_diagnostics` on this one file: no edit. */
		query: (sessionId: string | null = SESSION) =>
			service.touchFile(file, fs.readFileSync(file, "utf8"), {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "lsp_diagnostics",
				explicitQuery: true,
				saved: true,
				sessionId: sessionId ?? undefined,
			}),
		/** The cascade of an edit elsewhere re-checks this file and shows it. */
		cascade: async () => {
			const edited = path.join(env.tmpDir, "exporter.sim");
			fs.writeFileSync(edited, "exporter\n");
			const touched = await service.touchFile(
				file,
				fs.readFileSync(file, "utf8"),
				{
					diagnostics: "document",
					collectDiagnostics: true,
					clientScope: "primary",
					source: "cascade",
				},
			);
			const neighbors = [
				{
					filePath: file,
					reason: "imports" as const,
					diagnostics: convertLspDiagnostics(touched?.diags ?? [], file).filter(
						(d) => d.severity === "error",
					),
					lspTouched: true,
				},
			];
			runtime.appendCascadeRun({
				filePath: edited,
				observedNeighborPaths: [file],
				result: {
					filePath: edited,
					neighbors,
					formatted: formatCascadeNeighborDiagnostics(env.tmpDir, neighbors),
				} as never,
			} as never);
		},
		/** New text goes out and nobody asks for its diagnostics. */
		syncOnly: async () => {
			reply = "never";
			const content = "synced\n".repeat(10);
			await write(content);
			await service.touchFile(file, content, {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
				saved: true,
			});
		},
		deleteFile: () => fs.rmSync(file),
		/** The server sends an empty set; the client has it and not stored it. */
		withdrawPending: async () => {
			const client = (await service.getWarmClientForFile(file))!.client;
			await sentTo!.peer.sendNotification("textDocument/publishDiagnostics", {
				uri: sentTo!.uri,
				diagnostics: [],
			});
			while (!client.hasPendingPublication!(file))
				await new Promise((resolve) => setImmediate(resolve));
		},
		pushFirst: () => {
			pushesFirst = true;
		},
		rootReads: () => rootReads,
		runtime,
		file,
		service,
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
	});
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
		query: (sessionId?: string | null) => Promise<unknown>,
		sim: ReturnType<typeof simulatedDriver>,
	) => Promise<void>,
): Promise<void> {
	resetPendingAuxiliaryCoverage();
	resetBoundedTelemetry();
	resetOncePerSessionPhases();
	resetDegradationLedger();
	fakeClock();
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
			sim,
		);
	} finally {
		await sim.close();
		vi.useRealTimers();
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
	// Recurrence (#6528, CodeRabbit): an answer for older text, which the client
	// never stores, read as the server taking the carried finding back.
	"a carried finding outlives a late answer for older text": [
		edit("warning", "late"),
		publish(),
		edit("keep", "never"),
		publishOld(),
		edit("keep", "never"),
		turnEnd(),
	],
	// Recurrence (#6528, CodeRabbit): told for the old text, so never told again.
	"a told finding that stands in a text changed outside the session": [
		edit("warning", "late"),
		publish(),
		turnEnd(),
		sessionless(true, "late"),
		publish(),
		settle(),
	],
	"a told finding that stands in a changed text and answers that touch": [
		edit("warning", "late"),
		publish(),
		turnEnd(),
		sessionless(true, "now"),
		settle(),
	],
	"a told finding that stands in a text changed after two such touches": [
		edit("warning", "late"),
		publish(),
		turnEnd(),
		sessionless(false),
		sessionless(true, "late"),
		publish(),
		settle(),
	],
	// Recurrence (#6528 verify V1): a touch that names no session moved the mark
	// past an answer the session was never told.
	"a warning a second touch with no session read first": [
		edit("warning", "late"),
		sessionless(true, "late"),
		publish(),
		sessionless(false),
		settle(),
	],
	"an error a second touch with no session read first": [
		edit("error", "late"),
		sessionless(true, "late"),
		publish(),
		sessionless(false),
		turnEnd(),
	],
	"a changed text's own answer, then a second touch with no session": [
		edit("warning", "late"),
		sessionless(true, "now"),
		sessionless(false),
		turnEnd(),
	],
	// The next two, and the one above, were lost when that touch left the mark
	// older than the file.
	"a told finding that stands in a changed text, read at turn end": [
		edit("warning", "late"),
		publish(),
		turnEnd(),
		sessionless(true, "now"),
		turnEnd(),
	],
	"an error only a touch with no session got": [
		edit("error", "late"),
		sessionless(true, "now"),
		turnEnd(),
	],
	// The other direction: the same text again tells nothing twice.
	"a told finding published again after a touch with no session": [
		edit("warning", "late"),
		publish(),
		turnEnd(),
		sessionless(false),
		republish("none"),
		settle(),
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

describe("a server that clears files nobody sent (#6524)", () => {
	// Recurrence: a sibling's check cleared a broken Groovy file, and its next
	// check read clean.
	it("holds the rules over the pinned sequences", async () => {
		const broken: string[] = [];
		for (const commands of [
			[edit("error", "now"), siblingClear(), commit(), turnEnd()],
			[edit("error", "now"), siblingClear(), siblingClear(), commit()],
			[edit("error", "late"), publish(), siblingClear(), commit(), turnEnd()],
			// The clean text went unanswered, so one send stays owed.
			[edit("none", "never"), edit("error", "now"), siblingClear(), commit()],
			[edit("error", "now"), siblingClear(), edit("none", "now"), commit()],
		]) {
			await withDriver("groovy", async (driver, model) => {
				for (const command of commands) await command.run(model, driver);
				await assertDelivered(model, driver);
			}).catch((error: unknown) => {
				broken.push(commands.join() + ": " + String(error));
			});
		}
		expect(broken).toEqual([]);
	}, 60_000);

	it("holds the rules over random sequences", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.commands([...lateAnswerCommands, fc.constant(siblingClear())], {
					maxCommands: 8,
					size: "max",
				}),
				async (commands) => {
					await withDriver("groovy", async (driver, model) => {
						await fc.asyncModelRun(() => ({ model, real: driver }), commands);
						await assertDelivered(model, driver);
					});
				},
			),
			{ seed: 6524, numRuns: 24, endOnFailure: false },
		);
	}, 60_000);
});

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
		fakeClock();
		resetLSPService();
		const service = getLSPService();
		try {
			// One at a time: a burst of cold spawns outruns the spawn budget.
			for (const { id } of primaries) {
				const file = path.join(env.tmpDir, `code.${id}`);
				fs.writeFileSync(file, "text\n");
				await onFakedClock(
					service.touchFile(file, "text\n", {
						diagnostics: "document",
						collectDiagnostics: true,
						clientScope: "primary",
						source: "dispatch",
						sessionId: SESSION,
					}),
				);
			}
			const marked = new Set(
				peekLatePrimaryPairsToSettle().map((pair) => pair.serverId),
			);
			expect(
				primaries.map((s) => s.id).filter((id) => !marked.has(id)),
			).toEqual([]);
		} finally {
			// The next service's first spawn waits for this teardown (#850), so it
			// ends here: left on another clock, it failed one run in forty.
			await onFakedClock(service.shutdown());
			resetLSPService();
			vi.useRealTimers();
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
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "100");
		const commands = [
			edit("none", "now"),
			republish("error"),
			turnEnd(),
			edit("error", "late"),
			publish(),
			edit("keep", "never"),
		];
		const lost: string[] = [];
		for (const { id } of primaries) {
			await withDriver(id, async (driver, model) => {
				for (const command of commands) await command.run(model, driver);
				await assertDelivered(model, driver);
			}).catch((error: unknown) => {
				lost.push(`${id}: ${String(error)}`);
			});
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

	// Recurrence (#6514 F3, #6528 review F1): settle waited its whole 3 s for a
	// server that never says anything, and pi could not quit until it was over.
	it("settle does not wait for a server that has said nothing", async () => {
		await withDriver("python", async (driver, _model, settleMs) => {
			await driver.edit("error", "late");
			await driver.settle();
			expect(settleMs()).toBeLessThan(1_000);
			await driver.publish();
			expect((await driver.commit()).blocked).toBe(true);
			expect(await driver.turnEnd()).toContain("finding-1");
			await driver.edit("error", "never");
			await driver.settle();
			expect(settleMs()).toBeGreaterThanOrEqual(2_900);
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

	// Recurrence (#6528 review): this file, edited a turn ago and clean, breaks
	// when the agent edits a file it imports. The cascade shows the error, and
	// the kept pair told it again in the same message.
	it("an error the cascade shows is told once, and blocks the commit", async () => {
		await withDriver("pull", async (driver, _model, ...rest) => {
			const sim = rest.at(-1) as ReturnType<typeof simulatedDriver>;
			await driver.edit("none", "now");
			expect(await driver.turnEnd()).not.toContain("finding-");
			sim.runtime.beginTurn();
			await driver.republish("error");
			await sim.cascade();
			const told = await driver.turnEnd();
			expect(told.split("finding-1")).toHaveLength(2);
			expect((await driver.commit()).blocked).toBe(true);
		});
	});

	// The cascade shows errors only, and only those it read.
	it("what the cascade does not show is still told", async () => {
		await withDriver("pull", async (driver, _model, ...rest) => {
			const sim = rest.at(-1) as ReturnType<typeof simulatedDriver>;
			await driver.edit("none", "now");
			await driver.turnEnd();
			sim.runtime.beginTurn();
			await driver.republish("error");
			await sim.cascade();
			await driver.republish("error");
			const told = await driver.turnEnd();
			expect(told.split("finding-1")).toHaveLength(2);
			expect(told.split("finding-2")).toHaveLength(2);
			// In its place, ahead of the cascade section.
			expect(told.indexOf("finding-2")).toBeLessThan(told.indexOf("Cascade"));
		});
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

	const timesTold = (text: string, finding: string) =>
		text.split(finding).length - 1;

	// Recurrence (#6528 review F2): a one-file query with no session id made a
	// second pair, and one warning stood twice in one message.
	it.each([
		["settle", (driver: LateAnswerDriver) => driver.settle()],
		["turn end", (driver: LateAnswerDriver) => driver.turnEnd()],
	] as const)(
		"%s tells one finding once after a touch with no session",
		async (_name, read) => {
			await withDriver("python", async (driver, ...rest) => {
				const sim = rest[7];
				await driver.edit("none", "now");
				await sim.query(null);
				await driver.sessionless(false, "never");
				expect(peekLatePrimaryPairsToSettle()).toHaveLength(1);
				await driver.republish("warning");
				expect(timesTold(await read(driver), "finding-1")).toBe(1);
			});
		},
	);

	// Recurrence (#6528 review F2): the query returned the warning, and turn end
	// told it again.
	it("a finding lsp_diagnostics returned is not told again", async () => {
		await withDriver("pull", async (driver, ...rest) => {
			await driver.edit("none", "now");
			await driver.republish("warning");
			expect(await rest[6]()).toMatchObject({
				diags: [{ message: "finding-1" }],
			});
			expect(await driver.turnEnd()).not.toContain("finding-1");
			expect(await driver.settle()).toBe("");
		});
	});

	// A touch that names no conversation told nobody anything.
	it("a touch with no session records nothing as told", async () => {
		await withDriver("python", async (driver) => {
			await driver.edit("none", "now");
			await driver.republish("warning");
			await driver.sessionless(false, "never");
			expect(await driver.settle()).toContain("finding-1");
		});
	});

	it("two sessions on one file are each told", async () => {
		await withDriver("pull", async (driver, ...rest) => {
			await driver.edit("none", "now");
			await rest[6]("other-session");
			expect(peekLatePrimaryPairsToSettle()).toHaveLength(2);
			await driver.republish("warning");
			expect(await driver.settle()).toContain("finding-1");
			const other = peekLatePrimaryPairsToSettle().find(
				(pair) => pair.sessionId === "other-session",
			);
			expect(other?.toldKeys?.size).toBe(0);
		});
	});

	// Recurrence (#6528 review F3): the gate told the error, the agent fixed it,
	// and settle told it again as "found before your last edit".
	it("an error the commit gate told is not told again after its fix", async () => {
		await withDriver("python", async (driver) => {
			await driver.edit("none", "now");
			await driver.republish("error");
			expect((await driver.commit()).blocked).toBe(true);
			await driver.edit("none", "late");
			const told = (await driver.turnEnd()) + (await driver.settle());
			expect(told).not.toContain("before your last edit");
		});
	});

	// Recurrence (#6528, CodeRabbit): a finding carried onto a pair that settle
	// had told before was skipped, because nothing newer was published.
	it("settle tells a carried finding of a pair it told before", async () => {
		await withDriver("marksman", async (driver, ...rest) => {
			await driver.edit("warning", "late");
			await driver.publish();
			expect(await driver.settle()).toContain("finding-1");
			await driver.republish("warning");
			await rest[7].syncOnly();
			const told = await driver.settle();
			expect(told).toContain("finding-2");
			expect(told).not.toContain("finding-1");
		});
	});

	it("a carried finding of a deleted file is not told", async () => {
		await withDriver("python", async (driver, ...rest) => {
			await driver.edit("warning", "late");
			await driver.publish();
			await rest[7].syncOnly();
			expect(peekLatePrimaryPairsToSettle()[0]?.carried).toHaveLength(1);
			rest[7].deleteFile();
			expect((await driver.settle()) + (await driver.turnEnd())).not.toContain(
				"finding-1",
			);
		});
	});

	// Recurrence (#6528 V1): the baseline a touch with no session leaves read as
	// a delivery, so settle skipped a pair whose answer was still owed.
	it("settle waits for a pair only a touch with no session read", async () => {
		await withDriver("python", async (driver, ...rest) => {
			await driver.edit("none", "late");
			await driver.sessionless(true, "now");
			await rest[7].syncOnly();
			await driver.settle();
			expect(rest[1]()).toBeGreaterThan(2_000);
		});
	});

	// Recurrence (#6528, CodeRabbit): the pair had told all it carried, and
	// settle polled it to its 3 s wall for nothing.
	it("an edit after a told answer was published again leaves settle no wait", async () => {
		await withDriver("python", async (driver, ...rest) => {
			await driver.edit("warning", "late");
			await driver.publish();
			expect(await driver.settle()).toContain("finding-1");
			await driver.republish("none");
			await rest[7].syncOnly();
			expect(await driver.settle()).toBe("");
			expect(rest[1]()).toBeLessThan(1_000);
		});
	});

	// Recurrence (#6528, CodeRabbit): the server took the finding back, and the
	// next edit cleared that answer before it was stored.
	it("an empty answer not stored yet withdraws the finding an edit would carry", async () => {
		await withDriver("marksman", async (driver, ...rest) => {
			await driver.edit("warning", "late");
			await driver.publish();
			await rest[7].withdrawPending();
			await driver.edit("keep", "never");
			expect(await driver.turnEnd()).not.toContain("finding-1");
			expect(await driver.settle()).not.toContain("finding-1");
		});
	});

	// Recurrence (#6528 review, 33 ms against 2 ms at 50 files): each pass
	// resolved every file's root again, from the disk.
	it("reading a file its server holds resolves no root", async () => {
		await withDriver("python", async (driver, ...rest) => {
			const sim = rest[7];
			await driver.edit("error", "now");
			const before = sim.rootReads();
			const read = await sim.service.readCachedDiagnosticsForServers(
				sim.file,
				new Set(["python"]),
			);
			expect(read.get("python")?.diags).toHaveLength(1);
			expect(sim.rootReads()).toBe(before);
		});
	});

	// Recurrence it prevents: a clean the server itself confirmed read as
	// inconclusive, because its own publication of that clean is not stored yet.
	it("a confirmed clean stays clean while its publication is not stored", async () => {
		await withDriver("typescript", async (driver, ...rest) => {
			await driver.edit("error", "now");
			rest[7].pushFirst();
			expect(await driver.edit("none", "command")).toMatchObject({
				readClean: true,
			});
			const client = (await rest[7].service.getWarmClientForFile(rest[7].file))!
				.client;
			expect(client.hasPendingPublication!(rest[7].file)).toBe(true);
		});
	});

	// Recurrence (#6471): the touch returned a part of a running check, and
	// settle took that part for the whole answer.
	it("settle waits for the rest of a check whose first part was returned", async () => {
		await withDriver("rust", async (driver, ...rest) => {
			await driver.edit("warning", "now");
			await rest[5]();
			expect(await driver.edit("warning", "now")).toMatchObject({
				inline: ["finding-2"],
			});
			await driver.settle();
			expect(rest[1]()).toBeGreaterThanOrEqual(2_900);
		});
	});
});
