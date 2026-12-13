/**
 * #6130 R3 — a SERIAL availability search draws down ONE wall deadline.
 *
 * cpp-check, fish-indent and elixir-check probe several checkers in series
 * for the same write, inside the 10 s `tool_result_edit` wall. Before this
 * fix each checker drew a FRESH first-use budget: clang failing after 3 s
 * plus a hanging gcc made the search run 11 s, past the wall, so the first
 * edit's skip verdict rendered only after the wall had abandoned it (the
 * repro probe quoted in PR_BODY.md: wall fired at 10005 ms, search settled
 * at 24073 ms). dart-analyze already drew one deadline and passed it down
 * (dart-analyze-availability-deadline.test.ts); these searches run
 * through the same seam now: one deadline drawn once at the search's start,
 * every probe capped by the smaller of its selected budget and the
 * remaining wall. R3b folds the last row: psscriptanalyzer's raw
 * pwsh/powershell/module probeToolAsync chain, whose fresh 30 s
 * (PS_TIMEOUT_MS) budgets predate #6118 and are the same restart shape.
 *
 * The spawn double honours the contract safe-spawn documents — the earlier
 * of `timeout` and the absolute `deadlineAt` wins, floored at 0 — because
 * that draw-down is the axis under test. Scripts are call-ordered: fish-indent
 * re-spawns fish_indent for its format check after the availability search.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOOK_WALL_BUDGET_MS } from "../../../../clients/hook-budgets.js";
import {
	RunnerRegistry,
	createDispatchContext,
	dispatchForFile,
} from "../../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../../clients/dispatch/fact-store.js";
import { resetDispatchAvailabilityState } from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import type { RunnerDefinition } from "../../../../clients/dispatch/types.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
	safeSpawn: vi.fn(),
}));

// #6118's first-use ceiling, pinned as a literal so moving the constant
// re-arms this test (the same pinning the dart-analyze deadline suite uses).
const FIRST_USE_PROBE_BUDGET_MS = 8_000;
const EDIT_WALL_MS = HOOK_WALL_BUDGET_MS.tool_result_edit;

type ProbeScript =
	| { mode: "hang" }
	| { mode: "reject"; afterMs: number }
	| { mode: "ok"; afterMs: number };

/** The call-ordered fake answers, and the effective timeouts seen. */
let script: ProbeScript[] = [];
let effectiveTimeouts: number[] = [];
const tempDirs: string[] = [];

function makeFixture(
	name: string,
	fileName: string,
	files: Record<string, string> = {},
): { dir: string; filePath: string } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-lens-${name}-`));
	tempDirs.push(dir);
	for (const [relative, content] of Object.entries(files)) {
		const file = path.join(dir, relative);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	}
	const filePath = path.join(dir, fileName);
	fs.writeFileSync(filePath, "// fixture\n");
	return { dir, filePath };
}

async function runSerialSearch(
	runner: RunnerDefinition,
	fixture: { dir: string; filePath: string },
): Promise<{ elapsedMs: number; output: string }> {
	const ctx = createDispatchContext(
		fixture.filePath,
		fixture.dir,
		{ getFlag: () => false },
		new FactStore(),
		true,
		undefined,
		fixture.dir,
	);
	const registry = new RunnerRegistry();
	registry.register(runner);
	const startedAt = Date.now();
	const result = await dispatchForFile(
		ctx,
		[{ mode: "all", runnerIds: [runner.id] }],
		registry,
	);
	return { elapsedMs: Date.now() - startedAt, output: result.output };
}

const timeoutResult = (effective: number) => ({
	stdout: "",
	stderr: "",
	status: null,
	error: new Error(`timed out after ${effective}ms`),
	failure: "timeout",
	spawnFailure: { kind: "timeout" },
});

beforeEach(() => {
	safeSpawnAsync.mockReset();
	resetDispatchAvailabilityState();
	effectiveTimeouts = [];
	script = [];
	safeSpawnAsync.mockImplementation(
		async (
			_command: string,
			_args: string[],
			options: Record<string, unknown> = {},
		) => {
			const configured =
				typeof options.timeout === "number" && Number.isFinite(options.timeout)
					? options.timeout
					: 30_000;
			const deadlineRemaining =
				typeof options.deadlineAt === "number" &&
				Number.isFinite(options.deadlineAt)
					? options.deadlineAt - Date.now()
					: Number.POSITIVE_INFINITY;
			// The contract safe-spawn documents for its options: the earlier of
			// `timeout` and the absolute `deadlineAt` wins, floored at 0.
			const effective = Math.max(0, Math.min(configured, deadlineRemaining));
			effectiveTimeouts.push(effective);
			const behavior = script.shift() ?? { mode: "hang" };
			if (behavior.mode === "hang") {
				vi.setSystemTime(new Date(Date.now() + effective));
				return timeoutResult(effective);
			}
			if (behavior.mode === "reject") {
				// Present but rejecting: it answers after afterMs with a non-zero
				// exit, unless its budget expired first (the real kill wins).
				const answeredAt = Math.min(behavior.afterMs, effective);
				vi.setSystemTime(new Date(Date.now() + answeredAt));
				if (answeredAt < behavior.afterMs) return timeoutResult(effective);
				return { stdout: "", stderr: "error", status: 1 };
			}
			// Present and answering: cold but within budget.
			vi.setSystemTime(new Date(Date.now() + behavior.afterMs));
			return { stdout: "version 1.0", stderr: "", status: 0 };
		},
	);
});

afterEach(() => {
	vi.useRealTimers();
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
	}
});

describe("serial availability searches draw down one wall deadline (#6130 R3)", () => {
	it("cpp-check: a rejecting clang plus hanging gcc/cc/cl render the skip inside the wall", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const fixture = makeFixture("cpp-serial", "main.c");
		script = [
			{ mode: "reject", afterMs: 3_000 }, // clang
			{ mode: "hang" }, // gcc
			{ mode: "hang" }, // cc
			{ mode: "hang" }, // cl (ad-hoc probe)
		];
		const { default: runner } =
			await import("../../../../clients/dispatch/runners/cpp-check.js");
		const { elapsedMs, output } = await runSerialSearch(runner, fixture);

		// The verdict renders: the edit's skip reason is delivered, not lost.
		expect(output).toContain("cpp-check");
		expect(output).toContain("not installed");
		// The search fits inside the wall it runs under: clang spends 3 s,
		// gcc draws the remaining 7 s, and the spent deadline gives cc and the
		// ad-hoc cl probe nothing left to spend. On 28df28062 each checker drew
		// a fresh 8 s (plus the cl probe's 5 s) and the search ran 24 s —
		// 14 s past the wall.
		expect(effectiveTimeouts).toEqual([
			FIRST_USE_PROBE_BUDGET_MS,
			EDIT_WALL_MS - 3_000,
			0,
			0,
		]);
		expect(elapsedMs).toBeLessThanOrEqual(EDIT_WALL_MS);
	});

	it("fish-indent: a late-succeeding fish_indent caps the hanging fish probe's budget", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const fixture = makeFixture("fish-serial", "main.fish");
		// fish is probed only when fish_indent answers, so the worst case is a
		// cold-but-successful fish_indent followed by a hanging fish. The third
		// spawn is the runner's own format check, past the availability search.
		script = [
			{ mode: "ok", afterMs: 3_000 }, // fish_indent probe, cold but answers
			{ mode: "hang" }, // fish probe
			{ mode: "ok", afterMs: 0 }, // fish_indent --check (the analysis run)
		];
		const { default: runner } =
			await import("../../../../clients/dispatch/runners/fish-indent.js");
		const { elapsedMs } = await runSerialSearch(runner, fixture);

		// The two availability probes: the first spends its first-use budget,
		// the second draws the remaining 7 s of the SAME deadline instead of a
		// fresh 8 s. On 28df28062 the pair ran 3 s + 8 s = 11 s, past the wall.
		expect(effectiveTimeouts.slice(0, 2)).toEqual([
			FIRST_USE_PROBE_BUDGET_MS,
			EDIT_WALL_MS - 3_000,
		]);
		expect(elapsedMs).toBeLessThanOrEqual(EDIT_WALL_MS);
	});

	it("elixir-check: a hanging mix caps the elixirc probe's budget", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// mix is probed only in a Mix project (mix.exs, exactDir).
		const fixture = makeFixture("elixir-serial", "main.ex", {
			"mix.exs": "defmodule Fixture.MixProject do\nend\n",
		});
		script = [
			{ mode: "hang" }, // mix
			{ mode: "hang" }, // elixirc
		];
		const { default: runner } =
			await import("../../../../clients/dispatch/runners/elixir-check.js");
		const { elapsedMs, output } = await runSerialSearch(runner, fixture);

		expect(output).toContain("elixir-check");
		expect(effectiveTimeouts).toEqual([FIRST_USE_PROBE_BUDGET_MS, 2_000]);
		expect(elapsedMs).toBeLessThanOrEqual(EDIT_WALL_MS);
	});

	// #6130 R3b fold: the psscriptanalyzer pwsh/powershell/module chain is a
	// raw probeToolAsync search with fresh 30 s (PS_TIMEOUT_MS) budgets that
	// #6118 never touched — the same restart shape on the same seam. It draws
	// the same one wall deadline now, through safe-spawn's deadlineAt.
	it("psscriptanalyzer: a slow-rejecting pwsh caps the hanging powershell probe at the remaining wall", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const fixture = makeFixture("ps-serial", "build.ps1");
		// pwsh rejects after 3 s, then powershell hangs: no interpreter
		// answers, so the module probe is never reached and the search ends
		// in the absent skip.
		script = [
			{ mode: "reject", afterMs: 3_000 }, // pwsh
			{ mode: "hang" }, // powershell
		];
		const { default: runner, resetPsScriptAnalyzerAvailability } =
			await import("../../../../clients/dispatch/runners/psscriptanalyzer.js");
		resetPsScriptAnalyzerAvailability();
		const { elapsedMs, output } = await runSerialSearch(runner, fixture);

		expect(output).toContain("psscriptanalyzer");
		// One wall deadline for the serial search: pwsh spends 3 s of the
		// 10 s wall, powershell draws the remaining 7 s instead of a fresh
		// 30 s. On bf7571da9 each probe drew a fresh 30 s (PS_TIMEOUT_MS)
		// and the search ran 60 s — 50 s past the wall.
		expect(effectiveTimeouts).toEqual([EDIT_WALL_MS, EDIT_WALL_MS - 3_000]);
		expect(elapsedMs).toBeLessThanOrEqual(EDIT_WALL_MS);
	});
});
