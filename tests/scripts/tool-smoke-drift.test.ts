import { describe, expect, it } from "vitest";
import {
	buildLayer,
	buildToolSmokeCloseComment,
	countLateRows,
	buildToolSmokeDriftBody,
	buildToolSmokeDriftComment,
	decideAction,
	decideToolSmokeAction,
	layersGenuinelyClean,
	nextConsecutiveRedCount,
	parseConsecutiveRedCount,
	parseFailingRows,
	parseLayerSummary,
} from "../../scripts/lib/tool-smoke-drift.mjs";

// Acceptance #4: a byte-verified replay of the LSP handshake layer step's
// raw log text from run 34116176046, job 101723408154 (apmantza/pi-lens) —
// not paraphrased. `smoke-tools.mjs`'s own `report()` (pad = String.padEnd)
// produces this exact row/summary shape; see scripts/smoke-tools.mjs's
// `report()` for the format string this pins.
const REPLAY_FAILING_ROW =
	"✗  php          intelephense                 0     ensureTool(intelephense) failed (npm toolchain present): install failed";
const REPLAY_SUMMARY_LINE =
	"36 passed · 1 failed · 0 setup-failed · 12 skipped (tool/config unavailable)";
const REPLAY_LOG = [
	"Live tool-smoke (#209) — LSP handshake (install → spawn → initialize)",
	"",
	"   LANG         RUNNER/SERVER                DIAG  DETAIL",
	REPLAY_FAILING_ROW,
	"",
	REPLAY_SUMMARY_LINE,
	"Legend: ✓ ok  ✗ failure/setup-failed  ⚠ unavailable (not a failure)",
	"",
].join("\n");

describe("parseLayerSummary (#2723)", () => {
	it("parses the real run 34116176046 summary line", () => {
		expect(parseLayerSummary(REPLAY_LOG)).toEqual({
			passed: 36,
			failed: 1,
			setupFailed: 0,
			skipped: 12,
		});
	});

	it("returns null when the log has no summary line (step never produced a report)", () => {
		expect(parseLayerSummary("some unrelated crash output\n")).toBeNull();
		expect(parseLayerSummary(null)).toBeNull();
		expect(parseLayerSummary(undefined)).toBeNull();
	});

	it("preserves an all-skipped lane as visibly skipped and not genuinely clean", () => {
		const log = "SKIPPED: 0 passed · 0 failed · 0 setup-failed · 1 skipped\n";
		const layer = buildLayer("lens_diagnostics mode=full row", "failure", log);
		expect(layer.summary).toEqual({
			passed: 0,
			failed: 0,
			setupFailed: 0,
			skipped: 1,
		});
		expect(layersGenuinelyClean([layer])).toBe(false);
		expect(buildToolSmokeDriftBody({ layers: [layer] })).toContain(
			"SKIPPED: 0 passed · 0 failed · 0 setup-failed · 1 skipped",
		);
	});
});

describe("parseFailingRows (#2723)", () => {
	it("parses the real run 34116176046 ✗ row (lang/runner/detail), positionally not by whitespace split", () => {
		expect(parseFailingRows(REPLAY_LOG)).toEqual([
			{
				lang: "php",
				runner: "intelephense",
				detail:
					"ensureTool(intelephense) failed (npm toolchain present): install failed",
			},
		]);
	});

	it("ignores ✓ and ⚠ rows, only ✗ rows", () => {
		const log = [
			"✓  go           gopls                        3     ok",
			"⚠  zig          zls                          0     unavailable (toolchain missing)",
			REPLAY_FAILING_ROW,
		].join("\n");
		expect(parseFailingRows(log)).toHaveLength(1);
		expect(parseFailingRows(log)[0].lang).toBe("php");
	});

	it("returns an empty array for a clean log with no ✗ rows", () => {
		const log =
			"✓  go           gopls                        3     ok\n36 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n";
		expect(parseFailingRows(log)).toEqual([]);
	});

	it("preserves colons/parens inside detail text rather than truncating on the first colon", () => {
		const rows = parseFailingRows(REPLAY_LOG);
		expect(rows[0].detail).toContain(
			"ensureTool(intelephense) failed (npm toolchain present): install failed",
		);
	});

	// #2723 review F2: `report()`'s columns are PADDED (`String.padEnd`) but
	// never TRUNCATED, so a lang > 12 chars or a runner > 28 chars simply
	// runs the column wider than usual — the row is still perfectly valid
	// output, just not fixed-width. 8 of the 76 rows in the real run
	// 34116176046 overflow one column or the other (verbatim from that
	// run's ✓ rows below, converted to ✗ here — a FUTURE red run with any
	// of these exact lang/runner names must still be reported, not silently
	// dropped). The old fixed-width regex (`(.{12}) (.{28}) (?:.{5})`)
	// matched NONE of these — every one of the seven cases below reds
	// against it (proven in the PR body's mutation-proof quote).
	it.each([
		[
			"✗  typescript-clean typescript-language-server (clean file) 0     handshake failed: timeout",
			{
				lang: "typescript-clean",
				runner: "typescript-language-server (clean file)",
				detail: "handshake failed: timeout",
			},
		],
		[
			"✗  typescript7  typescript native (tsc --lsp --stdio, TS7+) 1     handshake failed",
			{
				lang: "typescript7",
				runner: "typescript native (tsc --lsp --stdio, TS7+)",
				detail: "handshake failed",
			},
		],
		[
			"✗  typescript7-clean typescript native (clean file) 0     handshake failed: timeout",
			{
				lang: "typescript7-clean",
				runner: "typescript native (clean file)",
				detail: "handshake failed: timeout",
			},
		],
		[
			"✗  cue          CUE Language Server (cue lsp serve) 1     install failed",
			{
				lang: "cue",
				runner: "CUE Language Server (cue lsp serve)",
				detail: "install failed",
			},
		],
		[
			"✗  powershell   PowerShell Editor Services (pwsh Start-EditorServices.ps1 -Stdio) 0     install failed",
			{
				lang: "powershell",
				runner:
					"PowerShell Editor Services (pwsh Start-EditorServices.ps1 -Stdio)",
				detail: "install failed",
			},
		],
		[
			"✗  ast-grep-baseline ast-grep (no-sgconfig baseline) 1     install failed",
			{
				lang: "ast-grep-baseline",
				runner: "ast-grep (no-sgconfig baseline)",
				detail: "install failed",
			},
		],
		[
			"✗  deno         deno (alternate of typescript) 1     install failed",
			{
				lang: "deno",
				runner: "deno (alternate of typescript)",
				detail: "install failed",
			},
		],
	])("parses an overflowing-column row: %s", (row, expected) => {
		expect(parseFailingRows(row)).toEqual([expected]);
	});

	// The real (✓, non-failing) overflow rows from the same run must stay
	// correctly EXCLUDED — proves the fix didn't loosen the icon gate to
	// compensate for the wider column match.
	it("still excludes ✓ rows even when their columns overflow", () => {
		const log = [
			"✓  typescript-clean typescript-language-server (clean file) 0     handshook — server replied",
			"✓  cue          CUE Language Server (cue lsp serve) 1     served 1 diagnostic matching /expected '\\}'|found 'EOF'/",
			REPLAY_FAILING_ROW,
		].join("\n");
		expect(parseFailingRows(log)).toEqual([
			{
				lang: "php",
				runner: "intelephense",
				detail:
					"ensureTool(intelephense) failed (npm toolchain present): install failed",
			},
		]);
	});
});

describe("buildLayer (#2723)", () => {
	it("combines outcome + parsed summary + parsed rows from raw log text", () => {
		const layer = buildLayer("LSP handshake layer", "failure", REPLAY_LOG);
		expect(layer).toEqual({
			name: "LSP handshake layer",
			outcome: "failure",
			summary: { passed: 36, failed: 1, setupFailed: 0, skipped: 12 },
			failingRows: [
				{
					lang: "php",
					runner: "intelephense",
					detail:
						"ensureTool(intelephense) failed (npm toolchain present): install failed",
				},
			],
			expectsReport: true,
		});
	});

	it("reports null summary and no rows for a step that never ran (no log captured)", () => {
		const layer = buildLayer("Format layer", "skipped", null);
		expect(layer.summary).toBeNull();
		expect(layer.failingRows).toEqual([]);
	});

	it("extracts Vitest failure details and summary counts for vitest-format layers (#5965)", () => {
		const vitestLog = [
			"\x1b[31mFAIL\x1b[39m  tests/clients/lsp/typescript-classic-repair.integration.test.ts",
			"AssertionError: expected undefined to be 'classic'",
			" Test Files  1 failed | 5 passed (6)",
			"      Tests  1 failed | 65 passed | 1 skipped (67)",
		].join("\n");
		const layer = buildLayer("Live LSP suites", "failure", vitestLog, {
			format: "vitest",
		});
		expect(layer.summary).toEqual({
			passed: 65,
			failed: 1,
			setupFailed: 0,
			skipped: 1,
		});
		expect(layer.failureDetails).toContain(
			"FAIL  tests/clients/lsp/typescript-classic-repair.integration.test.ts",
		);
		expect(layer.failureDetails).toContain(
			"AssertionError: expected undefined to be 'classic'",
		);
		const body = buildToolSmokeDriftBody({ layers: [layer] });
		expect(body).toContain(
			"| Live LSP suites | failure | 65 passed · 1 failed · 0 setup-failed · 1 skipped |",
		);
		expect(body).toContain("Failing details (**Live LSP suites**):");
		expect(body).toContain(
			"tests/clients/lsp/typescript-classic-repair.integration.test.ts",
		);
	});

	it("falls back to a bounded log tail when a failed vitest layer has no FAIL banner (#5965)", () => {
		const giantLine = `err: ${"x".repeat(5000)}`;
		const layer = buildLayer(
			"Live LSP suites",
			"failure",
			`preamble\n${giantLine}\n`,
			{ format: "vitest" },
		);
		expect(layer.summary).toBeNull();
		expect(layer.failureDetails).toBeDefined();
		expect(layer.failureDetails!.startsWith("...(truncated)\n")).toBe(true);
		expect(layer.failureDetails!.length).toBeLessThanOrEqual(4020);
		const body = buildToolSmokeDriftBody({ layers: [layer] });
		expect(body).toContain(
			"| Live LSP suites | failure | (failure log captured — see details below) |",
		);
	});

	it("omits failureDetails for a passing vitest layer and catches pipefail-masked Vitest failures", () => {
		const cleanLog =
			" Test Files  6 passed (6)\n      Tests  66 passed | 1 skipped (67)\n";
		const cleanLayer = buildLayer("Live LSP suites", "success", cleanLog, {
			format: "vitest",
		});
		expect(cleanLayer.failureDetails).toBeUndefined();
		expect(cleanLayer.summary).toEqual({
			passed: 66,
			failed: 0,
			setupFailed: 0,
			skipped: 1,
		});
		expect(layersGenuinelyClean([cleanLayer])).toBe(true);

		const maskedRedLog =
			"FAIL  tests/clients/lsp/typescript-classic-repair.integration.test.ts\n Test Files  1 failed | 5 passed (6)\n      Tests  1 failed | 65 passed (66)\n";
		const maskedLayer = buildLayer("Live LSP suites", "success", maskedRedLog, {
			format: "vitest",
		});
		expect(layersGenuinelyClean([maskedLayer])).toBe(false);
	});

	it("counts failed files, failed suites, and unhandled errors into setupFailed when Tests prints 0 failed (#5965)", () => {
		const hookFailLog = [
			" Test Files  1 failed | 5 passed (6)",
			"      Tests  65 passed | 1 skipped (66)",
			"     Errors  1 error",
		].join("\n");
		const failedLayer = buildLayer("Live LSP suites", "failure", hookFailLog, {
			format: "vitest",
		});
		expect(failedLayer.summary).toEqual({
			passed: 65,
			failed: 0,
			setupFailed: 2,
			skipped: 1,
		});
		expect(layersGenuinelyClean([failedLayer])).toBe(false);
		expect(buildToolSmokeDriftBody({ layers: [failedLayer] })).toContain(
			"| Live LSP suites | failure | 65 passed · 0 failed · 2 setup-failed · 1 skipped |",
		);
		const maskedLayer = buildLayer("Live LSP suites", "success", hookFailLog, {
			format: "vitest",
		});
		expect(layersGenuinelyClean([maskedLayer])).toBe(false);
		expect(decideToolSmokeAction({ layers: [maskedLayer] }, "success")).toEqual(
			{ action: "no-action", outsideTrackedLayers: false },
		);
	});

	it("counts failed test files with passing tests (mixed run) as setupFailed (#5965)", () => {
		const mixedLog = [
			" Test Files  1 failed | 5 passed (6)",
			"      Tests  65 passed | 1 skipped (66)",
		].join("\n");
		const layer = buildLayer("Live LSP suites", "success", mixedLog, {
			format: "vitest",
		});
		expect(layer.summary).toEqual({
			passed: 65,
			failed: 0,
			setupFailed: 1,
			skipped: 1,
		});
		expect(layersGenuinelyClean([layer])).toBe(false);
	});

	it("counts failed suites and unhandled errors individually into setupFailed (#5965)", () => {
		const suiteFailLog = [
			"⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯",
			" Test Files  6 passed (6)",
			"      Tests  65 passed (65)",
		].join("\n");
		const suiteLayer = buildLayer("Live LSP suites", "success", suiteFailLog, {
			format: "vitest",
		});
		expect(suiteLayer.summary).toEqual({
			passed: 65,
			failed: 0,
			setupFailed: 1,
			skipped: 0,
		});
		expect(layersGenuinelyClean([suiteLayer])).toBe(false);

		const errorOnlyLog = [
			" Test Files  6 passed (6)",
			"      Tests  66 passed | 1 skipped (67)",
			"     Errors  1 error",
		].join("\n");
		const errorLayer = buildLayer("Live LSP suites", "success", errorOnlyLog, {
			format: "vitest",
		});
		expect(errorLayer.summary).toEqual({
			passed: 66,
			failed: 0,
			setupFailed: 1,
			skipped: 1,
		});
		expect(layersGenuinelyClean([errorLayer])).toBe(false);
	});

	it("counts file, suite, and unhandled errors into setupFailed when no Tests line prints (#5965)", () => {
		const fileCrash = buildLayer(
			"Live LSP suites",
			"success",
			" Test Files  1 failed (1)\n",
			{ format: "vitest" },
		);
		expect(fileCrash.summary).toEqual({
			passed: 0,
			failed: 0,
			setupFailed: 1,
			skipped: 0,
		});
		expect(layersGenuinelyClean([fileCrash])).toBe(false);

		const suiteCrash = buildLayer(
			"Live LSP suites",
			"success",
			"⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯\n",
			{ format: "vitest" },
		);
		expect(suiteCrash.summary).toEqual({
			passed: 0,
			failed: 0,
			setupFailed: 1,
			skipped: 0,
		});
		expect(layersGenuinelyClean([suiteCrash])).toBe(false);

		const unhandledCrash = buildLayer(
			"Live LSP suites",
			"success",
			"     Errors  2 errors\n",
			{ format: "vitest" },
		);
		expect(unhandledCrash.summary).toEqual({
			passed: 0,
			failed: 0,
			setupFailed: 2,
			skipped: 0,
		});
		expect(layersGenuinelyClean([unhandledCrash])).toBe(false);
	});
});

describe("parseConsecutiveRedCount / nextConsecutiveRedCount (#2723 acceptance #1)", () => {
	it("reads back the count this module's own body builder writes", () => {
		expect(
			parseConsecutiveRedCount("blah\nConsecutive red nights: **3**\nblah"),
		).toBe(3);
	});

	it("reads 0 when the line is absent (first red night)", () => {
		expect(parseConsecutiveRedCount("no such line here")).toBe(0);
		expect(parseConsecutiveRedCount(null)).toBe(0);
		expect(parseConsecutiveRedCount(undefined)).toBe(0);
	});

	it("increments by exactly one from the prior body's count", () => {
		expect(nextConsecutiveRedCount(null)).toBe(1);
		expect(nextConsecutiveRedCount("Consecutive red nights: **1**")).toBe(2);
		expect(nextConsecutiveRedCount("Consecutive red nights: **12**")).toBe(13);
	});
});

describe("decideAction reused from install-smoke-drift.mjs, applied to tool-smoke's 3-layer shape (#2723)", () => {
	it("files/refreshes when a gating layer failed", () => {
		const layers = [
			{ name: "Tool layer", outcome: "success" },
			{ name: "LSP handshake layer", outcome: "failure" },
			{ name: "Format layer", outcome: "skipped" },
		];
		expect(decideAction({ steps: layers })).toBe("file-or-refresh");
	});

	it("closes when all four gating layers succeeded", () => {
		const layers = [
			{ name: "Tool layer", outcome: "success" },
			{ name: "LSP handshake layer", outcome: "success" },
			{ name: "LSP diagnostics clean-gate", outcome: "success" },
			{ name: "Format layer", outcome: "success" },
		];
		expect(decideAction({ steps: layers })).toBe("close-if-open");
	});
});

describe("buildToolSmokeDriftBody (#2723 acceptance #4: names both the ✗ row and the summary line)", () => {
	const report = {
		layers: [
			buildLayer(
				"Tool layer",
				"success",
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
			buildLayer("LSP handshake layer", "failure", REPLAY_LOG),
			buildLayer("Format layer", "skipped", null),
		],
		consecutiveRed: 1,
	};
	const body = buildToolSmokeDriftBody(report, {
		runUrl: "https://github.com/apmantza/pi-lens/actions/runs/34116176046",
	});

	it("names the failing layer", () => {
		expect(body).toContain("Failing layer: **LSP handshake layer**");
	});

	it("names php intelephense's failing row verbatim", () => {
		expect(body).toContain(
			"`php` / `intelephense` — ensureTool(intelephense) failed (npm toolchain present): install failed",
		);
	});

	it("includes the replayed summary line's counts for the failing layer", () => {
		expect(body).toContain(
			"36 passed · 1 failed · 0 setup-failed · 12 skipped",
		);
	});

	it("includes the consecutive-red count", () => {
		expect(body).toContain("Consecutive red nights: **1**");
	});

	it("includes the run link", () => {
		expect(body).toContain(
			"https://github.com/apmantza/pi-lens/actions/runs/34116176046",
		);
	});

	it("says the tracking issue auto-closes on green", () => {
		expect(body).toContain(
			"closed automatically once a nightly run is fully green",
		);
	});
});

describe("buildToolSmokeDriftComment (#2723)", () => {
	it("names the failing layer in the refresh comment", () => {
		const layers = [
			buildLayer("Tool layer", "success", null),
			buildLayer("LSP handshake layer", "failure", REPLAY_LOG),
			buildLayer("Format layer", "skipped", null),
		];
		expect(buildToolSmokeDriftComment({ layers })).toBe(
			"Still red: failing layer **LSP handshake layer**.",
		);
	});

	it("names '(outside the tracked layers)' when the report carries that flag and no layer itself failed", () => {
		const layers = [
			buildLayer("Tool layer", "skipped", null),
			buildLayer("LSP handshake layer", "skipped", null),
			buildLayer("Format layer", "skipped", null),
		];
		expect(
			buildToolSmokeDriftComment({ layers, outsideTrackedLayers: true }),
		).toBe("Still red: failing layer **(outside the tracked layers)**.");
	});
});

// #2723 review F3: a job failure BEFORE the six tracked layers even start
// (checkout, a best-effort setup action, npm install, build:dist) leaves
// Tool/LSP handshake/Format layer all "skipped" — the EXACT SAME shape a
// genuine GitHub Actions cancellation produces (install-smoke-drift.mjs's
// own cancelled-mid-run/before-start attacks). `decideAction` alone cannot
// tell them apart; `decideToolSmokeAction` uses GitHub's `job.status`
// context to disambiguate.
describe("decideToolSmokeAction (#2723 review F3)", () => {
	const allSkipped = [
		{ name: "Tool layer", outcome: "skipped" },
		{ name: "LSP handshake layer", outcome: "skipped" },
		{ name: "LSP diagnostics clean-gate", outcome: "skipped" },
		{ name: "Format layer", outcome: "skipped" },
	];

	it("promotes no-action to file-or-refresh when the job genuinely failed outside the tracked layers", () => {
		expect(decideToolSmokeAction({ layers: allSkipped }, "failure")).toEqual({
			action: "file-or-refresh",
			outsideTrackedLayers: true,
		});
	});

	it("leaves a genuine cancellation as no-action (job.status 'cancelled', not 'failure')", () => {
		expect(decideToolSmokeAction({ layers: allSkipped }, "cancelled")).toEqual({
			action: "no-action",
			outsideTrackedLayers: false,
		});
	});

	it("leaves no-action alone when job.status is missing/empty (mirrors the old decideAction behavior exactly)", () => {
		expect(decideToolSmokeAction({ layers: allSkipped }, "")).toEqual({
			action: "no-action",
			outsideTrackedLayers: false,
		});
	});

	it("does not touch an ALREADY file-or-refresh verdict (a real layer failure) even when job.status is 'failure'", () => {
		const layers = [
			{ name: "Tool layer", outcome: "success" },
			{ name: "LSP handshake layer", outcome: "failure" },
			{ name: "Format layer", outcome: "skipped" },
		];
		expect(decideToolSmokeAction({ layers }, "failure")).toEqual({
			action: "file-or-refresh",
			outsideTrackedLayers: false,
		});
	});

	it("leaves 'unknown' (wiring bug) alone regardless of job.status", () => {
		const layers = [
			{ name: "Tool layer", outcome: "" },
			{ name: "LSP handshake layer", outcome: "" },
			{ name: "Format layer", outcome: "" },
		];
		expect(decideToolSmokeAction({ layers }, "failure")).toEqual({
			action: "unknown",
			outsideTrackedLayers: false,
		});
	});

	// #2723 review F4: the cheap backstop against `set -o pipefail` loss --
	// see layersGenuinelyClean's own describe block for the pure-function
	// proof; this proves it is actually WIRED into the decision.
	it("refuses to close when every outcome says success but a layer's own parsed summary shows a failure", () => {
		const layers = [
			buildLayer(
				"Tool layer",
				"success",
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
			// Outcome says "success" (the pipe's exit code, e.g. from a lost
			// `set -o pipefail`) but the log text it captured still shows a
			// real failure -- the exact discrepancy F4 exists to catch.
			buildLayer(
				"LSP handshake layer",
				"success",
				REPLAY_LOG, // 36 passed · 1 failed · ...
			),
			buildLayer(
				"Format layer",
				"success",
				"10 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
		];
		expect(decideToolSmokeAction({ layers }, "success")).toEqual({
			action: "no-action",
			outsideTrackedLayers: false,
		});
	});

	it("still closes when every outcome AND every parsed summary genuinely agree on clean", () => {
		const layers = [
			buildLayer(
				"Tool layer",
				"success",
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
			buildLayer(
				"LSP handshake layer",
				"success",
				"38 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
			buildLayer(
				"Format layer",
				"success",
				"10 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
		];
		expect(decideToolSmokeAction({ layers }, "success")).toEqual({
			action: "close-if-open",
			outsideTrackedLayers: false,
		});
	});

	// #6298 review F3 / CodeRabbit O1: with layer independence, an untracked
	// gating step can fail while every tracked layer still runs and succeeds.
	it("promotes close-if-open to file-or-refresh when job.status is 'failure' (#6298 F3)", () => {
		const layers = [
			buildLayer(
				"Tool layer",
				"success",
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
			buildLayer(
				"LSP handshake layer",
				"success",
				"38 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
			buildLayer(
				"Format layer",
				"success",
				"10 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
		];
		expect(decideToolSmokeAction({ layers }, "failure")).toEqual({
			action: "file-or-refresh",
			outsideTrackedLayers: true,
		});
	});
});

describe("layersGenuinelyClean (#2723 review F4)", () => {
	it("is true when every layer's parsed summary shows zero failed and zero setup-failed", () => {
		const layers = [
			buildLayer(
				"Tool layer",
				"success",
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
			buildLayer(
				"Format layer",
				"success",
				"10 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
		];
		expect(layersGenuinelyClean(layers)).toBe(true);
	});

	it("is false when any layer's parsed summary shows a nonzero failed count", () => {
		const layers = [
			buildLayer(
				"Tool layer",
				"success",
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
			),
			buildLayer("LSP handshake layer", "success", REPLAY_LOG),
		];
		expect(layersGenuinelyClean(layers)).toBe(false);
	});

	it("is false when any layer's parsed summary shows a nonzero setup-failed count", () => {
		const layers = [
			buildLayer(
				"Tool layer",
				"success",
				"39 passed · 0 failed · 1 setup-failed · 0 skipped (tool/config unavailable)",
			),
		];
		expect(layersGenuinelyClean(layers)).toBe(false);
	});

	// Recurrence (#6475): the gate exited 0 with no report and read as clean.
	it("is false for a success layer with no report, unless the step prints none", () => {
		const silent = buildLayer("Format layer", "success", null);
		expect(layersGenuinelyClean([silent])).toBe(false);
		const report = { layers: [silent], consecutiveRed: 1 };
		expect(decideToolSmokeAction(report, "success").action).toBe(
			"file-or-refresh",
		);
		const body = buildToolSmokeDriftBody(report, { runUrl: "u" });
		expect(body).toContain("Failing layer: **Format layer**");
		expect(body).toContain("printed no report");
		expect(body).not.toContain("(no report");
		const reportless = buildLayer("LSP save verdict", "success", "", {
			reportless: true,
		});
		expect(layersGenuinelyClean([reportless])).toBe(true);
	});

	// Recurrence (#6475): rows are streamed, then repeated in the table.
	it("lists a row printed twice once", () => {
		const line =
			"✗  zig          zls                          0     no diagnostics";
		const layer = buildLayer("LSP gate", "failure", `${line}\n${line}\n`);
		expect(layer.failingRows).toHaveLength(1);
	});

	it("treats an unparseable summary on a failed outcome as not clean (#5965)", () => {
		const failedVitest = buildLayer(
			"Live LSP suites",
			"failure",
			"unparseable crash output\n",
			{ format: "vitest" },
		);
		expect(failedVitest.summary).toBeNull();
		expect(layersGenuinelyClean([failedVitest])).toBe(false);
	});

	// Mutation-proof, dangerous direction: a check that only looks at
	// `failed` and ignores `setupFailed` would wrongly call this clean.
	it("mutation-proof: ignoring setupFailed would wrongly report clean", () => {
		const layers = [
			buildLayer(
				"Tool layer",
				"success",
				"39 passed · 0 failed · 1 setup-failed · 0 skipped (tool/config unavailable)",
			),
		];
		const failedOnly = layers.every(
			(l) => !l.summary || l.summary.failed === 0,
		);
		expect(failedOnly).toBe(true); // the mutated (wrong) check would pass
		expect(layersGenuinelyClean(layers)).toBe(false); // the real one correctly catches it
	});
});

// Recurrence: PR 6491, a failing row quoting server text was read as the report.
it("reads the counts from the summary line, not from a row that quotes them", () => {
	const log = [
		'✗  json         json [warm-clean]   1     x "9 passed · 9 failed · 9 setup-failed · 9 skipped"',
		"",
		"1 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)",
	].join("\n");
	expect(buildLayer("b", "success", log).summary).toEqual({
		passed: 1,
		failed: 0,
		setupFailed: 0,
		skipped: 0,
	});
});

// #6475: a late row does not fail the job, so the tracker's closing note is
// where "fully green" would otherwise hide it.
describe("late rows on a green night", () => {
	it("sums each layer's count and names it in the close comment", () => {
		const late = countLateRows("late rows: 2\nx\nlate rows: 1\n");
		expect(late).toBe(3);
		expect(buildToolSmokeCloseComment(late)).toContain(
			"fully green, with 3 late row(s)",
		);
	});

	it("says nothing about late rows when there are none", () => {
		expect(countLateRows(undefined)).toBe(0);
		expect(buildToolSmokeCloseComment(0)).not.toContain("late");
	});
});
