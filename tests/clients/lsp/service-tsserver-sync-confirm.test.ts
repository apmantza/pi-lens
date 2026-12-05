/**
 * #707: per-edit path tsserver sync clean-confirm tests.
 *
 * Racing variant: for a tier-3 silent primary (classic typescript-language-
 * server), `touchFile` races the push wait against a grace-delayed
 * `typescript.tsserverRequest` sync confirm (grace default 300ms, tunable via
 * PI_LENS_TSSERVER_SYNC_GRACE_MS) — a clean file resolves at ~grace+RTT
 * instead of burning the full push-wait budget. An end-of-wait fallback still
 * covers the case where the race couldn't answer but the wait timed out empty.
 *
 * End-of-wait fallback tests (push wait resolves before the grace, so the
 * race is decided by push and the fallback fires on the timed-out empty
 * result):
 *   1. clean TS file — sync returns empty body → confirmed, inconclusive=false
 *   2. dirty TS file — sync returns diagnostics → confirmed, findings surfaced
 *   3. non-typescript server — sync never attempted
 *   4. push arrives before timeout — sync never attempted (not a timeout case)
 *   5. sync fails (throws) — falls through to inconclusive behavior unchanged
 *   6. command not advertised — falls through to inconclusive behavior
 *
 * Racing tests (grace pinned low via PI_LENS_TSSERVER_SYNC_GRACE_MS):
 *   a. clean file — sync confirm resolves the touch WELL UNDER the wait budget
 *   b. push arriving before the grace — no sync request ever goes out
 *   c. sync failing mid-race — wait runs to its budget, end-of-wait fallback
 *      still gets its shot (also fails → inconclusive preserved)
 *   d. dirty-file sync winner — findings surfaced, not discarded
 */

// flake-shape: service-double — a language-server client is a spawned
// process; the #707 sync-confirm race and the R8 aux-grace race are driven by
// what the client's wait resolves and when its sync commands answer, which
// the cases script while the push phase runs the real clientWaitForDiagnostics
// over a real state (#5895 r6).
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { gatedPromise } from "../../support/fault-injection.js";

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
	// The CLIENT's executeCommand is called as executeCommand(command, args)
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
	return {
		serverId: "typescript",
		root: "C:/repo",
		isAlive: () => true,
		shutdown: async () => {},
		getWorkspaceDiagnosticsSupport: () => ({
			advertised: false,
			mode: "push-only" as const,
			diagnosticProviderKind: "none",
		}),
		getOperationSupport: () => ({}),
		getAdvertisedCommands: () => ["typescript.tsserverRequest"],
		getLaunchVariant: () => undefined, // classic (not native-ts7)
		getRawCapabilityKeys: () => [],
		diagnosticsVersion: 0,
		notify: {
			open: vi.fn().mockResolvedValue(undefined),
		},
		// waitForDiagnostics resolves after a delay to simulate the timeout path.
		// Default: resolves immediately (no diagnostics will land anyway).
		waitForDiagnostics: vi.fn().mockResolvedValue(undefined),
		getDiagnostics: vi.fn(() => []),
		getAllDiagnostics: () => new Map(),
		...overrides,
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
		delete process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS;
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		delete process.env.PI_LENS_AUX_GRACE_MS;
	});

	afterEach(() => {
		delete process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS;
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		delete process.env.PI_LENS_AUX_GRACE_MS;
		vi.restoreAllMocks();
	});

	it("clean TS file: sync returns empty body → confirmed clean, inconclusive=false", async () => {
		const client = makeClient({
			executeCommand: makeSyncResponse({}), // empty bodies → clean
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

	it("dirty TS file: sync returns diagnostics → confirmed with findings, inconclusive=false", async () => {
		const syncDiag = {
			message: "Type 'number' is not assignable to type 'string'.",
			category: "error",
			code: 2322,
			startLocation: { line: 1, offset: 5 },
			endLocation: { line: 1, offset: 10 },
		};
		const client = makeClient({
			executeCommand: makeSyncResponse({ semanticDiagnosticsSync: [syncDiag] }),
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
	});

	// Recurrence (#4495 review F2): the cascade's command-pull path (#4485)
	// relies on this confirm for a classic tsserver neighbour, and no CI test
	// sent a touch shaped like the cascade's; switching the confirm off for
	// `source: "cascade"` survived 402 tests. The options are the in-lane
	// compute's waiting touch (clients/dispatch/integration.ts, the
	// `nameUnansweredPrimaries` touchFile).
	it(
		"a cascade-shaped waiting touch gets the sync answer for a classic tsserver neighbour",
		{ timeout: 3_000 },
		async () => {
			const syncDiag = {
				message: "Type 'number' is not assignable to type 'string'.",
				category: "error",
				code: 2322,
				startLocation: { line: 1, offset: 5 },
				endLocation: { line: 1, offset: 10 },
			};
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "25";
			const executeCommand = makeSyncResponse({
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
					executeCommand,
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

			expect(executeCommand).toHaveBeenCalled();
			expect(result?.diags).toHaveLength(1);
			expect(result?.diags[0]?.message).toContain(
				"not assignable to type 'string'",
			);
			expect(result?.inconclusive).toBeFalsy();
		},
	);

	it("non-typescript server (gopls): sync is never attempted", async () => {
		// gopls is push-only but NOT silentOnClean — tier3-silent check won't fire
		const executeCommand = vi.fn();
		const client = makeClient({
			serverId: "gopls",
			executeCommand,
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
		expect(executeCommand).not.toHaveBeenCalled();
		// result may be inconclusive (timeout), that's fine — we just verify no sync
	});

	it("push diagnostics arrive before timeout: sync never attempted", async () => {
		const executeCommand = vi.fn();
		const diag = {
			severity: 1 as const,
			message: "error from push",
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 5 },
			},
		};
		const client = makeClient({
			executeCommand,
			// waitForDiagnostics resolves fast (push arrived)
			waitForDiagnostics: vi.fn().mockResolvedValue(undefined),
			getDiagnostics: vi.fn(() => [diag]),
		});
		createLSPClient.mockResolvedValue(client);
		getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		// Long enough wait that push "arrives" (getDiagnostics returns non-empty)
		// and the timeout doesn't trigger.
		const result = await service.touchFile(FILE, "const x: string = 1;\n", {
			clientScope: "primary",
			diagnostics: "document",
			collectDiagnostics: true,
			maxDiagnosticsWaitMs: 5000, // large — push arrives well within budget
			source: "test-707-push-wins",
		});

		// The wait resolves before the budget — no timeout, so no sync call
		expect(executeCommand).not.toHaveBeenCalled();
		expect(result).toBeDefined();
		expect(result!.diags.length).toBeGreaterThan(0);
	});

	it("sync executeCommand throws: falls through to inconclusive behavior", async () => {
		const client = makeClient({
			executeCommand: vi.fn().mockRejectedValue(new Error("No Project.")),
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
		const executeCommand = vi.fn();
		const client = makeClient({
			getAdvertisedCommands: () => [], // no tsserverRequest
			executeCommand,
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

		expect(executeCommand).not.toHaveBeenCalled();
		if (result !== undefined) {
			expect(result?.inconclusive).toBe(true);
		}
	});

	// --- Racing variant (#707 upgrade): the sync confirm races the push wait ---

	describe("racing sync confirm", () => {
		it("clean file: racing sync confirm resolves the touch WELL UNDER the wait budget", async () => {
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "25";
			const client = makeClient({
				executeCommand: makeSyncResponse({}), // empty bodies → confirmed clean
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

			// The sync confirm answers at ~grace(25ms)+RTT — far below the 1000ms
			// budget the pinned push wait would otherwise burn in full.
			expect(elapsed).toBeLessThan(800);
			expect(result).toBeDefined();
			expect(result?.diags).toEqual([]);
			expect(result?.inconclusive).toBeFalsy();
		});

		it("fresh empty publication before grace: does not launch the sync racer", async () => {
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "10";
			const executeCommand = vi.fn();
			const client = makeClient({
				executeCommand,
				waitForDiagnostics: vi.fn(
					() => new Promise((resolve) => setTimeout(resolve, 80)),
				),
				getAllDiagnostics: () =>
					new Map([[normalizeMapKey(FILE), { diags: [], ts: Date.now() }]]),
			});
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();

			const result = await service.touchFile(FILE, "const x = 1;\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				maxDiagnosticsWaitMs: 5000,
				source: "test-2161-fresh-clean-publication",
			});

			expect(executeCommand).not.toHaveBeenCalled();
			expect(result?.diags).toEqual([]);
		});

		it("stale empty publication before grace: launches the sync racer", async () => {
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "10";
			const executeCommand = vi.fn();
			const stalePublishedAt = Date.now() - 1_000;
			const client = makeClient({
				executeCommand: executeCommand.mockImplementation(makeSyncResponse({})),
				waitForDiagnostics: vi.fn(() => new Promise(() => {})), // push pinned
				getAllDiagnostics: () =>
					new Map([
						[normalizeMapKey(FILE), { diags: [], ts: stalePublishedAt }],
					]),
			});
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);

			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();

			const result = await service.touchFile(FILE, "missingSymbol();\n", {
				clientScope: "primary",
				diagnostics: "document",
				collectDiagnostics: true,
				maxDiagnosticsWaitMs: 5000,
				source: "test-2161-stale-clean-publication",
			});

			expect(executeCommand).toHaveBeenCalled();
			expect(result?.diags).toEqual([]);
		});

		it("dirty file: racing sync winner surfaces the diagnostics, not discarded", async () => {
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "25";
			const syncDiag = {
				message: "Cannot find name 'missingSymbol'.",
				category: "error",
				code: 2304,
				startLocation: { line: 3, offset: 1 },
				endLocation: { line: 3, offset: 14 },
			};
			const client = makeClient({
				executeCommand: makeSyncResponse({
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

		it("push arriving before the grace: no sync request ever goes out", async () => {
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "40";
			const executeCommand = vi.fn();
			const diag = {
				severity: 1 as const,
				message: "error from push",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 5 },
				},
			};
			const client = makeClient({
				executeCommand,
				// Push publishes almost immediately — well before the 40ms grace.
				waitForDiagnostics: vi.fn(
					() => new Promise((resolve) => setTimeout(resolve, 5)),
				),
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
				maxDiagnosticsWaitMs: 5000,
				source: "test-707-race-push-first",
			});

			// Wait past the grace so the racer's timer has definitely fired — it
			// must see the settled push wait and bail without a sync request.
			await new Promise((resolve) => setTimeout(resolve, 80));

			expect(executeCommand).not.toHaveBeenCalled();
			expect(result).toBeDefined();
			expect(result!.diags.length).toBe(1);
			expect(result?.inconclusive).toBeFalsy();
		});

		it("sync failing mid-race: wait runs to its budget, end-of-wait fallback fires and inconclusive is preserved", async () => {
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "10";
			const executeCommand = vi
				.fn()
				.mockRejectedValue(new Error("No Project."));
			const client = makeClient({
				executeCommand,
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
			// The racing attempt tried (executeCommand called), then the
			// end-of-wait fallback tried again — both failed, so today's
			// inconclusive behavior is preserved.
			expect(executeCommand).toHaveBeenCalled();
			expect(result).toBeDefined();
			expect(result?.inconclusive).toBe(true);
		});

		// #4907: Node arms a timer delay above 2^31-1 ms (24.8 days) as 1 ms, so a
		// 30-day PI_LENS_TSSERVER_SYNC_GRACE_MS raced the sync confirm against the
		// push at once and the head start the grace exists to give was gone. The
		// reader keeps its parse (zero is a value); only the delay is clamped.
		it("a thirty-day grace is armed at the timer ceiling, not 1 ms", async () => {
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "2592000000";
			const pushWait = gatedPromise<undefined>();
			const client = makeClient({
				executeCommand: makeSyncResponse({}),
				waitForDiagnostics: vi.fn(() => pushWait.promise),
			});
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			// Record each armed delay; arm a short real timer in place of a long one
			// so the race resolves and the case does not hold a 24-day wait.
			const real = globalThis.setTimeout;
			const delays: number[] = [];
			const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
				handler: () => void,
				ms?: number,
			) => {
				delays.push(Number(ms));
				return real(handler, Number(ms) >= 2_000_000_000 ? 5 : ms);
			}) as unknown as typeof setTimeout);
			try {
				await service.touchFile(FILE, "const x = 1;\n", {
					clientScope: "primary",
					diagnostics: "document",
					collectDiagnostics: true,
					maxDiagnosticsWaitMs: 5000,
					source: "test-4907-grace-ceiling",
				});
			} finally {
				spy.mockRestore();
				pushWait.resolve(undefined);
			}

			expect(delays).toContain(2_147_483_647);
			expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
		});

		// #5895 r6 (CodeRabbit on 3610562da): when the sync confirm WINS the
		// race, the losing push wait must not keep its deadline timer, its
		// debounce timer or its two emitter listeners armed. Before the ceiling
		// clamp a 30-day PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS armed as 1 ms and
		// died at once; clamped, the loser held a referenced 24.8-day timer that
		// kept a one-shot process alive after touchFile returned. The wait
		// settles "cancelled" — not a timeout, no budget-exhaustion record. The
		// push phase here is the REAL `clientWaitForDiagnostics` over
		// `createMockState`; only the JSON-RPC layer is a double.
		it("a sync-confirm win cancels the losing push wait's timer and listeners", async () => {
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "20";
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "2592000000";
			const { clientWaitForDiagnostics } =
				await import("../../../clients/lsp/client.js");
			const { createMockState } = await import("./mock-client-state.js");
			const state = createMockState();
			let pushOutcome:
				| "answered"
				| "deadline-expired"
				| "cancelled"
				| undefined;
			const client = makeClient({
				// A real client always answers with a number, so the touch takes the
				// baseline-finite wait branch — the common production shape.
				getDiagnosticsVersionForPath: () => 0,
				executeCommand: makeSyncResponse({}), // empty bodies → clean confirm
				waitForDiagnostics: vi.fn(
					async (
						filePath: string,
						timeoutMs: number,
						options?: { cancelSignal?: AbortSignal },
					) => {
						const outcome = await clientWaitForDiagnostics(
							state,
							filePath,
							timeoutMs,
							options,
						);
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
			const armed = new Map<unknown, number>();
			const cleared = new Set<unknown>();
			globalThis.setTimeout = ((handler: () => void, ms?: number) => {
				const timer = fakeSetTimeout(handler, ms);
				armed.set(timer, Number(ms));
				return timer;
			}) as unknown as typeof setTimeout;
			globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
				if (timer) cleared.add(timer);
				return fakeClearTimeout(timer);
			}) as unknown as typeof clearTimeout;
			try {
				const touch = service.touchFile(FILE, "const x = 1;\n", {
					clientScope: "primary",
					diagnostics: "document",
					collectDiagnostics: true,
					// no maxDiagnosticsWaitMs/maxClientWaitMs: the 30-day env budget
					// is the per-server wait budget, clamped to 2_147_483_647 ms.
					source: "test-5895-r6-push-cancel",
				});
				// The grace elapses, the sync confirm answers clean, the race
				// settles on the sync result and touchFile returns.
				await vi.advanceTimersByTimeAsync(100);
				const result = await touch;

				// The sync confirm still decides the touch (a clean confirm).
				expect(result).toBeDefined();
				expect(result?.inconclusive).toBeFalsy();
				// The losing push wait settled cancelled — not a timeout.
				expect(pushOutcome).toBe("cancelled");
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
				// And no live listener either: the wait detached both of its own.
				expect(state.diagnosticEmitter.eventNames()).toEqual([]);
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
		// The aux push phase here is the REAL `clientWaitForDiagnostics` over
		// `createMockState`; only the JSON-RPC layer is a double.
		it("an aux cut off by the grace leaves its push wait cancelled and cleared", async () => {
			process.env.PI_LENS_AUX_GRACE_MS = "50";
			process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "2592000000";
			const { clientWaitForDiagnostics } =
				await import("../../../clients/lsp/client.js");
			const { createMockState } = await import("./mock-client-state.js");
			const auxState = createMockState();
			let auxPushOutcome:
				| "answered"
				| "deadline-expired"
				| "cancelled"
				| undefined;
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
				getDiagnosticsVersionForPath: () => 0,
				notify: {
					open: vi.fn().mockResolvedValue(undefined),
					announceCreated: vi.fn(),
				},
				waitForDiagnostics: vi.fn(
					async (
						filePath: string,
						timeoutMs: number,
						options?: { cancelSignal?: AbortSignal },
					) => {
						const outcome = await clientWaitForDiagnostics(
							auxState,
							filePath,
							timeoutMs,
							options,
						);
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
			try {
				globalThis.setTimeout = ((handler: () => void, ms?: number) => {
					const timer = fakeSetTimeout(handler, ms);
					armed.set(timer, Number(ms));
					return timer;
				}) as unknown as typeof setTimeout;
				globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
					if (timer) cleared.add(timer);
					return fakeClearTimeout(timer);
				}) as unknown as typeof clearTimeout;
				await service.getClientsForFile(FILE);
				createLSPClient.mockReset();
				await vi.advanceTimersByTimeAsync(10);

				const touch = service.touchFile(FILE, "const x = 1;\n", {
					clientScope: "with-auxiliary",
					auxiliaryServerIds: ["opengrep-aux"],
					collectDiagnostics: true,
					diagnostics: "document",
					source: "test-5895-r6-aux-cancel",
				});
				// The primary answers at once; the grace (50 ms) then cuts the aux.
				await vi.advanceTimersByTimeAsync(120);
				await touch;

				// The losing aux wait settled cancelled — not a timeout.
				expect(auxPushOutcome).toBe("cancelled");
				// The aux's (ceiling-clamped) deadline timer was armed and left
				// cleared; no live listener survives on the aux state either.
				const ceilingTimers = [...armed.entries()].filter(
					([, ms]) => ms === CEILING,
				);
				expect(ceilingTimers).toHaveLength(1);
				expect(cleared.has(ceilingTimers[0]![0])).toBe(true);
				const survivors = [...armed.entries()].filter(
					([timer]) => !cleared.has(timer),
				);
				expect(survivors.map(([, ms]) => ms)).not.toContain(CEILING);
				expect(auxState.diagnosticEmitter.eventNames()).toEqual([]);
			} finally {
				for (const timer of armed.keys())
					fakeClearTimeout(timer as Parameters<typeof fakeClearTimeout>[0]);
				globalThis.setTimeout = realSetTimeout;
				globalThis.clearTimeout = realClearTimeout;
				vi.useRealTimers();
			}
		});

		// Recurrence: #4907 round 3, the race-timer sibling of `settleCascadeRuns`.
		// When the push won inside the grace, the racer's grace timer stayed
		// pending, holding the touch's closure for the whole grace: 1 ms with a
		// 30-day value before the ceiling clamp, 24.8 days after it.
		it("a push that wins inside the grace leaves no grace timer pending", async () => {
			process.env.PI_LENS_TSSERVER_SYNC_GRACE_MS = "2592000000";
			const executeCommand = vi.fn();
			const client = makeClient({
				executeCommand,
				waitForDiagnostics: vi.fn().mockResolvedValue(undefined),
			});
			createLSPClient.mockResolvedValue(client);
			getServersForFileWithConfig.mockReturnValue([makeServer("typescript")]);
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const real = globalThis.setTimeout;
			const realClear = globalThis.clearTimeout;
			const graceTimers: Array<ReturnType<typeof setTimeout>> = [];
			const cleared = new Set<unknown>();
			const armSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
				handler: () => void,
				ms?: number,
			) => {
				const timer = real(handler, ms);
				if (ms === 2_147_483_647) graceTimers.push(timer);
				return timer;
			}) as unknown as typeof setTimeout);
			const clearSpy = vi
				.spyOn(globalThis, "clearTimeout")
				.mockImplementation(((timer?: ReturnType<typeof setTimeout>) => {
					cleared.add(timer);
					realClear(timer);
				}) as unknown as typeof clearTimeout);
			try {
				await service.touchFile(FILE, "const x = 1;\n", {
					clientScope: "primary",
					diagnostics: "document",
					collectDiagnostics: true,
					maxDiagnosticsWaitMs: 5000,
					source: "test-4907-grace-cleared",
				});
			} finally {
				armSpy.mockRestore();
				clearSpy.mockRestore();
				for (const timer of graceTimers) clearTimeout(timer);
			}

			expect(executeCommand).not.toHaveBeenCalled();
			expect(graceTimers).toHaveLength(1);
			expect(cleared.has(graceTimers[0])).toBe(true);
		});
	});
});
