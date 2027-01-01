/**
 * session: drives pi-lens's real lifecycle handlers for the MCP path. The
 * handlers (handleSessionStart/handleTurnEnd) and the bootstrap bundle are
 * mocked — this asserts the deps wiring, the consume-bridge → tool result, and
 * that turn_end registers edited files into turn state.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../../clients/cache-manager.js";
import { installLspServiceDouble } from "../../support/lsp-service-seam.js";
import { gatedPromise } from "../../support/fault-injection.js";
import {
	_resetHostVersionFloorForTests,
	declareNoPiHost,
} from "../../../clients/host-version.js";
import { pinFixtureHome, removeTempDirSync } from "../test-utils.js";

const handleSessionStart = vi.hoisted(() =>
	vi.fn(async (_deps: unknown) => undefined),
);
const handleTurnEnd = vi.hoisted(() =>
	vi.fn(async (_deps: unknown) => undefined),
);
const stubClients = vi.hoisted(() => {
	const keys = [
		"ruffClient",
		"biomeClient",
		"knipClient",
		"todoScanner",
		"jscpdClient",
		"depChecker",
		"testRunnerClient",
		"complexityClient",
		"goClient",
		"govulncheckClient",
		"gitleaksClient",
		"trivyClient",
		"opengrepClient",
		"rustClient",
		"agentBehaviorClient",
	];
	return Object.fromEntries(keys.map((k) => [k, { __stub: k }]));
});

vi.mock("../../../clients/runtime-session.js", () => ({ handleSessionStart }));
vi.mock("../../../clients/runtime-turn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../clients/runtime-turn.js")
	>()),
	handleTurnEnd,
}));
vi.mock("../../../clients/bootstrap.js", async () => {
	const { bootstrapSeamMock } = await import("../../support/bootstrap-mock.js");
	return bootstrapSeamMock(async () => stubClients);
});
vi.mock("../../../clients/ast-grep-client.js", () => ({
	AstGrepClient: class {},
}));
// Hoisted (not inlined in the factory) so the delivery tests can make a consume
// THROW — the #1274 error path the two-phase protocol exists to survive.
const runtimeContext = vi.hoisted(() => ({
	acknowledgeTurnEndFindings: vi.fn(),
	acknowledgeTestFindings: vi.fn(),
	consumeSessionStartGuidance: vi.fn(() => ({
		messages: [{ role: "user", content: "PROJECT GUIDANCE" }],
	})),
	consumeTurnEndFindings: vi.fn(() => ({
		messages: [{ role: "user", content: "TURN ADVISORY" }],
	})),
	peekTurnEndFindings: vi.fn(() => ({
		messages: [{ role: "user", content: "TURN ADVISORY" }],
	})),
	consumeTestFindings: vi.fn(() => ({
		messages: [{ role: "user", content: "TESTS FAILED" }],
	})),
	peekTestFindings: vi.fn(() => ({
		messages: [{ role: "user", content: "TESTS FAILED" }],
	})),
}));
vi.mock("../../../clients/runtime-context.js", () => runtimeContext);

import {
	MCP_DELIVERY_ADDRESS,
	_peekInFlightIpcTurnEnds,
	_resetMcpSessionContext,
	_resetTurnEndChain,
	acknowledgeTurnEnd,
	captureMcpSessionGeneration,
	runSessionStart,
	runTurnEnd,
	runTurnEndForIpc,
	turnEndReply,
} from "../../../clients/mcp/session.js";
import { HOOK_WALL_BUDGET_MS } from "../../../clients/hook-budgets.js";
import { MCP_TURN_STATE_OWNER_ID } from "../../../clients/cache-manager.js";

let tmpDir: string;
let previousDataDir: string | undefined;

beforeEach(async () => {
	await installLspServiceDouble({ getAliveClientCount: () => 2 });
	previousDataDir = process.env.PILENS_DATA_DIR;
	handleSessionStart.mockClear();
	handleTurnEnd.mockClear();
	_resetMcpSessionContext();
	_resetTurnEndChain();
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-mcp-session-"));
	process.env.PILENS_DATA_DIR = path.join(tmpDir, "data");
});

afterEach(() => {
	vi.useRealTimers();
	if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
	else process.env.PILENS_DATA_DIR = previousDataDir;
	removeTempDirSync(tmpDir);
});

describe("runSessionStart", () => {
	it("forwards a complete deps bundle to handleSessionStart", async () => {
		await runSessionStart(tmpDir);

		expect(handleSessionStart).toHaveBeenCalledTimes(1);
		const deps = handleSessionStart.mock.calls[0][0] as Record<string, unknown>;
		expect(deps.ctxCwd).toBe(tmpDir);
		expect(typeof deps.getFlag).toBe("function");
		expect(deps.cacheManager).toBeDefined();
		expect(deps.runtime).toBeDefined();
		// The bootstrap clients travel through the ONE seam `SessionStartDeps`
		// now takes (#2467 review) — the MCP server has already loaded them, so
		// both of the seam's questions answer with the real bundle rather than
		// deferring. Asserting through the seam, not through fifteen forwarded
		// fields, is what makes a dropped client impossible instead of silent.
		const bootstrap = deps.bootstrap as {
			peek: () => unknown;
			request: (reason: string) => Promise<unknown>;
		};
		expect(bootstrap.peek()).toBe(stubClients);
		expect(await bootstrap.request("session-start-scans")).toBe(stubClients);
		expect(typeof deps.resetDispatchBaselines).toBe("function");
	});

	it("returns the consumed guidance and LSP client count", async () => {
		const outcome = await runSessionStart(tmpDir);
		expect(outcome.guidance).toBe("PROJECT GUIDANCE");
		expect(outcome.aliveLspClients).toBe(2);
		// No baseline computed yet on a fresh RuntimeCoordinator.
		expect(outcome.errorDebtBaseline).toBeUndefined();
	});

	it("reuses the MCP session context when config is unchanged and rebuilds it when config changes", async () => {
		await runSessionStart(tmpDir);
		await runTurnEnd(tmpDir);
		const startRuntime = (
			handleSessionStart.mock.calls[0][0] as { runtime: unknown }
		).runtime;
		const unchangedRuntime = (
			handleTurnEnd.mock.calls[0][0] as { runtime: unknown }
		).runtime;
		expect(unchangedRuntime).toBe(startRuntime);

		const sessionBeforeChange = captureMcpSessionGeneration();
		expect(sessionBeforeChange.isCurrent()).toBe(true);
		fs.writeFileSync(
			path.join(tmpDir, ".pi-lens.json"),
			JSON.stringify({ lsp: { warmFiles: ["src/index.ts"] } }),
		);
		await runTurnEnd(tmpDir);
		const changedRuntime = (
			handleTurnEnd.mock.calls[1][0] as { runtime: unknown }
		).runtime;
		expect(changedRuntime).not.toBe(startRuntime);
		expect(sessionBeforeChange.isCurrent()).toBe(false);
	});
});

describe("runTurnEnd", () => {
	it("registers edited files into turn state and returns findings", async () => {
		const file = path.join(tmpDir, "edited.ts");
		fs.writeFileSync(file, "export const a = 1;\nexport const b = 2;\n");

		const outcome = await runTurnEnd(tmpDir, [file]);

		expect(handleTurnEnd).toHaveBeenCalledTimes(1);
		expect(outcome.filesRegistered).toBe(1);
		expect(outcome.turnEnd).toBe("TURN ADVISORY");
		expect(outcome.tests).toBe("TESTS FAILED");

		// The file was written into turn state for the handler to pick up.
		const deps = handleTurnEnd.mock.calls[0][0] as {
			cacheManager: { readTurnState: (cwd: string) => { files: object } };
			host?: unknown;
		};
		const turnState = deps.cacheManager.readTurnState(tmpDir);
		expect(Object.keys(turnState.files).length).toBe(1);
		// #2535 F2: the MCP route must forward host:"mcp" into the real
		// handleTurnEnd seam, or every MCP turn-end advisory names the pi
		// tool. Removing the production discriminator must red this.
		expect(deps.host).toBe("mcp");
		// MCP delivery must classify provenance with the same live runtime as the
		// in-process context hook; omitting this argument made legacy/stale data
		// look current on one transport only. #4943 R2: and as the MCP host's
		// reader, its coordinator id and its one delivery address.
		expect(runtimeContext.consumeTurnEndFindings).toHaveBeenCalledWith(
			expect.anything(),
			tmpDir,
			expect.anything(),
			expect.stringMatching(/^lens-/),
			MCP_DELIVERY_ADDRESS,
		);
		expect(runtimeContext.consumeTestFindings).toHaveBeenCalledWith(
			expect.anything(),
			tmpDir,
			expect.anything(),
		);
	});

	it("skips unreadable files without counting them", async () => {
		const outcome = await runTurnEnd(tmpDir, [
			path.join(tmpDir, "does-not-exist.ts"),
		]);
		expect(outcome.filesRegistered).toBe(0);
		expect(handleTurnEnd).toHaveBeenCalledTimes(1);
	});

	// RECURRENCE GUARDED: shape 74. The `files` argument of the MCP turn-end
	// tool was joined onto the cwd with a bare `path.resolve`, so `@edited.ts`
	// and `~/edited.ts` named `<cwd>/@edited.ts` and `<cwd>/~/edited.ts`, read
	// as unreadable and dropped without a trace. The sibling MCP tools resolve
	// the same argument through `resolveHostToolPath`. The success case asserts
	// the worklist, not only the count, and keeps the file INSIDE the workspace:
	// `~/edited.ts` names the pinned home, so the workspace is that home. No pi
	// runs an MCP process (`declareNoPiHost`), so a leading `@` stays part of
	// the name (#6579).
	it.each([
		["@edited.ts", "@edited.ts"],
		["~/edited.ts", "edited.ts"],
	])(
		"registers the file a host spelling names: %s (shape 74)",
		async (spelling, named) => {
			const { home, restore } = pinFixtureHome("mcp-turn-end-host-path");
			declareNoPiHost();
			try {
				for (const file of ["edited.ts", "@edited.ts"])
					fs.writeFileSync(path.join(home, file), "export const a = 1;\n");
				const outcome = await runTurnEnd(home, [spelling]);
				expect(outcome.filesRegistered).toBe(1);
				const deps = handleTurnEnd.mock.calls[0][0] as {
					cacheManager: CacheManager;
				};
				expect(
					Object.keys(deps.cacheManager.readTurnState(home).files),
				).toEqual([named]);
			} finally {
				_resetHostVersionFloorForTests();
				restore();
			}
		},
	);

	// RECURRENCE GUARDED: Qodo MEDIUM on #5494 b599493fb. `registered++` ran
	// after `addModifiedRange` whether or not it kept the file, so a
	// `~/edited.ts` outside the workspace was reported as registered while the
	// cache manager's containment check (#2504) had dropped it from the
	// worklist: the count said 1, turn_end saw 0 files.
	it("does not count a host-spelled file outside the workspace (Qodo, #5494)", async () => {
		const { home, restore } = pinFixtureHome("mcp-turn-end-outside-cwd");
		try {
			fs.writeFileSync(path.join(home, "edited.ts"), "export const a = 1;\n");
			const outcome = await runTurnEnd(tmpDir, ["~/edited.ts"]);
			expect(outcome.filesRegistered).toBe(0);
			const deps = handleTurnEnd.mock.calls[0][0] as {
				cacheManager: CacheManager;
			};
			expect(deps.cacheManager.readTurnState(tmpDir).files).toEqual({});
		} finally {
			restore();
		}
	});

	// RECURRENCE GUARDED: #5987 (review F2). The tool counted the `files`
	// argument, so a no-argument turn end over the worklist the server had
	// registered itself answered `Turn-end over 0 file(s)`.
	it("counts the worklist a no-argument turn end covers (#5987)", async () => {
		const file = path.join(tmpDir, "auto.ts");
		fs.writeFileSync(file, "export const auto = 1;\n");
		new CacheManager(false).addModifiedRange(
			file,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			MCP_TURN_STATE_OWNER_ID,
			"mcp",
		);

		const outcome = await runTurnEnd(tmpDir, []);

		expect(outcome.filesRegistered).toBe(0);
		expect(outcome.filesCovered).toBe(1);
		expect(turnEndReply(outcome)).toEqual({
			text: "Turn-end over 1 file(s).\nTURN ADVISORY\n\nTests:\nTESTS FAILED",
			isError: false,
		});
	});

	// RECURRENCE GUARDED: #5987 acceptance. The 3 s wall answered with the
	// degraded outcome, which the tool printed as `Turn-end over 0 file(s)`
	// under `result ok` while the pass was still running.
	it("says the wall cut the pass and how many files it did not cover (#5987)", async () => {
		const file = path.join(tmpDir, "slow.ts");
		fs.writeFileSync(file, "export const slow = 1;\n");
		const gate = gatedPromise<undefined>();
		handleTurnEnd.mockImplementationOnce(() => gate.promise);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

		const pending = runTurnEnd(tmpDir, [file]);
		await vi.advanceTimersByTimeAsync(HOOK_WALL_BUDGET_MS.turn_end + 1);
		const outcome = await pending;
		gate.resolve(undefined);

		expect(outcome.cut).toEqual({
			budgetMs: HOOK_WALL_BUDGET_MS.turn_end,
			filesNotCovered: 1,
		});
		expect(turnEndReply(outcome)).toEqual({
			text: "Turn-end cut by its 3 s wall before it covered 1 file(s); the pass keeps running in the background.\nNo turn-end advisory.",
			isError: true,
		});
	});

	// RECURRENCE GUARDED: #6776. "Nothing was checked" is for a turn end that
	// covered no file and ran no test; after any work it would be false.
	it("says nothing was checked only when nothing was (#6776)", () => {
		const nothing = "Nothing was checked";
		const reply = (filesCovered: number, tests?: string) =>
			turnEndReply({
				filesRegistered: 0,
				filesCovered,
				...(tests !== undefined && { tests }),
			}).text;

		expect(reply(0)).toContain(nothing);
		expect(reply(1)).toBe("Turn-end over 1 file(s).\nNo turn-end advisory.");
		expect(reply(0, "TESTS FAILED")).not.toContain(nothing);
	});

	// RECURRENCE GUARDED: #5994 r2. The Stop-hook route builds its outcome on
	// its own branch; it counts the covered worklist too.
	it("counts the covered worklist on the Stop-hook route (#5987)", async () => {
		const file = path.join(tmpDir, "auto.ts");
		fs.writeFileSync(file, "export const auto = 1;\n");
		new CacheManager(false).addModifiedRange(
			file,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			MCP_TURN_STATE_OWNER_ID,
			"mcp",
		);
		runtimeContext.peekTurnEndFindings.mockReturnValueOnce({ messages: [] });
		runtimeContext.peekTestFindings.mockReturnValueOnce({ messages: [] });

		const delivery = await runTurnEndForIpc(tmpDir);

		expect(delivery.outcome.filesCovered).toBe(1);
	});

	// RECURRENCE GUARDED: #5987. A second MCP server beside a live one that
	// held the project worklist answered `Turn-end over 0 file(s)`: its file
	// was refused. The holder is a real live process (`process.ppid`).
	it("registers its file beside a live foreign worklist owner (#5987)", async () => {
		const cache = new CacheManager(false);
		const held = path.join(tmpDir, "held.ts");
		const mine = path.join(tmpDir, "mine.ts");
		fs.writeFileSync(held, "export const held = 1;\n");
		fs.writeFileSync(mine, "export const mine = 1;\n");
		cache.addModifiedRange(
			held,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			`mcp-${process.ppid}`,
			"mcp",
		);
		const state = cache.readTurnState(tmpDir);
		state.owner!.pid = process.ppid;
		cache.writeTurnState(state, tmpDir);

		const outcome = await runTurnEnd(tmpDir, [mine]);

		expect(outcome.filesRegistered).toBe(1);
		expect(Object.keys(cache.readTurnState(tmpDir).files)).toEqual(["held.ts"]);
	});

	// RECURRENCE GUARDED: #5994 r2 verify V3 (Greptile PRRT_kwDORt8rec7B_PjQ).
	// Once the envelope's holder exited, the access read `available` and the
	// reply said `Turn-end over 0 file(s)`, though the pass ran over and
	// cleared this server's own partition.
	it("counts its own partition after the envelope holder exited (#5987)", async () => {
		const cache = new CacheManager(false);
		const held = path.join(tmpDir, "held.ts");
		const mine = path.join(tmpDir, "mine.ts");
		fs.writeFileSync(held, "export const held = 1;\n");
		fs.writeFileSync(mine, "export const mine = 1;\n");
		cache.addModifiedRange(
			held,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			`mcp-${process.ppid}`,
			"mcp",
		);
		const state = cache.readTurnState(tmpDir);
		state.owner!.pid = process.ppid;
		cache.writeTurnState(state, tmpDir);
		cache.addModifiedRange(
			mine,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			MCP_TURN_STATE_OWNER_ID,
			"mcp",
		);
		// The holder's process ends.
		const ended = cache.readTurnState(tmpDir);
		ended.owner!.pid = 2_147_483_000;
		cache.writeTurnState(ended, tmpDir);

		const outcome = await runTurnEnd(tmpDir, []);

		expect(outcome.filesCovered).toBe(1);
		expect(turnEndReply(outcome).text).toMatch(/^Turn-end over 1 file\(s\)\./);
	});

	// RECURRENCE GUARDED: #5994 r3, the other half of V3's guard. An ended
	// owner's envelope is evicted by the pass, not covered, so a server with
	// no partition of its own must not count those files as its work.
	it("does not count an ended owner's envelope it evicts (#5987)", async () => {
		const cache = new CacheManager(false);
		const held = path.join(tmpDir, "held.ts");
		fs.writeFileSync(held, "export const held = 1;\n");
		cache.addModifiedRange(
			held,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			"mcp-ended",
			"mcp",
		);
		const ended = cache.readTurnState(tmpDir);
		ended.owner!.pid = 2_147_483_000;
		cache.writeTurnState(ended, tmpDir);

		const outcome = await runTurnEnd(tmpDir, []);

		expect(outcome.filesCovered).toBe(0);
	});

	// #2535 F2: both MCP entry points share runTurnEndNowImpl, so both must
	// carry host:"mcp" into handleTurnEnd — the Stop-hook IPC route included.
	it("forwards host mcp on the tool and the Stop-hook IPC routes", async () => {
		await runTurnEnd(tmpDir, []);
		// The IPC route serves a cached peek without a fresh pass; empty the
		// peek so this leg runs the real forwarding seam too.
		runtimeContext.peekTurnEndFindings.mockReturnValueOnce({ messages: [] });
		runtimeContext.peekTestFindings.mockReturnValueOnce({ messages: [] });
		await runTurnEndForIpc(tmpDir);
		expect(handleTurnEnd).toHaveBeenCalledTimes(2);
		for (const call of handleTurnEnd.mock.calls) {
			expect((call[0] as { host?: unknown }).host).toBe("mcp");
			// #4943 R2: and stage to the one address every MCP server reads as,
			// not the coordinator id: a session start reassigns it, and a restart cannot read it.
			expect((call[0] as { deliveryAddress?: unknown }).deliveryAddress).toBe(
				MCP_DELIVERY_ADDRESS,
			);
		}
	});

	it("keeps findings available when the Stop client times out (#1218)", async () => {
		const file = path.join(tmpDir, "timeout.ts");
		fs.writeFileSync(file, "export const timeout = true;\n");
		new CacheManager().addModifiedRange(
			file,
			{ start: 1, end: 1 },
			true,
			tmpDir,
			"mcp-test",
			"mcp",
		);

		const delivery = await runTurnEndForIpc(tmpDir);
		expect(delivery.outcome.turnEnd).toBe("TURN ADVISORY");
		expect(delivery.outcome.tests).toBe("TESTS FAILED");
		expect(delivery.deliveryId).toBeTypeOf("string");
		// A later Stop receives the same durable delivery rather than running a
		// second pass or losing findings while the first client was gone.
		const retry = await runTurnEndForIpc(tmpDir);
		expect(retry.deliveryId).toBe(delivery.deliveryId);
		expect(retry.outcome).toEqual(delivery.outcome);
		expect(acknowledgeTurnEnd(tmpDir, delivery.deliveryId!)).toBe(true);
	});

	// #1274: `acknowledgeTurnEnd` deleted the pending delivery BEFORE calling
	// commit, so a throwing consume destroyed the only handle to the findings —
	// exactly the loss the two-phase protocol exists to prevent, reintroduced on
	// the error path. Pre-fix the retry below mints a NEW deliveryId because the
	// entry is already gone.
	it("keeps the delivery re-fetchable when the commit throws (#1274)", async () => {
		const delivery = await runTurnEndForIpc(tmpDir);
		expect(delivery.deliveryId).toBeTypeOf("string");

		runtimeContext.acknowledgeTurnEndFindings.mockImplementationOnce(() => {
			throw new Error("cache write failed");
		});
		expect(() =>
			acknowledgeTurnEnd(tmpDir, delivery.deliveryId as string),
		).toThrow("cache write failed");

		const retry = await runTurnEndForIpc(tmpDir);
		expect(retry.deliveryId).toBe(delivery.deliveryId);
		expect(retry.outcome.turnEnd).toBe("TURN ADVISORY");
		expect(acknowledgeTurnEnd(tmpDir, delivery.deliveryId as string)).toBe(
			true,
		);
	});

	// #1274: every timed-out client and every distinct raw-cwd alias used to
	// leave an entry in the map for the life of the process. Expiry drops the
	// capability WITHOUT committing, which re-arms the findings — the safe
	// direction, since an unconsumed finding is re-reported while a wrongly
	// consumed one is gone for good.
	it("expires a stale delivery instead of holding it forever (#1274)", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const delivery = await runTurnEndForIpc(tmpDir);
		vi.setSystemTime(Date.now() + 11 * 60_000);

		expect(acknowledgeTurnEnd(tmpDir, delivery.deliveryId as string)).toBe(
			false,
		);
		const fresh = await runTurnEndForIpc(tmpDir);
		expect(fresh.deliveryId).not.toBe(delivery.deliveryId);
		expect(fresh.outcome.turnEnd).toBe("TURN ADVISORY");
	});

	it("bounds the delivery map instead of growing it without limit (#1274)", async () => {
		const dirs = Array.from({ length: 9 }, (_, i) =>
			path.join(tmpDir, `workspace-${i}`),
		);
		const deliveries = [];
		for (const dir of dirs) deliveries.push(await runTurnEndForIpc(dir));

		// Oldest-first eviction, uncommitted: the capability is refused, the
		// findings stay in the cache for a later Stop.
		expect(
			acknowledgeTurnEnd(dirs[0], deliveries[0].deliveryId as string),
		).toBe(false);
		expect(
			acknowledgeTurnEnd(dirs[8], deliveries[8].deliveryId as string),
		).toBe(true);
	});

	// #1274: a Stop-hook turn-end request carries no files and no sessionId, so
	// overlapping ones are byte-identical. The queue admits ONE waiter, so
	// pre-fix the third concurrent Stop was rejected outright with "queue is
	// busy" — a hook failure caused purely by arrival timing.
	it("coalesces byte-identical Stop-hook requests onto one pass (#1274)", async () => {
		const results = await Promise.all([
			runTurnEndForIpc(tmpDir),
			runTurnEndForIpc(tmpDir),
			runTurnEndForIpc(tmpDir),
		]);

		const ids = new Set(results.map((result) => result.deliveryId));
		expect(ids.size).toBe(1);
		expect(results[0].deliveryId).toBeTypeOf("string");
	});

	it("commits finding delivery only after the Stop reply is acknowledged", async () => {
		runtimeContext.peekTurnEndFindings.mockClear();
		runtimeContext.consumeTurnEndFindings.mockClear();
		runtimeContext.acknowledgeTurnEndFindings.mockClear();
		runtimeContext.acknowledgeTestFindings.mockClear();
		const delivery = await runTurnEndForIpc(tmpDir);
		expect(delivery.outcome.turnEnd).toBe("TURN ADVISORY");
		expect(runtimeContext.peekTurnEndFindings).toHaveBeenCalledTimes(1);
		expect(runtimeContext.consumeTurnEndFindings).not.toHaveBeenCalled();
		expect(acknowledgeTurnEnd(tmpDir, delivery.deliveryId!)).toBe(true);
		expect(runtimeContext.acknowledgeTurnEndFindings).toHaveBeenCalledTimes(1);
		expect(runtimeContext.acknowledgeTestFindings).toHaveBeenCalledTimes(1);
		expect(acknowledgeTurnEnd(tmpDir, delivery.deliveryId!)).toBe(false);
	});

	// Two concurrent handleTurnEnds share one RuntimeCoordinator/CacheManager and
	// race the turn-state clear. The MCP tool and the Stop hook's IPC route both
	// land here, and a hook killed at Claude Code's timeout leaves the pass running.
	it("serializes overlapping passes instead of running them concurrently", async () => {
		let release: (() => void) | undefined;
		handleTurnEnd.mockImplementationOnce(
			() =>
				new Promise<undefined>((resolve) => {
					release = () => resolve(undefined);
				}),
		);

		const first = runTurnEnd(tmpDir);
		const second = runTurnEnd(tmpDir);
		await vi.waitFor(() => expect(release).toBeDefined());
		expect(handleTurnEnd).toHaveBeenCalledTimes(1);

		release?.();
		await Promise.all([first, second]);
		expect(handleTurnEnd).toHaveBeenCalledTimes(2);
	});

	// The chain is a module-level promise every caller links onto, so a thrown
	// pass must be absorbed before it becomes the next caller's link. Without the
	// reset, one failed turn_end rejects every later Stop hook with the PREVIOUS
	// turn's error and never runs the pass at all — a warm server that quietly
	// stops checking for the rest of the session.
	it("keeps serving callers after a pass rejects", async () => {
		handleTurnEnd.mockRejectedValueOnce(new Error("pass blew up"));

		await expect(runTurnEnd(tmpDir)).rejects.toThrow("pass blew up");
		const outcome = await runTurnEnd(tmpDir);

		expect(handleTurnEnd).toHaveBeenCalledTimes(2);
		expect(outcome.turnEnd).toBe("TURN ADVISORY");
	});
});

/**
 * In-flight ABA release (#1968, kit-driven white-box probe — sibling of
 * dead-code-client's/knip-client's bare-`.finally` release, same shape).
 *
 * `runTurnEndForIpc`'s in-flight map cleared with a bare delete-by-key. The
 * race needs a SECOND WRITER replacing the map entry mid-flight — the public
 * API alone cannot produce it today (single set site; microtask FIFO orders
 * every observer after A's cleanup) — so this test simulates that writer
 * directly. `runTurnEndForIpc` registers the map entry synchronously (before
 * its first internal `await`), so the successor can be installed with zero
 * awaits between the call and the injection — no tick-based race needed. Red
 * on the pre-fix bare `.finally` delete: A's cleanup evicted B and the third
 * caller started a duplicate Stop-hook pass.
 */
describe("runTurnEndForIpc in-flight ABA release (#1968)", () => {
	it("a late-settling pass does not evict its mid-flight successor", async () => {
		const buildA = runTurnEndForIpc(tmpDir);
		// Synchronous: the map entry is already registered here, before A's
		// first internal `await` has had a chance to resolve.
		expect(_peekInFlightIpcTurnEnds().get(tmpDir)).toBeDefined();

		// B replaces the entry under the same key while A is still in flight.
		const successor = gatedPromise<Awaited<typeof buildA>>();
		_peekInFlightIpcTurnEnds().set(tmpDir, successor.promise);

		await buildA; // A settles

		// B's entry survived A's cleanup...
		expect(_peekInFlightIpcTurnEnds().get(tmpDir)).toBe(successor.promise);
		// ...and a third caller SHARES B instead of starting a duplicate pass.
		const third = runTurnEndForIpc(tmpDir);
		expect(third).toBe(successor.promise);

		successor.resolve({
			outcome: { turnEnd: "", tests: "", filesRegistered: 0, filesCovered: 0 },
		});
		await third;
	});
});
