/**
 * #707: per-edit path tsserver sync clean-confirm tests.
 *
 * For a tier-3 silent primary (classic typescript-language-server),
 * `touchFile` asks tsserver's `typescript.tsserverRequest` sync commands as
 * soon as the touch's didChange is on the wire (#6175). #6015 r2: the sync's answer is the
 * primary's whenever the sync answers; an unversioned push decides only after
 * the sync failed, because tsserver's publish for an earlier edit can land
 * after this touch's didChange. An end-of-wait fallback still covers a wait
 * that timed out empty after the sync could not answer.
 *
 * End-of-wait fallback tests:
 *   1. clean TS file — sync returns empty body → confirmed, inconclusive=false
 *   2. dirty TS file — sync returns diagnostics → confirmed, findings surfaced
 *   3. non-typescript server — sync never attempted
 *   4. push settles and the sync has no answer — the push decides
 *   5. sync fails (throws) — falls through to inconclusive behavior unchanged
 *   6. command not advertised — falls through to inconclusive behavior
 *
 * Racing tests:
 *   a. clean file — sync confirm resolves the touch WELL UNDER the wait budget
 *   b. sync failing mid-race — wait runs to its budget, end-of-wait fallback
 *      still gets its shot (also fails → inconclusive preserved)
 *   c. dirty-file sync winner — findings surfaced, not discarded
 *   d. an earlier edit's publish before the sync reply answers nothing (#6015 r2)
 */

// flake-shape: service-double — a language-server client is a spawned
// process; the #707 sync-confirm race and the R8 aux-grace race are driven by
// what the client's wait resolves and when its sync commands answer, which
// the cases script while the push phase runs the real clientWaitForDiagnostics
// over a real state (#5895 r6).
// flake-shape: in-process-mock — the lsp_aux_wait_outcome row is outside the
// getRecentLoggedPhases ring (LAST_PHASE_EXCLUDED) and test mode skips the
// file sink, so a passed-through logLatency wrapper is the only reader of the
// auxiliary outcome label (#5911 r2, as #4763).
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type Mock,
	onTestFinished,
	vi,
} from "vitest";
import type { PushWaitOutcome } from "../../../clients/lsp/client.js";
import { getStrategy } from "../../../clients/lsp/wait-policy/strategies.js";
import { normalizeMapKey, pathToUri } from "../../../clients/path-utils.js";
import { startFastClock } from "../../support/fast-clock.js";
import { gatedPromise } from "../../support/fault-injection.js";
import { heldSendDouble } from "../../support/lsp-client-notify-double.js";
import { waitFor } from "../interleaving-kit.js";

// --- Module-level mocks set up BEFORE any imports of the tested module ---

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();

// Whole-module mock spread (#5895 r6): the racing push-cancel case needs the
// REAL `clientWaitForDiagnostics` (over `createMockState`) behind the mocked
// `createLSPClient`, so the service's real touchFile race drives the real
// push phase — deadline timer, debounce and emitter listeners included.
vi.mock("../../../clients/lsp/client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/client.js")>()),
	createLSPClient,
}));

// Prevent quiet-window registration side-effects in tests
vi.mock("../../../clients/quiet-window.js", () => ({
	registerQuietWindowTask: vi.fn(),
}));

vi.mock("../../../clients/cascade-logger.js", () => ({
	logCascade: vi.fn(),
	logCascadeDelivery: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const FILE = "C:/repo/main.ts";

function makeFakeProcess() {
	return {
		process: {
			killed: false,
			kill: vi.fn(),
			on: vi.fn(),
			removeListener: vi.fn(),
		},
		stdin: { on: vi.fn(), off: vi.fn(), write: vi.fn() },
		stdout: { on: vi.fn(), off: vi.fn(), pipe: vi.fn() },
		stderr: { on: vi.fn(), off: vi.fn() },
		pid: 999,
	};
}

function makeServer(
	id: string,
	extensions: string[] = [".ts"],
	role?: "language" | "auxiliary",
) {
	return {
		id,
		name: id,
		extensions,
		root: async () => "C:/repo",
		role,
		spawn: vi.fn(async () => ({
			process: makeFakeProcess(),
			source: "test",
		})),
	};
}

function makeSyncResponse(
	bodies: Partial<
		Record<"semanticDiagnosticsSync" | "syntacticDiagnosticsSync", unknown[]>
	>,
) {
	// The CLIENT's executeReadOnlyCommand is called as (command, args, bound)
	// (the service layer strips the filePath before forwarding to the client).
	return vi
		.fn()
		.mockImplementation(async (_command: string, args: unknown[]) => {
			// command is the outer "typescript.tsserverRequest"; first arg element
			// is the inner tsserver sub-command name.
			const sub = (args as [string, unknown])[0] as
				| "semanticDiagnosticsSync"
				| "syntacticDiagnosticsSync";
			return {
				executed: true,
				result: {
					success: true,
					body: bodies[sub] ?? [],
				},
			};
		});
}

/** A minimal fake LSP client shape that satisfies LSPService's needs for the
 * primary-scope touchFile path. Callers can override individual methods. */
function makeClient(overrides: Record<string, unknown> = {}) {
	const client = {
		...heldSendDouble(() => client),
		serverId: "typescript",
		root: "C:/repo",
		isAlive: () => true,
		shutdown: async () => {},
		getWorkspaceDiagnosticsSupport: () => ({
			advertised: false,
			mode: "push-only" as const,
			diagnosticProviderKind: "none",
		}),
		getOperationSupport: () => ({ documentSymbol: true }),
		hasUnwithdrawnPushFindings: () => false,
		pingLiveness: async () => true,
		getAdvertisedCommands: () => ["typescript.tsserverRequest"],
		getLaunchVariant: () => undefined, // classic (not native-ts7)
		getRawCapabilityKeys: () => [],
		diagnosticsVersion: 0,
		notify: {
			open: vi.fn().mockResolvedValue(undefined),
			announceCreated: vi.fn(),
		},
		// waitForDiagnostics resolves after a delay to simulate the timeout path.
		// Default: resolves immediately (no diagnostics will land anyway).
		waitForDiagnostics: vi.fn().mockResolvedValue(undefined),
		getDiagnostics: vi.fn(() => []),
		getAllDiagnostics: () => new Map(),
		...overrides,
	} as Record<string, unknown> & {
		notify: { open: Mock };
		waitForDiagnostics: Mock;
	};
	return client;
}

/**
 * #5895 r9 (CodeRabbit AHBjG, AHBjC): the REAL client `createLSPClient`
 * returns, over an in-process language server on two pipes. Everything from
 * the client's methods down to the JSON-RPC reader is production code; only
 * the child process is substituted: no spawn, pid 0 (owned by nobody, so a
 * kill never reaches a real signal), and the case switches the instance
 * registry off by its own kill-switch. `publish` sends a real
 * `textDocument/publishDiagnostics` notification; `crash` is a server death
 * as the client sees one (the process exits, the stream closes), so the
 * client's own `exit` and `onClose` handlers run.
 */
async function inProcessClient(
	serverId: string,
	root: string,
	capabilities: Record<string, unknown> = { textDocumentSync: 1 },
	hangPull = false,
	onDiagnosticsPublished?: (serverId: string) => void,
	/** #5940 S1: the report the nth pull (from 1) answers with; null when omitted. */
	pullReport: (n: number) => unknown = () => null,
	/** #6015 r3: the client's initialization options (its sent settings). */
	initialization?: Record<string, unknown>,
	/** #6043: the body each `typescript.tsserverRequest` sub-command answers. */
	tsserverBodies?: Record<string, unknown[]>,
) {
	const actual = await vi.importActual<
		typeof import("../../../clients/lsp/client.js")
	>("../../../clients/lsp/client.js");
	const { EventEmitter } = await import("node:events");
	const { PassThrough } = await import("node:stream");
	const { pathToFileURL } = await import("node:url");
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const child = Object.assign(new EventEmitter(), {
		pid: 0,
		killed: false,
		exitCode: null as number | null,
		signalCode: null,
		kill: () => true,
		unref: () => {},
	});
	// The server side of the wire, framed by hand (`Content-Length` headers,
	// as the fake-lsp-server fixture does): it answers `initialize` with
	// `capabilities` and every other request with null, and remembers the
	// document version each notification carried, so a publication answers
	// the content the client last sent.
	const send = (message: Record<string, unknown>): void => {
		const body = JSON.stringify({ jsonrpc: "2.0", ...message });
		toClient.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	};
	const versions = new Map<string, number>();
	/** Every request method the server received, in order. */
	const requests: string[] = [];
	/** The settings of every `workspace/didChangeConfiguration` received. */
	const configurations: unknown[] = [];
	let pulls = 0;
	let pending = Buffer.alloc(0);
	toServer.on("data", (chunk: Buffer) => {
		pending = Buffer.concat([pending, chunk]);
		for (;;) {
			const headerEnd = pending.indexOf("\r\n\r\n");
			if (headerEnd < 0) return;
			const length = Number(
				/Content-Length: (\d+)/i.exec(
					pending.subarray(0, headerEnd).toString(),
				)?.[1],
			);
			const bodyStart = headerEnd + 4;
			if (pending.length < bodyStart + length) return;
			const message = JSON.parse(
				pending.subarray(bodyStart, bodyStart + length).toString(),
			) as {
				id?: number | string;
				method?: string;
				params?: { textDocument?: { uri?: string; version?: number } };
			};
			pending = pending.subarray(bodyStart + length);
			if (message.method === "workspace/didChangeConfiguration") {
				configurations.push(
					(message.params as { settings?: unknown } | undefined)?.settings,
				);
			}
			const doc = message.params?.textDocument;
			if (doc?.uri && typeof doc.version === "number") {
				versions.set(doc.uri, doc.version);
			}
			if (message.id !== undefined && message.method !== undefined) {
				requests.push(message.method);
				if (hangPull && message.method === "textDocument/diagnostic") continue;
				const sub = (message.params as { arguments?: [string] } | undefined)
					?.arguments?.[0];
				send({
					id: message.id,
					result:
						message.method === "initialize"
							? { capabilities }
							: message.method === "textDocument/diagnostic"
								? pullReport(++pulls)
								: message.method === "workspace/executeCommand" &&
									  tsserverBodies !== undefined &&
									  sub !== undefined
									? {
											seq: 0,
											type: "response",
											command: sub,
											request_seq: 1,
											success: true,
											body: tsserverBodies[sub] ?? [],
										}
									: null,
				});
			}
		}
	});
	// The client's own diagnostic emitter (the one its push waits listen on),
	// found by the one `setMaxListeners(50)` its constructor makes, so a case
	// can count the listeners a wait leaves behind (CodeRabbit AKf0M).
	const setMaxListeners = vi.spyOn(EventEmitter.prototype, "setMaxListeners");
	const client = await actual.createLSPClient({
		serverId,
		process: {
			process: child as never,
			stdin: toServer,
			stdout: toClient,
			stderr: new PassThrough(),
			pid: 0,
			command: "in-process",
			args: [],
		},
		root,
		onDiagnosticsPublished,
		initialization,
		// #6230: the registry hands a client its row's deviations. The
		// "opengrep-aux" stand-in answers out of send order, as opengrep does,
		// so it carries opengrep's declared PUBLISH_VERSION deviation.
		...(serverId === "opengrep-aux" && {
			deviations: (
				await vi.importActual<
					typeof import("../../../clients/lsp/servers/auxiliary.js")
				>("../../../clients/lsp/servers/auxiliary.js")
			).OpengrepServer.deviations,
		}),
	});
	const emitters = setMaxListeners.mock.contexts.filter(
		(_, index) => setMaxListeners.mock.calls[index]?.[0] === 50,
	);
	setMaxListeners.mockRestore();
	expect(emitters).toHaveLength(1);
	const emitter = emitters[0] as InstanceType<typeof EventEmitter>;
	const crash = (): void => {
		if (child.exitCode !== null) return;
		child.exitCode = 1;
		child.emit("exit", 1, null);
		toClient.end();
		child.emit("close", 1, null);
	};
	onTestFinished(crash);
	return {
		client,
		/** #6041: `unversioned` sends no version, as opengrep never does. */
		publish: (
			filePath: string,
			diagnostics: unknown[],
			{ unversioned = false }: { unversioned?: boolean } = {},
		): void => {
			const uri = pathToFileURL(filePath).href;
			send({
				method: "textDocument/publishDiagnostics",
				params: {
					uri,
					diagnostics,
					...(!unversioned &&
						versions.has(uri) && { version: versions.get(uri) }),
				},
			});
		},
		crash,
		emitter,
		requests,
		configurations,
		/** #6041: any server notification, such as opengrep's failure report. */
		notify: (method: string, params: unknown): void => {
			send({ method, params });
		},
		/** #5911: an `experimental/serverStatus` notice (#5487 readiness). */
		status: (quiescent: boolean, health = "ok"): void => {
			send({
				method: "experimental/serverStatus",
				params: { quiescent, health },
			});
		},
		/** Whether the client has sent this file's content (open or change). */
		sent: (filePath: string): boolean =>
			versions.has(pathToFileURL(filePath).href),
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("#707 per-edit tsserver sync clean-confirm in touchFile", () => {
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		delete process.env.PI_LENS_AUX_GRACE_MS;
	});

	afterEach(() => {
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		delete process.env.PI_LENS_AUX_GRACE_MS;
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("clean TS file: sync returns empty body → confirmed clean, inconclusive=false", async () => {
		const client = makeClient({
			executeReadOnlyCommand: makeSyncResponse({}), // empty bodies → clean
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		// Use a very short wait so the diagnostics wait times out immediately
		const result = await service.touchFile(FILE, "const x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			// No maxClientWaitMs so spawn doesn't race a timer — only diagnostics wait is capped
			maxDiagnosticsWaitMs: 1, // effectively zero — times out immediately
			source: "test-707-clean",
		});

		expect(result).toBeDefined();
		expect(result?.diags).toEqual([]);
		// The sync confirm should have cleared the inconclusive flag
		expect(result?.inconclusive).toBeFalsy();
	});

	it("names the open-document URI when the caller spells the file another way (#6670)", async () => {
		const longPath = "C:/Users/runneradmin/repo/main.ts";
		const shortUri = "file:///C:/Users/RUNNER%7E1/repo/main.ts";
		const executeReadOnlyCommand = makeSyncResponse({});
		const client = makeClient({
			getDocumentUri: vi.fn((file: string) =>
				file === longPath ? shortUri : undefined,
			),
			executeReadOnlyCommand,
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await service.touchFile(longPath, "const x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 1,
			source: "test-6670-uri",
		});

		expect(executeReadOnlyCommand).toHaveBeenCalled();
		const firstArgs = executeReadOnlyCommand.mock.calls[0]?.[1] as
			| [string, { file?: string }]
			| undefined;
		expect(firstArgs?.[1]?.file).toBe(shortUri);
	});

	it("dirty TS file: sync returns diagnostics → confirmed with findings, inconclusive=false", async () => {
		const syncDiag = {
			message: "Type 'number' is not assignable to type 'string'.",
			category: "error",
			code: 2322,
			startLocation: { line: 1, offset: 5 },
			endLocation: { line: 1, offset: 10 },
		};
		// #6865: the sync answer is marked as a publication is.
		const note = vi.fn();
		const client = makeClient({
			noteAnswer: note,
			executeReadOnlyCommand: makeSyncResponse({
				semanticDiagnosticsSync: [syncDiag],
			}),
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		const result = await service.touchFile(FILE, "const x: string = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 1,
			source: "test-707-dirty",
		});

		expect(result).toBeDefined();
		expect(result!.diags.length).toBe(1);
		expect(result!.diags[0]?.message).toContain(
			"not assignable to type 'string'",
		);
		expect(result?.inconclusive).toBeFalsy();
		// #1179 shape-5: on the REAL producer result, `binding` is an enumerable OWN
		// wrapper field (a sync-confirmed touch composes {boundToCurrentDisk}), so it
		// survives a copy of the result — it would be dropped if it were still the
		// pre-#1179 non-enumerable array side-channel with a spread intervening (#1096).
		expect(Object.prototype.propertyIsEnumerable.call(result, "binding")).toBe(
			true,
		);
		expect({ ...result! }.binding?.boundToCurrentDisk).toBeDefined();
		expect(note).toHaveBeenCalledWith(FILE, [
			expect.objectContaining({ code: 2322 }),
		]);
	});

	// Recurrence (#4495 review F2): the cascade's command-pull path (#4485)
	// relies on this confirm for a classic tsserver neighbour, and no CI test
	// sent a touch shaped like the cascade's; switching the confirm off for
	// `source: "cascade"` survived 402 tests. The options are the in-lane
	// compute's waiting touch (clients/dispatch/integration.ts, the
	// `nameUnansweredPrimaries` touchFile).
	it(
		"a cascade-shaped waiting touch gets the sync answer for a classic tsserver neighbour",
		{
			timeout: 3_000,
		},
		async () => {
			const syncDiag = {
				message: "Type 'number' is not assignable to type 'string'.",
				category: "error",
				code: 2322,
				startLocation: { line: 1, offset: 5 },
				endLocation: { line: 1, offset: 10 },
			};
			const executeReadOnlyCommand = makeSyncResponse({
				semanticDiagnosticsSync: [syncDiag],
			});
			// Silent on the edit, as classic tsserver is for a neighbour whose
			// verdict it has not re-checked: the push wait is held until the
			// case ends, so only the sync can answer. Without the sync the touch
			// does not settle and the case's own 3 s timeout is the red.
			let releasePush: () => void = () => {};
			const heldPush = new Promise<void>((resolve) => {
				releasePush = resolve;
			});
			onTestFinished(() => releasePush());
			createLSPClient.mockResolvedValue(
				makeClient({
					executeReadOnlyCommand,
					waitForDiagnostics: vi.fn(() => heldPush),
				}),
			);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();

			const result = await service.touchFile(FILE, "const x: string = 1;\n", {
				diagnostics: "document",
				collectDiagnostics: true,
				maxClientWaitMs: 1000,
				silent: true,
				source: "cascade",
				clientScope: "primary",
				readStamp: performance.now(),
				nameUnansweredPrimaries: true,
			});

			expect(executeReadOnlyCommand).toHaveBeenCalled();
			expect(result?.diags).toHaveLength(1);
			expect(result?.diags[0]?.message).toContain(
				"not assignable to type 'string'",
			);
			expect(result?.inconclusive).toBeFalsy();
		},
	);

	it("non-typescript server (gopls): sync is never attempted", async () => {
		// gopls is push-only but NOT silentOnClean — tier3-silent check won't fire
		const executeReadOnlyCommand = vi.fn();
		const client = makeClient({
			serverId: "gopls",
			executeReadOnlyCommand,
			getAdvertisedCommands: () => [], // gopls doesn't advertise tsserverRequest
			getWorkspaceDiagnosticsSupport: () => ({
				advertised: false,
				mode: "push-only" as const,
				diagnosticProviderKind: "none",
			}),
			getLaunchVariant: () => undefined,
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("gopls", [".go"])]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		await service.touchFile("C:/repo/main.go", "package main\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 1,
			source: "test-707-gopls",
		});

		// gopls is not silentOnClean, so the sync path must not be attempted
		expect(executeReadOnlyCommand).not.toHaveBeenCalled();
		// result may be inconclusive (timeout), that's fine — we just verify no sync
	});

	// #6015 r2, state-table row L4: the push decides the TS primary only after
	// the sync failed. A publish carries no version, so it may be an earlier
	// edit's; with no sync answer it is still the best answer there is, as on
	// master, and the wait it settled ran no budget out (no end-of-wait retry).
	it("a push that settles while the sync has no answer decides the touch", async () => {
		const executeReadOnlyCommand = vi.fn();
		const diag = {
			severity: 1 as const,
			message: "error from push",
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 5 },
			},
		};
		const client = makeClient({
			executeReadOnlyCommand,
			// waitForDiagnostics resolves fast (push arrived)
			waitForDiagnostics: vi.fn().mockResolvedValue("answered"),
			getDiagnostics: vi.fn(() => [diag]),
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		const result = await service.touchFile(FILE, "const x: string = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 5000, // large — push arrives well within budget
			source: "test-707-push-wins",
		});

		// The sync is asked once (its three
		// sub-commands, #6043); no timeout, so no end-of-wait retry.
		expect(executeReadOnlyCommand).toHaveBeenCalledTimes(3);
		expect(result?.diags.map((d) => d.message)).toEqual(["error from push"]);
		expect(result?.inconclusive).toBeFalsy();
	});

	it("sync command throws: falls through to inconclusive behavior", async () => {
		const client = makeClient({
			executeReadOnlyCommand: vi
				.fn()
				.mockRejectedValue(new Error("No Project.")),
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		const result = await service.touchFile(FILE, "const x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 1,
			source: "test-707-throws",
		});

		// Sync failed — should be inconclusive (undefined or has inconclusive flag)
		// Either undefined (no client ready) or an array with inconclusive=true
		if (result !== undefined) {
			expect(result?.inconclusive).toBe(true);
		}
	});

	it("command not advertised: falls through to inconclusive behavior", async () => {
		const executeReadOnlyCommand = vi.fn();
		const client = makeClient({
			getAdvertisedCommands: () => [], // no tsserverRequest
			executeReadOnlyCommand,
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		const result = await service.touchFile(FILE, "const x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 1,
			source: "test-707-unadvertised",
		});

		expect(executeReadOnlyCommand).not.toHaveBeenCalled();
		if (result !== undefined) {
			expect(result?.inconclusive).toBe(true);
		}
	});

	// Recurrence (#6581): the question was gated on the id `typescript` and its
	// row's `silentOnClean`, so a custom `servers.<id>` or an overridden command
	// running the same server was never asked and every clean re-check read
	// "check timed out".
	// Only the diagnostics asks: the warm-attach membership probe sends
	// `projectInfo` over the same command, at a time the case does not control.
	const syncQuestions = (command: Mock) =>
		command.mock.calls
			.map(([, args]) => String((args as unknown[])[0]))
			.filter((question) => question.endsWith("DiagnosticsSync"));
	const syncAsks = (command: Mock) => syncQuestions(command).length;

	async function touchSilentPrimary(
		serverId: string,
		overrides: Record<string, unknown> = {},
		waitMs = 1,
	) {
		const executeReadOnlyCommand = makeSyncResponse({});
		const client = makeClient({
			serverId,
			executeReadOnlyCommand,
			...overrides,
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer(serverId)]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		// The sync race checks its deadline against Date.now() before each of its
		// three asks. Keep the test clock fixed while the mock answers them
		// immediately, so a real-clock tick cannot turn the expected three asks
		// into two (the 1 ms wait budget would then cut the third ask) or into
		// six through the end-of-wait retry.
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
		try {
			const result = await new LSPService().touchFile(FILE, "const x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				maxDiagnosticsWaitMs: waitMs,
				source: "test-6581",
			});
			const questions = syncQuestions(executeReadOnlyCommand as Mock);
			return { result, asked: questions.length, questions };
		} finally {
			clock.mockRestore();
		}
	}

	// The push wait answers at once with an empty publication.
	const publishedEmpty = (executeReadOnlyCommand: Mock) => ({
		executeReadOnlyCommand,
		waitForDiagnostics: vi.fn().mockResolvedValue("answered"),
		getAllDiagnostics: () => new Map([[normalizeMapKey(FILE), {}]]),
	});

	it.each([
		["a custom server id", "my-tsls", undefined],
		["an overridden command", "typescript", "override"],
	])("asks %s that advertises the command (#6581)", async (_n, id, variant) => {
		const { result, questions } = await touchSilentPrimary(id, {
			getLaunchVariant: () => variant,
		});

		// #4909: which questions, not how many. The 1 ms budget can lapse between
		// two sends on a loaded host, and the end-of-wait fallback then asks again.
		expect(new Set(questions)).toEqual(
			new Set([
				"semanticDiagnosticsSync",
				"syntacticDiagnosticsSync",
				"suggestionDiagnosticsSync",
			]),
		);
		expect(result?.inconclusive).toBeFalsy();
		expect(result?.diags).toEqual([]);
	});

	it.each([
		["a native TS7 launch", { getLaunchVariant: () => "native-ts7" }],
		[
			"a pull server, which answers by its pull",
			{
				getWorkspaceDiagnosticsSupport: () => ({
					advertised: true,
					mode: "pull" as const,
					diagnosticProviderKind: "object",
				}),
			},
		],
	])("does not ask %s (#6581)", async (_n, overrides) => {
		const { asked } = await touchSilentPrimary("my-tsls", overrides);

		expect(asked).toBe(0);
	});

	// vtsls 0.3.0 advertises the command and replies `null`. Read as an unanswered
	// ask (#6547), the empty publish that confirmed a fix before #6581 would
	// become "check timed out".
	it("a reply with no tsserver response leaves the publication to decide (#6581)", async () => {
		const executeReadOnlyCommand = vi
			.fn()
			.mockResolvedValue({ executed: true, result: null });
		// The wait answers at once: a lapsed budget would name the touch itself.
		const { result } = await touchSilentPrimary(
			"my-vtsls",
			publishedEmpty(executeReadOnlyCommand),
			30_000,
		);

		expect(syncAsks(executeReadOnlyCommand)).toBe(3);
		expect(result?.inconclusive).toBeFalsy();
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		expect(
			getDegradationSummary().some(
				(group) => group.kind === "lsp-tsserver-reply-unreadable",
			),
		).toBe(true);
	});

	// Recurrence (#6594 review F1): every reply without `success` read as
	// vtsls's `null`, so tsserver's cancelled or failed ask let an empty
	// publish confirm a file that has an error.
	it.each([
		["an undefined result (ServerCancelled, ContentModified)", undefined],
		["a cancelled response", { type: "cancelled" }],
	])("does not confirm on %s", async (_n, reply) => {
		const executeReadOnlyCommand = vi
			.fn()
			.mockResolvedValue({ executed: true, result: reply });
		const { result } = await touchSilentPrimary(
			"typescript",
			publishedEmpty(executeReadOnlyCommand),
			30_000,
		);

		expect(result?.inconclusive).toBe(true);
		// An unanswered ask is asked once more at the end of the wait.
		expect(syncAsks(executeReadOnlyCommand)).toBe(6);
	});

	// Recurrence (#6594 review F3): a lapsed wait asked a server that had just
	// replied `null` the same three commands again.
	it("does not ask again after a reply with no tsserver response", async () => {
		const executeReadOnlyCommand = vi
			.fn()
			.mockResolvedValue({ executed: true, result: null });
		await touchSilentPrimary("my-vtsls", { executeReadOnlyCommand });

		expect(syncAsks(executeReadOnlyCommand)).toBe(3);
	});

	// Recurrence (#6581): the warm-attach membership probe asked the file's first
	// live client. A custom server's row comes after the auxiliaries, so an
	// auxiliary refused the command and a file outside every tsconfig kept its
	// finding at error.
	it("a read-only command goes to the live client that advertises it (#6581)", async () => {
		const double = (
			serverId: string,
			executeReadOnlyCommand: Mock,
			commands: string[],
		) =>
			makeClient({
				serverId,
				executeReadOnlyCommand,
				getAdvertisedCommands: () => commands,
			});
		const auxiliary = double("ast-grep", vi.fn(), []);
		const primary = double("my-tsls", makeSyncResponse({}), [
			"typescript.tsserverRequest",
		]);
		createLSPClient.mockImplementation(async (o: { serverId: string }) =>
			o.serverId === "ast-grep" ? auxiliary : primary,
		);
		getServersForFileWithConfig.mockReturnValue([
			makeServer("ast-grep", [".ts"], "auxiliary"),
			makeServer("my-tsls"),
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await service.touchFile(FILE, "const x = 1;\n", {
			clientScope: "all",
			diagnostics: "none",
		});
		const outcome = await service.executeReadOnlyCommandOnLiveClient(
			FILE,
			"typescript.tsserverRequest",
			["projectInfo", {}],
		);

		expect(outcome.executed).toBe(true);
		expect(auxiliary.executeReadOnlyCommand).not.toHaveBeenCalled();
	});

	// #6043 (CR7b of #6026 verify round 4): on a raced edit the sync decides, so
	// the suggestions the push would carry (TS6387 deprecated, TS7027
	// unreachable) must ride the sync answer. The bodies are the ones
	// typescript-language-server 5.3.0 answered for one file (probe of
	// 2026-12-10); the request goes over the real client's JSON-RPC wire.
	it("the raced sync answer carries the suggestion rows the push would, over the real client's wire (#6043)", async () => {
		vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
		const path = await import("node:path");
		const wire = await inProcessClient(
			"typescript",
			path.resolve("/repo-6043-wire"),
			{
				textDocumentSync: 1,
				executeCommandProvider: { commands: ["typescript.tsserverRequest"] },
			},
			false,
			undefined,
			undefined,
			undefined,
			{
				semanticDiagnosticsSync: [
					{
						message: "Type 'number' is not assignable to type 'string'.",
						category: "error",
						code: 2322,
						startLocation: { line: 8, offset: 29 },
						endLocation: { line: 8, offset: 30 },
					},
				],
				suggestionDiagnosticsSync: [
					{
						message: "The signature '(): number' of 'old' is deprecated.",
						category: "suggestion",
						code: 6387,
						startLocation: { line: 3, offset: 26 },
						endLocation: { line: 3, offset: 29 },
						reportsDeprecated: true,
					},
					{
						message: "Unreachable code detected.",
						category: "suggestion",
						code: 7027,
						startLocation: { line: 6, offset: 2 },
						endLocation: { line: 6, offset: 17 },
						reportsUnnecessary: true,
					},
				],
			},
		);
		createLSPClient.mockResolvedValue(wire.client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const result = await new LSPService().touchFile(
			FILE,
			"export const a = 1;\n",
			{
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				maxDiagnosticsWaitMs: 1000,
				source: "test-6043-wire",
			},
		);

		expect(result?.diags.map((d) => [d.code, d.severity])).toEqual([
			[2322, 1],
			[6387, 4],
			[7027, 4],
		]);
		expect(result?.inconclusive).toBeFalsy();
	});

	// #6043 (V3 of #6026 verify round 4): the tool path hands the seam the
	// service itself, so the exclusions the file's client sent reach the answer
	// only through the service's per-file settings lookup. Before, the seam read
	// none and an explicit `lsp_diagnostics` fallback listed codes the operator
	// excluded through lsp.serverOverrides.
	it("a sync answer routed through the service leaves out the codes the file's client sent as excluded (#6043)", async () => {
		vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
		const path = await import("node:path");
		const settings = { diagnostics: { ignoredCodes: [2322] } };
		const wire = await inProcessClient(
			"typescript",
			path.resolve("/repo-6043-service"),
			undefined,
			false,
			undefined,
			undefined,
			settings,
		);
		const client = makeClient({
			executeCommand: makeSyncResponse({
				semanticDiagnosticsSync: [
					{
						message: "Type 'string' is not assignable to type 'number'.",
						category: "error",
						code: 2322,
						startLocation: { line: 1, offset: 7 },
						endLocation: { line: 1, offset: 8 },
					},
					{
						message: "Cannot find name 'b'.",
						category: "error",
						code: 2304,
						startLocation: { line: 1, offset: 1 },
						endLocation: { line: 1, offset: 2 },
					},
				],
			}),
			getSentSettings: () => wire.client.getSentSettings?.(),
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { attemptTsserverSyncDiagnostics } =
			await import("../../../clients/lsp/tsserver-sync.js");
		const service = new LSPService();

		const answer = await attemptTsserverSyncDiagnostics(FILE, service);

		// The server was sent the exclusion; the sync answered both codes.
		expect(wire.configurations).toEqual([settings]);
		expect(answer?.map((row) => row.code)).toEqual([2304]);
		// A file no client serves has no settings to apply.
		getServersForFileWithConfig.mockReturnValue([]);
		expect(await service.getSentSettings("C:/repo/other.md")).toBeUndefined();
	});

	it("lsp_diagnostics confirmation names the receiving client's spelling, not another live client's URI (#6670)", async () => {
		const longPath = "C:/Users/runneradmin/repo/main.ts";
		const longUri = pathToUri(longPath);
		const shortUri = "file:///C:/Users/RUNNER%7E1/repo/main.ts";
		const executeCommand = vi.fn(async (_command: string, args: unknown[]) => {
			const file = (args[1] as { file?: string } | undefined)?.file;
			return {
				executed: true,
				result:
					file === longUri ? { success: true, body: [] } : { success: false },
			};
		});
		const client = makeClient({ executeCommand });
		Object.assign(client, {
			isDocumentOpen: vi.fn((file: string) => file === longPath),
			getDocumentUri: vi.fn((file: string) =>
				file === longPath ? longUri : undefined,
			),
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { attemptTsserverSyncDiagnostics } =
			await import("../../../clients/lsp/tsserver-sync.js");
		const service = new LSPService();
		const clients = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state.clients;
		// A second live client (an auxiliary scanner) holds the file under the
		// short spelling and comes first in state.clients.
		clients.set("aux:C:/Users/runneradmin/repo", {
			isAlive: () => true,
			getDocumentUri: (file: string) =>
				file === longPath ? shortUri : undefined,
		});

		expect(await attemptTsserverSyncDiagnostics(longPath, service)).toEqual([]);
		expect(service.getDocumentUri(longPath)).toBe(longUri);
		expect(
			executeCommand.mock.calls.map(
				(call) => (call[1][1] as { file?: string } | undefined)?.file,
			),
		).toEqual([longUri, longUri, longUri]);
	});

	it("getDocumentUri skips a live primary that does not hold the file and reads a later holder (#6670)", async () => {
		const longPath = "C:/Users/runneradmin/repo/main.ts";
		const longUri = pathToUri(longPath);
		const first = makeClient();
		first.serverId = "eslint";
		Object.assign(first, {
			isDocumentOpen: vi.fn(() => false),
			getDocumentUri: vi.fn(() => "file:///C:/wrong.ts"),
		});
		const holder = makeClient();
		holder.serverId = "typescript";
		Object.assign(holder, {
			isDocumentOpen: vi.fn((file: string) => file === longPath),
			getDocumentUri: vi.fn((file: string) =>
				file === longPath ? longUri : undefined,
			),
		});
		getServersForFileWithConfig.mockReturnValue([
			makeServer("eslint"),
			makeServer("typescript"),
		]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const clients = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state.clients;
		clients.set("eslint:C:/repo", first);
		clients.set("typescript:C:/repo", holder);

		expect(service.getDocumentUri(longPath)).toBe(longUri);

		// No primary holds the document: keep the caller's spelling (undefined).
		clients.delete("typescript:C:/repo");
		expect(service.getDocumentUri(longPath)).toBeUndefined();
	});

	// Recurrence: #6175. A classic typescript-language-server edit waited a
	// 300 ms pre-command delay although the sync commands alone decide (#6015
	// r2). The clock is faked and never advanced, so only an undelayed request
	// can finish the touch.
	describe("#6175: the sync commands go out right after the didChange", () => {
		const STALE = {
			severity: 1,
			message: "stale error from the previous edit",
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
		};
		const SEMANTIC = {
			message: "Type 'string' is not assignable to type 'number'.",
			category: "error",
			code: 2322,
			startLocation: { line: 1, offset: 7 },
			endLocation: { line: 1, offset: 8 },
		};

		afterEach(() => {
			vi.useRealTimers();
		});

		/**
		 * A touch whose push wait is held, on timers nobody advances. `until`
		 * names the event to observe it at.
		 */
		async function touchWithHeldPush(
			overrides: Record<string, unknown>,
			until: "settled" | "push-armed",
		) {
			const push = gatedPromise<undefined>();
			const client = makeClient({
				waitForDiagnostics: vi.fn(() => push.promise),
				...overrides,
			});
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			let result:
				| { diags: { message: string }[]; inconclusive?: boolean }
				| undefined;
			let settled = false;
			const touch = new LSPService()
				.touchFile(FILE, "const x: number = 1;\n", {
					clientScope: "primary",
					diagnostics: "document",
					collectDiagnostics: true,
					maxDiagnosticsWaitMs: 1000,
					source: "test-6175",
				})
				.then((value) => {
					result = value as typeof result;
					settled = true;
				});
			await waitFor(
				() =>
					until === "settled"
						? settled
						: client.waitForDiagnostics.mock.calls.length > 0,
				Boolean,
				{
					timeoutMs: 2_000,
					yieldControl: () => new Promise((done) => setImmediate(done)),
				},
			);
			const atZero = { settled, result };
			push.resolve(undefined);
			await vi.advanceTimersByTimeAsync(10_000);
			await touch;
			return { client, atZero, final: result };
		}

		it.each([
			["a clean edit", {}, {}, []],
			[
				"a semantic error",
				{ semanticDiagnosticsSync: [SEMANTIC] },
				{},
				[SEMANTIC.message],
			],
			[
				"an earlier edit's push in the cache",
				{},
				{ getDiagnostics: () => [STALE] },
				[],
			],
		] as const)(
			"%s is answered with the push held and no timer advance",
			async (_name, bodies, overrides, messages) => {
				const executeReadOnlyCommand = makeSyncResponse(
					bodies as Parameters<typeof makeSyncResponse>[0],
				);
				const { client, atZero } = await touchWithHeldPush(
					{ executeReadOnlyCommand, ...overrides },
					"settled",
				);

				expect(atZero.settled).toBe(true);
				expect(atZero.result?.diags.map((d) => d.message)).toEqual(messages);
				expect(atZero.result?.inconclusive).toBeFalsy();
				expect(client.notify.open.mock.invocationCallOrder[0]).toBeLessThan(
					executeReadOnlyCommand.mock.invocationCallOrder[0]!,
				);
			},
		);

		it.each([
			["native TypeScript", { getLaunchVariant: () => "native-ts7" }],
			[
				"a pull server",
				{
					getWorkspaceDiagnosticsSupport: () => ({
						advertised: true,
						mode: "pull" as const,
						diagnosticProviderKind: "object",
					}),
				},
			],
		])("control: %s still waits for its own answer", async (_name, traits) => {
			const executeReadOnlyCommand = makeSyncResponse({});
			const { atZero, final } = await touchWithHeldPush(
				{ executeReadOnlyCommand, ...traits },
				"push-armed",
			);

			expect(atZero.settled).toBe(false);
			expect(executeReadOnlyCommand).not.toHaveBeenCalled();
			expect(final?.diags).toEqual([]);
		});
	});

	// --- Racing variant (#707 upgrade): the sync confirm races the push wait ---

	describe("racing sync confirm", () => {
		it("clean file: racing sync confirm resolves the touch WELL UNDER the wait budget", async () => {
			const client = makeClient({
				executeReadOnlyCommand: makeSyncResponse({}), // empty bodies → confirmed clean
				// Push wait pinned: a silent-on-clean server never publishes on a
				// clean file, so this wait would run to its full ~1000ms strategy
				// budget (typescript aggregateWaitMs) if nothing raced it.
				waitForDiagnostics: vi.fn(() => new Promise(() => {})),
			});
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();

			const started = Date.now();
			const result = await service.touchFile(FILE, "const x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				maxDiagnosticsWaitMs: 5000, // budget = min(5000, strategy 1000) = 1000ms
				source: "test-707-race-clean",
			});
			const elapsed = Date.now() - started;

			// The sync confirm answers at ~RTT — far below the 1000ms
			// budget the pinned push wait would otherwise burn in full.
			expect(elapsed).toBeLessThan(800);
			expect(result).toBeDefined();
			expect(result?.diags).toEqual([]);
			expect(result?.inconclusive).toBeFalsy();
		});

		it("dirty file: racing sync winner surfaces the diagnostics, not discarded", async () => {
			const syncDiag = {
				message: "Cannot find name 'missingSymbol'.",
				category: "error",
				code: 2304,
				startLocation: { line: 3, offset: 1 },
				endLocation: { line: 3, offset: 14 },
			};
			const client = makeClient({
				executeReadOnlyCommand: makeSyncResponse({
					semanticDiagnosticsSync: [syncDiag],
				}),
				waitForDiagnostics: vi.fn(() => new Promise(() => {})), // push pinned
			});
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();

			const started = Date.now();
			const result = await service.touchFile(FILE, "missingSymbol();\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				maxDiagnosticsWaitMs: 5000,
				source: "test-707-race-dirty",
			});
			const elapsed = Date.now() - started;

			expect(elapsed).toBeLessThan(800);
			expect(result).toBeDefined();
			expect(result!.diags.length).toBe(1);
			expect(result!.diags[0]?.message).toContain("Cannot find name");
			// tsserver 1-based line 3/offset 1 → LSP 0-based line 2/character 0
			expect(result!.diags[0]?.range.start).toEqual({ line: 2, character: 0 });
			expect(result?.inconclusive).toBeFalsy();
		});

		it("sync failing mid-race: wait runs to its budget, end-of-wait fallback fires and inconclusive is preserved", async () => {
			const executeReadOnlyCommand = vi
				.fn()
				.mockRejectedValue(new Error("No Project."));
			const client = makeClient({
				executeReadOnlyCommand,
				// Push wait respects its per-call timeout — resolves exactly at the
				// budget, i.e. today's silent-server timeout behavior.
				waitForDiagnostics: vi.fn(
					(_file: string, timeoutMs: number) =>
						new Promise((resolve) => setTimeout(resolve, timeoutMs)),
				),
			});
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();

			const started = Date.now();
			const result = await service.touchFile(FILE, "const x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				maxDiagnosticsWaitMs: 100, // budget = min(100, 1000) = 100ms
				source: "test-707-race-sync-fails",
			});
			const elapsed = Date.now() - started;

			// The failed racing attempt must NOT shorten the wait — the push wait
			// still ran to its 100ms budget.
			expect(elapsed).toBeGreaterThanOrEqual(90);
			// The racing attempt tried (executeReadOnlyCommand called), then the
			// end-of-wait fallback tried again — both failed, so today's
			// inconclusive behavior is preserved.
			expect(executeReadOnlyCommand).toHaveBeenCalled();
			expect(result).toBeDefined();
			expect(result?.inconclusive).toBe(true);
		});

		// #5895 r6 (CodeRabbit on 3610562da): when the sync confirm WINS the
		// race, the losing push wait must not keep its deadline timer, its
		// debounce timer or its two emitter listeners armed. Before the ceiling
		// clamp a 30-day PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS armed as 1 ms and
		// died at once; clamped, the loser held a referenced 24.8-day timer that
		// kept a one-shot process alive after touchFile returned. The wait
		// settles "cancelled" — not a timeout, no budget-exhaustion record.
		// #5895 r9 (CodeRabbit AHBjG, AHBjC, AHBjS): the push wait is the REAL
		// client's `waitForDiagnostics` method (`inProcessClient`), so the
		// cancel signal must survive its forwarding; a real publication lands
		// while the sync request is in flight, so the wait's debounce timer is
		// pending when the sync reply wins; and that reply carries a finding the
		// push never published, so the touch must return the sync answer.
		it("a sync-confirm win cancels the losing push wait's timer and listeners", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "2592000000";
			vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
			const path = await import("node:path");
			const root = path.resolve("/repo-5895-r9");
			const file = path.join(root, "main.ts");
			const wire = await inProcessClient("typescript", root);
			const SYNC_ONLY = {
				message: "Cannot find name 'syncOnly'.",
				category: "error",
				code: 2304,
				startLocation: { line: 1, offset: 1 },
				endLocation: { line: 1, offset: 9 },
			};
			let pushOutcome: PushWaitOutcome | void = undefined;
			// Its implementation is installed under the fake clock below.
			const executeReadOnlyCommand = vi.fn();
			const client = makeClient({
				executeReadOnlyCommand,
				// The real client's per-path stamp: the touch's wait baseline.
				getDiagnosticsVersionForPath: (filePath: string) =>
					wire.client.getDiagnosticsVersionForPath(filePath),
				waitForDiagnostics: vi.fn(
					async (
						...args: Parameters<typeof wire.client.waitForDiagnostics>
					) => {
						const outcome = await wire.client.waitForDiagnostics(...args);
						pushOutcome = outcome;
						return outcome;
					},
				),
			});
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();

			// Manual global swaps, never a vi.spyOn created under the fake clock:
			// a spy's restore target would be the fake clock, and the file's
			// `afterEach` `vi.restoreAllMocks()` would re-apply that dead clock over
			// the real one for every later case in this file (the r7 G7 finding —
			// CI's `Changed tests shuffled` red on 8ef39a97d, seeds 202/424). The
			// swaps restore the real clock BEFORE `vi.useRealTimers()`, in the
			// order the round-5 state table prescribes.
			const realSetTimeout = globalThis.setTimeout;
			const realClearTimeout = globalThis.clearTimeout;
			vi.useFakeTimers();
			const fakeSetTimeout = globalThis.setTimeout;
			const fakeClearTimeout = globalThis.clearTimeout;
			const CEILING = 2_147_483_647;
			const DEBOUNCE = 50; // the typescript strategy's quiet window
			const armed = new Map<unknown, number>();
			const fired = new Set<unknown>();
			const cleared = new Set<unknown>();
			let publishedAt = -1;
			/** The wait's listeners while the sync request was in flight. */
			let listenersInFlight: number[] = [];
			/** Debounce-length timers armed after the publication, in order. */
			const afterPublish: unknown[] = [];
			try {
				globalThis.setTimeout = ((handler: () => void, ms?: number) => {
					const timer = fakeSetTimeout(() => {
						fired.add(timer);
						handler();
					}, ms);
					armed.set(timer, Number(ms));
					if (publishedAt >= 0 && Number(ms) === DEBOUNCE) {
						afterPublish.push(timer);
					}
					return timer;
				}) as unknown as typeof setTimeout;
				globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
					if (timer) cleared.add(timer);
					return fakeClearTimeout(timer);
				}) as unknown as typeof clearTimeout;
				// The sync request goes out at once; the server publishes for
				// the file while it computes the reply, which takes 60 ms: long
				// enough for the publication to clear its quiet window and arm the
				// wait's debounce, short enough to win before that debounce fires.
				executeReadOnlyCommand.mockImplementation(
					async (_command: string, args: unknown[]) => {
						if (publishedAt < 0) {
							publishedAt = Date.now();
							listenersInFlight = [
								wire.emitter.listenerCount("diagnostics"),
								wire.emitter.listenerCount("pending-receipt-dropped"),
							];
							wire.publish(file, []);
						}
						await new Promise((resolve) => setTimeout(resolve, 60));
						const sub = (args as [string])[0];
						return {
							executed: true,
							result: {
								success: true,
								body: sub === "semanticDiagnosticsSync" ? [SYNC_ONLY] : [],
							},
						};
					},
				);
				const touch = service.touchFile(file, "syncOnly;\n", {
					clientScope: "primary",
					diagnostics: "document",
					collectDiagnostics: true,
					// no maxDiagnosticsWaitMs/maxClientWaitMs: the 30-day env budget
					// is the per-server wait budget, clamped to 2_147_483_647 ms.
					source: "test-5895-r6-push-cancel",
				});
				await vi.advanceTimersByTimeAsync(100);
				const result = await touch;

				// The sync confirm decides the touch: its finding, which the push
				// never published, is the result.
				expect(result?.inconclusive).toBeFalsy();
				expect(result?.diags.map((d) => d.message)).toEqual([
					SYNC_ONLY.message,
				]);
				// The losing push wait settled cancelled — not a timeout.
				expect(pushOutcome).toBe("cancelled");
				// The publication armed the store's quiet window, then the wait's
				// own debounce; the cancel cleared that debounce before it fired.
				expect(afterPublish).toHaveLength(2);
				const debounce = afterPublish[1];
				expect(fired.has(debounce)).toBe(false);
				expect(cleared.has(debounce)).toBe(true);
				// The push wait's (ceiling-clamped) deadline timer was armed once,
				// and touchFile left it cleared. The one survivor this touch may
				// keep is the registry's own unref'd idle-eviction timer — a
				// resident-server lifecycle timer, not a race loser.
				const ceilingTimers = [...armed.entries()].filter(
					([, ms]) => ms === CEILING,
				);
				expect(ceilingTimers).toHaveLength(1);
				expect(cleared.has(ceilingTimers[0]![0])).toBe(true);
				const survivors = [...armed.entries()].filter(
					([timer]) => !cleared.has(timer),
				);
				expect(survivors.map(([, ms]) => ms)).not.toContain(CEILING);
				// And no live listener either (CodeRabbit AKf0M): the cancel removed
				// both of the wait's listeners from the client's own emitter...
				expect(listenersInFlight).toEqual([1, 1]);
				expect(wire.emitter.listenerCount("diagnostics")).toBe(0);
				expect(wire.emitter.listenerCount("pending-receipt-dropped")).toBe(0);
				// ...so a later publication arms the store's quiet window only,
				// never a debounce of a wait that is gone.
				wire.publish(file, []);
				await vi.advanceTimersByTimeAsync(200);
				expect(afterPublish).toHaveLength(3);
			} finally {
				for (const timer of armed.keys())
					fakeClearTimeout(timer as Parameters<typeof fakeClearTimeout>[0]);
				globalThis.setTimeout = realSetTimeout;
				globalThis.clearTimeout = realClearTimeout;
				vi.useRealTimers();
			}
		});

		// #5895 r6 (CodeRabbit on 3610562da, class sweep): the R8 aux-grace
		// race has the same loser shape as the #707 sync race. When the grace
		// CUTS an auxiliary off (raced === false, outcome "cut_off"), that
		// aux's own `waitForDiagnostics` is the race's loser. Before the
		// ceiling clamp an over-ceiling wait budget armed as 1 ms and died at
		// once; clamped, a warm aux (its per-server budget is its declared
		// wait) held a referenced deadline timer for up to 24.8 days after the
		// touch returned. The loser wait settles "cancelled" — not a timeout.
		// #5895 r9 (CodeRabbit AHBjG, AHBjY): the aux wait is the REAL client's
		// `waitForDiagnostics` method (`inProcessClient`), and the cancel must
		// come from the grace, not from the primary's answer: the wait is still
		// pending 1 ms before the cutoff.
		it("an aux cut off by the grace leaves its push wait cancelled and cleared", async () => {
			process.env.PI_LENS_AUX_GRACE_MS = "50";
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "2592000000";
			vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
			const path = await import("node:path");
			const { getStrategy } =
				await import("../../../clients/lsp/wait-policy/strategies.js");
			const root = path.resolve("/repo-5895-r9");
			const file = path.join(root, "main.ts");
			const auxWire = await inProcessClient("opengrep-aux", root);
			const AUX_DEBOUNCE = getStrategy("opengrep-aux").debounceMs;
			let auxPushOutcome: PushWaitOutcome | void = undefined;
			const MAKE_DIAG = {
				severity: 1 as const,
				message: "primary finding",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
			};
			const primaryClient = makeClient({
				waitForDiagnostics: vi.fn().mockResolvedValue(undefined),
				getDiagnostics: vi.fn(() => [MAKE_DIAG]),
				notify: {
					open: vi.fn().mockResolvedValue(undefined),
					announceCreated: vi.fn(),
				},
			});
			const auxClient = makeClient({
				getDiagnosticsVersionForPath: (filePath: string) =>
					auxWire.client.getDiagnosticsVersionForPath(filePath),
				notify: {
					open: vi.fn().mockResolvedValue(undefined),
					announceCreated: vi.fn(),
				},
				waitForDiagnostics: vi.fn(
					async (
						...args: Parameters<typeof auxWire.client.waitForDiagnostics>
					) => {
						const outcome = await auxWire.client.waitForDiagnostics(...args);
						auxPushOutcome = outcome;
						return outcome;
					},
				),
			});
			createLSPClient
				.mockResolvedValueOnce(primaryClient)
				.mockResolvedValueOnce(auxClient);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("typescript"),
				makeServer("opengrep-aux", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			// Warm both into the cache so the touch INHERITS them: a warm aux's
			// per-server budget is its declared (ceiling-clamped) wait, so the
			// 50 ms grace cut is what abandons the deadline.
			// Same manual-swap discipline as the sync-win case above (G7): the real
			// clock is captured BEFORE `vi.useFakeTimers()` — under it, that read
			// would already be the fake — and restored before `useRealTimers()`.
			const realSetTimeout = globalThis.setTimeout;
			const realClearTimeout = globalThis.clearTimeout;
			vi.useFakeTimers();
			// #5895 r8 (G11): the `try` starts immediately after the clock swap, so
			// the `finally` below covers the WHOLE fake-clock window — warm-up and
			// the first advance included — and a throw in the setup cannot leak the
			// fake clock into the next case.
			const fakeSetTimeout = globalThis.setTimeout;
			const fakeClearTimeout = globalThis.clearTimeout;
			const CEILING = 2_147_483_647;
			const armed = new Map<unknown, number>();
			const cleared = new Set<unknown>();
			let touchStarted = false;
			let graceArmedAt: number | undefined;
			try {
				globalThis.setTimeout = ((handler: () => void, ms?: number) => {
					const timer = fakeSetTimeout(handler, ms);
					armed.set(timer, Number(ms));
					if (touchStarted && Number(ms) === 50) graceArmedAt ??= Date.now();
					return timer;
				}) as unknown as typeof setTimeout;
				globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
					if (timer) cleared.add(timer);
					return fakeClearTimeout(timer);
				}) as unknown as typeof clearTimeout;
				await service.getClientsForFile(file);
				createLSPClient.mockReset();
				await vi.advanceTimersByTimeAsync(10);

				touchStarted = true;
				const touch = service.touchFile(file, "const x = 1;\n", {
					clientScope: "with-auxiliary",
					auxiliaryServerIds: ["opengrep-aux"],
					collectDiagnostics: true,
					diagnostics: "document",
					source: "test-5895-r6-aux-cancel",
				});
				// The primary answers at once; its settle arms the 50 ms grace.
				for (let step = 0; step < 100 && graceArmedAt === undefined; step++) {
					await vi.advanceTimersByTimeAsync(1);
				}
				expect(graceArmedAt).toBeDefined();
				// The primary has answered and the aux deadline is armed, yet the
				// aux wait is still pending 1 ms before the cutoff.
				const ceilingTimers = [...armed.entries()].filter(
					([, ms]) => ms === CEILING,
				);
				expect(ceilingTimers).toHaveLength(1);
				await vi.advanceTimersByTimeAsync(graceArmedAt! + 49 - Date.now());
				expect(auxPushOutcome).toBeUndefined();
				// Past the cutoff the grace cancels it.
				await vi.advanceTimersByTimeAsync(70);
				await touch;

				// The losing aux wait settled cancelled — not a timeout.
				expect(auxPushOutcome).toBe("cancelled");
				// The aux's (ceiling-clamped) deadline timer was left cleared.
				expect(cleared.has(ceilingTimers[0]![0])).toBe(true);
				const survivors = [...armed.entries()].filter(
					([timer]) => !cleared.has(timer),
				);
				expect(survivors.map(([, ms]) => ms)).not.toContain(CEILING);
				// No live listener survives on the aux client either: a later
				// publication arms the store's quiet window and nothing else.
				const before = [...armed.values()].filter(
					(ms) => ms === AUX_DEBOUNCE,
				).length;
				auxWire.publish(file, []);
				await vi.advanceTimersByTimeAsync(AUX_DEBOUNCE * 4);
				const after = [...armed.values()].filter(
					(ms) => ms === AUX_DEBOUNCE,
				).length;
				expect(after - before).toBe(1);
			} finally {
				for (const timer of armed.keys())
					fakeClearTimeout(timer as Parameters<typeof fakeClearTimeout>[0]);
				globalThis.setTimeout = realSetTimeout;
				globalThis.clearTimeout = realClearTimeout;
				vi.useRealTimers();
			}
		});
	});

	// #6015 (audit-lsp-answer LIVE-4): the dispatch runner touches every edit
	// with `clientScope: "with-auxiliary"` once an auxiliary is enabled, which
	// is the default. The race's gate wanted primary scope, so a clean TS edit
	// read 1000 ms of silence as its confirm and wrote no confirm row.
	describe("#6015: the sync confirm on the with-auxiliary scope", () => {
		// These cases run on the fake clock: the race's grace, the doubles'
		// budgets and the auxiliary's publish all fire as `touchWithAuxiliary`
		// advances it, so no case waits on a real timer.
		beforeEach(() => {
			vi.useFakeTimers();
		});

		const AUX_FINDING = {
			severity: 2 as const,
			message: "aux finding",
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 5 },
			},
		};
		const SYNC_FINDING = {
			message: "Type 'string' is not assignable to type 'number'.",
			category: "error",
			code: 2322,
			startLocation: { line: 1, offset: 7 },
			endLocation: { line: 1, offset: 8 },
		};

		/** Rows of the named phases, read through the real logger: the timeout
		 * and auxiliary rows stay out of the recent-phase ring. */
		function captureRows(phases: string[]) {
			const rows: { phase: string; metadata: Record<string, unknown> }[] = [];
			vi.doMock(
				"../../../clients/latency-logger.js",
				async (importOriginal) => {
					const actual =
						await importOriginal<
							typeof import("../../../clients/latency-logger.js")
						>();
					return {
						...actual,
						logLatency: (
							entry: Parameters<typeof actual.logLatency>[0],
						): void => {
							const phase = entry.type === "phase" ? entry.phase : undefined;
							if (phase !== undefined && phases.includes(phase)) {
								rows.push({
									phase,
									metadata: entry.metadata ?? {},
								});
							}
							actual.logLatency(entry);
						},
					};
				},
			);
			onTestFinished(() => {
				vi.doUnmock("../../../clients/latency-logger.js");
			});
			return rows;
		}

		/** A wait that lapses at its own budget, or settles cancelled on the
		 * signal it was handed. Every signal is kept for the assertions. */
		function lapsingWait(
			signals: AbortSignal[],
			outcome: () => PushWaitOutcome = () => "deadline-expired",
			onLapse?: () => void,
		) {
			return vi.fn(
				(
					_filePath: string,
					timeoutMs: number,
					options?: { cancelSignal?: AbortSignal },
				) =>
					new Promise<PushWaitOutcome>((resolve) => {
						const signal = options?.cancelSignal;
						if (signal) signals.push(signal);
						const timer = setTimeout(() => {
							onLapse?.();
							resolve(outcome());
						}, timeoutMs);
						signal?.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								resolve("cancelled");
							},
							{ once: true },
						);
					}),
			);
		}

		/** The classic tsserver primary; its sync command answers through
		 * `executeReadOnlyCommand`. */
		function tsPrimary(
			waitForDiagnostics: ReturnType<typeof lapsingWait>,
			executeReadOnlyCommand: (
				command: string,
				args: unknown[],
			) => Promise<unknown> = makeSyncResponse({}),
			binding?: { version: number; contentHash: string },
		) {
			return makeClient({
				executeReadOnlyCommand,
				waitForDiagnostics,
				...(binding && { getDiagnosticBinding: () => binding }),
				notify: {
					open: vi.fn().mockResolvedValue(undefined),
					announceCreated: vi.fn(),
				},
			});
		}

		/** A typos auxiliary. With `afterMs` it publishes AUX_FINDING that long
		 * after its wait arms, as a real client's per-path version and cache
		 * would show it; without, it never publishes and its wait lapses at
		 * its own budget. */
		function typosAux(signals: AbortSignal[], afterMs?: number) {
			let version = 0;
			let published = false;
			return makeClient({
				serverId: "typos",
				getDiagnosticsVersionForPath: () => version,
				getDiagnostics: vi.fn(() => (published ? [AUX_FINDING] : [])),
				notify: {
					open: vi.fn().mockResolvedValue(undefined),
					announceCreated: vi.fn(),
				},
				waitForDiagnostics:
					afterMs === undefined
						? lapsingWait(signals)
						: vi.fn(
								(
									_filePath: string,
									_timeoutMs: number,
									options?: { cancelSignal?: AbortSignal },
								) =>
									new Promise<PushWaitOutcome>((resolve) => {
										const signal = options?.cancelSignal;
										if (signal) signals.push(signal);
										const timer = setTimeout(() => {
											published = true;
											version++;
											resolve("answered");
										}, afterMs);
										signal?.addEventListener(
											"abort",
											() => {
												clearTimeout(timer);
												resolve("cancelled");
											},
											{ once: true },
										);
									}),
							),
			});
		}

		async function touchWithAuxiliary(
			primary: ReturnType<typeof makeClient>,
			aux: ReturnType<typeof makeClient>,
			source: string,
			file = FILE,
			content = "export const a: number = 1;\n",
			advanceMs = 5_000,
			clientScope: "with-auxiliary" | "all" = "with-auxiliary",
		) {
			createLSPClient.mockImplementation(
				async (options: { serverId: string }) =>
					options.serverId === "typos" ? aux : primary,
			);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("typescript"),
				makeServer("typos", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const touch = service.touchFile(file, content, {
				clientScope,
				...(clientScope === "with-auxiliary" && {
					auxiliaryServerIds: ["typos"],
				}),
				collectDiagnostics: true,
				diagnostics: "document",
				source,
			});
			// Past every budget a case sets (typescript's is 1000 ms); a cold-spawn
			// case that holds its race to the measured bound passes a longer advance.
			await vi.advanceTimersByTimeAsync(advanceMs);
			return touch;
		}

		it("a clean edit is confirmed by the sync answer; only the primary's wait is cancelled", async () => {
			const rows = captureRows(["lsp_tsserver_sync_confirm"]);
			const primarySignals: AbortSignal[] = [];
			const auxSignals: AbortSignal[] = [];
			const executeReadOnlyCommand = makeSyncResponse({});
			// A silent-on-clean server publishes nothing on a clean file: left
			// alone, this wait runs to typescript's 1000 ms budget.
			const primary = tsPrimary(
				lapsingWait(primarySignals),
				executeReadOnlyCommand,
			);
			// The auxiliary answers after the sync confirm, so a sync cancel that
			// reached its wait would end it before it published.
			const aux = typosAux(auxSignals, 150);

			const result = await touchWithAuxiliary(
				primary,
				aux,
				"test-6015-with-aux-clean",
			);

			expect(executeReadOnlyCommand).toHaveBeenCalled();
			expect(rows).toHaveLength(1);
			expect(rows[0]!.metadata).toMatchObject({
				clientScope: "with-auxiliary",
				serverId: "typescript",
				mode: "race",
				confirmedDiagnosticCount: 0,
				budgetMs: 1000,
			});
			expect(rows[0]!.metadata.savedVsBudgetMs).toBeGreaterThan(0);
			expect(primarySignals.map((signal) => signal.aborted)).toEqual([true]);
			expect(auxSignals.some((signal) => signal.aborted)).toBe(false);
			expect(result?.diags.map((d) => d.message)).toEqual(["aux finding"]);
			expect(result?.inconclusive).toBeFalsy();
			expect(result?.confirmation).toBe("confirmed");
		});

		// #6547: the full sweep touches with `clientScope: "all"`. The race left
		// that scope out, so each clean file read 1000 ms of silence as its
		// answer and a full check of 597 files took 435 s.
		describe("#6547: the sync confirm on the all scope", () => {
			const touchAll = (
				primary: ReturnType<typeof makeClient>,
				aux: ReturnType<typeof makeClient>,
				source: string,
			) =>
				touchWithAuxiliary(
					primary,
					aux,
					source,
					FILE,
					"export const a: number = 1;\n",
					5_000,
					"all",
				);

			it("asks the server at once, and still awaits the auxiliary past that answer", async () => {
				const rows = captureRows([
					"lsp_tsserver_sync_confirm",
					"lsp_silent_clean_confirm",
				]);
				const auxSignals: AbortSignal[] = [];
				const primary = tsPrimary(
					lapsingWait([]),
					makeSyncResponse({ semanticDiagnosticsSync: [SYNC_FINDING] }),
				);
				// Publishes after the server's answer: a touch that ended with the
				// answer would lose it.
				const aux = typosAux(auxSignals, 400);

				const result = await touchAll(primary, aux, "test-6547-all-answer");

				expect(rows.map((row) => row.metadata)).toEqual([
					expect.objectContaining({ clientScope: "all", mode: "race" }),
				]);
				expect(rows[0]!.metadata.savedVsBudgetMs).toBeGreaterThan(0);
				expect(auxSignals.some((signal) => signal.aborted)).toBe(false);
				expect(result?.diags.map((d) => d.message).sort()).toEqual([
					"Type 'string' is not assignable to type 'number'.",
					"aux finding",
				]);
				expect(result?.confirmation).toBe("confirmed");
			});

			/** A client a first touch started, so its silence would otherwise
			 * pass every check of the aggregate silence gate. */
			async function touchHeldSilent(
				executeReadOnlyCommand: (
					command: string,
					args: unknown[],
				) => Promise<unknown>,
				advertised: string[] = ["typescript.tsserverRequest"],
				clientScope: "all" | "primary" = "all",
			) {
				const rows = captureRows([
					"lsp_tsserver_sync_confirm",
					"lsp_silent_clean_confirm",
				]);
				const primary = tsPrimary(lapsingWait([]), executeReadOnlyCommand);
				const readClean = vi.fn();
				Object.assign(primary, { noteSilenceReadClean: readClean });
				primary.getAdvertisedCommands = () => advertised;
				createLSPClient.mockResolvedValue(primary);
				getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
				const { LSPService } = await import("../../../clients/lsp/index.js");
				const service = new LSPService();
				const touch = async (content: string) => {
					const done = service.touchFile(FILE, content, {
						clientScope,
						collectDiagnostics: true,
						diagnostics: "document",
						source: "test-6547-all-silence",
					});
					await vi.advanceTimersByTimeAsync(20_000);
					return done;
				};
				await touch("export const a: number = 1;\n");
				rows.length = 0;
				readClean.mockClear();
				const result = await touch("export const a: number = 2;\n");
				return { result, rows, readClean };
			}

			// 112 errors in 12 large files read clean this way (a 597-file
			// project against `tsc`): the check outlasted the silence budget.
			it.each(["all", "primary"] as const)(
				"a server that can be asked and does not answer is never read clean from its silence (%s)",
				async (clientScope) => {
					const { result, rows } = await touchHeldSilent(
						vi.fn(async () => {
							throw new Error("tsserver busy");
						}),
						undefined,
						clientScope,
					);
					expect(rows).toEqual([]);
					expect(result?.inconclusive).toBe(true);
					expect(result?.confirmation).toBeUndefined();
				},
			);

			it("an answer that outlasts the race is taken from the request at the end of the wait", async () => {
				const answer = makeSyncResponse({
					semanticDiagnosticsSync: [SYNC_FINDING],
				});
				let asked = 0;
				const { result, rows } = await touchHeldSilent(
					vi.fn(async (command: string, args: unknown[]) => {
						// Each touch asks three commands per request; only the second
						// touch's end-of-wait request answers.
						if (++asked <= 9) throw new Error("tsserver busy");
						return answer(command, args);
					}),
				);
				expect(rows.map((row) => row.metadata.mode)).toEqual(["end-of-wait"]);
				expect(result?.diags.map((d) => d.message)).toEqual([
					"Type 'string' is not assignable to type 'number'.",
				]);
				expect(result?.inconclusive).toBeFalsy();
			});

			// #6758: the request answered, so the server's silence is no longer what
			// the file was read from. Marked as read from silence, the pair would
			// tell a later turn that no answer is due (#6094).
			it("a clean answer at the end of the wait is not a silence that read clean", async () => {
				const answer = makeSyncResponse({});
				let asked = 0;
				const { result, rows, readClean } = await touchHeldSilent(
					vi.fn(async (command: string, args: unknown[]) => {
						if (++asked <= 9) throw new Error("tsserver busy");
						return answer(command, args);
					}),
				);
				expect(rows.map((row) => row.metadata.mode)).toEqual(["end-of-wait"]);
				expect(result?.inconclusive).toBeFalsy();
				expect(result?.diags).toEqual([]);
				expect(readClean).not.toHaveBeenCalled();
			});

			it("a server without the command is still read from its silence", async () => {
				const { result, rows, readClean } = await touchHeldSilent(
					vi.fn(async () => ({ executed: false })),
					[],
				);
				expect(rows.map((row) => row.phase)).toEqual([
					"lsp_silent_clean_confirm",
				]);
				expect(result?.inconclusive).toBeFalsy();
				expect(result?.diags).toEqual([]);
				expect(readClean).toHaveBeenCalledTimes(1);
			});

			// Recurrence: #6566 review F1. tsserver publishes its syntax verdict
			// first. That empty set settled the wait inside the budget, so a file
			// `tsc` rejects read clean and was stored.
			const HINT = 4;
			const ERROR = 1;
			it.each([
				["empty, no answer", [], "none", "all", { inconclusive: true }],
				["empty, no answer", [], "none", "primary", { inconclusive: true }],
				["hints, no answer", [HINT], "none", "all", { inconclusive: true }],
				["an error, no answer", [ERROR], "none", "all", { confirmed: true }],
				// The protocol leaves a missing severity to the client: it is an error.
				[
					"no severity, no answer",
					[undefined],
					"none",
					"all",
					{ confirmed: true },
				],
				["empty, a late answer", [], "late", "all", { asked: true }],
				["hints, a late answer", [HINT], "late", "all", { asked: true }],
				["empty, no command", [], "no-command", "all", { confirmed: true }],
				// A warm-up asks no second time; a server that published is not cold.
				["empty, a warm-up", [], "none", "primary", { warmUp: true }],
			] as const)(
				"a server that published at once: %s (%s, %s, scope %s)",
				async (_name, severities, ask, clientScope, expected) => {
					const published = severities.map((severity) => ({
						severity,
						message: `published ${severity}`,
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 1 },
						},
					}));
					const rows = captureRows(["lsp_touch_file"]);
					const answer = makeSyncResponse({
						semanticDiagnosticsSync: [SYNC_FINDING],
					});
					let asked = 0;
					let version = 0;
					const primary = tsPrimary(
						vi.fn(async () => {
							version += 1;
							return "answered";
						}),
						async (command: string, args: unknown[]) => {
							if (ask !== "late" || ++asked <= 3)
								throw new Error("tsserver busy");
							return answer(command, args);
						},
					);
					if (ask === "no-command") primary.getAdvertisedCommands = () => [];
					primary.getDiagnosticsVersionForPath = () => version;
					primary.getDiagnostics = () => published;
					createLSPClient.mockResolvedValue(primary);
					getServersForFileWithConfig.mockReturnValue([
						makeServer("typescript"),
					]);
					const { LSPService } = await import("../../../clients/lsp/index.js");
					const done = new LSPService().touchFile(FILE, "const a = 1;\n", {
						clientScope,
						collectDiagnostics: !("warmUp" in expected),
						diagnostics: "document",
						maxDiagnosticsWaitMs: 5_000,
						source:
							"warmUp" in expected
								? "lsp_sweep_warmup"
								: "test-6547-first-publish",
					});
					await vi.advanceTimersByTimeAsync(20_000);
					const result = await done;

					expect(rows.map((row) => row.metadata.inconclusive)).toEqual([
						"inconclusive" in expected,
					]);
					expect(result?.inconclusive === true).toBe(
						"inconclusive" in expected,
					);
					expect(result?.diags.map((d) => d.message)).toEqual(
						"asked" in expected
							? [SYNC_FINDING.message]
							: published.map((d) => d.message),
					);
				},
			);
		});

		// #1095 (P3-b) on the new scope: the confirm answers for the buffer, not
		// for the primary's last publish, so that publish's fingerprint must not
		// decide the merged binding. The auxiliaries beside it still compose.
		it("the primary's stale publish binding does not demote a sync-confirmed answer", async () => {
			const { setupTestEnvironment } = await import("../test-utils.js");
			const env = setupTestEnvironment("pi-lens-6015-binding-");
			onTestFinished(env.cleanup);
			const path = await import("node:path");
			const fs = await import("node:fs");
			const file = path.join(env.tmpDir, "main.ts");
			fs.writeFileSync(file, "export const a: number = 1;\n");
			// The previous edit's publish, bound to bytes no longer on disk.
			const primary = tsPrimary(lapsingWait([]), undefined, {
				version: 1,
				contentHash: "stale",
			});
			const aux = typosAux([], 40);

			const result = await touchWithAuxiliary(
				primary,
				aux,
				"test-6015-with-aux-binding",
				file,
			);

			expect(result?.confirmation).toBe("confirmed");
			expect(result?.binding?.boundToCurrentDisk).toBe("unknown");
		});

		it("an auxiliary that lapses beside a won confirm writes its timeout row; the touch stays conclusive", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
			const rows = captureRows([
				"lsp_tsserver_sync_confirm",
				"lsp_diagnostics_timeout",
			]);
			const primary = tsPrimary(lapsingWait([]));
			// Never publishes: its wait lapses at its own 100 ms budget.
			const aux = typosAux([]);

			const result = await touchWithAuxiliary(
				primary,
				aux,
				"test-6015-with-aux-lapse",
			);

			expect(rows.map((row) => row.phase)).toEqual([
				"lsp_tsserver_sync_confirm",
				"lsp_diagnostics_timeout",
			]);
			expect(rows[1]!.metadata).toMatchObject({
				unansweredServerIds: ["typos"],
				attributedToPrimary: false,
			});
			expect(result?.inconclusive).toBeFalsy();
			expect(result?.confirmation).toBe("partial");
			expect(result?.unconfirmedServerIds).toEqual(["typos"]);
		});

		it("a race that failed and a wait that lapsed get the end-of-wait sync, which keeps the auxiliary's finding", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
			const rows = captureRows(["lsp_tsserver_sync_confirm"]);
			let lapsed = false;
			const answer = makeSyncResponse({
				semanticDiagnosticsSync: [SYNC_FINDING],
			});
			// The race's request fails; the one after the lapse answers.
			const executeReadOnlyCommand = vi.fn(
				async (command: string, args: unknown[]) => {
					if (!lapsed) throw new Error("tsserver busy");
					return answer(command, args);
				},
			);
			const primary = tsPrimary(
				lapsingWait(
					[],
					() => "deadline-expired",
					() => {
						lapsed = true;
					},
				),
				executeReadOnlyCommand,
			);
			const aux = typosAux([], 40);

			const result = await touchWithAuxiliary(
				primary,
				aux,
				"test-6015-with-aux-end-of-wait",
			);

			expect(rows.map((row) => row.metadata.mode)).toEqual(["end-of-wait"]);
			expect(rows[0]!.metadata.confirmedDiagnosticCount).toBe(1);
			expect(result?.inconclusive).toBeFalsy();
			expect(result?.diags.map((d) => d.message).sort()).toEqual([
				"Type 'string' is not assignable to type 'number'.",
				"aux finding",
			]);
		});

		// #6015 r2 (F1, state-table row F1b): the sync answered the previous
		// edit and cancelled its wait, so tsserver's version-less publish for
		// that edit lands after this touch's didChange and settles this wait
		// first. It is the previous edit's answer, not this one's.
		//
		// r3 (CodeRabbit CMzPm): the publish goes through the real client's
		// store, over the in-process wire, right after this touch's
		// notification, so it advances the per-path stamp past the touch's
		// baseline as tsserver's late publish does. Each edit sends its own
		// bytes.
		const STALE_ERROR = {
			severity: 1 as const,
			message: "the previous edit's error",
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 5 },
			},
		};
		async function lateStalePublish(
			stale: unknown[],
			sync: ReturnType<typeof makeSyncResponse>,
		) {
			vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
			const path = await import("node:path");
			const root = path.resolve("/repo-6015-r3-late");
			const file = path.join(root, "main.ts");
			// The client's initialize handshake runs on the real clock; the
			// touch runs on the fake one, as the rest of this block does.
			vi.useRealTimers();
			const wire = await inProcessClient("typescript", root);
			vi.useFakeTimers();
			const stampBefore = wire.client.getDiagnosticsVersionForPath(file);
			const primary = makeClient({
				executeReadOnlyCommand: sync,
				getDiagnosticsVersionForPath: (filePath: string) =>
					wire.client.getDiagnosticsVersionForPath(filePath),
				getDiagnostics: (filePath: string) =>
					wire.client.getDiagnostics(filePath),
				waitForDiagnostics: (
					...args: Parameters<typeof wire.client.waitForDiagnostics>
				) => wire.client.waitForDiagnostics(...args),
				notify: {
					// The touch's notification, then the previous edit's publish.
					// The wire never saw this document, so it carries no version,
					// as typescript-language-server's never does.
					open: vi.fn(async () => {
						wire.publish(file, stale);
					}),
					announceCreated: vi.fn(),
				},
			});
			return { wire, file, primary, stampBefore };
		}

		it("a dirty edit is not read clean from the previous edit's late empty publish", async () => {
			const sync = makeSyncResponse({
				semanticDiagnosticsSync: [SYNC_FINDING],
			});
			const { wire, file, primary, stampBefore } = await lateStalePublish(
				[],
				sync,
			);

			const result = await touchWithAuxiliary(
				primary,
				typosAux([], 40),
				"test-6015-r2-false-clean",
				file,
				'export const a: number = "s";\n',
			);

			// The previous edit's empty answer reached the store and moved its
			// stamp; the sync was still asked, and its finding is the answer.
			expect(wire.client.getDiagnosticsVersionForPath(file)).toBeGreaterThan(
				stampBefore,
			);
			expect(wire.client.getDiagnostics(file)).toEqual([]);
			expect(sync).toHaveBeenCalled();
			expect(result?.diags.map((d) => d.message).sort()).toEqual([
				"Type 'string' is not assignable to type 'number'.",
				"aux finding",
			]);
			expect(result?.confirmation).toBe("confirmed");
		});

		it("a clean edit does not read the previous edit's error from its late publish", async () => {
			const sync = makeSyncResponse({});
			const { wire, file, primary, stampBefore } = await lateStalePublish(
				[STALE_ERROR],
				sync,
			);

			const result = await touchWithAuxiliary(
				primary,
				typosAux([], 40),
				"test-6015-r2-stale-error",
				file,
				"export const a: number = 1;\n",
			);

			expect(wire.client.getDiagnosticsVersionForPath(file)).toBeGreaterThan(
				stampBefore,
			);
			expect(wire.client.getDiagnostics(file).map((d) => d.message)).toEqual([
				"the previous edit's error",
			]);
			expect(sync).toHaveBeenCalled();
			expect(result?.diags.map((d) => d.message)).toEqual(["aux finding"]);
			expect(result?.confirmation).toBe("confirmed");
		});

		// #6015 r3 (CodeRabbit CMzPW): typescript-language-server leaves the
		// codes in its settings' `diagnostics.ignoredCodes` out of what it
		// publishes, but passes a tsserverRequest reply through unfiltered. The
		// operator sets them through lsp.serverOverrides; the sync answer that
		// replaces the publication must leave them out too, and keep the rest.
		const UNEXCLUDED_FINDING = {
			message: "Cannot find name 'b'.",
			category: "error",
			code: 2304,
			startLocation: { line: 1, offset: 1 },
			endLocation: { line: 1, offset: 2 },
		};
		it.each(["race", "end-of-wait"] as const)(
			"a code the operator excluded in the server's settings stays out of the %s sync answer",
			async (attempt) => {
				process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
				vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
				const path = await import("node:path");
				const settings = { diagnostics: { ignoredCodes: [2322] } };
				vi.useRealTimers();
				const wire = await inProcessClient(
					"typescript",
					path.resolve("/repo-6015-r3-ignored"),
					undefined,
					false,
					undefined,
					undefined,
					settings,
				);
				vi.useFakeTimers();
				let lapsed = false;
				const answer = makeSyncResponse({
					semanticDiagnosticsSync: [SYNC_FINDING, UNEXCLUDED_FINDING],
				});
				// The race's request fails on the end-of-wait case; the one
				// after the lapse answers.
				const sync = vi.fn(async (command: string, args: unknown[]) => {
					if (attempt === "end-of-wait" && !lapsed) {
						throw new Error("tsserver busy");
					}
					return answer(command, args);
				});
				const primary = tsPrimary(
					lapsingWait(
						[],
						() => "deadline-expired",
						() => {
							lapsed = true;
						},
					),
					sync,
				);
				Object.assign(primary, {
					getSentSettings: () => wire.client.getSentSettings?.(),
				});

				const result = await touchWithAuxiliary(
					primary,
					typosAux([], 40),
					"test-6015-r3-ignored-codes",
				);

				// The server was sent the exclusion; the sync answered both codes.
				expect(wire.configurations).toEqual([settings]);
				expect(lapsed).toBe(attempt === "end-of-wait");
				expect(sync).toHaveBeenCalled();
				expect(result?.diags.map((d) => d.code).sort()).toEqual([
					2304,
					undefined,
				]);
				expect(result?.diags.map((d) => d.message).sort()).toEqual([
					"Cannot find name 'b'.",
					"aux finding",
				]);
			},
		);

		// #6015 r2 (CodeRabbit WU): the confirm runs on every default-path TS
		// edit. The mutation channel opened the workspace/applyEdit window for
		// it; the read-only one never does.
		it("the confirm asks through the read-only channel, never the mutation one", async () => {
			const readOnly = makeSyncResponse({});
			const mutation = makeSyncResponse({});
			const primary = tsPrimary(lapsingWait([]), readOnly);
			Object.assign(primary, { executeCommand: mutation });

			const result = await touchWithAuxiliary(
				primary,
				typosAux([], 40),
				"test-6015-r2-read-only",
			);

			expect(readOnly).toHaveBeenCalled();
			expect(mutation).not.toHaveBeenCalled();
			expect(result?.confirmation).toBe("confirmed");
		});

		/** A sync command that answers nothing, ending only as the read-only
		 * channel ends a request: at its timeout (the probe ceiling, 2500 ms,
		 * when none is given) or on its abort. `ends` records each ending. */
		function unansweredSyncCommand(ends: string[], from: () => boolean) {
			return vi.fn(
				(
					_command: string,
					_args: unknown[],
					bound?: { timeoutMs?: number; abortSignal?: AbortSignal },
				) =>
					new Promise<unknown>((resolve, reject) => {
						if (!from()) {
							reject(new Error("tsserver busy"));
							return;
						}
						const timer = setTimeout(() => {
							ends.push("timeout:" + String(bound?.timeoutMs ?? "default"));
							resolve({ executed: false, reason: "timed out" });
						}, bound?.timeoutMs ?? 2_500);
						bound?.abortSignal?.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								ends.push("aborted");
								resolve({ executed: false, reason: "aborted" });
							},
							{ once: true },
						);
					}),
			);
		}

		// #6015 r2 (CodeRabbit WQ): the end-of-wait request ran on a 30 s
		// backstop with no abort, so an Escape after it started waited it out.
		it("an Escape ends the end-of-wait sync request at once", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
			let lapsed = false;
			const ends: string[] = [];
			const primary = tsPrimary(
				lapsingWait(
					[],
					() => "deadline-expired",
					() => {
						lapsed = true;
					},
				),
				unansweredSyncCommand(ends, () => lapsed),
			);
			// The mutation channel never answers either.
			Object.assign(primary, {
				executeCommand: vi.fn(() => new Promise(() => {})),
			});
			createLSPClient.mockImplementation(
				async (options: { serverId: string }) =>
					options.serverId === "typos" ? typosAux([]) : primary,
			);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("typescript"),
				makeServer("typos", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const { spawnAbortScope } =
				await import("../../../clients/safe-spawn.js");
			const controller = new AbortController();
			let settled = false;
			const touch = spawnAbortScope
				.run(controller.signal, () =>
					new LSPService().touchFile(FILE, "export const a = 1;\n", {
						clientScope: "with-auxiliary",
						auxiliaryServerIds: ["typos"],
						collectDiagnostics: true,
						diagnostics: "document",
						source: "test-6015-r2-escape",
					}),
				)
				.finally(() => {
					settled = true;
				});
			// Past the wait's lapse; the end-of-wait request is out.
			await vi.advanceTimersByTimeAsync(1_000);
			expect(settled).toBe(false);

			controller.abort();
			await vi.advanceTimersByTimeAsync(0);

			expect(settled).toBe(true);
			expect(ends).toEqual(["aborted", "aborted", "aborted"]);
			expect((await touch)?.inconclusive).toBe(true);
		});

		// #6015 r2 (CodeRabbit WQ): an Escape while the racing request is out
		// ends it at once; the touch does not hold it to the primary's budget.
		it("an Escape ends the racing sync request at once", async () => {
			const ends: string[] = [];
			const primary = tsPrimary(
				lapsingWait([]),
				unansweredSyncCommand(ends, () => true),
			);
			createLSPClient.mockImplementation(
				async (options: { serverId: string }) =>
					options.serverId === "typos" ? typosAux([], 40) : primary,
			);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("typescript"),
				makeServer("typos", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const { spawnAbortScope } =
				await import("../../../clients/safe-spawn.js");
			const controller = new AbortController();
			const touch = spawnAbortScope.run(controller.signal, () =>
				new LSPService().touchFile(FILE, "export const a = 1;\n", {
					clientScope: "with-auxiliary",
					auxiliaryServerIds: ["typos"],
					collectDiagnostics: true,
					diagnostics: "document",
					source: "test-6015-r2-race-escape",
				}),
			);
			// The racing request is out, nothing has ended.
			await vi.advanceTimersByTimeAsync(100);
			expect(ends).toEqual([]);

			controller.abort();
			await vi.advanceTimersByTimeAsync(0);
			expect(ends).toEqual(["aborted", "aborted", "aborted"]);

			// This double's wait ignores the abort and lapses at its budget; the
			// verdict after an Escape is the r11 cases' to pin.
			await vi.advanceTimersByTimeAsync(5_000);
			await touch;
			expect(ends).toEqual(["aborted", "aborted", "aborted"]);
		});

		// #6015 r2: a request bounded by a budget that has already passed is
		// never sent. #6172 rewrites the bound for a cold-spawn touch: the race
		// runs to the typescript row's measured cold bound, not to the 100 ms
		// push budget.
		it("the racing request of a cold touch is bounded by the cold-spawn bound, not the push budget (#6172)", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
			const coldBoundMs = getStrategy("typescript").coldSpawnSyncConfirmMs!;
			const ends: string[] = [];
			const primary = tsPrimary(
				lapsingWait([]),
				unansweredSyncCommand(ends, () => true),
			);

			const result = await touchWithAuxiliary(
				primary,
				typosAux([], 40),
				"test-6015-r2-cold-bound",
				FILE,
				"export const a: number = 1;\n",
				coldBoundMs + 5_000,
			);

			// The three racing requests cut at the cold bound, then the three
			// end-of-wait requests, on the read-only ceiling (no hook).
			expect(ends).toEqual([
				`timeout:${coldBoundMs}`,
				`timeout:${coldBoundMs}`,
				`timeout:${coldBoundMs}`,
				"timeout:default",
				"timeout:default",
				"timeout:default",
			]);
			expect(result?.inconclusive).toBe(true);
		});

		// #6172, the field symptom (issue #6172: 13 touches, twelve of them within
		// three seconds of a cold spawn): a cold program build answers the sync a
		// little past the 1000 ms push budget. Bounded by the push budget the race
		// was cut there, the push wait lapsed into an `lsp_diagnostics_timeout`
		// row and a degradation count, and the end-of-wait retry confirmed.
		// Here the answer lands at about 1,825 ms, inside the cold bound: the
		// race confirms it and no timeout row is written.
		it("a cold touch whose sync answers past the push budget but inside the cold bound confirms in the race with no timeout row (#6172)", async () => {
			const rows = captureRows([
				"lsp_tsserver_sync_confirm",
				"lsp_diagnostics_timeout",
			]);
			const answersAfterMs = 1_800;
			const syncCommand = vi.fn(
				(_command: string, _args: unknown[], bound?: { timeoutMs?: number }) =>
					new Promise<unknown>((resolve) => {
						const cap = bound?.timeoutMs ?? 2_500;
						if (answersAfterMs <= cap) {
							setTimeout(
								() =>
									resolve({
										executed: true,
										result: { success: true, body: [] },
									}),
								answersAfterMs,
							);
						} else {
							setTimeout(
								() => resolve({ executed: false, reason: "timed out" }),
								cap,
							);
						}
					}),
			);
			const primary = tsPrimary(lapsingWait([]), syncCommand);

			const result = await touchWithAuxiliary(
				primary,
				typosAux([], 40),
				"test-6172-late-sync",
			);

			expect(rows.map((row) => row.phase)).toEqual([
				"lsp_tsserver_sync_confirm",
			]);
			expect(rows[0]!.metadata).toMatchObject({
				serverId: "typescript",
				mode: "race",
				confirmedDiagnosticCount: 0,
				budgetMs: 1000,
				// Answered after the push budget: nothing was saved against it.
				savedVsBudgetMs: 0,
			});
			expect(result?.inconclusive).toBeFalsy();
			expect(result?.confirmation).toBe("confirmed");
		});

		// #6015 r2 (CodeRabbit WQ): the racing request is bounded by the raced
		// primary's own budget. The race no longer lets the push decide while
		// the sync can still answer, so an unbounded request would hold the
		// touch past every budget.
		it("a racing sync request that never answers ends at the hook's deadline, the earlier of it and the cold bound", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
			const ends: string[] = [];
			const primary = tsPrimary(
				lapsingWait([]),
				unansweredSyncCommand(ends, () => true),
			);
			createLSPClient.mockImplementation(
				async (options: { serverId: string }) =>
					options.serverId === "typos" ? typosAux([], 40) : primary,
			);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("typescript"),
				makeServer("typos", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const touch = new LSPService().touchFile(FILE, "export const a = 1;\n", {
				clientScope: "with-auxiliary",
				auxiliaryServerIds: ["typos"],
				collectDiagnostics: true,
				diagnostics: "document",
				hook: "tool_result_edit",
				source: "test-6015-r2-race-bound",
			});
			await vi.advanceTimersByTimeAsync(20_000);
			await touch;

			// #6172: this touch spawns the primary cold, so its race outlasts the
			// 100 ms push budget. The hook's 10 s deadline is earlier than the
			// measured cold bound, so it ends the three racing requests and
			// leaves no time for an end-of-wait one.
			expect(getStrategy("typescript").coldSpawnSyncConfirmMs).toBeGreaterThan(
				10_000,
			);
			expect(ends).toEqual(["timeout:10000", "timeout:10000", "timeout:10000"]);
		});

		// #6015 r3 (CodeRabbit CMzPf): the warm-attach incumbent names no hook,
		// so the end-of-wait requests ran on the 2.5 s read-only ceiling past
		// the moment its IPC reply window closed. Its reply deadline bounds both
		// attempts, alone or beside a later hook deadline. #6172: a cold touch's
		// race now runs to the measured cold bound, so a reply deadline inside
		// it ends the race itself and no end-of-wait request follows.
		it.each([undefined, "tool_result_edit"] as const)(
			"a reply deadline inside the cold bound ends the racing sync requests (hook %s)",
			async (hook) => {
				process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
				const ends: string[] = [];
				const primary = tsPrimary(
					lapsingWait([]),
					unansweredSyncCommand(ends, () => true),
				);
				createLSPClient.mockImplementation(
					async (options: { serverId: string }) =>
						options.serverId === "typos" ? typosAux([], 40) : primary,
				);
				getServersForFileWithConfig.mockReturnValue([
					makeServer("typescript"),
					makeServer("typos", [".ts"], "auxiliary"),
				]);
				const { LSPService } = await import("../../../clients/lsp/index.js");
				const touch = new LSPService().touchFile(
					FILE,
					"export const a = 1;\n",
					{
						clientScope: "with-auxiliary",
						auxiliaryServerIds: ["typos"],
						collectDiagnostics: true,
						diagnostics: "document",
						...(hook && { hook }),
						replyDeadlineAt: Date.now() + 3_000,
						source: "test-6015-r3-reply-deadline",
					},
				);
				await vi.advanceTimersByTimeAsync(20_000);
				await touch;

				expect(ends).toEqual(["timeout:3000", "timeout:3000", "timeout:3000"]);
			},
		);

		// #6015 r3 on the cold bound (#6172): a reply deadline PAST the cold
		// bound leaves the race at the bound, and the end-of-wait requests that
		// follow are cut at what remains of the reply window, not at the 2.5 s
		// read-only ceiling.
		it("a reply deadline past the cold bound still ends the end-of-wait requests", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
			const coldBoundMs = getStrategy("typescript").coldSpawnSyncConfirmMs!;
			const replyWindowMs = coldBoundMs + 1_800;
			const ends: string[] = [];
			const primary = tsPrimary(
				lapsingWait([]),
				unansweredSyncCommand(ends, () => true),
			);
			createLSPClient.mockImplementation(
				async (options: { serverId: string }) =>
					options.serverId === "typos" ? typosAux([], 40) : primary,
			);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("typescript"),
				makeServer("typos", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const touch = new LSPService().touchFile(FILE, "export const a = 1;\n", {
				clientScope: "with-auxiliary",
				auxiliaryServerIds: ["typos"],
				collectDiagnostics: true,
				diagnostics: "document",
				replyDeadlineAt: Date.now() + replyWindowMs,
				source: "test-6172-reply-past-bound",
			});
			await vi.advanceTimersByTimeAsync(replyWindowMs + 5_000);
			await touch;

			expect(ends).toEqual([
				`timeout:${coldBoundMs}`,
				`timeout:${coldBoundMs}`,
				`timeout:${coldBoundMs}`,
				"timeout:1800",
				"timeout:1800",
				"timeout:1800",
			]);
		});

		// #6015 r4 (CodeRabbit CR10, PRRT_kwDORt8rec7CQTm0): both reply-deadline
		// rows above set 3 s, so no row could tell a racing branch that ignores
		// the reply deadline from one that honors it. Here the reply deadline
		// (75 ms) is earlier than the primary's 100 ms budget. Each racing request
		// is cut at the reply deadline. The expired deadline then sends no
		// end-of-wait request.
		it("a reply deadline earlier than the primary's budget ends the racing sync there", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
			const ends: string[] = [];
			const primary = tsPrimary(
				lapsingWait([]),
				unansweredSyncCommand(ends, () => true),
			);
			createLSPClient.mockImplementation(
				async (options: { serverId: string }) =>
					options.serverId === "typos" ? typosAux([], 40) : primary,
			);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("typescript"),
				makeServer("typos", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const touch = new LSPService().touchFile(FILE, "export const a = 1;\n", {
				clientScope: "with-auxiliary",
				auxiliaryServerIds: ["typos"],
				collectDiagnostics: true,
				diagnostics: "document",
				replyDeadlineAt: Date.now() + 75,
				source: "test-6015-r4-reply-earlier-than-primary",
			});
			await vi.advanceTimersByTimeAsync(20_000);
			await touch;

			// All three racing requests end at the reply deadline, 75 ms after
			// the touch. No request follows it.
			expect(ends).toEqual(["timeout:75", "timeout:75", "timeout:75"]);
		});

		// #6015 r2 (CodeRabbit WK): the end-of-wait retry merged again after its
		// sync await and re-read each auxiliary's cache, while the auxiliary's
		// coverage was frozen before it. A scanner publishing in that window
		// put its finding into a touch that names it uncovered.
		it("an auxiliary that publishes during the end-of-wait sync stays out of the result", async () => {
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "100";
			let lapsed = false;
			let auxPublished = false;
			const answer = makeSyncResponse({});
			const primary = tsPrimary(
				lapsingWait(
					[],
					() => "deadline-expired",
					() => {
						lapsed = true;
					},
				),
				vi.fn(async (command: string, args: unknown[]) => {
					if (!lapsed) throw new Error("tsserver busy");
					auxPublished = true;
					return answer(command, args);
				}),
			);
			// Lapses at its own budget; its finding appears only once the
			// end-of-wait request is out.
			const aux = typosAux([]);
			Object.assign(aux, {
				getDiagnostics: vi.fn(() => (auxPublished ? [AUX_FINDING] : [])),
			});

			const result = await touchWithAuxiliary(
				primary,
				aux,
				"test-6015-r2-aux-snapshot",
			);

			expect(auxPublished).toBe(true);
			expect(result?.inconclusive).toBeFalsy();
			expect(result?.unconfirmedServerIds).toEqual(["typos"]);
			expect(result?.diags).toEqual([]);
		});

		afterEach(() => {
			vi.useRealTimers();
		});
	});
});

// #5895 r9 (Greptile PRRT_kwDORt8rec7AG94w, state-table rows 5 and 6): a
// primary whose client dies while the touch waits on it never answered. Round
// 7 settled that wait "cancelled", the race loser's value, and the touch read
// it as harmless: an empty result came back `confirmation: "confirmed"` and
// erased the findings the last touch stored. Before #5895 the same crash ran
// the wait to its deadline ("deadline-expired"): inconclusive, findings kept.
// The client, its wait and its death handlers are the real ones
// (`inProcessClient`); the touch is the service's real touchFile.
describe("#5895 r9: a primary whose client dies is an unanswered primary", () => {
	const ROOT = "/repo-5895-r9";
	const FINDING = {
		severity: 1,
		message: "Type 'number' is not assignable to type 'string'.",
		range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
	};

	beforeEach(async () => {
		vi.resetModules();
		vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	/** Touch 1 stores a finding; touch 2's client dies `when` its wait arms. */
	async function touchThroughDeath(when: "mid-wait" | "before-arm") {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("typescript", root);
		let touches = 0;
		// The real method, called with exactly what touchFile passes; the
		// server publishes the finding on touch 1 and dies on touch 2.
		const client = new Proxy(wire.client, {
			get(target, property, receiver) {
				if (property !== "waitForDiagnostics") {
					return Reflect.get(target, property, receiver);
				}
				return (...args: Parameters<typeof target.waitForDiagnostics>) => {
					touches++;
					if (touches === 1) {
						const wait = target.waitForDiagnostics(...args);
						wire.publish(file, [FINDING]);
						return wait;
					}
					if (when === "before-arm") wire.crash();
					const wait = target.waitForDiagnostics(...args);
					wire.crash();
					return wait;
				};
			},
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const { getRecentLoggedPhases } =
			await import("../../../clients/latency-logger.js");
		const service = new LSPService();
		const touch = (content: string) =>
			service.touchFile(file, content, {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5895-r9-death",
			});
		const first = await touch("const x: string = 1;\n");
		// The prior answer: confirmed, with its finding stored.
		expect(first?.confirmation).toBe("confirmed");
		expect(service.getLastKnownDiagnostics(file)).toHaveLength(1);
		const second = await touch("const x: string = 2;\n");
		return {
			second,
			kept: service.getLastKnownDiagnostics(file),
			timeoutRecords: getDegradationSummary().filter(
				(group) => group.kind === "lsp-diagnostics-timeout",
			),
			timeoutRows: getRecentLoggedPhases().filter(
				(row) => row.phase === "lsp_diagnostics_timeout",
			),
		};
	}

	it("a crash mid-wait keeps the prior finding and never confirms clean", async () => {
		const { second, kept, timeoutRecords, timeoutRows } =
			await touchThroughDeath("mid-wait");
		expect(second?.confirmation).toBeUndefined();
		expect(second?.inconclusive).toBe(true);
		expect(kept?.map((d) => d.message)).toEqual([FINDING.message]);
		// Nothing timed out: the death writes no timeout record.
		expect(timeoutRecords).toEqual([]);
		expect(timeoutRows).toEqual([]);
	});

	it("a wait armed on a client that already died is unanswered too", async () => {
		const { second, kept, timeoutRecords, timeoutRows } =
			await touchThroughDeath("before-arm");
		expect(second?.confirmation).toBeUndefined();
		expect(second?.inconclusive).toBe(true);
		expect(kept?.map((d) => d.message)).toEqual([FINDING.message]);
		expect(timeoutRecords).toEqual([]);
		expect(timeoutRows).toEqual([]);
	});

	// The other half of "nothing timed out": a death beside a real lapse. The
	// lapsed server owns the timeout record; the dead one, unanswered all the
	// same, writes none.
	it("a lapse beside a death charges the timeout to the lapsed server only", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("typescript", root);
		const dying = new Proxy(wire.client, {
			get(target, property, receiver) {
				if (property !== "waitForDiagnostics") {
					return Reflect.get(target, property, receiver);
				}
				return (...args: Parameters<typeof target.waitForDiagnostics>) => {
					const wait = target.waitForDiagnostics(...args);
					wire.crash();
					return wait;
				};
			},
		});
		const lapsing = makeClient({
			serverId: "lapsing-lang",
			waitForDiagnostics: vi.fn().mockResolvedValue("deadline-expired"),
		});
		createLSPClient.mockImplementation(async (options: { serverId: string }) =>
			options.serverId === "typescript" ? dying : lapsing,
		);
		getServersForFileWithConfig.mockReturnValue([
			makeServer("typescript"),
			makeServer("lapsing-lang"),
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const service = new LSPService();
		const result = await service.touchFile(file, "const x = 1;\n", {
			clientScope: "all",
			diagnostics: "document",
			collectDiagnostics: true,
			source: "test-5895-r9-death-beside-lapse",
		});
		expect(result?.inconclusive).toBe(true);
		expect(result?.inconclusiveServerIds).toEqual(
			expect.arrayContaining(["typescript", "lapsing-lang"]),
		);
		const charged = getDegradationSummary()
			.filter((group) => group.kind === "lsp-diagnostics-timeout")
			.flatMap((group) => group.latestReasons.map((entry) => entry.subject));
		expect(charged).toEqual(["lapsing-lang"]);
	});
});

describe("#5895 r10: a custom primary that dies on first contact", () => {
	const ROOT = "/repo-5895-r10";
	const FINDING = {
		severity: 1,
		message: "dexter: unused binding",
		range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
	};

	beforeEach(async () => {
		vi.resetModules();
		vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	// CodeRabbit AKf0K: generation 1 of a custom push-only server publishes a
	// finding and dies. Its replacement is a fresh first contact (the registry
	// re-arms the latch) and dies before it publishes. Read as "completed",
	// that death latched the server diagnostics-unsupported, which takes it out
	// of the verdict: the touch came back conclusive on an empty merge and
	// erased the stored finding.
	it("keeps the prior finding and never latches the server unsupported", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const generations = [
			await inProcessClient("dexter", root),
			await inProcessClient("dexter", root),
			await inProcessClient("dexter", root),
		];
		let spawned = 0;
		const clients = generations.map(
			(wire, index) =>
				new Proxy(wire.client, {
					get(target, property, receiver) {
						if (property !== "waitForDiagnostics") {
							return Reflect.get(target, property, receiver);
						}
						return (...args: Parameters<typeof target.waitForDiagnostics>) => {
							const wait = target.waitForDiagnostics(...args);
							// Generation 2 dies mid-wait; 1 and 3 answer.
							if (index === 1) wire.crash();
							else wire.publish(file, [FINDING]);
							return wait;
						};
					},
				}),
		);
		createLSPClient.mockImplementation(async () => clients[spawned++]);
		getServersForFileWithConfig.mockReturnValue([
			{ ...makeServer("dexter"), custom: true },
		]);
		// The registry's crash breaker reads uptime and cooldown from the
		// wall clock; it moves only between touches, never during one.
		const realNow = Date.now.bind(Date);
		let offset = 0;
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const touch = (content: string) =>
			service.touchFile(file, content, {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5895-r10-first-contact-death",
			});
		const kept = () =>
			service.getLastKnownDiagnostics(file)?.map((d) => d.message);

		const first = await touch("let x = 1;\n");
		expect(first?.confirmation).toBe("confirmed");
		expect(kept()).toEqual([FINDING.message]);
		// Generation 1 served past the early-exit threshold, so its death
		// respawns at once.
		offset += 61_000;
		generations[0].crash();

		const second = await touch("let x = 2;\n");
		expect(spawned).toBe(2);
		expect(second?.diagnosticsUnsupportedServerIds).toBeUndefined();
		expect(second?.confirmation).toBeUndefined();
		expect(second?.inconclusive).toBe(true);
		expect(kept()).toEqual([FINDING.message]);

		// Generation 2 died young: the next touch finds it in its cooldown.
		offset += 1_000;
		const third = await touch("let x = 3;\n");
		expect(spawned).toBe(2);
		expect(third?.confirmation).toBeUndefined();
		expect(kept()).toEqual([FINDING.message]);

		// Past the cooldown the replacement is a fresh first contact and answers.
		offset += 61_000;
		const fourth = await touch("let x = 4;\n");
		expect(spawned).toBe(3);
		expect(fourth?.diagnosticsUnsupportedServerIds).toBeUndefined();
		expect(fourth?.confirmation).toBe("confirmed");
		expect(kept()).toEqual([FINDING.message]);
	});

	// Invariant 2 of the r10 state table: a touch that shares the first-contact
	// probe (another file, same server) gets the same reading as the touch
	// that started it. Without its own mark it saw no lapse at all and
	// confirmed an empty merge.
	it("a touch sharing the dead probe reads it as the touch that started it", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const files = [path.join(root, "a.ts"), path.join(root, "b.ts")];
		const generations = [
			await inProcessClient("dexter", root),
			await inProcessClient("dexter", root),
		];
		let spawned = 0;
		let replacementWaits = 0;
		/** Touch B's capability reads on the replacement, once it sent b.ts. */
		let readsAfterSend = 0;
		const clients = generations.map(
			(wire, index) =>
				new Proxy(wire.client, {
					get(target, property, receiver) {
						// Touch B reads the replacement's diagnostics support twice
						// after it sends b.ts: for its capability snapshot, then in
						// the first-contact check, in the same synchronous step that
						// joins touch A's probe. The server dies right after that
						// step; `replacementWaits` below proves B joined.
						if (
							index === 1 &&
							property === "getWorkspaceDiagnosticsSupport" &&
							wire.sent(files[1]!) &&
							++readsAfterSend === 2
						) {
							queueMicrotask(() => wire.crash());
						}
						if (property !== "waitForDiagnostics") {
							return Reflect.get(target, property, receiver);
						}
						return (...args: Parameters<typeof target.waitForDiagnostics>) => {
							const wait = target.waitForDiagnostics(...args);
							if (index === 0) wire.publish(args[0], [FINDING]);
							else replacementWaits++;
							return wait;
						};
					},
				}),
		);
		createLSPClient.mockImplementation(async () => clients[spawned++]);
		getServersForFileWithConfig.mockReturnValue([
			{ ...makeServer("dexter"), custom: true },
		]);
		const realNow = Date.now.bind(Date);
		let offset = 0;
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const service = new LSPService();
		const touch = (file: string, content: string) =>
			service.touchFile(file, content, {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5895-r10-shared-probe",
			});
		const kept = (file: string) =>
			service.getLastKnownDiagnostics(file)?.map((d) => d.message);

		for (const file of files) {
			expect((await touch(file, "let x = 1;\n"))?.confirmation).toBe(
				"confirmed",
			);
		}
		offset += 61_000;
		generations[0].crash();

		// Touch A spawns the replacement and starts its first-contact probe;
		// touch B joins that probe, and the server dies (the proxy above).
		const first = touch(files[0], "let x = 2;\n");
		await waitFor(
			() => replacementWaits,
			(waits) => waits === 1,
		);
		const results = await Promise.all([first, touch(files[1], "let x = 2;\n")]);

		// B never armed a wait of its own: it read A's probe.
		expect(replacementWaits).toBe(1);
		for (const [index, result] of results.entries()) {
			expect(result?.diagnosticsUnsupportedServerIds).toBeUndefined();
			expect(result?.confirmation).toBeUndefined();
			expect(result?.inconclusive).toBe(true);
			expect(kept(files[index]!)).toEqual([FINDING.message]);
		}
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "lsp-diagnostics-timeout",
			),
		).toEqual([]);
	});
});

describe("#5895 r10: a caller abort ends the push wait", () => {
	const ROOT = "/repo-5895-r10-abort";
	const FINDING = {
		severity: 1,
		message: "dexter: unused binding",
		range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
	};

	beforeEach(async () => {
		vi.resetModules();
		vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
		// A thirty-day wait budget, clamped to the 24.8-day timer ceiling: the
		// abort is the only exit this wait has inside the case's timeout.
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "2592000000");
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	// CodeRabbit AKf0J. The production chain: a tool call runs in a
	// `spawnAbortScope` (index.ts, #5097) and the turn publishes its signal
	// with `setAmbientAbortSignal`; touchFile and the client read either
	// through `getAmbientAbortSignal()`. Before r10 the pull phase honoured it
	// and the push wait did not: an Escape left the touch on its deadline.
	it("settles aborted, reads unanswered and keeps the prior finding", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root);
		const controller = new AbortController();
		const outcomes: (PushWaitOutcome | void)[] = [];
		let touches = 0;
		const client = new Proxy(wire.client, {
			get(target, property, receiver) {
				if (property !== "waitForDiagnostics") {
					return Reflect.get(target, property, receiver);
				}
				return (...args: Parameters<typeof target.waitForDiagnostics>) => {
					touches++;
					const wait = target.waitForDiagnostics(...args).then((outcome) => {
						outcomes.push(outcome);
						return outcome;
					});
					// Touch 1 is answered; the caller of touch 2 presses Escape
					// while its wait is armed.
					if (touches === 1) wire.publish(file, [FINDING]);
					else controller.abort();
					return wait;
				};
			},
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { spawnAbortScope } = await import("../../../clients/safe-spawn.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const service = new LSPService();
		const touch = (content: string) =>
			service.touchFile(file, content, {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5895-r10-caller-abort",
			});
		expect((await touch("let x = 1;\n"))?.confirmation).toBe("confirmed");

		const second = await spawnAbortScope.run(controller.signal, () =>
			touch("let x = 2;\n"),
		);
		expect(outcomes).toEqual(["answered", "aborted"]);
		expect(second?.confirmation).toBeUndefined();
		expect(second?.inconclusive).toBe(true);
		expect(
			service.getLastKnownDiagnostics(file)?.map((d) => d.message),
		).toEqual([FINDING.message]);
		// An Escape is no lapse: no timeout record.
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "lsp-diagnostics-timeout",
			),
		).toEqual([]);
		// Both of the wait's listeners left the client's emitter.
		expect(wire.emitter.listenerCount("diagnostics")).toBe(0);
		expect(wire.emitter.listenerCount("pending-receipt-dropped")).toBe(0);
	});
});

describe("#5895 r11: the end-of-wait sync fallback after an unanswered wait", () => {
	const ROOT = "/repo-5895-r11";
	const FINDING = {
		severity: 1,
		message: "Type 'number' is not assignable to type 'string'.",
		range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
	};
	const EXECUTE = "workspace/executeCommand";

	beforeEach(async () => {
		vi.resetModules();
		vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "2592000000");
		// The server answers the racing confirm with null (no confirm): the push
		// decides.
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	/** A classic TypeScript primary-only touch (the #707 sync-eligible path):
	 * touch 1 is answered with a finding; touch 2's wait ends by `end`. */
	async function touchTypeScript(
		end: "abort" | "abort-slot-cleared" | "death",
	) {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("typescript", root, {
			textDocumentSync: 1,
			executeCommandProvider: { commands: ["typescript.tsserverRequest"] },
		});
		const controller = new AbortController();
		const outcomes: (PushWaitOutcome | void)[] = [];
		const executed: unknown[] = [];
		let touches = 0;
		const client = new Proxy(wire.client, {
			get(target, property, receiver) {
				if (property === "executeReadOnlyCommand") {
					return async (
						...args: Parameters<typeof target.executeReadOnlyCommand>
					) => {
						const result = await target.executeReadOnlyCommand(...args);
						executed.push(result);
						return result;
					};
				}
				if (property !== "waitForDiagnostics") {
					return Reflect.get(target, property, receiver);
				}
				return (...args: Parameters<typeof target.waitForDiagnostics>) => {
					touches++;
					const wait = target.waitForDiagnostics(...args).then((outcome) => {
						outcomes.push(outcome);
						return outcome;
					});
					if (touches === 1) wire.publish(file, [FINDING]);
					else if (end === "abort") controller.abort();
					else if (end === "abort-slot-cleared") {
						controller.abort();
						// The tool_result hook's `finally`: the Escape resolved and the
						// ambient slot is cleared before the touch reaches its gates.
						setAmbientAbortSignal(undefined);
					} else wire.crash();
					return wait;
				};
			},
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { spawnAbortScope, setAmbientAbortSignal } =
			await import("../../../clients/safe-spawn.js");
		const service = new LSPService();
		const touch = (content: string) =>
			service.touchFile(file, content, {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5895-r11-sync-fallback",
			});
		expect((await touch("const x: string = 1;\n"))?.confirmation).toBe(
			"confirmed",
		);
		// Only the second touch's requests are read: the first one's racing
		// confirm asked once its wait settled, and the null answer left the
		// push to decide.
		executed.length = 0;
		const requestsBefore = wire.requests.length;
		let second: Awaited<ReturnType<typeof touch>>;
		if (end === "abort-slot-cleared") {
			setAmbientAbortSignal(controller.signal);
			try {
				second = await touch("const x: string = 2;\n");
			} finally {
				setAmbientAbortSignal(undefined);
			}
		} else {
			second = await spawnAbortScope.run(controller.signal, () =>
				touch("const x: string = 2;\n"),
			);
		}
		return {
			second,
			outcomes,
			executed,
			requests: wire.requests.slice(requestsBefore),
			kept: service.getLastKnownDiagnostics(file)?.map((d) => d.message),
		};
	}

	// Greptile ALH-f, invariant 3: after the caller's Escape no new wait of
	// any kind starts on the touch. Before r11 the fallback's sync request ran
	// on its own 30 s budget with no abort signal, so an Escape bought a
	// second wait.
	it("an Escape starts no sync request", async () => {
		const { second, outcomes, executed, requests, kept } =
			await touchTypeScript("abort");
		expect(outcomes).toEqual(["answered", "aborted"]);
		expect(executed).toEqual([]);
		expect(requests).not.toContain(EXECUTE);
		expect(second?.confirmation).toBeUndefined();
		expect(second?.inconclusive).toBe(true);
		expect(kept).toEqual([FINDING.message]);
	});

	// CodeRabbit AMXYW (r12): the tool_result hook clears the ambient slot in
	// its `finally` once the Escape resolves, so a gate that read the slot
	// after the push wait saw undefined for a caller that did abort and bought
	// the fallback's second wait. The touch's own captured signal decides.
	it("an Escape starts no sync request after the ambient slot is cleared", async () => {
		const { second, outcomes, executed, requests, kept } =
			await touchTypeScript("abort-slot-cleared");
		expect(outcomes).toEqual(["answered", "aborted"]);
		expect(executed).toEqual([]);
		expect(requests).not.toContain(EXECUTE);
		expect(second?.confirmation).toBeUndefined();
		expect(second?.inconclusive).toBe(true);
		expect(kept).toEqual([FINDING.message]);
	});

	// State-table row 3, pinned as it stands: after a death the racing
	// confirm and the fallback still ask (two sync requests each), the dead
	// client refuses each at once with no request on the wire, and the touch
	// stays unanswered with its finding kept.
	it("after a death the fallback asks the dead client, which refuses at once", async () => {
		const { second, outcomes, executed, requests, kept } =
			await touchTypeScript("death");
		expect(outcomes).toEqual(["answered", "client-died"]);
		// The semantic, the syntactic and the suggestion request, each refused
		// twice.
		const refused = { executed: false, reason: "lsp client not alive" };
		expect(executed).toEqual(Array(6).fill(refused));
		expect(requests).not.toContain(EXECUTE);
		expect(second?.confirmation).toBeUndefined();
		expect(second?.inconclusive).toBe(true);
		expect(kept).toEqual([FINDING.message]);
	});

	// The other gate after the wait (invariant 3's census): a silent-on-clean
	// server's silence is its clean answer only when it ran through its
	// budget. One cut short by an Escape answered nothing, and a server with
	// no request method to ping with reads alive from process state alone.
	async function touchSilentClean(clearSlot: boolean) {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "notes.md");
		const wire = await inProcessClient("marksman", root);
		const controller = new AbortController();
		let touches = 0;
		const client = new Proxy(wire.client, {
			get(target, property, receiver) {
				if (property !== "waitForDiagnostics") {
					return Reflect.get(target, property, receiver);
				}
				return (...args: Parameters<typeof target.waitForDiagnostics>) => {
					touches++;
					const wait = target.waitForDiagnostics(...args);
					if (touches === 1) wire.publish(file, [FINDING]);
					else {
						controller.abort();
						// CodeRabbit AMXYW: the hook clears the slot once Escape resolves.
						if (clearSlot) setAmbientAbortSignal(undefined);
					}
					return wait;
				};
			},
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([
			makeServer("marksman", [".md"]),
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { spawnAbortScope, setAmbientAbortSignal } =
			await import("../../../clients/safe-spawn.js");
		const service = new LSPService();
		const touch = (content: string) =>
			service.touchFile(file, content, {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5895-r11-silent-clean",
			});
		expect((await touch("[a](missing.md)\n"))?.confirmation).toBe("confirmed");
		let second: Awaited<ReturnType<typeof touch>>;
		if (clearSlot) {
			setAmbientAbortSignal(controller.signal);
			try {
				second = await touch("[b](missing.md)\n");
			} finally {
				setAmbientAbortSignal(undefined);
			}
		} else {
			second = await spawnAbortScope.run(controller.signal, () =>
				touch("[b](missing.md)\n"),
			);
		}
		expect(second?.confirmation).toBeUndefined();
		expect(second?.inconclusive).toBe(true);
		expect(
			service.getLastKnownDiagnostics(file)?.map((d) => d.message),
		).toEqual([FINDING.message]);
	}

	it("an Escape never certifies a silent-on-clean server's silence as clean", async () => {
		await touchSilentClean(false);
	});

	// CodeRabbit AMXYW (r12): the same gate with the ambient slot already
	// cleared by the tool_result hook's `finally` when the ping runs.
	it("a cleared ambient slot still never certifies the silence as clean", async () => {
		await touchSilentClean(true);
	});

	// The aggregate gate (`clientScope: "all"`) pings the primary that has
	// stored nothing for the path, so the first touch is the aborted one. Its
	// ping read the cleared slot the same way (CodeRabbit AMXYW, r12).
	it("a cleared ambient slot never certifies an all-scope silence as clean", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "fresh.md");
		const wire = await inProcessClient("marksman", root);
		const controller = new AbortController();
		const client = new Proxy(wire.client, {
			get(target, property, receiver) {
				if (property !== "waitForDiagnostics") {
					return Reflect.get(target, property, receiver);
				}
				return (...args: Parameters<typeof target.waitForDiagnostics>) => {
					const wait = target.waitForDiagnostics(...args);
					controller.abort();
					setAmbientAbortSignal(undefined);
					return wait;
				};
			},
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([
			makeServer("marksman", [".md"]),
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { setAmbientAbortSignal } =
			await import("../../../clients/safe-spawn.js");
		const service = new LSPService();
		setAmbientAbortSignal(controller.signal);
		let touched: Awaited<ReturnType<typeof service.touchFile>>;
		try {
			touched = await service.touchFile(file, "[a](missing.md)\n", {
				clientScope: "all",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5895-r12-all-scope",
			});
		} finally {
			setAmbientAbortSignal(undefined);
		}
		expect(touched?.confirmation).toBeUndefined();
		expect(touched?.inconclusive).toBe(true);
	});

	// The budget rows (the #5097 gate in touchFile) decide with `lapsed` and the
	// abort state. The r12 handback named that gate as the same defect shape left
	// behind: it read the ambient slot after the tool_result hook cleared it, so
	// an aborted wait was charged a timeout it never had. A lone aborted server
	// never reaches the rows (its wait settles "aborted", not "deadline-expired"),
	// so a second server whose wait genuinely lapsed makes `lapsed` true.
	it("an aborted touch whose ambient slot is cleared writes no timeout record", async () => {
		const path = await import("node:path");
		const { setAmbientAbortSignal } =
			await import("../../../clients/safe-spawn.js");
		const root = path.resolve(ROOT);
		const file = path.join(root, "fresh.md");
		const wire = await inProcessClient("marksman", root);
		const controller = new AbortController();
		const aborting = new Proxy(wire.client, {
			get(target, property, receiver) {
				if (property !== "waitForDiagnostics") {
					return Reflect.get(target, property, receiver);
				}
				return (...args: Parameters<typeof target.waitForDiagnostics>) => {
					const wait = target.waitForDiagnostics(...args);
					controller.abort();
					// The tool_result hook's `finally`: the slot is cleared before the
					// budget rows run.
					setAmbientAbortSignal(undefined);
					return wait;
				};
			},
		});
		const lapsing = makeClient({
			serverId: "lapsing-md",
			waitForDiagnostics: vi.fn().mockResolvedValue("deadline-expired"),
		});
		createLSPClient.mockImplementation(async (options: { serverId: string }) =>
			options.serverId === "marksman" ? aborting : lapsing,
		);
		getServersForFileWithConfig.mockReturnValue([
			makeServer("marksman", [".md"]),
			makeServer("lapsing-md", [".md"]),
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const service = new LSPService();
		setAmbientAbortSignal(controller.signal);
		let touched: Awaited<ReturnType<typeof service.touchFile>>;
		try {
			touched = await service.touchFile(file, "[a](missing.md)\n", {
				clientScope: "all",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5895-r12b-budget-row",
			});
		} finally {
			setAmbientAbortSignal(undefined);
		}
		expect(touched?.inconclusive).toBe(true);
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "lsp-diagnostics-timeout",
			),
		).toEqual([]);
		// #5911 (CodeRabbit, a26c6f9d2): the phase row rides the same gate as the
		// ledger count; a phase emitted outside it would charge the abort too.
		const { getRecentLoggedPhases } =
			await import("../../../clients/latency-logger.js");
		expect(
			getRecentLoggedPhases().filter(
				(row) => row.phase === "lsp_diagnostics_timeout",
			),
		).toEqual([]);
	});
});

// #5911: the state table's rows a26c6f9d2 left open. Each case drives the
// real client under touchFile with a thirty-day wait budget (clamped to the
// 24.8-day timer ceiling), so a wait the row forgets to release keeps a
// referenced timer and a listener on the client's own emitter.
describe("#5911: a touch that settles leaves no wait armed", () => {
	const ROOT = "/repo-5911";
	const STATUS = "server-status-changed";
	const PULL_CAPABILITIES = {
		textDocumentSync: 1,
		diagnosticProvider: { interFileDependencies: false },
	};

	let stopFastClock: () => void;
	beforeEach(() => {
		stopFastClock = startFastClock();
		onTestFinished(stopFastClock);
	});

	beforeEach(async () => {
		vi.resetModules();
		vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "2592000000");
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});

	afterEach(async () => {
		(await import("../../../clients/safe-spawn.js")).setAmbientAbortSignal(
			undefined,
		);
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	/** The wire's client with `waitForDiagnostics` wrapped: `before` runs
	 * ahead of the real call, `after` right after it (the wait is armed). */
	function wrapWait(
		wire: Awaited<ReturnType<typeof inProcessClient>>,
		hooks: {
			before?: (args: unknown[]) => void;
			after?: (args: unknown[]) => void;
		},
		outcomes: (PushWaitOutcome | void)[],
	) {
		return new Proxy(wire.client, {
			get(target, property, receiver) {
				if (property !== "waitForDiagnostics") {
					return Reflect.get(target, property, receiver);
				}
				return (...args: Parameters<typeof target.waitForDiagnostics>) => {
					hooks.before?.(args);
					const wait = target.waitForDiagnostics(...args).then((outcome) => {
						outcomes.push(outcome);
						return outcome;
					});
					hooks.after?.(args);
					return wait;
				};
			},
		});
	}

	/** #5911 r2 (F6, CodeRabbit VcXR): the timers a wait arms while it is
	 * being called (a loading pull server's readiness budget timer), and the
	 * ones of them nothing cleared. `start` and `stop` bracket the call. */
	function trackArmedTimers(delayMs?: number) {
		const clear = vi.spyOn(globalThis, "clearTimeout");
		let arm: {
			mock: { results: { value: unknown }[]; calls: unknown[][] };
			mockRestore(): void;
		};
		const armed: unknown[] = [];
		return {
			armed,
			start: () => {
				arm = vi.spyOn(globalThis, "setTimeout");
			},
			stop: () => {
				armed.push(
					...arm.mock.results
						.filter(
							(_, i) =>
								delayMs === undefined || arm.mock.calls[i]?.[1] === delayMs,
						)
						.map((result) => result.value),
				);
				arm.mockRestore();
			},
			uncleared: () =>
				armed.filter(
					(timer) => !clear.mock.calls.some(([handle]) => handle === timer),
				),
		};
	}

	// #5911 remainder P1-P5: only the last live sharer may retire a probe.
	it.each([
		"creator-escape",
		"both-escape",
		"hook-cut",
		"death",
		"answer",
	] as const)("shared probe lifetime: %s (#5911 P1-P5)", async (end) => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const latency = await import("../../../clients/latency-logger.js");
		await latency.flushLatencyLog();
		const { readNdjsonRows } = await import("../../support/ndjson-rows.js");
		const initial = readNdjsonRows<{ phase?: string }>(
			latency.getLatencyLogPath(),
		).rows.length;
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const files = [path.join(root, "a.ts"), path.join(root, "b.ts")];
		let published: ((serverId: string) => void) | undefined;
		const wire = await inProcessClient(
			"dexter",
			root,
			undefined,
			false,
			(serverId) => published?.(serverId),
		);
		const outcomes: (PushWaitOutcome | void)[] = [];
		const timers = trackArmedTimers(2_147_483_647);
		createLSPClient.mockImplementation(
			async (options: {
				onDiagnosticsPublished?: (serverId: string) => void;
			}) => {
				published = options.onDiagnosticsPublished;
				return wrapWait(wire, {}, outcomes);
			},
		);
		getServersForFileWithConfig.mockReturnValue([
			{ ...makeServer("dexter"), custom: true },
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { spawnAbortScope } = await import("../../../clients/safe-spawn.js");
		const service = new LSPService();
		const controllers = [new AbortController(), new AbortController()];
		const touch = (i: number) =>
			spawnAbortScope.run(controllers[i]!.signal, () =>
				service.touchFile(files[i]!, "let x = 1;\n", {
					clientScope: "primary",
					diagnostics: "document",
					collectDiagnostics: true,
					source: "test-5911-shared-lifetime",
					...(end === "hook-cut" && { hook: "agent_end" as const }),
				}),
			);
		// These reads observe admission through touchFile, not a shaped probe.
		const probes = (
			service as unknown as {
				answerWaits: { latches: { probes: Map<string, unknown> } };
			}
		).answerWaits.latches.probes;
		timers.start();
		const first = touch(0);
		await waitFor(
			() => wire.emitter.listenerCount("diagnostics"),
			(n) => n > 0,
		);
		const second = touch(1);
		await waitFor(() => wire.sent(files[1]!), Boolean);
		// Barrier: B's first-contact capability read joins the map in this turn.
		await new Promise<void>((resolve) => setImmediate(resolve));
		timers.stop();
		expect(probes.size).toBe(1);
		expect(timers.armed).toHaveLength(2);
		if (end === "creator-escape" || end === "both-escape") {
			controllers[0]!.abort();
			await first;
			if (end === "both-escape") controllers[1]!.abort();
			else {
				expect(outcomes).toEqual([]);
				wire.publish(files[0]!, []);
				wire.publish(files[1]!, []);
			}
		} else if (end === "death") wire.crash();
		else if (end === "answer") {
			wire.publish(files[0]!, []);
			wire.publish(files[1]!, []);
		}
		const results = await Promise.all([first, second]);
		if (end === "creator-escape" || end === "answer") {
			expect(outcomes).toEqual(["answered"]);
			expect(results[1]?.confirmation).toBe("confirmed");
			// P5: later callers keep ordinary diagnostics behavior.
			const later = service.touchFile(files[1]!, "let x = 2;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
			});
			await waitFor(
				() => outcomes.length + wire.emitter.listenerCount("diagnostics"),
				(n) => n > 1,
			);
			wire.publish(files[1]!, []);
			expect((await later)?.confirmation).toBe("confirmed");
		} else {
			expect(outcomes).toEqual([end === "death" ? "client-died" : "aborted"]);
			expect(results.every((r) => r?.inconclusive)).toBe(true);
		}
		expect(probes.size).toBe(0);
		expect(wire.emitter.listenerCount("diagnostics")).toBe(0);
		expect(timers.uncleared()).toEqual([]);
		expect(await timeoutRecords()).toEqual({ ledger: [], rows: [] });
		await latency.flushLatencyLog();
		const readback = readNdjsonRows<{
			phase?: string;
			metadata?: { outcome?: string };
		}>(latency.getLatencyLogPath());
		expect(readback.skipped).toBe(0);
		expect(
			readback.rows
				.slice(initial)
				.filter((row) => row.phase === "lsp_first_contact_probe_end")
				.map((row) => row.metadata?.outcome),
		).toEqual(
			end === "answer" || end === "creator-escape"
				? ["answered"]
				: [end === "death" ? "client-died" : "aborted"],
		);
		await service.shutdown();
	});

	// #5940 E1/E2 (F9, CodeRabbit BVlQu; F3 before it): a probe whose wait
	// rejected ended in an error, not a lapse. It writes its errored end record
	// and leaves the touch inconclusive, with no timeout row or ledger count;
	// the touch-level clause read every errored probe as a lapse. A probe that
	// reaches its deadline is the control: it ends deadline-expired and latches
	// the server unsupported, and writes no timeout row either.
	it.each(["rejects", "reaches its deadline"] as const)(
		"a shared probe that %s records its own end (#5940 E1/E2)",
		async (end) => {
			vi.stubEnv("PI_LENS_TEST_MODE", "0");
			// A 15 ms budget puts a rejection inside the last 20 ms, where the
			// clock alone reads a lapse.
			vi.stubEnv(
				"PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS",
				end === "rejects" ? "15" : "60",
			);
			const latency = await import("../../../clients/latency-logger.js");
			await latency.flushLatencyLog();
			const { readNdjsonRows } = await import("../../support/ndjson-rows.js");
			const initial = readNdjsonRows(latency.getLatencyLogPath()).rows.length;
			const path = await import("node:path");
			const root = path.resolve(ROOT);
			const file = path.join(root, "main.ts");
			const wire = await inProcessClient("dexter", root);
			const client =
				end === "rejects"
					? new Proxy(wire.client, {
							get(target, property, receiver) {
								return property === "waitForDiagnostics"
									? () => Promise.reject(new Error("probe wait rejected"))
									: Reflect.get(target, property, receiver);
							},
						})
					: wire.client;
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([
				{ ...makeServer("dexter"), custom: true },
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const result = await service.touchFile(file, "let x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5940-probe-end",
			});
			await latency.flushLatencyLog();
			const readback = readNdjsonRows<{
				phase?: string;
				metadata?: { outcome?: string };
			}>(latency.getLatencyLogPath());
			expect(readback.skipped).toBe(0);
			expect(
				readback.rows
					.slice(initial)
					.filter((row) => row.phase === "lsp_first_contact_probe_end")
					.map((row) => row.metadata?.outcome),
			).toEqual([end === "rejects" ? "errored" : "deadline-expired"]);
			if (end === "rejects") {
				expect(result?.inconclusive).toBe(true);
				expect(await timeoutRecords()).toEqual({ ledger: [], rows: [] });
			} else {
				// Silence through the whole first contact latches the server
				// unsupported: the latch is its record, never a timeout row.
				const { getDegradationSummary } =
					await import("../../../clients/degradation-ledger.js");
				expect(
					getDegradationSummary()
						.filter((group) => group.kind === "lsp-diagnostics-unsupported")
						.flatMap((group) => group.latestReasons.map((r) => r.subject)),
				).toEqual(["dexter"]);
				expect(result?.inconclusive).not.toBe(true);
				expect(await timeoutRecords()).toEqual({ ledger: [], rows: [] });
			}
			await service.shutdown();
		},
	);

	// #5940 A1 (F6, CodeRabbit BVlQz): the shared first-contact probe says
	// whether the server publishes at all, never whether a sharer's own file is
	// clean. The probe answered for the creator's file, and a sharer whose file
	// had no publication confirmed it clean with no evidence. It now keeps
	// waiting for its own file within its own budget. A2 (a sharer whose file
	// was published) is the `answer` case of the lifetime test above.
	// #5940 F12: neither touch captured a signal, and another hook's Escaped
	// signal sits in the ambient slot when the sharer's own wait arms. The
	// wait read that slot, settled aborted at once and left the sharer
	// inconclusive with its file's finding unread.
	it.each([
		"publishes later",
		"publishes later past another hook's Escape",
		"stays silent",
		"own wait rejects",
		"is cut by its hook",
	] as const)(
		"a sharer whose file is unpublished when the probe answers keeps its own wait (%s, #5940 A1)",
		async (sharerFile) => {
			stopFastClock();
			// A cut sharer's own budget outlives its hook's 1000 ms.
			const budgetMs = sharerFile === "is cut by its hook" ? 5000 : 1000;
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", String(budgetMs));
			const path = await import("node:path");
			const root = path.resolve(ROOT);
			const files = [path.join(root, "a.ts"), path.join(root, "b.ts")];
			let published: ((serverId: string) => void) | undefined;
			const wire = await inProcessClient(
				"dexter",
				root,
				undefined,
				false,
				(serverId) => published?.(serverId),
			);
			const { setAmbientAbortSignal } =
				await import("../../../clients/safe-spawn.js");
			let waitCalls = 0;
			const waitBudgets: unknown[] = [];
			createLSPClient.mockImplementation(
				async (options: {
					onDiagnosticsPublished?: (serverId: string) => void;
				}) => {
					published = options.onDiagnosticsPublished;
					const counted = wrapWait(
						wire,
						{
							before: (args) => {
								waitCalls++;
								waitBudgets.push(args[1]);
								if (
									waitCalls === 2 &&
									sharerFile === "publishes later past another hook's Escape"
								) {
									setAmbientAbortSignal(AbortSignal.abort());
								}
							},
						},
						[],
					);
					if (sharerFile !== "own wait rejects") return counted;
					// The sharer's own wait (the second call) rejects.
					return new Proxy(counted, {
						get(target, property, receiver) {
							const value = Reflect.get(target, property, receiver);
							return property === "waitForDiagnostics"
								? (...args: unknown[]) => {
										const wait = (value as (...a: unknown[]) => unknown)(
											...args,
										);
										return waitCalls === 2
											? Promise.reject(new Error("own wait rejected"))
											: wait;
									}
								: value;
						},
					});
				},
			);
			getServersForFileWithConfig.mockReturnValue([
				{ ...makeServer("dexter"), custom: true },
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const touch = (i: number) =>
				service.touchFile(files[i]!, "let x = 1;\n", {
					clientScope: "primary",
					diagnostics: "document",
					collectDiagnostics: true,
					source: "test-5940-a1",
					...(i === 1 &&
						sharerFile === "is cut by its hook" && {
							hook: "agent_end" as const,
						}),
				});
			const probes = (
				service as unknown as {
					answerWaits: { latches: { probes: Map<string, unknown> } };
				}
			).answerWaits.latches.probes;
			const first = touch(0);
			await waitFor(
				() => wire.emitter.listenerCount("diagnostics"),
				(n) => n > 0,
			);
			let sharerSettled = false;
			const second = touch(1).finally(() => {
				sharerSettled = true;
			});
			await waitFor(() => wire.sent(files[1]!), Boolean);
			await new Promise<void>((resolve) => setImmediate(resolve));
			// One probe, armed once, read by both touches.
			expect(probes.size).toBe(1);
			expect(waitCalls).toBe(1);
			wire.publish(files[0]!, []);
			expect((await first)?.confirmation).toBe("confirmed");
			await waitFor(() => sharerSettled || waitCalls === 2, Boolean);
			// The sharer armed its own wait instead of settling on the probe, on
			// what is left of its own budget.
			expect(waitCalls).toBe(2);
			expect(waitBudgets[1]).toBeGreaterThan(0);
			expect(waitBudgets[1]).toBeLessThan(budgetMs);
			if (sharerFile !== "own wait rejects") expect(sharerSettled).toBe(false);
			if (sharerFile.startsWith("publishes later")) {
				wire.publish(files[1]!, [
					{
						severity: 1,
						message: "a1 finding",
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 3 },
						},
					},
				]);
				const result = await second;
				expect(result?.confirmation).toBe("confirmed");
				expect(result?.diags.map((d) => d.message)).toEqual(["a1 finding"]);
			} else {
				const result = await second;
				expect(result?.confirmation).not.toBe("confirmed");
				expect(result?.inconclusive).toBe(true);
				// The sharer's own wait lapsed: that is a real timeout. A rejected
				// one is an error and a cut one ended early: neither writes one.
				expect((await timeoutRecords()).rows).toEqual(
					sharerFile === "stays silent" ? [["dexter"]] : [],
				);
			}
			expect(wire.emitter.listenerCount("diagnostics")).toBe(0);
			await service.shutdown();
		},
	);

	// #5940 F18 (CodeRabbit BtTwV): the server published only a third file
	// while the shared probe ran. At the probe's deadline the latch declined
	// (the server publishes), yet the probe still ended "silent", so the
	// sharer skipped its own wait and confirmed its file clean with no
	// publication for it. A declined latch now answers for the server, and
	// each reader runs its own per-file check (round 3 rule 1).
	it("a sharer stays unconfirmed when only a third file publishes during the probe (#5940 F18)", async () => {
		stopFastClock();
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "1500");
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const files = ["a.ts", "b.ts", "c.ts"].map((f) => path.join(root, f));
		let published: ((serverId: string) => void) | undefined;
		const wire = await inProcessClient(
			"dexter",
			root,
			undefined,
			false,
			(serverId) => published?.(serverId),
		);
		createLSPClient.mockImplementation(
			async (options: {
				onDiagnosticsPublished?: (serverId: string) => void;
			}) => {
				published = options.onDiagnosticsPublished;
				return wire.client;
			},
		);
		getServersForFileWithConfig.mockReturnValue([
			{ ...makeServer("dexter"), custom: true },
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const service = new LSPService();
		const touch = (i: number) =>
			service.touchFile(files[i]!, "let x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5940-f18",
			});
		const startedAt = Date.now();
		const first = touch(0);
		await waitFor(
			() => wire.emitter.listenerCount("diagnostics"),
			(n) => n > 0,
		);
		// The sharer joins once the probe has run a fifth of its budget, so its
		// own clock has not lapsed when the probe ends: only evidence can make
		// it inconclusive.
		await waitFor(
			() => Date.now() - startedAt,
			(ms) => ms >= 300,
		);
		const second = touch(1);
		await waitFor(() => wire.sent(files[1]!), Boolean);
		await new Promise<void>((resolve) => setImmediate(resolve));
		wire.publish(files[2]!, []);
		const [creator, sharer] = await Promise.all([first, second]);
		expect(sharer?.confirmation).not.toBe("confirmed");
		expect(sharer?.inconclusive).toBe(true);
		expect(sharer?.inconclusiveReason).toBe("diagnostics-wait");
		// The creator had no publication for its file either.
		expect(creator?.confirmation).not.toBe("confirmed");
		expect(creator?.inconclusive).toBe(true);
		expect(creator?.inconclusiveReason).toBe("diagnostics-wait");
		// Each touch's own file lapsed in its own budget: a real timeout each.
		expect((await timeoutRecords()).rows).toEqual([["dexter"], ["dexter"]]);
		// The server publishes, so nothing latches it unsupported.
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "lsp-diagnostics-unsupported",
			),
		).toEqual([]);
		expect(wire.emitter.listenerCount("diagnostics")).toBe(0);
		await service.shutdown();
	});

	// #5940 F16 (CodeRabbit BtTwE): a custom push-only server reported a failed
	// workspace load and published nothing. Its first-contact probe latched it
	// diagnostics-unsupported, so the touch named it unsupported instead of
	// server-load-failed and the next touch skipped its wait. A load failure
	// measured nothing about publishing, so the probe latches nothing.
	it("a custom server whose load failed is not latched unsupported by its first contact (#5940 F16)", async () => {
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "300");
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root);
		createLSPClient.mockResolvedValue(wire.client);
		getServersForFileWithConfig.mockReturnValue([
			{ ...makeServer("dexter"), custom: true },
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const service = new LSPService();
		await service.getClientsForFile(file);
		wire.status(true, "error");
		await waitFor(
			() => wire.client.readinessBlock?.()?.reason,
			(reason) => reason === "server-load-failed",
		);
		const result = await service.touchFile(file, "let x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			source: "test-5940-f16",
		});
		expect(result?.inconclusive).toBe(true);
		expect(result?.inconclusiveReason).toBe("server-load-failed");
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "lsp-diagnostics-unsupported",
			),
		).toEqual([]);
		await service.shutdown();
	});

	// #5940 P1 (F10, CodeRabbit BVlQE): a spawn for a second root re-arms first
	// contact for the server id while the first root's probe still runs. The
	// superseded probe reached its deadline and latched the server id
	// unsupported, so the new process's touches skipped their waits until it
	// published. It now ends with its own record, its touch reads it
	// unmeasured, and it latches nothing.
	it("a superseded first-contact probe latches nothing at its deadline (#5940 P1)", async () => {
		// The server must answer inside 300 ms: 30 real ms on the fast clock.
		stopFastClock();
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "300");
		const latency = await import("../../../clients/latency-logger.js");
		await latency.flushLatencyLog();
		const { readNdjsonRows } = await import("../../support/ndjson-rows.js");
		const initial = readNdjsonRows(latency.getLatencyLogPath()).rows.length;
		const path = await import("node:path");
		const roots = [path.resolve(ROOT, "one"), path.resolve(ROOT, "two")];
		const files = roots.map((root) => path.join(root, "main.ts"));
		let published: ((serverId: string) => void) | undefined;
		// One at a time: each finds its client's emitter by the constructor's call.
		const wires: Awaited<ReturnType<typeof inProcessClient>>[] = [];
		for (const root of roots) {
			wires.push(
				await inProcessClient("dexter", root, undefined, false, (serverId) =>
					published?.(serverId),
				),
			);
		}
		createLSPClient.mockImplementation(
			async (options: {
				root: string;
				onDiagnosticsPublished?: (serverId: string) => void;
			}) => {
				published = options.onDiagnosticsPublished;
				return wires[roots.indexOf(options.root)]!.client;
			},
		);
		getServersForFileWithConfig.mockReturnValue([
			{
				...makeServer("dexter"),
				custom: true,
				root: async (file: string) => path.dirname(file),
			},
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const service = new LSPService();
		const touch = (i: number) =>
			service.touchFile(files[i]!, "let x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5940-p1",
			});
		const first = touch(0);
		await waitFor(
			() => wires[0]!.emitter.listenerCount("diagnostics"),
			(n) => n > 0,
		);
		// The second root's spawn (a warm-up's, here) re-arms first contact.
		await service.getClientsForFile(files[1]!);
		// The superseded probe reaches its deadline with its touch still on it.
		const firstResult = await first;
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "lsp-diagnostics-unsupported",
			),
		).toEqual([]);
		expect(firstResult?.inconclusive).toBe(true);
		// The new process gets its own first contact, and its answer counts.
		const second = touch(1);
		await waitFor(
			() => wires[1]!.emitter.listenerCount("diagnostics"),
			(n) => n > 0,
		);
		wires[1]!.publish(files[1]!, []);
		expect((await second)?.confirmation).toBe("confirmed");
		await latency.flushLatencyLog();
		const readback = readNdjsonRows<{
			phase?: string;
			metadata?: { outcome?: string };
		}>(latency.getLatencyLogPath());
		expect(
			readback.rows
				.slice(initial)
				.filter((row) => row.phase === "lsp_first_contact_probe_end")
				.map((row) => row.metadata?.outcome),
		).toEqual(["deadline-expired", "answered"]);
		await service.shutdown();
	});

	// #5940 R1/R2 (F7, CodeRabbit BVlP-): a loading server turns ready, and the
	// caller's Escape lands while its first pull is on the wire (R1) or while
	// the loop sleeps before it asks again (R2). The loop read the cancelled
	// pull as the post-readiness "unavailable" it retries, and slept and asked
	// again, sending nothing, until the deadline.
	it.each(["first pull in flight", "retry sleep"] as const)(
		"an Escape after readiness stops the readiness retry loop (%s)",
		async (when) => {
			stopFastClock();
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "3000");
			const path = await import("node:path");
			const root = path.resolve(ROOT);
			const file = path.join(root, "main.ts");
			const wire = await inProcessClient(
				"dexter",
				root,
				PULL_CAPABILITIES,
				when === "first pull in flight",
			);
			const controller = new AbortController();
			const outcomes: (PushWaitOutcome | void)[] = [];
			createLSPClient.mockResolvedValue(wrapWait(wire, {}, outcomes));
			getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const { spawnAbortScope } =
				await import("../../../clients/safe-spawn.js");
			const service = new LSPService();
			await service.getClientsForFile(file);
			wire.status(false);
			await waitFor(
				() => wire.client.readinessBlock?.(),
				(block) => block?.reason === "server-loading",
			);
			const pulls = () =>
				wire.requests.filter((method) => method === "textDocument/diagnostic")
					.length;
			const pullsBefore = pulls();
			const timers = vi.spyOn(globalThis, "setTimeout");
			const retrySleeps = () =>
				timers.mock.calls.filter(([, ms]) => ms === 250).length;
			const touching = spawnAbortScope.run(controller.signal, () =>
				service.touchFile(file, "let x = 1;\n", {
					clientScope: "primary",
					diagnostics: "document",
					collectDiagnostics: true,
					source: "test-5940-readiness-retry-escape",
				}),
			);
			// The wait is parked on the server's readiness.
			await waitFor(
				() => wire.emitter.listenerCount(STATUS),
				(n) => n > 0,
			);
			wire.status(true);
			await waitFor(pulls, (n) => n > pullsBefore);
			if (when === "retry sleep") await waitFor(retrySleeps, (n) => n > 0);
			const sleepsAtEscape = retrySleeps();
			controller.abort();
			await touching;
			await waitFor(
				() => outcomes.length,
				(n) => n === 1,
				{ timeoutMs: 5_000 },
			);
			const sleepsAfterEscape = retrySleeps() - sleepsAtEscape;
			timers.mockRestore();
			expect(outcomes).toEqual(["aborted"]);
			// No sleep starts after the Escape: R1 exits at once, R2 when the
			// sleep already running ends.
			expect(sleepsAfterEscape).toBe(0);
			expect(pulls() - pullsBefore).toBe(1);
			await service.shutdown();
		},
	);

	// #5940 S1 (F8, CodeRabbit BVlPx): a touch that captured no abort signal
	// waits without one. Another hook's call set the ambient slot and was
	// Escaped while the wait sat on a loading server's readiness, or in the
	// sleep before it asks a just-ready server again; the next pull read that
	// slot, sent nothing, and the wait settled deadline-expired with the
	// server's answer never asked for. S2 (the touch's own captured Escape) is
	// the readiness-wait Escape case above.
	it.each(["readiness wait", "retry sleep"] as const)(
		"a touch with no captured signal ignores another hook's Escape in a %s (#5940 S1)",
		async (where) => {
			stopFastClock();
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "1500");
			const path = await import("node:path");
			const root = path.resolve(ROOT);
			const file = path.join(root, "main.ts");
			const report = {
				kind: "full",
				items: [
					{
						severity: 1,
						message: "s1 finding",
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 3 },
						},
					},
				],
			};
			// In a retry sleep, the first pull after readiness is unanswered and
			// the retry finds the finding.
			const wire = await inProcessClient(
				"dexter",
				root,
				PULL_CAPABILITIES,
				false,
				undefined,
				(n) => (where === "retry sleep" && n === 1 ? null : report),
			);
			const { setAmbientAbortSignal } =
				await import("../../../clients/safe-spawn.js");
			const outcomes: (PushWaitOutcome | void)[] = [];
			createLSPClient.mockResolvedValue(wrapWait(wire, {}, outcomes));
			getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			await service.getClientsForFile(file);
			wire.status(false);
			await waitFor(
				() => wire.client.readinessBlock?.(),
				(block) => block?.reason === "server-loading",
			);
			const timers = vi.spyOn(globalThis, "setTimeout");
			const touching = service.touchFile(file, "let x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5940-no-captured-signal",
			});
			await waitFor(
				() => wire.emitter.listenerCount(STATUS),
				(n) => n > 0,
			);
			if (where === "retry sleep") {
				wire.status(true);
				await waitFor(
					() => timers.mock.calls.filter(([, ms]) => ms === 250).length,
					(n) => n > 0,
				);
			}
			timers.mockRestore();
			const other = new AbortController();
			setAmbientAbortSignal(other.signal);
			other.abort();
			if (where === "readiness wait") wire.status(true);
			const touched = await touching;
			expect(outcomes).toEqual(["answered"]);
			expect(touched?.diags.map((d) => d.message)).toEqual(["s1 finding"]);
			await service.shutdown();
		},
	);

	// #5940 F12: a touch that captured no signal waits without one, however
	// late another hook's Escape reaches the ambient slot. The touch read the
	// slot at entry and found nothing; another hook's call set it to an
	// Escaped signal before the wait armed (across the touch's awaits on the
	// client and the notify). The wait read that slot at arm, sent no pull and
	// settled aborted, so the server's finding was never asked for.
	it("a touch with no captured signal ignores another hook's Escape before the wait arms (#5940 F12)", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient(
			"dexter",
			root,
			PULL_CAPABILITIES,
			false,
			undefined,
			() => ({
				kind: "full",
				items: [
					{
						severity: 1,
						message: "f12 finding",
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 3 },
						},
					},
				],
			}),
		);
		const { setAmbientAbortSignal } =
			await import("../../../clients/safe-spawn.js");
		const outcomes: (PushWaitOutcome | void)[] = [];
		createLSPClient.mockResolvedValue(
			wrapWait(
				wire,
				{ before: () => setAmbientAbortSignal(AbortSignal.abort()) },
				outcomes,
			),
		);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const touched = await service.touchFile(file, "let x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			source: "test-5940-f12",
		});
		expect(outcomes).toEqual(["answered"]);
		expect(wire.requests).toContain("textDocument/diagnostic");
		expect(touched?.diags.map((d) => d.message)).toEqual(["f12 finding"]);
		await service.shutdown();
	});

	// #5940 F13: the same sequence on a debounced push-only touch. A write's
	// post-write touch (collecting nothing) sent the bytes; the dispatch touch
	// of the same bytes skips its notify and took the wait's historical
	// two-argument call, which still read the ambient slot at arm: another
	// hook's Escape ended it aborted and the server's finding went unread.
	it("a debounced touch with no captured signal ignores another hook's Escape before the wait arms (#5940 F13)", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root);
		const { setAmbientAbortSignal } =
			await import("../../../clients/safe-spawn.js");
		const { workspaceFileCreatedAtFor } =
			await import("../../../clients/lsp/workspace-diagnostics-session.js");
		const outcomes: (PushWaitOutcome | void)[] = [];
		let dispatchTouch = false;
		createLSPClient.mockResolvedValue(
			wrapWait(
				wire,
				{
					before: () => {
						if (dispatchTouch) setAmbientAbortSignal(AbortSignal.abort());
					},
					// Earlier touches read clean; the dispatch touch gets the finding.
					after: () =>
						wire.publish(
							file,
							dispatchTouch
								? [
										{
											severity: 1,
											message: "f13 finding",
											range: {
												start: { line: 0, character: 0 },
												end: { line: 0, character: 3 },
											},
										},
									]
								: [],
						),
				},
				outcomes,
			),
		);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const touch = (content: string, collectDiagnostics: boolean) =>
			service.touchFile(file, content, {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics,
				source: "test-5940-f13",
			});
		// The file is new to the server: its Created notice lands after the
		// open, and a creation re-pushes a debounced touch (#4320). The edit
		// below comes after it, as a write to an existing file does.
		await touch("let x = 1;\n", false);
		const createdAt = await waitFor(
			() =>
				workspaceFileCreatedAtFor(
					() => true,
					() => true,
				),
			(at) => at > 0,
		);
		// The edit lands strictly after the creation, as the gate compares.
		await waitFor(
			() => Date.now(),
			(now) => now > createdAt,
		);
		await touch("let x = 2;\n", false);
		outcomes.length = 0;
		dispatchTouch = true;
		const touched = await touch("let x = 2;\n", true);
		expect(outcomes).toEqual(["answered"]);
		expect(touched?.diags.map((d) => d.message)).toEqual(["f13 finding"]);
		await service.shutdown();
	});

	// #5911 E1/E2: the hook clears its slot while the pull is on the wire.
	it.each([false, true])(
		"in-flight pull uses captured Escape (cleared before arm: %s)",
		async (beforeArm) => {
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "400");
			const path = await import("node:path");
			const root = path.resolve(ROOT);
			const file = path.join(root, "main.ts");
			const wire = await inProcessClient(
				"dexter",
				root,
				PULL_CAPABILITIES,
				true,
			);
			const { setAmbientAbortSignal } =
				await import("../../../clients/safe-spawn.js");
			const controller = new AbortController();
			const outcomes: (PushWaitOutcome | void)[] = [];
			createLSPClient.mockResolvedValue(
				wrapWait(
					wire,
					{
						before: () => {
							if (beforeArm) setAmbientAbortSignal(undefined);
						},
					},
					outcomes,
				),
			);
			getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			await service.getClientsForFile(file);
			setAmbientAbortSignal(controller.signal);
			const touch = service.touchFile(file, "let x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
			});
			await waitFor(
				() => wire.requests.includes("textDocument/diagnostic"),
				Boolean,
			);
			setAmbientAbortSignal(undefined);
			controller.abort();
			await touch;
			expect(outcomes).toEqual(["aborted"]);
			const { getRecentLoggedPhases } =
				await import("../../../clients/latency-logger.js");
			expect(
				getRecentLoggedPhases().filter(
					(row) => row.phase === "lsp_pull_diagnostic_timeout",
				),
			).toEqual([]);
			expect(await timeoutRecords()).toEqual({ ledger: [], rows: [] });
			await service.shutdown();
		},
	);

	// #5911 L1/L2: load failure is an end cause, not a diagnostics lapse.
	it.each([
		["push", "error"],
		["push", "ok"],
		["pull", "error"],
		["pull", "ok"],
	])(
		"timeout accounting in %s mode after workspace health %s",
		async (mode, health) => {
			vi.stubEnv("PI_LENS_TEST_MODE", "0");
			const latency = await import("../../../clients/latency-logger.js");
			await latency.flushLatencyLog();
			const { readNdjsonRows } = await import("../../support/ndjson-rows.js");
			const initial = readNdjsonRows(latency.getLatencyLogPath()).rows.length;
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "15");
			const path = await import("node:path");
			const root = path.resolve(ROOT);
			const file = path.join(root, "main.ts");
			const wire = await inProcessClient(
				"dexter",
				root,
				mode === "pull" ? PULL_CAPABILITIES : { textDocumentSync: 1 },
				health === "ok",
			);
			createLSPClient.mockResolvedValue(wire.client);
			getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			await service.getClientsForFile(file);
			wire.status(true, health);
			if (health === "error")
				await waitFor(
					() => wire.client.readinessBlock?.()?.reason,
					(r) => r === "server-load-failed",
				);
			const touched = await service.touchFile(file, "let x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
			});
			expect(touched?.inconclusive).toBe(true);
			if (health === "error") {
				expect(touched?.inconclusiveReason).toBe("server-load-failed");
				expect(await timeoutRecords()).toEqual({ ledger: [], rows: [] });
			} else expect((await timeoutRecords()).rows).toEqual([["dexter"]]);
			if (health === "error")
				await service.touchFile(file, "let x = 2;\n", {
					clientScope: "primary",
					diagnostics: "document",
					collectDiagnostics: true,
				});
			await latency.flushLatencyLog();
			const readback = readNdjsonRows<{
				phase?: string;
				metadata?: { loadFailed?: boolean };
			}>(latency.getLatencyLogPath());
			expect(readback.skipped).toBe(0);
			const gates = readback.rows
				.slice(initial)
				.filter((row) => row.phase === "lsp_server_loading_gated");
			expect(gates).toHaveLength(health === "error" ? 1 : 0);
			if (health === "error") expect(gates[0]?.metadata?.loadFailed).toBe(true);
			await service.shutdown();
		},
	);

	// Row 6b (CodeRabbit, a26c6f9d2 "a diagnostic wait can ignore an aborted
	// touch"). An Escape during client acquisition or the notify write resolves
	// the tool_result hook, whose `finally` clears the ambient slot; the touch
	// runs on and reaches its wait. The wait read that cleared slot and armed
	// its whole deadline.
	it("an Escape the hook cleared before the arm settles the wait aborted at once", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root);
		const { setAmbientAbortSignal } =
			await import("../../../clients/safe-spawn.js");
		const controller = new AbortController();
		const outcomes: (PushWaitOutcome | void)[] = [];
		const client = wrapWait(
			wire,
			{
				before: () => {
					controller.abort();
					setAmbientAbortSignal(undefined);
				},
			},
			outcomes,
		);
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		setAmbientAbortSignal(controller.signal);
		const touch = service.touchFile(file, "let x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			source: "test-5911-abort-before-arm",
		});
		await waitFor(
			() => outcomes,
			(seen) => seen.length === 1,
			{ timeoutMs: 2_000 },
		);
		expect(outcomes).toEqual(["aborted"]);
		expect((await touch)?.inconclusive).toBe(true);
		expect(wire.emitter.listenerCount("diagnostics")).toBe(0);
		expect(wire.emitter.listenerCount("pending-receipt-dropped")).toBe(0);
	});

	// Row 6b on a pull server that is still loading: the readiness wait is
	// the first wait the touch arms, and the caller had already aborted.
	it("an Escape the hook cleared before a loading server's readiness wait arms none", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root, PULL_CAPABILITIES);
		const { setAmbientAbortSignal } =
			await import("../../../clients/safe-spawn.js");
		const controller = new AbortController();
		const outcomes: (PushWaitOutcome | void)[] = [];
		const client = wrapWait(
			wire,
			{
				before: () => {
					controller.abort();
					setAmbientAbortSignal(undefined);
				},
			},
			outcomes,
		);
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await service.getClientsForFile(file);
		wire.status(false);
		await waitFor(
			() => wire.client.readinessBlock?.(),
			(block) => block?.reason === "server-loading",
		);
		setAmbientAbortSignal(controller.signal);
		const touched = await service.touchFile(file, "let x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			source: "test-5911-abort-before-readiness",
		});
		expect(outcomes).toHaveLength(1);
		expect(touched?.inconclusive).toBe(true);
		expect(wire.emitter.listenerCount(STATUS)).toBe(0);
	});

	// Row 6a (H15 of the #5895 r11 verify). A pull server still loading holds
	// the wait in `waitForQuiescence`; the Escape released the caller through
	// `untilAborted`, and the readiness timer and status listener stayed until
	// the next status notice or the budget.
	it("an Escape during a loading server's readiness wait leaves no status listener", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root, PULL_CAPABILITIES);
		const controller = new AbortController();
		const outcomes: (PushWaitOutcome | void)[] = [];
		const timers = trackArmedTimers();
		const client = wrapWait(
			wire,
			{
				before: timers.start,
				after: () => {
					timers.stop();
					// The wait is parked on the server's readiness.
					expect(wire.emitter.listenerCount(STATUS)).toBe(1);
					controller.abort();
				},
			},
			outcomes,
		);
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { spawnAbortScope } = await import("../../../clients/safe-spawn.js");
		const service = new LSPService();
		await service.getClientsForFile(file);
		wire.status(false);
		await waitFor(
			() => wire.client.readinessBlock?.(),
			(block) => block?.reason === "server-loading",
		);
		const touched = await spawnAbortScope.run(controller.signal, () =>
			service.touchFile(file, "let x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				source: "test-5911-abort-readiness",
			}),
		);
		expect(outcomes).toEqual(["aborted"]);
		expect(touched?.inconclusive).toBe(true);
		expect(wire.emitter.listenerCount(STATUS)).toBe(0);
		// F6: the readiness budget timer went with it.
		expect(timers.armed.length).toBeGreaterThan(0);
		expect(timers.uncleared()).toEqual([]);
	});

	// Row 4b (CodeRabbit, a26c6f9d2 "auxiliary pull waits outlive the grace
	// cutoff"). The grace cut aborts the aux's race cancel, which reached only
	// the push phase: a pull aux still loading kept its readiness wait.
	it("an aux cut off by the grace while its server loads leaves no status listener", async () => {
		vi.stubEnv("PI_LENS_AUX_GRACE_MS", "50");
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const auxWire = await inProcessClient(
			"opengrep-aux",
			root,
			PULL_CAPABILITIES,
		);
		const auxOutcomes: (PushWaitOutcome | void)[] = [];
		let auxArmed = false;
		const timers = trackArmedTimers();
		const aux = wrapWait(
			auxWire,
			{
				before: timers.start,
				after: () => {
					timers.stop();
					auxArmed = auxWire.emitter.listenerCount(STATUS) === 1;
				},
			},
			auxOutcomes,
		);
		// The primary answers at once (an empty publication), so its settle
		// starts the grace.
		const primaryWire = await inProcessClient("typescript", root);
		const primary = wrapWait(
			primaryWire,
			{ after: () => primaryWire.publish(file, []) },
			[],
		);
		createLSPClient.mockImplementation(async (options: { serverId: string }) =>
			options.serverId === "opengrep-aux" ? aux : primary,
		);
		getServersForFileWithConfig.mockReturnValue([
			makeServer("typescript"),
			makeServer("opengrep-aux", [".ts"], "auxiliary"),
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		// Warm both, so the touch inherits them and the 50 ms grace is the cut.
		await service.getClientsForFile(file);
		auxWire.status(false);
		await waitFor(
			() => auxWire.client.readinessBlock?.(),
			(block) => block?.reason === "server-loading",
		);
		await service.touchFile(file, "const x = 1;\n", {
			clientScope: "with-auxiliary",
			auxiliaryServerIds: ["opengrep-aux"],
			collectDiagnostics: true,
			diagnostics: "document",
			source: "test-5911-aux-pull-cut",
		});
		expect(auxArmed).toBe(true);
		expect(auxOutcomes).toEqual(["cancelled"]);
		expect(auxWire.emitter.listenerCount(STATUS)).toBe(0);
		// F6: the readiness budget timer went with it.
		expect(timers.armed.length).toBeGreaterThan(0);
		expect(timers.uncleared()).toEqual([]);
	});

	// Row 5a (CodeRabbit, a26c6f9d2 "a dead primary can write a timeout row").
	// A death inside the last 20 ms of the budget made the elapsed-time clause
	// read a lapse: the ledger loop skipped the dead server, but the phase row
	// was still written for a touch where nothing timed out. A 15 ms budget
	// puts the whole wait inside those 20 ms, so the crash right after the arm
	// is such a death without a timer in the test.
	it("a death inside the last 20 ms of the budget writes no timeout row", async () => {
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "15");
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root);
		const outcomes: (PushWaitOutcome | void)[] = [];
		const client = wrapWait(
			wire,
			{
				after: () => wire.crash(),
			},
			outcomes,
		);
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const { getRecentLoggedPhases } =
			await import("../../../clients/latency-logger.js");
		const service = new LSPService();
		const touched = await service.touchFile(file, "let x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			source: "test-5911-death-at-deadline",
		});
		expect(outcomes).toEqual(["client-died"]);
		expect(touched?.inconclusive).toBe(true);
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "lsp-diagnostics-timeout",
			),
		).toEqual([]);
		expect(
			getRecentLoggedPhases().filter(
				(row) => row.phase === "lsp_diagnostics_timeout",
			),
		).toEqual([]);
	});

	/** No `lsp-diagnostics-timeout` ledger count and no timeout phase row. */
	async function timeoutRecords() {
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const { getRecentLoggedPhases } =
			await import("../../../clients/latency-logger.js");
		return {
			ledger: getDegradationSummary()
				.filter((group) => group.kind === "lsp-diagnostics-timeout")
				.flatMap((group) => group.latestReasons.map((entry) => entry.subject)),
			rows: getRecentLoggedPhases()
				.filter((row) => row.phase === "lsp_diagnostics_timeout")
				.map((row) => row.metadata?.unansweredServerIds),
		};
	}

	// Row P2b (round 2, FINDINGS_5914 F2, CodeRabbit VcXE). A pull primary
	// still loading holds the wait in the readiness wait; its client dies. The
	// readiness wait answered false and the pull phase turned that into
	// "deadline-expired", so the dead server was charged a timeout.
	it("a death during a loading server's readiness wait settles client-died and writes no timeout row", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root, PULL_CAPABILITIES);
		const outcomes: (PushWaitOutcome | void)[] = [];
		const client = wrapWait(wire, { after: () => wire.crash() }, outcomes);
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await service.getClientsForFile(file);
		wire.status(false);
		await waitFor(
			() => wire.client.readinessBlock?.(),
			(block) => block?.reason === "server-loading",
		);
		const touched = await service.touchFile(file, "let x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			source: "test-5911-r2-death-readiness",
		});
		expect(outcomes).toEqual(["client-died"]);
		expect(touched?.inconclusive).toBe(true);
		expect(await timeoutRecords()).toEqual({ ledger: [], rows: [] });
	});

	// Row P5 (round 2). The same death during the pull itself, on a touch
	// that waits on the pull alone (memory pressure prefers pull-only): the
	// dead client answers every pull "unavailable" at once, and the retry
	// loop polled it to its retry budget, then settled "deadline-expired".
	it("a death during a pull-only wait settles client-died and writes no timeout row", async () => {
		// Memory pressure through the real budget check: one live instance whose
		// language servers hold more than the RSS ceiling.
		vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "1");
		vi.stubEnv("PI_LENS_LSP_BUDGET_RSS_MB", "100");
		const budget = await import("../../../clients/lsp-budget.js");
		const now = new Date().toISOString();
		await budget.checkCrossProcessLspBudget({
			registry: [
				{
					pid: 1,
					startedAt: now,
					projectRoot: "/proj",
					lspChildCount: 1,
					lspChildren: [
						{
							pid: 100,
							serverId: "typescript",
							command: "typescript-language-server",
							spawnedAt: now,
							rssBytes: 110 * 1024 * 1024,
						},
					],
					rssBytes: 0,
					heartbeatAt: now,
				},
			],
			isPidAlive: () => true,
		});
		expect(budget.shouldPreferPullOnlyDiagnostics()).toBe(true);
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root, PULL_CAPABILITIES);
		const outcomes: (PushWaitOutcome | void)[] = [];
		// #5911 r3 (G5, CodeRabbit AWuUK): the wait's own options, so the case
		// fails when the service stops passing the pull-only flag to the call.
		const waitOptions: unknown[] = [];
		const client = wrapWait(
			wire,
			{
				before: (args) => {
					waitOptions.push(args[2]);
				},
				after: () => wire.crash(),
			},
			outcomes,
		);
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		// Warm, so the touch reads the server's pull capability (pull-only).
		await service.getClientsForFile(file);
		const touched = await service.touchFile(file, "let x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			source: "test-5911-r2-death-pull",
		});
		expect(outcomes).toEqual(["client-died"]);
		expect(waitOptions).toEqual([expect.objectContaining({ pullOnly: true })]);
		expect(touched?.inconclusive).toBe(true);
		expect(await timeoutRecords()).toEqual({ ledger: [], rows: [] });
	});

	// Row P6 (round 2, FINDINGS_5914 F4, CodeRabbit VcXC). An Escape the hook
	// cleared from the slot: the pull still goes out (it reads the slot), its
	// answer is no report, and the retry loop slept and asked again to its
	// retry budget although the caller had gone.
	it("an Escape stops the pull retry loop and settles the wait aborted", async () => {
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const wire = await inProcessClient("dexter", root, PULL_CAPABILITIES, true);
		const { setAmbientAbortSignal } =
			await import("../../../clients/safe-spawn.js");
		const controller = new AbortController();
		const outcomes: (PushWaitOutcome | void)[] = [];
		const client = wrapWait(wire, {}, outcomes);
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("dexter")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await service.getClientsForFile(file);
		const pullsBefore = wire.requests.filter(
			(method) => method === "textDocument/diagnostic",
		).length;
		setAmbientAbortSignal(controller.signal);
		const touching = service.touchFile(file, "let x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			source: "test-5911-r2-abort-retry",
		});
		await waitFor(
			() =>
				wire.requests.filter((method) => method === "textDocument/diagnostic")
					.length,
			(count) => count > pullsBefore,
		);
		controller.abort();
		const retryTimers = trackArmedTimers(250);
		retryTimers.start();
		setAmbientAbortSignal(undefined);
		const touched = await touching;
		await waitFor(
			() => outcomes.length,
			(count) => count === 1,
		);
		retryTimers.stop();
		// F1: observing the outer touch alone missed the live retry loop.
		expect(retryTimers.armed).toEqual([]);
		expect(outcomes).toEqual(["aborted"]);
		expect(touched?.inconclusive).toBe(true);
		// The first pull reached the wire; the captured Escape stops retries.
		expect(
			wire.requests.filter((method) => method === "textDocument/diagnostic")
				.length - pullsBefore,
		).toBe(1);
	});

	// Row 5c (round 2, FINDINGS_5914 F3, CodeRabbit VcXG). An auxiliary whose
	// client died was left out of the unlapsed set (primary-only guard), so a
	// touch whose budget clock read a lapse charged the dead auxiliary a
	// timeout, and both auxiliary rows labelled its death "silent". A 15 ms
	// budget puts every death inside the last 20 ms; the primary dies too, so
	// no server here lapsed.
	// #6758: a scanner that does not cover the file answers `not-covered`. No test
	// saw the touch lose that end, which charged the scanner a timeout and called
	// it silent.
	it.each([
		["with-auxiliary", "aux_grace", "client-died", "died"],
		["all", "aggregate", "client-died", "died"],
		["with-auxiliary", "aux_grace", "not-covered", "not_covered"],
		["all", "aggregate", "not-covered", "not_covered"],
	] as const)(
		"an auxiliary that ended early writes no timeout row and keeps its label (%s, %s, %s)",
		async (clientScope, waitShape, end, label) => {
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "15");
			// The auxiliary outcome row stays out of the recent-phase ring
			// (`LAST_PHASE_EXCLUDED`), so the real logger is wrapped to read it.
			const auxRowOutcomes: unknown[] = [];
			vi.doMock(
				"../../../clients/latency-logger.js",
				async (importOriginal) => {
					const actual =
						await importOriginal<
							typeof import("../../../clients/latency-logger.js")
						>();
					return {
						...actual,
						logLatency: (
							entry: Parameters<typeof actual.logLatency>[0],
						): void => {
							if (
								entry.type === "phase" &&
								entry.phase === "lsp_aux_wait_outcome" &&
								entry.metadata?.waitShape === waitShape
							) {
								auxRowOutcomes.push(...(entry.metadata.outcomes as unknown[]));
							}
							actual.logLatency(entry);
						},
					};
				},
			);
			onTestFinished(() => {
				vi.doUnmock("../../../clients/latency-logger.js");
			});
			const path = await import("node:path");
			const root = path.resolve(ROOT);
			const file = path.join(root, "main.ts");
			const auxWire = await inProcessClient("opengrep-aux", root);
			const primaryWire = await inProcessClient("typescript", root);
			const auxOutcomes: (PushWaitOutcome | void)[] = [];
			if (end === "not-covered") {
				vi.spyOn(auxWire.client, "waitForDiagnostics").mockResolvedValue(end);
			}
			const aux = wrapWait(
				auxWire,
				end === "client-died" ? { after: () => auxWire.crash() } : {},
				auxOutcomes,
			);
			const primary = wrapWait(
				primaryWire,
				{ after: () => primaryWire.crash() },
				[],
			);
			createLSPClient.mockImplementation(
				async (options: { serverId: string }) =>
					options.serverId === "opengrep-aux" ? aux : primary,
			);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("typescript"),
				makeServer("opengrep-aux", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			await service.touchFile(file, "const x = 1;\n", {
				clientScope,
				...(clientScope === "with-auxiliary" && {
					auxiliaryServerIds: ["opengrep-aux"],
				}),
				collectDiagnostics: true,
				diagnostics: "document",
				source: "test-5911-r2-aux-death-" + clientScope,
			});
			expect(auxOutcomes).toEqual([end]);
			expect(await timeoutRecords()).toEqual({ ledger: [], rows: [] });
			await waitFor(
				() => auxRowOutcomes,
				(outcomes) => outcomes.length > 0,
			);
			expect(
				(auxRowOutcomes as { serverId: string; outcome: string }[]).map(
					({ serverId, outcome }) => [serverId, outcome],
				),
			).toEqual([["opengrep-aux", label]]);
			if (clientScope === "with-auxiliary" && end === "client-died") {
				// A death was labelled silent and marked for the next turn's late
				// delivery; the new label keeps that mark.
				const { hasPendingAuxiliaryCoverage } =
					await import("../../../clients/lsp/pending-aux-coverage.js");
				expect(hasPendingAuxiliaryCoverage(file, "opengrep-aux")).toBe(true);
			}
		},
	);

	// Row G2 (round 3, FINDINGS_5914 G2, CodeRabbit AWuUF). An Escape the hook
	// cleared from the slot ends an auxiliary's wait before its own budget. The
	// row read `silent`, which is reserved for a server whose own budget lapsed
	// with nothing published. The row now carries the wait's own outcome.
	it.each([
		["with-auxiliary", "aux_grace"],
		["all", "aggregate"],
	] as const)(
		"an auxiliary whose wait the caller's abort ended is labelled aborted (%s)",
		async (clientScope, waitShape) => {
			const auxRowOutcomes: unknown[] = [];
			vi.doMock(
				"../../../clients/latency-logger.js",
				async (importOriginal) => {
					const actual =
						await importOriginal<
							typeof import("../../../clients/latency-logger.js")
						>();
					return {
						...actual,
						logLatency: (
							entry: Parameters<typeof actual.logLatency>[0],
						): void => {
							if (
								entry.type === "phase" &&
								entry.phase === "lsp_aux_wait_outcome" &&
								entry.metadata?.waitShape === waitShape
							) {
								auxRowOutcomes.push(...(entry.metadata.outcomes as unknown[]));
							}
							actual.logLatency(entry);
						},
					};
				},
			);
			onTestFinished(() => {
				vi.doUnmock("../../../clients/latency-logger.js");
			});
			const path = await import("node:path");
			const { setAmbientAbortSignal } =
				await import("../../../clients/safe-spawn.js");
			const root = path.resolve(ROOT);
			const file = path.join(root, "main.ts");
			const controller = new AbortController();
			const auxWire = await inProcessClient("opengrep-aux", root);
			const primaryWire = await inProcessClient("typescript", root);
			// The Escape lands as the aux's wait is called: the hook has cleared the
			// ambient slot, and the wait reads the abort the touch captured at entry.
			const aux = wrapWait(
				auxWire,
				{
					before: () => {
						controller.abort();
						setAmbientAbortSignal(undefined);
					},
				},
				[],
			);
			const primary = wrapWait(primaryWire, {}, []);
			createLSPClient.mockImplementation(
				async (options: { serverId: string }) =>
					options.serverId === "opengrep-aux" ? aux : primary,
			);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("typescript"),
				makeServer("opengrep-aux", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			setAmbientAbortSignal(controller.signal);
			await service.touchFile(file, "const x = 1;\n", {
				clientScope,
				...(clientScope === "with-auxiliary" && {
					auxiliaryServerIds: ["opengrep-aux"],
				}),
				collectDiagnostics: true,
				diagnostics: "document",
				source: "test-5911-r3-aux-abort-" + clientScope,
			});
			await waitFor(
				() => auxRowOutcomes,
				(outcomes) => outcomes.length > 0,
			);
			expect(
				(auxRowOutcomes as { serverId: string; outcome: string }[]).map(
					({ serverId, outcome }) => [serverId, outcome],
				),
			).toEqual([["opengrep-aux", "aborted"]]);
			if (clientScope === "with-auxiliary") {
				// Labelled aborted, the auxiliary keeps the silent mark: its late
				// delivery is still promised, as before the label changed.
				const { hasPendingAuxiliaryCoverage } =
					await import("../../../clients/lsp/pending-aux-coverage.js");
				expect(hasPendingAuxiliaryCoverage(file, "opengrep-aux")).toBe(true);
			}
		},
	);

	// Row G4 (round 3, FINDINGS_5914 G4, CodeRabbit AWuUI). The auxiliary grace
	// cancels an auxiliary's wait before that wait's own deadline. The touch
	// lapsed on a primary, and the timeout ledger charged the cancelled
	// auxiliary a timeout it never had. Its coverage gap still stands.
	it.each([
		["the grace cut it off", "cancelled"],
		["the caller's abort ended it", "aborted"],
	] as const)(
		"an auxiliary whose wait ended before its deadline is charged no timeout (%s)",
		async (_how, ended) => {
			vi.stubEnv("PI_LENS_AUX_GRACE_MS", "50");
			const path = await import("node:path");
			const root = path.resolve(ROOT);
			const file = path.join(root, "main.ts");
			const auxWire = await inProcessClient("opengrep-aux", root);
			const auxOutcomes: (PushWaitOutcome | void)[] = [];
			// The touch captured no abort, so its own abort gate stays open and only
			// the wait's outcome decides. #5940 F12: such a touch's real waits no
			// longer adopt an abort raised later in the ambient slot, so the
			// auxiliary's client reports the caller's abort itself, as the primary
			// below reports its lapse.
			const aux =
				ended === "aborted"
					? new Proxy(auxWire.client, {
							get(target, property, receiver) {
								if (property !== "waitForDiagnostics") {
									return Reflect.get(target, property, receiver);
								}
								return async () => {
									auxOutcomes.push("aborted");
									return "aborted" as const;
								};
							},
						})
					: wrapWait(auxWire, {}, auxOutcomes);
			// The primary's own wait lapses at once, so the touch is a lapse and the
			// timeout ledger loop runs. A real client, whose wait alone reads as lapsed.
			const primaryWire = await inProcessClient("dexter", root);
			const lapsing = new Proxy(primaryWire.client, {
				get(target, property, receiver) {
					if (property !== "waitForDiagnostics") {
						return Reflect.get(target, property, receiver);
					}
					return async () => "deadline-expired";
				},
			});
			createLSPClient.mockImplementation(
				async (options: { serverId: string }) =>
					options.serverId === "opengrep-aux" ? aux : lapsing,
			);
			getServersForFileWithConfig.mockReturnValue([
				makeServer("dexter"),
				makeServer("opengrep-aux", [".ts"], "auxiliary"),
			]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			// Warm the auxiliary, so its own deadline is its declared wait. A cold one
			// is clamped to the same 50 ms as the grace, and its own timer wins.
			await service.getClientsForFile(file);
			const touched = await service.touchFile(file, "const x = 1;\n", {
				clientScope: "with-auxiliary",
				auxiliaryServerIds: ["opengrep-aux"],
				collectDiagnostics: true,
				diagnostics: "document",
				source: "test-5911-r3-grace-cut-no-timeout",
			});
			// Neither ended the wait by its own deadline: the grace or the abort did.
			expect(auxOutcomes).toEqual([ended]);
			expect(touched?.inconclusive).toBe(true);
			// The auxiliary is still a coverage gap: its bytes stay marked for late delivery.
			const { hasPendingAuxiliaryCoverage } =
				await import("../../../clients/lsp/pending-aux-coverage.js");
			expect(hasPendingAuxiliaryCoverage(file, "opengrep-aux")).toBe(true);
			expect((await timeoutRecords()).ledger).toEqual(["dexter"]);
		},
	);
});

// #6041: a cut auxiliary's late publication confirmed the NEXT touch with the
// previous edit's findings. Measured with real opengrep 1.30.0: touch 1 was
// cut at 2265 ms, touch 2 sent clean bytes, and opengrep answered both out of
// order (touch 2's empty set first, touch 1's findings 200 ms later), so touch
// 2 read touch 1's findings as confirmed. A version-less publication carries
// nothing that names its send, so a touch whose auxiliary still owed an
// earlier send cannot take one as its own answer.
describe("#6041: an auxiliary's publication for an earlier send", () => {
	const ROOT = "/repo-6041";
	const DIRTY = "eval(x);\n";
	const CLEAN = "const y = x.length;\n";
	const AUX_FINDING = {
		severity: 1,
		message: "eval is dangerous",
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
	};
	const auxOutcomes = (
		rows: { serverId: string; outcome: string }[][],
	): (string | undefined)[] =>
		rows.map((row) => row.find((r) => r.serverId === "opengrep-aux")?.outcome);

	// The report real opengrep 1.30.0 sent for a scan whose file was rewritten
	// while it ran (raw LSP probe, 2026-12-10); that scan never publishes.
	const SCAN_FAILED = {
		message: "Error resolving reply",
		name: "Failure: bad values in enum, expect 1874 <= 0",
		stack:
			'Raised at Scan_helpers.scan_file.get_diagnostics.(fun) in file "src/osemgrep/language_server/scan_helpers/Scan_helpers.ml", lines 231-250, characters 6-79\nRe-raised at Scan_helpers.scan_file.(fun) in file "src/osemgrep/language_server/scan_helpers/Scan_helpers.ml", lines 261-262, characters 6-53\n',
	};

	let stopFastClock: () => void;
	beforeEach(() => {
		stopFastClock = startFastClock();
		onTestFinished(stopFastClock);
	});

	beforeEach(async () => {
		vi.resetModules();
		vi.stubEnv("PI_LENS_INSTANCE_REGISTRY", "0");
		// Room for a debounced publication inside the grace; still a cut when
		// the auxiliary stays silent.
		vi.stubEnv("PI_LENS_AUX_GRACE_MS", "400");
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	/**
	 * Touches through the real clients, one per entry of `contents`. As touch
	 * n's primary wait is called (after every send of the touch), the
	 * auxiliary does what `aux` says; the primary then answers clean, at once
	 * or, when `primaryAfterAux(n)`, once the auxiliary's publication is
	 * stored. `primaryDiagnostics(n)` replaces the clean answer (undefined:
	 * the primary stays silent), and `beforeTouch(n)` runs before touch n.
	 * `report()` sends opengrep's report of a scan that will never publish.
	 * Returns the last touch's result and the auxiliary row it logged.
	 */
	async function touches(
		clientScope: "with-auxiliary" | "all",
		contents: string[],
		aux: (
			touch: number,
			publish: (diagnostics: unknown[], unversioned?: boolean) => void,
			report: () => void,
		) => void,
		primaryAfterAux: (touch: number) => boolean = () => false,
		{
			primaryDiagnostics = () => [],
			primaryUnversioned = false,
			beforeTouch = () => {},
			inGate,
			primaryId = "dexter",
			primaryCapabilities,
		}: {
			primaryDiagnostics?: (touch: number) => unknown[] | undefined;
			primaryUnversioned?: boolean;
			beforeTouch?: (
				touch: number,
				wire: { report: () => void; owedSends: () => number | undefined },
			) => void | Promise<void>;
			/** The primary's server id; a silent-on-clean one reads silence as clean. */
			primaryId?: string;
			primaryCapabilities?: Record<string, unknown>;
			/** Runs once per touch, during the silence gate's await and after
			 * that touch's auxiliary outcome row: the window between that row
			 * and the merge. */
			inGate?: (
				touch: number,
				wire: {
					send: (content: string) => Promise<unknown>;
					publish: (diagnostics: unknown[]) => void;
					unattributed: () => boolean | undefined;
				},
			) => Promise<void>;
		} = {},
	) {
		const auxRows: {
			serverId: string;
			outcome: string;
			owedSends?: number;
		}[][] = [];
		vi.doMock("../../../clients/latency-logger.js", async (importOriginal) => {
			const actual =
				await importOriginal<
					typeof import("../../../clients/latency-logger.js")
				>();
			return {
				...actual,
				logLatency: (entry: Parameters<typeof actual.logLatency>[0]): void => {
					if (entry.type === "phase" && entry.phase === "lsp_aux_wait_outcome")
						auxRows.push(
							entry.metadata?.outcomes as {
								serverId: string;
								outcome: string;
							}[],
						);
					actual.logLatency(entry);
				},
			};
		});
		onTestFinished(() => {
			vi.doUnmock("../../../clients/latency-logger.js");
		});
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const file = path.join(root, "main.ts");
		const primaryWire = await inProcessClient(
			primaryId,
			root,
			primaryCapabilities,
		);
		const auxWire = await inProcessClient("opengrep-aux", root);
		const report = (): void => auxWire.notify("telemetry/event", SCAN_FAILED);
		const owedSends = () =>
			auxWire.client.getAnswerBacklogForPath?.(file).owedSends;
		let touch = 0;
		// The real client; only the call is observed.
		const primary = new Proxy(primaryWire.client, {
			get(target, property, receiver) {
				if (property !== "waitForDiagnostics") {
					return Reflect.get(target, property, receiver);
				}
				return (...args: Parameters<typeof target.waitForDiagnostics>) => {
					aux(
						touch,
						(diagnostics, unversioned = true) =>
							auxWire.publish(file, diagnostics, { unversioned }),
						report,
					);
					const diagnostics = primaryDiagnostics(touch);
					const answer = () => {
						if (diagnostics)
							primaryWire.publish(file, diagnostics, {
								unversioned: primaryUnversioned,
							});
					};
					if (primaryAfterAux(touch))
						auxWire.emitter.once("diagnostics", answer);
					else answer();
					return target.waitForDiagnostics(...args);
				};
			},
		});
		createLSPClient.mockImplementation(async (options: { serverId: string }) =>
			options.serverId === "opengrep-aux" ? auxWire.client : primary,
		);
		getServersForFileWithConfig.mockReturnValue([
			makeServer(primaryId),
			makeServer("opengrep-aux", [".ts"], "auxiliary"),
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		if (inGate) {
			const realSnapshots = service.getCapabilitySnapshots.bind(service);
			let ranFor = 0;
			vi.spyOn(service, "getCapabilitySnapshots").mockImplementation(
				async (...args) => {
					if (ranFor < touch && auxRows.length >= touch) {
						ranFor = touch;
						await inGate(touch, {
							send: (content) =>
								auxWire.client.notify.open(file, content, "typescript"),
							publish: (diagnostics) =>
								auxWire.publish(file, diagnostics, { unversioned: true }),
							unattributed: () =>
								auxWire.client.getAnswerBacklogForPath?.(file).unattributed,
						});
					}
					return realSnapshots(...args);
				},
			);
		}
		const results = [];
		for (const content of contents) {
			touch += 1;
			await beforeTouch(touch, { report, owedSends });
			results.push(
				await service.touchFile(file, content, {
					clientScope,
					...(clientScope === "with-auxiliary" && {
						auxiliaryServerIds: ["opengrep-aux"],
					}),
					collectDiagnostics: true,
					diagnostics: "document",
					// The aggregate path has no grace: the auxiliary's own wait lapses.
					...(clientScope === "all" && { maxDiagnosticsWaitMs: 400 }),
					source: "test-6041-touch-" + String(touch),
				}),
			);
		}
		const last = results.at(-1);
		return {
			service,
			file,
			auxRows,
			results,
			first: results[0],
			last,
			auxMessages: (last?.diags ?? [])
				.filter((d) => d.serverId === "opengrep-aux")
				.map((d) => d.message),
			lastAuxOutcome: auxRows.at(-1)?.find((r) => r.serverId === "opengrep-aux")
				?.outcome,
			lastAuxRow: auxRows.at(-1)?.find((r) => r.serverId === "opengrep-aux"),
			primaryMessages: (last?.diags ?? [])
				.filter((d) => d.serverId === "dexter")
				.map((d) => d.message),
		};
	}

	it.each(["with-auxiliary", "all"] as const)(
		"a late publication for touch 1 does not confirm touch 2 (%s)",
		async (clientScope) => {
			stopFastClock();
			const { first, last, auxMessages, lastAuxRow } = await touches(
				clientScope,
				[DIRTY, CLEAN],
				(touch, publish) => {
					// Touch 1's scan outlives its wait; it answers once touch 2 has sent.
					if (touch === 2) publish([AUX_FINDING]);
				},
			);
			expect(first?.unconfirmedServerIds).toEqual(["opengrep-aux"]);
			expect(auxMessages).toEqual([]);
			expect(last?.unconfirmedServerIds).toEqual(["opengrep-aux"]);
			expect(last?.confirmation).toBe("partial");
			// The row carries the backlog, so a monitor tells a path that drains
			// on the next touch from one whose backlog stays (#6060 review F3).
			expect(lastAuxRow).toMatchObject({
				outcome: clientScope === "all" ? "unbound" : "cut_off",
				owedSends: 1,
			});
		},
	);

	it("touch 2's own answer then touch 1's late findings, inside one debounce", async () => {
		stopFastClock();
		const { last, auxMessages } = await touches(
			"with-auxiliary",
			[DIRTY, CLEAN],
			(touch, publish) => {
				if (touch !== 2) return;
				publish([]);
				publish([AUX_FINDING]);
			},
		);
		expect(auxMessages).toEqual([]);
		expect(last?.unconfirmedServerIds).toEqual(["opengrep-aux"]);
	});

	// Controls: the rule voids only an unbound answer that follows a backlog.
	it("with nothing owed, a version-less publication still answers its touch", async () => {
		stopFastClock();
		const { last, auxMessages, lastAuxOutcome } = await touches(
			"with-auxiliary",
			[DIRTY, CLEAN],
			(touch, publish) => publish(touch === 2 ? [AUX_FINDING] : []),
		);
		expect(auxMessages).toEqual(["eval is dangerous"]);
		expect(last?.unconfirmedServerIds).toBeUndefined();
		expect(last?.confirmation).toBe("confirmed");
		expect(lastAuxOutcome).toBe("answered");
	});

	it("with a backlog, a publication bound to touch 2's version still answers it", async () => {
		stopFastClock();
		const { service, file, last, auxMessages, lastAuxOutcome } = await touches(
			"with-auxiliary",
			[DIRTY, CLEAN],
			(touch, publish) => {
				if (touch === 2) publish([AUX_FINDING], false);
			},
		);
		expect(auxMessages).toEqual(["eval is dangerous"]);
		expect(last?.unconfirmedServerIds).toBeUndefined();
		expect(lastAuxOutcome).toBe("answered");
		// Its version names its send, so the turn-end drain reads it too: the
		// owed send of other bytes leaves it attributed.
		const cached = await service.readCachedDiagnosticsForServers(
			file,
			new Set(["opengrep-aux"]),
		);
		expect(cached.get("opengrep-aux")?.diags.map((d) => d.message)).toEqual([
			"eval is dangerous",
		]);
		expect(cached.get("opengrep-aux")?.publishedAt).toBeDefined();
	});

	// #6369: repeated cutoffs no longer demote the auxiliary. Five cut touches
	// keep it collected, and touch 6 still cuts off while touch 1's answer lands.
	it("a late publication for an earlier send does not cover touch 6 after five cutoffs", async () => {
		stopFastClock();
		vi.stubEnv("PI_LENS_AUX_GRACE_MS", "100");
		const { service, file, results, last, auxMessages, lastAuxRow } =
			await touches(
				"with-auxiliary",
				[DIRTY, DIRTY, DIRTY, DIRTY, DIRTY, CLEAN],
				(touch, publish) => {
					if (touch === 6) publish([AUX_FINDING]);
				},
				// On touch 6 the primary answers after the auxiliary's debounced store.
				(touch) => touch === 6,
			);
		expect(lastAuxRow?.outcome).toBe("cut_off");
		expect(results.at(-1)?.deferredServerIds).toEqual(["opengrep-aux"]);
		// The cut touches' sends are still owed, and the cut row says so.
		expect(lastAuxRow?.owedSends).toBeGreaterThan(0);
		expect(auxMessages).toEqual([]);
		expect(last?.unconfirmedServerIds).toEqual(["opengrep-aux"]);
		// #6060 review F9: the touch keeps its collect-later mark, and the
		// turn-end drain reads the cache through this call. It finds nothing to
		// deliver: the stored publication still answers no send it can name.
		const cached = await service.readCachedDiagnosticsForServers(
			file,
			new Set(["opengrep-aux"]),
		);
		expect(cached.get("opengrep-aux")).toEqual({
			diags: [],
			publishedAt: undefined,
			progressActive: false,
			publishPending: false,
			answerRecoveryOwed: false,
			unattributed: true,
			hasSpoken: true,
			sentAtMs: expect.any(Number),
		});
	}, 15_000);

	// #6060 review F6: the drift sweep resent the edited bytes, then the
	// lsp_diagnostics touch read the same bytes while that send was owed. Any
	// answer to it describes these bytes, so it is this touch's answer.
	// #6582: those bytes go out once, so the answer is that send's.
	it("an owed send of the same bytes still answers the touch", async () => {
		stopFastClock();
		const { last, auxMessages, lastAuxRow } = await touches(
			"with-auxiliary",
			[DIRTY, DIRTY],
			(touch, publish) => {
				if (touch === 2) publish([AUX_FINDING]);
			},
		);
		expect(auxMessages).toEqual(["eval is dangerous"]);
		expect(last?.unconfirmedServerIds).toBeUndefined();
		// The row counts what was owed when the touch began: that one send.
		expect(lastAuxRow).toMatchObject({ outcome: "answered", owedSends: 1 });
	});

	// #6230 L2: byte identity is no identity. A file created in between sends the
	// same bytes again; the answer names no send and stays unattributed while the
	// older one is owed.
	it("an answer to one of two sends of the same bytes names neither", async () => {
		stopFastClock();
		const { last, auxMessages, lastAuxRow } = await touches(
			"with-auxiliary",
			[DIRTY, DIRTY],
			(touch, publish) => {
				if (touch === 2) publish([AUX_FINDING]);
			},
			() => false,
			{
				beforeTouch: async (touch) => {
					if (touch !== 2) return;
					const path = await import("node:path");
					const root = path.resolve(ROOT);
					const { noteWorkspaceFileCreated } =
						await import("../../../clients/lsp/workspace-diagnostics-session.js");
					noteWorkspaceFileCreated("opengrep-aux", root, [
						path.join(root, "other.ts"),
					]);
				},
			},
		);
		expect(auxMessages).toEqual([]);
		expect(last?.unconfirmedServerIds).toEqual(["opengrep-aux"]);
		expect(lastAuxRow).toMatchObject({ outcome: "cut_off", owedSends: 1 });
	});

	// #6060 review F1: real opengrep skips a scan it superseded, so that send
	// is owed for good. Once it is older than the late-auxiliary re-arm TTL it
	// is presumed lost: the next touch takes its own answer, and so does the
	// one after it, whose predecessor answered while the lost send stays
	// counted.
	it("a send never answered stops binding once older than the re-arm TTL", async () => {
		stopFastClock();
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const OTHER = "eval(y);\n";
		const third = await touches(
			"with-auxiliary",
			[DIRTY, OTHER, CLEAN],
			(touch, publish) => {
				if (touch === 2) publish([AUX_FINDING]);
				if (touch === 3) publish([]);
			},
			() => false,
			{
				beforeTouch: (touch) => {
					// Touch 1's send never answers; the clock passes the TTL.
					if (touch === 2) vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
				},
			},
		);
		// Touch 2 took its own findings; touch 3 its own clean answer.
		expect(
			third.results[1]?.diags?.map((d) => [d.serverId, d.message]),
		).toContainEqual(["opengrep-aux", "eval is dangerous"]);
		// The lost send is presumed lost, so it is no longer owed.
		expect(third.lastAuxRow).toMatchObject({
			outcome: "answered",
			owedSends: 0,
		});
		expect(third.last?.unconfirmedServerIds).toBeUndefined();
		expect(third.last?.confirmation).toBe("confirmed");
	});

	// #6060 review F7: the presumption adds to what an earlier gap presumed.
	// Two lost sends, each followed by a gap: one presumed each, and the third
	// touch owes nothing. Overwriting the count leaves one owed, and touch 4
	// reads its own answer as unattributable.
	it("each quiet gap presumes its own lost sends", async () => {
		stopFastClock();
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const { auxRows, last } = await touches(
			"with-auxiliary",
			[DIRTY, "eval(y);\n", "eval(z);\n", CLEAN],
			(touch, publish) => {
				if (touch >= 3) publish([]);
			},
			() => false,
			{
				beforeTouch: (touch) => {
					if (touch === 2 || touch === 3)
						vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
				},
			},
		);
		expect(auxOutcomes(auxRows).slice(2)).toEqual(["answered", "answered"]);
		expect(
			auxRows.at(-1)?.find((r) => r.serverId === "opengrep-aux"),
		).toMatchObject({
			owedSends: 0,
		});
		expect(last?.confirmation).toBe("confirmed");
	});

	// A send the fallback presumed lost answers after all (row T+): it leaves
	// no credit behind. Touch 3 is then cut, and its late clean answer lands in
	// touch 4, whose bytes are dirty: still owed, so not touch 4's answer.
	it("a presumed-lost send that answers late leaves no credit", async () => {
		stopFastClock();
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const { auxRows, last } = await touches(
			"with-auxiliary",
			[DIRTY, "const y = 1;\n", CLEAN, "eval(w);\n"],
			(touch, publish) => {
				// Touch 2's own answer, then touch 1's late one.
				if (touch === 2) {
					publish([]);
					publish([]);
				}
				if (touch === 4) publish([]);
			},
			() => false,
			{
				beforeTouch: (touch) => {
					if (touch === 2) vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
				},
			},
		);
		// #6230: an empty answer no send binding attributes no longer settles
		// the auxiliary's wait (PUBLISH_VERSION), so the grace cuts it; before,
		// the wait took it and the row relabelled it "unbound". The file reads
		// unconfirmed either way.
		expect(auxOutcomes(auxRows).at(-1)).toBe("cut_off");
		expect(last?.unconfirmedServerIds).toEqual(["opengrep-aux"]);
	});

	it("a send owed for less than the re-arm TTL is still owed", async () => {
		stopFastClock();
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const { auxMessages, lastAuxRow } = await touches(
			"with-auxiliary",
			[DIRTY, CLEAN],
			(touch, publish) => {
				if (touch === 2) publish([AUX_FINDING]);
			},
			() => false,
			{
				beforeTouch: (touch) => {
					if (touch === 2) vi.setSystemTime(Date.now() + 5 * 60_000 - 1);
				},
			},
		);
		expect(auxMessages).toEqual([]);
		expect(lastAuxRow).toMatchObject({ outcome: "cut_off", owedSends: 1 });
	});

	// #6060 review F2: a primary that owes a send keeps its findings,
	// version-less ones too: its client marks them unattributed, and a finding
	// stands whatever PUBLISH_VERSION says (#6230 I1).
	it("a primary behind one unanswered send keeps its findings", async () => {
		stopFastClock();
		const { primaryMessages } = await touches(
			"with-auxiliary",
			[DIRTY, CLEAN],
			(_touch, publish) => publish([]),
			() => false,
			{
				primaryDiagnostics: (touch) =>
					touch === 1 ? undefined : [{ ...AUX_FINDING, message: "primary" }],
				primaryUnversioned: true,
			},
		);
		expect(primaryMessages).toEqual(["primary"]);
	});

	// #6060 review F1: real opengrep loses a scan whose file is rewritten while
	// it runs, and reports it (`telemetry/event` from `Scan_helpers.scan_file`;
	// every lost send of 34 measured runs had one). The report settles the lost
	// send, so a touch every 20 s takes its own answer with no quiet gap. The
	// report reaches the client either before the next send or after it.
	it.each(["before", "after"] as const)(
		"after a reported lost send, a touch every 20 s takes its own findings (report %s touch 2's send)",
		async (when) => {
			stopFastClock();
			// The faked clock still runs, so waitFor's deadline passes.
			vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
			onTestFinished(() => {
				vi.useRealTimers();
			});
			const contents = [
				DIRTY,
				CLEAN,
				"eval(y);\n",
				"const z = 1;\n",
				"eval(z);\n",
			];
			const { results, auxRows } = await touches(
				"with-auxiliary",
				contents,
				(touch, publish, report) => {
					// Touch 1's scan is lost.
					if (touch === 1) return;
					if (touch === 2 && when === "after") report();
					publish(contents[touch - 1]?.startsWith("eval") ? [AUX_FINDING] : []);
				},
				() => false,
				{
					beforeTouch: async (touch, wire) => {
						vi.setSystemTime(Date.now() + 20_000);
						if (touch !== 2 || when !== "before") return;
						wire.report();
						await waitFor(wire.owedSends, (owed) => owed === 0);
					},
				},
			);
			// Reported after touch 2 sent: touch 2 cannot tell its answer from the
			// lost one's; touch 3 can. #6230: touch 2's unattributed empty answer
			// does not settle its wait, so the grace cuts it.
			expect(auxOutcomes(auxRows).slice(1)).toEqual([
				when === "before" ? "answered" : "cut_off",
				"answered",
				"answered",
				"answered",
			]);
			expect(
				results.at(-1)?.diags?.map((d) => [d.serverId, d.message]),
			).toContainEqual(["opengrep-aux", "eval is dangerous"]);
			expect(results.at(-1)?.confirmation).toBe("confirmed");
		},
		// Past waitFor's 10 s, so an uncounted report fails there, by name.
		15_000,
	);

	// #6060 review F7: each touch's late answer lands in the next touch. Touch
	// 3 is dirty, and touch 2's late clean answer must not confirm it clean.
	it("a chain of late answers confirms none of the later touches", async () => {
		stopFastClock();
		const { results, auxRows } = await touches(
			"with-auxiliary",
			[DIRTY, CLEAN, "eval(w);\n"],
			(touch, publish) => {
				if (touch === 2) publish([AUX_FINDING]);
				if (touch === 3) publish([]);
			},
		);
		// #6230: touch 2's finding stands and is read, then dropped as unbound;
		// touch 3's unattributed empty answer does not settle its wait.
		expect(auxOutcomes(auxRows).slice(1)).toEqual(["cut_off", "cut_off"]);
		for (const result of results.slice(1)) {
			expect(result?.unconfirmedServerIds).toEqual(["opengrep-aux"]);
			expect(result?.confirmation).toBe("partial");
		}
	});

	// #6060 review F8: touch 2 drops touch 1's late finding; touch 3 reads the
	// same bytes, so nothing is sent or published, and the stored publication
	// is still the one touch 2 could not attribute.
	it("an unchanged re-touch does not bring back the finding its touch dropped", async () => {
		const { results, auxMessages } = await touches(
			"with-auxiliary",
			[DIRTY, CLEAN, CLEAN],
			(touch, publish) => {
				if (touch !== 2) return;
				publish([]);
				publish([AUX_FINDING]);
			},
		);
		expect(
			results[1]?.diags?.filter((d) => d.serverId === "opengrep-aux"),
		).toEqual([]);
		expect(auxMessages).toEqual([]);
		expect(results.at(-1)?.unconfirmedServerIds).toEqual(["opengrep-aux"]);
	});

	// The report names no file: with two paths owing it settles neither, and
	// says so once per report. Any other telemetry shape is not the report.
	it("a failure report counts only for the one path that owes an answer", async () => {
		const { resetDegradationLedger, getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		resetDegradationLedger();
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const [a, b] = ["a.ts", "b.ts"].map((name) => path.join(root, name));
		const wire = await inProcessClient("opengrep-aux", root);
		const owed = (file: string) =>
			wire.client.getAnswerBacklogForPath?.(file).owedSends;
		await wire.client.notify.open(a, DIRTY, "typescript");
		await wire.client.notify.open(a, CLEAN, "typescript");
		await wire.client.notify.open(b, DIRTY, "typescript");
		await wire.client.notify.open(b, CLEAN, "typescript");
		expect([owed(a), owed(b)]).toEqual([2, 2]);
		wire.notify("telemetry/event", SCAN_FAILED);
		const unattributed = () =>
			getDegradationSummary().find(
				(group) => group.kind === "lsp-scan-failure-unattributed",
			)?.count;
		await waitFor(unattributed, (count) => count === 1);
		expect([owed(a), owed(b)]).toEqual([2, 2]);
		for (const other of [
			{ ...SCAN_FAILED, message: "Error handling request" },
			{
				...SCAN_FAILED,
				stack: SCAN_FAILED.stack.replaceAll("scan_file", "scan_open_documents"),
			},
			{ message: SCAN_FAILED.message },
		])
			wire.notify("telemetry/event", other);
		// b's sends answer, behind those on the ordered wire. a alone owes now,
		// so the next report is a's.
		wire.publish(b, []);
		wire.publish(b, []);
		await waitFor(
			() => owed(b),
			(n) => n === 0,
		);
		expect(owed(a)).toBe(2);
		wire.notify("telemetry/event", SCAN_FAILED);
		await waitFor(
			() => owed(a),
			(n) => n === 1,
		);
		expect(unattributed()).toBe(1);
	}, 15_000);

	// #6060 verify r3 F13: a path whose document closed with a send in flight
	// (the resync window, an evicted document) owes through the client's
	// expected-publication map alone. Drop that arm of the owing set and the
	// one open path takes the report meant for the closed one, loses its owed
	// send while its scan still runs, and a later send of other bytes can take
	// that scan's answer (the #6041 defect).
	it("a path closed with a send in flight still owes at a failure report", async () => {
		const { resetDegradationLedger, getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		resetDegradationLedger();
		const path = await import("node:path");
		const root = path.resolve(ROOT);
		const [a, b] = ["a.ts", "b.ts"].map((name) => path.join(root, name));
		const wire = await inProcessClient("opengrep-aux", root);
		const owed = (file: string) =>
			wire.client.getAnswerBacklogForPath?.(file).owedSends;
		await wire.client.notify.open(a, DIRTY, "typescript");
		await wire.client.notify.open(b, DIRTY, "typescript");
		await wire.client.closeDocument(b);
		expect([owed(a), owed(b)]).toEqual([1, 1]);
		wire.notify("telemetry/event", SCAN_FAILED);
		await waitFor(
			() =>
				getDegradationSummary().find(
					(group) => group.kind === "lsp-scan-failure-unattributed",
				)?.count,
			(count) => count === 1,
		);
		// Two paths owe, so the report counts for neither.
		expect([owed(a), owed(b)]).toEqual([1, 1]);
	}, 15_000);

	// #6060 review F16 (CodeRabbit): a stored publication can turn unattributed
	// after the auxiliary's outcome row read `answered` and before the merge,
	// when later touches of the path send other bytes during the silence gate's
	// await. The merge then drops the auxiliary's findings; the result must name
	// it unconfirmed, not claim it confirmed with the findings missing.
	it("a publication that turns unattributed before the merge leaves the auxiliary unconfirmed", async () => {
		stopFastClock();
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "300");
		const { last, auxMessages, lastAuxOutcome } = await touches(
			"with-auxiliary",
			[DIRTY, CLEAN],
			(touch, publish) => publish(touch === 2 ? [AUX_FINDING] : []),
			() => false,
			{
				primaryId: "marksman",
				primaryCapabilities: { textDocumentSync: 1, hoverProvider: true },
				primaryDiagnostics: (touch) => (touch === 2 ? undefined : []),
				inGate: async (touch, { send, publish, unattributed }) => {
					if (touch !== 2) return;
					// Two later touches send other bytes, then one scan answers.
					await send(DIRTY);
					await send("const z = 1;\n");
					publish([]);
					await waitFor(unattributed, (mark) => mark === true);
				},
			},
		);
		expect(lastAuxOutcome).toBe("answered");
		expect(auxMessages).toEqual([]);
		expect(last?.unconfirmedServerIds).toEqual(["opengrep-aux"]);
	}, 15_000);
});

describe("#6172 cold-spawn racing tsserver sync deadline", () => {
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
	});
	afterEach(() => {
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		vi.unstubAllEnvs();
	});

	function recordingClient(bounds: Array<number | undefined>) {
		const push = gatedPromise<undefined>();
		return makeClient({
			executeReadOnlyCommand: vi.fn(
				async (
					_command: string,
					_args: unknown[],
					bound?: { timeoutMs?: number },
				) => {
					bounds.push(bound?.timeoutMs);
					return {
						executed: true,
						result: { success: true, body: [] },
					};
				},
			),
			waitForDiagnostics: vi.fn(() => push.promise),
		});
	}

	it("a touch that spawned the typescript client lets the racing sync run past the 1000 ms push budget to the row's cold bound, and its lsp_touch_file row names the server (#6172)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const bounds: Array<number | undefined> = [];
		createLSPClient.mockResolvedValue(recordingClient(bounds));
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
		const latency = await import("../../../clients/latency-logger.js");
		await latency.flushLatencyLog();
		const { readNdjsonRows } = await import("../../support/ndjson-rows.js");
		const initial = readNdjsonRows(latency.getLatencyLogPath()).rows.length;
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const result = await new LSPService().touchFile(FILE, "const x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 5000,
			source: "test-6172-cold-spawn",
		});
		expect(result?.inconclusive).toBeFalsy();
		expect(bounds.length).toBeGreaterThan(0);
		// First sync sub-command bound: push budget is 1000 ms; the cold-spawn
		// race runs to the typescript row's measured cold bound (less the
		// time the touch took to arm), read from the strategy owner.
		const coldBoundMs = getStrategy("typescript").coldSpawnSyncConfirmMs!;
		expect(bounds[0]).toBeGreaterThan(coldBoundMs - 1000);
		expect(bounds[0]).toBeLessThanOrEqual(coldBoundMs);
		await latency.flushLatencyLog();
		const rows = readNdjsonRows(latency.getLatencyLogPath()).rows.slice(
			initial,
		);
		const touchRows = rows.filter(
			(row) =>
				(row as { phase?: string }).phase === "lsp_touch_file" &&
				(row as { metadata?: { source?: string } }).metadata?.source ===
					"test-6172-cold-spawn",
		);
		expect(touchRows.length).toBeGreaterThan(0);
		const last = touchRows[touchRows.length - 1] as {
			metadata?: { serverIds?: string[] };
		};
		expect(last.metadata?.serverIds).toEqual(["typescript"]);
	}, 15_000);

	it("a warm touch keeps the racing sync inside the 1000 ms push budget (#6172)", async () => {
		const bounds: Array<number | undefined> = [];
		createLSPClient.mockResolvedValue(recordingClient(bounds));
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await service.touchFile(FILE, "const x = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 5000,
			source: "test-6172-warm-first",
		});
		bounds.length = 0;
		const result = await service.touchFile(FILE, "const x = 2;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 5000,
			source: "test-6172-warm-second",
		});
		expect(result?.inconclusive).toBeFalsy();
		expect(bounds.length).toBeGreaterThan(0);
		expect(bounds[0]).toBeLessThanOrEqual(1000);
		expect(bounds[0]).toBeGreaterThan(0);
	}, 15_000);

	it("a touch that joined an earlier touch's spawn keeps the racing sync inside the 1000 ms push budget (#6172)", async () => {
		const bounds: Array<number | undefined> = [];
		const client = recordingClient(bounds);
		let spawnCalls = 0;
		let releaseSpawn!: () => void;
		const spawnGate = new Promise<void>((resolve) => {
			releaseSpawn = resolve;
		});
		createLSPClient.mockImplementation(async () => {
			spawnCalls += 1;
			await spawnGate;
			return client;
		});
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const starter = service.touchFile(FILE, "const x = 1;\n", {
			diagnostics: "none",
			clientScope: "primary",
			maxClientWaitMs: 50,
			source: "test-6172-starter",
		});
		await waitFor(
			() => spawnCalls,
			(n) => n >= 1,
		);
		const edit = service.touchFile(FILE, "const x = 2;\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			maxClientWaitMs: 5000,
			maxDiagnosticsWaitMs: 5000,
			source: "test-6172-joined",
		});
		// The starter's own 50 ms client-wait bound settling proves the edit
		// touch had its run at the single-flight acquisition (and joined it)
		// before the spawn is released.
		await starter;
		releaseSpawn();
		const result = await edit;
		expect(result?.inconclusive).toBeFalsy();
		expect(bounds.length).toBeGreaterThan(0);
		expect(bounds[0]).toBeLessThanOrEqual(1000);
		expect(bounds[0]).toBeGreaterThan(0);
	}, 15_000);
});
