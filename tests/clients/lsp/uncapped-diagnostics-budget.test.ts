/**
 * #3402 r2 — what an UNCAPPED `lsp_diagnostics` call pays on a server that
 * publishes nothing.
 *
 * `tools/lsp-diagnostics.ts` leaves `waitMs` undefined unless the caller asks
 * for one, and passes it straight through as `maxClientWaitMs`. `touchFile`'s
 * `perServerTimeout` treats that cap as a CEILING and, with no cap at all,
 * hands the server its full declared `aggregateWaitMs`. So a strategy budget
 * chosen to fit the tool-smoke gate's 8000ms ceiling is not a harness number:
 * it is the wall-clock a normal turn-end diagnostic query blocks for whenever
 * the server has nothing to publish. Round 2 of this PR raised four servers to
 * 8000 for the gate's benefit; this file is the probe that makes that cost
 * visible in a test instead of in a user's turn.
 *
 * The double is production-faithful on the axis under test: it resolves
 * `waitForDiagnostics` only when the budget it was GIVEN elapses, and publishes
 * nothing — the no-publication path. The assertions read the budget it was
 * handed AND the fake-clock time the touch actually blocked, so a fix that
 * merely renamed the number could not pass.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();

vi.mock("../../../clients/lsp/client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/client.js")>()),
	createLSPClient,
}));

// Module scope, not only `beforeEach`: the client double's wait below is a timer
// on the FAKE clock (that is what makes the measured budget deterministic), and
// both vitest and the flake-shape scan's line-ordered fake-timer state have to
// see the activation before that timer is written.
vi.useFakeTimers();

const ROOT = "C:/repo";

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
		pid: 4242,
	};
}

function makeServer(id: string, ext: string) {
	return {
		id,
		name: id,
		extensions: [ext],
		idleEviction: "resident",
		root: async () => ROOT,
		spawn: vi.fn(async () => ({ process: makeFakeProcess(), source: "test" })),
	};
}

/**
 * A server that never publishes for the touched file, or (`publishAtMs`) one
 * that publishes one finding that long after the wait for it starts. Every
 * budget it is handed is recorded, and the promise resolves only once the
 * budget has elapsed on the clock or the publish landed, whichever is first —
 * which is what makes the elapsed-time and verdict assertions evidence rather
 * than a restatement of the argument. A publish after the budget still lands
 * (late, as fsautocomplete's does), only no wait is there to see it.
 */
function makeSilentClient(
	serverId: string,
	budgets: number[],
	publishAtMs?: number,
) {
	const published = new Map<string, unknown[]>();
	let version = 0;
	const finding = [
		{
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
			severity: 1,
			code: 1,
			message: "FS0001: the type 'string' does not match the type 'int'",
		},
	];
	return {
		serverId,
		root: ROOT,
		customServer: false,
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
		diagnosticsVersion: 0,
		getDiagnosticsVersionForPath: vi.fn(() => version),
		getDiagnostics: vi.fn((filePath: string) => published.get(filePath) ?? []),
		getAllDiagnostics: vi.fn(() => new Map(published)),
		getDiagnosticBinding: vi.fn(() => undefined),
		notify: {
			announceCreated: () => undefined,
			open: vi.fn(async () => {}),
			change: vi.fn(async () => {}),
			close: vi.fn(async () => {}),
		},
		pingLiveness: vi.fn().mockResolvedValue(true),
		waitForDiagnostics: vi.fn((filePath: string, budgetMs: number) => {
			budgets.push(budgetMs);
			if (publishAtMs !== undefined) {
				setTimeout(() => {
					published.set(filePath, finding);
					version += 1;
				}, publishAtMs);
			}
			return new Promise<void>((resolve) =>
				setTimeout(resolve, Math.min(budgetMs, publishAtMs ?? budgetMs)),
			);
		}),
	};
}

/** Exactly the touch `tools/lsp-diagnostics.ts` issues for `serverScope`
 *  "primary": no `waitMs` from the caller means no `maxClientWaitMs` at all. */
const UNCAPPED_TOOL_TOUCH = {
	diagnostics: "document" as const,
	collectDiagnostics: true as const,
	clientScope: "primary" as const,
	source: "lsp_diagnostics",
	maxClientWaitMs: undefined,
};

async function measure(
	serverId: string,
	ext: string,
	overrides: Record<string, unknown> = {},
	publishAtMs?: number,
): Promise<{
	budgets: number[];
	blockedMs: number;
	result: Awaited<
		ReturnType<
			InstanceType<
				typeof import("../../../clients/lsp/index.js").LSPService
			>["touchFile"]
		>
	>;
}> {
	const { LSPService } = await import("../../../clients/lsp/index.js");
	const service = new LSPService();
	const budgets: number[] = [];
	const client = makeSilentClient(serverId, budgets, publishAtMs);
	getServersForFileWithConfig.mockReturnValue([makeServer(serverId, ext)]);
	createLSPClient.mockResolvedValue(client);
	const file = `${ROOT}/Gate${ext}`;
	await service.getClientsForFile(file);

	const startedAt = Date.now();
	let settledAt = -1;
	const touch = service
		.touchFile(file, "seeded content", {
			...UNCAPPED_TOOL_TOUCH,
			...overrides,
		})
		.then((result) => {
			settledAt = Date.now();
			return result;
		});
	// Well past any budget under test, so the measurement is the wait's own
	// deadline rather than the end of the window this test advanced.
	await vi.advanceTimersByTimeAsync(30000);
	const result = await touch;
	return { budgets, blockedMs: settledAt - startedAt, result };
}

describe("#3402 — uncapped lsp_diagnostics wait on a no-publication server", () => {
	beforeEach(async () => {
		vi.useFakeTimers();
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	// The r2 defect, in the direction that hurts a user: csharp-ls's budget was
	// set to the gate's 8000ms ceiling, so this path blocked for 8s on any C#
	// file the server stayed silent about. 6000 is the measured value (run
	// 36058292424 / gate run 36059988117); this asserts the cost of the number,
	// not the number.
	it("pays csharp's measured budget, not the gate's ceiling", async () => {
		const { budgets, blockedMs } = await measure("csharp", ".cs");
		expect(budgets).toEqual([6000]);
		expect(blockedMs).toBeGreaterThanOrEqual(6000);
		expect(blockedMs).toBeLessThan(7000);
	});

	// expert/vue published nothing at 1500 AND nothing at 8000 on the same
	// nightly fixtures, so an entry for them could only ever add latency. With no
	// entry they cost the default.
	it("pays only the default budget for the servers with no measured publish", async () => {
		for (const [serverId, ext] of [
			["expert", ".ex"],
			["vue", ".vue"],
		] as const) {
			const { budgets, blockedMs } = await measure(serverId, ext);
			expect(budgets, serverId).toEqual([1500]);
			expect(blockedMs, serverId).toBeGreaterThanOrEqual(1500);
			expect(blockedMs, serverId).toBeLessThan(2500);
		}
	});

	// #6050: the price of fsharp's row. A silent fsautocomplete costs an uncapped
	// call the measured 5000 ms, not the 1500 default and not the gate's ceiling.
	it("pays fsharp's measured budget on the no-publication path", async () => {
		const { budgets, blockedMs } = await measure("fsharp", ".fs");
		expect(budgets).toEqual([5000]);
		expect(blockedMs).toBeGreaterThanOrEqual(5000);
		expect(blockedMs).toBeLessThan(6000);
	});

	// #6050 recurrence: the first F# check of a session read `inconclusive`
	// because fsautocomplete's project load and type check published its FS0001
	// past the 1500 ms default: about 2.2 s after the spawn on a local host and
	// up to about 3.9 s on the CI runner (fsharp-6050.json). A server that
	// publishes then must end the cold touch confirmed, with the finding, as soon
	// as it publishes. The control below is the same publish under the default:
	// it must read inconclusive, or the double proves nothing about the row.
	it.each([2200, 3900])(
		"confirms a cold fsharp touch whose publish lands at %i ms",
		async (publishAtMs) => {
			const { budgets, blockedMs, result } = await measure(
				"fsharp",
				".fs",
				{},
				publishAtMs,
			);
			expect(result?.inconclusive).not.toBe(true);
			expect(result?.diags).toHaveLength(1);
			expect(budgets).toEqual([5000]);
			expect(blockedMs).toBeGreaterThanOrEqual(publishAtMs);
			expect(blockedMs).toBeLessThan(publishAtMs + 300);
		},
	);

	it("still reads a 2200 ms publish as inconclusive for a server on the default budget", async () => {
		const { budgets, result } = await measure("expert", ".ex", {}, 2200);
		expect(budgets).toEqual([1500]);
		expect(result?.inconclusive).toBe(true);
		expect(result?.diags ?? []).toHaveLength(0);
	});

	// The other direction of the same seam: a caller that DOES pass a cap still
	// gets it as a ceiling, so the per-edit dispatch runner's 2500ms
	// (`clients/dispatch/runners/lsp.ts`) is unchanged by csharp's raise. This is
	// what confines the cost above to the explicit-query path.
	it("keeps a caller-supplied cap as a ceiling over the raised budget", async () => {
		const { budgets, blockedMs } = await measure("csharp", ".cs", {
			maxDiagnosticsWaitMs: 2500,
		});
		expect(budgets).toEqual([2500]);
		expect(blockedMs).toBeLessThan(3500);
	});
});
