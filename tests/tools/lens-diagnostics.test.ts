import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toDisplayPath, toPosix } from "../../clients/path-utils.js";
import { withPlatform } from "../support/platform-stub.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import * as lspConfig from "../../clients/lsp/config.js";
import { LSP_SERVERS } from "../../clients/lsp/server.js";
import { createLensDiagnosticMarkTool } from "../../tools/lens-diagnostic-mark.js";
import { hashDiagnosticContent } from "../../clients/lsp/diagnostic-binding.js";
import { PROJECT_DIAGNOSTICS_CACHE_VERSION } from "../../clients/project-diagnostics/cache.js";
import {
	_resetDeferredForTests,
	_resetStateCacheForTests,
} from "../../clients/diagnostic-dispositions.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	_setRecentPhasesForTest,
	getRecentLoggedPhases,
	resetOncePerSessionPhases,
} from "../../clients/latency-logger.js";
import { resetProjectLensConfigCache } from "../../clients/project-lens-config.js";
import {
	pinFixtureHome,
	removeTempDirSync,
	createPathIdentityFixture,
} from "../clients/test-utils.js";
import { STALE_LINE_MARKER } from "../../clients/stale-marker.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import type { Theme } from "@earendil-works/pi-coding-agent";

const projectDiagnosticsMocks = vi.hoisted(() => ({
	scanProjectDiagnostics: vi.fn(),
	loadProjectDiagnosticsSnapshot: vi.fn(),
	loadProjectDiagnosticsDeltaReport: vi.fn(),
	hasOutdatedProjectDiagnosticsSnapshot: vi.fn(),
}));

// #585: mode=full now fetches the heavyweight analyzers (knip/jscpd/madge/
// gitleaks/govulncheck/trivy/dead-code) FRESH via `fetchFreshProjectDiagnostics`
// instead of reading `cacheManager` directly — mock that seam (and the
// `loadBootstrapClients()` singleton it's handed) so these tests never
// construct real analyzer clients / spawn real external tools. Defaults to
// "nothing extra" so tests that don't care about this path are unaffected;
// individual tests below override the resolved value to exercise it.
const freshFetchMocks = vi.hoisted(() => ({
	fetchFreshProjectDiagnostics: vi.fn(),
}));

// #1623 fix-round F6: `ANALYZER_IDS` flows through from the REAL module via
// `importOriginal` rather than a hand-duplicated array — a hand-copy is
// exactly the parallel-list anti-pattern #883/#585 (this module's own
// header) exist to prevent, and it drifted silently once already (the F6
// finding). Only `fetchFreshProjectDiagnostics` — the expensive, real-tool-
// spawning half — is replaced.
vi.mock(
	"../../clients/project-diagnostics/fresh-fetch.js",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("../../clients/project-diagnostics/fresh-fetch.js")
			>();
		return {
			...actual,
			fetchFreshProjectDiagnostics:
				freshFetchMocks.fetchFreshProjectDiagnostics,
		};
	},
);

vi.mock("../../clients/bootstrap.js", () => ({
	loadBootstrapClients: vi.fn().mockResolvedValue({}),
}));

vi.mock("../../clients/project-diagnostics/scanner.js", () => ({
	scanProjectDiagnostics: projectDiagnosticsMocks.scanProjectDiagnostics,
}));

// #2154: the version comes from the REAL module. A hand-copied `2` here
// silently drifted the moment the constant moved to 3, leaving these tests
// asserting against a version production no longer writes.
vi.mock(
	"../../clients/project-diagnostics/cache.js",
	async (importOriginal) => ({
		PROJECT_DIAGNOSTICS_CACHE_VERSION: (
			await importOriginal<
				typeof import("../../clients/project-diagnostics/cache.js")
			>()
		).PROJECT_DIAGNOSTICS_CACHE_VERSION,
		loadProjectDiagnosticsSnapshot:
			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot,
		loadProjectDiagnosticsDeltaReport:
			projectDiagnosticsMocks.loadProjectDiagnosticsDeltaReport,
		hasOutdatedProjectDiagnosticsSnapshot:
			projectDiagnosticsMocks.hasOutdatedProjectDiagnosticsSnapshot,
		// Identity passthrough — these tests exercise ignore-filtering, not on-disk
		// staleness (covered in project-diagnostics.test.ts).
		reconcileProjectDiagnosticsSnapshot: (
			snapshot: import("../../clients/project-diagnostics/types.js").ProjectDiagnosticsSnapshot,
		) => ({ snapshot, staleDropped: 0 }),
	}),
);

// ── Mock widget state ─────────────────────────────────────────────────────────

const mockSummaries: ReturnType<
	(typeof import("../../clients/widget-state.js"))["getFileDiagnosticSummaries"]
> = [];

let mockDependencyDemoted = 0;

const reconcileScanDiagnosticsMock = vi.fn().mockReturnValue(true);
const reconcileCorrelatedScanDiagnosticsMock = vi.fn();

vi.mock("../../clients/widget-state.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/widget-state.js")>();
	return {
		...actual,
		getFileDiagnosticSummaries: () => mockSummaries,
		// No stale record exists in this file's mocked summaries, so the sweep
		// reports nothing. The stale-evidence verdict runs against the real store in
		// lens-diagnostics-session-evidence.test.ts.
		reconcileStaleWidgetFiles: async () => 0,
		reconcileStaleWidgetDependencyBlockers: async () => mockDependencyDemoted,
		reconcileScanDiagnostics: (...args: unknown[]) =>
			reconcileScanDiagnosticsMock(...args),
		reconcileCorrelatedScanDiagnostics: (...args: unknown[]) =>
			reconcileCorrelatedScanDiagnosticsMock(...args),
	};
});

// #1641: the past-EOF gate's demote/log logic is real (imported for real
// below); only its resync side effect is mocked here so a demoted-line test
// never reaches into the real LSP service / spawns a real language server.
const resyncDocumentOnPastEofMock = vi.hoisted(() => vi.fn());
vi.mock(
	"../../clients/diagnostic-line-freshness.js",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("../../clients/diagnostic-line-freshness.js")
			>();
		return { ...actual, resyncDocumentOnPastEof: resyncDocumentOnPastEofMock };
	},
);

beforeEach(() => {
	resetDegradationLedger();
	// #4397: the once-per-session claims (`runner_coverage_retired` per runner)
	// are process state shared by every case; a case that logs the row must not
	// depend on which sibling consumed the claim first.
	resetOncePerSessionPhases();
	projectDiagnosticsMocks.scanProjectDiagnostics.mockReset();
	projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReset();
	projectDiagnosticsMocks.loadProjectDiagnosticsDeltaReport.mockReset();
	projectDiagnosticsMocks.hasOutdatedProjectDiagnosticsSnapshot.mockReset();
	freshFetchMocks.fetchFreshProjectDiagnostics.mockReset();
	freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
		diagnostics: [],
		runners: [],
		analyzed: [],
		cold: [],
		timings: {},
	});
	mockSummaries.length = 0;
	mockDependencyDemoted = 0;
	reconcileScanDiagnosticsMock.mockReset().mockReturnValue(true);
	reconcileCorrelatedScanDiagnosticsMock.mockReset();
	resetProjectLensConfigCache();
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeCacheManager(data: Record<string, unknown> = {}) {
	return {
		readCache: vi.fn((key: string) =>
			data[key]
				? { data: data[key], meta: { savedAt: "", scanner: key } }
				: undefined,
		),
	};
}

function makeTool(
	cacheData: Record<string, unknown> = {},
	lspService?: unknown,
) {
	return createLensDiagnosticsTool(
		makeCacheManager(cacheData) as any,
		() => "/proj",
		() => lspService as any,
	);
}

function run(
	tool: ReturnType<typeof makeTool>,
	params: Record<string, unknown> = {},
	cwd = "/proj",
) {
	return tool.execute("1", params, new AbortController().signal, null, { cwd });
}

/**
 * #3196: maps every indented row/label line in a mode=delta render to the
 * unindented header line immediately above it — the exact pairing the
 * `lines.includes(rel)` header-suppression bug broke, since a later tier's
 * rows for a file already headed elsewhere in the buffer land under
 * whichever OTHER header the buffer's tail happens to sit under instead of
 * their own file's.
 */
function deltaBlocksByHeader(text: string): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	let header: string | undefined;
	for (const line of text.split("\n")) {
		if (
			line.length > 0 &&
			!line.startsWith(" ") &&
			!line.startsWith("Summary")
		) {
			header = line;
			out[header] ??= [];
		} else if (header !== undefined && line.startsWith(" ")) {
			out[header]?.push(line.trim());
		}
	}
	return out;
}

describe("lens_diagnostics compact filename", () => {
	it("names a real one-file paths request", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-one-file-"));
		const file = path.join(cwd, "app.ts");
		fs.writeFileSync(file, "const app = 1;\n");
		const service = {
			announceCreatedFiles: vi.fn(),
			sweepDocumentDrift: vi.fn(async () => undefined),
			touchFile: vi.fn(async () => undefined),
			getDiagnostics: vi.fn(async () => []),
			getCapabilitySnapshots: vi.fn(async () => []),
		};
		try {
			const tool = makeTool({}, service);
			const result = await run(tool, { source: "lsp", paths: [file] }, cwd);
			expect(tool.renderResult).toBeDefined();
			const rendered = (
				tool.renderResult!(result, { expanded: false }, {} as Theme, {
					args: { source: "lsp", paths: [file] },
				}) as any
			)
				.render(200)
				.join("\n");
			expect(rendered).toContain("lens_diagnostics app.ts — 0 diagnostics");
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("uses the diagnosed file when path and paths are both supplied", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-both-paths-"));
		const diagnosed = path.join(cwd, "diagnosed.ts");
		const unrelated = path.join(cwd, "unrelated.ts");
		fs.writeFileSync(diagnosed, "const diagnosed = 1;\n");
		fs.writeFileSync(unrelated, "const unrelated = 1;\n");
		const service = {
			announceCreatedFiles: vi.fn(),
			sweepDocumentDrift: vi.fn(async () => undefined),
			touchFile: vi.fn(async () => undefined),
			getDiagnostics: vi.fn(async () => []),
			getCapabilitySnapshots: vi.fn(async () => []),
		};
		try {
			const tool = makeTool({}, service);
			const result = await run(
				tool,
				{ source: "lsp", path: unrelated, paths: [diagnosed] },
				cwd,
			);
			expect(tool.renderResult).toBeDefined();
			const rendered = (
				tool.renderResult!(result, { expanded: false }, {} as Theme, {
					args: { source: "lsp", path: unrelated, paths: [diagnosed] },
				}) as any
			)
				.render(200)
				.join("\n");
			expect(rendered).toContain(
				"lens_diagnostics diagnosed.ts — 0 diagnostics",
			);
			expect(rendered).not.toContain("unrelated.ts");
		} finally {
			removeTempDirSync(cwd);
		}
	});
});

describe("lens_diagnostics compact line for a file no language server answered (#4322)", () => {
	it("says no language server answered rather than that it cannot confirm clean", () => {
		const tool = makeTool({}, {});
		const rendered = (
			tool.renderResult!(
				{
					content: [
						{ type: "text", text: "Primary LSP (json): not available" },
					],
					details: {
						source: "lsp",
						mode: "file",
						filePath: "/project/probe.json",
						totalDiagnostics: 0,
						unconfirmed: true,
						primaryUnavailable: "Primary LSP (json): not available",
					},
				} as any,
				{ expanded: false },
				{} as Theme,
				{ args: { source: "lsp", path: "/project/probe.json" } },
			) as any
		)
			.render(200)
			.join("\n");
		expect(rendered).toContain(
			"lens_diagnostics probe.json — unconfirmed (no primary language server answered)",
		);
	});
});

function withIgnoredFixture<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-ignore-"));
	fs.writeFileSync(
		path.join(cwd, ".pi-lens.json"),
		JSON.stringify({
			ignore: ["**/.history/**", "pi-session-*.html", "ignored/**"],
		}),
	);
	resetProjectLensConfigCache();
	return fn(cwd).finally(() => {
		removeTempDirSync(cwd);
		resetProjectLensConfigCache();
	});
}

describe("lens_diagnostics source and scope routing", () => {
	it("applies the same severity threshold to session and LSP sources", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-severity-threshold-"),
		);
		const file = path.join(cwd, "threshold.ts");
		fs.writeFileSync(file, "const threshold = 1;\n");
		const tiers = [
			["error", "SESSION-ERROR", 1],
			["warning", "SESSION-WARNING", 2],
			["info", "SESSION-INFO", 3],
			["hint", "SESSION-HINT", 4],
		] as const;
		mockSummaries.push(
			sum(
				file,
				{ blocking: 1, errors: 1, warnings: 1, advisories: 2 },
				{
					diagnostics: tiers.map(([severity, message]) => ({
						severity,
						semantic: severity === "error" ? "blocking" : undefined,
						message,
						line: 1,
					})),
				},
			),
		);
		const service = {
			announceCreatedFiles: vi.fn(),
			sweepDocumentDrift: vi.fn(async () => undefined),
			touchFile: vi.fn(async () => undefined),
			getDiagnostics: vi.fn(async () =>
				tiers.map(([, message, severity]) => ({
					severity,
					message: message.replace("SESSION", "LSP"),
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
				})),
			),
			getCapabilitySnapshots: vi.fn(async () => []),
		};
		try {
			for (const [severity, expected] of [
				["error", ["ERROR"]],
				["warning", ["ERROR", "WARNING"]],
				["information", ["ERROR", "WARNING", "INFO"]],
				["hint", ["ERROR", "WARNING", "INFO", "HINT"]],
			] as const) {
				const sessionText = String(
					(await run(makeTool(), { mode: "all", severity }, cwd)).content[0]
						.text,
				);
				const lspText = String(
					(
						await run(
							makeTool({}, service),
							{ source: "lsp", scope: "paths", paths: [file], severity },
							cwd,
						)
					).content[0].text,
				);
				const expectedTiers: readonly string[] = expected;
				expect(
					expected
						.map((tier) => `SESSION-${tier}`)
						.every((message) => sessionText.includes(message)),
				).toBe(true);
				expect(
					expected
						.map((tier) => `LSP-${tier}`)
						.every((message) => lspText.includes(message)),
				).toBe(true);
				for (const tier of ["ERROR", "WARNING", "INFO", "HINT"])
					if (!expectedTiers.includes(tier)) {
						expect(sessionText).not.toContain(`SESSION-${tier}`);
						expect(lspText).not.toContain(`LSP-${tier}`);
					}
			}
		} finally {
			mockSummaries.length = 0;
			removeTempDirSync(cwd);
		}
	});

	it("keeps an error-only file visible at the warning threshold", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-severity-error-only-"),
		);
		const file = path.join(cwd, "error-only.ts");
		fs.writeFileSync(file, "const errorOnly = 1;\n");
		mockSummaries.push(
			sum(
				file,
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "SESSION-ERROR-ONLY",
							line: 1,
						},
					],
				},
			),
		);
		const service = {
			announceCreatedFiles: vi.fn(),
			sweepDocumentDrift: vi.fn(async () => undefined),
			touchFile: vi.fn(async () => undefined),
			getDiagnostics: vi.fn(async () => [
				{
					severity: 1,
					message: "LSP-ERROR-ONLY",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
				},
			]),
			getCapabilitySnapshots: vi.fn(async () => []),
		};
		try {
			const sessionText = String(
				(await run(makeTool(), { mode: "all", severity: "warning" }, cwd))
					.content[0].text,
			);
			const lspText = String(
				(
					await run(
						makeTool({}, service),
						{
							source: "lsp",
							scope: "paths",
							paths: [file],
							severity: "warning",
						},
						cwd,
					)
				).content[0].text,
			);
			expect(sessionText).toContain("SESSION-ERROR-ONLY");
			expect(lspText).toContain("LSP-ERROR-ONLY");
		} finally {
			mockSummaries.length = 0;
			removeTempDirSync(cwd);
		}
	});

	it("routes source=lsp through the real probe implementation", async () => {
		const cwd = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-fold-lsp-")),
		);
		const file = path.join(cwd, "bad.ts");
		fs.writeFileSync(file, "const value: number = 'bad';\n");
		const service = {
			announceCreatedFiles: vi.fn(),
			sweepDocumentDrift: vi.fn(async () => undefined),
			touchFile: vi.fn(async () => undefined),
			getDiagnostics: vi.fn(async () => [
				{
					severity: 1,
					message: "probe finding",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
				},
			]),
			getCapabilitySnapshots: vi.fn(async () => []),
		};
		try {
			const result = (await run(
				makeTool({}, service),
				{ source: "lsp", scope: "paths", paths: [file] },
				cwd,
			)) as any;
			expect(result.isError).toBe(false);
			expect(result.details.source).toBe("lsp");
			expect(result.details.scope).toBe("paths");
			expect(result.content[0].text).toContain("probe finding");
			// #4323: the third argument is the config-disabled auxiliaries; this
			// tool is built without a flag resolver, so nothing is excluded.
			expect(service.getDiagnostics).toHaveBeenCalledWith(
				toPosix(file),
				"full",
				undefined,
			);
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("source=lsp workspace scans the workspace without explicit paths", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-fold-workspace-"),
		);
		fs.writeFileSync(path.join(cwd, "one.ts"), "const one = 1;\n");
		const service = {
			runWorkspaceDiagnostics: vi.fn(async () => []),
			announceCreatedFiles: vi.fn(),
			sweepDocumentDrift: vi.fn(async () => undefined),
			touchFile: vi.fn(async () => undefined),
			getDiagnostics: vi.fn(async () => []),
			getCapabilitySnapshots: vi.fn(async () => []),
		};
		try {
			const result = (await run(
				makeTool({}, service),
				{ source: "lsp", scope: "workspace" },
				cwd,
			)) as any;
			expect(result.isError).toBe(false);
			expect(service.getDiagnostics).toHaveBeenCalled();
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("source=lsp workspace with an explicit path restricts the sweep to it, not the whole project (#2860 N2)", async () => {
		// The SKILL.md "check a folder" recipe:
		// lens_diagnostics({source:"lsp", scope:"workspace", path:"src/"}).
		// Round 2 unconditionally deleted `path`/`paths` under scope=workspace
		// and substituted `cwd`, silently widening a directory-scoped request
		// into a whole-project sweep.
		const cwd = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-fold-dir-")),
		);
		const sub = path.join(cwd, "src");
		fs.mkdirSync(sub);
		fs.writeFileSync(path.join(sub, "a.ts"), "const a = 1;\n");
		fs.writeFileSync(path.join(cwd, "outside.ts"), "const b = 1;\n");
		const touched: string[] = [];
		const service = {
			announceCreatedFiles: vi.fn(),
			sweepDocumentDrift: vi.fn(async () => undefined),
			touchFile: vi.fn(async (file: string) => {
				touched.push(file);
				return undefined;
			}),
			getDiagnostics: vi.fn(async () => []),
			getCapabilitySnapshots: vi.fn(async () => []),
		};
		try {
			const result = (await run(
				makeTool({}, service),
				{ source: "lsp", scope: "workspace", path: "src" },
				cwd,
			)) as any;
			expect(result.isError).toBe(false);
			expect(touched).toEqual([path.join(sub, "a.ts")]);
			expect(touched).not.toContain(path.join(cwd, "outside.ts"));
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("source=lsp scope=paths and the omitted-scope default behave identically (#2860 F4: delta dropped from the schema, still a real internal default)", async () => {
		// Two DIFFERENT files (not the same path reused across calls) so a
		// process-level per-file result cache cannot mask the second call's
		// own routing decision.
		const cwd = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-fold-delta-")),
		);
		const fileA = path.join(cwd, "a.ts");
		const fileB = path.join(cwd, "b.ts");
		fs.writeFileSync(fileA, "const a = 1;\n");
		fs.writeFileSync(fileB, "const b = 1;\n");
		const touchedByScope = new Map<string, string[]>();
		function makeService(key: string) {
			return {
				announceCreatedFiles: vi.fn(),
				sweepDocumentDrift: vi.fn(async () => undefined),
				touchFile: vi.fn(async (f: string) => {
					touchedByScope.set(key, [...(touchedByScope.get(key) ?? []), f]);
					return undefined;
				}),
				getDiagnostics: vi.fn(async () => []),
				getCapabilitySnapshots: vi.fn(async () => []),
			};
		}
		try {
			await run(
				makeTool({}, makeService("paths")),
				{ source: "lsp", scope: "paths", paths: [fileA] },
				cwd,
			);
			const omittedResult = await run(
				makeTool({}, makeService("omitted")),
				{ source: "lsp", paths: [fileB] },
				cwd,
			);
			expect(omittedResult.details).toMatchObject({
				source: "lsp",
				scope: "paths",
			});
			expect(touchedByScope.get("omitted")).toEqual([toPosix(fileB)]);
			expect(touchedByScope.get("paths")).toEqual([toPosix(fileA)]);
		} finally {
			removeTempDirSync(cwd);
		}
	});
});

// ── compact render header ────────────────────────────────────────────────────

// #1799: the compact header (shown in the tool-call row) reads details.totalBlocking
// / details.totalErrors / details.totalWarnings directly — no execute() call
// involved. `totalBlocking` and `totalErrors` count the SAME findings unless a
// #1631 dependency-drift demotion has revoked an error's blocking authority
// (widget-state.ts `isBlocking` vs `countDiagnostics`) while leaving it in the
// error tally — that's the one case the two totals genuinely disagree. The
// header must not print both terms for the same findings when blocking > 0,
// but must still surface drift-demoted errors when blocking === 0.
describe("lens_diagnostics compact render header", () => {
	const identityTheme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;

	function renderHeader(details: Record<string, unknown>) {
		const tool = makeTool();
		const component = tool.renderResult?.(
			{ content: [{ type: "text", text: "" }], details, isError: false },
			{ expanded: false },
			identityTheme,
			{ args: { mode: "all" }, lastComponent: undefined },
		);
		return (component?.render(200) ?? []).join("\n");
	}

	it("shows blocking and warnings only — no redundant errors term when blocking > 0 (#1799)", () => {
		const line = renderHeader({
			mode: "all",
			totalBlocking: 3,
			totalErrors: 3,
			totalWarnings: 2,
			filesWithIssues: 1,
		});
		expect(line).toContain("3 blocking");
		expect(line).toContain("2 warnings");
		expect(line).not.toMatch(/\b3 errors?\b/);
	});

	// F1 regression: 3 dependency-drift-demoted errors (#1631) have
	// blocking: 0, errors: 3 by design — isBlocking excludes any stale entry,
	// but countDiagnostics keeps a drift demotion (unlike past-eof) in the
	// error tally. An over-corrected fix that drops the errors term entirely
	// would render this "clean", contradicting the per-file row (3E) and the
	// TUI footer (●3E). The errors term must still surface when blocking === 0.
	it("surfaces drift-demoted errors when blocking is 0, instead of reporting clean (#1799 F1)", () => {
		const line = renderHeader({
			mode: "all",
			totalBlocking: 0,
			totalErrors: 3,
			totalWarnings: 0,
			filesWithIssues: 1,
		});
		expect(line).not.toContain("clean");
		expect(line).toContain("3 errors");
	});
});

describe("lens_diagnostics source=lsp compact render", () => {
	const identityTheme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;

	function render(details: Record<string, unknown>) {
		const component = makeTool().renderResult?.(
			{ content: [{ type: "text", text: "" }], details, isError: false },
			{ expanded: false },
			identityTheme,
			{ args: { source: "lsp", scope: "paths" }, lastComponent: undefined },
		);
		return (component?.render(200) ?? []).join("\n");
	}

	it("preserves severity-1 findings", () => {
		const line = render({
			source: "lsp",
			totalDiagnostics: 2,
			filesChecked: 1,
		});
		expect(line).toContain("2 diagnostics");
		expect(line).not.toContain("clean");
	});

	it("preserves unconfirmed and timed-out files", () => {
		const line = render({
			source: "lsp",
			totalDiagnostics: 0,
			filesChecked: 1,
			unconfirmedFiles: 1,
			timedOutFiles: 1,
		});
		expect(line).toContain("unconfirmed");
		expect(line).toContain("timed out");
	});

	it("preserves unavailable outcomes", () => {
		expect(
			render({
				source: "lsp",
				filesChecked: 1,
				outcomeCounts: { unavailable: 1 },
			}),
		).toContain("not confirmed");
	});

	it("preserves oversized files in the compact LSP summary (#3408)", () => {
		const line = render({
			source: "lsp",
			totalDiagnostics: 0,
			filesChecked: 1,
			cleanFiles: 0,
			outcomeCounts: { too_large: 1 },
			outcomes: [
				{
					file: "/tmp/huge.ts",
					outcome: "too_large",
					reason:
						"file too large for LSP diagnostics (2097153 bytes > 2097152 limit)",
				},
			],
		});
		expect(line).toContain("too large");
		expect(line).toContain("huge.ts");
		expect(line).toContain("2097153 bytes");
		expect(line).not.toContain("0 diagnostics");
	});

	it("renders oversized outcome paths with native separators on win32", () => {
		const line = withPlatform("win32", () =>
			render({
				source: "lsp",
				totalDiagnostics: 0,
				filesChecked: 1,
				cleanFiles: 0,
				outcomeCounts: { too_large: 1 },
				outcomes: [
					{
						file: "C:/repo/src/huge.ts",
						outcome: "too_large",
						reason: "file too large for LSP diagnostics",
					},
				],
			}),
		);
		expect(line).toContain("too large");
		expect(line).toContain("C:\\repo\\src\\huge.ts");
		expect(line).not.toContain("C:/repo/src/huge.ts");
	});
});

// ── schema ────────────────────────────────────────────────────────────────────

describe("lens_diagnostics schema", () => {
	it("passes an explicit analysis root through mode=full (#2053)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "all",
			analysisRoot: "/home/me/repo",
		});

		expect(freshFetchMocks.fetchFreshProjectDiagnostics).toHaveBeenCalledWith(
			expect.anything(),
			"/proj",
			expect.anything(),
			expect.anything(),
			expect.objectContaining({ analysisRoot: "/home/me/repo" }),
		);
	});

	// #1617/#1625, folded onto the shared line by #1634: what the fresh
	// analyzers dropped for a mark is counted with its lanes, in the text and in
	// `details`. Recurrence: the analyzer note had no pin, and once mode=full
	// gained its own count a second "suppressed by disposition" line (or a
	// `details` count that overwrote the other) went unseen.
	it("mode=full states what the analyzers dropped for a mark, with its lanes", async () => {
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: ["knip"],
			analyzed: ["knip"],
			cold: [],
			timings: {},
			failed: [],
			dispositionSuppressed: 2,
			dispositionSuppressedByLane: { knip: 2 },
		});
		const result = await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", refreshRunners: "all" },
		);
		const text = result.content[0].text;
		expect(text).toContain(
			"suppressed by disposition: 2 finding(s) (analyzer lanes: knip 2) dropped from this result",
		);
		expect(text.match(/suppressed by disposition/g)).toHaveLength(1);
		expect(result.details).toMatchObject({
			dispositionSuppressed: 2,
			dispositionSuppressedByLane: { knip: 2 },
		});
	});

	it("rejects an invalid explicit analysis root as a failed tool call (#2977 F2)", async () => {
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: [],
			cold: [],
			timings: {},
			failed: [],
			analysisRootError: "explicit analysis root is unavailable",
		});
		const result = await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{
				mode: "full",
				refreshRunners: "all",
				analysisRoot: "/missing",
			},
		);
		expect((result as { isError?: boolean }).isError).toBe(true);
		expect(result.content[0].text).toMatch(/unavailable/);
	});

	it("defaults to delta mode when no params supplied", async () => {
		const cm = makeCacheManager({});
		const tool = createLensDiagnosticsTool(cm as any, () => "/proj");
		await tool.execute("1", {}, new AbortController().signal, null, {
			cwd: "/proj",
		});
		// readCache should have been called (delta path)
		expect(cm.readCache).toHaveBeenCalled();
	});

	it("mode=all does not call LSP — reads from cache only", async () => {
		const lspService = { runWorkspaceDiagnostics: vi.fn() };
		const result = await run(makeTool({}, lspService), { mode: "all" });
		expect(result).toBeDefined();
		expect(lspService.runWorkspaceDiagnostics).not.toHaveBeenCalled();
	});

	it("exposes source and scope in the schema", () => {
		const tool = makeTool();
		const props = (tool.parameters as { properties: Record<string, any> })
			.properties;
		// #2860 round 3 N3/F4: `analyzers` was observationally identical to
		// `session` at every scope (round-2 verify N3, mutation-proof: 446
		// tests stayed green with the whole special-case deleted) and `delta`
		// was byte-identical to `paths` for source=lsp (N2/F4) — both dropped
		// from the model-facing enum rather than shipping dead choices.
		expect(props.source.enum).toEqual(["session", "lsp"]);
		expect(props.scope.enum).toEqual(["paths", "workspace"]);
		expect(props.paths.maxItems).toBe(100);
		expect(props.severity.enum).toEqual([
			"error",
			"warning",
			"information",
			"hint",
			"all",
		]);
	});

	it("distinguishes cached reporting from targeted active verification in agent guidance", () => {
		const tool = makeTool();
		for (const text of [
			tool.description,
			tool.promptSnippet,
			(tool.parameters.properties.source as unknown as { description: string })
				.description,
		]) {
			expect(text).toMatch(/session cache/i);
			expect(text).toMatch(/lsp/i);
			// #2860 round 3 F9: restored on every one of the three surfaces after
			// round 2 dropped it from promptSnippet and the source parameter's
			// own description (verify v2 mutation M7 — replacing the whole
			// promptSnippet stayed green with no caveat assertion anywhere).
			expect(text).toMatch(/empty cache[^.\n;]*(not proof|≠ clean)/i);
		}
		expect(tool.description).toContain("Empty cache is not proof of clean");
	});
});

// ── delta mode ────────────────────────────────────────────────────────────────

describe("lens_diagnostics mode=delta", () => {
	it("projects the resolved LSP cwd onto every diagnostic row (#2777)", async () => {
		mockSummaries.push({
			filePath: "/proj/src/a.ts",
			blocking: 1,
			errors: 1,
			warnings: 0,
			advisories: 0,
			hasFinalSnapshot: true,
			diagnostics: [
				{ severity: "error", semantic: "blocking", message: "boom", line: 3 },
			],
		});

		await withPlatform("win32", async () => {
			const result = await run(makeTool(), { mode: "all" });
			const text = String(result.content[0].text);
			expect(text).toContain(`cwd=${toDisplayPath(path.resolve("/proj/src"))}`);
		});
	});

	it("uses the server-owned cwd for the rendered row", async () => {
		// #2846: the renderer must not independently rediscover a marker root.
		// #4397: LSP_SERVERS is imported statically at the top of the file: a
		// dynamic import after the wall-clock case's `vi.resetModules()` is a
		// second copy the tool never reads.
		const server = LSP_SERVERS.find((entry) => entry.id === "typescript");
		if (!server) throw new Error("typescript server missing from registry");
		const originalRoot = server.root;
		server.root = async () => "/proj/server-owned-root";
		mockSummaries.push({
			filePath: "/proj/src/a.ts",
			blocking: 1,
			errors: 1,
			warnings: 0,
			advisories: 0,
			hasFinalSnapshot: true,
			diagnostics: [
				{ severity: "error", semantic: "blocking", message: "boom", line: 3 },
			],
		});
		try {
			const result = await run(makeTool(), { mode: "all" });
			expect(String(result.content[0].text)).toContain(
				`cwd=${toDisplayPath(path.resolve("/proj/server-owned-root"))}`,
			);
		} finally {
			server.root = originalRoot;
		}
	});

	// Recurrence guarded (#6758, #6840 review F2): a delta whose findings are
	// all summarized or filtered takes its own return, which no test read.
	it("a delta with only summarized or filtered findings names them", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [
							{
								line: 1,
								rule: "r",
								tool: "ast-grep",
								message: "note",
								severity: "hint",
							},
						],
					},
				],
				summary: { warnings: 1 },
			},
		});
		const text = async (extra: Record<string, unknown>) =>
			String((await run(tool, { mode: "delta", ...extra })).content[0].text);
		const summarized = await text({});
		expect(summarized).toContain("1 finding summarized or filtered out");
		expect(summarized).toMatch(/\n {2}Inspect: run /);
		expect(await text({ excludeRules: ["ast-grep:*"] })).toContain(
			"No diagnostics matched the active rule filters (1 finding excluded by includeRules/excludeRules).",
		);
	});

	it("returns clean message when caches are empty", async () => {
		const result = await run(makeTool());
		expect(String(result.content[0].text)).toContain("No");
		expect(result.details).toMatchObject({ mode: "delta" });
		// No carried-over findings → no mode=all hint.
		expect(String(result.content[0].text)).not.toContain("mode=all");
	});

	it("hints at mode=all when delta is empty but findings carried over (#190)", async () => {
		// Simulate a resume: no current-turn delta, but the session-wide view has
		// rehydrated findings.
		mockSummaries.push({
			filePath: "/proj/a.ts",
			blocking: 1,
			errors: 1,
			warnings: 1,
			advisories: 0,
			hasFinalSnapshot: true,
			diagnostics: [
				{ severity: "error", message: "boom", line: 5 },
				{ severity: "warning", message: "meh", line: 9 },
			],
		});

		const result = await run(makeTool(), { mode: "delta" });
		const text = String(result.content[0].text);
		expect(text).toContain("carried over");
		expect(text).toContain("mode=all");
		expect(text).toContain("2 findings across 1 file");
		expect(result.details).toMatchObject({
			mode: "delta",
			carriedOverFiles: 1,
		});
	});

	it("renders delta file headers with native separators on win32", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [
							{
								line: 1,
								rule: "no-unused-vars",
								tool: "eslint",
								message: "x is unused",
							},
						],
					},
				],
				summary: { warnings: 1 },
			},
		});
		await withPlatform("win32", async () => {
			const result = await run(tool, { mode: "delta" });
			const text = String(result.content[0].text);

			expect(text).toContain(`${toDisplayPath("src/foo.ts")}\n`);
			expect(text).not.toContain("\nsrc/foo.ts\n");
		});
	});

	it("formats actionable warnings from cache", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [
							{
								line: 10,
								rule: "no-unused-vars",
								tool: "eslint",
								code: undefined,
								message: "x is unused",
							},
						],
					},
				],
				summary: { warnings: 1 },
			},
		});
		const result = await run(tool, { mode: "delta" });
		const text = String(result.content[0].text);
		expect(text).toContain("foo.ts");
		expect(text).toContain("L10");
		expect(text).toContain("x is unused");
	});

	it("formats code quality warnings from cache", async () => {
		const tool = makeTool({
			"code-quality-warnings": {
				files: [
					{
						filePath: "/proj/src/bar.ts",
						warnings: [
							{
								line: 5,
								rule: "high-complexity",
								tool: "complexity",
								code: undefined,
								message: "cyclomatic complexity 20",
							},
						],
					},
				],
				summary: { warnings: 1 },
			},
		});
		const result = await run(tool, { mode: "delta" });
		const text = String(result.content[0].text);
		expect(text).toContain("bar.ts");
		expect(text).toContain("high-complexity");
	});

	it("combines actionable and quality warnings from both caches", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [{ line: 1, rule: "r1", tool: "t", message: "fixable" }],
					},
				],
				summary: { warnings: 1 },
			},
			"code-quality-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [{ line: 2, rule: "r2", tool: "t", message: "quality" }],
					},
				],
				summary: { warnings: 1 },
			},
		});
		const result = await run(tool, { mode: "delta" });
		const text = String(result.content[0].text);
		expect(text).toContain("fixable");
		expect(text).toContain("quality");
	});

	/**
	 * #3196: `formatDeltaMode`'s quality loop suppressed a file's header with
	 * `if (!lines.includes(rel)) lines.push(rel)` — true whenever the
	 * actionable loop already pushed that exact path, even though the quality
	 * rows are appended to the END of `lines`, not under that earlier header.
	 * `src/a.ts` is in both reports, `src/b.ts` in actionable only (both
	 * demoted, so every row renders): a.ts's quality row landed under
	 * whichever file's header was last in the buffer (b.ts here) instead of
	 * a.ts's own. Mutation: restoring `lines.includes(rel)` reds this.
	 */
	it("#3196: a file demoted in both reports renders its quality row under its OWN header, not another file's", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-delta-group-"));
		try {
			const aPath = path.join(cwd, "src", "a.ts");
			const bPath = path.join(cwd, "src", "b.ts");
			fs.mkdirSync(path.dirname(aPath), { recursive: true });
			fs.writeFileSync(aPath, "const a = 1;\n");
			fs.writeFileSync(bPath, "const b = 1;\n");
			const editedAtSec = (Date.now() - 5 * 60_000) / 1000;
			fs.utimesSync(aPath, editedAtSec, editedAtSec);
			fs.utimesSync(bPath, editedAtSec, editedAtSec);
			const observedAt = new Date(Date.now() - 10 * 60_000).toISOString();
			const warn = (message: string) => ({
				line: 1,
				rule: "no-unused-vars",
				tool: "eslint",
				message,
			});
			const tool = makeTool({
				"actionable-warnings": {
					files: [
						{ filePath: aPath, warnings: [warn("a is unused")] },
						{ filePath: bPath, warnings: [warn("b is unused")] },
					],
					generatedAt: observedAt,
					summary: { warnings: 2 },
				},
				"code-quality-warnings": {
					files: [{ filePath: aPath, warnings: [warn("a quality nit")] }],
					generatedAt: observedAt,
					summary: { warnings: 1 },
				},
			});
			const result = await run(tool, { mode: "delta" }, cwd);
			const text = String(result.content[0].text);
			const blocks = deltaBlocksByHeader(text);
			expect(
				blocks[toDisplayPath("src/a.ts")]?.some((l) =>
					l.includes("a quality nit"),
				),
				text,
			).toBe(true);
			expect(
				blocks[toDisplayPath("src/b.ts")]?.some((l) =>
					l.includes("a quality nit"),
				),
				text,
			).toBe(false);
		} finally {
			removeTempDirSync(cwd);
		}
	});

	/**
	 * #3196: same shape with a.ts demoted in actionable but LIVE in quality
	 * (the report postdates the edit) — the quality row is not demoted, but
	 * it must still render under a.ts's own header rather than b.ts's, which
	 * the header-suppression bug did not distinguish (it fires on path
	 * membership alone, independent of staleness).
	 */
	it("#3196: a file demoted in actionable but live in quality still renders its live quality row under its OWN header", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-delta-group-"));
		try {
			const aPath = path.join(cwd, "src", "a.ts");
			const bPath = path.join(cwd, "src", "b.ts");
			fs.mkdirSync(path.dirname(aPath), { recursive: true });
			fs.writeFileSync(aPath, "const a = 1;\n");
			fs.writeFileSync(bPath, "const b = 1;\n");
			const editedAtSec = (Date.now() - 5 * 60_000) / 1000;
			fs.utimesSync(aPath, editedAtSec, editedAtSec);
			fs.utimesSync(bPath, editedAtSec, editedAtSec);
			const warn = (message: string) => ({
				line: 1,
				rule: "no-unused-vars",
				tool: "eslint",
				message,
			});
			const tool = makeTool({
				"actionable-warnings": {
					files: [
						{ filePath: aPath, warnings: [warn("a is unused")] },
						{ filePath: bPath, warnings: [warn("b is unused")] },
					],
					// Predates the edit: demoted.
					generatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
					summary: { warnings: 2 },
				},
				"code-quality-warnings": {
					files: [{ filePath: aPath, warnings: [warn("a quality nit")] }],
					// Postdates the edit: live.
					generatedAt: new Date(Date.now() - 60_000).toISOString(),
					summary: { warnings: 1 },
				},
			});
			const result = await run(tool, { mode: "delta" }, cwd);
			const text = String(result.content[0].text);
			// Premise: a's actionable row IS demoted and its quality row is not.
			expect(text).toContain("⚠ [stale");
			expect(text).toContain("ℹ L1");
			const blocks = deltaBlocksByHeader(text);
			expect(
				blocks[toDisplayPath("src/a.ts")]?.some((l) =>
					l.includes("a quality nit"),
				),
				text,
			).toBe(true);
			expect(
				blocks[toDisplayPath("src/b.ts")]?.some((l) =>
					l.includes("a quality nit"),
				),
				text,
			).toBe(false);
		} finally {
			removeTempDirSync(cwd);
		}
	});

	/**
	 * #3196: a file present ONLY in the quality report (never in actionable)
	 * cannot collide with an earlier header under the OLD `lines.includes`
	 * predicate either — its path was never pushed before, so this case does
	 * not independently red on pre-fix code. Kept as a coverage case for the
	 * new grouping pass: its header must still appear exactly once, grouped
	 * correctly, alongside an interleaved actionable-only file.
	 */
	it("#3196: a file present only in the quality report renders under its own header, exactly once", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-delta-group-"));
		try {
			const aPath = path.join(cwd, "src", "a.ts");
			const bPath = path.join(cwd, "src", "b.ts");
			fs.mkdirSync(path.dirname(aPath), { recursive: true });
			fs.writeFileSync(aPath, "const a = 1;\n");
			fs.writeFileSync(bPath, "const b = 1;\n");
			const editedAtSec = (Date.now() - 5 * 60_000) / 1000;
			fs.utimesSync(aPath, editedAtSec, editedAtSec);
			fs.utimesSync(bPath, editedAtSec, editedAtSec);
			const observedAt = new Date(Date.now() - 10 * 60_000).toISOString();
			const warn = (message: string) => ({
				line: 1,
				rule: "no-unused-vars",
				tool: "eslint",
				message,
			});
			const tool = makeTool({
				"actionable-warnings": {
					files: [{ filePath: bPath, warnings: [warn("b is unused")] }],
					generatedAt: observedAt,
					summary: { warnings: 1 },
				},
				"code-quality-warnings": {
					files: [{ filePath: aPath, warnings: [warn("a quality nit")] }],
					generatedAt: observedAt,
					summary: { warnings: 1 },
				},
			});
			const result = await run(tool, { mode: "delta" }, cwd);
			const text = String(result.content[0].text);
			const headerCount = text
				.split("\n")
				.filter((line) => line === toDisplayPath("src/a.ts")).length;
			expect(headerCount, text).toBe(1);
			const blocks = deltaBlocksByHeader(text);
			expect(
				blocks[toDisplayPath("src/a.ts")]?.some((l) =>
					l.includes("a quality nit"),
				),
				text,
			).toBe(true);
		} finally {
			removeTempDirSync(cwd);
		}
	});

	/**
	 * #3196: a file with rows in BOTH tiers plus #3170's re-verify-incomplete
	 * marker renders one header, actionable rows then quality rows, then one
	 * trailer carrying both labels — never split across two files' headers,
	 * and never in the wrong tier order. Mutation: restoring
	 * `lines.includes(rel)` reds this by moving a.ts's quality row (and its
	 * label) under b.ts.
	 */
	it("#3196: a file with an actionable row, a quality row, and a re-verify-incomplete marker renders one header with rows in tier order and one trailer", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-delta-group-"));
		try {
			const aPath = path.join(cwd, "src", "a.ts");
			const bPath = path.join(cwd, "src", "b.ts");
			fs.mkdirSync(path.dirname(aPath), { recursive: true });
			fs.writeFileSync(aPath, "const a = 1;\n");
			fs.writeFileSync(bPath, "const b = 1;\n");
			const editedAtSec = (Date.now() - 5 * 60_000) / 1000;
			fs.utimesSync(aPath, editedAtSec, editedAtSec);
			fs.utimesSync(bPath, editedAtSec, editedAtSec);
			const observedAt = new Date(Date.now() - 10 * 60_000).toISOString();
			const warn = (message: string) => ({
				line: 1,
				rule: "no-unused-vars",
				tool: "eslint",
				message,
			});
			const tool = makeTool({
				"actionable-warnings": {
					files: [
						{
							filePath: aPath,
							warnings: [warn("a is unused")],
							reVerifyIncomplete: true,
						},
						{ filePath: bPath, warnings: [warn("b is unused")] },
					],
					generatedAt: observedAt,
					summary: { warnings: 2 },
				},
				"code-quality-warnings": {
					files: [{ filePath: aPath, warnings: [warn("a quality nit")] }],
					generatedAt: observedAt,
					summary: { warnings: 1 },
				},
			});
			const result = await run(tool, { mode: "delta" }, cwd);
			const text = String(result.content[0].text);
			const blocks = deltaBlocksByHeader(text);
			const aBlock = blocks[toDisplayPath("src/a.ts")] ?? [];
			const actionableIdx = aBlock.findIndex((l) => l.includes("a is unused"));
			const qualityIdx = aBlock.findIndex((l) => l.includes("a quality nit"));
			const ageIdx = aBlock.findIndex((l) => l.startsWith("(scanned"));
			const incompleteIdx = aBlock.findIndex(
				(l) => l === "(re-verify incomplete)",
			);
			expect(actionableIdx, text).toBeGreaterThanOrEqual(0);
			expect(qualityIdx, text).toBeGreaterThan(actionableIdx);
			expect(ageIdx, text).toBeGreaterThan(qualityIdx);
			expect(incompleteIdx, text).toBeGreaterThan(ageIdx);
			// Both labels render exactly once, and only under a.ts's own header.
			const bBlock = blocks[toDisplayPath("src/b.ts")] ?? [];
			expect(
				bBlock.some((l) => l.includes("a quality nit")),
				text,
			).toBe(false);
			expect(
				bBlock.some((l) => l === "(re-verify incomplete)"),
				text,
			).toBe(false);
			expect((text.match(/\(re-verify incomplete\)/g) ?? []).length, text).toBe(
				1,
			);
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("severity=error excludes warnings in delta mode", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [
							{
								line: 1,
								rule: "r",
								tool: "t",
								message: "warn",
								severity: "warning",
							},
						],
					},
				],
				summary: { warnings: 1 },
			},
		});
		const result = await run(tool, { mode: "delta", severity: "error" });
		const text = String(result.content[0].text);
		// No actionable warnings (they're warnings, not errors)
		expect(text).toContain("No new error findings");
	});

	it("severity=error excludes the cached warning in delta mode", async () => {
		const result = await run(
			makeTool({
				"actionable-warnings": {
					files: [
						{
							filePath: "/proj/src/foo.ts",
							warnings: [
								{
									line: 1,
									rule: "r",
									tool: "t",
									message: "warn",
									severity: "warning",
								},
							],
						},
					],
					summary: { warnings: 1 },
				},
			}),
			{ mode: "delta", severity: "error" },
		);
		expect(String(result.content[0].text)).toContain("No new error findings");
	});

	it.each([
		["warning", ["ACTIONABLE-WARNING", "QUALITY-WARNING-TIER"]],
		[
			"information",
			[
				"ACTIONABLE-WARNING",
				"QUALITY-WARNING-TIER",
				"QUALITY-INFORMATION-TIER",
			],
		],
		[
			"hint",
			[
				"ACTIONABLE-WARNING",
				"QUALITY-WARNING-TIER",
				"QUALITY-INFORMATION-TIER",
				"QUALITY-HINT-TIER",
			],
		],
	])(
		"filters delta cache records individually for severity=%s",
		async (severity, expected) => {
			const tool = makeTool({
				"actionable-warnings": {
					files: [
						{
							filePath: "/proj/a.ts",
							warnings: [
								{
									severity: "warning",
									line: 1,
									message: "ACTIONABLE-WARNING",
									tool: "runner",
								},
							],
						},
					],
				},
				"code-quality-warnings": {
					files: [
						{
							filePath: "/proj/a.ts",
							warnings: [
								{
									severity: "warning",
									line: 2,
									message: "QUALITY-WARNING-TIER",
									tool: "quality",
								},
								{
									severity: "info",
									line: 3,
									message: "QUALITY-INFORMATION-TIER",
									tool: "quality",
								},
								{
									severity: "hint",
									line: 4,
									message: "QUALITY-HINT-TIER",
									tool: "quality",
								},
							],
						},
					],
				},
			});
			const text = String(
				(await run(tool, { mode: "delta", severity })).content[0].text,
			);
			for (const message of [
				"ACTIONABLE-WARNING",
				"QUALITY-WARNING-TIER",
				"QUALITY-INFORMATION-TIER",
				"QUALITY-HINT-TIER",
			])
				if (expected.includes(message)) expect(text).toContain(message);
				else expect(text).not.toContain(message);
		},
	);

	it("formats project diagnostics delta records", async () => {
		// #1634 review round R3: appendProjectDiagnosticsDeltaLines now
		// freshness-gates against the report's own `generatedAt` (a missing
		// cited file is dropped), so this needs a REAL file — a fixed fake
		// path like the pre-fix fixture used would just be dropped as missing.
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-delta-"));
		try {
			const filePath = path.join(cwd, "src", "knip.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "export const x = 1;\n");
			// Report generated AFTER the file write, so the gate reads it live.
			const generatedAt = new Date(Date.now() + 60_000).toISOString();

			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
				undefined,
			);
			projectDiagnosticsMocks.loadProjectDiagnosticsDeltaReport.mockReturnValue(
				{
					version: 1,
					cwd,
					generatedAt,
					sessionId: "session-1",
					turnIndex: 3,
					diagnostics: [
						{
							filePath,
							line: 12,
							severity: "error",
							semantic: "blocking",
							tool: "knip",
							runner: "knip",
							rule: "knip:unlisted",
							message: "Unlisted dependency lodash",
							source: "project-scan",
						},
					],
					sources: ["knip"],
				},
			);

			const result = await run(makeTool(), { mode: "delta" }, cwd);
			const text = String(result.content[0].text);
			expect(text).toContain("knip.ts");
			expect(text).toContain("L12");
			expect(text).toContain("knip:unlisted");
			expect(text).toContain("Unlisted dependency lodash");
			expect(result.details).toMatchObject({ projectDiagnostics: 1 });
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("mode=delta filtered-empty result still carries details.projectDiagnostics", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diag-delta-filtered-"),
		);
		try {
			const filePath = path.join(cwd, "src", "knip.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "export const x = 1;\n");
			const generatedAt = new Date(Date.now() + 60_000).toISOString();
			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
				undefined,
			);
			projectDiagnosticsMocks.loadProjectDiagnosticsDeltaReport.mockReturnValue(
				{
					version: 1,
					cwd,
					generatedAt,
					sessionId: "session-1",
					turnIndex: 3,
					diagnostics: [
						{
							filePath,
							line: 12,
							severity: "error",
							semantic: "blocking",
							tool: "knip",
							runner: "knip",
							rule: "knip:unlisted",
							message: "Unlisted dependency lodash",
							source: "project-scan",
						},
					],
					sources: ["knip"],
				},
			);
			const tool = makeTool();
			const result = await run(
				tool,
				{ mode: "delta", excludeRules: ["knip:*"] },
				cwd,
			);
			expect(result.details).toMatchObject({ projectDiagnostics: 1 });
			const rendered = (
				tool.renderResult!(result, { expanded: false }, {} as Theme, {
					args: { mode: "delta", excludeRules: ["knip:*"] },
				}) as any
			)
				.render(220)
				.join("\n");
			expect(rendered).not.toContain("no new findings");
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("#1634 review round R3: demotes a project-diagnostics-delta finding whose file was edited after the report was generated", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diag-delta-stale-"),
		);
		try {
			const filePath = path.join(cwd, "src", "drift.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "export const x = 1;\n");
			// Report generated BEFORE the file's mtime — the cited line 12 is
			// stale by the time delta mode re-serves it.
			const generatedAt = new Date(Date.now() - 5 * 60_000).toISOString();

			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
				undefined,
			);
			projectDiagnosticsMocks.loadProjectDiagnosticsDeltaReport.mockReturnValue(
				{
					version: 1,
					cwd,
					generatedAt,
					sessionId: "session-1",
					turnIndex: 3,
					diagnostics: [
						{
							filePath,
							line: 12,
							severity: "error",
							semantic: "blocking",
							tool: "knip",
							runner: "knip",
							rule: "knip:unlisted",
							message: "Unlisted dependency lodash",
							source: "project-scan",
						},
					],
					sources: ["knip"],
				},
			);

			const result = await run(makeTool(), { mode: "delta" }, cwd);
			const text = String(result.content[0].text);
			expect(text).toContain("Unlisted dependency lodash");
			expect(text).not.toContain("L12");
			expect(text).toContain("stale — re-run to confirm");
			// #1944: the row lost its coordinate but kept the 🔴 authority
			// marker — the same "changed the channel, not the body" defect the
			// turn-end advisory carried. `formatFullMode` already drops the
			// marker for a demoted row; this arm now matches it.
			const demotedRow = text
				.split("\n")
				.find((line) => line.includes("Unlisted dependency lodash"));
			expect(demotedRow).toBeDefined();
			expect(demotedRow).not.toContain("🔴");
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("#1634 review round R3: drops a project-diagnostics-delta finding whose cited file no longer exists", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diag-delta-gone-"),
		);
		try {
			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
				undefined,
			);
			projectDiagnosticsMocks.loadProjectDiagnosticsDeltaReport.mockReturnValue(
				{
					version: 1,
					cwd,
					generatedAt: new Date().toISOString(),
					sessionId: "session-1",
					turnIndex: 3,
					diagnostics: [
						{
							filePath: path.join(cwd, "src", "gone.ts"),
							line: 12,
							severity: "error",
							semantic: "blocking",
							tool: "knip",
							runner: "knip",
							rule: "knip:unlisted",
							message: "vanished project finding",
							source: "project-scan",
						},
					],
					sources: ["knip"],
				},
			);

			const result = await run(makeTool(), { mode: "delta" }, cwd);
			const text = String(result.content[0].text);
			expect(text).not.toContain("vanished project finding");
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("filters ignored actionable, quality, and project-delta entries (#279)", async () =>
		withIgnoredFixture(async (cwd) => {
			const ignored = path.join(cwd, ".history", "old.ts");
			const kept = path.join(cwd, "src", "keep.ts");
			const tool = makeTool({
				"actionable-warnings": {
					files: [
						{
							filePath: ignored,
							warnings: [
								{
									line: 1,
									rule: "ignored-a",
									tool: "t",
									message: "ignored actionable",
								},
							],
						},
						{
							filePath: kept,
							warnings: [
								{
									line: 2,
									rule: "kept-a",
									tool: "t",
									message: "kept actionable",
								},
							],
						},
					],
					summary: { warnings: 2 },
				},
				"code-quality-warnings": {
					files: [
						{
							filePath: ignored,
							warnings: [
								{
									line: 3,
									rule: "ignored-q",
									tool: "t",
									message: "ignored quality",
								},
							],
						},
					],
					summary: { warnings: 1 },
				},
			});
			projectDiagnosticsMocks.loadProjectDiagnosticsDeltaReport.mockReturnValue(
				{
					version: 1,
					cwd,
					generatedAt: "2026-01-01T00:00:00.000Z",
					sessionId: "session-1",
					turnIndex: 3,
					diagnostics: [
						{
							filePath: ignored,
							line: 4,
							severity: "warning",
							semantic: "warning",
							tool: "fact-rules",
							runner: "fact-rules",
							rule: "ignored-project",
							message: "ignored project delta",
							source: "project-scan",
						},
					],
					sources: ["fact-rules"],
				},
			);

			const result = await run(tool, { mode: "delta" }, cwd);
			const text = String(result.content[0].text);
			expect(text).toContain("kept actionable");
			expect(text).not.toContain("ignored actionable");
			expect(text).not.toContain("ignored quality");
			expect(text).not.toContain("ignored project delta");
			expect(result.details).toMatchObject({
				actionableWarnings: 1,
				qualityIssues: 0,
				projectDiagnostics: 0,
			});
		}));
});

// ── all mode ──────────────────────────────────────────────────────────────────

type Summary = (typeof mockSummaries)[number];
type Diag = Summary["diagnostics"][number];

function sum(
	filePath: string,
	counts: {
		blocking?: number;
		errors?: number;
		warnings?: number;
		advisories?: number;
	},
	opts: { hasFinalSnapshot?: boolean; diagnostics?: Diag[] } = {},
): Summary {
	return {
		filePath,
		blocking: counts.blocking ?? 0,
		errors: counts.errors ?? 0,
		warnings: counts.warnings ?? 0,
		advisories: counts.advisories ?? 0,
		hasFinalSnapshot: opts.hasFinalSnapshot ?? true,
		diagnostics: opts.diagnostics ?? [],
	};
}

describe("lens_diagnostics mode=full", () => {
	// #6883: the skipped note is the one wording every tool shares.
	it("names a path that is not on disk, relative to the project", async () => {
		const result = await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", paths: [import.meta.filename, "src/nope.ts"] },
		);
		expect(String(result.content[0].text)).toContain(
			"⚠ Skipped 1 path(s) not found on disk: src/nope.ts",
		);
	});

	it("keeps active-scan outcomes outside the session evidence verdict", async () => {
		// The session cache disclosure must not overwrite the established
		// full-scan coverage taxonomy with a second aggregate verdict.
		const result = await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full" },
		);
		expect(result.details).toMatchObject({
			mode: "full",
			lspFilesConfirmed: 0,
			lspFilesUnconfirmed: 0,
		});
		expect(result.details).not.toHaveProperty("validationStatus");
		expect(String(result.content[0].text)).not.toContain("Session cache");
	});

	it("retires only the analysed runner's retained row", async () => {
		// Both directions: the analysed runner's row goes (R), and a row from a
		// runner that did NOT analyse this call survives (O). #2154 round 3
		// asserted only the first, so a filter that retired everything — the
		// over-correction that silently deletes real findings — stayed green.
		mockSummaries.push(
			sum(
				"/proj/src/stale.ts",
				{ warnings: 2 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "stale runner finding",
							line: 4,
							rule: "jscpd:duplicate-code",
							tool: "jscpd",
						},
						{
							severity: "warning",
							message: "retained gitleaks finding",
							line: 9,
							rule: "gitleaks:secret",
							tool: "gitleaks",
						},
					],
				},
			),
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: ["jscpd"],
			cold: ["gitleaks"],
			timings: { jscpd: 1 },
		});

		const result = await withPlatform("win32", () =>
			run(
				makeTool(
					{},
					{ runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) },
				),
				{ mode: "full", refreshRunners: "cached" },
			),
		);

		const text = String(result.content[0].text);
		expect(text).not.toContain("stale runner finding");
		expect(text).toContain("retained gitleaks finding");
		// #2154 v4: the file's own tally must lose the retired row with it.
		// Before, the summary kept the stored counts while the row was
		// filtered out, so full mode rendered "2W … 2 warnings" over a single
		// visible finding — its own counts and rows disagreeing.
		withPlatform("win32", () => {
			expect(text).toContain(`${toDisplayPath("src/stale.ts")}  1W`);
		});
		expect(text).not.toContain("2W");
	});

	it("logs one bounded phase row when a runner retirement removes rows", async () => {
		// #2154 v4 F2: retirement must be observable — the LSP arm logs
		// `lsp_authoritative_widget_retire` twelve lines away, and the runner
		// arm shipped with nothing, so the exact scenario the reviewer proved
		// (a runner deleting a real finding) left no trace in any stream.
		mockSummaries.push(
			sum(
				"/proj/src/stale.ts",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "stale runner finding",
							line: 4,
							rule: "jscpd:duplicate-code",
							tool: "jscpd",
						},
					],
				},
			),
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: ["jscpd"],
			cold: [],
			timings: { jscpd: 1 },
		});
		// The phase ring is process-global; start from a known state so the
		// assertion is about THIS call.
		_setRecentPhasesForTest([]);

		await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", refreshRunners: "cached" },
		);

		const phases = getRecentLoggedPhases().map((entry) => entry.phase);
		expect(phases).toContain("runner_authoritative_widget_retire");
	});

	it("logs no runner retirement row when nothing was retired", async () => {
		// The bound: one row per call, only when rows were actually removed —
		// never a row on every healthy mode=full call.
		mockSummaries.push(
			sum(
				"/proj/src/stale.ts",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "retained gitleaks finding",
							line: 9,
							rule: "gitleaks:secret",
							tool: "gitleaks",
						},
					],
				},
			),
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: ["jscpd"],
			cold: ["gitleaks"],
			timings: { jscpd: 1 },
		});
		_setRecentPhasesForTest([]);

		await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", refreshRunners: "cached" },
		);

		const phases = getRecentLoggedPhases().map((entry) => entry.phase);
		expect(phases).not.toContain("runner_authoritative_widget_retire");
	});

	it("logs runner coverage retirement evidence once per runner per session", async () => {
		mockSummaries.push(
			sum(
				"/proj/src/clean.py",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "retained",
							line: 1,
							rule: "opengrep:x",
							tool: "opengrep",
						},
					],
				},
			),
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: ["opengrep", "knip"],
			cold: [],
			timings: {},
			authoritativeCoverage: [
				{
					runnerId: "opengrep",
					root: path.resolve("/proj"),
					files: new Set([path.join(path.resolve("/proj"), "src/clean.py")]),
				},
			],
		});
		_setRecentPhasesForTest([]);
		await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", refreshRunners: "cached" },
		);
		expect(getRecentLoggedPhases().map((entry) => entry.phase)).toContain(
			"runner_coverage_retired",
		);
		const retirement = getRecentLoggedPhases().find(
			(entry) => entry.phase === "runner_authoritative_widget_retire",
		);
		expect(retirement?.metadata?.runners).toBe("opengrep");
		_setRecentPhasesForTest([]);
		await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", refreshRunners: "cached" },
		);
		expect(getRecentLoggedPhases().map((entry) => entry.phase)).not.toContain(
			"runner_coverage_retired",
		);
	});

	// #2962: a zero-file coverage declaration retires nothing, so it must not
	// write this row AND must not consume the once-per-session claim — the
	// session's first real coverage row would otherwise be suppressed by the
	// call that proved there was no coverage.
	it("an empty coverage entry does not burn the once-per-session coverage row", async () => {
		// Re-arm the claim so this case does not depend on which sibling test
		// consumed opengrep's row earlier in the file.
		resetOncePerSessionPhases();
		mockSummaries.push(
			sum(
				"/proj/src/clean.py",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "retained",
							line: 1,
							rule: "opengrep:x",
							tool: "opengrep",
						},
					],
				},
			),
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: ["opengrep"],
			cold: [],
			timings: {},
			authoritativeCoverage: [
				{ runnerId: "opengrep", root: "/proj", files: new Set() },
			],
		});
		_setRecentPhasesForTest([]);
		await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", refreshRunners: "cached" },
		);
		expect(getRecentLoggedPhases().map((entry) => entry.phase)).not.toContain(
			"runner_coverage_retired",
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: ["opengrep"],
			cold: [],
			timings: {},
			authoritativeCoverage: [
				{
					runnerId: "opengrep",
					root: path.resolve("/proj"),
					files: new Set([path.join(path.resolve("/proj"), "src/clean.py")]),
				},
			],
		});
		_setRecentPhasesForTest([]);
		await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", refreshRunners: "cached" },
		);
		expect(getRecentLoggedPhases().map((entry) => entry.phase)).toContain(
			"runner_coverage_retired",
		);
	});

	it("retires only findings covered by an opengrep scanned path", async () => {
		mockSummaries.push(
			sum(
				"/proj/nested/src.ts",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "nested",
							tool: "opengrep",
							rule: "opengrep:export",
						},
					],
				},
			),
			sum(
				"/proj/src.ts",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "other root",
							tool: "opengrep",
							rule: "opengrep:export",
						},
					],
				},
			),
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: ["opengrep"],
			cold: [],
			timings: {},
			authoritativeCoverage: [
				{
					runnerId: "opengrep",
					root: path.resolve("/proj/nested"),
					files: new Set([path.join(path.resolve("/proj/nested"), "src.ts")]),
				},
			],
		});
		const result = await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", auxiliary: "full", refreshRunners: "cached" },
		);
		const text = String(result.content[0].text);
		expect(text).not.toContain("nested");
		expect(text).toContain("other root");
	});

	it("keeps findings outside a runner file set", async () => {
		mockSummaries.push(
			sum(
				"/proj/inside-set.ts",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "inside-set",
							tool: "opengrep",
							rule: "opengrep:duplicate",
						},
					],
				},
			),
			sum(
				"/proj/outside-set.ts",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "outside-set",
							tool: "opengrep",
							rule: "opengrep:duplicate",
						},
					],
				},
			),
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: ["opengrep"],
			cold: [],
			timings: {},
			authoritativeCoverage: [
				{
					runnerId: "opengrep",
					root: path.resolve("/proj"),
					files: new Set([path.join(path.resolve("/proj"), "inside-set.ts")]),
				},
			],
		});
		const result = await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", auxiliary: "full", refreshRunners: "cached" },
		);
		const text = String(result.content[0].text);
		expect(text).not.toContain("inside-set");
		expect(text).toContain("outside-set");
	});

	it("runs workspace diagnostics and merges LSP-only files with widget state", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(
			sum(
				"/proj/src/edited.ts",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "cached runner warning",
							line: 3,
							rule: "runner-rule",
							tool: "tree-sitter",
						},
					],
				},
			),
		);
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/unedited.ts",
					diagnostics: [
						{
							severity: 1,
							message: "project-wide type error",
							range: {
								start: { line: 9, character: 4 },
								end: { line: 9, character: 8 },
							},
							source: "ts",
							code: 2322,
						},
					],
					count: 1,
				},
			]),
		};

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			auxiliary: "full",
		});
		const text = String(result.content[0].text);
		expect(lspService.runWorkspaceDiagnostics).toHaveBeenCalledWith(
			"/proj",
			expect.objectContaining({ signal: expect.anything() }),
		);
		expect(text).toContain("edited.ts");
		expect(text).toContain("cached runner warning");
		expect(text).toContain("unedited.ts");
		expect(text).toContain("project-wide type error");
		expect(text).toContain("ts:2322");
		expect(result.details).toMatchObject({
			mode: "full",
			lspFilesChecked: 1,
			totalBlocking: 1,
			totalWarnings: 1,
		});
	});

	it("#1549 delivers an answering server's finding while naming only the silent auxiliary lane", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/partial.ts",
					diagnostics: [
						{
							severity: 1,
							message: "fast TypeScript answer",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 4 },
							},
							source: "typescript",
						},
					],
					count: 1,
					unconfirmedServerIds: ["typos"],
				},
			]),
		};

		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).toContain("fast TypeScript answer");
		expect(text).toContain("Auxiliary coverage incomplete: typos");
		expect(text).not.toContain("LSP sweep: 0 file(s) confirmed");
		expect(result.details).toMatchObject({
			lspFilesConfirmed: 1,
			lspFilesUnconfirmed: 0,
			lspFilesPartiallyCovered: 1,
			unconfirmedLspServerIds: ["typos"],
		});
		// Partial coverage may be delivered, but it cannot replace a footer
		// snapshot that may still contain the silent scanner's prior finding.
		expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
	});

	it("uses an event-captured repaint when a server becomes ready mid-sweep (#798/#338)", async () => {
		const repaint = vi.fn();
		const capture = vi.fn(() => repaint);
		let releaseSweep!: () => void;
		const sweepReleased = new Promise<void>((resolve) => {
			releaseSweep = resolve;
		});
		const lspService = {
			runWorkspaceDiagnostics: vi.fn(
				async (_cwd: string, options: { onServerReady?: () => void }) => {
					await sweepReleased;
					options.onServerReady?.();
					return [];
				},
			),
		};
		const tool = createLensDiagnosticsTool(
			makeCacheManager({}) as any,
			() => "/proj",
			() => lspService as any,
			undefined,
			capture,
		);
		let sessionActive = true;
		const ctx = {
			cwd: "/proj",
			get ui() {
				if (!sessionActive) throw new Error("stale session context");
				return {};
			},
		};

		const execution = tool.execute("1", { mode: "full" }, undefined, null, ctx);
		await vi.waitFor(() => expect(capture).toHaveBeenCalledWith(ctx));
		sessionActive = false;
		releaseSweep();
		await expect(execution).resolves.toBeDefined();

		expect(repaint).toHaveBeenCalledOnce();
		expect(capture).toHaveBeenCalledOnce();
	});

	it("reconciles a confirmed per-file LSP result into the footer via reconcileScanDiagnostics (#571)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/unedited.ts",
					diagnostics: [
						{
							severity: 1,
							message: "project-wide type error",
							range: {
								start: { line: 9, character: 4 },
								end: { line: 9, character: 8 },
							},
							source: "ts",
							code: 2322,
						},
					],
					count: 1,
					// Not timed out — completed within budget.
				},
			]),
		};
		let drawn = 0;
		const tool = createLensDiagnosticsTool(
			makeCacheManager({}) as any,
			() => "/proj",
			() => lspService as any,
			() => (drawn += 1),
		);
		await run(tool, { mode: "full" });

		expect(reconcileScanDiagnosticsMock).toHaveBeenCalledTimes(1);
		const [filePath, diags, confirmed, writeIndex] =
			reconcileScanDiagnosticsMock.mock.calls[0];
		expect(filePath).toBe("/proj/src/unedited.ts");
		expect(confirmed).toBe(true);
		expect(writeIndex).toBe(1);
		expect(diags).toEqual([
			expect.objectContaining({ message: "project-wide type error" }),
		]);
	});

	it("does NOT reconcile a full-scan result whose fallback content binding mismatches disk (#1198)", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-full-binding-mismatch-"),
		);
		const file = path.join(tmpDir, "stale.ts");
		const oldContent = "const value = 1;\n";
		try {
			fs.writeFileSync(file, "const value = 2;\n");
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
					{
						filePath: file,
						diagnostics: [
							{
								severity: 1,
								message: "stale diagnostic",
								range: {
									start: { line: 0, character: 0 },
									end: { line: 0, character: 5 },
								},
								source: "ts",
							},
						],
						contentHash: hashDiagnosticContent(oldContent),
					},
				]),
			};

			const result = await run(
				makeTool({}, lspService),
				{ mode: "full" },
				tmpDir,
			);

			expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
			expect(result.details).toMatchObject({
				lspFilesConfirmed: 0,
				lspFilesUnconfirmed: 1,
			});
			expect(String(result.content[0].text)).toContain("unconfirmed");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("does NOT reconcile a timed-out per-file result into the footer (#571 / #570 dependency)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/timed-out.ts",
					diagnostics: [],
					count: 0,
					timedOut: true,
				},
			]),
		};
		const tool = createLensDiagnosticsTool(
			makeCacheManager({}) as any,
			() => "/proj",
			() => lspService as any,
			() => 1,
		);
		await run(tool, { mode: "full" });

		expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
	});

	it("does NOT reconcile an errored per-file result into the footer", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/errored.ts",
					diagnostics: [],
					count: 0,
					error: "spawn failed",
				},
			]),
		};
		const tool = createLensDiagnosticsTool(
			makeCacheManager({}) as any,
			() => "/proj",
			() => lspService as any,
			() => 1,
		);
		await run(tool, { mode: "full" });

		expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
	});

	// #630: a timed-out (or errored) per-file LSP result must never read as
	// "confirmed clean" in the MERGED summary the agent actually sees — the
	// tests above only covered the footer-write exclusion; these cover the
	// merge/render/details path that #630 found unprotected.
	it("does not render a timed-out LSP file as clean, and lists it as unconfirmed (#630)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/clean.ts",
					diagnostics: [],
					count: 0,
					// Confirmed clean — genuinely completed with no findings.
				},
				{
					filePath: "/proj/src/has-issue.ts",
					diagnostics: [
						{
							severity: 1,
							message: "real type error",
							range: {
								start: { line: 1, character: 0 },
								end: { line: 1, character: 5 },
							},
							source: "ts",
							code: 2322,
						},
					],
					count: 1,
				},
				{
					filePath: "/proj/src/timed-out.ts",
					diagnostics: [],
					count: 0,
					timedOut: true,
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).toContain("real type error");
		expect(text).toContain("timed-out.ts");
		expect(text).toMatch(/unconfirmed/i);
		expect(text).toContain("NOT the same as 0 diagnostics");
		// The unconfirmed file must not be described/counted as clean, and its
		// path must not silently drop out of the report.
		expect(result.details).toMatchObject({
			mode: "full",
			lspFilesConfirmed: 2,
			lspFilesUnconfirmed: 1,
			unconfirmedLspFiles: ["/proj/src/timed-out.ts"],
		});

		// The footer-cache write behavior (#571) must be unaffected by this fix.
		expect(reconcileScanDiagnosticsMock).toHaveBeenCalledTimes(2);
		const reconciledFiles = reconcileScanDiagnosticsMock.mock.calls.map(
			(call) => call[0],
		);
		expect(reconciledFiles).not.toContain("/proj/src/timed-out.ts");
	});

	it("records an unreconciled confirmed result once per session and re-arms after reset", async () => {
		const filePath = "/proj/src/rejected.ts";
		const lspService = {
			runWorkspaceDiagnostics: vi
				.fn()
				.mockResolvedValue([{ filePath, diagnostics: [], count: 0 }]),
		};
		reconcileScanDiagnosticsMock.mockReturnValue(undefined);

		await run(makeTool({}, lspService), { mode: "full" });
		await run(makeTool({}, lspService), { mode: "full" });
		const firstSession = getDegradationSummary().find(
			(group) => group.kind === "diagnostic-retained-unreconciled",
		);
		expect(firstSession?.count).toBe(1);

		resetDegradationLedger();
		await run(makeTool({}, lspService), { mode: "full" });
		const secondSession = getDegradationSummary().find(
			(group) => group.kind === "diagnostic-retained-unreconciled",
		);
		expect(secondSession?.count).toBe(1);
	});

	it("does not render an errored LSP file as clean, and distinguishes error from timeout in the note (#630)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/errored.ts",
					diagnostics: [],
					count: 0,
					error: "spawn failed",
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).toContain("errored.ts");
		expect(text).toContain("check errored");
		expect(result.details).toMatchObject({
			lspFilesConfirmed: 0,
			lspFilesUnconfirmed: 1,
			unconfirmedLspFiles: ["/proj/src/errored.ts"],
		});
	});

	// #1618: a workspace sweep destroyed mid-run (the idle-reset race) used to
	// leave every remaining file with a bare `timedOut: true` — rendered
	// identically to a real budget timeout ("check didn't complete within
	// budget"), even though the file was never even attempted. The
	// discriminated `unconfirmedReason` must reach this note honestly.
	it("renders a service-destroyed file distinctly from a budget timeout, never as 'within budget' (#1618)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{ filePath: "/proj/src/before.ts", diagnostics: [], count: 0 },
				{
					filePath: "/proj/src/after-1.ts",
					diagnostics: [],
					count: 0,
					timedOut: true,
					unconfirmedReason: "service_destroyed",
				},
				{
					filePath: "/proj/src/after-2.ts",
					diagnostics: [],
					count: 0,
					timedOut: true,
					unconfirmedReason: "service_destroyed",
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).toContain("after-1.ts");
		expect(text).toContain("after-2.ts");
		expect(text).toMatch(/unconfirmed/i);
		// The whole point: this must NOT read like a budget timeout.
		expect(text).not.toContain("within budget");
		expect(text).toContain("reset mid-sweep");
		expect(result.details).toMatchObject({
			lspFilesConfirmed: 1,
			lspFilesUnconfirmed: 2,
			unconfirmedLspFiles: ["/proj/src/after-1.ts", "/proj/src/after-2.ts"],
		});
	});

	// #2052 fix round 1 (F4d): a file outside every registered session root is
	// declined before any server is asked. The full sweep must name that
	// explicitly and must never let its empty placeholder read as clean.
	it("renders an outside-project-root decline as unconfirmed, never as clean or a timeout (#2052)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{ filePath: "/proj/src/local.ts", diagnostics: [], count: 0 },
				{
					filePath: "/tmp/pi-agent-abc/src/foreign.ts",
					diagnostics: [],
					count: 0,
					timedOut: true,
					unconfirmedReason: "outside_project_root",
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).toContain("foreign.ts");
		expect(text).toMatch(/unconfirmed/i);
		// Pre-fix the sweep handed this file back as a confirmed clean, so it
		// counted toward `lspFilesConfirmed` and never appeared in the note.
		expect(text).toContain("outside every initialized session project root");
		// A decline is permanent for this path — telling the reader it ran out
		// of budget would send them into an infinite retry.
		expect(text).not.toContain("within budget");
		expect(result.details).toMatchObject({
			lspFilesConfirmed: 1,
			lspFilesUnconfirmed: 1,
			unconfirmedLspFiles: ["/tmp/pi-agent-abc/src/foreign.ts"],
		});
	});

	it("says no server checks a declared no-diagnostics file and does not advise a rerun (#6175)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/CMakeLists.txt",
					diagnostics: [],
					count: 0,
					timedOut: true,
					unconfirmedReason: "inconclusive",
					primaryNoDiagnostics: true,
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).toContain("no server checks this file");
		expect(text).not.toContain("re-run mode=full");
		expect(result.details).toMatchObject({
			lspFilesConfirmed: 0,
			lspFilesUnconfirmed: 1,
			clean: false,
		});
	});

	it("names an answering scanner beside a no-diagnostics file and keeps it unconfirmed (#6175)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/CMakeLists.txt",
					diagnostics: [],
					count: 0,
					timedOut: true,
					unconfirmedReason: "inconclusive",
					primaryNoDiagnostics: true,
					answeredServerIds: ["opengrep"],
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).toContain("no server checks this file");
		expect(text).toContain("opengrep answered");
		expect(result.details).toMatchObject({
			lspFilesConfirmed: 0,
			lspFilesUnconfirmed: 1,
			clean: false,
		});
	});

	it("says how many answering-scanner rows full mode left out and how to see them (#6175)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/CMakeLists.txt",
					diagnostics: [
						{
							severity: 2,
							message: "aux finding",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 1 },
							},
							source: "opengrep",
							serverId: "opengrep",
						},
					],
					count: 1,
					timedOut: true,
					unconfirmedReason: "inconclusive",
					primaryNoDiagnostics: true,
					answeredServerIds: ["opengrep"],
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).toContain("no server checks this file");
		expect(text).toContain("opengrep answered");
		expect(text).toContain(
			`1 finding(s) from answering scanners left out of this merge, in ${path.join("src", "CMakeLists.txt")} (1); to see them, run lens_diagnostics source=lsp with the file as path`,
		);
		expect(result.details).toMatchObject({
			lspFilesConfirmed: 0,
			lspFilesUnconfirmed: 1,
			clean: false,
		});
	});

	// Recurrence: the first wording named `lsp_diagnostics`, which no host
	// registers, and gave no file, so the omitted findings could not be found.
	it("names the files with left-out rows and the tool this host can call (#6175)", async () => {
		const row = {
			severity: 2,
			message: "aux finding",
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
			source: "opengrep",
			serverId: "opengrep",
		};
		const noServer = {
			timedOut: true,
			unconfirmedReason: "inconclusive",
			primaryNoDiagnostics: true,
			answeredServerIds: ["opengrep"],
		};
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					...noServer,
					filePath: "/proj/quiet/CMakeLists.txt",
					diagnostics: [],
					count: 0,
				},
				...[1, 2, 3, 4, 5, 6].map((n) => ({
					...noServer,
					filePath: `/proj/p${n}/CMakeLists.txt`,
					diagnostics: [row, row],
					count: 2,
				})),
			]),
		};
		const result = await makeTool({}, lspService).execute(
			"1",
			{ mode: "full" },
			new AbortController().signal,
			null,
			{ cwd: "/proj", host: "mcp" },
		);
		const text = String(result.content[0].text);

		expect(text).toContain(
			`12 finding(s) from answering scanners left out of this merge, in ${path.join("p1", "CMakeLists.txt")} (2), `,
		);
		expect(text).toContain(
			`${path.join("p5", "CMakeLists.txt")} (2) and 1 more file(s); to see them, run pilens_diagnostics source=lsp`,
		);
		expect(text).not.toContain(`${path.join("quiet", "CMakeLists.txt")} (0)`);
		expect(text).not.toContain("run lsp_diagnostics");
	});

	// #1618 review round 2: `findFullScanBindingMismatches` discovers a stale
	// binding (`boundToCurrentDisk: false`) AFTER the sweep already returned
	// the result as confirmed — no `.timedOut`, no `.error`, no
	// `.unconfirmedReason`. The `classifyUnconfirmedReason`
	// `result.unconfirmedReason ?? (result.error ? "error" : "budget")`
	// fallback would otherwise silently claim it as "within budget", the
	// exact string this whole PR exists to stop misrendering.
	it("renders a stale-binding file as binding_mismatch, never as 'within budget' (#1618 R2)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{ filePath: "/proj/src/clean.ts", diagnostics: [], count: 0 },
				{
					filePath: "/proj/src/stale-binding.ts",
					diagnostics: [],
					count: 0,
					boundToCurrentDisk: false,
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).toContain("stale-binding.ts");
		expect(text).toMatch(/unconfirmed/i);
		expect(text).not.toContain("within budget");
		expect(text).toContain("changed on disk");
		expect(result.details).toMatchObject({
			lspFilesConfirmed: 1,
			lspFilesUnconfirmed: 1,
			unconfirmedLspFiles: ["/proj/src/stale-binding.ts"],
		});
	});

	it("does not surface an unconfirmed note when every LSP result is confirmed (#630)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi
				.fn()
				.mockResolvedValue([
					{ filePath: "/proj/src/clean.ts", diagnostics: [], count: 0 },
				]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(text).not.toMatch(/unconfirmed/i);
		expect(result.details).toMatchObject({
			lspFilesConfirmed: 1,
			lspFilesUnconfirmed: 0,
			unconfirmedLspFiles: [],
		});
	});

	it("breaks the confirmed/unconfirmed LSP tally down per primary server (#646)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				// typescript-served files: both confirmed.
				{ filePath: "/proj/src/a.ts", diagnostics: [], count: 0 },
				{ filePath: "/proj/src/b.ts", diagnostics: [], count: 0 },
				// marksman-served files: both unconfirmed (push-only, timed out) —
				// mirrors #646's motivating dogfooding case (34/155 unconfirmed
				// files were 100% one push-only server, marksman).
				{
					filePath: "/proj/docs/a.md",
					diagnostics: [],
					count: 0,
					timedOut: true,
				},
				{
					filePath: "/proj/docs/b.md",
					diagnostics: [],
					count: 0,
					timedOut: true,
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(result.details).toMatchObject({
			lspFilesConfirmed: 2,
			lspFilesUnconfirmed: 2,
			lspServerBreakdown: {
				typescript: { confirmed: 2, total: 2 },
				marksman: { confirmed: 0, total: 2 },
			},
		});
		// Rendered note calls out which server is responsible for the
		// unconfirmed files, sorted worst-confirmed first.
		expect(text).toContain("by server: marksman: 0/2, typescript: 2/2");
	});

	it("does not render a per-server breakdown clause when only one primary server is involved (#646)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{ filePath: "/proj/src/a.ts", diagnostics: [], count: 0 },
				{
					filePath: "/proj/src/b.ts",
					diagnostics: [],
					count: 0,
					timedOut: true,
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(result.details).toMatchObject({
			lspServerBreakdown: { typescript: { confirmed: 1, total: 2 } },
		});
		expect(text).not.toContain("by server:");
	});

	it("splits raw LSP-sweep findings into primary vs auxiliary counts (#646)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/a.ts",
					diagnostics: [
						{
							severity: 1,
							message: "real type error",
							range: {
								start: { line: 1, character: 0 },
								end: { line: 1, character: 5 },
							},
							serverId: "typescript",
							source: "eslint",
							code: 2322,
						},
						{
							severity: 2,
							message: "ast-grep rule hit",
							serverId: "ast-grep",
							range: {
								start: { line: 2, character: 0 },
								end: { line: 2, character: 5 },
							},
							source: "ast-grep",
						},
					],
					count: 2,
				},
			]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);

		expect(result.details).toMatchObject({
			lspPrimaryDiagnosticsCount: 1,
			lspAuxiliaryDiagnosticsCount: 1,
		});
		expect(text).toContain("LSP sweep findings: 1 primary");
		expect(text).toContain("1 auxiliary");
	});

	it("honors inline `# pi-lens-ignore` like mode=all (#442)", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diag-suppress-"),
		);
		resetProjectLensConfigCache();
		try {
			const file = path.join(cwd, "app.py");
			fs.writeFileSync(
				file,
				"value = eval(userInput)  # pi-lens-ignore: no-eval\n",
			);
			mockSummaries.length = 0;
			mockSummaries.push(
				sum(
					file,
					{ blocking: 1 },
					{
						diagnostics: [
							{
								severity: "error",
								semantic: "blocking",
								message: "eval of untrusted input",
								line: 1,
								rule: "no-eval",
								tool: "ast-grep",
							},
						],
					},
				),
			);
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
			};
			const tool = createLensDiagnosticsTool(
				makeCacheManager({}) as any,
				() => cwd,
				() => lspService as any,
			);
			const result = await tool.execute(
				"1",
				{ mode: "full" },
				new AbortController().signal,
				null,
				{ cwd },
			);
			const text = String(result.content[0].text);
			// The suppressed finding must NOT appear and must NOT count as blocking
			// (a fully-suppressed run reports clean, so totalBlocking is 0/absent).
			expect(text).not.toContain("eval of untrusted input");
			expect(
				(result.details as { totalBlocking?: number }).totalBlocking ?? 0,
			).toBe(0);
		} finally {
			removeTempDirSync(cwd);
			resetProjectLensConfigCache();
		}
	});

	it("forwards maxLspFiles to the LSP workspace sweep as maxFiles (#341)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		await run(makeTool({}, lspService), { mode: "full", maxLspFiles: 200 });
		expect(lspService.runWorkspaceDiagnostics).toHaveBeenCalledWith(
			"/proj",
			expect.objectContaining({ maxFiles: 200 }),
		);
	});

	it("threads the abort signal to the LSP sweep and flags partial results (#341)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		const controller = new AbortController();
		controller.abort();
		const tool = makeTool({}, lspService);
		const result = await tool.execute(
			"1",
			{ mode: "full", maxLspFiles: 50 },
			controller.signal,
			null,
			{ cwd: "/proj" },
		);
		const passed = lspService.runWorkspaceDiagnostics.mock.calls[0][1];
		// The sweep receives a COMBINED signal now (tool-call + ctx + wall-clock
		// ceiling), so assert its aborted state, not object identity.
		expect(passed.signal.aborted).toBe(true);
		const text = String(result.content[0].text);
		expect(text).toContain("Scan cancelled before completion");
		expect(result.details).toMatchObject({ mode: "full", partial: true });
	});

	it("refreshRunners=cheap scans cheap project runners and merges their cached snapshot", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		projectDiagnosticsMocks.scanProjectDiagnostics.mockResolvedValue({
			version: 1,
			cwd: "/proj",
			tier: "cheap",
			scannedAt: "2026-01-01T00:00:00.000Z",
			filesScanned: 2,
			runners: ["tree-sitter", "fact-rules", "ast-grep-napi"],
			diagnostics: [
				{
					filePath: "/proj/src/project.ts",
					line: 4,
					column: 2,
					severity: "warning",
					semantic: "warning",
					tool: "tree-sitter",
					runner: "tree-sitter",
					rule: "project-rule",
					message: "project runner warning",
					source: "project-scan",
				},
			],
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			auxiliary: "full",
			refreshRunners: "cheap",
			maxProjectFiles: 2,
		});
		const text = String(result.content[0].text);
		expect(projectDiagnosticsMocks.scanProjectDiagnostics).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd: "/proj",
				tier: "cheap",
				maxFiles: 2,
			}),
		);
		expect(text).toContain("project.ts");
		expect(text).toContain("project runner warning");
		expect(result.details).toMatchObject({
			mode: "full",
			projectDiagnostics: {
				tier: "cheap",
				filesScanned: 2,
				diagnostics: 1,
			},
		});
	});

	it("projects napi findings into widget state while the matching LSP file is unconfirmed (#1888)", async () => {
		const filePath = "/proj/src/backpressure-broken.ts";
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath,
					diagnostics: [],
					count: 0,
					timedOut: true,
					unconfirmedReason: "service_destroyed",
				},
			]),
		};
		projectDiagnosticsMocks.scanProjectDiagnostics.mockResolvedValue({
			version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
			cwd: "/proj",
			tier: "cheap",
			scannedAt: "2026-08-20T14:30:14.000Z",
			filesScanned: 1,
			runners: ["ast-grep-napi"],
			diagnostics: Array.from({ length: 3 }, (_, index) => ({
				filePath,
				line: index + 1,
				severity: "error",
				semantic: "blocking",
				tool: "ast-grep-napi",
				runner: "ast-grep-napi",
				rule: `self-scan-${index + 1}`,
				message: `napi finding ${index + 1}`,
				source: "project-scan",
			})),
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			auxiliary: "full",
			refreshRunners: "cheap",
		});

		expect(result.details).toMatchObject({
			lspFilesUnconfirmed: 1,
			unconfirmedLspFiles: [filePath],
		});
		expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
		expect(reconcileCorrelatedScanDiagnosticsMock).toHaveBeenCalledWith(
			path.resolve(filePath),
			expect.arrayContaining([
				expect.objectContaining({
					tool: "ast-grep-napi",
					rule: "self-scan-1",
					uri: `${pathToFileURL(filePath).href}#L1`,
				}),
				expect.objectContaining({ tool: "ast-grep-napi", rule: "self-scan-2" }),
				expect.objectContaining({ tool: "ast-grep-napi", rule: "self-scan-3" }),
			]),
			undefined,
			Date.parse("2026-08-20T14:30:14.000Z"),
		);
	});

	it("refreshRunners=cached includes the stored project runner snapshot without scanning", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue({
			version: 1,
			cwd: "/proj",
			tier: "cheap",
			scannedAt: "2026-01-01T00:00:00.000Z",
			filesScanned: 1,
			runners: ["fact-rules"],
			diagnostics: [
				{
					filePath: "/proj/src/cached.ts",
					line: 8,
					severity: "error",
					semantic: "blocking",
					tool: "fact-rules",
					runner: "fact-rules",
					rule: "cached-rule",
					message: "cached project blocker",
					source: "project-scan",
				},
			],
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});
		const text = String(result.content[0].text);
		expect(
			projectDiagnosticsMocks.scanProjectDiagnostics,
		).not.toHaveBeenCalled();
		expect(
			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot,
		).toHaveBeenCalledWith("/proj");
		expect(text).toContain("cached project blocker");
		expect(result.details).toMatchObject({ totalBlocking: 1 });
	});

	it("folds fresh-fetched jscpd findings into full mode (#585)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		// No scanned snapshot — jscpd must synthesize one from its own findings.
		projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
			undefined,
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [
				{
					filePath: "/proj/src/a.ts",
					line: 42,
					severity: "warning",
					semantic: "warning",
					tool: "jscpd",
					runner: "jscpd",
					rule: "duplicate-code",
					message: "Duplicate code (18 lines)",
					source: "project-scan",
				},
			],
			runners: ["jscpd"],
			cold: [],
			timings: { jscpd: 42 },
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		const text = String(result.content[0].text);
		expect(text).toContain("Duplicate code (18 lines)");
		expect(text).toContain("fetched fresh this call");
		expect(text).toContain("jscpd (42ms)");
		expect(
			projectDiagnosticsMocks.scanProjectDiagnostics,
		).not.toHaveBeenCalled();
	});

	// #1623 fix-round F3: this pair pins the two halves of cache-age rendering
	// a mutation probe found completely uncovered — mutating `formatCacheAge`
	// to return a fixed "MUTANT-AGE" string, and separately deleting the
	// `cachedAgeMs` filter that excludes cache-read lanes from "fetched fresh
	// this call", both left the full 122-test suite green. Pinning the EXACT
	// rendered age string, and the fact that a cache-read id never lands in
	// the "fetched fresh" list, kills both mutants.
	it("renders the cache-age string for a cache-read-by-design lane, excluded from 'fetched fresh' (#1623 fix-round F3)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: ["jscpd", "test-runner"],
			cold: [],
			timings: { jscpd: 42, "test-runner": 5 },
			cachedAgeMs: { "test-runner": 18 * 60_000 },
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		const text = String(result.content[0].text);
		// The exact rendered age — a mutated `formatCacheAge` returning a fixed
		// placeholder string would fail this.
		expect(text).toContain(
			"served from cache this call (not re-run): test-runner (18m old).",
		);
		// A deleted `cachedAgeMs` filter would fold test-runner into this same
		// sentence as if it had just run fresh.
		expect(text).toContain("fetched fresh this call: jscpd (42ms).");
		expect(text).not.toMatch(/fetched fresh this call:[^.]*test-runner/);
		expect(
			(result.details as { analyzersCachedAgeMs?: Record<string, number> })
				.analyzersCachedAgeMs,
		).toEqual({ "test-runner": 18 * 60_000 });
	});

	// #1623 fix-round F4/F5: `CacheManager.readCache` accepts a missing/corrupt
	// `meta.timestamp` as a cache HIT (the timestamp only gates staleness),
	// so a corrupt test-runner-findings cache reaches `formatCacheAge` as
	// NaN. Pre-F4 this rendered "test-runner (NaNh old)" — a fabricated age is
	// a worse honesty gap than the one #1623 exists to close. F4 fixed the NaN
	// but the render call site still appended the literal word " old"
	// unconditionally, so the result read "test-runner (age unknown old)" —
	// ungrammatical, and still implying a real age exists. F5 makes "old" only
	// appear once an age is actually known.
	it("renders 'age unknown' with no trailing 'old' for a cache-read lane with a corrupt age (#1623 fix-round F5)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: ["test-runner"],
			cold: [],
			timings: { "test-runner": 5 },
			cachedAgeMs: { "test-runner": Number.NaN },
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		const text = String(result.content[0].text);
		expect(text).not.toMatch(/NaN/i);
		expect(text).toContain(
			"served from cache this call (not re-run): test-runner (age unknown).",
		);
	});

	// #1623 fix-round F4: a corrupt `scannedAt` on the STORED cheap-scan
	// snapshot (loadProjectDiagnosticsSnapshot) must not compute a NaN age
	// either — it must fall back to the same "no cached scan" wording F2
	// added for a genuinely missing snapshot, not "NaNm old".
	it("mode=full refreshRunners=cached with a corrupt snapshot scannedAt renders not-run, not NaN (#1623 fix-round F4)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue({
			version: 1,
			cwd: "/proj",
			tier: "cheap",
			scannedAt: "not-a-date",
			filesScanned: 1,
			runners: ["fact-rules"],
			diagnostics: [],
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		const text = String(result.content[0].text);
		expect(text).not.toMatch(/NaN/i);
		expect(text).toMatch(/not run \(no cached scan/);
	});

	// #1623 fix-round F4 (extractors.ts unit coverage): `formatCacheAge` itself
	// must guard non-finite input directly, not merely appear to via callers
	// that happen to pass finite numbers.
	it("formatCacheAge renders 'age unknown' for non-finite input (#1623 fix-round F4)", async () => {
		const { formatCacheAge } =
			await import("../../clients/project-diagnostics/extractors.js");
		expect(formatCacheAge(Number.NaN)).toBe("age unknown");
		expect(formatCacheAge(Number.POSITIVE_INFINITY)).toBe("age unknown");
		expect(formatCacheAge(18 * 60_000)).toBe("18m");
	});

	it("does not read jscpd cache when refreshRunners is not set (LSP-only full mode)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		const cm = makeCacheManager({
			"jscpd-ts": {
				success: true,
				duplicatedLines: 1,
				totalLines: 1,
				percentage: 1,
				clones: [
					{
						fileA: "src/a.ts",
						startA: 1,
						fileB: "src/b.ts",
						startB: 2,
						lines: 5,
						tokens: 9,
					},
				],
			},
		});
		const tool = createLensDiagnosticsTool(
			cm as any,
			() => "/proj",
			() => lspService as any,
		);

		const result = await tool.execute(
			"1",
			{ mode: "full" },
			new AbortController().signal,
			null,
			{
				cwd: "/proj",
			},
		);

		expect(String(result.content[0].text)).not.toContain("Duplicate code");
		expect(cm.readCache).not.toHaveBeenCalledWith("jscpd-ts", "/proj");
	});

	// #1623 fix-round F2 (blocker): `refreshRunners=cached` REQUESTS the cheap
	// project scan, but with no snapshot ever written yet
	// (`loadProjectDiagnosticsSnapshot` returns undefined) the pre-fix-round
	// code rendered NOTHING — `cheapScanCachedNote` was gated on `scannedAt`
	// being present, and `cheapScanNotRequestedNote` was gated on the scan
	// never having been requested at all, so neither fired for "requested,
	// but nothing cached yet". The original #1623 silence for the ast-grep/
	// tree-sitter/fact-rules lane survived in exactly this mode.
	it("mode=full refreshRunners=cached with NO stored snapshot renders the cheap scan as not-run, not silent (#1623 fix-round F2)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
			undefined,
		);

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		const text = String(result.content[0].text);
		expect(text).toContain("ast-grep");
		expect(text).toMatch(/not run \(no cached scan/);
	});

	// #533: a cache-only extractor with NO cache entry yet must render as cold,
	// never as a clean "no issues found" — that would misrepresent an analyzer
	// that has simply never run this session as having confirmed no findings.
	it("mode=full refreshRunners=cached: analyzers the fresh-fetch reports cold say COLD, not clean", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
			undefined,
		);
		// Every analyzer gated out this run (no go.mod, no gitleaks signal, …) —
		// fetchFreshProjectDiagnostics reports them all cold.
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			cold: ["knip", "jscpd", "madge", "gitleaks"],
			timings: {},
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		const text = String(result.content[0].text);
		expect(text).toContain("cold");
		expect(text).toContain("knip");
		expect(text).toContain("jscpd");
		expect(text).toContain("madge");
		expect(text).toContain("gitleaks");
		expect((result.details as { coldRunners?: string[] }).coldRunners).toEqual(
			expect.arrayContaining(["knip", "jscpd", "madge", "gitleaks"]),
		);
	});

	it("mode=full refreshRunners=cached: an analyzer the fresh-fetch actually ran is not listed as cold", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
			undefined,
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			// jscpd ran fresh and found nothing (success, empty) — that's a
			// confirmed clean, not cold. knip stayed cold (e.g. no project marker).
			cold: ["knip"],
			timings: { jscpd: 5 },
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		expect(
			(result.details as { coldRunners?: string[] }).coldRunners,
		).not.toContain("jscpd");
		expect(
			(result.details as { coldRunners?: string[] }).coldRunners,
		).toContain("knip");
	});

	// Recurrence: a real Opengrep partial report can carry findings without a
	// complete scanned-path set; the renderer must not call that result cold.
	it("mode=full renders partial Opengrep findings with incomplete coverage", async () => {
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [
				{
					filePath: "/proj/src/a.py",
					line: 1,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool: "opengrep",
					runner: "opengrep",
					rule: "opengrep:danger",
					message: "partial finding",
					source: "project-scan",
				},
			],
			runners: ["opengrep"],
			analyzed: [],
			cold: [],
			partial: ["opengrep"],
			partialReasons: { opengrep: "invalid UTF-8" },
			timings: { opengrep: 4 },
		});
		const result = await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", auxiliary: "full", refreshRunners: "cached" },
		);
		const text = String(result.content[0].text);
		expect(text).toContain("partial finding");
		expect(text).toContain("partial coverage (findings included): opengrep");
		expect(text).toContain("Coverage is incomplete");
		expect(text).not.toContain("opengrep — not run");
		expect(
			(result.details as { partialRunners?: string[] }).partialRunners,
		).toEqual(["opengrep"]);
	});

	it("mode=full renders failed analyzers as unknown, not clean (#925)", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			cold: [],
			failed: [{ id: "knip", summary: "knip timed out" }],
			timings: { knip: 30_000 },
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			auxiliary: "full",
			refreshRunners: "cached",
		});
		const text = String(result.content[0].text);
		expect(text).toContain("failed (ran, but no trustworthy result)");
		expect(text).toContain("knip — knip timed out");
		expect(text).toContain("NOT a clean verdict");
		expect(
			(result.details as { failedAnalyzers?: unknown[] }).failedAnalyzers,
		).toEqual([{ id: "knip", summary: "knip timed out" }]);
	});

	// #5554 r2 F2: a failed, partial or aborted analyzer lane is part of what
	// the report's clean claim speaks for. The review's probe pA read
	// `full — clean (1 files) (1 failed: knip)` with a ✓ above it.
	it.each([
		["no", {}, true],
		[
			"a failed",
			{ failed: [{ id: "knip", summary: "knip timed out" }] },
			false,
		],
		[
			"a partial",
			{ partial: ["opengrep"], partialReasons: { opengrep: "x" } },
			false,
		],
		["an aborted", { aborted: true, abortedIds: ["knip"] }, false],
	])(
		"mode=full with %s analyzer lane gives the ✓ and details.clean only when every lane completed (#5554)",
		async (_label, lane, clean) => {
			const widget = await vi.importActual<
				typeof import("../../clients/widget-state.js")
			>("../../clients/widget-state.js");
			widget.clearWidgetState();
			widget.recordDiagnostics("/proj/src/a.ts", []);
			mockSummaries.push(...widget.getFileDiagnosticSummaries());
			freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
				diagnostics: [],
				runners: [],
				cold: [],
				timings: {},
				...lane,
			});
			const result = await run(
				makeTool(
					{},
					{ runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) },
				),
				{ mode: "full", auxiliary: "full", refreshRunners: "cached" },
			);
			const text = String(result.content[0].text);
			expect(text.includes("✓")).toBe(clean);
			expect((result.details as { clean?: boolean }).clean).toBe(clean);
		},
	);

	// #5258: a project scan that lost a rule published its rows unmarked, so
	// the full report gave the ✓ over files nobody fully checked.
	it("mode=full withholds the clean claim for a partly checked project scan (#5258)", async () => {
		const widget = await vi.importActual<
			typeof import("../../clients/widget-state.js")
		>("../../clients/widget-state.js");
		widget.clearWidgetState();
		widget.recordDiagnostics("/proj/src/a.ts", []);
		mockSummaries.push(...widget.getFileDiagnosticSummaries());
		projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue({
			version: 1,
			cwd: "/proj",
			tier: "cheap",
			scannedAt: new Date().toISOString(),
			diagnostics: [],
			filesScanned: 1,
			runners: ["tree-sitter"],
			partialRunners: { "tree-sitter": 1 },
		});
		const result = await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", refreshRunners: "cached" },
		);
		const text = String(result.content[0].text);
		expect(text).toContain("tree-sitter (1 file(s)) not fully checked");
		expect(text).not.toContain("✓");
		expect(result.details).toMatchObject({
			clean: false,
			partialRunners: ["tree-sitter"],
		});
	});

	// #5258: a scan stored before snapshots said what was partial read as
	// complete under refreshRunners=cached.
	it("refreshRunners=cached scans again when the stored scan is outdated", async () => {
		projectDiagnosticsMocks.hasOutdatedProjectDiagnosticsSnapshot.mockReturnValue(
			true,
		);
		projectDiagnosticsMocks.scanProjectDiagnostics.mockResolvedValue({
			version: 1,
			cwd: "/proj",
			tier: "cheap",
			scannedAt: new Date().toISOString(),
			diagnostics: [],
			filesScanned: 1,
			runners: ["tree-sitter"],
			partialRunners: { "tree-sitter": 1 },
		});
		const result = await run(
			makeTool({}, { runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) }),
			{ mode: "full", refreshRunners: "cached" },
		);
		expect(
			projectDiagnosticsMocks.scanProjectDiagnostics,
		).toHaveBeenCalledTimes(1);
		expect(result.details).toMatchObject({ partialRunners: ["tree-sitter"] });
		// #6530: the report called this new scan "served from cache".
		const text = String(result.content[0].text);
		expect(text).toContain("run this call — the stored scan came from");
		expect(text).not.toContain("served from cache");
	});

	// #1004 review follow-up (honesty gap, #533): unlike every other
	// fresh-fetch analyzer (a FRESH whole-project scan each call), test-runner
	// is cache-read only — its findings only ever reflect the (targeted,
	// cascade-aware) test file(s) touched by the most recent edit's turn_end
	// fire, never a whole-project run. When it's warm-with-findings this must
	// be called out explicitly, not folded silently into `runners`/
	// `diagnostics` alongside the genuinely-project-wide analyzers.
	it("mode=full notes test-runner coverage is edit-scoped, not project-wide, whenever it contributed findings (#1004)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
			undefined,
		);
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [
				{
					filePath: "/proj/src/a.test.ts",
					line: 17,
					severity: "error",
					semantic: "blocking",
					tool: "test-runner",
					runner: "vitest",
					rule: "test:vitest",
					message: "foo works: expected true to be false",
					source: "project-scan",
				},
			],
			runners: ["test-runner"],
			cold: [],
			timings: {},
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		const text = String(result.content[0].text);
		expect(text).toContain("edit-scoped");
		expect(text).toContain("NOT a full-project run");
	});

	it("mode=full does NOT emit the test-runner edit-scoped caveat when test-runner didn't contribute", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: ["jscpd"],
			cold: ["test-runner"],
			timings: { jscpd: 5 },
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		expect(String(result.content[0].text)).not.toContain("edit-scoped");
	});

	// #1623: pre-fix, this scenario rendered NOTHING about the heavyweight
	// lanes (gitleaks, knip, trivy, ...) — silence that reads exactly like
	// "ran clean" (the dogfood forensics finding #1623 documents: an agent
	// read a mode=full result with no gitleaks section as "gitleaks ran and
	// found nothing", when in fact no gitleaks scan had run at all). The
	// (expensive) fresh-fetch must still never run in this mode — only the
	// RENDERING changes, to say so honestly instead of staying silent.
	it("mode=full without refreshRunners renders every heavyweight lane as not-run, not silent (#1623)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);
		// #1623 fix-round F5: the quick-mode batch renders as its own compact
		// "not run this call (quick mode)" note (bare ids, one shared reason),
		// distinct from the detailed per-id "cold (not applicable /
		// unavailable)" format genuinely-cold lanes get — these lanes ARE
		// applicable and available, this call just didn't ask for them.
		expect(text).toContain("not run this call (quick mode)");
		expect(text).not.toContain("cold (not applicable / unavailable");
		// The secrets lane specifically — the issue's red-first case.
		expect(text).toMatch(/not run this call \(quick mode\)[^.]*gitleaks/);
		expect(text).toContain("refreshRunners not requested");
		// ast-grep isn't one of `ANALYZER_IDS` (it's the cheap in-process scan,
		// gated separately) — it needs its own marker so it doesn't stay the
		// one lane still silently absent.
		expect(text).toContain("ast-grep");
		expect((result.details as { coldRunners?: string[] }).coldRunners).toEqual(
			expect.arrayContaining(["gitleaks", "knip", "trivy", "govulncheck"]),
		);
		expect(
			(result.details as { coldReasons?: Record<string, string> }).coldReasons
				?.gitleaks,
		).toMatch(/refreshRunners not requested/);
		// #585: without refreshRunners opting in, the (expensive) fresh-fetch of
		// the heavyweight analyzers must still never run — only the rendering
		// of that skip changed, not the (deliberately cheap) behavior itself.
		expect(freshFetchMocks.fetchFreshProjectDiagnostics).not.toHaveBeenCalled();
	});

	// #2535 F1: the same quick-mode note on the MCP host must name the MCP
	// tool. Drives the real execute with a mocked LSP service (no sweep).
	it("mode=full without refreshRunners names the MCP tool on the MCP host (#2535)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		const tool = makeTool({}, lspService);
		const result = await tool.execute(
			"1",
			{ mode: "full" },
			new AbortController().signal,
			null,
			{ cwd: "/proj", host: "mcp" },
		);
		const text = String(result.content[0].text);
		expect(text).toContain("not run this call (quick mode)");
		expect(text).toContain("pilens_diagnostics mode=full");
		// Reject twin: the bare pi name must not appear — the lookbehind
		// excludes the pilens_ prefix.
		expect(text).not.toMatch(/(?<![A-Za-z0-9_])lens_diagnostics/);
	});

	// #4682 F4 (PR #4809 verify round 2): `pi` registers this tool with no
	// `host` in ctx, so `host: ctx.host ?? "pi"` decides which names a pi agent
	// reads. Recurrence: flipping that default to "mcp" left the whole file
	// green (165 passed), so nothing pinned the pi half of the same seam the
	// MCP case above pins.
	it("mode=full without refreshRunners names the pi tool when the caller names no host (#4682 F4)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		const tool = makeTool({}, lspService);
		const result = await tool.execute(
			"1",
			{ mode: "full" },
			new AbortController().signal,
			null,
			{ cwd: "/proj" },
		);
		const text = String(result.content[0].text);
		expect(text).toContain("not run this call (quick mode)");
		expect(text).toContain("lens_diagnostics mode=full");
		expect(text).not.toContain("pilens_");
	});

	it("mode=full refreshRunners=cached triggers the analyzer fresh-fetch for the resolved cwd (#585)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});
		expect(freshFetchMocks.fetchFreshProjectDiagnostics).toHaveBeenCalledWith(
			expect.anything(),
			"/proj",
			expect.anything(),
			expect.anything(),
			// #1413: full mode threads the runtime through for advisory
			// provenance validation ({runtime: undefined} without a getRuntime).
			expect.objectContaining({}),
		);
	});

	it("mode=full refreshRunners=cached threads the SAME combined abort signal into the analyzer fresh-fetch that the LSP sweep gets (#585 follow-up)", async () => {
		mockSummaries.length = 0;
		let capturedLspSignal: AbortSignal | undefined;
		const lspService = {
			runWorkspaceDiagnostics: vi
				.fn()
				.mockImplementation(
					async (_cwd: string, opts: { signal?: AbortSignal }) => {
						capturedLspSignal = opts.signal;
						return [];
					},
				),
		};
		await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});
		const freshFetchSignal =
			freshFetchMocks.fetchFreshProjectDiagnostics.mock.calls[0]?.[3];
		expect(freshFetchSignal).toBeInstanceOf(AbortSignal);
		expect(freshFetchSignal).toBe(capturedLspSignal);
	});

	it("mode=full: an aborted fresh-fetch is reported as a distinct 'stopped mid-scan' note, not folded into the generic cold note (#585 follow-up)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			cold: ["trivy"],
			timings: {},
			aborted: true,
			abortedIds: ["trivy"],
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		const text = String(result.content[0].text);
		expect(text).toContain("stopped mid-scan");
		expect(text).toContain("trivy");
		// The generic "not applicable / unavailable" cold note should NOT also
		// claim trivy — it has its own, more accurate reason.
		expect(text).not.toContain("not applicable / unavailable this run): trivy");
		expect(
			(result.details as { analyzersAborted?: boolean }).analyzersAborted,
		).toBe(true);
		expect(
			(result.details as { analyzersAbortedIds?: string[] })
				.analyzersAbortedIds,
		).toEqual(["trivy"]);
	});

	// #747: a fresh-fetch that refused an at-or-above-$HOME root reports ONE
	// unsafe-root note, not seven per-analyzer "not applicable" reasons.
	it("mode=full: an unsafe-root fresh-fetch renders the home-directory refusal, not the generic cold list (#747)", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		freshFetchMocks.fetchFreshProjectDiagnostics.mockResolvedValue({
			diagnostics: [],
			runners: [],
			cold: [
				"knip",
				"jscpd",
				"madge",
				"gitleaks",
				"govulncheck",
				"trivy",
				"dead-code",
			],
			timings: {},
			unsafeRoot: true,
		});

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		const text = String(result.content[0].text);
		expect(text).toContain("heavyweight analyzers skipped");
		expect(text).toContain("at or above the home directory");
		expect(text).not.toContain("not applicable / unavailable this run");
		expect(
			(result.details as { analyzersUnsafeRoot?: boolean }).analyzersUnsafeRoot,
		).toBe(true);
		// coldRunners still carries the full list so "did analyzer X contribute"
		// checks keep working unchanged.
		expect(
			(result.details as { coldRunners?: string[] }).coldRunners,
		).toContain("jscpd");
	});

	// RECURRENCE GUARDED: #4911. The project-walk note compared spellings, so a
	// cwd or a HOME spelled through a link read as a project under the home:
	// the two walks it describes refused (they compare real paths), and the
	// empty result rendered as a clean sweep with no note. Both directions,
	// each with a real directory link and the real `os.homedir()` read.
	it.each([["home-link"], ["root-link"]] as const)(
		"mode=full: says the project walk was skipped when the %s spelling names the home (#4911)",
		async (kind) => {
			mockSummaries.length = 0;
			const scratch = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-diag-home-link-"),
			);
			const pin = pinFixtureHome("lens-diagnostics-4911");
			try {
				const link = path.join(scratch, "link");
				fs.symlinkSync(pin.home, link, "junction");
				if (kind === "home-link") {
					vi.stubEnv("HOME", link);
					vi.stubEnv("USERPROFILE", link);
				}
				const lspService = {
					runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
				};

				const result = await run(
					makeTool({}, lspService),
					{ mode: "full", refreshRunners: "cached" },
					kind === "root-link" ? link : pin.home,
				);

				expect(
					(result.details as { projectWalkUnsafeRoot?: boolean })
						.projectWalkUnsafeRoot,
				).toBe(true);
				expect(String(result.content[0].text)).toContain(
					"project file walk skipped",
				);
			} finally {
				vi.unstubAllEnvs();
				pin.restore();
				removeTempDirSync(scratch);
			}
		},
	);

	// #613: fetchFreshProjectDiagnostics used to be `await`ed only AFTER the LSP
	// sweep's own Promise.all had already resolved — sequentially eating into
	// the SAME wall-clock ceiling the sweep already spent, instead of sharing it
	// concurrently. A slow LSP sweep left the analyzer fetch almost no budget,
	// so on a real project all 7 heavyweight analyzers could get aborted before
	// any completed. Prove the fetch is now invoked (not just resolved) BEFORE
	// the slow LSP sweep finishes.
	it("mode=full starts the analyzer fresh-fetch CONCURRENTLY with the LSP sweep, not after it resolves (#613)", async () => {
		mockSummaries.length = 0;
		let lspSweepResolve: (() => void) | undefined;
		let started: (() => void) | undefined;
		const lspSweepStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockImplementation(
				() =>
					new Promise<unknown[]>((resolve) => {
						started?.();
						lspSweepResolve = () => resolve([]);
					}),
			),
		};

		const runPromise = run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});

		// The sweep starts after its look at the disk (#6547). Its own promise is
		// not resolved before the assertions, so an analyzer fetch that waited for
		// the sweep (the #613 bug) would not have been called.
		await lspSweepStarted;
		// The fetch starts after a load of its own, which takes no timer.
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(freshFetchMocks.fetchFreshProjectDiagnostics).toHaveBeenCalled();

		lspSweepResolve?.();
		await runPromise;
	});

	it("deduplicates LSP diagnostics already present in widget state by file line and rule", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(
			sum(
				"/proj/src/dup.ts",
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "cached dispatch message",
							line: 10,
							rule: "ts:2322",
							tool: "lsp",
						},
					],
				},
			),
		);
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/dup.ts",
					diagnostics: [
						{
							severity: 1,
							message: "same diagnostic from workspace scan",
							range: {
								start: { line: 9, character: 0 },
								end: { line: 9, character: 1 },
							},
							source: "ts",
							code: 2322,
						},
					],
					count: 1,
				},
			]),
		};

		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);
		// #1993: a CONFIRMED, fully-covered sweep is AUTHORITATIVE for the file -
		// the fresh workspace-scan copy renders and the cached dispatch-time
		// copy is retired instead of the reverse. Still exactly ONE row (the
		// dedup-by-file/line/rule guarantee is unchanged).
		expect(text).toContain("same diagnostic from workspace scan");
		expect(text).not.toContain("cached dispatch message");
		expect(result.details).toMatchObject({ totalBlocking: 1, totalErrors: 1 });
	});

	it("a clean fully-covered sweep RETIRES stale widget blockers for the file (#1993)", async () => {
		// The #1993 defect: mid-edit broken-state diagnostics captured in the
		// widget store rendered as current blocking findings forever, because
		// mode=full's merge was additive-only - a clean authoritative sweep
		// never retired them.
		mockSummaries.length = 0;
		mockSummaries.push(
			sum(
				"/proj/src/stale.ts",
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message:
								"Duplicate function implementation (stale mid-edit state)",
							line: 400,
							rule: "ts:2393",
							tool: "lsp",
						},
					],
				},
			),
		);
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/stale.ts",
					diagnostics: [],
					count: 0,
				},
			]),
		};

		const result = await run(makeTool({}, lspService), { mode: "full" });
		const text = String(result.content[0].text);
		expect(text).not.toContain("stale mid-edit state");
		// details omits totalBlocking entirely when zero.
		expect(
			(result.details as { totalBlocking?: number }).totalBlocking ?? 0,
		).toBe(0);

		// Fail-open guard: WITHOUT a sweep result for the file (unconfirmed /
		// not re-checked), the stored finding must stay visible.
		mockSummaries.length = 0;
		mockSummaries.push(
			sum(
				"/proj/src/stale.ts",
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message:
								"Duplicate function implementation (stale mid-edit state)",
							line: 400,
							rule: "ts:2393",
							tool: "lsp",
						},
					],
				},
			),
		);
		const noSweepService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		const keepResult = await run(makeTool({}, noSweepService), {
			mode: "full",
		});
		expect(String(keepResult.content[0].text)).toContain(
			"stale mid-edit state",
		);
	});

	it("does not call a lower-order clean result authoritative (#2154)", async () => {
		mockSummaries.length = 0;
		const movedFile = path.join(path.resolve("/proj"), "src/moved.ts");
		mockSummaries.push(
			sum(
				movedFile,
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "old line 400 finding",
							line: 400,
							rule: "knip:unused",
						},
					],
				},
			),
		);
		reconcileScanDiagnosticsMock.mockReturnValue(false);
		const result = await run(
			makeTool(
				{},
				{
					runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
						{
							filePath: movedFile,
							diagnostics: [],
							count: 0,
							writeIndex: 1,
						},
					]),
				},
			),
			{ mode: "full" },
		);
		const text = String(result.content[0].text);
		expect(text).toContain("old line 400 finding");
		expect(text).toContain("[stale — re-run to confirm]");
		expect(text).not.toContain("🔴 1 blocking");
	});

	it("dedups the napi project scan against ast-grep LSP findings despite the source prefix (#308)", async () => {
		// The ast-grep LSP keys its findings `ast-grep:<id>`; the napi scan (#308)
		// uses the bare `<id>`. Same violation, same line — must collapse to ONE in
		// mode=full, not double-report once the binary is present.
		mockSummaries.length = 0;
		const uiFile = path.join(path.resolve("/proj"), "src/ui.ts");
		mockSummaries.push(
			sum(
				uiFile,
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "Avoid alert()",
							line: 5,
							rule: "ast-grep:no-alert",
							tool: "ast-grep",
						},
					],
				},
			),
		);
		projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue({
			// cache.js is mocked in this file, so the version constant isn't in scope;
			// the tool path doesn't validate it (loader is mocked, reconcile is identity).
			version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
			cwd: path.resolve("/proj"),
			tier: "cheap",
			scannedAt: "2026-01-01T00:00:00.000Z",
			filesScanned: 1,
			runners: ["tree-sitter", "fact-rules", "ast-grep-napi"],
			diagnostics: [
				{
					filePath: uiFile,
					line: 5,
					severity: "warning",
					semantic: "warning",
					tool: "ast-grep-napi",
					runner: "ast-grep-napi",
					rule: "no-alert",
					message: "Avoid alert()",
					source: "project-scan",
				},
			],
		});
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};

		const result = await run(makeTool({}, lspService), {
			mode: "full",
			refreshRunners: "cached",
		});
		// One warning, not two — the napi scan finding deduped against the LSP one.
		expect(result.details).toMatchObject({ totalWarnings: 1 });
	});

	// #6085 review F1: the project scan is the third lane of the merge. The scan
	// returns more messages at the place than the stored lane holds, so it adds
	// the one the stored lane lacks, in whatever order the scan lists them.
	// Recurrence: a merge that decided as rows arrived listed one message twice
	// and dropped the other for one of the two orders (F1); a larger lane that
	// kept its copy of the stored row listed `Avoid alert()` twice (r3).
	it.each([
		["first message first", ["Avoid alert()", "Avoid alert() twice"]],
		["second message first", ["Avoid alert() twice", "Avoid alert()"]],
	])(
		"lists the project scan's messages once whatever the order (%s)",
		async (_name, messages) => {
			mockSummaries.length = 0;
			const uiFile = path.join(path.resolve("/proj"), "src/ui.ts");
			mockSummaries.push(
				sum(
					uiFile,
					{ warnings: 1 },
					{
						diagnostics: [
							{
								severity: "warning",
								message: "Avoid alert()",
								line: 5,
								rule: "ast-grep:no-alert",
								tool: "ast-grep",
							},
						],
					},
				),
			);
			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue({
				version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
				cwd: path.resolve("/proj"),
				tier: "cheap",
				scannedAt: "2026-01-01T00:00:00.000Z",
				filesScanned: 1,
				runners: ["ast-grep-napi"],
				diagnostics: messages.map((message) => ({
					filePath: uiFile,
					line: 5,
					severity: "warning",
					semantic: "warning",
					tool: "ast-grep-napi",
					runner: "ast-grep-napi",
					rule: "no-alert",
					message,
					source: "project-scan",
				})),
			});
			const result = await run(
				makeTool(
					{},
					{ runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) },
				),
				{ mode: "full", auxiliary: "full", refreshRunners: "cached" },
			);
			// The stored row, and the scan's message the stored lane lacks: its copy
			// of the stored one is not a second row (#6085).
			expect(result.details).toMatchObject({ totalWarnings: 2 });
			const text = String(result.content[0].text);
			expect(text.match(/Avoid alert\(\)(?: twice)?/g)?.sort()).toEqual([
				"Avoid alert()",
				"Avoid alert() twice",
			]);
		},
	);

	it("filters ignored cached/widget/project diagnostics when merging full mode (#279)", async () =>
		withIgnoredFixture(async (cwd) => {
			const keep = path.join(cwd, "src", "keep.ts");
			const ignoredWidget = path.join(cwd, ".history", "old.ts");
			const ignoredLsp = path.join(cwd, "pi-session-2026.html");
			const ignoredProject = path.join(cwd, "ignored", "project.ts");
			mockSummaries.push(
				sum(
					keep,
					{ warnings: 1 },
					{ diagnostics: [{ severity: "warning", message: "keep", line: 1 }] },
				),
				sum(
					ignoredWidget,
					{ blocking: 1, errors: 1 },
					{
						diagnostics: [
							{
								severity: "error",
								semantic: "blocking",
								message: "old history",
								line: 2,
							},
						],
					},
				),
			);
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
					{
						filePath: ignoredLsp,
						diagnostics: [
							{
								severity: 1,
								message: "ignored html parse error",
								range: {
									start: { line: 0, character: 0 },
									end: { line: 0, character: 1 },
								},
								source: "html",
							},
						],
					},
				]),
			};
			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue({
				version: 1,
				cwd,
				tier: "cheap",
				scannedAt: "2026-01-01T00:00:00.000Z",
				filesScanned: 1,
				runners: ["fact-rules"],
				diagnostics: [
					{
						filePath: ignoredProject,
						line: 3,
						severity: "error",
						semantic: "blocking",
						tool: "fact-rules",
						runner: "fact-rules",
						rule: "ignored-project",
						message: "ignored project blocker",
						source: "project-scan",
					},
				],
			});

			const result = await run(
				makeTool({}, lspService),
				{ mode: "full", refreshRunners: "cached" },
				cwd,
			);
			const text = String(result.content[0].text);
			expect(text).toContain("keep");
			expect(text).not.toContain("old history");
			expect(text).not.toContain("ignored html parse error");
			expect(text).not.toContain("ignored project blocker");
			expect(result.details).toMatchObject({ totalWarnings: 1 });
		}));
});

describe("lens_diagnostics mode=all", () => {
	it("returns no-files message when widget state is empty", async () => {
		mockSummaries.length = 0;
		const result = await run(makeTool(), { mode: "all" });
		expect(String(result.content[0].text)).toContain("No files diagnosed");
	});

	it("omits the cwd term for a file with no primary LSP server (#2777 N1)", async () => {
		// `.txt` has no primary LSP server, so `projectResolvedCwd` leaves
		// `resolvedCwd` unset. Pre-fix the row rendered the literal
		// `cwd=undefined`; the term must be absent from the row instead.
		mockSummaries.push({
			filePath: "/proj/notes.txt",
			blocking: 1,
			errors: 1,
			warnings: 0,
			advisories: 0,
			hasFinalSnapshot: true,
			diagnostics: [
				{ severity: "error", semantic: "blocking", message: "boom", line: 1 },
			],
		});

		const result = await run(makeTool(), { mode: "all" });
		const text = String(result.content[0].text);
		expect(text).toContain("notes.txt");
		expect(text).toContain("🔴 1 blocking");
		expect(text).not.toContain("cwd=undefined");
	});

	it("resolveLspCwdForFile splits primary-server files from non-LSP files (#2777 O1)", async () => {
		// The O1 seam folds primaryServerId + getServersForFileWithConfig +
		// resolveLspServerCwd into one call whose absent case is `undefined` —
		// the shape that makes the N1 render guard structurally sound. The
		// typescript server's FileDirRoot fallback makes the positive side
		// deterministic even for a virtual path.
		const { resolveLspCwdForFile } =
			await import("../../clients/lsp/config.js");
		expect(
			await resolveLspCwdForFile("/proj/notes.txt", "/proj"),
		).toBeUndefined();
		expect(await resolveLspCwdForFile("/proj/src/a.ts", "/proj")).toBe(
			path.resolve("/proj/src"),
		);
	});

	it("resolves the primary-server cwd only for rendered rows (#2777 O2)", async () => {
		// O2 moved the projection below the withIssues filter: a summary with
		// nothing to render must not pay the root resolution. The `.txt` row
		// has no findings at all (dropped by withIssues), the `.ts` row
		// renders — so the seam is called exactly once, for the rendered file.
		// Pre-O2 the projection ran over every summary and the count was 2.
		const seamSpy = vi.spyOn(lspConfig, "resolveLspCwdForFile");
		try {
			mockSummaries.push({
				filePath: "/proj/src/a.ts",
				blocking: 1,
				errors: 1,
				warnings: 0,
				advisories: 0,
				hasFinalSnapshot: true,
				diagnostics: [
					{ severity: "error", semantic: "blocking", message: "boom", line: 1 },
				],
			});
			mockSummaries.push({
				filePath: "/proj/empty.txt",
				blocking: 0,
				errors: 0,
				warnings: 0,
				advisories: 0,
				hasFinalSnapshot: true,
				diagnostics: [],
			});

			const result = await run(makeTool(), { mode: "all" });
			const text = String(result.content[0].text);
			expect(text).toContain(toDisplayPath("src/a.ts"));
			expect(text).not.toContain("empty.txt");
			expect(seamSpy).toHaveBeenCalledTimes(1);
			expect(seamSpy.mock.calls[0]?.[0]).toBe("/proj/src/a.ts");
		} finally {
			seamSpy.mockRestore();
		}
	});

	it("reports clean after a same-file backslash reconcile clears a forward-slash blocker (#1020)", async () => {
		// Exercise the SOURCE fix end-to-end through the tool: drive the REAL
		// widget-state (bypassing this file's module mock via importActual), record
		// a stale blocker under the forward-slash form, then reconcile the SAME file
		// clean under the backslash form — the exact mixed-key split that made
		// mode=all replay a resolved blocker. Bridge the real summaries into the
		// tool's mocked `getFileDiagnosticSummaries` so the tool sees precisely what
		// the fixed widget state exposes.
		const realWS = await vi.importActual<
			typeof import("../../clients/widget-state.js")
		>("../../clients/widget-state.js");
		realWS.clearWidgetState();
		try {
			realWS.recordDiagnostics(
				"/proj/src/dup.ts",
				[
					{
						severity: "error",
						semantic: "blocking",
						message: "stale blocker",
						rule: "X",
					},
				],
				1,
			);
			realWS.reconcileScanDiagnostics("\\proj\\src\\dup.ts", [], true, 2);

			mockSummaries.length = 0;
			mockSummaries.push(...realWS.getFileDiagnosticSummaries());
			// Pre-fix: two summaries reach the tool, one still blocking:1 → 🔴.
			const result = await run(makeTool(), { mode: "all" });
			const text = String(result.content[0].text);
			expect(text).not.toContain("🔴");
			expect(text).toContain("No");
		} finally {
			realWS.clearWidgetState();
		}
	});

	it("returns clean message when all files have zero issues", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/src/clean.ts", {}));
		const result = await run(makeTool(), { mode: "all" });
		expect(String(result.content[0].text)).toContain("✓");
	});

	describe("past-EOF diagnostic gate (#1641)", () => {
		afterEach(() => {
			resyncDocumentOnPastEofMock.mockReset();
		});

		it("RED CASE: demotes a cached diagnostic citing a line past the file's current EOF", async () => {
			const cwd = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-diag-past-eof-"),
			);
			try {
				const filePath = path.join(cwd, "kilo.ts");
				// 6 addressable lines on disk — the widget cache still carries a
				// diagnostic citing line 407, exactly #1641's forensic shape (a
				// stale in-memory LSP document that never touched this file's mtime).
				fs.writeFileSync(filePath, "a\nb\nc\nd\ne\n");
				mockSummaries.length = 0;
				mockSummaries.push(
					sum(
						filePath,
						{ blocking: 1, errors: 1 },
						{
							diagnostics: [
								{
									severity: "error",
									semantic: "blocking",
									message: "stale in-memory citation",
									line: 407,
									rule: "X",
								},
							],
						},
					),
				);

				const result = await run(makeTool(), { mode: "all" }, cwd);
				const text = String(result.content[0].text);
				// Pre-fix: served verbatim as "L407" and counted as a 🔴 blocker.
				expect(text).not.toContain("L407");
				expect(text).toContain("— line past EOF");
				expect(text).not.toContain("🔴");
				expect(resyncDocumentOnPastEofMock).toHaveBeenCalledWith(filePath);
			} finally {
				removeTempDirSync(cwd);
			}
		});

		it("does not touch a diagnostic whose cited line is still within the current file", async () => {
			const cwd = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-diag-eof-ok-"),
			);
			try {
				const filePath = path.join(cwd, "fine.ts");
				fs.writeFileSync(filePath, "a\nb\nc\nd\ne\n");
				mockSummaries.length = 0;
				mockSummaries.push(
					sum(
						filePath,
						{ blocking: 1, errors: 1 },
						{
							diagnostics: [
								{
									severity: "error",
									semantic: "blocking",
									message: "real, current error",
									line: 5,
									rule: "X",
								},
							],
						},
					),
				);

				const result = await run(makeTool(), { mode: "all" }, cwd);
				const text = String(result.content[0].text);
				expect(text).toContain("L5");
				expect(text).toContain("🔴");
				expect(resyncDocumentOnPastEofMock).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(cwd);
			}
		});

		it("F5: a rule-policy-disabled past-EOF finding is dropped before the gate runs — no resync, no telemetry", async () => {
			// Gate order matters: a finding the `.pi-lens.json` rule policy already
			// dropped is not being served to the agent, so it must never trigger a
			// resync or a `diagnostic_past_eof` record on THIS call — those are
			// side effects reserved for findings that are actually delivered.
			const cwd = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-diag-eof-policy-"),
			);
			try {
				fs.writeFileSync(
					path.join(cwd, ".pi-lens.json"),
					JSON.stringify({ rules: { "no-eval": { disable: ["no-eval"] } } }),
				);
				resetProjectLensConfigCache();
				const filePath = path.join(cwd, "policy-dropped.ts");
				fs.writeFileSync(filePath, "a\nb\n"); // 3 addressable lines
				mockSummaries.length = 0;
				mockSummaries.push(
					sum(
						filePath,
						{ blocking: 1, errors: 1 },
						{
							diagnostics: [
								{
									severity: "error",
									semantic: "blocking",
									message: "MSG-NO-EVAL",
									line: 999, // past EOF — would demote + resync if delivered
									rule: "no-eval",
									tool: "ast-grep",
								},
							],
						},
					),
				);

				const result = await run(makeTool(), { mode: "all" }, cwd);
				const text = String(result.content[0].text);
				expect(text).not.toContain("MSG-NO-EVAL");
				expect(resyncDocumentOnPastEofMock).not.toHaveBeenCalled();
			} finally {
				resetProjectLensConfigCache();
				removeTempDirSync(cwd);
			}
		});
	});

	it("filters ignored widget summaries in all mode (#279)", async () =>
		withIgnoredFixture(async (cwd) => {
			mockSummaries.push(
				sum(
					path.join(cwd, "src", "keep.ts"),
					{ warnings: 1 },
					{
						diagnostics: [
							{ severity: "warning", message: "keep warning", line: 1 },
						],
					},
				),
				sum(
					path.join(cwd, ".history", "old.ts"),
					{
						blocking: 1,
						errors: 1,
					},
					{
						diagnostics: [
							{
								severity: "error",
								semantic: "blocking",
								message: "ignored history blocker",
								line: 2,
							},
						],
					},
				),
			);

			const result = await run(makeTool(), { mode: "all" }, cwd);
			const text = String(result.content[0].text);
			expect(text).toContain("keep warning");
			expect(text).not.toContain("ignored history blocker");
			expect(result.details).toMatchObject({
				filesWithIssues: 1,
				totalWarnings: 1,
			});
		}));

	it("lists files with blocking errors first", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/src/warn.ts", { warnings: 2 }));
		mockSummaries.push(sum("/proj/src/error.ts", { blocking: 1, errors: 1 }));
		const result = await run(makeTool(), { mode: "all" });
		const text = String(result.content[0].text);
		expect(text.indexOf("error.ts")).toBeLessThan(text.indexOf("warn.ts"));
		expect(text).toContain("🔴");
	});

	it("severity=error filters to only error/blocking files", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/src/clean.ts", { warnings: 3 }));
		mockSummaries.push(sum("/proj/src/broken.ts", { blocking: 1 }));
		const result = await run(makeTool(), { mode: "all", severity: "error" });
		const text = String(result.content[0].text);
		expect(text).toContain("broken.ts");
		expect(text).not.toContain("clean.ts");
	});

	it("shows pending indicator for files without final snapshot", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(
			sum("/proj/src/pending.ts", { errors: 1 }, { hasFinalSnapshot: false }),
		);
		const result = await run(makeTool(), { mode: "all" });
		expect(String(result.content[0].text)).toContain("pending");
	});

	it("severity=warning includes blocking/error-only files", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/a.ts", { blocking: 1 }));
		mockSummaries.push(sum("/proj/b.ts", { warnings: 2 }));
		const result = await run(makeTool(), { mode: "all", severity: "warning" });
		const text = String(result.content[0].text);
		expect(text).toContain("b.ts");
		expect(text).toContain("a.ts");
	});

	it("severity=all shows all issue types", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/a.ts", { blocking: 1, warnings: 2 }));
		const result = await run(makeTool(), { mode: "all", severity: "all" });
		const text = String(result.content[0].text);
		expect(text).toContain("a.ts");
		expect(text).toContain("🔴");
	});

	it("summary counts total blocking/errors/warnings", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(
			sum("/proj/a.ts", { blocking: 1, errors: 2, warnings: 3 }),
		);
		mockSummaries.push(sum("/proj/b.ts", { errors: 1, warnings: 1 }));
		const result = await run(makeTool(), { mode: "all" });
		expect(result.details).toMatchObject({
			totalBlocking: 1,
			totalErrors: 3,
			totalWarnings: 4,
		});
	});

	// #2414: hint/info tier findings are style opinions and must not present
	// as warning defects. `advisories` is a separate tally that keeps a
	// hint-only file visible without inflating `warnings`.
	describe("severity projection (#2414)", () => {
		it("a hint/info-only file is excluded from severity=warning", async () => {
			mockSummaries.length = 0;
			mockSummaries.push(sum("/proj/hints.ts", { advisories: 2 }));
			mockSummaries.push(sum("/proj/real-warning.ts", { warnings: 1 }));
			const result = await run(makeTool(), {
				mode: "all",
				severity: "warning",
			});
			const text = String(result.content[0].text);
			expect(text).toContain("real-warning.ts");
			expect(text).not.toContain("hints.ts");
		});

		it("a hint/info-only file still surfaces under severity=all (not dropped)", async () => {
			mockSummaries.length = 0;
			mockSummaries.push(sum("/proj/hints.ts", { advisories: 2 }));
			const result = await run(makeTool(), { mode: "all", severity: "all" });
			const text = String(result.content[0].text);
			expect(text).toContain("hints.ts");
			expect(text).toContain("2 hints");
			expect(result.details).toMatchObject({ filesWithIssues: 1 });
		});

		it("summary totals separate advisories from warnings", async () => {
			mockSummaries.length = 0;
			mockSummaries.push(sum("/proj/a.ts", { warnings: 3, advisories: 5 }));
			const result = await run(makeTool(), { mode: "all" });
			const text = String(result.content[0].text);
			expect(text).toContain("3 warnings");
			expect(text).toContain("5 hint/info");
			expect(result.details).toMatchObject({
				totalWarnings: 3,
				totalAdvisories: 5,
			});
		});

		it("a hint/info-only session renders as clean, not as N warnings", async () => {
			mockSummaries.length = 0;
			mockSummaries.push(sum("/proj/hints.ts", { advisories: 4 }));
			const result = await run(makeTool(), { mode: "all" });
			expect(result.details).toMatchObject({
				totalBlocking: 0,
				totalErrors: 0,
				totalWarnings: 0,
				totalAdvisories: 4,
			});
		});
	});

	// #1799: `semantic === "blocking"` iff `severity === "error"` holds
	// codebase-wide, so every error-severity finding is ALSO a blocking one —
	// the rendered summary must not print the same 3 findings once as
	// "blocking" and again as "errors", which would read as 6 problems.
	it("summary renders blocking count once, not doubled as a separate errors line (#1799)", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/a.ts", { blocking: 3, errors: 3 }));
		const result = await run(makeTool(), { mode: "all" });
		const text = String(result.content[0].text);
		expect(text).toContain("3 blocking");
		expect(text).not.toMatch(/\b3 errors?\b/);
	});

	// F1 regression (#1799 fix round): a #1631 dependency-drift demotion
	// revokes an error's blocking authority (widget-state.ts `isBlocking`
	// returns false for any stale entry) while `countDiagnostics` keeps it in
	// the error tally (unlike a past-eof demotion) — so this file summarizes
	// to blocking: 0, errors: 3 by design, a real disagreement between the two
	// totals, not a double count. The summary must still surface it instead of
	// reporting "no issues" — same reasoning as the per-file row's own
	// `s.errors > 0 && s.blocking === 0` guard.
	it("summary surfaces drift-demoted errors when blocking is 0, instead of reporting clean (#1799 F1)", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/a.ts", { blocking: 0, errors: 3 }));
		const result = await run(makeTool(), { mode: "all" });
		const text = String(result.content[0].text);
		expect(text).toContain("3 errors");
		expect(text).not.toContain("No issues");
		expect(text).not.toContain("✓");
		expect(result.details).toMatchObject({ totalBlocking: 0, totalErrors: 3 });
	});

	// ── actual-message exposure (the point of the tool) ───────────────────────────

	it("lists the actual diagnostic messages, not just counts", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(
			sum(
				"/proj/src/foo.ts",
				{ blocking: 1, warnings: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "Type 'string' is not assignable to 'number'",
							line: 12,
							rule: "ts2322",
							tool: "tsc",
						},
						{
							severity: "warning",
							message: "Unexpected console statement",
							line: 30,
							rule: "no-console",
							tool: "eslint",
						},
					],
				},
			),
		);
		const result = await run(makeTool(), { mode: "all" });
		const text = String(result.content[0].text);
		expect(text).toContain("Type 'string' is not assignable to 'number'");
		expect(text).toContain("L12");
		expect(text).toContain("ts2322");
		expect(text).toContain("Unexpected console statement");
		expect(text).toContain("L30");
	});

	it("shows every provided diagnostic with no truncation note under the budget", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(
			sum(
				"/proj/src/foo.ts",
				{ warnings: 2 },
				{
					diagnostics: [
						{ severity: "warning", message: "w1", line: 1, rule: "r" },
						{ severity: "warning", message: "w2", line: 2, rule: "r" },
					],
				},
			),
		);
		const text = String(
			(await run(makeTool(), { mode: "all" })).content[0].text,
		);
		expect(text).toContain("w1");
		expect(text).toContain("w2");
		expect(text).not.toMatch(/more in this file/);
	});

	it("applies its own per-file budget (50) and reports the accurate remainder", async () => {
		mockSummaries.length = 0;
		const many = Array.from({ length: 60 }, (_, i) => ({
			severity: "warning" as const,
			message: `w${i}`,
			line: i + 1,
			rule: "r",
		}));
		mockSummaries.push(
			sum("/proj/src/big.ts", { warnings: 60 }, { diagnostics: many }),
		);
		const text = String(
			(await run(makeTool(), { mode: "all" })).content[0].text,
		);
		expect(text).toContain("w0");
		expect(text).toContain("w49"); // 50th shown
		expect(text).not.toContain("w50"); // 51st truncated
		expect(text).toMatch(/10 more in this file \(showing 50 of 60\)/);
	});

	it("orders blocking → error → warning, so a blocker survives the budget and leads", async () => {
		mockSummaries.length = 0;
		// Dispatch order puts the blocker LAST, after 50 warnings.
		const diags = [
			...Array.from({ length: 50 }, (_, i) => ({
				severity: "warning" as const,
				message: `w${i}`,
				line: i + 1,
				rule: "r",
			})),
			{
				severity: "error",
				semantic: "blocking",
				message: "MUSTFIX",
				line: 999,
				rule: "e",
			},
		];
		mockSummaries.push(
			sum("/proj/x.ts", { blocking: 1, warnings: 50 }, { diagnostics: diags }),
		);
		const text = String(
			(await run(makeTool(), { mode: "all" })).content[0].text,
		);
		// The blocker is not truncated by the 50-budget and is listed before the warnings.
		expect(text).toContain("MUSTFIX");
		expect(text.indexOf("MUSTFIX")).toBeLessThan(text.indexOf("w0"));
	});

	it("severity=error hides warning messages but shows error messages", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(
			sum(
				"/proj/src/mix.ts",
				{ blocking: 1, warnings: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "BOOM error here",
							line: 1,
							rule: "e",
						},
						{
							severity: "warning",
							message: "minor warning here",
							line: 2,
							rule: "w",
						},
					],
				},
			),
		);
		const result = await run(makeTool(), { mode: "all", severity: "error" });
		const text = String(result.content[0].text);
		expect(text).toContain("BOOM error here");
		expect(text).not.toContain("minor warning here");
	});

	it.each([
		["error", ["error-tier"]],
		["warning", ["error-tier", "warning-tier"]],
		[
			"information",
			["error-tier", "warning-tier", "info-tier", "note-tier", "help-tier"],
		],
		[
			"hint",
			[
				"error-tier",
				"warning-tier",
				"info-tier",
				"note-tier",
				"help-tier",
				"hint-tier",
			],
		],
		[
			"all",
			[
				"error-tier",
				"warning-tier",
				"info-tier",
				"note-tier",
				"help-tier",
				"hint-tier",
			],
		],
	])(
		"mode=all applies the requested severity threshold: %s",
		async (severity, expected) => {
			mockSummaries.length = 0;
			const diagnostics = [
				"error",
				"warning",
				"info",
				"note",
				"help",
				"hint",
			].map((tier) => ({
				severity: tier,
				semantic: tier === "error" ? "blocking" : undefined,
				message: `${tier}-tier`,
				line: 1,
			}));
			mockSummaries.push(
				sum(
					"/proj/mixed.ts",
					{ blocking: 1, errors: 1, warnings: 1, advisories: 2 },
					{ diagnostics },
				),
			);
			const text = String(
				(await run(makeTool(), { mode: "all", severity })).content[0].text,
			);
			for (const message of expected) expect(text).toContain(message);
			for (const message of [
				"error-tier",
				"warning-tier",
				"info-tier",
				"note-tier",
				"help-tier",
				"hint-tier",
			])
				if (!expected.includes(message)) expect(text).not.toContain(message);
		},
	);
});

// ── paths scope restrictor (#461) ───────────────────────────────────────────────

describe("lens_diagnostics paths", () => {
	it("mode=all: paths filter shows only listed files, excluding unrelated cached findings", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/src/keep.ts", { warnings: 1 }));
		mockSummaries.push(sum("/proj/src/other.ts", { blocking: 1 }));
		const result = await run(makeTool(), {
			mode: "all",
			paths: ["/proj/src/keep.ts"],
		});
		const text = String(result.content[0].text);
		expect(text).toContain("keep.ts");
		expect(text).not.toContain("other.ts");
	});

	// Recurrence: AGENTS.md shape 83. `resolvePathsScope` spelled directory
	// containment itself beside `isWithinForm`, its owner; a copy is where the
	// directory boundary drifts. `src-extra` shares the text `src` but is not
	// inside the directory entry.
	it("mode=all: a directory entry scopes the files under it, not a sibling sharing its text prefix", async () => {
		mockSummaries.length = 0;
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diag-dirscope-"),
		);
		try {
			fs.mkdirSync(path.join(cwd, "src"));
			fs.mkdirSync(path.join(cwd, "src-extra"));
			mockSummaries.push(
				sum(path.join(cwd, "src", "keep.ts"), { warnings: 1 }),
			);
			mockSummaries.push(
				sum(path.join(cwd, "src-extra", "other.ts"), { blocking: 1 }),
			);
			const result = await run(
				makeTool(),
				{ mode: "all", paths: [path.join(cwd, "src")] },
				cwd,
			);
			const text = String(result.content[0].text);
			expect(text).toContain("keep.ts");
			expect(text).not.toContain("other.ts");
		} finally {
			removeTempDirSync(cwd);
		}
	});

	// #6375: a finding spelled through a linked folder and `..` belongs to the
	// file the system opens, not to the one the text folds to.
	it.skipIf(process.platform === "win32")(
		"mode=all: paths filter matches a finding spelled through a linked folder",
		async () => {
			mockSummaries.length = 0;
			const cwd = fs.realpathSync(
				fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-link-")),
			);
			try {
				fs.mkdirSync(path.join(cwd, "other", "sub"), { recursive: true });
				fs.mkdirSync(path.join(cwd, "other", "repo"));
				fs.writeFileSync(path.join(cwd, "other", "repo", "keep.ts"), "");
				fs.symlinkSync(path.join(cwd, "other", "sub"), path.join(cwd, "link"));
				mockSummaries.push(sum(`${cwd}/link/../repo/keep.ts`, { warnings: 1 }));
				const result = await run(
					makeTool(),
					{ mode: "all", paths: [path.join(cwd, "other", "repo")] },
					cwd,
				);
				expect(String(result.content[0].text)).toContain("keep.ts");
			} finally {
				removeTempDirSync(cwd);
			}
		},
	);

	it("mode=delta: paths filter shows only listed files' findings", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/keep.ts",
						warnings: [
							{ line: 1, rule: "r1", tool: "t", message: "keep this" },
						],
					},
					{
						filePath: "/proj/src/other.ts",
						warnings: [
							{ line: 1, rule: "r2", tool: "t", message: "exclude this" },
						],
					},
				],
				summary: { warnings: 2 },
			},
		});
		const result = await run(tool, {
			mode: "delta",
			paths: ["/proj/src/keep.ts"],
		});
		const text = String(result.content[0].text);
		expect(text).toContain("keep this");
		expect(text).not.toContain("exclude this");
	});

	it("mode=all with paths hitting no cached files names the targeted next check, not the older mode=full note", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/src/unrelated.ts", { warnings: 1 }));
		const result = await run(makeTool(), {
			mode: "all",
			// #6883: on disk, and never dispatched.
			paths: [import.meta.filename],
		});
		const text = String(result.content[0].text);
		// #4625 F5: the verdict carries one next step; the older advice beside it
		// would be a second, different instruction.
		expect(text).toContain("Session cache unverified");
		expect(text).toContain("source=lsp scope=paths");
		expect(text).not.toContain("mode=full");
	});

	it("mode=delta with paths hitting no cached files includes the cached-only/use-mode=full note", async () => {
		const result = await run(makeTool(), {
			mode: "delta",
			// #6883: on disk, and never dispatched.
			paths: [import.meta.filename],
		});
		const text = String(result.content[0].text);
		expect(text).toContain("mode=full");
	});

	it("mode=full: LSP sweep and cheap scanner receive exactly the listed (existing) files", async () => {
		mockSummaries.length = 0;
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-paths-"));
		try {
			const fileA = path.join(cwd, "a.ts");
			const fileB = path.join(cwd, "b.ts");
			fs.writeFileSync(fileA, "export const a = 1;\n");
			fs.writeFileSync(fileB, "export const b = 2;\n");
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
			};
			projectDiagnosticsMocks.scanProjectDiagnostics.mockResolvedValue({
				version: 1,
				cwd,
				tier: "cheap",
				scannedAt: "2026-01-01T00:00:00.000Z",
				filesScanned: 2,
				runners: ["tree-sitter", "fact-rules", "ast-grep-napi"],
				diagnostics: [],
			});
			const tool = createLensDiagnosticsTool(
				makeCacheManager({}) as any,
				() => cwd,
				() => lspService as any,
			);
			await tool.execute(
				"1",
				{ mode: "full", refreshRunners: "cheap", paths: [fileA, fileB] },
				new AbortController().signal,
				null,
				{ cwd },
			);
			expect(lspService.runWorkspaceDiagnostics).toHaveBeenCalledWith(
				cwd,
				expect.objectContaining({ files: [fileA, fileB] }),
			);
			expect(
				projectDiagnosticsMocks.scanProjectDiagnostics,
			).toHaveBeenCalledWith(
				expect.objectContaining({ files: [fileA, fileB] }),
			);
		} finally {
			removeTempDirSync(cwd);
		}
	});

	// #4576: `paths` is a host-supplied tool input, so a `~` spelling must be
	// expanded by the shared host resolver. A bare `path.resolve(cwd, entry)`
	// pinned it under the session cwd and scanned a file that never existed.
	it("mode=full: a ~ path resolves to $HOME, not under the session cwd (#4576)", async () => {
		mockSummaries.length = 0;
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diag-tilde-4576-"),
		);
		// #4591: the fixture HOME is outside the fixture root this case deletes.
		const { home, restore } = pinFixtureHome("diag-tilde-4576");
		const realFile = path.join(home, "proj", "src", "tilde.ts");
		fs.mkdirSync(path.dirname(realFile), { recursive: true });
		fs.writeFileSync(realFile, "export const a = 1;\n");
		try {
			expect(os.homedir()).toBe(home);
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
			};
			projectDiagnosticsMocks.scanProjectDiagnostics.mockResolvedValue({
				version: 1,
				cwd,
				tier: "cheap",
				scannedAt: "2026-01-01T00:00:00.000Z",
				filesScanned: 1,
				runners: ["tree-sitter", "fact-rules", "ast-grep-napi"],
				diagnostics: [],
			});
			const tool = createLensDiagnosticsTool(
				makeCacheManager({}) as any,
				() => cwd,
				() => lspService as any,
			);
			await tool.execute(
				"1",
				{
					mode: "full",
					refreshRunners: "cheap",
					paths: ["~/proj/src/tilde.ts"],
				},
				new AbortController().signal,
				null,
				{ cwd },
			);
			expect(lspService.runWorkspaceDiagnostics).toHaveBeenCalledWith(
				cwd,
				expect.objectContaining({ files: [realFile] }),
			);
			expect(
				projectDiagnosticsMocks.scanProjectDiagnostics,
			).toHaveBeenCalledWith(expect.objectContaining({ files: [realFile] }));
		} finally {
			restore();
			removeTempDirSync(cwd);
		}
	});

	it("mode=full: an explicitly named ignored file remains visible to an audit", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-audit-"));
		try {
			const ignoredFile = path.join(cwd, "ignored", "secret.env");
			fs.mkdirSync(path.dirname(ignoredFile), { recursive: true });
			fs.writeFileSync(ignoredFile, "SECRET=real-shaped-value\n");
			fs.writeFileSync(
				path.join(cwd, ".pi-lens.json"),
				JSON.stringify({ ignore: ["ignored/**"] }),
			);
			resetProjectLensConfigCache();
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
			};
			mockSummaries.push(
				sum(
					ignoredFile,
					{ advisories: 1 },
					{
						diagnostics: [
							{
								severity: "info",
								semantic: "none",
								tool: "gitleaks",
								rule: "gitleaks:generic-api-key",
								message: "ignored audit finding [git: ignored]",
								line: 1,
							},
						],
					},
				),
			);
			const tool = createLensDiagnosticsTool(
				makeCacheManager({}) as any,
				() => cwd,
				() => lspService as any,
			);
			const result = await tool.execute(
				"1",
				{ mode: "full", refreshRunners: "cheap", paths: [ignoredFile] },
				new AbortController().signal,
				null,
				{ cwd },
			);

			expect(String(result.content[0].text)).toContain("ignored audit finding");
		} finally {
			resetProjectLensConfigCache();
			removeTempDirSync(cwd);
		}
	});

	it("mode=full: a mixed dir+file list falls back to the walk (no silent under-scan of the directory)", async () => {
		mockSummaries.length = 0;
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-mixed-"));
		try {
			const dir = path.join(cwd, "src");
			fs.mkdirSync(dir);
			const inDir = path.join(dir, "in-dir.ts");
			const fileA = path.join(cwd, "a.ts");
			fs.writeFileSync(inDir, "export const d = 1;\n");
			fs.writeFileSync(fileA, "export const a = 1;\n");
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
			};
			const tool = createLensDiagnosticsTool(
				makeCacheManager({}) as any,
				() => cwd,
				() => lspService as any,
			);
			await tool.execute(
				"1",
				{ mode: "full", paths: [dir, fileA] },
				new AbortController().signal,
				null,
				{ cwd },
			);
			// Passing only [fileA] as the explicit list would skip everything under
			// src/ while claiming a full-mode result for the whole scope — the walk
			// (files: undefined) is the correct fallback, narrowed by includeFile.
			const passed = lspService.runWorkspaceDiagnostics.mock.calls[0][1];
			expect(passed.files).toBeUndefined();
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("mode=full: an all-missing paths list scans nothing instead of walking the whole project", async () => {
		mockSummaries.length = 0;
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-missing-"));
		try {
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
			};
			const tool = createLensDiagnosticsTool(
				makeCacheManager({}) as any,
				() => cwd,
				() => lspService as any,
			);
			const result = await tool.execute(
				"1",
				{ mode: "full", paths: [path.join(cwd, "deleted.ts")] },
				new AbortController().signal,
				null,
				{ cwd },
			);
			// files: [] means "scan nothing" at both seams; undefined would trigger
			// a full project walk that includeFile then filters to nothing.
			const passed = lspService.runWorkspaceDiagnostics.mock.calls[0][1];
			expect(passed.files).toEqual([]);
			expect(String(result.content[0].text)).toContain("deleted.ts");
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("mode=full: cached extractor findings outside paths are filtered out", async () => {
		mockSummaries.length = 0;
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-paths2-"));
		try {
			const kept = path.join(cwd, "keep.ts");
			fs.writeFileSync(kept, "export const x = 1;\n");
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
			};
			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue({
				version: 1,
				cwd,
				tier: "cheap",
				scannedAt: "2026-01-01T00:00:00.000Z",
				filesScanned: 2,
				runners: ["fact-rules"],
				diagnostics: [
					{
						filePath: kept,
						line: 1,
						severity: "warning",
						semantic: "warning",
						tool: "fact-rules",
						runner: "fact-rules",
						rule: "kept-rule",
						message: "kept finding",
						source: "project-scan",
					},
					{
						filePath: path.join(cwd, "excluded.ts"),
						line: 1,
						severity: "warning",
						semantic: "warning",
						tool: "fact-rules",
						runner: "fact-rules",
						rule: "excluded-rule",
						message: "excluded finding",
						source: "project-scan",
					},
				],
			});
			const tool = createLensDiagnosticsTool(
				makeCacheManager({}) as any,
				() => cwd,
				() => lspService as any,
			);
			const result = await tool.execute(
				"1",
				{
					mode: "full",
					auxiliary: "full",
					refreshRunners: "cached",
					paths: [kept],
				},
				new AbortController().signal,
				null,
				{ cwd },
			);
			const text = String(result.content[0].text);
			expect(text).toContain("kept finding");
			expect(text).not.toContain("excluded finding");
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("normalizes relative and absolute path entries to the same result", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/src/keep.ts", { warnings: 1 }));
		const relResult = await run(makeTool(), {
			mode: "all",
			paths: ["src/keep.ts"],
		});
		const absResult = await run(makeTool(), {
			mode: "all",
			paths: ["/proj/src/keep.ts"],
		});
		expect(String(relResult.content[0].text)).toContain("keep.ts");
		expect(String(absResult.content[0].text)).toContain("keep.ts");
		expect(relResult.details).toMatchObject(
			absResult.details as Record<string, unknown>,
		);
	});

	it("cross-form path separators normalize to the same result (Windows path-key discipline)", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/src/keep.ts", { warnings: 1 }));
		const forwardResult = await run(makeTool(), {
			mode: "all",
			paths: ["/proj/src/keep.ts"],
		});
		const backslashResult = await run(makeTool(), {
			mode: "all",
			paths: ["/proj\\src\\keep.ts"],
		});
		expect(String(forwardResult.content[0].text)).toContain("keep.ts");
		expect(String(backslashResult.content[0].text)).toContain("keep.ts");
	});

	it("a directory entry matches files beneath it", async () => {
		mockSummaries.length = 0;
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-dir-"));
		try {
			const subdir = path.join(cwd, "src");
			fs.mkdirSync(subdir);
			const inside = path.join(subdir, "keep.ts");
			const outside = path.join(cwd, "outside.ts");
			mockSummaries.push(sum(inside, { warnings: 1 }));
			mockSummaries.push(sum(outside, { blocking: 1 }));
			const result = await run(
				makeTool(),
				{ mode: "all", paths: [subdir] },
				cwd,
			);
			const text = String(result.content[0].text);
			expect(text).toContain("keep.ts");
			expect(text).not.toContain("outside.ts");
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("errors clearly when paths exceeds the 100-entry cap", async () => {
		const many = Array.from({ length: 201 }, (_, i) => `/proj/src/f${i}.ts`);
		const result = (await run(makeTool(), { mode: "all", paths: many })) as {
			content: [{ type: "text"; text: string }];
			isError?: boolean;
		};
		expect((result as any).isError).toBe(true);
		const text = String(result.content[0].text);
		expect(text).toContain("100");
	});

	it("mode=full: a nonexistent path produces the skipped-note without throwing", async () => {
		mockSummaries.length = 0;
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-missing-"));
		try {
			const missing = path.join(cwd, "deleted-but-staged.ts");
			const lspService = {
				runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
			};
			const tool = createLensDiagnosticsTool(
				makeCacheManager({}) as any,
				() => cwd,
				() => lspService as any,
			);
			const result = await tool.execute(
				"1",
				{ mode: "full", paths: [missing] },
				new AbortController().signal,
				null,
				{ cwd },
			);
			const text = String(result.content[0].text);
			// #6883: no named path exists and nothing is cached.
			expect(result).toMatchObject({ isError: true });
			expect(text).toContain("not found");
			expect(text).toContain("deleted-but-staged.ts");
		} finally {
			removeTempDirSync(cwd);
		}
	});
});

// ── cancellation via ctx.signal (Escape / turn abort) ──────────────────────────
describe("lens_diagnostics honors the turn abort (ctx.signal)", () => {
	it("aborts a mode=full scan when ctx.signal (Escape) fires, even if the positional signal is live", async () => {
		mockSummaries.length = 0;
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		// Positional tool-call signal is live (not aborted); the TURN signal is the
		// one Escape fires. Before the fix the tool only read the positional signal,
		// so Escape did nothing.
		const liveCall = new AbortController();
		const turn = new AbortController();
		turn.abort();
		const tool = makeTool({}, lspService);
		const result = await tool.execute(
			"1",
			{ mode: "full", maxLspFiles: 50 },
			liveCall.signal,
			null,
			{ cwd: "/proj", signal: turn.signal },
		);
		const passed = lspService.runWorkspaceDiagnostics.mock.calls[0][1];
		expect(passed.signal.aborted).toBe(true);
		expect(String(result.content[0].text)).toContain(
			"Scan cancelled before completion",
		);
		expect(result.details).toMatchObject({ mode: "full", partial: true });
	});
});

describe("lens_diagnostics wall-clock ceiling (never-hang guarantee)", () => {
	it("stops mode=full and marks timedOut when the wall-clock budget is exceeded", async () => {
		// The sweep ceiling is read once at module load (`FULL_SCAN_WALL_CLOCK_MS`),
		// so this case needs a fresh module graph. #4397: that reset makes every
		// later `await import(...)` return a SECOND copy; cases that patch a module
		// the tool reads import it statically at the top of the file instead.
		vi.resetModules();
		process.env.PI_LENS_LENS_DIAGNOSTICS_FULL_TIMEOUT_MS = "1";
		const { createLensDiagnosticsTool: freshCreate } =
			await import("../../tools/lens-diagnostics.js");
		const lspService = {
			// Outlast the 1ms ceiling so it fires before the sweep returns.
			runWorkspaceDiagnostics: vi.fn(async () => {
				await new Promise((r) => setTimeout(r, 30));
				return [];
			}),
		};
		const tool = freshCreate(
			makeCacheManager({}) as any,
			() => "/proj",
			() => lspService as any,
		);
		const result = await tool.execute("1", { mode: "full" }, undefined, null, {
			cwd: "/proj",
		});
		expect(String(result.content[0].text)).toContain("time budget");
		expect(result.details).toMatchObject({ mode: "full", timedOut: true });
		delete process.env.PI_LENS_LENS_DIAGNOSTICS_FULL_TIMEOUT_MS;
	});
});

// ── #755: dispositions apply to cached delta/all without a re-dispatch ─────────
//
// Repro: a finding is served from the actionable/quality/widget caches (filled
// at dispatch time), the agent marks it suppress/defer via lens_diagnostic_mark
// (which writes the store entry but never re-dispatches the file), then re-runs
// lens_diagnostics. Before the fix the disposed finding reappeared until the
// file was next edited; these assert it's gone immediately in delta AND all.
describe("lens_diagnostics disposition read-filter (#755)", () => {
	let ddTmp: string;
	let ddPrevDataDir: string | undefined;

	beforeEach(() => {
		ddTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-755-"));
		ddPrevDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(ddTmp, "data");
		_resetDeferredForTests();
		_resetStateCacheForTests();
	});

	afterEach(() => {
		if (ddPrevDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = ddPrevDataDir;
		_resetDeferredForTests();
		_resetStateCacheForTests();
		removeTempDirSync(ddTmp);
	});

	function markTool() {
		return createLensDiagnosticMarkTool(() => ddTmp);
	}

	function runMark(params: Record<string, unknown>) {
		return markTool().execute("m", params, undefined, () => {}, { cwd: ddTmp });
	}

	it("mode=full applies a stored disposition to an auxiliary LSP finding (#3041)", async () => {
		// #3041 recurrence: the full-mode merge converted a SECOND copy of the same
		// raw LSP diagnostics with a hardcoded `tool: "lsp"`, while the footer
		// reconcile loop beside it already re-tagged them through
		// `retagAuxiliaryDiagnostics` (#692). Dispositions anchor on `tool`, so a
		// `false-positive` mark recorded against the per-edit `ast-grep` finding
		// never matched the copy mode=full rendered.
		const filePath = path.join(ddTmp, "app.ts");
		fs.writeFileSync(filePath, "console.log('debug');\n");
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath,
					diagnostics: [
						{
							severity: 2,
							message: "debug output",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 11 },
							},
							source: "ast-grep",
							code: "some-project-rule",
						},
					],
					count: 1,
				},
			]),
		};
		const tool = createLensDiagnosticsTool(
			makeCacheManager({}) as any,
			() => ddTmp,
			() => lspService as any,
		);

		const before = await tool.execute(
			"1",
			{ mode: "full", auxiliary: "full", paths: [filePath] },
			new AbortController().signal,
			null,
			{ cwd: ddTmp },
		);
		expect(String(before.content[0].text)).toContain("debug output");
		await runMark({
			filePath,
			line: 1,
			message: "debug output",
			rule: "ast-grep:some-project-rule",
			tool: "ast-grep",
			disposition: "false-positive",
		});
		const after = await tool.execute(
			"1",
			{ mode: "full", auxiliary: "full", paths: [filePath] },
			new AbortController().signal,
			null,
			{ cwd: ddTmp },
		);
		expect(String(after.content[0].text)).not.toContain("debug output");
	});

	it("mode=delta hides a finding suppressed via the mark tool without a re-dispatch", async () => {
		const filePath = path.join(ddTmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\nconst target = bad();\n");
		const cacheData = {
			"actionable-warnings": {
				files: [
					{
						filePath,
						displayPath: "a.ts",
						warnings: [
							{
								id: "1",
								filePath,
								displayPath: "a.ts",
								line: 2,
								severity: "warning",
								tool: "eslint",
								rule: "no-bad",
								message: "bad call",
								actions: [],
								suppressed: false,
								origin: "dispatch",
							},
						],
					},
				],
			},
		};

		// Before the mark: the finding is served from the cache.
		const before = await run(makeTool(cacheData), { mode: "delta" }, ddTmp);
		expect(String(before.content[0].text)).toContain("bad call");

		// Mark it suppressed — same fields the tool reported.
		const marked = await runMark({
			filePath,
			line: 2,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});
		expect(marked.isError).toBeFalsy();

		// After the mark, WITHOUT re-dispatching the file: the finding is gone.
		const after = await run(makeTool(cacheData), { mode: "delta" }, ddTmp);
		expect(String(after.content[0].text)).not.toContain("bad call");
		// All cached findings filtered out → delta reports a clean turn.
		expect(String(after.content[0].text)).toContain("No");
		expect(after.details).toMatchObject({ mode: "delta" });
	});

	// #1634 review round: mode=delta is the tool's DEFAULT and re-serves the
	// actionable/quality-warnings caches verbatim — same shape #1622 fixed for
	// gitleaks/trivy-secrets, previously unfixed here.
	it("mode=delta demotes an actionable-warning cited in a file edited after the report was generated", async () => {
		const filePath = path.join(ddTmp, "drift.ts");
		fs.writeFileSync(filePath, "const a = 1;\nconst target = bad();\n");
		const generatedAt = new Date(Date.now() - 5 * 60_000).toISOString();
		// Edit happened AFTER the report — the cited line 2 is no longer trustworthy.
		fs.utimesSync(filePath, new Date(), new Date());
		const cacheData = {
			"actionable-warnings": {
				generatedAt,
				files: [
					{
						filePath,
						displayPath: "drift.ts",
						warnings: [
							{
								id: "1",
								filePath,
								displayPath: "drift.ts",
								line: 2,
								severity: "warning",
								tool: "eslint",
								rule: "no-bad",
								message: "bad call",
								actions: [],
								suppressed: false,
								origin: "dispatch",
							},
						],
					},
				],
			},
		};

		const result = await run(makeTool(cacheData), { mode: "delta" }, ddTmp);
		const text = String(result.content[0].text);
		expect(text).toContain("bad call");
		expect(text).not.toContain("L2");
		expect(text).toContain("stale — re-run to confirm");
	});

	it("mode=delta drops an actionable-warning whose cited file no longer exists", async () => {
		const filePath = path.join(ddTmp, "gone.ts");
		const generatedAt = new Date().toISOString();
		const cacheData = {
			"actionable-warnings": {
				generatedAt,
				files: [
					{
						filePath,
						displayPath: "gone.ts",
						warnings: [
							{
								id: "1",
								filePath,
								displayPath: "gone.ts",
								line: 1,
								severity: "warning",
								tool: "eslint",
								rule: "no-bad",
								message: "vanished finding",
								actions: [],
								suppressed: false,
								origin: "dispatch",
							},
						],
					},
				],
			},
		};

		const result = await run(makeTool(cacheData), { mode: "delta" }, ddTmp);
		const text = String(result.content[0].text);
		expect(text).not.toContain("vanished finding");
	});

	it("mode=all hides a finding deferred via the mark tool without a re-dispatch", async () => {
		const filePath = path.join(ddTmp, "b.ts");
		fs.writeFileSync(filePath, "const target = bad();\n");
		mockSummaries.push({
			filePath,
			blocking: 0,
			errors: 0,
			warnings: 1,
			advisories: 0,
			hasFinalSnapshot: true,
			diagnostics: [
				{
					severity: "warning",
					message: "bad call",
					line: 1,
					rule: "no-bad",
					tool: "eslint",
				},
			],
		});

		const before = await run(makeTool(), { mode: "all" }, ddTmp);
		expect(String(before.content[0].text)).toContain("bad call");

		const marked = await runMark({
			filePath,
			line: 1,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "defer",
		});
		expect(marked.isError).toBeFalsy();

		const after = await run(makeTool(), { mode: "all" }, ddTmp);
		expect(String(after.content[0].text)).not.toContain("bad call");
		expect(after.details).toMatchObject({ mode: "all" });
	});

	it("mode=all immediately hides a strict false-positive", async () => {
		const filePath = path.join(ddTmp, "false-positive.ts");
		fs.writeFileSync(filePath, "const target = bad();\n");
		mockSummaries.push(
			sum(
				filePath,
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "bad call",
							line: 1,
							rule: "no-bad",
							tool: "opengrep",
						},
					],
				},
			),
		);
		expect(
			String((await run(makeTool(), { mode: "all" }, ddTmp)).content[0].text),
		).toContain("bad call");
		await runMark({
			filePath,
			line: 1,
			message: "bad call",
			rule: "no-bad",
			tool: "opengrep",
			disposition: "false-positive",
		});
		expect(
			String((await run(makeTool(), { mode: "all" }, ddTmp)).content[0].text),
		).not.toContain("bad call");
	});

	// Review round (#2020): the three sibling cache-only sites below served
	// stale strict-FP marks via the weak-only filter — only mode=all's site was
	// fixed upstream. Each goes through the shared applyCachedDispositions seam
	// now, so each pins its own immediate-convergence behavior.

	it("mode=delta immediately hides a strict false-positive on an actionable warning", async () => {
		const filePath = path.join(ddTmp, "fp-warning.ts");
		fs.writeFileSync(filePath, "const target = bad();\n");
		const cacheData = {
			"actionable-warnings": {
				files: [
					{
						filePath,
						displayPath: "fp-warning.ts",
						warnings: [
							{
								id: "1",
								filePath,
								displayPath: "fp-warning.ts",
								line: 1,
								severity: "warning",
								tool: "eslint",
								rule: "no-bad",
								message: "bad call",
								actions: [],
								suppressed: false,
								origin: "dispatch",
							},
						],
					},
				],
			},
		};
		expect(
			String(
				(await run(makeTool(cacheData), { mode: "delta" }, ddTmp)).content[0]
					.text,
			),
		).toContain("bad call");
		await runMark({
			filePath,
			line: 1,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "false-positive",
		});
		expect(
			String(
				(await run(makeTool(cacheData), { mode: "delta" }, ddTmp)).content[0]
					.text,
			),
		).not.toContain("bad call");
	});

	it("empty-delta carried-over note respects a strict false-positive", async () => {
		const filePath = path.join(ddTmp, "carried.ts");
		fs.writeFileSync(filePath, "const target = bad();\n");
		mockSummaries.push({
			filePath,
			blocking: 0,
			errors: 0,
			warnings: 1,
			advisories: 0,
			hasFinalSnapshot: true,
			diagnostics: [
				{
					severity: "warning",
					message: "bad call",
					line: 1,
					rule: "no-bad",
					tool: "eslint",
				},
			],
		});
		await runMark({
			filePath,
			line: 1,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "false-positive",
		});
		const result = await run(makeTool(), { mode: "delta" }, ddTmp);
		const text = String(result.content[0].text);
		expect(text).toContain("No");
		expect(text).not.toContain("carried over");
		expect(result.details).toMatchObject({
			mode: "delta",
			carriedOverFiles: 0,
		});
	});

	it("project-diagnostics-delta report immediately hides a strict false-positive", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diag-fp-delta-"),
		);
		try {
			const filePath = path.join(cwd, "src", "fp-project.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "export const x = bad();\n");
			projectDiagnosticsMocks.loadProjectDiagnosticsSnapshot.mockReturnValue(
				undefined,
			);
			projectDiagnosticsMocks.loadProjectDiagnosticsDeltaReport.mockReturnValue(
				{
					version: 1,
					cwd,
					generatedAt: new Date().toISOString(),
					sessionId: "session-1",
					turnIndex: 1,
					diagnostics: [
						{
							filePath,
							line: 1,
							severity: "error",
							semantic: "blocking",
							tool: "knip",
							runner: "knip",
							rule: "knip:unlisted",
							message: "Unlisted dependency lodash",
							source: "project-scan",
						},
					],
					sources: ["knip"],
					// biome-ignore lint/suspicious/noExplicitAny: test fixture for the mocked cache loader
				} as any,
			);
			const before = await run(makeTool(), { mode: "delta" }, cwd);
			expect(String(before.content[0].text)).toContain(
				"Unlisted dependency lodash",
			);
			// The mark tool binds its cwd through its factory closure — build one
			// for THIS project so the strict anchor lands in the same store the
			// delta filter reads.
			const markForProject = createLensDiagnosticMarkTool(() => cwd);
			const marked = await markForProject.execute(
				"m",
				{
					filePath,
					line: 1,
					message: "Unlisted dependency lodash",
					rule: "knip:unlisted",
					tool: "knip",
					disposition: "false-positive",
				},
				undefined,
				() => {},
				{ cwd },
			);
			expect(marked.isError).toBeFalsy();
			const after = await run(makeTool(), { mode: "delta" }, cwd);
			expect(String(after.content[0].text)).not.toContain(
				"Unlisted dependency lodash",
			);
			// Everything filtered → the empty-delta early return.
			expect(after.details).toMatchObject({
				mode: "delta",
				carriedOverFiles: 0,
			});
		} finally {
			removeTempDirSync(cwd);
			resetProjectLensConfigCache();
		}
	});

	it("a file edited after its diagnostics were observed falls back to weak-only (stale-content edge)", async () => {
		// Strict-FP marks are content-bound: when the cached findings describe a
		// superseded revision (mtime moved past the newest observedAt), deriving
		// strict anchors from the NEW content could drop a different occurrence
		// that merely shares the line number and text. The seam defers the strict
		// mark to the next real dispatch instead of applying it here.
		const filePath = path.join(ddTmp, "stale-fp.ts");
		fs.writeFileSync(filePath, "const target = bad();\n");
		mockSummaries.push({
			filePath,
			blocking: 0,
			errors: 0,
			warnings: 1,
			advisories: 0,
			hasFinalSnapshot: true,
			diagnostics: [
				{
					severity: "warning",
					message: "bad call",
					line: 1,
					rule: "no-bad",
					tool: "eslint",
					observedAt: Date.now() - 60_000,
				},
			],
		});
		// Edit AFTER observation: the cached finding is stale relative to disk.
		fs.utimesSync(filePath, new Date(), new Date());
		await runMark({
			filePath,
			line: 1,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "false-positive",
		});
		const result = await run(makeTool(), { mode: "all" }, ddTmp);
		expect(String(result.content[0].text)).toContain("bad call");
	});

	it("mode=full filtering is unaffected — its own content-based pass still runs", async () => {
		// A defer mark also drops in mode=full (applyDispositions there), so the
		// cache-only weak filter added for delta/all doesn't regress full.
		const filePath = path.join(ddTmp, "c.ts");
		fs.writeFileSync(filePath, "const target = bad();\n");
		mockSummaries.push({
			filePath,
			blocking: 0,
			errors: 0,
			warnings: 1,
			advisories: 0,
			hasFinalSnapshot: true,
			diagnostics: [
				{
					severity: "warning",
					message: "bad call",
					line: 1,
					rule: "no-bad",
					tool: "eslint",
				},
			],
		});
		await runMark({
			filePath,
			line: 1,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "defer",
		});
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]),
		};
		const after = await run(makeTool({}, lspService), { mode: "full" }, ddTmp);
		expect(String(after.content[0].text)).not.toContain("bad call");
	});
});

// ── #1777 severity tiers ──────────────────────────────────────────────────────

// #1777 fix-round F1: `summarizeDiagnostics` tallied `error` and `warning`
// only, the same shape `clients/widget-state.ts` carried. Once the dispatch
// path stopped collapsing hint and info into warning, a hint-only file scored
// 0/0/0 here, the `withIssues` filter dropped it, and mode=full rendered
// "No issues across 1 file ✓" while its own `details` still carried the
// diagnostic. mode=all reads widget-state's tally and disagreed.
describe("lens_diagnostics counts hint-tier findings (#1777)", () => {
	it("mode=full does not report a hint-only file as clean, and mode=all agrees", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/hinted.ts",
					count: 1,
					diagnostics: [
						{
							// LSP severity 4 is `hint` — what the ast-grep auxiliary
							// server emits for a hint-tier rule.
							severity: 4,
							message: "prefer a narrower type",
							range: {
								start: { line: 1, character: 0 },
								end: { line: 1, character: 5 },
							},
							source: "ast-grep",
							code: "no-any-type",
						},
					],
				},
			]),
		};
		const full = await run(makeTool({}, lspService), { mode: "full" });
		const fullText = String(full.content[0].text);

		expect(fullText).not.toMatch(/No .*issues across/);
		expect(fullText).toContain("hinted.ts");
		// #6680: the hint is summarized by rule, not rendered inline, and the
		// file still does not read clean.
		expect(fullText).toContain("ast-grep:no-any-type [hint] ×1");
		expect(fullText).not.toContain("prefer a narrower type");

		// mode=all reads widget-state's own tally. Build its summary from the REAL
		// widget-state module (this suite mocks it) so the two modes are compared
		// against ONE tally implementation rather than a hand-written stand-in.
		const widget = await vi.importActual<
			typeof import("../../clients/widget-state.js")
		>("../../clients/widget-state.js");
		widget.clearWidgetState();
		widget.recordDiagnostics("/proj/src/hinted.ts", [
			{
				severity: "hint",
				semantic: "warning",
				message: "prefer a narrower type",
				line: 2,
				tool: "ast-grep",
			},
		]);
		mockSummaries.push(...widget.getFileDiagnosticSummaries());

		const all = await run(makeTool({}, lspService), { mode: "all" });
		const allText = String(all.content[0].text);
		expect(allText).not.toMatch(/No .*issues across/);
		expect(allText).toContain("hinted.ts");
	});

	// The tally widens, the `severity: "error"` filter does not: a hint is still
	// not an error. Guards against over-widening `withIssues` into "everything
	// counts".
	it("keeps a hint-only file out of the severity=error view", async () => {
		const lspService = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue([
				{
					filePath: "/proj/src/hinted.ts",
					count: 1,
					diagnostics: [
						{
							severity: 4,
							message: "prefer a narrower type",
							range: {
								start: { line: 1, character: 0 },
								end: { line: 1, character: 5 },
							},
							source: "ast-grep",
							code: "no-any-type",
						},
					],
				},
			]),
		};
		const result = await run(makeTool({}, lspService), {
			mode: "full",
			severity: "error",
		});
		expect(String(result.content[0].text)).toContain("No error issues across");
	});
});

/**
 * #2504 review round 5 (F3) — the MULTI-STAMP arm of applyDeltaFreshnessGate.
 *
 * Round 4 taught the gate to age each entry by its own `generatedAt`, because
 * a merged actionable-warnings report can carry entries observed minutes
 * apart. That ~35-line branch shipped with NO test: reverting it to a single
 * report-level stamp left the whole suite green. This is the case that fails
 * under that revert.
 *
 * Both files were last written FIVE minutes ago. The report-level stamp, and
 * the newer entry's, are one minute old — so the newer half is live. The
 * older entry was observed TEN minutes ago, before the edit, so its cited line
 * cannot be trusted and it must be demoted. Judged against the report-level
 * stamp alone, both would read live and the older half's stale line number
 * would be served to the model as current.
 */
describe("lens_diagnostics mode=delta — per-entry freshness on a merged report (#2504 r5 F3)", () => {
	it("demotes the entry observed before the edit and keeps the one observed after", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-2504-r5-merged-"),
		);
		try {
			const olderFile = path.join(cwd, "src", "older.ts");
			const newerFile = path.join(cwd, "src", "newer.ts");
			fs.mkdirSync(path.dirname(olderFile), { recursive: true });
			fs.writeFileSync(olderFile, "export const a = 1;\n");
			fs.writeFileSync(newerFile, "export const b = 2;\n");
			const editedAt = new Date(Date.now() - 5 * 60_000);
			fs.utimesSync(olderFile, editedAt, editedAt);
			fs.utimesSync(newerFile, editedAt, editedAt);

			const reportStamp = new Date(Date.now() - 60_000).toISOString();
			const tool = makeTool({
				"actionable-warnings": {
					// The report-level stamp is the NEWER half's; it is only the
					// fallback for an entry that carries none of its own.
					generatedAt: reportStamp,
					files: [
						{
							filePath: olderFile,
							displayPath: "src/older.ts",
							generatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
							warnings: [
								{
									line: 11,
									rule: "r-old",
									tool: "typescript",
									message: "observed before the edit",
								},
							],
						},
						{
							filePath: newerFile,
							displayPath: "src/newer.ts",
							generatedAt: reportStamp,
							warnings: [
								{
									line: 22,
									rule: "r-new",
									tool: "typescript",
									message: "observed after the edit",
								},
							],
						},
					],
					summary: { warnings: 2 },
				},
			});

			const result = await run(tool, { mode: "delta" }, cwd);
			const rows = String(result.content[0].text).split("\n");
			const oldRow = rows.find((line) =>
				line.includes("observed before the edit"),
			);
			const newRow = rows.find((line) =>
				line.includes("observed after the edit"),
			);
			expect(oldRow).toBeDefined();
			expect(newRow).toBeDefined();
			// Demoted: it loses its coordinate, keeps its rule and message.
			expect(oldRow).toContain("stale — re-run to confirm");
			expect(oldRow).not.toContain("L11");
			expect(oldRow).toContain("r-old");
			// Untouched: the newer observation postdates the edit.
			expect(newRow).toContain("L22");
			expect(newRow).not.toContain("stale");
			// Both files still present — the older half is demoted, not dropped.
			expect(rows.some((line) => line.includes("older.ts"))).toBe(true);
			expect(rows.some((line) => line.includes("newer.ts"))).toBe(true);
		} finally {
			removeTempDirSync(cwd);
		}
	});
});

/**
 * #4577 R2-2: `scope=workspace` with no explicit `path`/`paths` injects the
 * session cwd as the scan target (`tools/lens-diagnostics.ts`). That path is
 * pi-lens's own — it came from `ctx.cwd`, already absolute — so the probe must
 * not put it through the host-argument stages again. The unicode-space fold
 * rewrote a cwd holding U+00A0 into its U+0020 sibling and the whole workspace
 * scan failed with `Path not found`: a caller that asked for the workspace got
 * no scan at all. Nothing about this class is model-typed, so the fix states
 * the provenance at the injection point.
 */
describe("lens_diagnostics injected workspace default (#4577 R2-2)", () => {
	it("scans a cwd holding a host-unicode space instead of a folded sibling", async () => {
		const parent = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-diag-ws-nbsp-")),
		);
		const cwd = path.join(parent, "proj\u00A0x");
		fs.mkdirSync(cwd);
		const file = path.join(cwd, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		// `touchFile` answers nothing, so the batch collector falls through to
		// `getDiagnostics`; the file it names proves which directory was scanned.
		const getDiagnostics = vi.fn(async (_filePath: string) => []);
		const service = makeLspServiceDouble({
			touchFile: vi.fn(async (_filePath: string) => undefined),
			getDiagnostics,
		});
		try {
			const tool = makeTool({}, service);
			const result = (await run(
				tool,
				{ source: "lsp", scope: "workspace" },
				cwd,
			)) as { isError?: boolean };
			// Pre-fix: isError true, text `Path not found: …/proj x`.
			expect(result.isError).toBeFalsy();
			expect(getDiagnostics.mock.calls.map((call) => call[0])).toContain(file);
		} finally {
			removeTempDirSync(parent);
		}
	});
});

/**
 * #4577 M2: the scalar `path` argument is a host-supplied tool path, so it
 * resolves through the shared host resolver. A bare `path.resolve(cwd, path)`
 * turned `~/x` into `<cwd>/~/x`, the tool answered "Path not found" for a file
 * that exists, and the diagnostic never reached the server.
 */
describe("lens_diagnostics scalar path resolution (#4577 M2)", () => {
	it("resolves a ~ path to $HOME, not under the session cwd", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diag-scalar-tilde-"),
		);
		const { home, restore } = pinFixtureHome("diag-scalar-tilde");
		const realFile = path.join(home, "proj", "tilde.ts");
		fs.mkdirSync(path.dirname(realFile), { recursive: true });
		fs.writeFileSync(realFile, "export const a = 1;\n");
		// No `touchFile` answer, so the route falls through to `getDiagnostics`;
		// the path the tool touched is what proves which file it resolved.
		const touchFile = vi.fn(async (_filePath: string) => undefined);
		const getDiagnostics = vi.fn(async (_filePath: string) => []);
		const service = makeLspServiceDouble({ touchFile, getDiagnostics });
		try {
			expect(os.homedir()).toBe(home);
			const tool = makeTool({}, service);
			const result = await run(
				tool,
				{ source: "lsp", path: "~/proj/tilde.ts" },
				cwd,
			);
			expect((result as { isError?: boolean }).isError).toBeFalsy();
			// The server was asked about the expanded file — the pre-fix spelling
			// named `<cwd>/~/proj/tilde.ts`, which does not exist.
			expect(touchFile.mock.calls[0]?.[0]).toBe(toPosix(realFile));
			expect(getDiagnostics.mock.calls[0]?.[0]).toBe(toPosix(realFile));
		} finally {
			restore();
			removeTempDirSync(cwd);
		}
	});

	// The batch route resolves its entries through `expandPathsToFiles`, a
	// second site with the same bare join — and the one the scalar case above
	// does NOT reach (mode=full filters through `resolvePathsScope` instead).
	it("resolves a ~ entry of the batch paths argument to $HOME", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diag-batch-tilde-"),
		);
		const { home, restore } = pinFixtureHome("diag-batch-tilde");
		const realFile = path.join(home, "proj", "tilde.ts");
		fs.mkdirSync(path.dirname(realFile), { recursive: true });
		fs.writeFileSync(realFile, "export const a = 1;\n");
		// No `touchFile` answer, so the route falls through to `getDiagnostics`;
		// the path the tool touched is what proves which file it resolved.
		const touchFile = vi.fn(async (_filePath: string) => undefined);
		const getDiagnostics = vi.fn(async (_filePath: string) => []);
		const service = makeLspServiceDouble({ touchFile, getDiagnostics });
		try {
			expect(os.homedir()).toBe(home);
			const tool = makeTool({}, service);
			const result = await run(
				tool,
				{ source: "lsp", paths: ["~/proj/tilde.ts"] },
				cwd,
			);
			expect((result as { isError?: boolean }).isError).toBeFalsy();
			expect(
				[...touchFile.mock.calls, ...getDiagnostics.mock.calls].map(
					(call) => call[0],
				),
			).toContain(toPosix(realFile));
		} finally {
			restore();
			removeTempDirSync(cwd);
		}
	});
});

/**
 * #4689 item 3, batch 4: mode=full's merge pairs a `Set` of files the sweep
 * is authoritative for (and a `Set` of files it could not reconcile) with the
 * widget store's summaries, which are keyed by whatever spelling the writer
 * used. The sweep names a file by its path identity, the widget store by the
 * session's spelling, so one file reached through a link read as two.
 */
describe("lens_diagnostics mode=full keys one file once across link spellings (#4689)", () => {
	const staleBlocker: Diag = {
		severity: "error",
		semantic: "blocking",
		message: "stale mid-edit state",
		line: 1,
		col: 1,
		rule: "ts:2393",
		tool: "lsp",
	};
	let base: string;
	let fx: ReturnType<typeof createPathIdentityFixture>;

	beforeEach(() => {
		base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-full-identity-"));
		fx = createPathIdentityFixture(base);
	});
	afterEach(() => removeTempDirSync(base));

	function fullTool(results: unknown[]) {
		return createLensDiagnosticsTool(
			makeCacheManager() as any,
			() => fx.repo,
			() =>
				({
					runWorkspaceDiagnostics: vi.fn().mockResolvedValue(results),
				}) as any,
		);
	}

	const lspRow = (message: string) => ({
		severity: 1,
		message,
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		},
		source: "ts",
		code: 2393,
	});

	// RECURRENCE GUARDED: a clean authoritative sweep named the file by its real
	// path while the widget summary was stored under the link spelling, so
	// `authoritativeLspFiles.has(path.resolve(summary.filePath))` missed and the
	// stale mid-edit blocker rendered forever beside a clean sweep (#1993 again).
	it("a clean sweep of the real path retires a blocker stored under the link", async (ctx) => {
		if (fx.skipReason) return ctx.skip(fx.skipReason);
		mockSummaries.push(
			sum(
				fx.fileLink,
				{ blocking: 1, errors: 1 },
				{ diagnostics: [staleBlocker] },
			),
		);
		_setRecentPhasesForTest([]);
		const result = await run(
			fullTool([{ filePath: fx.realFile, diagnostics: [], count: 0 }]),
			{ mode: "full" },
			fx.repo,
		);
		expect(String(result.content[0].text)).not.toContain(
			"stale mid-edit state",
		);
		expect(
			(result.details as { totalBlocking?: number }).totalBlocking ?? 0,
		).toBe(0);
		// The retirement is counted by the same identity, so it stays observable.
		expect(getRecentLoggedPhases().map((entry) => entry.phase)).toContain(
			"lsp_authoritative_widget_retire",
		);
	});

	// RECURRENCE GUARDED: the same split read the other way, a sweep that names
	// the link and a widget summary stored under the real path.
	it("a clean sweep of the link retires a blocker stored under the real path", async (ctx) => {
		if (fx.skipReason) return ctx.skip(fx.skipReason);
		mockSummaries.push(
			sum(
				fx.realFile,
				{ blocking: 1, errors: 1 },
				{ diagnostics: [staleBlocker] },
			),
		);
		const result = await run(
			fullTool([{ filePath: fx.fileLink, diagnostics: [], count: 0 }]),
			{ mode: "full" },
			fx.repo,
		);
		expect(String(result.content[0].text)).not.toContain(
			"stale mid-edit state",
		);
	});

	// RECURRENCE GUARDED: a result the store rejected joined `unreconciledFiles`
	// under one spelling and the retained summary was looked up under another,
	// so the retained finding rendered as live instead of stale-marked.
	it("marks a retained link-spelled finding stale when the real path's result was not reconciled", async (ctx) => {
		if (fx.skipReason) return ctx.skip(fx.skipReason);
		reconcileScanDiagnosticsMock.mockReturnValue(false);
		mockSummaries.push(
			sum(
				fx.fileLink,
				{ blocking: 1, errors: 1 },
				{ diagnostics: [{ ...staleBlocker, message: "retained blocker" }] },
			),
		);
		const result = await run(
			fullTool([{ filePath: fx.realFile, diagnostics: [], count: 0 }]),
			{ mode: "full" },
			fx.repo,
		);
		const text = String(result.content[0].text);
		expect(text).toContain("retained blocker");
		expect(text).toContain(STALE_LINE_MARKER);
	});

	// RECURRENCE GUARDED: the dedup key and the per-file grouping took the
	// session's spelling, so a partially covered sweep of the real path added
	// the row the widget already held under the link, in a second file group.
	// #6085: the stored row and the sweep's copy carry ONE message, so they are
	// one finding of one lane; a lane's second message at a place is another
	// finding (the finding identity table), so a reworded copy would list twice.
	it("renders one row in one group for a finding held under the link and swept under the real path", async (ctx) => {
		if (fx.skipReason) return ctx.skip(fx.skipReason);
		mockSummaries.push(
			sum(
				fx.fileLink,
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [{ ...staleBlocker, message: "held under the link" }],
				},
			),
		);
		const result = await run(
			fullTool([
				{
					filePath: fx.realFile,
					diagnostics: [lspRow("held under the link")],
					count: 1,
					unconfirmedServerIds: ["other-server"],
				},
			]),
			{ mode: "full" },
			fx.repo,
		);
		const text = String(result.content[0].text);
		expect(
			text.split("\n").filter((line) => line.includes("held under the link")),
		).toHaveLength(1);
		expect(result.details).toMatchObject({ totalBlocking: 1 });
		const headers = text
			.split("\n")
			.filter(
				(line) => /(real|link)\.ts\b/.test(line) && !line.startsWith(" "),
			);
		expect(headers, text).toHaveLength(1);
	});

	// RECURRENCE GUARDED: keying the merge by identity must not turn two stored
	// summaries of one file (a writer that missed an entry point) into an
	// overwrite that drops the first one's rows; before #4689 they rendered as
	// two groups, after a naive identity key as one group missing a row.
	it("folds a link-spelled and a real-spelled stored summary into one group without losing a row", async (ctx) => {
		if (fx.skipReason) return ctx.skip(fx.skipReason);
		mockSummaries.push(
			sum(
				fx.fileLink,
				{ blocking: 1, errors: 1 },
				{ diagnostics: [{ ...staleBlocker, message: "row under the link" }] },
			),
			sum(
				fx.realFile,
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{
							...staleBlocker,
							line: 1,
							rule: "ts:9999",
							message: "row under the real path",
						},
					],
				},
			),
		);
		const result = await run(fullTool([]), { mode: "full" }, fx.repo);
		const text = String(result.content[0].text);
		expect(text).toContain("row under the link");
		expect(text).toContain("row under the real path");
		const headers = text
			.split("\n")
			.filter(
				(line) => /(real|link)\.ts\b/.test(line) && !line.startsWith(" "),
			);
		expect(headers, text).toHaveLength(1);
		expect(result.details).toMatchObject({ totalBlocking: 2 });
	});

	// RECURRENCE GUARDED: the unreconciled Set filled by the spelling of the
	// sweep's result, read by the identity of the stored summary: a sweep that
	// names the link missed a summary stored under the real path. Both arms
	// that fill the Set (a rejected write and a write that threw) are driven.
	for (const [arm, arrange] of [
		[
			"a rejected write",
			() => reconcileScanDiagnosticsMock.mockReturnValue(false),
		],
		[
			"a write that threw",
			() =>
				reconcileScanDiagnosticsMock.mockImplementation(() => {
					throw new Error("store refused");
				}),
		],
	] as const) {
		it(`marks a retained real-path finding stale when the link's result hit ${arm}`, async (ctx) => {
			if (fx.skipReason) return ctx.skip(fx.skipReason);
			arrange();
			mockSummaries.push(
				sum(
					fx.realFile,
					{ blocking: 1, errors: 1 },
					{ diagnostics: [{ ...staleBlocker, message: "retained blocker" }] },
				),
			);
			const result = await run(
				fullTool([{ filePath: fx.fileLink, diagnostics: [], count: 0 }]),
				{ mode: "full" },
				fx.repo,
			);
			const text = String(result.content[0].text);
			expect(text).toContain("retained blocker");
			expect(text).toContain(STALE_LINE_MARKER);
		});
	}

	// RECURRENCE GUARDED: a row the sweep adds under the link spelling opened a
	// second group beside the widget's group for the same file, because the
	// per-file map was keyed by the sweep's spelling.
	it("adds a swept row under the link to the group the widget holds for the real path", async (ctx) => {
		if (fx.skipReason) return ctx.skip(fx.skipReason);
		mockSummaries.push(
			sum(
				fx.realFile,
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{ ...staleBlocker, message: "held under the real path" },
					],
				},
			),
		);
		const result = await run(
			fullTool([
				{
					filePath: fx.fileLink,
					diagnostics: [{ ...lspRow("swept under the link"), code: 9999 }],
					count: 1,
					unconfirmedServerIds: ["other-server"],
				},
			]),
			{ mode: "full" },
			fx.repo,
		);
		const text = String(result.content[0].text);
		expect(text).toContain("held under the real path");
		expect(text).toContain("swept under the link");
		const headers = text
			.split("\n")
			.filter(
				(line) => /(real|link)\.ts\b/.test(line) && !line.startsWith(" "),
			);
		expect(headers, text).toHaveLength(1);
	});

	// RECURRENCE GUARDED: the dedup key took the sweep's spelling while the
	// stored row's key was recorded under the identity, so the same finding
	// swept under the link rendered twice beside the widget's row.
	// #6085: one message on both sides, as above.
	it("renders one row for a finding held under the real path and swept under the link", async (ctx) => {
		if (fx.skipReason) return ctx.skip(fx.skipReason);
		mockSummaries.push(
			sum(
				fx.realFile,
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{ ...staleBlocker, message: "held under the real path" },
					],
				},
			),
		);
		const result = await run(
			fullTool([
				{
					filePath: fx.fileLink,
					diagnostics: [lspRow("held under the real path")],
					count: 1,
					unconfirmedServerIds: ["other-server"],
				},
			]),
			{ mode: "full" },
			fx.repo,
		);
		const text = String(result.content[0].text);
		expect(
			text
				.split("\n")
				.filter((line) => line.includes("held under the real path")),
		).toHaveLength(1);
		expect(result.details).toMatchObject({ totalBlocking: 1 });
	});

	// RECURRENCE GUARDED: folding two stored summaries of one file kept the
	// first one's `hasFinalSnapshot`, so a final link summary swallowed a
	// non-final real-path summary and the group lost its `(pending)` marker.
	it("keeps the pending marker when a non-final summary folds into a final one", async (ctx) => {
		if (fx.skipReason) return ctx.skip(fx.skipReason);
		mockSummaries.push(
			sum(
				fx.fileLink,
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{ ...staleBlocker, message: "final row under the link" },
					],
				},
			),
			sum(
				fx.realFile,
				{ blocking: 1, errors: 1 },
				{
					hasFinalSnapshot: false,
					diagnostics: [
						{
							...staleBlocker,
							rule: "ts:9999",
							message: "pending row under the real path",
						},
					],
				},
			),
		);
		const result = await run(fullTool([]), { mode: "full" }, fx.repo);
		const text = String(result.content[0].text);
		expect(text).toContain("pending row under the real path");
		expect(text).toContain("(pending)");
	});
});

describe("lens_diagnostics severity validation (#5138 D9)", () => {
	it("refuses an unknown severity before rendering session findings", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lens-sev-"));
		try {
			const tool = createLensDiagnosticsTool({} as never, () => tmpDir);
			const result = (await tool.execute(
				"lens-bad-severity",
				{ source: "session", severity: "Warning" },
				undefined,
				null,
				{ cwd: tmpDir },
			)) as { isError?: boolean; content: { text?: string }[] };
			expect(result.isError).toBe(true);
			const text = String(result.content[0]?.text);
			expect(text).toContain('Unknown severity "Warning"');
			expect(text).toContain("error, warning, information, hint, all");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});
});

// #6098 round 3 (review F3c): the full-sweep answer's text, as the agent
// reads it, for a warm-up whose touch stated `eitherTrust` (a refused
// project-code primary beside an admitted one that failed for another
// reason). Real service and real renderer; only the servers are test
// doubles, so the reason is the sweep's own derivation.
describe("lens_diagnostics mode=full names a mixed trust refusal (#6098)", () => {
	it(
		"renders the mixed sentence for a refused-beside-failing sweep",
		{ timeout: 60_000 },
		async () => {
			const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-mixed-"));
			const file = path.join(base, "main.py");
			fs.writeFileSync(file, "x = 1\n");
			const trust = await import("../../clients/project-trust.js");
			const lspConfig = await import("../../clients/lsp/config.js");
			const { LSPService } = await import("../../clients/lsp/index.js");
			const refusedSpawn = vi.fn(async () => undefined);
			const admittedSpawn = vi.fn(async () => undefined);
			const servers: import("../../clients/lsp/server.js").LSPServerInfo[] = [
				{
					id: "python",
					name: "Python",
					extensions: [".py"],
					idleEviction: "resident",
					role: "language",
					root: async () => base,
					spawn: refusedSpawn,
				},
				{
					id: "pyright",
					name: "Pyright",
					extensions: [".py"],
					idleEviction: "resident",
					role: "language",
					trustAllowed: true,
					root: async () => base,
					spawn: admittedSpawn,
				},
			];
			lspConfig._setServersForFileForTests(() => servers);
			trust.setProjectTrustState("untrusted");
			const service = new LSPService();
			try {
				const tool = makeTool({}, service);
				const result = await run(tool, { mode: "full", paths: [file] }, base);
				const text = String(result.content[0].text);
				expect(text).toContain(
					"no primary language server answered (it was refused because the project is not trusted, could not be started, was still starting, or is disabled in config by lsp.disabledServers or lsp.servers.<id>.enabled)",
				);
				expect(refusedSpawn).not.toHaveBeenCalled();
				expect(admittedSpawn).toHaveBeenCalledTimes(1);
			} finally {
				await service.shutdown();
				lspConfig._setServersForFileForTests(undefined);
				trust.resetProjectTrust();
				removeTempDirSync(base);
			}
		},
	);
});

describe("lens_diagnostics auxiliary presentation (#6680)", () => {
	it("mode=all summarizes auxiliary rows by rule without double-prefixing, and keeps primary rows inline", async () => {
		mockSummaries.push(
			sum(
				"/proj/src/a.ts",
				{ warnings: 2 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "avoid console",
							line: 3,
							rule: "ast-grep:no-alert",
							tool: "ast-grep",
						},
						{
							severity: "warning",
							message: "unused var",
							line: 5,
							rule: "no-unused-vars",
							tool: "eslint",
						},
					],
				},
			),
		);
		_setRecentPhasesForTest([]);
		const result = await run(makeTool(), { mode: "all" });
		const text = String(result.content[0].text);
		expect(text).toContain("unused var");
		expect(text).not.toContain("avoid console");
		expect(text).toContain("ast-grep:no-alert [warning] ×1");
		expect(text).not.toContain("ast-grep:ast-grep:");
		expect(result.details).toMatchObject({
			auxiliaryMode: "summary",
			auxiliaryShownCount: 0,
			auxiliaryOmittedCount: 1,
			clean: false,
		});
		const evidence = getRecentLoggedPhases().find(
			(entry) => entry.phase === "lens_diagnostics_session_evidence",
		);
		expect(evidence?.metadata?.auxiliaryMode).toBe("summary");
		expect(evidence?.metadata?.auxiliaryOmittedCount).toBe(1);
		expect(evidence?.metadata?.ruleFilteredOutCount).toBe(0);
	});

	it("renderResult never renders clean over summarized hints", async () => {
		mockSummaries.push(
			sum(
				"/proj/src/hinted.ts",
				{ advisories: 1 },
				{
					diagnostics: [
						{
							severity: "hint",
							semantic: "warning",
							message: "prefer a narrower type",
							line: 2,
							rule: "ast-grep:no-any-type",
							tool: "ast-grep",
						},
					],
				},
			),
		);
		const tool = makeTool();
		const result = await run(tool, { mode: "all" });
		// The internal verdict counts the pre-mode tally (hint-only: no
		// blocking/error/warning), so details.clean is true...
		expect(result.details).toMatchObject({
			clean: true,
			auxiliaryOmittedCount: 1,
		});
		const rendered = (
			tool.renderResult!(result, { expanded: false }, {} as Theme, {
				args: { mode: "all" },
			}) as any
		)
			.render(220)
			.join("\n");
		// ...but the rendered line must not claim clean over the omitted hint.
		expect(rendered).not.toContain("clean");
		expect(rendered).toContain("unconfirmed");
		expect(rendered).toContain("1 auxiliary omitted");
	});

	it("mode=all feeds pre-filter counts to cleanVerdict: excluding the only error is not clean", async () => {
		mockSummaries.push(
			sum(
				"/proj/src/a.ts",
				{ blocking: 1, errors: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "type error",
							line: 1,
							rule: "eslint:e-rule",
							tool: "eslint",
						},
					],
				},
			),
		);
		const result = await run(makeTool(), {
			mode: "all",
			excludeRules: ["eslint:e-rule"],
		});
		const text = String(result.content[0].text);
		expect(result.details).toMatchObject({ clean: false });
		expect(result.details).toMatchObject({ ruleFilteredOutCount: 1 });
		expect(text).toContain(
			"No diagnostics matched the active rule filters (1 finding excluded by includeRules/excludeRules)",
		);
	});

	it("mode=delta lists a new auxiliary warning with its file and line", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/doc.md",
						warnings: [
							{
								line: 7,
								rule: "MD032",
								tool: "markdownlint",
								severity: "warning",
								message: "lists should be surrounded by blank lines",
							},
						],
					},
				],
				summary: { warnings: 1 },
			},
		});
		const result = await run(tool, { mode: "delta" });
		const text = String(result.content[0].text);
		expect(text).toContain("doc.md");
		expect(text).toContain("L7");
		expect(text).toContain("MD032");
		expect(text).toContain("lists should be surrounded by blank lines");
		expect(text).not.toContain("markdownlint:MD032 [warning]");
		expect(result.details).toMatchObject({
			mode: "delta",
			actionableWarnings: 1,
			auxiliaryMode: "summary",
		});
	});

	it("mode=delta lists auxiliary warnings with file and line and keeps pre-plan counts", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [
							{
								line: 10,
								rule: "runner-rule",
								tool: "tree-sitter",
								severity: "warning",
								message: "tree sitter finding",
							},
							{
								line: 12,
								rule: "no-unused-vars",
								tool: "eslint",
								severity: "warning",
								message: "x is unused",
							},
						],
					},
				],
				summary: { warnings: 2 },
			},
		});
		const result = await run(tool, { mode: "delta" });
		const text = String(result.content[0].text);
		expect(text).toContain("x is unused");
		expect(text).toContain("tree sitter finding");
		expect(text).toContain("foo.ts");
		expect(text).toContain("L10");
		expect(text).not.toContain("tree-sitter:runner-rule [warning]");
		expect(result.details).toMatchObject({
			mode: "delta",
			actionableWarnings: 2,
			auxiliaryMode: "summary",
			auxiliaryOmittedCount: 0,
		});
	});

	it("mode=delta with only a new auxiliary warning lists it and does not claim the delta is empty", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [
							{
								line: 10,
								rule: "runner-rule",
								tool: "tree-sitter",
								severity: "warning",
								message: "tree sitter finding",
							},
						],
					},
				],
				summary: { warnings: 1 },
			},
		});
		const result = await run(tool, { mode: "delta" });
		const text = String(result.content[0].text);
		expect(text).not.toContain("No new findings in the current turn delta.");
		expect(text).toContain("foo.ts");
		expect(text).toContain("L10");
		expect(text).toContain("tree sitter finding");
		expect(result.details).toMatchObject({ actionableWarnings: 1 });
	});

	// The summarized/empty delta branch disclosed only
	// the all-filtered case; a partial exclusion beside a summarized row
	// vanished from the text while details carried the count.
	it("mode=delta discloses a partial rule exclusion beside the listed warning", async () => {
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [
							{
								line: 10,
								rule: "runner-rule",
								tool: "tree-sitter",
								severity: "warning",
								message: "tree sitter finding",
							},
							{
								line: 12,
								rule: "excluded-rule",
								tool: "ast-grep",
								severity: "warning",
								message: "excluded finding",
							},
						],
					},
				],
				summary: { warnings: 2 },
			},
		});
		const result = await run(tool, {
			mode: "delta",
			excludeRules: ["ast-grep:excluded-rule"],
		});
		const text = String(result.content[0].text);
		expect(text).toContain("tree sitter finding");
		expect(text).toContain("L10");
		expect(text).not.toContain("excluded finding");
		expect(text).toContain(
			"1 finding excluded by the active rule filters (includeRules/excludeRules); 1 matched.",
		);
		expect(text).not.toContain(
			"No diagnostics matched the active rule filters",
		);
		expect(result.details).toMatchObject({ ruleFilteredOutCount: 1 });
	});

	it("mode=delta keeps the file header and scanned-age label for a stale file with a listed auxiliary warning", async () => {
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6691-delta-stale-"),
		);
		try {
			const aPath = path.join(cwd, "src", "a.ts");
			fs.mkdirSync(path.dirname(aPath), { recursive: true });
			fs.writeFileSync(aPath, "const a = 1;\n");
			const editedAtSec = (Date.now() - 5 * 60_000) / 1000;
			fs.utimesSync(aPath, editedAtSec, editedAtSec);
			const observedAt = new Date(Date.now() - 10 * 60_000).toISOString();
			const tool = makeTool({
				"actionable-warnings": {
					files: [
						{
							filePath: aPath,
							warnings: [
								{
									line: 1,
									rule: "runner-rule",
									tool: "tree-sitter",
									severity: "warning",
									message: "stale tree sitter finding",
								},
							],
						},
					],
					generatedAt: observedAt,
					summary: { warnings: 1 },
				},
			});
			const result = await run(tool, { mode: "delta" }, cwd);
			const text = String(result.content[0].text);
			expect(text.replace(/\\/g, "/")).toContain("src/a.ts");
			expect(text).toContain("(scanned");
			expect(text).not.toContain("No new findings in the current turn delta.");
			expect(text).toContain("stale tree sitter finding");
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("mode=all discloses a partial rule exclusion beside the surviving findings", async () => {
		mockSummaries.push(
			sum(
				"/proj/src/a.ts",
				{ blocking: 1, errors: 1, warnings: 1 },
				{
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "type error",
							line: 1,
							rule: "eslint:e-rule",
							tool: "eslint",
						},
						{
							severity: "warning",
							message: "aux warning",
							line: 2,
							rule: "ast-grep:w-rule",
							tool: "ast-grep",
						},
					],
				},
			),
		);
		const result = await run(makeTool(), {
			mode: "all",
			excludeRules: ["ast-grep:*"],
		});
		const text = String(result.content[0].text);
		expect(text).toContain("type error");
		expect(text).toContain("1 finding excluded by the active rule filters");
		expect(text).not.toContain(
			"No diagnostics matched the active rule filters",
		);
		expect(result.details).toMatchObject({ ruleFilteredOutCount: 1 });
	});

	it("mode=all prioritizes a later file's primary warning over an early file's auxiliary rows at the char cut", async () => {
		const pad = "y".repeat(300);
		const auxRow = (i: number) => ({
			severity: "warning",
			message: `aux early ${i} ${pad}`,
			line: i + 1,
			rule: "ast-grep:w-rule",
			tool: "ast-grep",
		});
		mockSummaries.push(
			sum(
				"/proj/src/early.ts",
				{ warnings: 80 },
				{
					diagnostics: Array.from({ length: 80 }, (_, i) => auxRow(i)),
				},
			),
			sum(
				"/proj/src/late.ts",
				{ warnings: 1 },
				{
					diagnostics: [
						{
							severity: "warning",
							message: "LATE PRIMARY WARNING",
							line: 1,
							rule: "no-unused-vars",
							tool: "eslint",
						},
					],
				},
			),
		);
		const result = await run(makeTool(), { mode: "all", auxiliary: "full" });
		const text = String(result.content[0].text);
		expect(text.length).toBeLessThanOrEqual(16_000);
		expect(text).toContain("LATE PRIMARY WARNING");
	});

	it("mode=delta prioritizes a later file's primary warning over an early file's auxiliary rows at the char cut", async () => {
		const pad = "y".repeat(200);
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/early.ts",
						warnings: Array.from({ length: 100 }, (_, i) => ({
							line: i + 1,
							rule: "runner-rule",
							tool: "tree-sitter",
							severity: "warning",
							message: `aux early ${i} ${pad}`,
						})),
					},
					{
						filePath: "/proj/src/late.ts",
						warnings: [
							{
								line: 1,
								rule: "no-unused-vars",
								tool: "eslint",
								severity: "warning",
								message: "LATE DELTA PRIMARY",
							},
						],
					},
				],
				summary: { warnings: 101 },
			},
		});
		const result = await run(tool, { mode: "delta", auxiliary: "full" });
		const text = String(result.content[0].text);
		expect(text.length).toBeLessThanOrEqual(16_000);
		expect(text).toContain("LATE DELTA PRIMARY");
	});

	it("mode=full fits body plus trailing disclosures inside the shared char budget", async () => {
		const pad = "y".repeat(160);
		const files = Array.from({ length: 30 }, (_, fileIndex) => ({
			filePath: `/proj/src/f${fileIndex}.ts`,
			diagnostics: Array.from({ length: 10 }, (_, rowIndex) => ({
				severity: 1,
				message: `primary error ${fileIndex}-${rowIndex} ${pad}`,
				range: {
					start: { line: rowIndex, character: 0 },
					end: { line: rowIndex, character: 1 },
				},
				source: "ts",
				code: 2322,
			})),
		}));
		const result = await run(
			makeTool(
				{},
				{ runWorkspaceDiagnostics: vi.fn().mockResolvedValue(files) },
			),
			{ mode: "full" },
		);
		const text = String(result.content[0].text);
		expect(text.length).toBeLessThanOrEqual(16_000);
		// The trailing quick-mode disclosure survives the body cut.
		expect(text).toContain("not run this call (quick mode)");
		expect(result.details).toMatchObject({ truncatedByChars: true });
	});

	it("source=lsp forwards the auxiliary params and host, and records the route telemetry", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-fwd-"));
		const file = path.join(cwd, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		const service = makeLspServiceDouble({
			// No touch answer: the row arrives via getDiagnostics below.
			touchFile: vi.fn(async () => undefined),
			getDiagnostics: vi.fn(async () => [
				{
					severity: 2,
					message: "aux warning",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					source: "ast-grep",
					serverId: "ast-grep",
					code: "w-rule",
				},
			]),
		});
		try {
			_setRecentPhasesForTest([]);
			const result = await run(
				makeTool({}, service),
				{ source: "lsp", paths: [file], auxiliary: "none" },
				cwd,
			);
			const text = String(result.content[0].text);
			expect(text).toContain(
				'Auxiliary findings omitted (auxiliary="none"): 1 finding',
			);
			expect(result.details).toMatchObject({
				auxiliaryMode: "none",
				auxiliaryOmittedCount: 1,
			});
			const route = getRecentLoggedPhases().find(
				(entry) => entry.phase === "lens_diagnostics_lsp_route",
			);
			expect(route?.metadata?.auxiliaryMode).toBe("none");
			expect(route?.metadata?.auxiliaryOmittedCount).toBe(1);
			expect(route?.metadata?.truncatedByChars).toBe(false);
		} finally {
			removeTempDirSync(cwd);
		}
	});

	it("refuses invalid auxiliary params fail-closed on the session route", async () => {
		const result = await run(makeTool(), {
			mode: "all",
			auxiliary: "brief",
		});
		expect((result as any).isError).toBe(true);
		expect(String(result.content[0].text)).toContain("summary, full, none");
		const badOffset = await run(makeTool(), {
			mode: "all",
			ruleOffset: -2,
		});
		expect((badOffset as any).isError).toBe(true);
	});

	it("mode=full canonicalizes raw LSP rows to the session rule identity (opengrep:rule-x, ts:2345)", async () => {
		// REAL raw diagnostics driven through the production merge
		// (`lspDiagnosticToWidget` in mergeDiagnosticsWithWidgetSummaries)
		// into formatAllMode's summary/filter — not a synthetic widget row.
		const files = [
			{
				filePath: "/proj/src/a.ts",
				diagnostics: [
					{
						severity: 2,
						message: "opengrep finding",
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 1 },
						},
						source: "Semgrep",
						serverId: "opengrep",
						code: "rule-x",
					},
					{
						severity: 1,
						message: "type error 2345",
						range: {
							start: { line: 1, character: 0 },
							end: { line: 1, character: 1 },
						},
						source: "ts",
						serverId: "typescript",
						code: 2345,
					},
				],
			},
		];
		const service = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue(files),
		};
		const summarized = await run(makeTool({}, service), { mode: "full" });
		const summaryText = String(summarized.content[0].text);
		expect(summaryText).toContain("type error 2345");
		expect(summaryText).toContain("opengrep:rule-x [warning] \u00d71");
		expect(summaryText).not.toContain("opengrep:Semgrep:");
		expect(summaryText).not.toContain("semgrep:rule-x");

		const drilled = await run(makeTool({}, service), {
			mode: "full",
			includeRules: ["opengrep:rule-x"],
		});
		const drilledText = String(drilled.content[0].text);
		expect(drilledText).toContain("opengrep finding");
		expect(drilled.details).toMatchObject({ ruleFilteredOutCount: 1 });

		const primaryOnly = await run(makeTool({}, service), {
			mode: "full",
			includeRules: ["ts:2345"],
		});
		const primaryText = String(primaryOnly.content[0].text);
		expect(primaryText).toContain("type error 2345");
		expect(primaryOnly.details).toMatchObject({
			ruleFilteredOutCount: 1,
		});
	});

	it("mode=full tallies a second language-role server (deno) as primary, not auxiliary (#1488)", async () => {
		const diag = (message: string, serverId: string, source: string) => ({
			severity: 2,
			message,
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
			source,
			serverId,
		});
		const files = [
			{
				filePath: "/proj/src/a.ts",
				diagnostics: [
					diag("ts finding", "typescript", "ts"),
					diag("deno finding", "deno", "deno"),
					diag("ast-grep finding", "ast-grep", "ast-grep"),
				],
			},
		];
		const service = {
			runWorkspaceDiagnostics: vi.fn().mockResolvedValue(files),
		};
		const result = await run(makeTool({}, service), { mode: "full" });
		expect(result.details).toMatchObject({
			lspPrimaryDiagnosticsCount: 2,
			lspAuxiliaryDiagnosticsCount: 1,
		});
		expect(String(result.content[0].text)).toContain(
			"2 primary (language server), 1 auxiliary",
		);
	});

	it("mode=all over the char budget reports shown/omitted counts from the surviving lines", async () => {
		const pad = "z".repeat(600);
		const auxMessages = Array.from(
			{ length: 120 },
			(_, i) => `auxoverflow${i} ${pad}`,
		);
		const primaryMessages = Array.from(
			{ length: 20 },
			(_, i) => `primaryoverflow${i} ${pad}`,
		);
		mockSummaries.push(
			sum(
				"/proj/src/big.ts",
				{ warnings: 140, errors: 20, blocking: 0 },
				{
					diagnostics: [
						...primaryMessages.map((message, i) => ({
							severity: "error" as const,
							message,
							line: i + 1,
							rule: "eslint:e-rule",
							tool: "eslint",
						})),
						...auxMessages.map((message, i) => ({
							severity: "warning" as const,
							message,
							line: 100 + i,
							rule: "ast-grep:a-rule",
							tool: "ast-grep",
						})),
					],
				},
			),
		);
		const result = await run(makeTool(), {
			mode: "all",
			auxiliary: "full",
		});
		const text = String(result.content[0].text);
		expect(text.length).toBeLessThanOrEqual(16_000);
		expect(result.details).toMatchObject({ truncatedByChars: true });
		const shownAux = auxMessages.filter((m) => text.includes(m)).length;
		const shownPrimary = primaryMessages.filter((m) => text.includes(m)).length;
		expect(result.details).toMatchObject({
			auxiliaryShownCount: shownAux,
			auxiliaryOmittedCount: 120 - shownAux,
		});
		// Errors are primary-only here and none were summarized, so the
		// omitted-error total is exactly the primary errors the budget cut.
		expect((result.details as any)?.omittedErrors ?? 0).toBe(20 - shownPrimary);
		expect(text).toContain(`omittedErrors=${20 - shownPrimary}`);
	});

	it("mode=delta over the char budget reports shown/omitted counts from the surviving lines", async () => {
		const pad = "q".repeat(160);
		const auxMessages = Array.from(
			{ length: 100 },
			(_, i) => `deltaaux${i} ${pad}`,
		);
		const primaryMessages = Array.from(
			{ length: 10 },
			(_, i) => `deltaprimary${i} ${pad}`,
		);
		const tool = makeTool({
			"actionable-warnings": {
				files: [
					{
						filePath: "/proj/src/foo.ts",
						warnings: [
							...primaryMessages.map((message, i) => ({
								line: i + 1,
								rule: "runner-rule",
								tool: "eslint",
								severity: "error",
								message,
							})),
							...auxMessages.map((message, i) => ({
								line: 100 + i,
								rule: "runner-rule",
								tool: "tree-sitter",
								severity: "warning",
								message,
							})),
						],
					},
				],
				summary: { warnings: 110 },
			},
		});
		const result = await run(tool, { mode: "delta", auxiliary: "full" });
		const text = String(result.content[0].text);
		expect(text.length).toBeLessThanOrEqual(16_000);
		expect(result.details).toMatchObject({ truncatedByChars: true });
		const shownAux = auxMessages.filter((m) => text.includes(m)).length;
		const shownPrimary = primaryMessages.filter((m) => text.includes(m)).length;
		expect(result.details).toMatchObject({
			auxiliaryShownCount: shownAux,
			auxiliaryOmittedCount: 100 - shownAux,
		});
		expect((result.details as any)?.omittedErrors ?? 0).toBe(10 - shownPrimary);
	});
});

describe("lens_diagnostics over a path that does not exist (#6883)", () => {
	const NOTE = "1 path(s) not found on disk: src/nope.ts";
	const ROWS = {
		diagnostics: [
			{ severity: "warning", message: "w", line: 1, rule: "r", tool: "eslint" },
		],
	};

	it.each(["delta", "all", "full"])(
		"mode=%s is an error when no named path exists and nothing is cached",
		async (mode) => {
			mockSummaries.length = 0;
			const result = (await run(
				makeTool(
					{},
					{ runWorkspaceDiagnostics: vi.fn().mockResolvedValue([]) },
				),
				{ mode, paths: ["src/nope.ts"] },
			)) as { isError?: boolean; content: Array<{ text: string }> };
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toBe(NOTE);
		},
	);

	it.each(["delta", "all"])(
		"mode=%s answers for the paths that exist and names the other",
		async (mode) => {
			mockSummaries.length = 0;
			const result = (await run(makeTool(), {
				mode,
				paths: [import.meta.filename, "src/nope.ts"],
			})) as { isError?: boolean; content: Array<{ text: string }> };
			expect(result.isError).toBeFalsy();
			expect(result.content[0].text).toContain("⚠ Skipped " + NOTE);
		},
	);

	// Each store that can still hold a deleted file's finding keeps the answer.
	it.each([
		[
			"a carried-over finding",
			"delta",
			() => {
				mockSummaries.push(sum("/proj/src/nope.ts", { warnings: 1 }, ROWS));
				return makeTool();
			},
		],
		[
			"a turn warning",
			"delta",
			() =>
				makeTool({
					"actionable-warnings": {
						files: [
							{
								filePath: "/proj/src/nope.ts",
								warnings: [
									{ line: 1, rule: "r", tool: "eslint", message: "x" },
								],
							},
						],
						summary: { warnings: 1 },
					},
				}),
		],
		[
			"a quality warning",
			"delta",
			() =>
				makeTool({
					"code-quality-warnings": {
						files: [
							{
								filePath: "/proj/src/nope.ts",
								warnings: [
									{ line: 1, rule: "r", tool: "eslint", message: "q" },
								],
							},
						],
						summary: { warnings: 1 },
					},
				}),
		],
	] as const)("is no error over %s", async (_label, mode, make) => {
		mockSummaries.length = 0;
		const result = (await run(make() as any, {
			mode,
			paths: ["src/nope.ts"],
		})) as { isError?: boolean; content: Array<{ text: string }> };
		expect(result.isError).toBeFalsy();
		expect(result.content[0].text).toContain("⚠ Skipped " + NOTE);
	});

	it("keeps the cached findings of a deleted file and names it", async () => {
		mockSummaries.length = 0;
		mockSummaries.push(sum("/proj/src/nope.ts", { warnings: 1 }));
		const result = (await run(makeTool(), {
			mode: "all",
			paths: ["src/nope.ts"],
		})) as { isError?: boolean; content: Array<{ text: string }> };
		expect(result.isError).toBeFalsy();
		expect(result.content[0].text).toContain("1 warning");
		expect(result.content[0].text).toContain("⚠ Skipped " + NOTE);
	});
});
