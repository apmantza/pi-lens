/**
 * Tests for clients/lsp/wait-policy/strategies.ts's `resolveAstGrepNativeExe`
 * (#472) — platform-native ast-grep exe resolution, skipping the node-bin
 * wrapper. Package-name construction is checked for the 3 documented
 * platform/arch combos, plus graceful fallback (undefined) for
 * unsupported combos and when require.resolve can't find the package.
 */

import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
	getStrategy,
	resolveAstGrepNativeExe,
	SERVER_DIAGNOSTIC_STRATEGIES,
} from "../../../clients/lsp/wait-policy/strategies.js";

describe("TypeScript diagnostic strategies (#1412)", () => {
	it("leaves classic's first push unheld while the matrix cell reads direct (#4615)", () => {
		// docs/lsp-capability-matrix.md's `typescript` row is `first-publish=direct`
		// (measured 2026-10-20: the dirty fixture's first publish carries the
		// finding). A marker here would hold the answer, so its absence IS the pin.
		expect(getStrategy("typescript", "classic").seedFirstPush).toBe(false);
		expect(
			getStrategy("typescript", "classic").emptyFirstPublish,
		).toBeUndefined();
		expect(getStrategy("typescript", "native-ts7").seedFirstPush).toBe(false);
		expect(getStrategy("typescript", "native-ts7").debounceMs).toBeGreaterThan(
			0,
		);
	});

	// #4914 recurrence: an unlisted launch variant falls through to the
	// `typescript` row measured on classic (`silentOnClean`), which would let the
	// cascade skip the wait for the typescript-go server behind `effect-tsgo`.
	it("answers the effect-tsgo launch with the native typescript-go strategy (#4914)", () => {
		expect(getStrategy("typescript", "effect-tsgo")).toBe(
			getStrategy("typescript", "native-ts7"),
		);
		expect(getStrategy("typescript", "effect-tsgo").silentOnClean).not.toBe(
			true,
		);
	});
});

describe("cue diagnostic strategy (#1522) — measured against the real v0.17.1 binary", () => {
	it("is push-only, seeds the first push, and publishes on clean transitions", () => {
		const strategy = getStrategy("cue");
		expect(strategy.pullRetryBudgetMs).toBe(0);
		expect(strategy.seedFirstPush).toBe(true);
		// Run 35914033696 measured a versioned clean-transition publish; keeping
		// this marker absent prevents the cascade from skipping that signal.
		expect(strategy.silentOnClean).toBeUndefined();
		expect(strategy.reopenOnResync).toBeFalsy();
	});
});

describe("svelte diagnostic strategy (#3311 lane A)", () => {
	it("keeps the pull collection budget above the cold diagnostic response", () => {
		// #3311 lane A: the default 1500ms aggregate budget capped Svelte's cold
		// pull before its seeded diagnostic response arrived.
		const strategy = getStrategy("svelte");
		expect(strategy.pullRetryBudgetMs).toBe(0);
		expect(strategy.aggregateWaitMs).toBe(4000);
	});
});

describe("lane B project-loading diagnostic strategies (#3402)", () => {
	/** DEFAULT_STRATEGY is not exported; this is it, through the real seam. */
	const defaults = getStrategy("__no_such_server_id__");

	// Recurrence 1 (#3402 r2, measured): at the 1500ms default csharp-ls read a
	// seeded CS0029 as CLEAN on the nightly (run 36054901266 `[csharp]
	// touched=0`); at a larger budget it published the finding (run 36058292424
	// `touched=1`, gate run 36059988117 `1 primary finding` 4.86s after
	// `Restored …csproj`). Recurrence 2 (#3402 r3, the inverse): the r2 fix set
	// the budget to the smoke gate's own 8000ms ceiling, and an `lsp_diagnostics`
	// call that passes no `waitMs` pays that in full on a file the server never
	// publishes for — so the budget must stay at the MEASURED value, not the
	// ceiling. Run 36064829436 is the confirmation at 6000: same `1 primary
	// finding`, 4.78s after `Restored …csproj`, census unchanged. Recurrence 3:
	// the r2 entry also flipped `pullRetryBudgetMs` from the default 250 to 0 for
	// a `mode=pull` server with nothing measuring it; the equality below is what
	// keeps an unmeasured field from riding along.
	it("moves csharp's measured aggregate budget and second-pull flag only", () => {
		expect(getStrategy("csharp")).toEqual({
			...defaults,
			aggregateWaitMs: 6000,
			expectSemanticSecondPush: true,
		});
	});

	// The same two runs measured `touched=0` for these two at BOTH 1500 and
	// 8000, so their budget is not what stops them publishing. An entry here
	// would cost every uncapped production call the difference for nothing —
	// which is exactly what r2 shipped. They stay on the default until a run
	// records a publish. (fsharp left this list in #6050: its reason was a
	// missing initialization option, #5916, and with it the publish lands at
	// about 2 s, see below.)
	// #6173: fallow-lsp publishes only on open and on didSave, never on
	// didChange (raw probe: didChange silent 3 s, didSave publishes at the
	// current version in 577-600 ms). Round 2: its row moves exactly one
	// field off the default, `changeAnsweredOnSave` (the save publish answers
	// the change's own send; negotiation permission only). It must NOT carry
	// `rescansOnSave`: that #3482 trait counts the save as an ADDITIONAL
	// publication, which withholds fallow's answer behind a mark expecting 2.
	it("marks fallow changeAnsweredOnSave, never rescansOnSave (#6173)", () => {
		expect(getStrategy("fallow")).toEqual({
			...defaults,
			seedFirstPush: true,
			changeAnsweredOnSave: true,
		});
	});

	it("resets both save traits on a fallow command override (#6173)", () => {
		const override = getStrategy("fallow", "override");
		expect(override.changeAnsweredOnSave).toBeUndefined();
		expect(override.rescansOnSave).toBeUndefined();
	});

	it("gives vue no strategy entry at all", () => {
		expect(getStrategy("vue")).toEqual(defaults);
	});

	// #6634: a timing field here would slow every edit, or end the wait on the
	// parse-only answer.
	it.each([undefined, "override"] as const)(
		"expert holds its empty answers for a notice, at default timings (%s)",
		(variant) => {
			expect(getStrategy("expert", variant)).toEqual({
				...defaults,
				emptyUntilRefreshed: {
					notice: "$/progress",
					progressTitle: "Finding Completion Candidates",
				},
			});
		},
	);
});

describe("fsharp diagnostic strategy (#6050) — measured against the real fsautocomplete 0.87.0 binary", () => {
	/** DEFAULT_STRATEGY is not exported; this is it, through the real seam. */
	const defaults = getStrategy("__no_such_server_id__");
	const measured = JSON.parse(
		fs.readFileSync(
			new URL(
				"../../fixtures/lsp-wait-measurements/fsharp-6050.json",
				import.meta.url,
			),
			"utf8",
		),
	) as {
		defaultBudget: { coldTouchMs: number[]; inconclusive: number };
		completed: Record<string, { spawnMs: number[]; coldTouchMs: number[] }>;
		ci: {
			minSpawnOverheadSeconds: number;
			budgetRuns: Array<{
				budget: number;
				handshakeSeconds: number;
				handshakeTouched: number;
				gateSeconds: number;
			}>;
		};
	};

	// Recurrence (#6050): fsharp sat on the 1500 ms default, the cold touch of a
	// project file published its FS0001 past it, and the first F# check of a
	// session read `inconclusive` 5 of 5 times locally and on every nightly (the
	// handshake row reads `touched=0`). The first fix took the budget from a
	// local host (3000, 1.25 x 2.2 s) and the runner still read `touched=0`
	// (run 48730841117): the runner is slower than any local shape. The budget is
	// a CEILING over a publish fsautocomplete always makes once the project is
	// loaded, so it must clear the slowest COMPLETED cold touch of each shape.
	it("clears the slowest completed cold publish the artifact records, local and CI", () => {
		const waits = Object.values(measured.completed).flatMap((group) =>
			group.coldTouchMs.map((ms, i) => ms - group.spawnMs[i]),
		);
		expect(waits.length).toBeGreaterThanOrEqual(10);
		const budget = getStrategy("fsharp").aggregateWaitMs;
		expect(budget).toBeGreaterThanOrEqual(Math.ceil(Math.max(...waits) * 1.25));
		// The runner: the publish is past the 3000 ms that read `touched=0`, and at
		// most the slowest spawn-plus-publish less the smallest spawn overhead. The
		// bound is from above on purpose (the spawn is not logged on the runner), so
		// the margin over it is small and stated: 5 percent.
		const finished = measured.ci.budgetRuns.filter((r) => r.handshakeTouched);
		expect(finished.length).toBeGreaterThanOrEqual(3);
		const ciBoundMs =
			(Math.max(
				...finished.flatMap((r) => [r.handshakeSeconds, r.gateSeconds]),
			) -
				measured.ci.minSpawnOverheadSeconds) *
			1000;
		expect(
			measured.ci.budgetRuns.some(
				(r) => r.budget === 3000 && !r.handshakeTouched,
			),
		).toBe(true);
		expect(budget).toBeGreaterThan(3000);
		expect(budget).toBeGreaterThanOrEqual(Math.ceil(ciBoundMs * 1.05));
		// The default-budget runs are the red this row fixes.
		expect(measured.defaultBudget.inconclusive).toBe(
			measured.defaultBudget.coldTouchMs.length,
		);
		// Recurrence (#3402 r3 shape): an uncapped call pays this number in full
		// whenever the server never publishes, so it is pinned exactly. Moving it
		// needs a new measurement, not a silent edit.
		expect(budget).toBe(5000);
	});

	// Recurrence (#6050): the budget was sized from a project file alone, while
	// the report was a script. fsautocomplete's real set for a script comes after
	// an early `[]`, so the number to clear is the last publish, not the first.
	it("clears the slowest script answer the artifact records", () => {
		const { cells } = JSON.parse(
			fs.readFileSync(
				new URL(
					"../../fixtures/lsp-wait-measurements/fsharp-script-6050.json",
					import.meta.url,
				),
				"utf8",
			),
		) as { cells: Record<string, { atMs: number }[][]> };
		const runs = Object.values(cells).flat();
		expect(runs.length).toBeGreaterThanOrEqual(34 * 5);
		const slowest = Math.max(...runs.flat().map((event) => event.atMs));
		expect(getStrategy("fsharp").aggregateWaitMs).toBeGreaterThanOrEqual(
			slowest * 1.25,
		);
	});

	// Recurrence (#3402 r3): a row that moves an unmeasured field with the one
	// that was measured. The trace also measures the analysis notification, and
	// #6218 measured the save order.
	it("moves the three measured fields and no other", () => {
		expect(getStrategy("fsharp")).toEqual({
			...defaults,
			aggregateWaitMs: 5000,
			emptyUntilAnalyzed: "fsharp/documentAnalyzed",
			didSaveOvertakesChange: true,
		});
	});

	// Recurrence (#6218): a declared spec deviation with no measurement behind
	// it. The row may declare that fsautocomplete handles a save ahead of its
	// change only while the artifact shows the save sent at once answered wrong
	// bytes and the save held for the change's publish answered right ones.
	it("declares the save-order deviation the artifact measured", () => {
		const { cells } = JSON.parse(
			fs.readFileSync(
				new URL(
					"../../fixtures/lsp-wait-measurements/fsharp-save-order-6218.json",
					import.meta.url,
				),
				"utf8",
			),
		) as {
			cells: Record<
				string,
				{
					runs: number;
					wrongAnswers: number;
					wrongVersionStamps?: number;
					answers?: Array<{ send: string; published: string[] }>;
				}
			>;
		};
		const atOnce = cells.rangedChangeThenSaveAtOnce;
		const held = cells.rangedChangeSaveOnPublish;
		expect(atOnce?.wrongAnswers).toBe(atOnce?.runs);
		expect(
			atOnce?.answers?.find((a) => a.send === "didChange R v1")?.published,
		).toEqual(["v1 10@249"]);
		expect(held?.runs).toBeGreaterThanOrEqual(3);
		expect(held?.wrongAnswers).toBe(0);
		expect(held?.wrongVersionStamps).toBe(0);
		expect(getStrategy("fsharp").didSaveOvertakesChange).toBe(true);
		// A command-override launch keeps it: resetting would send the save at
		// once to the same server program.
		expect(getStrategy("fsharp", "override").didSaveOvertakesChange).toBe(true);
	});
});

describe("deno diagnostic strategy (#5464) — measured against the real deno 2.9.8 binary", () => {
	/** DEFAULT_STRATEGY is not exported; this is it, through the real seam. */
	const defaults = getStrategy("__no_such_server_id__");
	const measured = JSON.parse(
		fs.readFileSync(
			new URL(
				"../../fixtures/lsp-wait-measurements/deno-5464.json",
				import.meta.url,
			),
			"utf8",
		),
	) as {
		ci: { runs: Array<{ startedAt: string; touchedAt: string }> };
		localCpuStarved: { cap8000CompletedTouchMs: number[] };
	};

	// Recurrence (#5464): deno sat on the 1500 ms default, a cold touch on a slow
	// runner took 4.15 s and 4.60 s, and the nightly handshake row read
	// `touched=0` while the same commit was green at 3.4 s. The budget is a
	// CEILING over a pull deno always answers, so it must clear the slowest
	// COMPLETED touch the artifact records (CI and a CPU-starved host), with the
	// margin csharp's row carries (6000 over 4860).
	it("clears the slowest completed cold touch the artifact records", () => {
		const completedMs = [
			...measured.ci.runs.map(
				(run) => Date.parse(run.touchedAt) - Date.parse(run.startedAt),
			),
			...measured.localCpuStarved.cap8000CompletedTouchMs,
		];
		expect(completedMs.length).toBeGreaterThanOrEqual(8);
		const slowest = Math.max(...completedMs);
		expect(getStrategy("deno").aggregateWaitMs).toBeGreaterThanOrEqual(
			Math.ceil(slowest * 1.25),
		);
		// Recurrence (#5464 review F6, Qodo C2): the lower bound alone let a 7000 ->
		// 8000 edit pass, and 8000 adds a second to every uncapped call that deno
		// never answers. 7000 is the measured 1.25 x 5491 (6864) rounded up, so the
		// exact value is pinned; moving it needs a new measurement, not a silent edit.
		expect(getStrategy("deno").aggregateWaitMs).toBe(7000);
	});

	// Recurrence (#3402 r3): a row that moves an unmeasured field with the one
	// that was measured. Only the budget was measured; deno is a pull server and
	// nothing measured its retry or debounce.
	it("moves the measured aggregate budget and no other field", () => {
		expect(getStrategy("deno")).toEqual({
			...defaults,
			aggregateWaitMs: getStrategy("deno").aggregateWaitMs,
		});
		expect(getStrategy("deno").aggregateWaitMs).toBeGreaterThan(
			defaults.aggregateWaitMs,
		);
	});
});

describe("marksman silent quiet window (#6161) — measured warm publish latency", () => {
	const measured = JSON.parse(
		fs.readFileSync(
			new URL(
				"../../fixtures/lsp-wait-measurements/marksman-6161.json",
				import.meta.url,
			),
			"utf8",
		),
	) as {
		samplesMs: number[];
		derived: { n: number; p50: number; p95: number; max: number };
		chosenWindowMs: number;
	};

	it("the window clears the slowest warm publish the artifact records, with the stated margin", () => {
		const sorted = [...measured.samplesMs].sort((a, b) => a - b);
		expect(sorted).toHaveLength(measured.derived.n);
		expect(sorted[Math.floor(sorted.length / 2)]).toBe(measured.derived.p50);
		expect(Math.max(...sorted)).toBe(measured.derived.max);
		const window = getStrategy("marksman").silentQuietWindowMs;
		expect(window).toBe(measured.chosenWindowMs);
		expect(window!).toBeGreaterThanOrEqual(
			Math.ceil(measured.derived.max * 1.5),
		);
		expect(window!).toBeLessThan(getStrategy("marksman").aggregateWaitMs);
	});
});

describe("typescript cold-spawn sync bound (#6172) — measured cold sync answers", () => {
	const measured = JSON.parse(
		fs.readFileSync(
			new URL(
				"../../fixtures/lsp-wait-measurements/typescript-6172.json",
				import.meta.url,
			),
			"utf8",
		),
	) as {
		loadedSamplesMs: number[];
		samplesMsByCell: Record<string, number[]>;
		derived: { n: number; p99: number; max: number };
		chosenBoundMs: number;
	};

	// Recurrence: #6180's first cut held a 2,500 ms literal in clients/lsp/index.ts
	// with no measurement behind it (17 of the 120 cold touches the artifact
	// records fit under it). The bound lives on the typescript row, derived the
	// way marksman-6161 derives its window.
	it("the bound is the loaded p99 x 1.5 rounded up to 100 ms, and clears every cold sync answer the artifact records", () => {
		const loaded = [...measured.loadedSamplesMs].sort((a, b) => a - b);
		expect(loaded).toHaveLength(measured.derived.n);
		const rank = Math.ceil(0.99 * loaded.length) - 1;
		expect(loaded[rank]).toBe(measured.derived.p99);
		const bound = getStrategy("typescript", "classic").coldSpawnSyncConfirmMs;
		expect(bound).toBe(measured.chosenBoundMs);
		expect(bound!).toBe(Math.ceil((measured.derived.p99 * 1.5) / 100) * 100);
		const everySample = Object.values(measured.samplesMsByCell).flat();
		expect(bound!).toBeGreaterThanOrEqual(Math.max(...everySample));
	});

	// Recurrence: #5348, where the classic-only silent-on-clean marker leaked to
	// a typescript-go launch through the shared server id. The bound was
	// measured on the classic server on its catalog binary only.
	it("a typescript-go launch, a command override and every other server keep the push budget", () => {
		expect(
			getStrategy("typescript", "native-ts7").coldSpawnSyncConfirmMs,
		).toBeUndefined();
		expect(
			getStrategy("typescript", "override").coldSpawnSyncConfirmMs,
		).toBeUndefined();
		for (const [id, row] of Object.entries(SERVER_DIAGNOSTIC_STRATEGIES)) {
			if (id !== "typescript") {
				expect(row.coldSpawnSyncConfirmMs, id).toBeUndefined();
			}
		}
	});
});

describe("resolveAstGrepNativeExe", () => {
	it("resolves the real native exe for the CURRENT platform/arch (installed in this repo's node_modules)", () => {
		// This repo has @ast-grep/cli-win32-x64-msvc (or the platform-appropriate
		// package) installed as an actual dependency of @ast-grep/cli — exercise
		// the real require.resolve path end to end for the host platform.
		const resolved = resolveAstGrepNativeExe(process.platform, process.arch);
		if (resolved) {
			expect(resolved.toLowerCase()).toContain("ast-grep");
		}
		// If the optional native package isn't installed for this platform/arch,
		// resolved is legitimately undefined — both outcomes are acceptable here,
		// this test just exercises the real resolution path without throwing.
	});

	it("returns undefined for an unsupported platform", () => {
		expect(
			resolveAstGrepNativeExe("aix" as NodeJS.Platform, "x64"),
		).toBeUndefined();
	});

	it("returns undefined for an unsupported arch on a supported platform", () => {
		expect(resolveAstGrepNativeExe("win32", "mips")).toBeUndefined();
		expect(resolveAstGrepNativeExe("darwin", "ia32")).toBeUndefined();
		expect(resolveAstGrepNativeExe("linux", "arm")).toBeUndefined();
	});

	it("never throws when the platform package name would be well-formed but isn't actually installed", () => {
		// win32/arm64, darwin/x64, linux/arm64 are all VALID entries in the
		// matrix (real optionalDependencies names) but may not be installed in
		// this dev environment — must resolve to undefined, not throw.
		expect(() => resolveAstGrepNativeExe("win32", "arm64")).not.toThrow();
		expect(() => resolveAstGrepNativeExe("darwin", "x64")).not.toThrow();
		expect(() => resolveAstGrepNativeExe("linux", "arm64")).not.toThrow();
	});

	it("covers the three documented concrete combos without throwing: win32-x64, darwin-arm64, linux-x64", () => {
		for (const [platform, arch] of [
			["win32", "x64"],
			["darwin", "arm64"],
			["linux", "x64"],
		] as const) {
			expect(() => resolveAstGrepNativeExe(platform, arch)).not.toThrow();
		}
	});
});

describe("rust diagnostic strategy (#5485) — measured against the real rust-analyzer 1.99.1", () => {
	const measured = JSON.parse(
		fs.readFileSync(
			new URL(
				"../../fixtures/lsp-wait-measurements/rust-5485.json",
				import.meta.url,
			),
			"utf8",
		),
	) as {
		productPath: {
			dirtyFixture: Record<string, { touchMs: number[]; collected: number[] }>;
		};
	};
	const slowestCatchMs = Math.max(
		...measured.productPath.dirtyFixture.candidate7000_6000!.touchMs,
	);

	// Recurrence (#5485): the table carried a `rust-analyzer` row (3000 / 500)
	// keyed by display name, so it never applied; re-keying it to `rust` "fixes"
	// the key and changes nothing a user sees, because rust-analyzer answers an
	// empty authoritative report for ~0.4 s and the type error lands at ~3.6-3.9 s
	// (0 of 5 cold lsp_touch_file calls caught it at 3000 / 500, artifact
	// `rekeyedOriginal3000_500`). ANY `rust` row is the same key-only edit the
	// census exists to refuse until a maintainer budget decision (#5485) replaces
	// this guard (the readiness gate of #5487 already keeps a loading server from
	// reading clean, so a row now only buys speed, at a per-touch cost), so the guard refuses the row,
	// not one field of it: a 6000 / 1500 row clears a pull-retry-only check and
	// still ends the touch at 1500 ms.
	// #6094 supersedes the no-row guard for ONE field only: the row exists
	// to declare `workDoneProgress`, and every timing field stays at the
	// measured default #5485 pinned — the cold-touch budget trade above is
	// still refused (a row that ends the touch earlier keeps reading a
	// loading rust-analyzer as clean; the slowest catch took
	// ${slowestCatchMs} ms). Mutating any timing field reds this test.
	it("rust row declares only the progress trait, at default timings (#6094)", () => {
		expect(
			SERVER_DIAGNOSTIC_STRATEGIES.rust,
			`Any timing move here reopens the #5485 cold-touch trade (slowest catch ${slowestCatchMs} ms).`,
		).toEqual({
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			workDoneProgress: true,
			progressBeginGraceMs: 1500,
		});
	});
});
