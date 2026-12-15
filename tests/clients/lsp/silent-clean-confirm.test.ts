/**
 * #799: a push-only server marked `silentOnClean` (`wait-policy/strategies.ts`)
 * publishes NOTHING on a clean file — there is no pull fallback and (unlike
 * typescript's tsserver sync commands, `tsserver-sync.ts`) no active
 * sync-confirm protocol either, so a clean touch used to burn its FULL wait
 * budget with zero signal either way and get reported `inconclusive`
 * (`diagnosticsTimedOut`), never `demonstratedReady`.
 *
 * `touchFile`'s generic clean-confirm gate (`clients/lsp/index.ts`, next to
 * the tsserver-specific sync-confirm block) closes that gap: a single-server
 * primary-scope touch whose notify write succeeded, whose wait ran its full
 * budget with no publish, and whose live capability snapshot classifies as
 * `tier3-silent` (`classifyCascadeWaitTier`, #458 — push-only AND
 * `silentOnClean`) is now CONFIRMED clean, not inconclusive. These tests
 * exercise that gate directly via `touchFile`, using marked push-only
 * strategies as concrete examples.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { removeTempDirSync } from "../test-utils.js";
import { scaledTestTimeout } from "../../support/test-timeout-scale.js";

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();

/** One pump of the fake-timer clock in the aggregate-wait case below (ms). */
const PUMP_STEP_MS = 50;
/**
 * How much REAL time that pump may spend before the case names its failure
 * (#4865 r1 F1). It cannot be virtual: the pump is what advances the virtual
 * clock, so a virtual budget is just the old turn count under a new name, and
 * real latency in a client mock spends none of it. `performance.now()` is a
 * real clock here because the case's `useFakeTimers` fakes only `setTimeout`,
 * `clearTimeout` and `Date`.
 */
const PUMP_REAL_BUDGET_MS = scaledTestTimeout(5_000);
/** The case's own Vitest budget: above the pump ceiling, so the pump reds first. */
const AGGREGATE_WAIT_TIMEOUT_MS = scaledTestTimeout(20_000);
vi.mock("../../../clients/lsp/client.js", () => ({ createLSPClient }));

function makeServer(id: string, ext: string, root: string) {
	return {
		id,
		name: id,
		extensions: [ext],
		idleEviction: "resident",
		root: async () => root,
		spawn: vi.fn(async () => ({ process: {}, source: "test" })),
	};
}

/**
 * #6055: a collecting touch never reads the silence of a client it started
 * itself as clean (its answer may be queued behind `initialize`). A case about
 * the gate on a running client starts the client first with a touch that waits
 * for nothing.
 */
async function startClients(
	service: { touchFile: (...args: never[]) => Promise<unknown> },
	filePath: string,
	content: string,
	clientScope: "primary" | "all",
): Promise<void> {
	await (
		service.touchFile as (
			filePath: string,
			content: string,
			options: Record<string, unknown>,
		) => Promise<unknown>
	)(filePath, content, {
		diagnostics: "none",
		clientScope,
		source: "test-start",
	});
}

/**
 * A push-only client that NEVER publishes diagnostics (mirrors a clean
 * markdown file against marksman) — `waitForDiagnostics` always resolves
 * `undefined` right at its deadline, exactly like a real client's wait
 * timing out with nothing having arrived.
 */
function makeSilentPushOnlyClient(serverId: string, root: string) {
	const waitCalls: Array<{ filePath: string; ms: number }> = [];
	// #4532 gap 9: the double answers the touch gate the way a real client does.
	// `sent` is the record its own `notify.open` builds; a case that replaces
	// `notify.open` with its own fake must write the record itself (see the
	// "#1253" block). The double holds no queue, so nothing is in flight.
	const sent = new Map<string, { hash: string }>();
	const open = vi.fn(async (filePath: string, content: string) => {
		sent.set(filePath, { hash: hashDiagnosticContent(content) });
	});
	return {
		client: {
			isAlive: () => true,
			shutdown: async () => {},
			getWorkspaceDiagnosticsSupport: () => ({
				advertised: false,
				mode: "push-only" as const,
				diagnosticProviderKind: "none",
			}),
			// #6055: a real client answers the gate's probe and its push-finding
			// record; this one never published, so it has nothing to withdraw.
			getOperationSupport: () => ({ workspaceSymbol: true }),
			hasUnwithdrawnPushFindings: vi.fn(() => false),
			getAdvertisedCommands: () => [],
			getRawCapabilityKeys: () => [],
			getLaunchVariant: () => undefined,
			serverId,
			root,
			getSentContent: (filePath: string) => sent.get(filePath),
			hasNotifyInFlight: () => false,
			notify: { open },
			waitForDiagnostics: vi.fn(
				async (
					filePath: string,
					ms: number,
				): Promise<void | "deadline-expired" | "answered"> => {
					waitCalls.push({ filePath, ms });
					await new Promise<void>((resolve) => {
						const t = setTimeout(resolve, ms);
						t.unref?.();
					});
					return undefined;
				},
			),
			getDiagnostics: vi.fn(() => []),
			// #814: never-publishes means nothing lands in the per-file cache
			// either — the aggregate gate's "still outstanding" check reads this
			// (`getAllDiagnostics().has(normalizedPath)`), same as the real
			// client's `clearDiagnosticsForPath`-then-nothing-arrived state.
			getAllDiagnostics: vi.fn(() => new Map()),
			// #1277: defaults to alive (matches the real client's "healthy
			// server" case, and `pingLiveness?.() ?? true`'s fallback for older
			// mocks that omit it entirely) — individual wedged-server tests
			// override this to `vi.fn().mockResolvedValue(false)`.
			pingLiveness: vi.fn().mockResolvedValue(true),
		},
		waitCalls,
	};
}

/**
 * #814: a server that DOES answer — either with real findings or a confirmed
 * empty result — resolving quickly regardless of the requested wait budget
 * (mirrors a fast push/pull confirmation, like `service-touch-collect.test.ts`'s
 * canned-resolve mocks). `getAllDiagnostics` reports a fresh per-file entry
 * (the same cache the real client clears on notify and repopulates on a real
 * publish/pull), which is exactly the "answered" signal the aggregate gate's
 * still-outstanding check relies on.
 */
function makePublishingClient(
	serverId: string,
	root: string,
	filePath: string,
	diagnostics: unknown[],
) {
	return {
		isAlive: () => true,
		shutdown: async () => {},
		getWorkspaceDiagnosticsSupport: () => ({
			advertised: false,
			mode: "push-only" as const,
			diagnosticProviderKind: "none",
		}),
		getOperationSupport: () => ({}),
		getAdvertisedCommands: () => [],
		getRawCapabilityKeys: () => [],
		getLaunchVariant: () => undefined,
		serverId,
		root,
		notify: { open: vi.fn(async () => {}) },
		waitForDiagnostics: vi.fn().mockResolvedValue(undefined),
		getDiagnostics: vi.fn(() => diagnostics),
		getAllDiagnostics: vi.fn(
			() =>
				new Map([
					[normalizeMapKey(filePath), { diags: diagnostics, ts: Date.now() }],
				]),
		),
	};
}

describe("touchFile silent-clean push-only confirm (#799)", () => {
	let tmp: string;
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-silent-clean-"));
		// Flat, tiny diagnostics-wait budget so the mocked servers' real
		// waitForDiagnostics sleep resolves in ~50ms instead of paying marksman's
		// real 1500ms strategy budget — keeps these tests fast without changing
		// the gate under test (readEnvDiagnosticsWaitMs, index.ts).
		process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "50";
	});
	afterEach(() => {
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		removeTempDirSync(tmp);
	});

	it("(a) a silent-clean push-only server (marksman) resolves quickly as CONFIRMED clean (0 diagnostics), not inconclusive", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman] : [],
		);
		const { client, waitCalls } = makeSilentPushOnlyClient("marksman", tmp);
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "# hi\n", "primary");

		const result = await service.touchFile(filePath, "# hi\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test",
		});

		// Confirmed clean: an empty array, and NOT flagged inconclusive.
		expect(Array.isArray(result?.diags)).toBe(true);
		expect(result?.diags).toHaveLength(0);
		expect((result as { inconclusive?: boolean }).inconclusive).toBeUndefined();
		expect(result?.confirmation).toBe("confirmed");

		// The env override (set in beforeEach) is what the wait actually pays
		// here — marksman's real 1500ms strategy budget is covered separately by
		// sweep-warmup.test.ts:128.
		expect(waitCalls.length).toBe(1);
		expect(waitCalls[0]!.ms).toBe(50);

		// A confirmed-clean touch marks the server demonstratedReady — proven
		// indirectly via ensureWarmForSweep treating a subsequent sweep as a
		// no-op (this is the #799 fix that stops repeat-sweep re-payment).
		const warmup = await service.ensureWarmForSweep(filePath);
		expect(warmup.performedWarmup).toBe(false);
		expect(warmup.failedServerIds).toEqual([]);
	});

	it("#3347: the newly marked lua strategy takes the tier-3 clean-confirm path", async () => {
		const filePath = path.join(tmp, "main.lua");
		fs.writeFileSync(filePath, "local value = 1\n");
		const lua = makeServer("lua", ".lua", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".lua") ? [lua] : [],
		);
		const { client, waitCalls } = makeSilentPushOnlyClient("lua", tmp);
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "local value = 1\n", "primary");
		const result = await service.touchFile(filePath, "local value = 1\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test-3347-lua",
		});

		// Independent production-path effect: a tier-3 decision confirms clean
		// despite the silent wait, and the requested strategy budget is passed to
		// the client instead of an unbounded fallback.
		expect(result?.confirmation).toBe("confirmed");
		expect(result?.diags).toEqual([]);
		expect(waitCalls).toHaveLength(1);
		expect(waitCalls[0]!.ms).toBe(50);
	});

	it("#1277: a WEDGED marksman (accepts the notify write, then never answers anything) stays INCONCLUSIVE, not confirmed clean", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman] : [],
		);
		const { client } = makeSilentPushOnlyClient("marksman", tmp);
		// The notify write is accepted (resolves normally) and the capability
		// snapshot still classifies this touch as tier3-silent — identical to
		// the genuinely-clean case in test (a) above. The only difference is
		// the server is wedged: it never answers ANY request, including the
		// #1277 liveness ping added by this gate. Pre-#1277 there was nothing
		// checking this and the touch would confirm clean anyway.
		client.pingLiveness = vi.fn().mockResolvedValue(false);
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "# hi\n", "primary");

		const result = await service.touchFile(filePath, "# hi\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test",
		});

		expect((result as { inconclusive?: boolean }).inconclusive).toBe(true);
		expect(result?.confirmation).toBeUndefined();
		expect(client.pingLiveness).toHaveBeenCalled();
	});

	it("a non-primary/multi-server touch does NOT take the SINGLE-SERVER silent-clean shortcut (stays inconclusive, matching pre-#799 behavior)", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		const typos = makeServer("typos", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman, typos] : [],
		);
		createLSPClient.mockImplementation(async (opts: { serverId: string }) => {
			return makeSilentPushOnlyClient(opts.serverId, tmp).client;
		});

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		const result = await service.touchFile(filePath, "# hi\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "all",
			source: "test",
		});

		// This #799 gate is scoped to `spawned.length === 1` and never fires
		// here. #814's generalized `clientScope: "all"` gate (see the describe
		// block below) DOES now consider multi-server "all" touches — but it
		// only resolves early when EVERY still-outstanding server is tier3-
		// silent, and `typos` is an ordinary push-only server (not marked
		// `silentOnClean`), so this touch still correctly stays inconclusive
		// rather than wrongly treating typos' silence as confirmed-clean.
		expect((result as { inconclusive?: boolean }).inconclusive).toBe(true);
	});
});

describe("touchFile capability-aware AGGREGATE wait (#814)", () => {
	let tmp: string;
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-silent-clean-agg-"),
		);
		// Flat, tiny diagnostics-wait budget so the mocked servers' real
		// waitForDiagnostics sleep resolves in ~50ms instead of paying their real
		// (1000-1500ms) strategy budgets — keeps these tests fast without
		// changing the gate under test (readEnvDiagnosticsWaitMs, index.ts).
		process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "50";
	});
	afterEach(() => {
		vi.useRealTimers();
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		removeTempDirSync(tmp);
	});

	it("(a) scope-all: one server publishes, the silent one doesn't — resolves as CONFIRMED clean (not inconclusive), publisher's diagnostics kept", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		const typos = makeServer("typos", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman, typos] : [],
		);
		const finding = {
			severity: 2 as const,
			message: "possible typo",
			range: {
				start: { line: 0, character: 2 },
				end: { line: 0, character: 4 },
			},
			source: "typos",
		};
		const attributedFinding = { ...finding, serverId: "typos" };
		createLSPClient.mockImplementation(async (opts: { serverId: string }) => {
			if (opts.serverId === "typos") {
				return makePublishingClient("typos", tmp, filePath, [finding]);
			}
			return makeSilentPushOnlyClient(opts.serverId, tmp).client;
		});

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "# hi\n", "all");

		const result = await service.touchFile(filePath, "# hi\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "all",
			source: "lens_diagnostics_full",
		});

		expect((result as { inconclusive?: boolean }).inconclusive).toBeUndefined();
		expect(result?.confirmation).toBe("confirmed");
		expect(result?.diags).toEqual([attributedFinding]);
	});

	it("#1277: scope-all — the still-outstanding silent server is WEDGED (fails the liveness ping), so the touch stays INCONCLUSIVE even though the publishing sibling answered", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		const typos = makeServer("typos", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman, typos] : [],
		);
		const finding = {
			severity: 2 as const,
			message: "possible typo",
			range: {
				start: { line: 0, character: 2 },
				end: { line: 0, character: 4 },
			},
			source: "typos",
		};
		createLSPClient.mockImplementation(async (opts: { serverId: string }) => {
			if (opts.serverId === "typos") {
				return makePublishingClient("typos", tmp, filePath, [finding]);
			}
			// marksman: notify write accepted, wait times out with nothing
			// published (identical to the genuinely-clean case in test (a)
			// above) — but it is wedged, so the #1277 liveness ping never
			// answers either.
			const { client } = makeSilentPushOnlyClient("marksman", tmp);
			client.pingLiveness = vi.fn().mockResolvedValue(false);
			return client;
		});

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "# hi\n", "all");

		const result = await service.touchFile(filePath, "# hi\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "all",
			source: "lens_diagnostics_full",
		});

		expect((result as { inconclusive?: boolean }).inconclusive).toBe(true);
		expect(result?.confirmation).toBeUndefined();
	});

	it("(b) scope-all: the silent server's notify write TIMED OUT — falls back to today's timeout/inconclusive behavior", async () => {
		const prev = process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS;
		process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS = "50";
		try {
			const filePath = path.join(tmp, "a.md");
			fs.writeFileSync(filePath, "# hi\n");
			const marksman = makeServer("marksman", ".md", tmp);
			const typos = makeServer("typos", ".md", tmp);
			getServersForFileWithConfig.mockImplementation((fp: string) =>
				fp.endsWith(".md") ? [marksman, typos] : [],
			);
			const finding = {
				severity: 2 as const,
				message: "possible typo",
				range: {
					start: { line: 0, character: 2 },
					end: { line: 0, character: 4 },
				},
				source: "typos",
			};
			createLSPClient.mockImplementation(async (opts: { serverId: string }) => {
				if (opts.serverId === "typos") {
					return makePublishingClient("typos", tmp, filePath, [finding]);
				}
				// marksman's notify.open never resolves — the write itself
				// never lands, so its silence has no basis to be read as
				// "saw the file and stayed quiet because it's clean".
				const { client } = makeSilentPushOnlyClient("marksman", tmp);
				client.notify.open = vi.fn(() => new Promise(() => {}));
				return client;
			});

			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			await startClients(service, filePath, "# hi\n", "all");

			const result = await service.touchFile(filePath, "# hi\n", {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "all",
				source: "lens_diagnostics_full",
			});

			expect((result as { inconclusive?: boolean }).inconclusive).toBe(true);
			expect(result?.confirmation).toBeUndefined();
		} finally {
			if (prev === undefined) delete process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS;
			else process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS = prev;
		}
	});

	it("(c) scope-all: an ordinary push-only (non-silentOnClean) straggler still runs to cap and stays inconclusive — no behavior change", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		const typos = makeServer("typos", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman, typos] : [],
		);
		// Both servers are silent — marksman IS tier3-silent, but typos is an
		// ordinary push-only server (no `silentOnClean` marker in
		// wait-policy/strategies.ts), so its silence is genuinely ambiguous and must
		// not be treated as confirmed-clean.
		createLSPClient.mockImplementation(async (opts: { serverId: string }) => {
			return makeSilentPushOnlyClient(opts.serverId, tmp).client;
		});

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "# hi\n", "all");

		const result = await service.touchFile(filePath, "# hi\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "all",
			source: "lens_diagnostics_full",
		});

		expect((result as { inconclusive?: boolean }).inconclusive).toBe(true);
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		// #3952: both servers here declare `idleEviction: "resident"`, so the
		// touch also records one `lsp-idle-eviction-declined` row per server
		// (a declaration, not a timer that failed). This case is about the
		// timeout verdict, so it asserts its own group and admits the decline
		// row by name rather than pinning the ledger to one kind.
		expect(getDegradationSummary()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "lsp-diagnostics-timeout",
					count: 2,
					latestReasons: expect.arrayContaining([
						expect.objectContaining({ subject: "marksman" }),
						expect.objectContaining({ subject: "typos" }),
					]),
				}),
				expect.objectContaining({
					kind: "lsp-idle-eviction-declined",
					count: 2,
				}),
			]),
		);
	});

	it(
		"(d) scope-all: EVERY spawned server is silent+tier3-silent — resolves at the max of their budgets as CONFIRMED clean",
		async () => {
			// This test asserts the REAL per-server strategy budgets (marksman
			// 1500ms, typescript 1000ms) are what get paid — undo the describe's
			// env override so it isn't flattened to 50ms like its siblings.
			delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
			const filePath = path.join(tmp, "a.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");
			const marksman = makeServer("marksman", ".ts", tmp);
			const typescript = makeServer("typescript", ".ts", tmp);
			getServersForFileWithConfig.mockImplementation((fp: string) =>
				fp.endsWith(".ts") ? [marksman, typescript] : [],
			);
			createLSPClient.mockImplementation(async (opts: { serverId: string }) => {
				return makeSilentPushOnlyClient(opts.serverId, tmp).client;
			});

			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			await startClients(service, filePath, "const x = 1;\n", "all");

			// The stubs' silent waits sleep on the faked setTimeout; setImmediate
			// stays real so the touch's own file I/O can interleave with the pump.
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			const startedAt = Date.now();
			// Stamped by the settlement observer below, and only a resolved settlement
			// reaches the elapsed assertion (a rejection throws at `await touch`), so the
			// initial value never reaches a comparison.
			let finishedAt: number | undefined;
			// Recorded on EITHER side of the settlement, so a rejection leaves the pump
			// immediately (and carries an observer) instead of spinning the whole real
			// budget and surfacing a pump-timeout message over the rejection reason.
			let settlement: "pending" | "resolved" | "rejected" = "pending";
			const touch = service
				.touchFile(filePath, "const x = 1;\n", {
					diagnostics: "document",
					collectDiagnostics: true,
					clientScope: "all",
					source: "lens_diagnostics_full",
				})
				.then(
					(outcome) => {
						settlement = "resolved";
						finishedAt = Date.now();
						return outcome;
					},
					(failure) => {
						settlement = "rejected";
						throw failure;
					},
				);
			// Shape 86 (#4865 r1 F1): the ceiling is a REAL clock. `Date` is faked
			// here, so bounding the pump by `Date.now()` would leave the old `step <
			// 100` in place under a new name: only this pump advances the virtual
			// clock, so any real latency inside the client mock spends none of that
			// budget and the loop still quits after 100 steps. `performance.now()` is
			// not in `toFake` above, so it keeps real time. The per-step
			// `setImmediate` stays (also not faked) so the touch's real file I/O still
			// interleaves with the pump, and the virtual `advanceTimersByTimeAsync`
			// stays because the stubs' silent waits sleep on the faked setTimeout.
			const pumpStartedAtReal = performance.now();
			const pumpEndsAtReal = pumpStartedAtReal + PUMP_REAL_BUDGET_MS;
			while (performance.now() < pumpEndsAtReal && settlement === "pending") {
				await vi.advanceTimersByTimeAsync(PUMP_STEP_MS);
				await new Promise((resolve) => setImmediate(resolve));
			}
			// A real-clock budget that runs out is a red here, not a hang: `touch`
			// would otherwise await a wait whose pump has stopped.
			if (settlement === "pending") {
				throw new Error(
					`aggregate touch never settled within the pump's real budget of ` +
						`${PUMP_REAL_BUDGET_MS}ms: ${Math.round(performance.now() - pumpStartedAtReal)}ms real, ` +
						`${Date.now() - startedAt}ms of it virtual`,
				);
			}
			const result = await touch;
			const elapsedMs = (finishedAt ?? Number.NaN) - startedAt;

			expect(Array.isArray(result?.diags)).toBe(true);
			expect(result?.diags).toHaveLength(0);
			expect(
				(result as { inconclusive?: boolean }).inconclusive,
			).toBeUndefined();
			expect(result?.confirmation).toBe("confirmed");
			// #6161: marksman's warm wait now ends at its measured 1300 ms quiet
			// window (MEASUREMENT.md) — the touch waits the max of the per-server
			// budgets (marksman 1300 over typescript 1000) and no longer burns
			// marksman's old full 1500 ms.
			expect(elapsedMs).toBeGreaterThanOrEqual(990);
			expect(elapsedMs).toBeLessThan(1490);
		},
		// Above the pump ceiling: an expired pump reds with its own message
		// (#4865 r1 F1) instead of Vitest's anonymous timeout.
		AGGREGATE_WAIT_TIMEOUT_MS,
	);

	it("(e) scope-all: classification throws — fails safe to today's timeout/inconclusive behavior", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman] : [],
		);
		createLSPClient.mockImplementation(async () => {
			const { client } = makeSilentPushOnlyClient("marksman", tmp);
			// Force the capability-snapshot probe (`getCapabilitySnapshots`,
			// which reads `getAdvertisedCommands()` per live client) to throw —
			// the gate's try/catch must fail safe to today's inconclusive
			// behavior rather than propagating the error.
			client.getAdvertisedCommands = () => {
				throw new Error("boom");
			};
			return client;
		});

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "# hi\n", "all");

		const result = await service.touchFile(filePath, "# hi\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "all",
			source: "lens_diagnostics_full",
		});

		expect((result as { inconclusive?: boolean }).inconclusive).toBe(true);
	});
});

/**
 * #1253: the touch debounce must not launder a FAILED notify write into a
 * later touch that looks fully delivered.
 *
 * `markTouched` records "these servers already have this content", and
 * `shouldSkipNotify` reads that record to skip the next touch's notify
 * entirely — which also leaves that next touch's `notifyWriteTimedOut` false.
 * Both silent-clean gates (#799 single-server, #814 aggregate) treat
 * `!notifyWriteTimedOut` as proof the server SAW the content, so recording a
 * write that never landed turned a silent server's ignorance into a confirmed
 * clean one debounce window later. Since #1253 that confirmation is carried
 * all the way out to `lsp_diagnostics` (`TouchFileResult.confirmation`), so
 * the laundering surfaces as a false "clean" file rather than being absorbed
 * by the tool's own unconfirmed fallback.
 */
describe("touch debounce after a failed notify write (#1253)", () => {
	let tmp: string;
	let prevNotifyBudget: string | undefined;
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-silent-clean-debounce-"),
		);
		process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "50";
		prevNotifyBudget = process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS;
		process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS = "50";
	});
	afterEach(() => {
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		if (prevNotifyBudget === undefined) {
			delete process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS;
		} else {
			process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS = prevNotifyBudget;
		}
		removeTempDirSync(tmp);
	});

	it("re-pushes (and stays inconclusive) instead of debouncing into a silent-clean confirm", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman] : [],
		);
		const { client } = makeSilentPushOnlyClient("marksman", tmp);
		// Every write stalls past the notify budget — the server never receives
		// the file, so its silence is never evidence of "clean".
		const open = vi.fn(() => new Promise(() => {}));
		client.notify.open = open as never;
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		const options = {
			diagnostics: "document" as const,
			collectDiagnostics: true as const,
			clientScope: "primary" as const,
			source: "test",
		};
		const first = await service.touchFile(filePath, "# hi\n", options);
		// Same content, well inside the 1500ms debounce window.
		const second = await service.touchFile(filePath, "# hi\n", options);

		expect((first as { inconclusive?: boolean }).inconclusive).toBe(true);
		expect(first?.confirmation).toBeUndefined();
		// The second touch must attempt the write again rather than assume the
		// first one landed.
		expect(open).toHaveBeenCalledTimes(2);
		expect((second as { inconclusive?: boolean }).inconclusive).toBe(true);
		expect(second?.confirmation).toBeUndefined();
	});

	it("still debounces the notify after a write that DID land", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman] : [],
		);
		const { client } = makeSilentPushOnlyClient("marksman", tmp);
		// The landed write records the bytes it carried, as the real client does.
		const sent = new Map<string, { hash: string }>();
		const open = vi.fn(async (filePath: string, content: string) => {
			sent.set(filePath, { hash: hashDiagnosticContent(content) });
		});
		client.notify.open = open as never;
		(client as { getSentContent?: unknown }).getSentContent = (
			filePath: string,
		) => sent.get(filePath);
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "# hi\n", "primary");

		const options = {
			diagnostics: "document" as const,
			collectDiagnostics: true as const,
			clientScope: "primary" as const,
			source: "test",
		};
		const first = await service.touchFile(filePath, "# hi\n", options);
		const second = await service.touchFile(filePath, "# hi\n", options);

		// One delivered push is enough for the debounce window — unchanged.
		expect(open).toHaveBeenCalledTimes(1);
		expect(first?.confirmation).toBe("confirmed");
		expect(second?.confirmation).toBe("confirmed");
	});
});

describe("touchFile silent quiet window (#6161)", () => {
	let tmp: string;
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-quiet-6161-"));
	});
	afterEach(() => {
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		removeTempDirSync(tmp);
	});

	it("a warm inherited marksman that stays silent ends its wait at the measured quiet window, confirmed clean (#6161 bullet 1)", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman] : [],
		);
		const { client, waitCalls } = makeSilentPushOnlyClient("marksman", tmp);
		// #6161 F1: deadline-faithful — resolve the typed outcome the real
		// client returns when its wait lapses with no publish, so the verdict
		// flows through the lapse fold and `judgeSilence`. An immediate
		// `undefined` would read confirmed from the answered path and never
		// reach the gate (shape 92: the double's shape is the producer's).
		client.waitForDiagnostics = vi.fn(async (fp: string, ms: number) => {
			waitCalls.push({ filePath: fp, ms });
			return "deadline-expired" as const;
		});
		createLSPClient.mockResolvedValue(client);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getRecentLoggedPhases } =
			await import("../../../clients/latency-logger.js");
		const service = new LSPService();
		await startClients(service, filePath, "# hi\n", "primary");
		const result = await service.touchFile(filePath, "# hi\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test-6161-warm",
		});
		expect(result?.confirmation).toBe("confirmed");
		expect(result?.diags).toEqual([]);
		expect(waitCalls).toHaveLength(1);
		// The measured window (MEASUREMENT.md, #6161 F2); full aggregate is 1500 ms.
		expect(waitCalls[0]!.ms).toBe(1300);
		expect(
			getRecentLoggedPhases().filter(
				(row) =>
					row.phase === "lsp_silent_clean_confirm" &&
					row.metadata?.source === "test-6161-warm",
			).length,
		).toBeGreaterThan(0);
	});

	it("a warm marksman finding published inside the quiet window still delivers inline (#6161 bullet 1)", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman] : [],
		);
		const { client, waitCalls } = makeSilentPushOnlyClient("marksman", tmp);
		const diag = {
			code: "2",
			message: "Link to non-existent document 'missing.md'",
			severity: 2 as const,
			range: {
				start: { line: 1, character: 0 },
				end: { line: 1, character: 10 },
			},
		};
		let published = false;
		client.waitForDiagnostics = vi.fn(async (fp: string, ms: number) => {
			waitCalls.push({ filePath: fp, ms });
			await new Promise((resolve) => setTimeout(resolve, 30));
			published = true;
			return "answered" as const;
		});
		client.getDiagnostics = vi.fn(() =>
			published ? [diag] : [],
		) as unknown as typeof client.getDiagnostics;
		client.getAllDiagnostics = vi.fn(() =>
			published
				? new Map([
						[normalizeMapKey(filePath), { diags: [diag], ts: Date.now() }],
					])
				: new Map(),
		);
		createLSPClient.mockResolvedValue(client);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "# hi\n", "primary");
		const result = await service.touchFile(filePath, "# hi\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test-6161-broken",
		});
		expect(waitCalls[0]!.ms).toBe(1300);
		expect(result?.diags).toHaveLength(1);
		expect(JSON.stringify(result?.diags)).toContain("missing.md");
	});

	it("a first edit touch that JOINS an earlier touch's marksman spawn confirms clean on silence, at the quiet window (#6161 bullet 2)", async () => {
		const filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		const marksman = makeServer("marksman", ".md", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".md") ? [marksman] : [],
		);
		const { client, waitCalls } = makeSilentPushOnlyClient("marksman", tmp);
		// #6161 F1: deadline-faithful (see the warm case) so `judgeSilence`
		// decides this verdict through the joined-spawn held clause.
		client.waitForDiagnostics = vi.fn(async (fp: string, ms: number) => {
			waitCalls.push({ filePath: fp, ms });
			return "deadline-expired" as const;
		});
		let releaseSpawn!: () => void;
		const spawnGate = new Promise<void>((resolve) => {
			releaseSpawn = resolve;
		});
		createLSPClient.mockImplementation(async () => {
			await spawnGate;
			return client;
		});
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getRecentLoggedPhases } =
			await import("../../../clients/latency-logger.js");
		const service = new LSPService();
		// The tool_call-style touch starts the spawn and stops waiting for it.
		const starter = service.touchFile(filePath, "# hi\n", {
			diagnostics: "none",
			clientScope: "primary",
			maxClientWaitMs: 50,
			source: "test-6161-starter",
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		const edit = service.touchFile(filePath, "# hi edited\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			maxClientWaitMs: 5000,
			source: "test-6161-edit",
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		releaseSpawn();
		const result = await edit;
		await starter;
		expect(result?.confirmation).toBe("confirmed");
		expect(result?.diags).toEqual([]);
		expect(waitCalls.length).toBeGreaterThan(0);
		expect(waitCalls[waitCalls.length - 1]!.ms).toBe(1300);
		expect(
			getRecentLoggedPhases().filter(
				(row) =>
					row.phase === "lsp_silent_clean_confirm" &&
					row.metadata?.source === "test-6161-edit",
			).length,
		).toBeGreaterThan(0);
	});

	it("lua keeps its full aggregate wait: the quiet window is measured per server, not inherited from silentOnClean (#6161 bullet 3)", async () => {
		const filePath = path.join(tmp, "main.lua");
		fs.writeFileSync(filePath, "local value = 1\n");
		const lua = makeServer("lua", ".lua", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".lua") ? [lua] : [],
		);
		const { client, waitCalls } = makeSilentPushOnlyClient("lua", tmp);
		// #6161 F1 sweep: deadline-faithful here too, so lua's confirmed
		// verdict also flows through `judgeSilence`, not the answered path.
		client.waitForDiagnostics = vi.fn(async (fp: string, ms: number) => {
			waitCalls.push({ filePath: fp, ms });
			return "deadline-expired" as const;
		});
		createLSPClient.mockResolvedValue(client);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		await startClients(service, filePath, "local value = 1\n", "primary");
		const result = await service.touchFile(filePath, "local value = 1\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test-6161-lua",
		});
		expect(result?.confirmation).toBe("confirmed");
		expect(waitCalls[0]!.ms).toBe(2000);
	});
});
