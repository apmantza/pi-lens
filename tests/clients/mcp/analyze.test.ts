/**
 * analyzeFile facade: runs the dispatch pipeline and maps the DispatchResult +
 * latency report into the JSON contract the MCP server returns.
 *
 * dispatchForFile is mocked (as in the dispatch-integration suite) so the test
 * asserts the *mapping* and the Tier-1 behaviours (warm LSP,
 * full/blocking-only, recording), not real runner execution. getLSPService is
 * mocked so warm-up never spawns a real language server.
 */

import { CHECKED_BY_FIXTURE } from "../../support/dispatch-verdict.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DispatchLatencyReport } from "../../../clients/dispatch/dispatcher.js";
import { installLspServiceDouble } from "../../support/lsp-service-seam.js";
import { removeTempDirSync } from "../test-utils.js";

vi.mock("../../../clients/dispatch/dispatcher.js", async (importOriginal) => {
	const mod =
		await importOriginal<
			typeof import("../../../clients/dispatch/dispatcher.js")
		>();
	return {
		...mod,
		dispatchForFile: vi.fn(),
	};
});

vi.mock("../../../clients/dispatch/fact-runner.js", async (importOriginal) => {
	const mod =
		await importOriginal<
			typeof import("../../../clients/dispatch/fact-runner.js")
		>();
	return { ...mod, runProviders: vi.fn() };
});

// Warm-up must never spawn a real LSP server in unit tests.
const mockTouchFile = vi.hoisted(() => vi.fn(async () => undefined));
const mockSupportsLSP = vi.hoisted(() => vi.fn((_file: string) => false));

// #536: buildOrUpdateGraph is mocked so this suite asserts the GATING logic
// (refreshCaches flag, blockers, file-kind eligibility) without exercising the
// real graph builder — that's covered by tests/mcp/analyze-graph.smoke.test.ts
// (real end-to-end graph build) and the review-graph suite's own unit tests.
// The double builds no graph, and a hook's reply says so.
const NO_GRAPH =
	"\u26a0 dependents not fully checked: cascade computation failed";
const mockBuildOrUpdateGraph = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../clients/review-graph/service.js", () => ({
	buildOrUpdateGraph: mockBuildOrUpdateGraph,
}));

import { dispatchForFile } from "../../../clients/dispatch/dispatcher.js";
import { CacheManager } from "../../../clients/cache-manager.js";
import { resetDispatchBaselines } from "../../../clients/dispatch/integration.js";
import { getDiagnosticTracker } from "../../../clients/diagnostic-tracker.js";
import {
	clearWidgetState,
	exportWidgetState,
	getFileDiagnosticSummaries,
	reconcileStaleWidgetFiles,
	recordRunner,
	renderWidget,
} from "../../../clients/widget-state.js";
import { analyzeFile } from "../../../clients/mcp/analyze.js";
import { analyzeForSession } from "../../../clients/mcp/hook-edit.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { RuffClient } from "../../../clients/ruff-client.js";
import { unadmittedSpawnRoot } from "../../../clients/session-repository.js";
import {
	_resetHostVersionFloorForTests,
	declareNoPiHost,
} from "../../../clients/host-version.js";
import { invalidateProjectIgnoreMatcherForPath } from "../../../clients/file-utils.js";
import {
	unchecked,
	verdictUncheckedReason,
} from "../../../clients/dispatch/types.js";
import { readProjectChanges } from "../../../clients/project-changes.js";
import { getFileDiagnostics } from "../../../clients/widget-state.js";
import { createLensDiagnosticMarkTool } from "../../../tools/lens-diagnostic-mark.js";
import { createCaseAliasFixture, pinFixtureHome } from "../test-utils.js";

const warningDiagnostic = {
	id: "warn-1",
	message: "Unused import",
	filePath: "app.ts",
	line: 3,
	column: 1,
	severity: "warning" as const,
	semantic: "warning" as const,
	tool: "biome",
	rule: "noUnusedImports",
	fixable: true,
	fixSuggestion: "Remove the import",
};

const blockingDiagnostic = {
	id: "err-1",
	message: "Type error",
	filePath: "app.ts",
	line: 1,
	severity: "error" as const,
	semantic: "blocking" as const,
	tool: "tsc",
};

const emptyResult = {
	diagnostics: [],
	blockers: [],
	warnings: [],
	baselineWarningCount: 0,
	fixed: [],
	resolvedCount: 0,
	output: "",
	blockerOutput: "",
	verdict: CHECKED_BY_FIXTURE,
	hasBlockers: false,
};

let tmpDir: string;
let tsFile: string;
let previousDataDir: string | undefined;

beforeEach(async () => {
	await installLspServiceDouble({
		supportsLSP: mockSupportsLSP,
		touchFile: mockTouchFile,
	});
	previousDataDir = process.env.PILENS_DATA_DIR;
	resetDispatchBaselines();
	clearWidgetState();
	vi.mocked(dispatchForFile).mockReset();
	mockTouchFile.mockClear();
	mockSupportsLSP.mockReset();
	mockSupportsLSP.mockReturnValue(false);
	mockBuildOrUpdateGraph.mockClear();
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-mcp-analyze-"));
	process.env.PILENS_DATA_DIR = path.join(tmpDir, "data");
	tsFile = path.join(tmpDir, "app.ts");
	fs.writeFileSync(tsFile, "export const a = 1;\n");
});

afterEach(() => {
	if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
	else process.env.PILENS_DATA_DIR = previousDataDir;
	removeTempDirSync(tmpDir);
});

describe("analyzeFile", () => {
	it("maps DispatchResult diagnostics and counts into the MCP contract", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue({
			diagnostics: [blockingDiagnostic, warningDiagnostic],
			blockers: [blockingDiagnostic],
			warnings: [warningDiagnostic],
			baselineWarningCount: 0,
			fixed: [],
			resolvedCount: 0,
			output: "1 error, 1 warning",
			blockerOutput: "1 error",
			verdict: CHECKED_BY_FIXTURE,
			hasBlockers: true,
		});

		const result = await analyzeFile(tsFile, tmpDir);

		expect(result.filePath).toBe(tsFile);
		expect(result.cwd).toBe(tmpDir);
		expect(result.hasBlockers).toBe(true);
		expect(result.counts).toEqual({
			diagnostics: 2,
			blockers: 1,
			warnings: 1,
			// #2420: counts now carry the advisories split. `noUnusedImports`
			// (severity/semantic "warning") classifies as a real warning, not an
			// advisory, so the warning count is unchanged and advisories is 0.
			advisories: 0,
			fixed: 0,
		});
		const warn = result.diagnostics.find((d) => d.rule === "noUnusedImports");
		expect(warn).toMatchObject({
			line: 3,
			severity: "warning",
			tool: "biome",
			fixable: true,
			fixSuggestion: "Remove the import",
		});
		expect(typeof result.durationMs).toBe("number");
	});

	// #6626: a server that gave no answer keeps the rows it left.
	it("keeps the rows of a server the second analysis got no answer from", async () => {
		vi.mocked(dispatchForFile)
			.mockResolvedValueOnce({
				...emptyResult,
				diagnostics: [
					{
						...warningDiagnostic,
						message: "earlier row",
						serverId: "opengrep",
					},
				],
				verdict: CHECKED_BY_FIXTURE,
			})
			.mockResolvedValueOnce({
				...emptyResult,
				verdict: unchecked("opengrep deferred (diagnostics are incomplete)"),
				inconclusiveSources: {
					runnerIds: [],
					serverIds: ["opengrep"],
					collectLaterRunnerIds: [],
				},
			});

		await analyzeFile(tsFile, tmpDir);
		await analyzeFile(tsFile, tmpDir);

		expect(getFileDiagnostics(tsFile)?.map((d) => d.message)).toEqual([
			"earlier row",
		]);
	});

	// #3752: the dispatcher appends its synthetic coverage notice to
	// `DispatchResult.warnings` (and to the rendered `output`) AFTER
	// `visibleDiagnostics` is finalized, so that entry is a warning-bucket member
	// without being a member of `result.diagnostics` (#3752, reported on a Go and
	// a PHP file with no toolchain on the host). The serializer counted it in
	// `counts.warnings` while listing only `result.diagnostics`, so the surface
	// reported `counts.warnings: 1` beside `diagnostics: []` with no way to see
	// what the warning was. Every counted finding must appear in the list.
	it("lists a warnings-bucket entry the dispatcher left out of diagnostics (#3752)", async () => {
		const coverageNotice = {
			id: "coverage-unavailable:go:main.go",
			message:
				"Pi-lens go analysis unavailable — a language tool is missing, timed out, or failed to run, or the LSP server isn't ready yet, so this file was not fully checked (not a clean result).",
			filePath: "main.go",
			severity: "warning" as const,
			semantic: "warning" as const,
			tool: "pi-lens",
		};
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			warnings: [coverageNotice],
		});

		const result = await analyzeFile(tsFile, tmpDir);

		expect(result.counts).toEqual({
			diagnostics: 1,
			blockers: 0,
			warnings: 1,
			advisories: 0,
			fixed: 0,
		});
		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toMatchObject({
			severity: "warning",
			tool: "pi-lens",
			message: coverageNotice.message,
		});
	});

	it("does not duplicate a warnings-bucket entry already listed in diagnostics (#3752)", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			diagnostics: [warningDiagnostic],
			warnings: [warningDiagnostic],
		});

		const result = await analyzeFile(tsFile, tmpDir);

		expect(result.counts.diagnostics).toBe(1);
		expect(result.counts.warnings).toBe(1);
		expect(result.diagnostics).toHaveLength(1);
	});

	it("counts a deferred LSP runner as ran while preserving its status", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			latencyReport: {
				filePath: tsFile,
				fileKind: "jsts",
				runners: [
					{
						runnerId: "lsp",
						status: "deferred",
						diagnosticCount: 0,
						durationMs: 10,
					},
				],
			},
		} as never);

		const result = await analyzeFile(tsFile, tmpDir);

		expect(result.lsp).toMatchObject({ ran: true, status: "deferred" });
	});

	it("records an unchecked analysis with its reason, so the footer does not read it as clean", async () => {
		// Recurrence prevented: #5258. analyze_file fed the footer a no-finding
		// run whether or not any check of the file's kind had completed.
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			verdict: { checked: false, reason: "a language tool is missing" },
		});

		await analyzeFile(tsFile, tmpDir);

		expect(exportWidgetState().files.map((f) => f.uncheckedReason)).toEqual([
			"a language tool is missing",
		]);
	});

	it("records a file nothing can check as inapplicable, so the footer never counts it but a report still names it", async () => {
		// Recurrence prevented: #5285 review F2, on the pull surface: a kindless
		// or generated file left `⚠ 1 unchecked` that no later check could retire.
		// #5287: the reason is kept (flagged) so lens_diagnostics can name the file.
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			verdict: {
				checked: false,
				reason: "no analyzer handles this file type",
				inapplicable: true,
			},
		});

		await analyzeFile(tsFile, tmpDir);

		const files = exportWidgetState().files;
		expect(files).toHaveLength(1);
		expect(files[0]).toMatchObject({
			uncheckedReason: "no analyzer handles this file type",
			uncheckedInapplicable: true,
		});
		expect(
			renderWidget(120, { fg: (_color: string, text: string) => text }).join(
				"\n",
			),
		).not.toContain("unchecked");
	});

	it("returns the dispatch verdict, so a consumer never reads zero counts as a clean file (#5287)", async () => {
		// Recurrence prevented: #5287. `analyzeFile` dropped the verdict, and
		// mcp/analyze-cli.ts exited silent on `counts.diagnostics === 0`.
		const checked = {
			checked: true,
			tier: "primary",
			runnerIds: ["lsp"],
		} as const;
		const unchecked = {
			checked: false,
			reason: "a language tool is missing",
		} as const;
		for (const verdict of [checked, unchecked]) {
			vi.mocked(dispatchForFile).mockResolvedValue({ ...emptyResult, verdict });
			const result = await analyzeFile(tsFile, tmpDir);
			expect(result.counts.diagnostics).toBe(0);
			expect(result.verdict).toEqual(verdict);
		}
	});

	it("keeps a file's stored record when newly ignored, matching pi", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			diagnostics: [blockingDiagnostic],
			blockers: [blockingDiagnostic],
			hasBlockers: true,
		});
		await analyzeFile(tsFile, tmpDir);
		expect(getFileDiagnosticSummaries()).toEqual([
			expect.objectContaining({
				filePath: tsFile,
				blocking: 1,
			}),
		]);
		vi.mocked(dispatchForFile).mockClear();

		fs.writeFileSync(path.join(tmpDir, ".gitignore"), "app.ts\n");
		invalidateProjectIgnoreMatcherForPath(path.join(tmpDir, ".gitignore"));
		const result = await analyzeForSession(tsFile, tmpDir);

		expect(result.ignored).toMatchObject({
			reason: "ignored by project ignore config",
		});
		expect(new CacheManager().readTurnState(tmpDir).files).toEqual({});
		expect(vi.mocked(dispatchForFile)).not.toHaveBeenCalled();
		expect(getFileDiagnosticSummaries()).toEqual([
			expect.objectContaining({ filePath: tsFile, blocking: 1 }),
		]);
	});

	it("records an in-flight analysis when ignore changes, matching pi", async () => {
		let releaseDispatch: (() => void) | undefined;
		const dispatchStarted = new Promise<void>((resolve) => {
			vi.mocked(dispatchForFile).mockImplementation(async () => {
				resolve();
				await new Promise<void>((release) => {
					releaseDispatch = release;
				});
				return {
					...emptyResult,
					diagnostics: [blockingDiagnostic],
					blockers: [blockingDiagnostic],
					hasBlockers: true,
				};
			});
		});
		const inFlight = analyzeFile(tsFile, tmpDir);
		await dispatchStarted;

		fs.writeFileSync(
			path.join(tmpDir, ".pi-lens.json"),
			JSON.stringify({ ignore: ["app.ts"] }),
		);
		releaseDispatch?.();
		await inFlight;

		expect(getFileDiagnosticSummaries()).toEqual([
			expect.objectContaining({ filePath: tsFile, blocking: 1 }),
		]);
	});

	it("attaches the latency report appended during this dispatch", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);

		const report: DispatchLatencyReport = {
			filePath: tsFile,
			fileKind: "jsts",
			overallStartMs: 0,
			overallEndMs: 1200,
			totalDurationMs: 1200,
			runners: [
				{
					runnerId: "lsp",
					startTime: 0,
					endTime: 1000,
					durationMs: 1000,
					status: "succeeded",
					diagnosticCount: 0,
					semantic: "blocking",
				},
			],
			stoppedEarly: false,
			totalDiagnostics: 0,
			blockers: 0,
			warnings: 0,
		};

		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			latencyReport: report,
		});

		const result = await analyzeFile(tsFile, tmpDir);

		expect(result.fileKind).toBe("jsts");
		// LSP outcome surfaced explicitly (honesty signal — #D).
		expect(result.lsp).toEqual({
			ran: true,
			status: "succeeded",
			diagnosticCount: 0,
			durationMs: 1000,
		});
		expect(result.latency).toEqual({
			totalDurationMs: 1200,
			stoppedEarly: false,
			runners: [
				{
					runnerId: "lsp",
					durationMs: 1000,
					status: "succeeded",
					diagnosticCount: 0,
				},
			],
		});
	});

	// #3781: the row names why a runner failed. Before, `status` alone could not
	// tell an agent a broken runner from a run that found blocking problems.
	it("surfaces each runner's failureKind so findings are not read as a broken runner (#3781)", async () => {
		const row = (
			runnerId: string,
			status: "succeeded" | "failed",
			failureKind?: string,
		) => ({
			runnerId,
			startTime: 0,
			endTime: 10,
			durationMs: 10,
			status,
			diagnosticCount: status === "failed" ? 1 : 0,
			semantic: "warning",
			...(failureKind !== undefined && { failureKind }),
		});
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			latencyReport: {
				filePath: tsFile,
				fileKind: "jsts",
				overallStartMs: 0,
				overallEndMs: 10,
				totalDurationMs: 10,
				runners: [
					row("lsp", "failed", "blocking_diagnostics"),
					row("eslint", "failed", "blocking_diagnostics"),
					row("oxlint", "failed", "timeout"),
					row("tree-sitter", "succeeded"),
				],
				stoppedEarly: false,
				totalDiagnostics: 2,
				blockers: 1,
				warnings: 1,
			},
		});

		const result = await analyzeFile(tsFile, tmpDir);

		expect(
			result.latency?.runners.map((runner) => [
				runner.runnerId,
				runner.status,
				runner.failureKind,
			]),
		).toEqual([
			["lsp", "failed", "blocking_diagnostics"],
			["eslint", "failed", "blocking_diagnostics"],
			["oxlint", "failed", "timeout"],
			["tree-sitter", "succeeded", undefined],
		]);
		// The headline `lsp` summary carries the same answer (#3800 review F3).
		expect(result.lsp).toMatchObject({
			status: "failed",
			failureKind: "blocking_diagnostics",
		});
	});

	it("attaches the latency report even when the ring is already at its 100-entry cap (#3642)", async () => {
		// dispatcher.ts:1444-1449 pushes then shifts once length > 100, so a
		// full ring's length is UNCHANGED by this dispatch's push (100 -> 100).
		// analyzeFile must still find the report it just caused, not rely on a
		// length delta.
		const newestReport: DispatchLatencyReport = {
			filePath: tsFile,
			fileKind: "jsts",
			overallStartMs: 0,
			overallEndMs: 1200,
			totalDurationMs: 1200,
			runners: [
				{
					runnerId: "lsp",
					startTime: 0,
					endTime: 1000,
					durationMs: 1000,
					status: "succeeded",
					diagnosticCount: 0,
					semantic: "blocking",
				},
			],
			stoppedEarly: false,
			totalDiagnostics: 0,
			blockers: 0,
			warnings: 0,
		};
		// The returned object is the dispatch identity even when the ring evicts
		// an older entry and keeps its length at 100.
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			latencyReport: newestReport,
		});

		const result = await analyzeFile(tsFile, tmpDir);

		expect(result.latency).toBeDefined();
		expect(result.latency).toEqual({
			totalDurationMs: 1200,
			stoppedEarly: false,
			runners: [
				{
					runnerId: "lsp",
					durationMs: 1000,
					status: "succeeded",
					diagnosticCount: 0,
				},
			],
		});
	});

	it("does not attach a foreign report when dispatch appends nothing", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);

		const result = await analyzeFile(tsFile, tmpDir);

		expect(result.latency).toBeUndefined();
		expect(result.fileKind).toBeUndefined();
	});

	it("keeps below-cap attribution from the dispatch identity", async () => {
		const report = {
			filePath: "app\\ts",
			fileKind: "jsts",
			runners: [],
			totalDurationMs: 12,
			stoppedEarly: false,
		};
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			latencyReport: report,
		} as never);

		const result = await analyzeFile(tsFile, tmpDir);

		expect(result.latency?.totalDurationMs).toBe(12);
	});

	it("uses the carried dispatch report instead of a ring neighbour", async () => {
		const carried = {
			filePath: tsFile,
			fileKind: "jsts",
			runners: [],
			totalDurationMs: 22,
			stoppedEarly: false,
		};
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			latencyReport: carried,
		} as never);

		const result = await analyzeFile(tsFile, tmpDir);

		expect(result.latency?.totalDurationMs).toBe(22);
	});

	it("returns an empty result (no latency) for an unsupported file kind", async () => {
		const csv = path.join(tmpDir, "data.csv");
		fs.writeFileSync(csv, "a,b\n1,2\n");

		const result = await analyzeFile(csv, tmpDir);

		expect(result.counts.diagnostics).toBe(0);
		expect(result.latency).toBeUndefined();
		expect(dispatchForFile).not.toHaveBeenCalled();
	});

	it("resolves a relative file path against cwd", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		const result = await analyzeFile("app.ts", tmpDir);
		expect(result.filePath).toBe(tsFile);
	});

	// ── Tier 1 ───────────────────────────────────────────────────────────────

	it("runs the full analysis (blockingOnly=false) by default (#A)", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		await analyzeFile(tsFile, tmpDir);
		const ctx = vi.mocked(dispatchForFile).mock.calls[0][0];
		expect(ctx.blockingOnly).toBe(false);
	});

	it("honours blockingOnly=true when requested (#A)", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		await analyzeFile(tsFile, tmpDir, { blockingOnly: true });
		const ctx = vi.mocked(dispatchForFile).mock.calls[0][0];
		expect(ctx.blockingOnly).toBe(true);
	});

	it("warms the LSP (source=mcp-warmup) before dispatch when supported (#D)", async () => {
		mockSupportsLSP.mockReturnValue(true);
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);

		await analyzeFile(tsFile, tmpDir, { flags: { "no-lsp": false } });

		expect(mockTouchFile).toHaveBeenCalledWith(
			tsFile,
			expect.any(String),
			expect.objectContaining({
				source: "mcp-warmup",
				collectDiagnostics: true,
			}),
		);
	});

	it("skips LSP warm-up when no-lsp is set or warmLsp=false (#D)", async () => {
		mockSupportsLSP.mockReturnValue(true);
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);

		await analyzeFile(tsFile, tmpDir, { flags: { "no-lsp": true } });
		expect(mockTouchFile).not.toHaveBeenCalled();

		await analyzeFile(tsFile, tmpDir, {
			flags: { "no-lsp": false },
			warmLsp: false,
		});
		expect(mockTouchFile).not.toHaveBeenCalled();
	});

	it("records diagnostics into widget state and the tracker (#C)", async () => {
		// Unique id/line — the diagnostic tracker is a global singleton that
		// dedupes by identity, so a diagnostic reused from another test would not
		// re-increment totalShown.
		const uniqueDiagnostic = {
			id: "c-test-unique",
			message: "Unique blocker",
			filePath: "app.ts",
			line: 99,
			column: 1,
			severity: "error" as const,
			semantic: "blocking" as const,
			tool: "tsc",
		};
		const shownBefore = getDiagnosticTracker().getStats().totalShown;
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			diagnostics: [uniqueDiagnostic],
			blockers: [uniqueDiagnostic],
			hasBlockers: true,
		});

		await analyzeFile(tsFile, tmpDir);

		const summaries = getFileDiagnosticSummaries();
		expect(summaries.some((s) => s.diagnostics.length > 0)).toBe(true);
		expect(getDiagnosticTracker().getStats().totalShown).toBeGreaterThan(
			shownBefore,
		);
	});

	it("does not record when record=false (#C)", async () => {
		clearWidgetState();
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			diagnostics: [blockingDiagnostic],
		});

		await analyzeFile(tsFile, tmpDir, { record: false });

		expect(getFileDiagnosticSummaries().length).toBe(0);
	});

	// Recurrence (#6776): the pipeline says once per file that a slow check is not
	// done (#5258), and an empty answer reads as clean to the hook's agent.
	it("tells an after-edit hook of an unfinished check on every edit", async () => {
		const reason = "the check is still running";
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			verdict: { checked: false, reason, repeat: true },
		});
		const { told } = await analyzeForSession(tsFile, tmpDir);
		expect(told).toBe(
			`⚠ not checked: ${reason} (no findings is not a clean result)\n\n${NO_GRAPH}`,
		);
	});

	// Recurrence (#6776): the hook runs pi's checks, whose fixers would rewrite
	// a file that the host's agent is still editing.
	it("leaves the bytes of an edit alone", async () => {
		const file = path.join(tmpDir, "app.py");
		fs.writeFileSync(file, "import os\n");
		fs.writeFileSync(path.join(tmpDir, "ruff.toml"), "");
		setProjectTrustState("trusted");
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		const found = vi
			.spyOn(RuffClient.prototype, "resolveCommandForFile")
			.mockResolvedValue({ cwd: tmpDir, command: "ruff" });
		const fix = vi
			.spyOn(RuffClient.prototype, "fixFileAsync")
			.mockResolvedValue({ changed: false, fixed: 0 });
		const { told } = await analyzeForSession(file, tmpDir, { tool: "Edit" });
		expect(told).toBe(NO_GRAPH);
		expect(fix).not.toHaveBeenCalled();
		found.mockRestore();
		fix.mockRestore();
		resetProjectTrust();
	});

	// Recurrence (#6776): the edit owner is for files of the project. A file
	// outside it is answered as a question is, and no edit of it is kept.
	it("answers an edit outside the project as a question", async () => {
		const cwd = path.join(tmpDir, "project");
		fs.mkdirSync(cwd);
		const roots: (string | undefined)[] = [];
		vi.mocked(dispatchForFile).mockImplementation(async () => {
			roots.push(unadmittedSpawnRoot());
			return emptyResult;
		});
		await analyzeFile(tsFile, cwd);
		const { told } = await analyzeForSession(tsFile, cwd, { tool: "Edit" });
		expect(told).toBeUndefined();
		expect(roots[0]).toBeDefined();
		expect(roots).toEqual([roots[0], roots[0]]);
		expect(readProjectChanges(cwd)).toEqual([]);
	});

	// Recurrence (#6776): a released hook sends no `edit` field.
	it("registers a request without the edit field as an edit of unknown lines", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		await analyzeForSession(tsFile, tmpDir);
		expect(
			Object.keys(new CacheManager().readTurnState(tmpDir).files),
		).toHaveLength(1);
		expect(readProjectChanges(tmpDir).map((row) => row.source)).toEqual([
			"agent-tool:unknown",
		]);
	});

	// Recurrence (#6776): the entry was taken after the dispatch, so a dispatch
	// that threw lost the edit. Two edits without an id are two edits.
	it("keeps an edit whose analysis throws, and each edit without an id", async () => {
		vi.mocked(dispatchForFile).mockRejectedValue(new Error("no dispatch"));
		for (const id of [undefined, undefined, "", ""])
			await expect(
				analyzeForSession(tsFile, tmpDir, { tool: "Write", id }),
			).rejects.toThrow("no dispatch");
		expect(
			Object.keys(new CacheManager().readTurnState(tmpDir).files),
		).toHaveLength(1);
		expect(readProjectChanges(tmpDir).map((row) => row.source)).toEqual([
			"agent-write",
			"agent-write",
			"agent-write",
			"agent-write",
		]);
	});

	it("claims a stale pi worklist with an explicit MCP owner without null-erasing it", async () => {
		const cache = new CacheManager();
		cache.addModifiedRange(
			tsFile,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			"stale-pi-session",
		);
		const stale = cache.readTurnState(tmpDir);
		stale.owner!.lastSeen = new Date(Date.now() - 31 * 60_000).toISOString();
		cache.writeTurnState(stale, tmpDir);
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);

		await analyzeForSession(tsFile, tmpDir);

		const state = cache.readTurnState(tmpDir);
		expect(state.sessionId).toMatch(/^mcp-/);
		expect(state.owner).toMatchObject({ kind: "mcp" });
	});

	it("does not let a live foreign MCP owner consume or extend the worklist (#1262)", () => {
		const cache = new CacheManager();
		const first = path.join(tmpDir, "first.ts");
		const second = path.join(tmpDir, "second.ts");
		fs.writeFileSync(first, "export const first = 1;\n");
		fs.writeFileSync(second, "export const second = 2;\n");
		cache.addModifiedRange(
			first,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			"mcp-live-a",
			"mcp",
		);
		const foreignState = cache.readTurnState(tmpDir);
		foreignState.owner!.pid = process.pid + 1;
		cache.writeTurnState(foreignState, tmpDir);
		const killSpy = vi
			.spyOn(process, "kill")
			.mockImplementation(() => true as never);
		try {
			cache.addModifiedRange(
				second,
				{ start: 1, end: 1 },
				false,
				tmpDir,
				"mcp-live-b",
				"mcp",
			);
			const state = cache.readTurnState(tmpDir);
			expect(Object.keys(state.files)).toEqual(["first.ts"]);
			expect(
				cache.getTurnStateAccess(tmpDir, { kind: "mcp", id: "mcp-live-b" }),
			).toBe("foreign-live");
			const beforeCycle = state.turnCycles;
			expect(
				cache.clearTurnState(tmpDir, { kind: "mcp", id: "mcp-live-b" }),
			).toBe(false);
			expect(
				cache.incrementTurnCycle(tmpDir, { kind: "mcp", id: "mcp-live-b" })
					.turnCycles,
			).toBe(beforeCycle);
			expect(cache.readTurnState(tmpDir).files).toHaveProperty("first.ts");
		} finally {
			killSpy.mockRestore();
		}
	});

	it("allows a same-process session handoff to advance and clear turn state", () => {
		const cache = new CacheManager();
		const file = path.join(tmpDir, "same-process.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		cache.addModifiedRange(
			file,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			"pi-old",
			"pi",
		);

		expect(
			cache.incrementTurnCycle(tmpDir, { kind: "pi", id: "pi-new" }).turnCycles,
		).toBe(1);
		expect(cache.clearTurnState(tmpDir, { kind: "pi", id: "pi-new" })).toBe(
			true,
		);
		expect(cache.readTurnState(tmpDir).files).toEqual({});
	});

	it("preserves explicit writer ownership across pi/MCP handoffs (#1262)", () => {
		const cache = new CacheManager();
		const piFile = path.join(tmpDir, "pi.ts");
		const mcpFile = path.join(tmpDir, "mcp.ts");
		const sameSessionFile = path.join(tmpDir, "same-session.ts");
		for (const file of [piFile, mcpFile, sameSessionFile]) {
			fs.writeFileSync(file, "export const value = 1;\n");
		}

		cache.addModifiedRange(
			piFile,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			"pi-a",
			"pi",
		);
		// A live MCP writer cannot consume or claim the pi worklist.
		cache.addModifiedRange(
			mcpFile,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			"mcp-a",
			"mcp",
		);
		expect(cache.readTurnState(tmpDir).files).not.toHaveProperty("mcp.ts");

		// A repeated PostToolUse from the same MCP session extends its own worklist.
		cache.addModifiedRange(
			sameSessionFile,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			"pi-a",
			"pi",
		);
		expect(cache.readTurnState(tmpDir).files).toHaveProperty("same-session.ts");

		// sessionId:null is non-claiming: it may append a file but never erases owner.
		cache.addModifiedRange(
			mcpFile,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			null,
			"mcp",
		);
		expect(cache.readTurnState(tmpDir).owner).toMatchObject({
			kind: "pi",
			id: "pi-a",
		});

		// A different pi session can replace the owner only after its heartbeat is stale.
		const stale = cache.readTurnState(tmpDir);
		stale.owner!.lastSeen = new Date(Date.now() - 31 * 60_000).toISOString();
		cache.writeTurnState(stale, tmpDir);
		cache.addModifiedRange(
			mcpFile,
			{ start: 1, end: 1 },
			false,
			tmpDir,
			"mcp-b",
			"mcp",
		);
		expect(cache.readTurnState(tmpDir).owner).toMatchObject({
			kind: "mcp",
			id: "mcp-b",
		});
	});

	it("leaves turn-state untouched by default (#A)", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		await analyzeFile(tsFile, tmpDir);
		const turnState = new CacheManager().readTurnState(tmpDir);
		expect(Object.keys(turnState.files).length).toBe(0);
	});

	// ── #536: warm-mode graph maintenance gating ────────────────────────────

	it("does not update the graph by default (refreshCaches unset)", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		await analyzeFile(tsFile, tmpDir);
		expect(mockBuildOrUpdateGraph).not.toHaveBeenCalled();
	});

	it("updates the graph when refreshCaches:true and dispatch has no blockers", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		await analyzeFile(tsFile, tmpDir, { refreshCaches: true });
		expect(mockBuildOrUpdateGraph).toHaveBeenCalledTimes(1);
		expect(mockBuildOrUpdateGraph).toHaveBeenCalledWith(
			tmpDir,
			[tsFile],
			expect.anything(),
		);
	});

	it("updates the graph for a Java file, which the cascade now models (#5040)", async () => {
		// Recurrence: CASCADE_GRAPH_KINDS is the one file-kind set both the pi
		// cascade and this warm-analyze seam read. Java was absent from it, so a
		// warm pilens_analyze of a Java file never fed the graph that
		// pilens_module_report answers from, while the review graph itself already
		// resolved Java imports.
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		const javaFile = path.join(tmpDir, "src", "lib", "Lib.java");
		fs.mkdirSync(path.dirname(javaFile), { recursive: true });
		fs.writeFileSync(
			javaFile,
			"package lib;\n\npublic class Lib {\n    public static int foo(int x) {\n        return x;\n    }\n}\n",
		);
		await analyzeFile(javaFile, tmpDir, { refreshCaches: true });
		expect(mockBuildOrUpdateGraph).toHaveBeenCalledTimes(1);
		expect(mockBuildOrUpdateGraph).toHaveBeenCalledWith(
			tmpDir,
			[javaFile],
			expect.anything(),
		);
	});

	it("skips the graph update when the dispatch has blockers, even with refreshCaches:true", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue({
			...emptyResult,
			diagnostics: [blockingDiagnostic],
			blockers: [blockingDiagnostic],
			hasBlockers: true,
		});
		await analyzeFile(tsFile, tmpDir, { refreshCaches: true });
		expect(mockBuildOrUpdateGraph).not.toHaveBeenCalled();
	});

	it("skips the graph update for a file kind the graph doesn't model", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		const csv = path.join(tmpDir, "data.csv");
		fs.writeFileSync(csv, "a,b\n1,2\n");
		await analyzeFile(csv, tmpDir, { refreshCaches: true });
		expect(mockBuildOrUpdateGraph).not.toHaveBeenCalled();
	});

	it("never fails the analysis when the graph update throws", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		mockBuildOrUpdateGraph.mockRejectedValueOnce(new Error("graph boom"));
		const result = await analyzeFile(tsFile, tmpDir, { refreshCaches: true });
		expect(result.counts.diagnostics).toBe(0);
	});

	// RECURRENCE GUARDED: shape 74. `pilens_analyze` joined its `path` argument
	// onto the cwd with a bare `path.resolve`, so `~/app.ts` named
	// `<cwd>/~/app.ts`, while the sibling MCP tools resolve the same argument
	// through `resolveHostToolPath`. No pi runs an MCP process
	// (`declareNoPiHost`), so a leading `@` stays part of the name (#6579).
	it.each(["@app.ts", "~/app.ts"])(
		"analyzes the file a host spelling names: %s (shape 74)",
		async (spelling) => {
			vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
			const { home, restore } = pinFixtureHome("mcp-analyze-host-path");
			declareNoPiHost();
			try {
				const homeFile = path.join(home, "app.ts");
				fs.writeFileSync(homeFile, "export const a = 1;\n");
				const atFile = path.join(tmpDir, "@app.ts");
				fs.writeFileSync(atFile, "export const a = 1;\n");
				const result = await analyzeFile(spelling, tmpDir);
				expect(result.filePath).toBe(
					spelling === "@app.ts" ? atFile : homeFile,
				);
			} finally {
				_resetHostVersionFloorForTests();
				restore();
			}
		},
	);

	// RECURRENCE GUARDED: Qodo MEDIUM on #5494 b599493fb. `pilens_analyze` takes
	// `cwd` as a free string. `resolveHostToolPath` expanded a `~` cwd to find
	// the file, but host creation, root classification, dispatch and turn-state
	// registration kept the raw `~`, which `path.resolve` reads as `<process
	// cwd>/~`: the file resolved into the workspace while every other seam
	// judged it outside, so the worklist stayed empty.
	it("uses one absolute root for a host-spelled cwd (Qodo, #5494)", async () => {
		vi.mocked(dispatchForFile).mockResolvedValue(emptyResult);
		const { home, restore } = pinFixtureHome("mcp-analyze-host-cwd");
		try {
			// The fixture home lives under the checkout's gitignored `.probe-home`;
			// mark home itself as the project root so the #6401 ignore gate does
			// not classify the fixture file under the checkout's `.gitignore`.
			fs.mkdirSync(path.join(home, ".git"));
			const homeFile = path.join(home, "app.ts");
			fs.writeFileSync(homeFile, "export const a = 1;\n");
			const result = await analyzeForSession("app.ts", "~");
			expect(result.filePath).toBe(homeFile);
			expect(vi.mocked(dispatchForFile).mock.calls[0][0].cwd).toBe(home);
			expect(Object.keys(new CacheManager().readTurnState(home).files)).toEqual(
				["app.ts"],
			);
		} finally {
			restore();
		}
	});
});

// #3160 F1: `analyzeFile` records into widget-state with the RAW absPath it
// derives from `pilens_analyze`'s agent-supplied `file` arg
// (clients/mcp/analyze.ts:437-439/469) — unlike clients/pipeline.ts:1612,
// which always records `ctx.filePath`, already canonicalized to on-disk
// casing by `createDispatchContext` (#2016/#3098). Two production writers,
// one raw and one canonical, for the SAME `allDiagnostics` map. Before this
// fix a mis-cased `pilens_analyze` call created a SEPARATE, orphaned
// widget-state record that `lens_diagnostic_mark`'s #3160 cross-check fix
// (normalizing the READ side only) could never reach under ANY caller
// spelling. `recordDiagnostics` is now normalized at the write side too
// (clients/mcp/analyze.ts:469), so the analyze-written record collapses
// onto the SAME canonical key a prior canonical write (e.g. the dispatcher's
// `recordRunner`, simulated directly here) already established — the mark
// tool must reanchor under EITHER spelling of the file.
describe("analyzeFile — widget cross-check key parity across writers (#3160 F1)", () => {
	it("a mis-cased pilens_analyze write and a canonical dispatcher write land under ONE widget-state key", async (ctx) => {
		const fixture = createCaseAliasFixture(tmpDir, {
			content: "const a = 1;\nconst b = 2;\nconst target = bad();\n",
		});
		ctx.skip(fixture.skipReason !== undefined, fixture.skipReason ?? "");

		// A prior per-edit dispatch already touched this file canonically —
		// clients/pipeline.ts always keys from ctx.filePath (#2016/#3098).
		// Modeled directly via the same widget-state primitive
		// clients/dispatch/dispatcher.ts calls (recordRunner(ctx.filePath, ...)).
		recordRunner(fixture.onDisk, "eslint", "succeeded", 0, 5, 1);

		// The agent now calls pilens_analyze with the MIS-CASED spelling it
		// typed; analyzeFile resolves this to fixture.rawMisCased and (after
		// the F1 fix) records under normalizeMapKey(absPath).
		vi.mocked(dispatchForFile).mockResolvedValue({
			diagnostics: [
				{
					id: "bad-1",
					message: "bad call",
					filePath: fixture.rawMisCased,
					line: 3,
					column: 1,
					severity: "error" as const,
					semantic: "blocking" as const,
					tool: "eslint",
					rule: "no-bad",
				},
			],
			blockers: [],
			warnings: [],
			baselineWarningCount: 0,
			fixed: [],
			resolvedCount: 0,
			output: "",
			blockerOutput: "",
			verdict: CHECKED_BY_FIXTURE,
			hasBlockers: false,
		});

		const misCasedRelative = path.relative(tmpDir, fixture.rawMisCased);
		await analyzeFile(misCasedRelative, tmpDir);

		const markTool = createLensDiagnosticMarkTool(() => tmpDir);
		const runMark = (filePath: string) =>
			markTool.execute(
				"call-1",
				{
					filePath,
					line: 2, // stale
					message: "bad call",
					rule: "no-bad",
					tool: "eslint",
					disposition: "false-positive",
				},
				undefined,
				() => {},
				{ cwd: tmpDir },
			);

		const onDiskRelative = path.relative(tmpDir, fixture.onDisk);
		const viaCanonical = await runMark(onDiskRelative);
		expect(viaCanonical.isError).toBeFalsy();
		expect(String(viaCanonical.content[0]?.text)).toMatch(
			/reanchored from line 2 to 3/,
		);

		const viaMisCased = await runMark(misCasedRelative);
		expect(viaMisCased.isError).toBeFalsy();
		expect(String(viaMisCased.content[0]?.text)).toMatch(
			/reanchored from line 2 to 3/,
		);
	});
});

describe("analyzeFile — absolute dot-segment `file` argument (#3184)", () => {
	// #3184: the SAME `path.isAbsolute(x) ? x : path.resolve(cwd, x)` line
	// (clients/mcp/analyze.ts:437-439) also passes an already-ABSOLUTE agent
	// argument through untouched, and before the path-utils fix
	// `normalizeMapKey` did not fold dot segments on POSIX — so an absolute
	// `file` argument containing `/../` recorded the analysis under a key no
	// reader derives (every canonical writer keys through `path.resolve`
	// first). The dot segment is built by string CONCATENATION;
	// `path.join`/`path.resolve` would fold it and make the fixture vacuous.
	it("an absolute pilens_analyze `file` argument with a dot segment lands under the canonical widget-state key", async () => {
		fs.mkdirSync(path.join(tmpDir, "sub"), { recursive: true });
		const plainAbs = path.join(tmpDir, "sub", "a.ts");
		fs.writeFileSync(
			plainAbs,
			"const a = 1;\nconst b = 2;\nconst t = bad();\n",
		);
		const dotSegmentAbs = `${path.join(tmpDir, "sub")}${path.sep}..${path.sep}sub${path.sep}a.ts`;
		expect(dotSegmentAbs).toContain("..");
		expect(fs.realpathSync.native(dotSegmentAbs)).toBe(
			fs.realpathSync.native(plainAbs),
		);

		vi.mocked(dispatchForFile).mockResolvedValue({
			diagnostics: [
				{
					id: "bad-1",
					message: "bad call",
					filePath: dotSegmentAbs,
					line: 3,
					column: 1,
					severity: "error" as const,
					semantic: "blocking" as const,
					tool: "eslint",
					rule: "no-bad",
				},
			],
			blockers: [],
			warnings: [],
			baselineWarningCount: 0,
			fixed: [],
			resolvedCount: 0,
			output: "",
			blockerOutput: "",
			verdict: CHECKED_BY_FIXTURE,
			hasBlockers: false,
		});

		await analyzeFile(dotSegmentAbs, tmpDir);

		const markTool = createLensDiagnosticMarkTool(() => tmpDir);
		const result = await markTool.execute(
			"call-1",
			{
				filePath: path.relative(tmpDir, plainAbs),
				line: 2, // stale
				message: "bad call",
				rule: "no-bad",
				tool: "eslint",
				disposition: "false-positive",
			},
			undefined,
			() => {},
			{ cwd: tmpDir },
		);
		expect(result.isError).toBeFalsy();
		expect(String(result.content[0]?.text)).toMatch(
			/reanchored from line 2 to 3/,
		);
	});
});

// #3573: the row `pilens_analyze` records is stamped at the analysis's first
// read, not after the dispatch. The first read is the LSP warm-up's: the
// dispatch that follows can serve the diagnostics the warm-up's content
// produced. A write that lands after that read, while the analysis is still
// running, is then newer than the row and `reconcileStaleWidgetFiles` drops it.
describe("analyzeFile stamps its widget row at the analysis read (#3573)", () => {
	const T_READ = 1_900_000_000_000;
	const T_EDIT = T_READ + 400;
	const T_REC = T_READ + 1500;
	const setMtime = (file: string, ms: number) =>
		fs.utimesSync(file, ms / 1000, ms / 1000);

	/** The dispatch analyses from T_READ to T_REC; `during` runs at T_EDIT. */
	function dispatchBlocker(during?: () => void) {
		vi.mocked(dispatchForFile).mockImplementation(async () => {
			vi.setSystemTime(T_EDIT);
			during?.();
			vi.setSystemTime(T_REC);
			return {
				...emptyResult,
				diagnostics: [blockingDiagnostic],
				blockers: [blockingDiagnostic],
				hasBlockers: true,
			};
		});
	}

	const rewrite = () => {
		fs.writeFileSync(tsFile, "export const a = 2;\n");
		setMtime(tsFile, T_EDIT);
	};

	const rows = () =>
		getFileDiagnosticSummaries().flatMap((s) => s.diagnostics ?? []);

	beforeEach(() => {
		setMtime(tsFile, T_READ - 1000);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(T_READ);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("drops the row when the file is rewritten during the dispatch (#3573)", async () => {
		dispatchBlocker(rewrite);
		await analyzeFile(tsFile, tmpDir);
		expect(rows()).toHaveLength(1);
		expect(await reconcileStaleWidgetFiles()).toBe(1);
		expect(rows()).toEqual([]);
	});

	it("drops the row when the file is rewritten after the LSP warm-up read it (#3573)", async () => {
		mockSupportsLSP.mockReturnValue(true);
		mockTouchFile.mockImplementationOnce(async () => {
			vi.setSystemTime(T_EDIT);
			rewrite();
			vi.setSystemTime(T_REC);
			return undefined;
		});
		dispatchBlocker();
		await analyzeFile(tsFile, tmpDir);
		expect(mockTouchFile).toHaveBeenCalledTimes(1);
		expect(await reconcileStaleWidgetFiles()).toBe(1);
		expect(rows()).toEqual([]);
	});

	it("keeps the row when the file was written before the analysis read it (#3573)", async () => {
		// Its mtime leads the clock by 40 ms: the #1710 skew the tolerance absorbs.
		setMtime(tsFile, T_READ + 40);
		dispatchBlocker();
		await analyzeFile(tsFile, tmpDir);
		expect(await reconcileStaleWidgetFiles()).toBe(0);
		expect(rows()).toEqual([
			expect.objectContaining({ message: "Type error", observedAt: T_READ }),
		]);
	});
});

// Recurrence prevented: #5391 review B1 and B2. `formatAnalyze` read
// `result.verdict.checked` on a worker reply cast without validation, so a
// reply from a build before the field threw instead of reading as not checked.
describe("verdictUncheckedReason (#5287)", () => {
	it("reads a reply without a verdict as unchecked, never as clean", () => {
		expect(verdictUncheckedReason(undefined)).toContain(
			"did not report whether a check completed",
		);
	});

	it("names the reason of an unchecked verdict and is silent for a checked one", () => {
		expect(
			verdictUncheckedReason({
				checked: false,
				reason: "no analyzer handles this file type",
			}),
		).toBe("no analyzer handles this file type");
		expect(verdictUncheckedReason(CHECKED_BY_FIXTURE)).toBeUndefined();
	});
});
