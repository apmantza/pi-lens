/**
 * #6130 F3/Da4mA — the Dart runner probes `dart` and then `flutter` for the
 * same write, and both availability probes run inside the 10 s
 * `tool_result_edit` wall. Each probe draws down ONE outer deadline instead of
 * receiving a fresh full allowance, and an outer wall deadline is a ceiling,
 * not a larger budget: the spawn draws the SMALLER of the probe's selected
 * budget and the remaining wall, so a probe cannot spend the whole wall and
 * leave the verdict no time to render — the failure the #6118 first-use budget
 * exists to prevent.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOOK_WALL_BUDGET_MS } from "../../../../clients/hook-budgets.js";
import { resetDispatchAvailabilityState } from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
	safeSpawn: vi.fn(),
}));

const notFoundResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
	failure: "spawn",
	spawnFailure: { kind: "tool-not-found" },
};

// #6118's first-use ceiling, pinned as a literal so moving the constant
// re-arms this test (the same pinning the version-probe suites use).
const FIRST_USE_PROBE_BUDGET_MS = 8_000;

const tempDirs: string[] = [];

beforeEach(() => {
	safeSpawnAsync.mockReset();
	resetDispatchAvailabilityState();
});

afterEach(() => {
	vi.useRealTimers();
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
	}
});

describe("dart-analyze availability probes share one wall deadline (#6130 F3)", () => {
	it("caps each probe by the first-use budget and draws the fallback down from the same deadline", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-dart-wall-"));
		tempDirs.push(cwd);
		const filePath = path.join(cwd, "main.dart");
		safeSpawnAsync.mockImplementation(async () => {
			if (safeSpawnAsync.mock.calls.length === 1) {
				vi.setSystemTime(new Date(Date.now() + 3_000));
			}
			return notFoundResult;
		});
		const { default: runner } =
			await import("../../../../clients/dispatch/runners/dart-analyze.js");
		const result = await runner.run(makeRunnerCtx(filePath, cwd));

		// Both probes miss: the runner skips instead of attempting the analysis.
		expect(result.skipReason).toBe("not-installed");
		const timeouts = safeSpawnAsync.mock.calls.map((call) => call[2]?.timeout);
		// The dart probe is capped by the first-use budget even though its outer
		// wall deadline still holds the full 10 s; the flutter probe draws down
		// the SAME deadline (10 s wall minus the 3 s the dart probe spent), not a
		// fresh full allowance.
		expect(timeouts).toEqual([
			FIRST_USE_PROBE_BUDGET_MS,
			HOOK_WALL_BUDGET_MS.tool_result_edit - 3_000,
		]);
	});
});
