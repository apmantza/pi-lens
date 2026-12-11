/**
 * #5700 remainder: the MCP host arms the session idle reset after a tool call.
 *
 * Recurrence this file prevents: the five `resident` indexers skip the
 * per-client idle timer, so the session idle reset is their only release, and
 * the MCP host armed it only inside `pilens_turn_end`. A client that never sent
 * one kept them for the life of the process
 * (`tests/mcp/lsp-resident-budget-5700.smoke.test.ts` drives the real host; this
 * file pins the timer's own transitions with the clock under test).
 *
 * The service is the real singleton with a double installed through its
 * lifecycle seam (#4709): `beforeReset` sees every `resetLSPService` call.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type Mock,
	vi,
} from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { withMcpLspIdleWindow } from "../../../clients/mcp/session.js";
import {
	cancelLSPIdleReset,
	getEffectiveLspIdleResetMs,
} from "../../../clients/runtime-turn.js";
import type { LspServiceShutdownOptions } from "../../../clients/lsp/service-singleton.js";
import { installLspServiceDouble } from "../../support/lsp-service-seam.js";

describe("MCP session idle reset (#5700)", () => {
	let released: Mock<(options: LspServiceShutdownOptions) => void>;

	beforeEach(async () => {
		vi.useFakeTimers();
		resetDegradationLedger();
		released = vi.fn<(options: LspServiceShutdownOptions) => void>();
		await installLspServiceDouble({}, { beforeReset: released });
	});

	afterEach(() => {
		cancelLSPIdleReset();
		// Review r1 F5: the next case's install resets the service through THIS
		// lifecycle first, so the throwing implementation the last case set must not
		// outlive it (`--sequence.shuffle --sequence.seed=202` failed with
		// "teardown refused" in whichever case ran after it).
		released.mockReset();
		vi.useRealTimers();
	});

	it("releases the service once a whole idle window passes after a call", async () => {
		await withMcpLspIdleWindow(async () => {});
		await vi.advanceTimersByTimeAsync(getEffectiveLspIdleResetMs() - 1);
		expect(released).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(released).toHaveBeenCalledTimes(1);
	});

	it("restarts the window on every call instead of stacking a second timer", async () => {
		const window = getEffectiveLspIdleResetMs();
		await withMcpLspIdleWindow(async () => {});
		await vi.advanceTimersByTimeAsync(window - 1);
		await withMcpLspIdleWindow(async () => {});
		// The first call's window has now elapsed; the second call's has not.
		await vi.advanceTimersByTimeAsync(1);
		expect(released).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(window);
		expect(released).toHaveBeenCalledTimes(1);
	});

	it("shares the pi host's timer: its cancel stops the MCP arm", async () => {
		await withMcpLspIdleWindow(async () => {});
		cancelLSPIdleReset();
		await vi.advanceTimersByTimeAsync(getEffectiveLspIdleResetMs() * 2);
		expect(released).not.toHaveBeenCalled();
	});

	it("records one row when the release throws, and the next call arms again", async () => {
		released.mockImplementation(() => {
			throw new Error("teardown refused");
		});
		const window = getEffectiveLspIdleResetMs();
		await withMcpLspIdleWindow(async () => {});
		await vi.advanceTimersByTimeAsync(window);
		await withMcpLspIdleWindow(async () => {});
		await vi.advanceTimersByTimeAsync(window);

		expect(released).toHaveBeenCalledTimes(2);
		const group = getDegradationSummary().find(
			(candidate) => candidate.kind === "lsp-idle-reset-failed",
		);
		// Once per session: the second failure adds no row.
		expect(group?.count).toBe(1);
		expect(group?.latestReasons[0]?.reason).toContain("teardown refused");
	});

	it("re-arms after work settles, including a rejected work unit", async () => {
		const window = getEffectiveLspIdleResetMs();
		let rejectWork!: (error: Error) => void;
		const work = new Promise<void>((_, reject) => {
			rejectWork = reject;
		});
		const pending = withMcpLspIdleWindow(() => work);
		await vi.advanceTimersByTimeAsync(window);
		expect(released).toHaveBeenCalledTimes(1);
		released.mockClear();
		rejectWork(new Error("work failed"));
		await expect(pending).rejects.toThrow("work failed");
		await vi.advanceTimersByTimeAsync(window - 1);
		expect(released).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(released).toHaveBeenCalledTimes(1);
	});
});
