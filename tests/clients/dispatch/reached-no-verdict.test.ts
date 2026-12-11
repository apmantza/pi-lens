/**
 * #4484 round 3, R1: a run has a verdict only when it read the file and
 * finished. A skip states a not-applicable reason from the closed taxonomy, or
 * it reached no verdict.
 *
 * Recurrence: `reachedNoVerdict` read every skip without an unavailable
 * primary as a verdict, so the LSP line-limit skip, the ast-grep size-cap skip
 * and the tree-sitter WASM-abort skip retired recorded blockers (review probes
 * P1 to P3, TLC MutSkipVerdict).
 */
import { describe, expect, it } from "vitest";
import type { RunnerLatency } from "../../../clients/dispatch/dispatcher.js";
import {
	RUNNER_SKIP_REASONS,
	checkedWholeFile,
	reachedNoVerdict,
	verdictSourceIds,
} from "../../../clients/dispatch/types.js";

describe("reachedNoVerdict (#4484 round 3)", () => {
	it("reads only the admitted skip reasons as a verdict (#5042, #5258)", () => {
		// #5042 (option A): `not-enabled` stays no verdict, because admitting it
		// would retire recorded helm-render blockers and stop their owed ranges.
		// #5258: so do the four reasons a runner states for reading none of the
		// file. The list is an admission, not an exclusion: a reason added to the
		// taxonomy and not named here reads no verdict, so it fails closed.
		const verdictReasons: readonly string[] = [
			"no-files-matched",
			"configured-non-biome-linter",
			"dialect-unsupported",
			"covered-by-primary",
			"disabled-by-config",
			// `languages.<id>.lint` (#195): an operator decision about the file, the
			// same standing as the denial above.
			"not-configured-for-language",
		];
		for (const skipReason of RUNNER_SKIP_REASONS) {
			expect(
				reachedNoVerdict({ status: "skipped", skipReason }),
				skipReason,
			).toBe(!verdictReasons.includes(skipReason));
		}
	});

	it("reads a skip without a stated reason as no verdict", () => {
		expect(reachedNoVerdict({ status: "skipped" })).toBe(true);
	});

	it("reads a skip naming a reason outside the taxonomy as no verdict", () => {
		expect(
			reachedNoVerdict({
				status: "skipped",
				skipReason: "file-too-large" as never,
			}),
		).toBe(true);
	});
});

/** One dispatch's verdict fields, from its runners' latency rows. */
function dispatchOf(
	runners: Array<[string, RunnerLatency["status"]]>,
	extra: Parameters<typeof checkedWholeFile>[0] = {},
): Parameters<typeof checkedWholeFile>[0] {
	const noVerdict = runners
		.filter(([, status]) => status !== "succeeded")
		.map(([runnerId]) => runnerId);
	return {
		latencyReport: {
			filePath: "/p/a.ts",
			fileKind: "jsts",
			overallStartMs: 0,
			overallEndMs: 0,
			totalDurationMs: 0,
			runners: runners.map(([runnerId, status]) => ({
				runnerId,
				startTime: 0,
				endTime: 0,
				durationMs: 0,
				status,
				diagnosticCount: 0,
				semantic: "none",
			})),
			stoppedEarly: false,
			totalDiagnostics: 0,
			blockers: 0,
			warnings: 0,
		},
		...(noVerdict.length > 0 && {
			inconclusiveSources: {
				runnerIds: noVerdict,
				serverIds: [],
				collectLaterRunnerIds: [],
			},
		}),
		// The dispatcher's shape when a runner of the primary group answered.
		coverage: "primary",
		...extra,
	};
}

describe("checkedWholeFile (#4733 r1 F2)", () => {
	it("admits only a dispatch whose every running runner answered over the whole file", () => {
		// RECURRENCE GUARDED: #4733 r1 F2. A clean write with no verdict (a
		// runner that timed out, a server that never answered, a coverage gap)
		// dropped another session's blocker section for the file; only a write
		// this predicate admits may.
		const cells: Array<
			[string, Parameters<typeof checkedWholeFile>[0], boolean]
		> = [
			["every runner answered", dispatchOf([["biome", "succeeded"]]), true],
			[
				"a runner skipped here (no config or tool)",
				dispatchOf([
					["biome", "succeeded"],
					["eslint", "skipped"],
				]),
				true,
			],
			[
				"a collect-later run still in flight",
				dispatchOf([
					["biome", "succeeded"],
					["tsc", "pending"],
				]),
				true,
			],
			[
				"the primary group's own run is still in flight",
				dispatchOf(
					[
						["biome", "succeeded"],
						["lsp", "pending"],
					],
					{ coverage: "in_flight" },
				),
				true,
			],
			[
				"a runner failed or timed out",
				dispatchOf([
					["biome", "succeeded"],
					["eslint", "failed"],
				]),
				false,
			],
			[
				"a runner answered but broke part way",
				{
					...dispatchOf([["tree-sitter", "succeeded"]]),
					inconclusiveSources: {
						runnerIds: ["tree-sitter"],
						serverIds: [],
						collectLaterRunnerIds: [],
					},
				},
				false,
			],
			[
				"a no-verdict runner with no latency row",
				{
					...dispatchOf([["biome", "succeeded"]]),
					inconclusiveSources: {
						runnerIds: ["eslint"],
						serverIds: [],
						collectLaterRunnerIds: [],
					},
				},
				false,
			],
			[
				"a language server went unanswered",
				dispatchOf([["lsp", "succeeded"]], {
					inconclusiveSources: {
						runnerIds: [],
						serverIds: ["typescript"],
						collectLaterRunnerIds: [],
					},
				}),
				false,
			],
			[
				// RECURRENCE GUARDED: #4733 r2 (#4734's review): an unset
				// `unconfirmedStatus` also holds when a defined primary group never
				// ran; only the coverage rule's positive answer admits. Unset also
				// covers a primary that broke with no fallback standing in.
				"the coverage rule found no check of the file",
				dispatchOf([["biome-check-json", "succeeded"]], {
					coverage: undefined,
				}),
				false,
			],
			[
				"a fallback linter the coverage rule accepts answered",
				dispatchOf([["ruff", "succeeded"]], { coverage: "fallback" }),
				true,
			],
			[
				// The mode defines no primary group (a `--no-lsp` TypeScript write):
				// the configured runners are the whole check this session runs.
				"no primary group is configured for the mode",
				dispatchOf([["biome-check-json", "succeeded"]], {
					coverage: "unconfigured",
				}),
				true,
			],
			[
				"a verdict covers only the edit",
				dispatchOf([["biome", "succeeded"]], {
					editScopedRunnerIds: ["ast-grep-napi"],
				}),
				false,
			],
			["no runner ran at all", dispatchOf([["eslint", "skipped"]]), false],
			["no latency report", {}, false],
		];
		expect(
			cells.map(([label, result]) => [label, checkedWholeFile(result)]),
		).toEqual(cells.map(([label, , want]) => [label, want]));
	});
});

// #6105 r2: source selection is narrower than a runner's aggregate status.
// The index-4484 witness proves that its cascade caller actually retires rows.
describe("independently answered verdict sources (#6105 r2)", () => {
	it.each(["skipped", "failed", "deferred"] as const)(
		"keeps auxiliary proof with a %s primary, excluding held and edit-scoped rows",
		(status) => {
			const dispatch = dispatchOf([["lsp", status]]);
			const runner = dispatch.latencyReport!.runners[0];
			runner.answeredServerIds = ["ast-grep"];
			if (status === "failed") {
				runner.inconclusive = true;
				runner.failureKind = "blocking_diagnostics";
			}
			expect(verdictSourceIds(dispatch)).toEqual(["ast-grep"]);
			expect(
				verdictSourceIds({ ...dispatch, editScopedRunnerIds: ["lsp"] }),
			).toEqual([]);
			expect(
				verdictSourceIds({
					...dispatch,
					stillObserved: [
						{
							id: "held",
							filePath: "/p/a.ts",
							severity: "error",
							message: "held",
							tool: "ast-grep",
							semantic: "blocking",
						},
					],
				}),
			).toEqual([]);
			delete runner.answeredServerIds;
			expect(verdictSourceIds(dispatch)).toEqual([]);
			runner.status = "succeeded";
			delete runner.inconclusive;
			delete dispatch.inconclusiveSources;
			runner.answeredServerIds = ["ast-grep"];
			expect(verdictSourceIds(dispatch)).toEqual(["lsp", "ast-grep"]);
		},
	);
});
