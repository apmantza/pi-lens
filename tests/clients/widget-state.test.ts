import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	_resetStateCacheForTests,
	markDisposition,
} from "../../clients/diagnostic-dispositions.js";
import {
	IN_FLIGHT_REASON,
	noPrimaryCheckerReason,
} from "../../clients/dispatch/types.js";
import {
	__testing,
	advanceWidgetTurn,
	clearWidgetChangeCallback,
	clearWidgetState,
	drainRenderedDependencyDriftFilePaths,
	exportWidgetState,
	getFailedLspServerIds,
	getFileDiagnostics,
	getFileDiagnosticSummaries,
	getSessionLanguages,
	getWidgetSummary,
	importWidgetState,
	widgetAnswerOf,
	incrementWidgetDependencyDriftDelivery,
	isBlocking,
	markWidgetFileBlockersStale,
	reconcileCascadeNeighborLspErrors,
	reconcileCorrelatedScanDiagnostics,
	reconcileScanDiagnostics,
	reconcileStaleWidgetDependencyBlockers,
	reconcileStaleWidgetFiles,
	recordDiagnostics,
	recordFormatter,
	recordLsp,
	retireWidgetDependencyDriftBlockers,
	scheduleStaleReconcile,
	STALE_RECONCILE_DEBOUNCE_MS,
	recordRunner,
	renderWidget,
	setRenderCallback,
	setSessionLanguages,
	setWidgetChangeCallback,
	WIDGET_CLEAR_HIDE_DELAY_MS,
	WIDGET_STATE_VERSION,
} from "../../clients/widget-state.js";
import { beginScope } from "../../clients/session-scope.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { setupTestEnvironment } from "./test-utils.js";

const e = String.fromCharCode(27);
const theme = {
	fg: (_color: string, s: string) => `${e}[38;2;102;102;102m${s}${e}[39m`,
};

// Row labels travel inside styled text and OSC-8 hyperlinks; assertions on a
// label's spelling read the stripped, visible frame (so a URI target can never
// satisfy a label check).
const visibleFrame = (lines: string[]): string =>
	stripTerminalSequences(lines.join("\n"));
const visibleLine = (line: string): string => stripTerminalSequences(line);

afterEach(() => {
	clearWidgetState();
});

describe("LSP failure accessors (#170)", () => {
	it("folds equivalent root spellings into one server record", () => {
		recordLsp("ruby", "C:\\Repo\\app", "spawn_failed");
		recordLsp("ruby", "C:/Repo/app", "spawn_success");
		expect(getFailedLspServerIds()).toEqual([]);
	});
	it("getFailedLspServerIds returns only failed records, deduped by serverId", () => {
		recordLsp("ruby", "/a", "spawn_failed");
		recordLsp("ruby", "/b", "spawn_failed"); // same server, two roots → one id
		recordLsp("python", "/a", "spawn_success"); // ready, not failed
		recordLsp("typescript", "/a", "spawn_start"); // spawning, not failed
		expect(getFailedLspServerIds()).toEqual(["ruby"]);
	});

	it("a successful respawn clears the failed state for that key", () => {
		recordLsp("python", "/a", "spawn_failed");
		expect(getFailedLspServerIds()).toEqual(["python"]);
		recordLsp("python", "/a", "spawn_success"); // same key flips failed → ready
		expect(getFailedLspServerIds()).toEqual([]);
	});

	it("getSessionLanguages reflects the in-use kinds", () => {
		expect(getSessionLanguages()).toEqual([]);
		setSessionLanguages(["python", "ruby"]);
		expect(getSessionLanguages()).toEqual(["python", "ruby"]);
	});
});

describe("inactive file-record eviction", () => {
	it("keeps the oldest displayed diagnostic while evicting an inactive record", () => {
		const old = Date.now() - 31 * 60_000;
		const files = [
			{
				filePath: "displayed.ts",
				runners: [],
				formatters: [],
				diagnostics: [{ severity: "error", message: "live", observedAt: old }],
				allDiagnostics: [
					{ severity: "error", message: "live", observedAt: old },
				],
				diagnosticCounts: { blocking: 1, errors: 1, warnings: 0 },
				hasFinalDiagnosticsSnapshot: true,
				touchedAt: old,
			},
			...Array.from({ length: 1024 }, (_, i) => ({
				filePath: `inactive-${i}.ts`,
				runners: [],
				formatters: [],
				diagnostics: [],
				allDiagnostics: [],
				diagnosticCounts: { blocking: 0, errors: 0, warnings: 0 },
				hasFinalDiagnosticsSnapshot: false,
				touchedAt: old + i,
			})),
		];
		expect(
			importWidgetState({
				version: WIDGET_STATE_VERSION,
				sessionLanguages: [],
				files,
			} as Parameters<typeof importWidgetState>[0]),
		).toBe(true);
		const snapshot = __testing.getWidgetStateSnapshot();
		expect(snapshot.files).toHaveLength(1024);
		expect(
			snapshot.files.some((file) => file.filePath === "displayed.ts"),
		).toBe(true);
		expect(
			snapshot.files.some((file) => file.filePath === "inactive-0.ts"),
		).toBe(false);
	});

	// The other side of the same predicate (#4625): a final snapshot that holds no
	// findings is not live, so it goes first when it is the oldest idle record.
	it("evicts an idle final snapshot with no findings ahead of newer inactive records", () => {
		const old = Date.now() - 31 * 60_000;
		const files = [
			{
				filePath: "settled-clean.ts",
				runners: [],
				formatters: [],
				diagnostics: [],
				allDiagnostics: [],
				diagnosticCounts: { blocking: 0, errors: 0, warnings: 0 },
				hasFinalDiagnosticsSnapshot: true,
				touchedAt: old,
			},
			...Array.from({ length: 1024 }, (_, i) => ({
				filePath: `inactive-${i}.ts`,
				runners: [],
				formatters: [],
				diagnostics: [],
				allDiagnostics: [],
				diagnosticCounts: { blocking: 0, errors: 0, warnings: 0 },
				hasFinalDiagnosticsSnapshot: false,
				touchedAt: old + 1 + i,
			})),
		];
		expect(
			importWidgetState({
				version: WIDGET_STATE_VERSION,
				sessionLanguages: [],
				files,
			} as Parameters<typeof importWidgetState>[0]),
		).toBe(true);
		const snapshot = __testing.getWidgetStateSnapshot();
		expect(snapshot.files).toHaveLength(1024);
		expect(
			snapshot.files.some((file) => file.filePath === "settled-clean.ts"),
		).toBe(false);
		expect(
			snapshot.files.some((file) => file.filePath === "inactive-0.ts"),
		).toBe(true);
	});
});

describe("turn-based auto-clear (widget.autoClearTurns)", () => {
	// The row's clock is the widget turn counter, not wall time: a record
	// written during turn T survives the boundary that closes T and leaves at
	// the first later boundary with no new evidence. A row that still has
	// something to say - unfinished evidence (#6414 R1), a stored row, an
	// unchecked notice, a formatter failure - is never cleared: the footer
	// keeps reporting it, and the commit gate's sweep reads blockers from this
	// store. Only a completed check's quiet result expires.
	const cleanRow = (filePath: string) => recordDiagnostics(filePath, []);
	const filePaths = () =>
		__testing.getWidgetStateSnapshot().files.map((file) => file.filePath);

	it("keeps every row when autoClearTurns is 0", () => {
		cleanRow("/repo/a.ts");
		for (let turn = 0; turn < 5; turn += 1) {
			expect(advanceWidgetTurn(0)).toBe(0);
		}
		expect(__testing.getWidgetStateSnapshot().files).toHaveLength(1);
	});

	it("retires a clean row at the first boundary more than N turns after its last evidence", () => {
		cleanRow("/repo/a.ts");
		// The boundary closing the touch turn keeps the row: one full
		// untouched turn must pass first.
		expect(advanceWidgetTurn(1)).toBe(0);
		expect(filePaths()).toContain("/repo/a.ts");
		expect(advanceWidgetTurn(1)).toBe(1);
		expect(filePaths()).toEqual([]);
	});

	it("a fresh write resets the row's clock", () => {
		cleanRow("/repo/a.ts");
		advanceWidgetTurn(1);
		cleanRow("/repo/a.ts"); // new evidence this turn
		expect(advanceWidgetTurn(1)).toBe(0);
		expect(filePaths()).toContain("/repo/a.ts");
	});

	it("keeps a row that holds any stored finding, including an advisory", () => {
		recordDiagnostics("/repo/warn.ts", [{ severity: "warning", message: "w" }]);
		recordDiagnostics("/repo/hint.ts", [{ severity: "hint", message: "h" }]);
		for (let turn = 0; turn < 4; turn += 1) advanceWidgetTurn(1);
		expect(filePaths()).toContain("/repo/warn.ts");
		expect(filePaths()).toContain("/repo/hint.ts");
	});

	it("keeps an unchecked notice and a failed formatter on finished rows", () => {
		recordDiagnostics("/repo/open.ts", [], undefined, undefined, {
			reason: "no primary checker",
		});
		cleanRow("/repo/fmt.ts"); // final, so the failure clause is what keeps it
		recordFormatter("/repo/fmt.ts", "prettier", false, false);
		for (let turn = 0; turn < 4; turn += 1) advanceWidgetTurn(1);
		expect(filePaths()).toContain("/repo/open.ts");
		expect(filePaths()).toContain("/repo/fmt.ts");
	});

	// #6414 R1: deleting an unfinished record flips the footer from pending or
	// unverified to idle and clean, a verdict no check earned.
	it("keeps an unfinished row: a runner-pending write survives any boundaries", () => {
		cleanRow("/repo/a.ts"); // completed quiet row at turn 0
		advanceWidgetTurn(1);
		recordRunner("/repo/a.ts", "eslint", "running", 0); // pending again
		for (let turn = 0; turn < 5; turn += 1) advanceWidgetTurn(1);
		expect(filePaths()).toContain("/repo/a.ts");
	});

	it("keeps a stale-swept record left unfinished", () => {
		expect(
			importWidgetState({
				version: WIDGET_STATE_VERSION,
				sessionLanguages: [],
				files: [
					{
						filePath: "/repo/shed.ts",
						runners: [],
						formatters: [],
						diagnostics: [],
						allDiagnostics: [],
						diagnosticCounts: { blocking: 0, errors: 0, warnings: 0 },
						hasFinalDiagnosticsSnapshot: false,
						touchedAt: Date.now() - 60 * 60_000,
					},
				],
			} as Parameters<typeof importWidgetState>[0]),
		).toBe(true);
		for (let turn = 0; turn < 5; turn += 1) advanceWidgetTurn(1);
		expect(filePaths()).toContain("/repo/shed.ts");
	});

	it("retires a formatter-changed row only after a check completes", () => {
		recordFormatter("/repo/fmt.ts", "prettier", true, true); // unfinished: kept
		for (let turn = 0; turn < 3; turn += 1) advanceWidgetTurn(1);
		expect(filePaths()).toContain("/repo/fmt.ts");
		cleanRow("/repo/fmt.ts"); // the completed quiet result now ages
		expect(advanceWidgetTurn(1)).toBe(0); // boundary closing the touch turn
		expect(advanceWidgetTurn(1)).toBe(1);
		expect(filePaths()).toEqual([]);
	});

	it("a late formatter result renews a finished quiet row's clock", () => {
		cleanRow("/repo/fmt.ts"); // stamp 0
		advanceWidgetTurn(2); // boundary 1
		recordFormatter("/repo/fmt.ts", "prettier", true, true); // stamp 1
		// Without the formatter's touchedTurn stamp this row would age from 0
		// and be gone at boundary 3 (diff 3 > N=2); with it, diff is 2: kept.
		advanceWidgetTurn(2);
		expect(advanceWidgetTurn(2)).toBe(0);
		expect(filePaths()).toContain("/repo/fmt.ts");
	});

	it("imported records stamp the current turn and age from there", () => {
		const old = Date.now() - 60 * 60_000;
		expect(
			importWidgetState({
				version: WIDGET_STATE_VERSION,
				sessionLanguages: [],
				files: [
					{
						filePath: "/repo/restored.ts",
						runners: [],
						formatters: [],
						diagnostics: [],
						allDiagnostics: [],
						diagnosticCounts: { blocking: 0, errors: 0, warnings: 0 },
						hasFinalDiagnosticsSnapshot: true,
						touchedAt: old,
					},
				],
			} as Parameters<typeof importWidgetState>[0]),
		).toBe(true);
		// A restore is a fresh observation of the snapshot, not an aged row.
		expect(advanceWidgetTurn(1)).toBe(0);
		expect(advanceWidgetTurn(1)).toBe(1);
	});

	it("clearWidgetState resets the turn counter", () => {
		cleanRow("/repo/a.ts");
		for (let turn = 0; turn < 3; turn += 1) advanceWidgetTurn(10);
		expect(__testing.getWidgetStateSnapshot().turn).toBe(3);
		clearWidgetState();
		expect(__testing.getWidgetStateSnapshot().turn).toBe(0);
	});
});

describe("getFileDiagnostics (#502 single-file accessor)", () => {
	it("returns undefined for a file never recorded", () => {
		expect(
			getFileDiagnostics(`${process.cwd()}/never-seen.ts`),
		).toBeUndefined();
	});

	it("returns the full uncapped set for a recorded file", () => {
		const filePath = `${process.cwd()}/single.ts`;
		recordDiagnostics(filePath, [
			{
				severity: "error",
				rule: "typescript:2322",
				message: "bad",
				tool: "tsserver",
			},
			{
				severity: "warning",
				rule: "no-console",
				message: "noisy",
				tool: "eslint",
			},
		]);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(2);
		expect(result?.[0].severity).toBe("error");
	});

	it("returns an explicit empty array when the file was recorded clean", () => {
		const filePath = `${process.cwd()}/clean.ts`;
		recordDiagnostics(filePath, [
			{ severity: "error", message: "bad", tool: "eslint" },
		]);
		recordDiagnostics(filePath, []); // transitions to clean

		const result = getFileDiagnostics(filePath);
		expect(result).toEqual([]);
	});
});

describe("getFileDiagnosticSummaries", () => {
	it("includes the actual stored diagnostics, not just counts", () => {
		const filePath = `${process.cwd()}/foo.ts`;
		recordDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "blocking",
				line: 12,
				rule: "typescript:2322",
				message: "Type 'string' is not assignable to 'number'.",
			},
			{
				severity: "warning",
				line: 30,
				rule: "no-console",
				tool: "eslint",
				message: "Unexpected console statement.",
			},
		]);

		const summaries = getFileDiagnosticSummaries();
		const entry = summaries.find((s) => s.filePath === filePath);
		expect(entry).toBeDefined();
		expect(entry?.blocking).toBe(1);
		expect(entry?.warnings).toBe(1);
		expect(entry?.diagnostics).toHaveLength(2);
		const messages = entry?.diagnostics.map((d) => d.message);
		expect(messages).toContain("Type 'string' is not assignable to 'number'.");
		expect(messages).toContain("Unexpected console statement.");
		expect(entry?.diagnostics.find((d) => d.line === 12)?.rule).toBe(
			"typescript:2322",
		);
	});

	it("collapses multi-line messages to a single line (TUI render + inline-blocker safety)", () => {
		const filePath = `${process.cwd()}/overload.ts`;
		recordDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "blocking",
				line: 162,
				rule: "typescript:2769",
				message:
					"No overload matches this call.\n  The last overload gave the following error.\n    Argument of type 'X' is not assignable to parameter of type 'Y'.",
			},
		]);
		const entry = getFileDiagnosticSummaries().find(
			(s) => s.filePath === filePath,
		);
		const msg = entry?.diagnostics[0].message ?? "";
		expect(msg).not.toContain("\n");
		expect(msg).not.toContain("\t");
		expect(msg).toBe(
			"No overload matches this call. The last overload gave the following error. Argument of type 'X' is not assignable to parameter of type 'Y'.",
		);
	});

	it("returns a defensive copy — mutating the result does not corrupt state", () => {
		const filePath = `${process.cwd()}/bar.ts`;
		recordDiagnostics(filePath, [
			{ severity: "warning", line: 1, rule: "r", message: "m" },
		]);
		const first = getFileDiagnosticSummaries()[0];
		first.diagnostics[0].message = "MUTATED";
		const second = getFileDiagnosticSummaries()[0];
		expect(second.diagnostics[0].message).toBe("m");
	});

	it("exposes the FULL diagnostic set, not the TUI's per-file display cap", () => {
		const filePath = `${process.cwd()}/many.ts`;
		// Record 30 warnings — far above MAX_STORED_DIAGNOSTICS_PER_FILE (12).
		recordDiagnostics(
			filePath,
			Array.from({ length: 30 }, (_, i) => ({
				severity: "warning" as const,
				line: i + 1,
				rule: "r",
				message: `w${i}`,
			})),
		);
		const entry = getFileDiagnosticSummaries().find(
			(s) => s.filePath === filePath,
		);
		expect(entry?.warnings).toBe(30);
		// The tool must see all 30, not the 12 the widget keeps for rendering.
		expect(entry?.diagnostics).toHaveLength(30);

		// ...while the TUI-facing stored list stays capped at 12 (no regression).
		const snap = __testing
			.getWidgetStateSnapshot()
			.files.find((f) => f.filePath === filePath);
		expect(snap?.storedDiagnostics).toBe(12);
	});

	// #2414: hint/info tier findings are style opinions, not code defects. The
	// footer's `warnings` tally must not inflate on them, while a genuine
	// `warning`-tier finding must still count — and the hint/info findings must
	// still be visible via a separate `advisories` count so a hint-only file
	// isn't silently dropped from a detailed listing.
	describe("severity projection (#2414)", () => {
		it("does not fold hint/info into warnings, but still counts real warnings", () => {
			const filePath = `${process.cwd()}/severity-projection.ts`;
			recordDiagnostics(filePath, [
				{
					severity: "hint",
					line: 1,
					rule: "long-parameter-list",
					message: "h",
				},
				{ severity: "info", line: 2, rule: "complexity", message: "i" },
				{ severity: "warning", line: 3, rule: "no-console", message: "w" },
			]);
			const entry = getFileDiagnosticSummaries().find(
				(s) => s.filePath === filePath,
			);
			expect(entry?.warnings).toBe(1);
			expect(entry?.advisories).toBe(2);
			// All three findings still reach the detailed diagnostics list.
			expect(entry?.diagnostics).toHaveLength(3);
		});

		it("a hint/info-only file reports zero warnings but a nonzero advisory count", () => {
			const filePath = `${process.cwd()}/hints-only.ts`;
			recordDiagnostics(filePath, [
				{ severity: "hint", line: 1, rule: "no-runtime-typeof", message: "h1" },
				{
					severity: "info",
					line: 2,
					rule: "no-unknown-parameters",
					message: "h2",
				},
			]);
			const entry = getFileDiagnosticSummaries().find(
				(s) => s.filePath === filePath,
			);
			expect(entry?.blocking).toBe(0);
			expect(entry?.errors).toBe(0);
			expect(entry?.warnings).toBe(0);
			expect(entry?.advisories).toBe(2);
		});

		it("the TUI footer's warning chip does not fire for a hint/info-only file", () => {
			const filePath = `${process.cwd()}/hints-only-footer.ts`;
			recordDiagnostics(filePath, [
				{
					severity: "hint",
					line: 1,
					rule: "long-parameter-list",
					message: "h",
				},
				{ severity: "info", line: 2, rule: "complexity", message: "i" },
			]);
			const rendered = renderWidget(120, theme).join("\n");
			expect(rendered).not.toMatch(/\d+W\b/);
			expect(rendered).toContain("clean");
		});

		it("the TUI footer's warning chip DOES fire for a real warning", () => {
			const filePath = `${process.cwd()}/real-warning-footer.ts`;
			recordDiagnostics(filePath, [
				{ severity: "warning", line: 1, rule: "no-console", message: "w" },
			]);
			const rendered = renderWidget(120, theme).join("\n");
			expect(rendered).toMatch(/\d+W\b/);
		});
	});
});

describe("widget-state renderWidget", () => {
	it("preserves stamped rows and stamps new correlated project rows", () => {
		const filePath = `${process.cwd()}/timestamp-merge.ts`;
		reconcileCorrelatedScanDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "old finding",
					line: 1,
					tool: "ast-grep",
					rule: "old",
					observedAt: 1000,
				},
				{
					severity: "error",
					semantic: "blocking",
					message: "new project finding",
					line: 2,
					tool: "ast-grep-napi",
					rule: "new",
				},
			],
			undefined,
			2000,
		);

		expect(getFileDiagnostics(filePath)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ message: "old finding", observedAt: 1000 }),
				expect.objectContaining({
					message: "new project finding",
					observedAt: 2000,
				}),
			]),
		);
	});

	it("renders the projected project-row URI as an OSC-8 line link", () => {
		const filePath = `${process.cwd()}/project-row-link.ts`;
		reconcileCorrelatedScanDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "blocking",
				message: "project finding",
				line: 7,
				tool: "ast-grep-napi",
				rule: "self-scan",
				uri: `${pathToFileURL(filePath).href}#L7`,
			},
		]);

		const rendered = renderWidget(120, theme).join("\n");
		expect(rendered).toContain(
			`\x1b]8;;${pathToFileURL(filePath).href}#L7\x1b\\L7`,
		);
	});

	it("counts napi self-scan findings when the correlated LSP lane is unconfirmed (#1888)", () => {
		const filePath = `${process.cwd()}/coverage-window.ts`;
		const lspFindings = Array.from({ length: 9 }, (_, index) => ({
			severity: "error",
			semantic: "blocking",
			message: `LSP finding ${index + 1}`,
			tool: "ast-grep",
			rule: `lsp-${index + 1}`,
		}));
		recordDiagnostics(filePath, lspFindings);

		// This is the real post-correlation widget-state seam used by
		// lens_diagnostics mode=full. The LSP contribution is retained from the
		// broken-window state while the independent napi lane contributes three
		// current findings.
		reconcileCorrelatedScanDiagnostics(filePath, [
			...lspFindings,
			...Array.from({ length: 3 }, (_, index) => ({
				severity: "error",
				semantic: "blocking",
				message: `napi self-scan finding ${index + 1}`,
				tool: "ast-grep-napi",
				rule: `napi-${index + 1}`,
			})),
		]);

		const header = renderWidget(120, theme)[0] ?? "";
		expect(header).toContain("12E");
		expect(getFileDiagnosticSummaries()[0]).toMatchObject({
			blocking: 12,
			errors: 12,
		});
	});

	it("keeps diagnostic rows within the provided TUI width", () => {
		const filePath = `${process.cwd()}/index.ts`;
		recordRunner(filePath, "type-safety", "failed", 2);
		recordRunner(filePath, "eslint", "succeeded", 27);
		recordRunner(filePath, "ast-grep-napi", "succeeded", 1);
		recordDiagnostics(filePath, [
			{
				severity: "error",
				line: 2278,
				column: 10,
				rule: "typescript:2451",
				message: "Cannot redeclare block-scoped variable 'limited'.",
			},
			{
				severity: "warning",
				line: 497,
				column: 60,
				rule: "ts-react-antipatterns",
				message:
					"React anti-pattern: setState inside a loop causes multiple re-renders — batch with a single state update instead. ".repeat(
						4,
					),
			},
		]);

		const lines = renderWidget(120, theme);

		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(120);
		}
	});

	it("truncates every widget line, including headers and LSP status", () => {
		setSessionLanguages([
			"typescript-super-long-language-label",
			"javascript-super-long-language-label",
			"python-super-long-language-label",
			"rust-super-long-language-label",
			"go-super-long-language-label",
			"kotlin-super-long-language-label",
		]);
		recordLsp(
			"typescript-language-server-with-a-very-long-id",
			process.cwd(),
			"spawn_start",
		);

		const lines = renderWidget(40, theme);

		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		}
	});

	// #5460: rows key on the widget store's path identity, so a clean edit to one
	// same-named file must never hide a second one that holds findings. The old
	// basename dedupe was last-write-wins and let the header read ✓ clean while a
	// blocker was still open.
	it("never hides a blocking file behind a clean same-named file", () => {
		const a = `${process.cwd()}/pi-lens/index.ts`;
		const b = `${process.cwd()}/pi-webaio/index.ts`;
		recordRunner(a, "type-safety", "failed", 1);
		recordDiagnostics(a, [
			{
				severity: "error",
				semantic: "blocking",
				message: "error in pi-lens",
				rule: "E1",
			},
		]);
		recordRunner(b, "eslint", "succeeded", 3);
		recordDiagnostics(b, []);

		const allLines = visibleFrame(renderWidget(120, theme));

		// Both rows draw, distinguished by enough parent path.
		expect(allLines).toContain("pi-lens/index.ts");
		expect(allLines).toContain("pi-webaio/index.ts");
		// The blocker's detail still renders.
		expect(allLines).toContain("error in pi-lens");
		// The header counts the full population: a blocking finding is open,
		// so the frame never answers ✓ clean.
		expect(allLines).toContain("●1E");
		expect(allLines).not.toContain("✓ clean");
	});

	it("shows same-named rows on separate lines in the vertical layout", () => {
		const a = `${process.cwd()}/pi-lens/widget.ts`;
		const b = `${process.cwd()}/pi-webaio/widget.ts`;
		recordRunner(a, "tsc", "succeeded", 1);
		recordDiagnostics(a, [
			{
				severity: "error",
				semantic: "blocking",
				message: "blocker in pi-lens",
				rule: "E1",
			},
		]);
		recordRunner(b, "tsc", "succeeded", 2);
		recordDiagnostics(b, []);

		const lines = renderWidget(50, theme);

		// The two FILE rows: the blocker's row and the clean sibling's row are
		// distinct and parent-labelled, and the detail block's header line names
		// the blocker's file the same way.
		expect(lines.map(visibleLine)).toContain(" pi-lens/widget.ts");
		const blockRow = lines.find(
			(l) =>
				visibleLine(l).includes("pi-lens/widget.ts") &&
				visibleLine(l).includes("●"),
		);
		const cleanRow = lines.find(
			(l) =>
				visibleLine(l).includes("pi-webaio/widget.ts") &&
				visibleLine(l).includes("✓"),
		);
		expect(blockRow).toBeDefined();
		expect(cleanRow).toBeDefined();
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(50);
		}
	});

	it("the five-row cap keeps both renderable same-named files", () => {
		const observed = Date.now() - 5_000;
		const a = `${process.cwd()}/pi-lens/index.ts`;
		const b = `${process.cwd()}/pi-webaio/index.ts`;
		recordDiagnostics(
			a,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "blocker a",
					rule: "E1",
				},
			],
			undefined,
			observed,
		);
		recordDiagnostics(
			b,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "blocker b",
					rule: "E2",
				},
			],
			undefined,
			observed + 100,
		);
		for (let i = 0; i < 3; i++) {
			recordDiagnostics(
				`${process.cwd()}/unique-file-${i}.ts`,
				[
					{
						severity: "error",
						semantic: "blocking",
						message: `blocker ${i}`,
						rule: "E1",
					},
				],
				undefined,
				observed + 200 + i * 100,
			);
		}

		const allLines = visibleFrame(renderWidget(120, theme));

		// Five tier-0 (blocking) renderables: every slot is a blocker, including
		// both same-named members — the cap governs slots, not file identity.
		expect(allLines).toContain("pi-lens/index.ts");
		expect(allLines).toContain("pi-webaio/index.ts");
		for (let i = 0; i < 3; i++) {
			expect(allLines).toContain(`unique-file-${i}.ts`);
		}
	});

	it.each([40, 100] as const)(
		"keeps long same-named labels inside %s columns and the blocking row on its own parent",
		(width) => {
			const long = (head: string) =>
				`${process.cwd()}/${head}-${"parent-segment-".repeat(6)}/index.ts`;
			recordDiagnostics(long("left"), [
				{
					severity: "error",
					semantic: "blocking",
					message: "blocker",
					rule: "E1",
				},
			]);
			recordDiagnostics(long("right"), []);

			const lines = renderWidget(width, theme).map(visibleLine);
			const row = lines.find(
				(line) => line.includes("left-") && line.includes("●"),
			);
			expect(row).toBeDefined();
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		},
	);

	// #5460 review F2: `truncateBasename` cut the stem by UTF-16 units but
	// measured the label in columns. A wide-character parent overran the row
	// budget, so `packHorizontalRow` dropped the blocker's token and drew `+2`.
	it.each([70, 100] as const)(
		"draws a same-named wide-character row's file token inside %s columns",
		(width) => {
			// Each parent is 40 CJK characters (80 columns), so the depth-1 label
			// overruns the horizontal budget at both widths.
			const a = `${process.cwd()}/${"甲".repeat(40)}/index.ts`;
			const b = `${process.cwd()}/${"乙".repeat(40)}/index.ts`;
			recordRunner(a, "tsc", "succeeded", 1);
			recordDiagnostics(a, [
				{
					severity: "error",
					semantic: "blocking",
					message: "blocker in cjk",
					rule: "E1",
				},
			]);
			recordRunner(b, "tsc", "succeeded", 2);
			recordDiagnostics(b, []);

			const lines = renderWidget(width, theme);
			const frame = visibleFrame(lines);

			// The blocker's token: its dot, a truncated label ending in its
			// extension, and its error count.
			expect(frame).toMatch(/● \S*\.ts 1E/);
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		},
	);

	it("terminates and stays inside the width when two records spell the same segments", () => {
		recordDiagnostics("/p/dup//index.ts", [
			{
				severity: "error",
				semantic: "blocking",
				message: "blocker in dup",
				rule: "E1",
			},
		]);
		recordDiagnostics("/p/dup/index.ts", []);

		const lines = renderWidget(120, theme);
		const frame = lines.map(visibleLine).join("\n");

		expect(frame).toContain("●1E");
		expect(frame).toContain("p/dup/index.ts");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(120);
		}
	});

	it("grows the parent hint only as far as needed to separate same-named rows", () => {
		const a = `${process.cwd()}/app/src/leaf.ts`;
		const b = `${process.cwd()}/lib/src/leaf.ts`;
		recordRunner(a, "tsc", "succeeded", 1);
		recordDiagnostics(a, [
			{
				severity: "error",
				semantic: "blocking",
				message: "blocker in app",
				rule: "E1",
			},
		]);
		recordRunner(b, "tsc", "succeeded", 2);
		recordDiagnostics(b, []);

		const allLines = visibleFrame(renderWidget(120, theme));

		// Shared `src` parent: one more segment is enough.
		expect(allLines).toContain("app/src/leaf.ts");
		expect(allLines).toContain("lib/src/leaf.ts");
		// Minimal hint — never the whole absolute display path.
		expect(allLines).not.toContain(`${process.cwd()}/app/src/leaf.ts`);
		expect(allLines).not.toContain(`${process.cwd()}/lib/src/leaf.ts`);
	});

	it("disambiguates a drawn row against a same-named sibling the cap did not draw", () => {
		const observed = Date.now() - 5_000;
		const drawn = `${process.cwd()}/pi-lens/index.ts`;
		recordDiagnostics(
			drawn,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "newest blocker",
					rule: "E1",
				},
			],
			undefined,
			observed + 400,
		);
		for (let i = 0; i < 4; i++) {
			recordDiagnostics(
				`${process.cwd()}/filler-${i}.ts`,
				[
					{
						severity: "error",
						semantic: "blocking",
						message: `filler ${i}`,
						rule: "E1",
					},
				],
				undefined,
				observed + 300 - i * 100,
			);
		}
		// Same basename as `drawn`, oldest blocker: tier ties go to recency, so
		// the five-row cap keeps `drawn` plus the fillers and leaves this out.
		recordDiagnostics(
			`${process.cwd()}/pi-webaio/index.ts`,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "oldest blocker",
					rule: "E1",
				},
			],
			undefined,
			observed,
		);

		const allLines = visibleFrame(renderWidget(120, theme));

		expect(allLines).toContain("pi-lens/index.ts");
		expect(allLines).not.toContain("oldest blocker");
	});

	it("paints the file row red when any diagnostic carries semantic=blocking, even if severity is warning", () => {
		const filePath = `${process.cwd()}/cors.ts`;
		recordRunner(filePath, "sonar-rules", "succeeded", 1);
		recordDiagnostics(filePath, [
			{
				severity: "warning",
				semantic: "blocking",
				message: "CORS wildcard origin",
				rule: "cors-wildcard",
			},
		]);

		const lines = renderWidget(120, theme);
		const fileRow = lines.find((l) => l.includes("cors.ts")) ?? "";
		// red(●) — wrapped in theme color escape; assert the bullet appears
		// before the filename and that no warning-only triangle preceded it.
		expect(fileRow).toMatch(/●.*cors\.ts/);
		expect(fileRow).not.toMatch(/!.*cors\.ts/);
	});

	it("falls back to severity=error when semantic is absent so plain tsc errors stay red", () => {
		const filePath = `${process.cwd()}/legacy.ts`;
		recordRunner(filePath, "type-safety", "failed", 1);
		recordDiagnostics(filePath, [
			{
				severity: "error",
				message: "TS2451: cannot redeclare",
				rule: "typescript:2451",
			},
		]);

		const lines = renderWidget(120, theme);
		const fileRow = lines.find((l) => l.includes("legacy.ts")) ?? "";
		expect(fileRow).toMatch(/●.*legacy\.ts/);
	});

	it("paints the file row yellow when severity=error but semantic explicitly demotes it", () => {
		const filePath = `${process.cwd()}/advisory.ts`;
		recordRunner(filePath, "lint", "succeeded", 1);
		recordDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "warning",
				message: "advisory error from non-blocking rule",
				rule: "advisory-rule",
			},
		]);

		const lines = renderWidget(120, theme);
		const fileRow = lines.find((l) => l.includes("advisory.ts")) ?? "";
		expect(fileRow).toMatch(/!.*advisory\.ts/);
		expect(fileRow).not.toMatch(/●.*advisory\.ts/);
	});

	it("details block lists only blocking diagnostics and omits non-blocking ones entirely", () => {
		const filePath = `${process.cwd()}/mixed.ts`;
		recordRunner(filePath, "lint", "succeeded", 3);
		recordDiagnostics(filePath, [
			{
				severity: "warning",
				semantic: "warning",
				message: "non-blocking advisory",
				rule: "advice",
				line: 10,
			},
			{
				severity: "warning",
				semantic: "blocking",
				message: "blocking sonar issue",
				rule: "cors-wildcard",
				line: 20,
			},
		]);

		const lines = renderWidget(120, theme);
		const allLines = lines.join("\n");
		expect(allLines).toContain("blocking sonar issue");
		expect(allLines).not.toContain("non-blocking advisory");
	});

	it("keeps the divider and filename header in vertical fallback for context", () => {
		const filePath = `${process.cwd()}/cors.ts`;
		recordRunner(filePath, "sonar", "succeeded", 1);
		recordDiagnostics(filePath, [
			{
				severity: "warning",
				semantic: "blocking",
				message: "CORS wildcard origin",
				rule: "cors-wildcard",
				line: 5,
			},
		]);

		const lines = renderWidget(60, theme);
		const allLines = lines.join("\n");
		expect(allLines).toMatch(/─{5,}/);
	});

	it("shows formatter name when a formatter changed the file (vertical fallback at narrow widths)", () => {
		const filePath = `${process.cwd()}/app.ts`;
		recordFormatter(filePath, "biome", true, true);
		recordFormatter(filePath, "prettier", false, true);

		const lines = renderWidget(60, theme);
		const allLines = lines.join("");

		expect(allLines).toContain("fmt:biome");
		expect(allLines).not.toContain("prettier");
	});

	it("uses the ✎ glyph for formatter-only changes in the horizontal row", () => {
		const filePath = `${process.cwd()}/app.ts`;
		recordFormatter(filePath, "biome", true, true);

		const lines = renderWidget(120, theme);
		const allLines = lines.join("");

		expect(allLines).toContain("✎");
		expect(allLines).toContain("app.ts");
		expect(allLines).not.toContain("fmt:biome");
	});

	it("renders formatter failures with an error indication", () => {
		const filePath = `${process.cwd()}/broken.ts`;
		recordFormatter(filePath, "prettier", false, false);

		const allLines = renderWidget(60, theme).join("");
		expect(allLines).toContain("broken.ts");
		expect(allLines).toContain("prettier");
		expect(allLines).toContain("fmt-failed:");
		expect(allLines).toContain("x");
	});

	// #1348 review P1: diagnostic severity outranks formatter failure in BOTH
	// renderers -- a file with blocking diagnostics AND a failed format shows
	// the blocking dot, not the formatter x.
	it("blocking diagnostics outrank a formatter failure (horizontal renderer)", () => {
		const filePath = `${process.cwd()}/both-failed.ts`;
		recordDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "blocking",
				message: "bad",
				tool: "tsserver",
			},
		]);
		recordFormatter(filePath, "prettier", false, false);
		// Pin the FILE ROW's leading glyph, not the whole render (the #1348
		// delta review proved whole-output contains-assertions stay green under
		// a broken precedence branch).
		const row = renderWidget(120, theme).find((l) => l.includes("both-failed"));
		expect(row).toBeDefined();
		const plain = row!.replace(/\u001b\[[0-9;]*m/g, "").trimStart();
		expect(plain.startsWith("●")).toBe(true);
		expect(plain.startsWith("x")).toBe(false);
	});

	it("blocking diagnostics outrank a formatter failure (vertical renderer)", () => {
		const filePath = `${process.cwd()}/both-failed-v.ts`;
		recordDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "blocking",
				message: "bad",
				tool: "tsserver",
			},
		]);
		recordFormatter(filePath, "prettier", false, false);
		const row = renderWidget(40, theme).find((l) =>
			l.includes("both-failed-v"),
		);
		expect(row).toBeDefined();
		const plain = row!.replace(/\u001b\[[0-9;]*m/g, "").trimStart();
		expect(plain.startsWith("●")).toBe(true);
		expect(plain.startsWith("x")).toBe(false);
	});

	// #1348 review P2: failure entries are session-scoped advice -- they do
	// NOT survive export/import; successes rehydrate as before.
	it("formatter failures do not survive a session restore", () => {
		const failPath = `${process.cwd()}/stale-fail.ts`;
		const okPath = `${process.cwd()}/ok-changed.ts`;
		recordFormatter(failPath, "prettier", false, false);
		recordFormatter(okPath, "biome", true, true);
		const snapshot = exportWidgetState();
		clearWidgetState();
		expect(importWidgetState(snapshot)).toBe(true);
		const line = renderWidget(120, theme).join("");
		expect(line).not.toContain("fmt-failed:");
		expect(line).not.toContain("stale-fail.ts");
	});

	// #1631 review F3: a dependency-drift `stale` demotion is a verdict about
	// THIS session's disk state. It must not outlive the session, the same
	// #1348 shape one field over as the formatter-failure test above. Demotes
	// through the REAL gate (`reconcileStaleWidgetDependencyBlockers`), not a
	// hand-built `stale: true` literal, so this proves the actual production
	// path round-trips correctly.
	it("a dependency-drift stale demotion does not survive a session restore", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-stale-restore-"),
		);
		try {
			const consumer = path.join(tmpDir, "consumer.ts");
			const dep = path.join(tmpDir, "dep.ts");
			await fs.writeFile(dep, "export const x = 1;\n");
			await fs.writeFile(
				consumer,
				'import { x } from "./dep.js";\nexport const y = x;\n',
			);

			recordDiagnostics(
				consumer,
				[
					{
						severity: "error",
						semantic: "blocking",
						message: "type error",
						tool: "lsp",
					},
				],
				1,
				Date.now() - 60_000,
			);
			// Dependency fixed out-of-band after the verdict — demotes for real.
			const future = new Date(Date.now() + 60_000);
			await fs.utimes(dep, future, future);
			const { demoted } = await reconcileStaleWidgetDependencyBlockers(tmpDir);
			expect(demoted).toBe(1);
			expect(
				(getFileDiagnostics(consumer) ?? []).some((d) => isBlocking(d)),
			).toBe(false);

			const snapshot = exportWidgetState();
			clearWidgetState();
			expect(importWidgetState(snapshot)).toBe(true);

			const restored = getFileDiagnostics(consumer) ?? [];
			expect(restored).toHaveLength(1);
			expect(restored[0]?.stale).toBeUndefined();
			expect(isBlocking(restored[0]!)).toBe(true);

			// #1631 review V1: `diagnosticCounts` is DERIVED from the entries, not a
			// second source of truth. The persisted count was computed while the
			// entry was still demoted (`blocking: 0`) — restoring it verbatim would
			// leave `isBlocking(entry) === true` but `diagnosticCounts.blocking === 0`
			// on the SAME record, inverting the one-predicate invariant every
			// consumer (getFileDiagnosticSummaries, the record-tier classifier)
			// trusts instead of re-scanning entries itself.
			const summary = getFileDiagnosticSummaries().find(
				(s) => path.resolve(s.filePath) === path.resolve(consumer),
			);
			expect(summary?.blocking).toBe(1);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	// #2275: a delivery count without the demotion it counts is meaningless —
	// same reasoning as `stale` itself not surviving a restore, one field over.
	it("a dependency-drift delivery count does not survive a session restore", () => {
		const filePath = `${process.cwd()}/restore-delivery-count.ts`;
		recordDiagnostics(
			filePath,
			[{ severity: "error", semantic: "blocking", tool: "lsp" }],
			1,
		);
		markWidgetFileBlockersStale(filePath, "dependency-drift");
		expect(incrementWidgetDependencyDriftDelivery(filePath)).toBe(1);
		expect(incrementWidgetDependencyDriftDelivery(filePath)).toBe(2);
		// #2275 review F2: the footer-hide is a THIS-session delivery verdict —
		// it must not outlive the session either, or a resumed footer would
		// silently omit a finding it has never actually shown.
		expect(retireWidgetDependencyDriftBlockers(filePath)).toBe(true);

		const snapshot = exportWidgetState();
		clearWidgetState();
		expect(importWidgetState(snapshot)).toBe(true);

		const restored = getFileDiagnostics(filePath) ?? [];
		expect(restored).toHaveLength(1);
		expect(restored[0]?.stale).toBeUndefined();
		expect(restored[0]?.staleDeliveryCount).toBeUndefined();
		expect(restored[0]?.footerRetired).toBeUndefined();
		// Fix-round 3 (#2275 review F2): `staleReason` is the fourth field in
		// this same "meaningless without the demotion it counts" set — a
		// restored row must not carry `staleReason: "dependency-drift"` with
		// `stale` gone.
		expect(restored[0]?.staleReason).toBeUndefined();
	});

	// #1631 review F10: `isBlocking` answers false for a demoted finding by design
	// (#1419 demote-not-drop) — but the footer's detail-line render loop used that
	// SAME predicate to pick what to SHOW, so a demoted finding vanished from the
	// footer entirely (silently dropped) instead of rendering with a stale marker.
	it("renders a dependency-drift-demoted finding with a stale marker instead of dropping it", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-stale-footer-"),
		);
		try {
			const consumer = path.join(tmpDir, "consumer.ts");
			const dep = path.join(tmpDir, "dep.ts");
			await fs.writeFile(dep, "export const x = 1;\n");
			await fs.writeFile(
				consumer,
				'import { x } from "./dep.js";\nexport const y = x;\n',
			);

			recordDiagnostics(
				consumer,
				[
					{
						severity: "error",
						semantic: "blocking",
						message: "type error demoted by drift",
						tool: "lsp",
					},
				],
				1,
				Date.now() - 60_000,
			);
			const future = new Date(Date.now() + 60_000);
			await fs.utimes(dep, future, future);
			const { demoted } = await reconcileStaleWidgetDependencyBlockers(tmpDir);
			expect(demoted).toBe(1);

			const lines = renderWidget(120, theme).join("\n");
			// Not silently dropped: the message and a stale marker are still visible.
			expect(lines).toContain("type error demoted by drift");
			expect(lines).toContain("re-run to confirm");
			// And it must not render as an authoritative red-dot blocker.
			expect(lines.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(
				/●\s*type error demoted/,
			);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	// #2275: direct unit coverage for the widget store's own dependency-drift
	// delivery-cap primitives, mirroring #1950's
	// `runtime-coordinator-dependency-drift-cap.test.ts` — the same shape one
	// store over.
	describe("widget dependency-drift delivery-cap primitives (#2275)", () => {
		// #2275 review F1: the population is what the FOOTER RENDERED since the
		// last drain — not every file that merely holds a demoted row. The
		// footer draws one record per pass (`withBlocking[0]`), so a store-wide
		// query would charge deliveries to rows the agent never saw.
		it("drainRenderedDependencyDriftFilePaths reports only files the footer actually rendered, and drains", () => {
			const filePath = `${process.cwd()}/demoted.ts`;
			recordDiagnostics(
				filePath,
				[
					{
						severity: "error",
						semantic: "blocking",
						message: "demoted row",
						tool: "lsp",
						line: 1,
					},
					// A live blocking row from another tool on the same file: the
					// footer renders it too, but `markWidgetFileBlockersStale` only
					// demotes LSP rows, so it must never put the file in the
					// delivery population.
					{
						severity: "error",
						semantic: "blocking",
						message: "live row",
						tool: "eslint",
						line: 2,
					},
				],
				1,
			);

			// Rendered, but nothing is drift-demoted yet — no delivery to count.
			let footer = renderWidget(120, theme).join("\n");
			expect(footer).toContain("live row");
			expect(drainRenderedDependencyDriftFilePaths()).toEqual([]);

			expect(markWidgetFileBlockersStale(filePath, "dependency-drift")).toBe(
				true,
			);
			// Demoted, but nothing has been drawn SINCE — nothing was delivered.
			expect(drainRenderedDependencyDriftFilePaths()).toEqual([]);

			footer = renderWidget(120, theme).join("\n");
			expect(footer).toContain("demoted row");
			expect(drainRenderedDependencyDriftFilePaths()).toEqual([filePath]);
			// Drained: a second read without a further render reports nothing.
			expect(drainRenderedDependencyDriftFilePaths()).toEqual([]);
		});

		it("incrementWidgetDependencyDriftDelivery advances every qualifying entry on the file together, and returns 0 for a file with no demotion", () => {
			const filePath = `${process.cwd()}/increment.ts`;
			expect(incrementWidgetDependencyDriftDelivery(filePath)).toBe(0);

			recordDiagnostics(
				filePath,
				[{ severity: "error", semantic: "blocking", tool: "lsp" }],
				1,
			);
			// Not yet demoted — nothing to count against.
			expect(incrementWidgetDependencyDriftDelivery(filePath)).toBe(0);

			markWidgetFileBlockersStale(filePath, "dependency-drift");
			expect(incrementWidgetDependencyDriftDelivery(filePath)).toBe(1);
			expect(incrementWidgetDependencyDriftDelivery(filePath)).toBe(2);
			const stored = getFileDiagnostics(filePath) ?? [];
			expect(stored[0]?.staleDeliveryCount).toBe(2);

			// #2275 review F1/F2: once footer-retired the row is no longer
			// delivered, so it must stop advancing — even if a caller asks.
			expect(retireWidgetDependencyDriftBlockers(filePath)).toBe(true);
			expect(incrementWidgetDependencyDriftDelivery(filePath)).toBe(0);
			expect((getFileDiagnostics(filePath) ?? [])[0]?.staleDeliveryCount).toBe(
				2,
			);
		});

		// #2275 review F2: retirement HIDES the row from the footer. It must NOT
		// splice the entry out of `allDiagnostics` — that same store backs
		// `getFileDiagnosticSummaries` (lens_diagnostics mode=all) and
		// `lens_diagnostic_mark`, where dropping an unconfirmed LSP error makes
		// the file read as CLEAN. The #1631 "stays in the error tally"
		// invariant has to survive the cap.
		it("retireWidgetDependencyDriftBlockers hides only the demoted entries from the footer, keeping them in the store", () => {
			const filePath = `${process.cwd()}/mixed-retire.ts`;
			recordDiagnostics(
				filePath,
				[
					{
						severity: "error",
						semantic: "blocking",
						message: "drift finding",
						tool: "lsp",
						line: 1,
					},
					// A non-blocking warning on the SAME file: `markWidgetFileBlockersStale`
					// never touches it (not blocking), so it must survive the drift
					// cap's retirement — the cap governs only ITS OWN demoted entries,
					// not the whole record.
					{
						severity: "warning",
						semantic: "warning",
						message: "unrelated warning",
						tool: "lsp",
						line: 2,
					},
				],
				1,
			);
			expect(markWidgetFileBlockersStale(filePath, "dependency-drift")).toBe(
				true,
			);

			expect(retireWidgetDependencyDriftBlockers(filePath)).toBe(true);
			const remaining = getFileDiagnostics(filePath) ?? [];
			// BOTH entries are still stored — nothing was dropped.
			expect(remaining).toHaveLength(2);
			const drift = remaining.find((d) => d.message === "drift finding");
			expect(drift?.footerRetired).toBe(true);
			expect(drift?.stale).toBe(true);
			expect(drift?.staleReason).toBe("dependency-drift");
			const unrelated = remaining.find(
				(d) => d.message === "unrelated warning",
			);
			expect(unrelated?.footerRetired).toBeUndefined();
			expect(unrelated?.stale).toBeFalsy();

			// mode=all's tally keeps the error (#1631): still counted, never blocking.
			const summary = getFileDiagnosticSummaries().find(
				(s) => s.filePath === filePath,
			);
			expect(summary?.errors).toBe(1);
			expect(summary?.blocking).toBe(0);

			// …but the footer no longer serves it.
			expect(renderWidget(120, theme).join("\n")).not.toContain(
				"drift finding",
			);

			// A second call has nothing left of ITS kind to retire.
			expect(retireWidgetDependencyDriftBlockers(filePath)).toBe(false);
		});

		it("retireWidgetDependencyDriftBlockers refuses a file with no record", () => {
			expect(
				retireWidgetDependencyDriftBlockers(
					`${process.cwd()}/never-recorded.ts`,
				),
			).toBe(false);
		});

		// #2275 review F2: the footer-hide is not permanent state the agent has
		// to live with — a later dispatch that re-observes the file replaces
		// `allDiagnostics` wholesale (`recordDiagnostics`), so a re-confirmed
		// finding comes back at full authority in the footer.
		it("a later dispatch that re-confirms the finding clears the footer-hide", () => {
			const filePath = `${process.cwd()}/reconfirmed.ts`;
			recordDiagnostics(
				filePath,
				[
					{
						severity: "error",
						semantic: "blocking",
						message: "still broken",
						tool: "lsp",
						line: 1,
					},
				],
				1,
			);
			markWidgetFileBlockersStale(filePath, "dependency-drift");
			expect(retireWidgetDependencyDriftBlockers(filePath)).toBe(true);
			expect(renderWidget(120, theme).join("\n")).not.toContain("still broken");

			recordDiagnostics(
				filePath,
				[
					{
						severity: "error",
						semantic: "blocking",
						message: "still broken",
						tool: "lsp",
						line: 1,
					},
				],
				2,
			);
			const reconfirmed = (getFileDiagnostics(filePath) ?? [])[0];
			expect(reconfirmed?.footerRetired).toBeUndefined();
			expect(reconfirmed?.stale).toBeUndefined();
			expect(isBlocking(reconfirmed!)).toBe(true);
			expect(renderWidget(120, theme).join("\n")).toContain("still broken");
		});
	});

	it("clears a formatter failure after a subsequent success", () => {
		const filePath = `${process.cwd()}/recovered.ts`;
		recordFormatter(filePath, "prettier", false, false);
		expect(renderWidget(60, theme).join("")).toContain("fmt-failed:");

		recordFormatter(filePath, "prettier", false, true);
		const allLines = renderWidget(60, theme).join("");
		expect(allLines).not.toContain("recovered.ts");
		expect(allLines).not.toContain("fmt-failed:");
	});

	it("keeps a formatter failure when a later run of it is skipped (#5549)", () => {
		// RECURRENCE GUARDED: #5549 r2 F11. A cooled formatter answers a typed
		// skip (success:true) on the next write, and that record replaced the
		// failure, so the red marker vanished while the formatter stayed broken.
		const filePath = `${process.cwd()}/cooled.ts`;
		recordFormatter(filePath, "gofmt", false, false, "failed");
		recordFormatter(filePath, "gofmt", false, true, "skipped");
		expect(renderWidget(60, theme).join("")).toContain("fmt-failed:gofmt");
	});

	it("does not render an unchanged successful formatter", () => {
		const filePath = `${process.cwd()}/unchanged.ts`;
		recordFormatter(filePath, "prettier", false, true);

		expect(renderWidget(60, theme).join("")).not.toContain("unchanged.ts");
	});

	it("packs multiple files into a single row at horizontal widths", () => {
		const a = `${process.cwd()}/alpha.ts`;
		const b = `${process.cwd()}/beta.ts`;
		const c = `${process.cwd()}/gamma.ts`;
		recordRunner(a, "type-safety", "failed", 1);
		recordDiagnostics(a, [
			{ severity: "error", semantic: "blocking", message: "boom", rule: "X" },
		]);
		recordRunner(b, "eslint", "succeeded", 2);
		recordDiagnostics(b, [
			{ severity: "warning", message: "advisory", rule: "Y" },
			{ severity: "warning", message: "advisory", rule: "Y" },
		]);
		recordRunner(c, "tsc", "succeeded", 0);
		recordDiagnostics(c, []);

		const lines = renderWidget(120, theme);
		const fileRow = lines.find(
			(l) =>
				l.includes("alpha.ts") &&
				l.includes("beta.ts") &&
				l.includes("gamma.ts"),
		);
		expect(fileRow).toBeDefined();
		const idxAlpha = (fileRow ?? "").indexOf("alpha.ts");
		const idxBeta = (fileRow ?? "").indexOf("beta.ts");
		const idxGamma = (fileRow ?? "").indexOf("gamma.ts");
		// Blocking-first ordering: alpha (blocking) → beta (warning) → gamma (clean)
		expect(idxAlpha).toBeGreaterThan(0);
		expect(idxBeta).toBeGreaterThan(idxAlpha);
		expect(idxGamma).toBeGreaterThan(idxBeta);
	});

	it("falls back to vertical layout when width is below the horizontal threshold", () => {
		const a = `${process.cwd()}/foo.ts`;
		const b = `${process.cwd()}/bar.ts`;
		recordRunner(a, "tsc", "succeeded", 0);
		recordDiagnostics(a, []);
		recordRunner(b, "tsc", "succeeded", 0);
		recordDiagnostics(b, []);

		const lines = renderWidget(50, theme);
		// Vertical: each file on its own line, no packed row contains both.
		expect(
			lines.find((l) => l.includes("foo.ts") && l.includes("bar.ts")),
		).toBeUndefined();
		expect(lines.some((l) => l.includes("foo.ts"))).toBe(true);
		expect(lines.some((l) => l.includes("bar.ts"))).toBe(true);
	});

	it("truncates basenames preserving the extension", () => {
		const filePath = `${process.cwd()}/extremely-very-much-too-long-component-name-that-clearly-overflows-the-budget.tsx`;
		recordRunner(filePath, "tsc", "succeeded", 0);
		recordDiagnostics(filePath, []);

		const lines = renderWidget(70, theme);
		const allLines = lines.join("\n");
		expect(allLines).toMatch(/…\.tsx/);
	});

	it("folds LSP spawning into the header in horizontal mode", () => {
		recordLsp("typescript-language-server", process.cwd(), "spawn_start");

		const lines = renderWidget(120, theme);
		const allLines = lines.join("\n");
		expect(allLines).toContain("LSP↑");
		expect(allLines).not.toContain("LSP spawning:");
	});

	it("keeps the LSP spawning tail line in vertical fallback", () => {
		recordLsp("typescript-language-server", process.cwd(), "spawn_start");

		const lines = renderWidget(50, theme);
		const allLines = lines.join("\n");
		expect(allLines).toContain("LSP spawning:");
	});

	it("appends a +N overflow marker when files do not fit", () => {
		for (let i = 0; i < 5; i++) {
			const filePath = `${process.cwd()}/this-is-a-fairly-long-name-${i}.ts`;
			recordRunner(filePath, "tsc", "succeeded", 0);
			recordDiagnostics(filePath, []);
		}

		const lines = renderWidget(70, theme);
		const allLines = lines.join("\n");
		expect(allLines).toMatch(/\+\d+/);
	});

	it("caps stored widget diagnostics per file while preserving warning counts", () => {
		const filePath = path.join(process.cwd(), "warning-storm.cpp");
		recordRunner(filePath, "lsp", "succeeded", 40);
		recordDiagnostics(
			filePath,
			Array.from({ length: 40 }, (_, i) => ({
				severity: "warning",
				message: `warning ${i + 1}`,
				rule: "clangd:unused",
				line: i + 1,
			})),
		);

		const snapshot = __testing.getWidgetStateSnapshot();
		expect(snapshot.files).toHaveLength(1);
		expect(snapshot.files[0]).toMatchObject({
			filePath,
			storedDiagnostics: 12,
			warnings: 40,
			errors: 0,
			blocking: 0,
		});

		const lines = renderWidget(120, theme);
		expect(lines.join("\n")).toContain("40W");
	});

	it("does not churn through transient clean frames during warning-only cxx analysis", () => {
		const frames: string[] = [];
		setRenderCallback(() => {
			frames.push(renderWidget(120, theme).join("\n"));
		});

		setSessionLanguages(["cpp"]);
		const filePath = path.join(process.cwd(), "warning-storm.cpp");

		recordLsp("cpp", process.cwd(), "spawn_start");
		recordLsp("cpp", process.cwd(), "spawn_success", 50);
		recordRunner(filePath, "lsp", "succeeded", 40, 50);
		recordRunner(filePath, "cpp-check", "succeeded", 40, 80);
		recordRunner(filePath, "tree-sitter", "succeeded", 0, 10);
		recordDiagnostics(
			filePath,
			Array.from({ length: 40 }, (_, i) => ({
				severity: "warning",
				message: `warning ${i + 1}`,
				rule: "clangd:unused",
				line: i + 1,
			})),
		);

		const nonEmptyFrames = frames.filter((frame) => frame.trim().length > 0);
		const finalFrame = nonEmptyFrames.at(-1) ?? "";
		const intermediateFrames = nonEmptyFrames.slice(0, -1);

		expect(finalFrame).toContain("!40W");
		expect(finalFrame).toContain("warning-storm.cpp");
		expect(intermediateFrames.join("\n")).not.toContain("✓ clean");
		expect(new Set(nonEmptyFrames).size).toBeLessThanOrEqual(3);
	});
});

// #6626: the wide layout drew error rows under an unrelated note line, so a
// reader took the file of an error row from the line above it.
describe("renderWidget names the file of the error rows (#6626)", () => {
	afterEach(() => clearWidgetState());

	it.each([
		["wide", 120],
		["narrow", 60],
	])(
		"%s layout: the file name sits directly above its rows",
		(_name, width) => {
			clearWidgetState();
			recordDiagnostics("/p/user-loader.ts", [], 1, undefined, {
				reason: "opengrep deferred (diagnostics are incomplete)",
			});
			recordDiagnostics("/p/hooks.ts", [
				{
					tool: "ts",
					severity: "error",
					semantic: "blocking",
					line: 13,
					message: "boom",
				},
			]);
			const frame = renderWidget(width, theme).map(visibleLine);
			const row = frame.findIndex((line) => line.includes("boom"));
			expect(frame[row - 1].trim()).toBe("hooks.ts");
		},
	);
});

describe("recordDiagnostics — superseded write guard (same race class as #555)", () => {
	it("drops a late write whose writeIndex lags the already-recorded writeIndex, without poisoning the cache", () => {
		const filePath = `${process.cwd()}/race.ts`;

		// A newer, faster edit's pipeline finishes first.
		recordDiagnostics(
			filePath,
			[{ severity: "warning", message: "current diagnostic", rule: "Y" }],
			2,
		);

		// An older, slower edit's pipeline finishes late — must be dropped.
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					message: "stale diagnostic from edit #1",
					rule: "X",
				},
			],
			1,
		);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		expect(result?.[0]?.message).toBe("current diagnostic");

		const entry = getFileDiagnosticSummaries().find(
			(s) => s.filePath === filePath,
		);
		// The dropped write must not corrupt counts either — still reflects the
		// winning (writeIndex 2) write, not a mix of both.
		expect(entry?.warnings).toBe(1);
		expect(entry?.errors).toBe(0);
	});

	it("records a write whose writeIndex matches or advances the last-recorded one (no false-positive drops)", () => {
		const filePath = `${process.cwd()}/advance.ts`;

		recordDiagnostics(
			filePath,
			[{ severity: "warning", message: "first", rule: "Y" }],
			1,
		);
		recordDiagnostics(
			filePath,
			[{ severity: "error", message: "second", rule: "X" }],
			2,
		);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		expect(result?.[0]?.message).toBe("second");
	});

	it("always records the first write for a path regardless of its writeIndex (nothing to compare against yet)", () => {
		const filePath = `${process.cwd()}/first-write.ts`;

		recordDiagnostics(
			filePath,
			[{ severity: "error", message: "only diagnostic", rule: "X" }],
			99,
		);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		expect(result?.[0]?.message).toBe("only diagnostic");
	});

	it("always records writes with no writeIndex (mirrors version-less-server tradeoff; e.g. the mcp/analyze.ts on-demand call site)", () => {
		const filePath = `${process.cwd()}/no-token.ts`;

		recordDiagnostics(
			filePath,
			[{ severity: "warning", message: "current", rule: "Y" }],
			5,
		);
		// A write with no ordering token at all must never be treated as stale.
		recordDiagnostics(filePath, [
			{ severity: "error", message: "untokened write", rule: "X" },
		]);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		expect(result?.[0]?.message).toBe("untokened write");
	});

	it("keeps a newer confirmed clean snapshot final when an older pipeline settles late (#1198)", () => {
		const filePath = `${process.cwd()}/late-typescript.ts`;
		const old = [
			{
				severity: "error",
				semantic: "blocking",
				tool: "lsp",
				message: "old TypeScript blocker",
				rule: "TS2322",
			},
		];

		// The old pipeline admitted first (token 1), while the newer primary
		// check admitted second (token 2) and confirmed clean before token 1
		// settled. Both widget write verbs share the admission order.
		recordRunner(filePath, "typescript", "failed", 1, undefined, 1);
		recordDiagnostics(filePath, old, 1);
		reconcileScanDiagnostics(filePath, [], true, 2);
		recordRunner(filePath, "typescript", "failed", 1, undefined, 1);
		recordDiagnostics(filePath, old, 1);

		const summary = getFileDiagnosticSummaries().find(
			(entry) => entry.filePath === filePath,
		);
		expect(summary?.diagnostics).toEqual([]);
		expect(summary?.blocking).toBe(0);
		expect(summary?.hasFinalSnapshot).toBe(true);
	});

	it("clearWidgetState resets tracked writeIndex ordering so a later low index is not treated as stale", () => {
		const filePath = `${process.cwd()}/reset.ts`;

		recordDiagnostics(
			filePath,
			[{ severity: "error", message: "before clear", rule: "X" }],
			10,
		);
		clearWidgetState();
		recordDiagnostics(
			filePath,
			[{ severity: "warning", message: "after clear", rule: "Y" }],
			1,
		);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		expect(result?.[0]?.message).toBe("after clear");
	});
});

describe("reconcileScanDiagnostics — full-scan/on-demand footer reconciliation (#571)", () => {
	it("does NOT write a timed-out/inconclusive scan result into the footer (confirmed=false)", () => {
		const filePath = `${process.cwd()}/unconfirmed.ts`;

		// A prior confirmed-dirty entry the footer already has (e.g. from a
		// per-edit dispatch).
		recordDiagnostics(
			filePath,
			[{ severity: "error", message: "real prior error", rule: "X" }],
			1,
		);

		// A scan that timed out / was inconclusive must not overwrite it with a
		// misleading "confirmed clean" default-empty result.
		reconcileScanDiagnostics(filePath, [], false, 2);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		expect(result?.[0]?.message).toBe("real prior error");
	});

	it("a confirmed scan result DOES correct a stale footer entry for a file never re-edited", () => {
		const filePath = `${process.cwd()}/stale.ts`;

		// Stale footer entry, e.g. left over from before a dependency fix.
		recordDiagnostics(
			filePath,
			[{ severity: "error", message: "stale error, already fixed", rule: "X" }],
			1,
		);

		// A full-scan/on-demand check confirms the file is actually clean now.
		reconcileScanDiagnostics(filePath, [], true, 2);

		const result = getFileDiagnostics(filePath);
		expect(result).toEqual([]);
	});

	it("a confirmed scan write does NOT clobber a newer, concurrent per-edit write (write-ordering guard respected)", () => {
		const filePath = `${process.cwd()}/race-with-edit.ts`;

		// A scan starts, but a concurrent per-edit pipeline for the SAME file
		// finishes first with a higher (newer) writeIndex.
		recordDiagnostics(
			filePath,
			[{ severity: "warning", message: "newer per-edit result", rule: "Y" }],
			5,
		);

		// The scan's own confirmed result was drawn from an OLDER writeIndex
		// (it started before the edit) and lands after — must be dropped, not
		// clobber the fresher per-edit write.
		reconcileScanDiagnostics(
			filePath,
			[{ severity: "error", message: "stale scan result", rule: "X" }],
			true,
			3,
		);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		expect(result?.[0]?.message).toBe("newer per-edit result");
	});

	it("a confirmed scan write DOES win when its writeIndex is newer than the last-recorded one", () => {
		const filePath = `${process.cwd()}/scan-wins.ts`;

		recordDiagnostics(
			filePath,
			[{ severity: "warning", message: "older per-edit result", rule: "Y" }],
			1,
		);

		reconcileScanDiagnostics(
			filePath,
			[{ severity: "error", message: "fresher scan result", rule: "X" }],
			true,
			2,
		);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		expect(result?.[0]?.message).toBe("fresher scan result");
	});

	it("an omitted writeIndex always proceeds when confirmed (no ordering token available)", () => {
		const filePath = `${process.cwd()}/no-token-scan.ts`;

		recordDiagnostics(
			filePath,
			[{ severity: "warning", message: "before", rule: "Y" }],
			5,
		);

		reconcileScanDiagnostics(
			filePath,
			[{ severity: "error", message: "untokened confirmed scan", rule: "X" }],
			true,
		);

		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		expect(result?.[0]?.message).toBe("untokened confirmed scan");
	});
});

describe("reconcileScanDiagnostics observation timestamp — cache-hit replays must not re-arm staleness (#1093/#1092)", () => {
	it("stamps touchedAt at the OBSERVED time, so the entry drops once the file's mtime passes that observation", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-obs-stamp-"),
		);
		const filePath = path.join(tmpDir, `cached-${Date.now()}.ts`);
		try {
			await fs.writeFile(filePath, "const x = 1;\n");

			// A workspace-diagnostics cache HIT replays a finding OBSERVED 20s ago
			// (the cache entry's own `scannedAt`). The reconcile must stamp
			// `touchedAt` with THAT observation time, not now().
			const observedAt = Date.now() - 20_000;
			reconcileScanDiagnostics(
				filePath,
				[{ severity: "error", message: "cached finding", rule: "X" }],
				true,
				1,
				observedAt,
			);
			expect(getFileDiagnostics(filePath)).toHaveLength(1);

			// The file itself was edited 10s ago — AFTER the cached observation — so
			// the replayed finding is stale. mtime(now-10s) > touchedAt(now-20s), so
			// the mtime-staleness gate must drop it. Pre-fix (`touchedAt = now()`
			// on every reconcile) the entry survives forever: the #1092 defect.
			const mtime = new Date(Date.now() - 10_000);
			await fs.utimes(filePath, mtime, mtime);

			expect(await reconcileStaleWidgetFiles()).toBe(1);
			// Shed, not vanished: the record stays as unfinished evidence (#4625).
			expect(getFileDiagnostics(filePath)).toEqual([]);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("a fresh reconcile (no observation stamp) is observed now and survives an older mtime (control)", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-obs-stamp-fresh-"),
		);
		const filePath = path.join(tmpDir, `fresh-${Date.now()}.ts`);
		try {
			await fs.writeFile(filePath, "const y = 2;\n");
			// No observedAt: a genuinely fresh touch, observed now.
			reconcileScanDiagnostics(
				filePath,
				[{ severity: "error", message: "fresh finding", rule: "X" }],
				true,
				1,
			);
			// The file's mtime is in the PAST relative to this fresh observation, so
			// the finding is current and must NOT be dropped.
			const past = new Date(Date.now() - 10_000);
			await fs.utimes(filePath, past, past);

			const changed: string[] = [];
			expect(
				await reconcileStaleWidgetFiles((file) => changed.push(file)),
			).toBe(0);
			expect(changed).toEqual([]);
			expect(getFileDiagnostics(filePath)).toHaveLength(1);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});
});

describe("path-key normalization — same file under mixed separators collapses to one entry (#1020)", () => {
	// The two forms differ ONLY in separator direction, so they fold to the same
	// key on every platform (`normalizeEphemeralMapKey` converts `\`→`/` always,
	// and additionally lowercases on win32). This is the exact split that made a
	// resolved blocker replay on mode=all: the LSP/cascade fold records the
	// forward-slash form, while mode=full's clean reconcile writes the backslash
	// form (path.resolve / result.filePath on Windows).
	const fwd = "C:/proj/dup.ts";
	const back = "C:\\proj\\dup.ts";

	it("a clean backslash-key reconcile overwrites a stale forward-slash-key blocker → one entry, blocking:0", () => {
		recordDiagnostics(
			fwd,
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
		reconcileScanDiagnostics(back, [], true, 2);

		const summaries = getFileDiagnosticSummaries();
		// Pre-fix: TWO entries (raw keys never collapsed) and the forward-slash one
		// still reads blocking:1 — the #1020 replay.
		expect(summaries).toHaveLength(1);
		expect(summaries[0]?.blocking).toBe(0);
		expect(summaries[0]?.diagnostics).toEqual([]);
	});

	it("importWidgetState folds a persisted forward-slash key so a later backslash reconcile hits the same entry", () => {
		importWidgetState({
			version: WIDGET_STATE_VERSION,
			sessionLanguages: [],
			files: [
				{
					filePath: fwd,
					runners: [],
					formatters: [],
					diagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "persisted blocker",
							rule: "X",
						},
					],
					allDiagnostics: [
						{
							severity: "error",
							semantic: "blocking",
							message: "persisted blocker",
							rule: "X",
						},
					],
					diagnosticCounts: { blocking: 1, errors: 1, warnings: 0 },
					hasFinalDiagnosticsSnapshot: true,
					touchedAt: Date.now(),
				},
			],
		});

		// After resume, the clean full-scan reconcile arrives under the backslash
		// form. Without the rehydrate fold, the persisted `/`-key stays split from
		// this `\`-key and the blocker survives.
		reconcileScanDiagnostics(back, [], true, 5);

		const summaries = getFileDiagnosticSummaries();
		expect(summaries).toHaveLength(1);
		expect(summaries[0]?.blocking).toBe(0);
	});
});

describe("scheduleStaleReconcile — widget self-corrects fixed files (#298 follow-up)", () => {
	it("drops a widget entry once its file is edited on disk after the last record", async () => {
		vi.useFakeTimers();
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-stale-reconcile-"),
		);
		const filePath = path.join(tmpDir, `stale-reconcile-${Date.now()}.ts`);
		try {
			await fs.writeFile(filePath, "const x = 1;\n");
			// Pipeline records a real error for the file.
			recordDiagnostics(
				filePath,
				[{ severity: "error", message: "real error", rule: "X" }],
				1,
			);
			expect(getFileDiagnostics(filePath)).toHaveLength(1);

			// Agent fixes the file on disk, but the pipeline never re-confirms it
			// (cross-file fix / external edit / missed write event). mtime is now
			// newer than the record's touchedAt, so the entry is stale.
			const fixed = new Date(Date.now() + 10_000);
			await fs.utimes(filePath, fixed, fixed);

			// The render path now schedules a reconcile (as mountLensWidget does).
			scheduleStaleReconcile();
			await vi.advanceTimersByTimeAsync(STALE_RECONCILE_DEBOUNCE_MS);

			// The sweep's fs.stat I/O settles on the REAL event loop — fake-timer
			// flushes can't await it, so poll for the observable outcome instead
			// of racing it (flaked on CI: entry not yet dropped at assert time).
			vi.useRealTimers();
			// The stale finding is gone, so the TUI stops showing the fixed error.
			// The footer's observer-less sweep keeps the record as unfinished
			// evidence (#4625 F1): the same state the tool's own sweep leaves.
			await vi.waitFor(() => expect(getFileDiagnostics(filePath)).toEqual([]), {
				timeout: 5000,
			});
			expect(
				getFileDiagnosticSummaries().find((s) => s.filePath === filePath)
					?.hasFinalSnapshot,
			).toBe(false);
		} finally {
			vi.useRealTimers();
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("keeps a widget entry whose file has NOT changed since the last record (no false-positive drops)", async () => {
		vi.useFakeTimers();
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-stale-reconcile-keep-"),
		);
		const filePath = path.join(tmpDir, `stale-reconcile-keep-${Date.now()}.ts`);
		try {
			await fs.writeFile(filePath, "const y = 2;\n");
			// Force the file's mtime into the PAST relative to the record's touchedAt
			// (deterministic regardless of fake-timer/real-fs clock skew): the entry
			// is fresh, so reconcile must NOT drop it.
			const past = new Date(Date.now() - 10_000);
			await fs.utimes(filePath, past, past);
			recordDiagnostics(
				filePath,
				[{ severity: "error", message: "real error", rule: "X" }],
				1,
			);
			expect(getFileDiagnostics(filePath)).toHaveLength(1);

			// Sentinel: a second, genuinely STALE entry in the same sweep. When its
			// findings are shed we KNOW the sweep completed — only then is asserting the fresh
			// entry still present meaningful (otherwise a not-yet-finished sweep
			// would false-pass this test).
			const sentinelPath = path.join(tmpDir, "sentinel-stale.ts");
			await fs.writeFile(sentinelPath, "const s = 3;\n");
			recordDiagnostics(
				sentinelPath,
				[{ severity: "error", message: "stale error", rule: "X" }],
				1,
			);
			const future = new Date(Date.now() + 10_000);
			await fs.utimes(sentinelPath, future, future);

			// The render path schedules a reconcile, but the file is not stale.
			scheduleStaleReconcile();
			await vi.advanceTimersByTimeAsync(STALE_RECONCILE_DEBOUNCE_MS);

			// Same real-I/O caveat as above: wait for the sweep to observably
			// finish (sentinel's findings shed) on real timers.
			vi.useRealTimers();
			await vi.waitFor(
				() => expect(getFileDiagnostics(sentinelPath)).toEqual([]),
				{ timeout: 5000 },
			);

			// Valid entry preserved — the fix must not drop current diagnostics.
			expect(getFileDiagnostics(filePath)).toHaveLength(1);
		} finally {
			vi.useRealTimers();
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	// RECURRENCE GUARDED: PR #6200 review CR4. The #5967 N4 keep (a stat that
	// fails with anything but "missing" keeps the rows) ran before the clean
	// branch, so a file checked clean and then unreadable kept a final clean
	// record: the footer called a file nobody could read clean (shape 10). Only
	// a record that holds findings stays; the clean one drops, as before N4.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"drops a clean record whose file turned unreadable, and keeps one with findings",
		async () => {
			const tmpDir = await fs.mkdtemp(
				path.join(os.tmpdir(), "pi-lens-6200-unreadable-"),
			);
			const locked = path.join(tmpDir, "locked");
			const clean = path.join(locked, "clean.ts");
			const held = path.join(locked, "held.ts");
			try {
				await fs.mkdir(locked);
				await fs.writeFile(clean, "export const a = 1;\n");
				await fs.writeFile(held, "export const b = 1;\n");
				recordDiagnostics(clean, [], 1, Date.now());
				recordDiagnostics(
					held,
					[{ severity: "error", message: "real error", rule: "X" }],
					1,
					Date.now(),
				);
				await fs.chmod(locked, 0o000);
				const dropped: string[] = [];
				expect(
					await reconcileStaleWidgetFiles((file) => dropped.push(file)),
				).toBe(1);
				expect(dropped).toEqual([clean]);
				const shown = getFileDiagnosticSummaries().map((s) => s.filePath);
				expect(shown).not.toContain(clean);
				expect(shown).toContain(held);
				expect(getFileDiagnostics(held)).toHaveLength(1);
			} finally {
				await fs.chmod(locked, 0o755).catch(() => {});
				await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
			}
		},
	);
});

describe("per-entry observation timestamps — the stale gate drops entries, not whole records (#1186)", () => {
	it("HEADLINE: a merged record keeps a fresher PRESERVED entry when only the older incoming entry is stale", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-per-entry-"),
		);
		const filePath = path.join(tmpDir, `neighbor-${Date.now()}.ts`);
		try {
			await fs.writeFile(filePath, "import { x } from './primary';\n");

			// A live per-edit biome finding, observed NOW (the fresh, preserved
			// entry). It is NOT an LSP-error entry, so the errors-only cascade merge
			// below preserves it verbatim.
			const freshTs = Date.now();
			recordDiagnostics(
				filePath,
				[
					{
						severity: "warning",
						tool: "biome",
						message: "live biome finding",
						rule: "lint/style",
					},
				],
				1,
				freshTs,
			);

			// A cascade passive-snapshot re-check replays an aging cross-file LSP
			// error (observed ~200s ago — the snapshot's own publish time). The merge
			// stamps ONLY this incoming entry with the old observation time; the
			// preserved biome entry keeps its fresh stamp.
			const staleTs = freshTs - 200_000;
			reconcileCascadeNeighborLspErrors(
				filePath,
				[
					{
						severity: "error",
						tool: "lsp",
						message: "stale cross-file error",
						rule: "TS2304",
					},
				],
				2,
				staleTs,
			);

			// Both entries are present, each with its own observation stamp.
			const merged = getFileDiagnostics(filePath);
			expect(merged).toHaveLength(2);
			expect(merged?.find((d) => d.tool === "biome")?.observedAt).toBe(freshTs);
			expect(merged?.find((d) => d.tool === "lsp")?.observedAt).toBe(staleTs);

			// The neighbor's mtime advances to BETWEEN the two observations: newer
			// than the stale LSP error (staleTs), older than the fresh biome finding
			// (freshTs). Pinned via utimes so it's deterministic on Linux CI (#1024).
			const between = new Date(freshTs - 100_000);
			await fs.utimes(filePath, between, between);

			// Per-ENTRY gate: the stale LSP error drops, the fresher biome finding
			// SURVIVES, and the record is kept. Pre-fix (per-RECORD gate, whole record
			// stamped at staleTs) the ENTIRE record was dropped, losing the biome
			// finding — the #1186 over-clearing defect.
			// The session tool needs the display path even when the record is only
			// pruned; a number alone cannot scope its incomplete-evidence verdict.
			const changed: string[] = [];
			expect(
				await reconcileStaleWidgetFiles((file) => changed.push(file)),
			).toBe(1);
			expect(changed).toEqual([filePath]);
			const survivors = getFileDiagnostics(filePath);
			expect(survivors).toHaveLength(1);
			expect(survivors?.[0]?.tool).toBe("biome");
			expect(survivors?.[0]?.message).toBe("live biome finding");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("no-regression: a fully-stale record (every entry older than mtime) sheds every entry and stays as unfinished evidence", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-per-entry-allstale-"),
		);
		const filePath = path.join(tmpDir, `all-stale-${Date.now()}.ts`);
		try {
			await fs.writeFile(filePath, "const z = 3;\n");
			const oldTs = Date.now() - 200_000;
			// Two entries, both observed at the same old time.
			recordDiagnostics(
				filePath,
				[
					{ severity: "error", tool: "lsp", message: "err A", rule: "A" },
					{ severity: "warning", tool: "biome", message: "warn B", rule: "B" },
				],
				1,
				oldTs,
			);
			expect(getFileDiagnostics(filePath)).toHaveLength(2);

			// The file changed AFTER both observations → every entry is stale.
			const newer = new Date(oldTs + 100_000);
			await fs.utimes(filePath, newer, newer);

			// Every entry stale → every finding is shed (survivors empty), but the
			// record stays as unfinished evidence (#4625 F1) and its path is reported
			// to the caller's scoped disclosure.
			const changed: string[] = [];
			expect(
				await reconcileStaleWidgetFiles((file) => changed.push(file)),
			).toBe(1);
			expect(changed).toEqual([filePath]);
			expect(getFileDiagnostics(filePath)).toEqual([]);
			expect(
				getFileDiagnosticSummaries().find((s) => s.filePath === filePath)
					?.hasFinalSnapshot,
			).toBe(false);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});
});

describe("a stale record stays as unfinished evidence (#4625 F1)", () => {
	// The mtime moves past every observation. Returns that instant, so a
	// re-analysis can be stamped after the change.
	async function changeOnDisk(target: string, afterMs = 60_000) {
		const changedAt = Date.now() + afterMs;
		await fs.utimes(target, new Date(changedAt), new Date(changedAt));
		return changedAt;
	}
	const row = (target: string) =>
		getFileDiagnosticSummaries().find((s) => s.filePath === target);

	async function inTmp(body: (tmpDir: string) => Promise<void>): Promise<void> {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-retain-stale-"),
		);
		try {
			await body(tmpDir);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	it("keeps the record unfinished, reports it once, keeps it on the next sweep and reports a later change again", async () => {
		await inTmp(async (tmpDir) => {
			const target = path.join(tmpDir, "changed.ts");
			await fs.writeFile(target, "const a = 1;\n");
			recordDiagnostics(target, []);
			expect(row(target)?.hasFinalSnapshot).toBe(true);

			await changeOnDisk(target);
			const first: string[] = [];
			expect(await reconcileStaleWidgetFiles((f) => first.push(f))).toBe(1);
			expect(first).toEqual([target]);
			// The record is still there: nothing in it and no final snapshot.
			expect(getFileDiagnostics(target)).toEqual([]);
			expect(row(target)).toMatchObject({
				hasFinalSnapshot: false,
				blocking: 0,
				errors: 0,
				warnings: 0,
			});

			// Same bytes, next sweep: nothing new changed, and the mark stays. Without
			// a `touchedAt` at or past the mtime the empty-record gate would delete it.
			const second: string[] = [];
			expect(await reconcileStaleWidgetFiles((f) => second.push(f))).toBe(0);
			expect(second).toEqual([]);
			expect(row(target)?.hasFinalSnapshot).toBe(false);

			// A further change is reported again, and the record is still kept.
			const changedAgain = await changeOnDisk(target, 120_000);
			const third: string[] = [];
			expect(await reconcileStaleWidgetFiles((f) => third.push(f))).toBe(1);
			expect(third).toEqual([target]);
			expect(row(target)?.hasFinalSnapshot).toBe(false);

			// A final snapshot taken after the change retires the mark.
			recordDiagnostics(target, [], undefined, changedAgain + 1_000);
			expect(row(target)?.hasFinalSnapshot).toBe(true);
			expect(await reconcileStaleWidgetFiles()).toBe(0);
			expect(row(target)?.hasFinalSnapshot).toBe(true);
		});
	});

	it("withholds the footer's ✓ clean for a retained record that has no runner", async () => {
		await inTmp(async (tmpDir) => {
			const stale = path.join(tmpDir, "stale.ts");
			const clean = path.join(tmpDir, "clean.ts");
			await fs.writeFile(stale, "const a = 1;\n");
			await fs.writeFile(clean, "const b = 2;\n");
			recordDiagnostics(stale, []);
			recordDiagnostics(clean, []);
			expect(renderWidget(120, theme).join("\n")).toContain("✓ clean");

			const changedAt = await changeOnDisk(stale);
			await reconcileStaleWidgetFiles();
			expect(row(stale)?.hasFinalSnapshot).toBe(false);
			expect(renderWidget(120, theme).join("\n")).not.toContain("✓ clean");

			recordDiagnostics(stale, [], undefined, changedAt + 1_000);
			expect(renderWidget(120, theme).join("\n")).toContain("✓ clean");
		});
	});

	// The precondition was a runner on the record. Another record with no runner
	// and no snapshot is one only a formatter has touched; it is unfinished too.
	it("withholds the footer's ✓ clean for a formatter-only record until a snapshot commits", () => {
		const target = "/proj/formatted.ts";
		recordFormatter(target, "prettier", false, true);
		expect(renderWidget(120, theme).join("\n")).not.toContain("✓ clean");
		recordDiagnostics(target, []);
		expect(renderWidget(120, theme).join("\n")).toContain("✓ clean");
	});

	it("still drops a record whose file no longer exists", async () => {
		await inTmp(async (tmpDir) => {
			const target = path.join(tmpDir, "gone.ts");
			await fs.writeFile(target, "const a = 1;\n");
			recordDiagnostics(target, []);
			await fs.unlink(target);
			const dropped: string[] = [];
			expect(await reconcileStaleWidgetFiles((f) => dropped.push(f))).toBe(1);
			expect(dropped).toEqual([target]);
			expect(getFileDiagnostics(target)).toBeUndefined();
			expect(row(target)).toBeUndefined();
		});
	});

	// The retained record is retired by the store's own idle eviction (no timer),
	// and its idle window starts at the SWEEP: an old mtime must not make it
	// evictable the moment it is kept.
	it.each([
		{ afterMinutes: 29, kept: true },
		{ afterMinutes: 31, kept: false },
	])(
		"is retired by idle eviction counted from the sweep: kept=$kept $afterMinutes min after it",
		async ({ afterMinutes, kept }) => {
			await inTmp(async (tmpDir) => {
				const target = path.join(tmpDir, "changed.ts");
				await fs.writeFile(target, "const a = 1;\n");
				// Observed three hours ago, edited two hours ago: the edit is long past,
				// the sweep is now.
				const observedAt = Date.now() - 3 * 3_600_000;
				recordDiagnostics(target, [], undefined, observedAt);
				const editedAt = new Date(observedAt + 3_600_000);
				await fs.utimes(target, editedAt, editedAt);
				expect(await reconcileStaleWidgetFiles()).toBe(1);

				// Fill the store past its inactive-record bound with records written
				// `afterMinutes` later, so the next write prunes at the size boundary.
				vi.useFakeTimers({ toFake: ["Date"] });
				try {
					vi.setSystemTime(Date.now() + afterMinutes * 60_000);
					for (let i = 0; i < 1024; i++)
						recordDiagnostics(path.join(tmpDir, `filler-${i}.ts`), []);
					recordDiagnostics(path.join(tmpDir, "extra.ts"), []);
				} finally {
					vi.useRealTimers();
				}
				expect(row(target) !== undefined).toBe(kept);
			});
		},
	);

	// A partial prune keeps the findings observed after the change. They are real
	// findings on an unfinished record, so each surface that shows or keeps
	// findings must still do so for them (#4625 review, second round).
	async function retainOnlyTheFresherFinding(tmpDir: string): Promise<string> {
		const target = path.join(tmpDir, "changed.ts");
		await fs.writeFile(target, "const a = 1;\n");
		const observed = Date.now();
		recordDiagnostics(
			target,
			[
				{
					severity: "error",
					semantic: "blocking",
					tool: "ast-grep",
					rule: "no-eval",
					message: "live blocking finding",
					line: 1,
				},
			],
			undefined,
			observed,
		);
		// An aging cascade snapshot adds a cross-file error observed long before.
		reconcileCascadeNeighborLspErrors(
			target,
			[
				{
					severity: "error",
					tool: "lsp",
					rule: "TS2304",
					message: "stale cross-file error",
					line: 1,
				},
			],
			undefined,
			observed - 200_000,
		);
		// The file changed between the two observations.
		const between = new Date(observed - 100_000);
		await fs.utimes(target, between, between);
		expect(await reconcileStaleWidgetFiles()).toBe(1);
		expect(row(target)).toMatchObject({ hasFinalSnapshot: false, blocking: 1 });
		return target;
	}

	it("draws the findings a partial prune kept, with their blocker details, and still withholds ✓ clean", async () => {
		await inTmp(async (tmpDir) => {
			await retainOnlyTheFresherFinding(tmpDir);
			const frame = renderWidget(120, theme).join("\n");
			// The header already counts the survivor; the row and the blocker detail
			// must show it too.
			expect(frame).toContain("changed.ts");
			expect(frame).toContain("live blocking finding");
			expect(frame).not.toContain("stale cross-file error");
			expect(frame).not.toContain("✓ clean");
		});
	});

	// The same predicate covers a file whose earlier findings are still stored
	// while its next run is in flight: the header counts them, so the row shows
	// them until the new snapshot replaces them.
	it("keeps drawing a file's earlier findings while its next run is in flight", () => {
		const filePath = path.join(process.cwd(), "in-flight.ts");
		recordRunner(filePath, "lint", "succeeded", 1);
		recordDiagnostics(filePath, [
			{
				severity: "warning",
				tool: "eslint",
				rule: "no-console",
				message: "earlier warning",
				line: 1,
			},
		]);
		// The next pipeline's first runner reports: no snapshot has replaced the
		// stored findings yet.
		recordRunner(filePath, "lint", "succeeded", 1);
		expect(row(filePath)).toMatchObject({
			hasFinalSnapshot: false,
			warnings: 1,
		});
		const frame = renderWidget(120, theme).join("\n");
		expect(frame).toContain("in-flight.ts");
		expect(frame).not.toContain("✓ clean");
	});

	it("keeps a retained record that holds findings through idle eviction", async () => {
		await inTmp(async (tmpDir) => {
			const target = await retainOnlyTheFresherFinding(tmpDir);
			// Fill the store past its inactive-record bound with records written 31
			// minutes later, so the next write prunes at the size boundary.
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				vi.setSystemTime(Date.now() + 31 * 60_000);
				for (let i = 0; i < 1024; i++)
					recordDiagnostics(path.join(tmpDir, `filler-${i}.ts`), []);
				recordDiagnostics(path.join(tmpDir, "extra.ts"), []);
			} finally {
				vi.useRealTimers();
			}
			expect(row(target)).toMatchObject({
				hasFinalSnapshot: false,
				blocking: 1,
			});
		});
	});

	// A row with no errors or warnings reads as a clean frame. A retained record
	// with nothing left therefore waits for its snapshot, where a green row would
	// call the changed file clean.
	it("draws no row for a retained record with no findings left", async () => {
		await inTmp(async (tmpDir) => {
			const stale = path.join(tmpDir, "stale.ts");
			const clean = path.join(tmpDir, "clean.ts");
			await fs.writeFile(stale, "const a = 1;\n");
			await fs.writeFile(clean, "const b = 2;\n");
			recordDiagnostics(stale, []);
			recordDiagnostics(clean, []);
			await changeOnDisk(stale);
			expect(await reconcileStaleWidgetFiles()).toBe(1);
			expect(row(stale)?.hasFinalSnapshot).toBe(false);
			const frame = renderWidget(120, theme).join("\n");
			expect(frame).toContain("clean.ts");
			expect(frame).not.toContain("stale.ts");
		});
	});

	// Shape 10 at the row cap (#4625 round 3): a retained record's touchedAt is the
	// sweep time, so it is always the most recently touched renderable record. The
	// cap must therefore choose by tier before recency, or a retained warning takes
	// one of the five row slots and the header counts a blocker the frame never
	// draws.
	it("fills the five row slots by tier before recency, so a retained warning never displaces a blocker", async () => {
		await inTmp(async (tmpDir) => {
			const observed = Date.now() - 5_000;
			const blockers: string[] = [];
			for (let i = 0; i < 5; i++) {
				const target = path.join(tmpDir, `blocker-${i}.ts`);
				await fs.writeFile(target, "const a = 1;\n");
				recordDiagnostics(
					target,
					[
						{
							severity: "error",
							semantic: "blocking",
							tool: "biome",
							rule: "lint/x",
							message: `blocker ${i}`,
							line: 1,
						},
					],
					undefined,
					observed - i * 100,
				);
				// The bytes predate every observation, so the sweep keeps them final.
				const untouched = new Date(observed - 1_000);
				await fs.utimes(target, untouched, untouched);
				blockers.push(target);
			}
			const retained = path.join(tmpDir, "retained-warning.ts");
			await fs.writeFile(retained, "const b = 2;\n");
			recordDiagnostics(
				retained,
				[
					{
						severity: "warning",
						tool: "eslint",
						rule: "no-console",
						message: "surviving warning",
						line: 1,
					},
				],
				undefined,
				observed,
			);
			// An aging cascade snapshot adds a peer error observed long before: the
			// sweep keeps the fresh warning, drops the old error, and stamps the record
			// with the sweep time, so it becomes the newest renderable record.
			reconcileCascadeNeighborLspErrors(
				retained,
				[
					{
						severity: "error",
						tool: "lsp",
						rule: "TS2304",
						message: "older peer",
						line: 2,
					},
				],
				undefined,
				observed - 200_000,
			);
			const untouched = new Date(observed - 1_000);
			await fs.utimes(retained, untouched, untouched);
			expect(await reconcileStaleWidgetFiles()).toBe(1);
			expect(row(retained)).toMatchObject({
				hasFinalSnapshot: false,
				blocking: 0,
				warnings: 1,
			});
			for (const width of [60, 120]) {
				const frame = renderWidget(width, theme).join("\n");
				expect(frame).toContain("●5E");
				expect(
					blockers.filter((file) => frame.includes(path.basename(file))),
				).toHaveLength(5);
				expect(frame).not.toContain("retained-warning.ts");
			}
		});
	});

	// A session reset can land while the sweep is reading the file's mtime; the
	// sweep must neither throw nor bring the cleared record back.
	it("neither throws nor revives a record cleared while the sweep is reading the file", async () => {
		await inTmp(async (tmpDir) => {
			const target = path.join(tmpDir, "changed.ts");
			await fs.writeFile(target, "const a = 1;\n");
			recordDiagnostics(target, []);
			await changeOnDisk(target);
			const sweep = reconcileStaleWidgetFiles();
			clearWidgetState();
			await expect(sweep).resolves.toBeTypeOf("number");
			expect(row(target)).toBeUndefined();
		});
	});

	// The mark rides the persisted `hasFinalDiagnosticsSnapshot` flag, so a saved
	// and restored session keeps the record unfinished, and what is saved is the
	// surviving entries alone (the display list agrees with the full set).
	it("survives a save and restore as unfinished evidence holding only its survivors", async () => {
		await inTmp(async (tmpDir) => {
			const target = path.join(tmpDir, "changed.ts");
			await fs.writeFile(target, "const a = 1;\n");
			const observed = Date.now();
			recordDiagnostics(
				target,
				[
					{
						severity: "warning",
						tool: "biome",
						rule: "lint/style",
						message: "live biome finding",
						line: 1,
					},
				],
				undefined,
				observed,
			);
			// An aging cascade snapshot adds a cross-file error observed long before.
			reconcileCascadeNeighborLspErrors(
				target,
				[
					{
						severity: "error",
						tool: "lsp",
						rule: "TS2304",
						message: "stale cross-file error",
						line: 1,
					},
				],
				undefined,
				observed - 200_000,
			);
			// The file changed between the two observations.
			const between = new Date(observed - 100_000);
			await fs.utimes(target, between, between);
			expect(await reconcileStaleWidgetFiles()).toBe(1);

			const saved = exportWidgetState();
			expect(saved.files).toHaveLength(1);
			expect(saved.files[0]).toMatchObject({
				hasFinalDiagnosticsSnapshot: false,
				diagnosticCounts: { blocking: 0, errors: 0, warnings: 1 },
			});
			expect(saved.files[0]?.allDiagnostics.map((d) => d.message)).toEqual([
				"live biome finding",
			]);
			expect(saved.files[0]?.diagnostics.map((d) => d.message)).toEqual([
				"live biome finding",
			]);

			clearWidgetState();
			expect(importWidgetState(saved)).toBe(true);
			expect(row(target)).toMatchObject({
				hasFinalSnapshot: false,
				warnings: 1,
				errors: 0,
			});
			expect(getFileDiagnostics(target)?.map((d) => d.message)).toEqual([
				"live biome finding",
			]);
		});
	});
});

describe("PersistedWidgetState v1→v2 migration — per-entry stamps inherit the record touchedAt (#1186)", () => {
	it("accepts a v1 (pre-per-entry-stamp) snapshot and inherits observedAt from the record touchedAt", () => {
		const filePath = "C:/proj/legacy.ts";
		const touchedAt = Date.now() - 50_000;
		// A v1 on-disk record: version 1, entries carry NO per-entry `observedAt`.
		const accepted = importWidgetState({
			version: 1,
			sessionLanguages: [],
			files: [
				{
					filePath,
					runners: [],
					formatters: [],
					diagnostics: [
						{ severity: "error", message: "legacy error", rule: "X" },
					],
					allDiagnostics: [
						{ severity: "error", message: "legacy error", rule: "X" },
					],
					diagnosticCounts: { blocking: 0, errors: 1, warnings: 0 },
					hasFinalDiagnosticsSnapshot: true,
					touchedAt,
				},
			],
		});

		// A v1 file must be ACCEPTED (not rejected — that would silently drop all
		// resume diagnostics) and must not crash.
		expect(accepted).toBe(true);
		const result = getFileDiagnostics(filePath);
		expect(result).toHaveLength(1);
		// The migrated entry inherits the record's touchedAt as its observedAt.
		expect(result?.[0]?.observedAt).toBe(touchedAt);
	});

	it("rejects a FUTURE version this build can't understand (guard, no crash)", () => {
		const rejected = importWidgetState({
			version: WIDGET_STATE_VERSION + 1,
			sessionLanguages: [],
			files: [],
		});
		expect(rejected).toBe(false);
	});

	it("REJECTS a snapshot with a missing / non-numeric version (preserves pre-#1186 strictness — a malformed or foreign snapshot must not fall through into the migrate path)", () => {
		const filePath = "C:/proj/no-version.ts";
		// A malformed on-disk snapshot whose `version` is absent. The pre-#1186
		// guard (`version !== WIDGET_STATE_VERSION`) rejected this; the naive
		// range guard (`version < 1 || > MAX`) let `undefined` slip through
		// (both comparisons are false) and silently migrated it. It must be
		// rejected: return false and populate nothing.
		const malformed = {
			sessionLanguages: [],
			files: [
				{
					filePath,
					runners: [],
					formatters: [],
					diagnostics: [{ severity: "error", message: "orphan", rule: "X" }],
					allDiagnostics: [{ severity: "error", message: "orphan", rule: "X" }],
					diagnosticCounts: { blocking: 0, errors: 1, warnings: 0 },
					hasFinalDiagnosticsSnapshot: true,
					touchedAt: Date.now(),
				},
			],
		} as unknown as Parameters<typeof importWidgetState>[0];

		expect(importWidgetState(malformed)).toBe(false);
		expect(getFileDiagnostics(filePath)).toBeUndefined();
	});

	it("a migrated v1 entry gates correctly: stale once the file's mtime passes the inherited stamp", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-v1-migrate-gate-"),
		);
		const filePath = path.join(tmpDir, `legacy-${Date.now()}.ts`);
		try {
			await fs.writeFile(filePath, "const q = 4;\n");
			const touchedAt = Date.now() - 30_000;
			importWidgetState({
				version: 1,
				sessionLanguages: [],
				files: [
					{
						filePath,
						runners: [],
						formatters: [],
						diagnostics: [
							{ severity: "error", message: "legacy stale", rule: "X" },
						],
						allDiagnostics: [
							{ severity: "error", message: "legacy stale", rule: "X" },
						],
						diagnosticCounts: { blocking: 0, errors: 1, warnings: 0 },
						hasFinalDiagnosticsSnapshot: true,
						touchedAt,
					},
				],
			});
			// The v1 snapshot must be ACCEPTED and its entry present before we test
			// gating — this intermediate assertion makes the test discriminate
			// against pre-fix code (which rejected v1 outright, leaving nothing to
			// gate: `getFileDiagnostics` would read `undefined`, never the retained `[]`).
			expect(getFileDiagnostics(filePath)).toHaveLength(1);

			// File changed after the inherited observation → the migrated entry is
			// stale and drops (proves the inherited stamp actually gates — not stored
			// but ignored).
			const newer = new Date(touchedAt + 10_000);
			await fs.utimes(filePath, newer, newer);
			expect(await reconcileStaleWidgetFiles()).toBe(1);
			expect(getFileDiagnostics(filePath)).toEqual([]);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});
});

describe("past-EOF diagnostic gate (#1641)", () => {
	it("RED CASE: demotes a stored diagnostic whose cited line exceeds the file's current on-disk line count", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-past-eof-"),
		);
		const filePath = path.join(tmpDir, "kilo.ts");
		try {
			// A live in-memory-vs-disk desync never touches mtime — the file was
			// NEVER re-written on disk (#1641's forensic case: 402 lines on disk,
			// diagnostics served at 407-410). A 5-line file stands in for that
			// shape here: the cited line is past EOF from the moment it's recorded.
			await fs.writeFile(filePath, "a\nb\nc\nd\ne\n");
			recordDiagnostics(
				filePath,
				[
					{ severity: "error", message: "still valid", line: 3, rule: "X" },
					{
						severity: "error",
						message: "stale in-memory citation",
						line: 407,
						rule: "Y",
					},
				],
				1,
			);

			// Pre-fix: both entries re-serve verbatim, including the impossible
			// line-407 citation on a 5-line file, and both count as blocking.
			const summaries = getFileDiagnosticSummaries();
			const rec = summaries.find((s) => s.filePath === filePath);
			expect(rec).toBeDefined();
			const stale = rec?.diagnostics.find((d) => d.line === 407);
			const live = rec?.diagnostics.find((d) => d.line === 3);
			expect(stale?.stale).toBe(true);
			expect(live?.stale).toBeFalsy();
			// Demoted out of the blocking tally — same reasoning as isBlocking.
			expect(rec?.blocking).toBe(1);

			// getFileDiagnostics (the bus-publish/single-file accessor) sees the
			// same demotion — one gate, every reader.
			const single = getFileDiagnostics(filePath);
			expect(single?.find((d) => d.line === 407)?.stale).toBe(true);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("does not demote a diagnostic whose cited line is still within the current file", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-past-eof-ok-"),
		);
		const filePath = path.join(tmpDir, "fine.ts");
		try {
			await fs.writeFile(filePath, "a\nb\nc\nd\ne\n");
			recordDiagnostics(
				filePath,
				[
					{
						severity: "error",
						message: "on the last line",
						line: 5,
						rule: "X",
					},
				],
				1,
			);
			const rec = getFileDiagnosticSummaries().find(
				(s) => s.filePath === filePath,
			);
			expect(rec?.diagnostics[0]?.stale).toBeFalsy();
			expect(rec?.blocking).toBe(1);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("the TUI render loop demotes a past-EOF blocker out of the blocking list it shows", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-past-eof-render-"),
		);
		const filePath = path.join(tmpDir, "widget.ts");
		try {
			await fs.writeFile(filePath, "a\nb\nc\n");
			recordDiagnostics(
				filePath,
				[
					{
						severity: "error",
						message: "phantom citation",
						line: 999,
						rule: "X",
					},
				],
				1,
			);
			const out = renderWidget(120, theme).join("\n");
			expect(out).not.toContain("L999");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("F3 RE-ARM: a transient shrink demotes, restoring the file un-demotes the STORED record", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-past-eof-rearm-"),
		);
		const filePath = path.join(tmpDir, "transient.ts");
		try {
			await fs.writeFile(filePath, "a\nb\nc\nd\ne\n"); // 6 addressable lines
			recordDiagnostics(
				filePath,
				[
					{
						severity: "error",
						message: "real blocking error",
						line: 5,
						rule: "X",
					},
				],
				1,
			);
			expect(
				getFileDiagnosticSummaries().find((s) => s.filePath === filePath)
					?.blocking,
			).toBe(1);

			// Transient shrink (formatter pass / checkout / partial write) —
			// line 5 no longer exists. Force the mtime forward explicitly:
			// successive writes within one filesystem timestamp tick can
			// otherwise land on the SAME mtime, defeating the mtime-keyed cache
			// for reasons unrelated to what this test verifies.
			await fs.writeFile(filePath, "a\nb\n"); // 3 addressable lines
			await fs.utimes(
				filePath,
				new Date(Date.now() + 1000),
				new Date(Date.now() + 1000),
			);
			const shrunk = getFileDiagnosticSummaries().find(
				(s) => s.filePath === filePath,
			);
			expect(shrunk?.diagnostics[0]?.stale).toBe(true);
			expect(shrunk?.blocking).toBe(0);

			// Restored to its original content — the STORE must re-arm, not stay
			// permanently latched stale (the #1633-V1 lesson: derive, don't latch).
			await fs.writeFile(filePath, "a\nb\nc\nd\ne\n");
			await fs.utimes(
				filePath,
				new Date(Date.now() + 2000),
				new Date(Date.now() + 2000),
			);
			const restored = getFileDiagnosticSummaries().find(
				(s) => s.filePath === filePath,
			);
			expect(restored?.diagnostics[0]?.stale).toBeFalsy();
			expect(restored?.blocking).toBe(1);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});
});

describe("renderWidget hideWhenClean", () => {
	const hide = { hideWhenClean: true } as const;
	const clean = () => {
		setSessionLanguages(["jsts"]);
		recordRunner("/repo/a.ts", "type-safety", "succeeded", 0);
		recordDiagnostics("/repo/a.ts", []);
	};
	const warn = () =>
		recordDiagnostics("/repo/a.ts", [
			{ severity: "warning", message: "w", line: 1, rule: "r" },
		]);
	const delay = WIDGET_CLEAR_HIDE_DELAY_MS;

	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		clearWidgetState();
		vi.useRealTimers();
	});

	it("shows ✓ clean before the hide delay has passed", () => {
		clean();
		expect(visibleFrame(renderWidget(120, theme, hide))).toContain("✓ clean");
		vi.advanceTimersByTime(delay - 1);
		expect(visibleFrame(renderWidget(120, theme, hide))).toContain("✓ clean");
	});

	// A session with an LSP server up and no file record draws a bare header
	// that `✓ clean` never replaces; it hides at once, with no delay to wait out.
	describe("with nothing to report and no completed check", () => {
		const bare = { compact: true, hideWhenClean: true } as const;

		it("hides an LSP-only session at once, in every layout", () => {
			setSessionLanguages(["jsts"]);
			recordLsp("typescript", "/repo", "spawn_success");
			expect(renderWidget(120, theme, hide)).toEqual([]);
			expect(renderWidget(60, theme, hide)).toEqual([]);
			expect(renderWidget(120, theme, bare)).toEqual([]);
			// Without the setting the bare header still draws.
			expect(renderWidget(120, theme).length).toBeGreaterThan(0);
		});

		it("hides a session whose only file no check can cover", () => {
			setSessionLanguages(["jsts"]);
			recordDiagnostics("/repo/notes.zzz", [], undefined, undefined, {
				reason: "no analyzer handles this file type",
				inapplicable: true,
			});
			expect(renderWidget(120, theme).length).toBeGreaterThan(0);
			expect(renderWidget(120, theme, hide)).toEqual([]);
		});

		it("draws while an LSP server is still spawning, then hides once it is ready", () => {
			recordLsp("typescript", "/repo", "spawn_start");
			expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
			vi.advanceTimersByTime(delay * 2);
			expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
			recordLsp("typescript", "/repo", "spawn_success");
			expect(renderWidget(120, theme, hide)).toEqual([]);
		});

		it("draws again when a warning lands after the idle hide", () => {
			recordLsp("typescript", "/repo", "spawn_success");
			expect(renderWidget(120, theme, hide)).toEqual([]);
			warn();
			expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
		});

		it("shows ✓ clean for the full delay once the first check completes", () => {
			recordLsp("typescript", "/repo", "spawn_success");
			expect(renderWidget(120, theme, hide)).toEqual([]);
			clean();
			expect(visibleFrame(renderWidget(120, theme, hide))).toContain("✓ clean");
			vi.advanceTimersByTime(delay - 1);
			expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
			vi.advanceTimersByTime(1);
			expect(renderWidget(120, theme, hide)).toEqual([]);
		});

		it("keeps drawing a file still under analysis", () => {
			recordRunner("/repo/a.ts", "type-safety", "running", 0);
			expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
		});
	});

	it("draws nothing once a clean state has shown for the hide delay", () => {
		clean();
		renderWidget(120, theme, hide);
		vi.advanceTimersByTime(delay);
		expect(renderWidget(120, theme, hide)).toEqual([]);
	});

	it("asks for a repaint exactly when the hide delay passes", () => {
		clean();
		const repaint = vi.fn();
		setRenderCallback(repaint);
		renderWidget(120, theme, hide);
		vi.advanceTimersByTime(delay - 1);
		expect(repaint).toHaveBeenCalledTimes(0);
		vi.advanceTimersByTime(1);
		expect(repaint).toHaveBeenCalledTimes(1);
	});

	it("keeps the widget visible while a warning is recorded, and restarts the full delay once it clears", () => {
		clean();
		renderWidget(120, theme, hide);
		vi.advanceTimersByTime(delay - 1);
		warn();
		expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
		vi.advanceTimersByTime(delay * 2);
		expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);

		recordDiagnostics("/repo/a.ts", []);
		expect(visibleFrame(renderWidget(120, theme, hide))).toContain("✓ clean");
		vi.advanceTimersByTime(delay - 1);
		expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
		vi.advanceTimersByTime(1);
		expect(renderWidget(120, theme, hide)).toEqual([]);
	});

	it("draws again when a warning lands after the widget hid", () => {
		clean();
		renderWidget(120, theme, hide);
		vi.advanceTimersByTime(delay);
		expect(renderWidget(120, theme, hide)).toEqual([]);
		warn();
		expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
	});

	it("draws again when a file enters analysis after the widget hid", () => {
		clean();
		renderWidget(120, theme, hide);
		vi.advanceTimersByTime(delay);
		expect(renderWidget(120, theme, hide)).toEqual([]);
		// A second file under analysis: `a.ts` stays a completed check, so only
		// the pending analysis keeps the state from reading clean.
		recordRunner("/repo/b.ts", "type-safety", "running", 0);
		const summary = getWidgetSummary();
		expect(summary).toMatchObject({
			hasPendingAnalysis: true,
			hasRenderableCheckedFile: true,
			uncheckedCount: 0,
			totalErrors: 0,
			totalWarnings: 0,
			totalSuppressed: 0,
		});
		expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
	});

	describe("after the hide delay, a state that is not clean still draws", () => {
		const settled = () => {
			clean();
			renderWidget(120, theme, hide);
			vi.advanceTimersByTime(delay);
			expect(renderWidget(120, theme, hide)).toEqual([]);
		};

		it("an error", () => {
			settled();
			recordDiagnostics("/repo/b.ts", [
				{ severity: "error", semantic: "blocking", message: "x", line: 1 },
			]);
			expect(visibleFrame(renderWidget(120, theme, hide))).toContain("1E");
		});

		it("an unchecked file", () => {
			settled();
			recordDiagnostics("/repo/b.ts", [], undefined, undefined, {
				reason: "no primary checker is enabled for this kind",
			});
			expect(visibleFrame(renderWidget(120, theme, hide))).toContain(
				"1 unchecked",
			);
		});

		it("a language server that is spawning", () => {
			settled();
			recordLsp("typescript-language-server", process.cwd(), "spawn_start");
			expect(visibleFrame(renderWidget(120, theme, hide))).toContain("LSP↑");
		});
	});

	describe("a suppressed finding", () => {
		let env: ReturnType<typeof setupTestEnvironment>;
		const priorHome = process.env.PI_LENS_HOME;
		const content = "const bad = true;\n";
		const finding = {
			tool: "eslint",
			rule: "no-constant-condition",
			message: "Unexpected constant condition",
			line: 1,
		};

		beforeEach(() => {
			env = setupTestEnvironment("pi-lens-hide-clear-");
			process.env.PI_LENS_HOME = env.tmpDir;
			_resetStateCacheForTests();
		});
		afterEach(() => {
			clearWidgetState();
			_resetStateCacheForTests();
			if (priorHome === undefined) delete process.env.PI_LENS_HOME;
			else process.env.PI_LENS_HOME = priorHome;
			env.cleanup();
		});

		it("keeps the widget drawn after the hide delay", () => {
			const file = path.join(env.tmpDir, "fixture.ts");
			nodeFs.writeFileSync(file, content);
			setSessionLanguages(["jsts"]);
			// A completed check, so the header alone reads `✓ clean`: only the
			// suppressed count keeps the widget drawn.
			recordRunner(file, "type-safety", "succeeded", 0);
			recordDiagnostics(file, [{ ...finding, severity: "error" }]);
			markDisposition(
				env.tmpDir,
				{ ...finding, cwd: env.tmpDir, filePath: file, content },
				"false-positive",
			);
			expect(getWidgetSummary().totalSuppressed).toBe(1);
			expect(getWidgetSummary().totalErrors).toBe(0);
			expect(visibleFrame(renderWidget(120, theme))).toContain("✓ clean");

			renderWidget(120, theme, hide);
			vi.advanceTimersByTime(delay);
			expect(visibleFrame(renderWidget(120, theme, hide))).toContain(
				"suppressed: 1",
			);
		});
	});

	it("fires no repaint after the store is cleared, and a later clean render starts a fresh delay", () => {
		clean();
		const repaint = vi.fn();
		setRenderCallback(repaint);
		renderWidget(120, theme, hide);
		vi.advanceTimersByTime(delay - 1000);
		clearWidgetState();
		setRenderCallback(repaint);
		vi.advanceTimersByTime(delay * 2);
		expect(repaint).toHaveBeenCalledTimes(0);

		clean();
		repaint.mockClear();
		renderWidget(120, theme, hide);
		vi.advanceTimersByTime(delay - 1);
		expect(renderWidget(120, theme, hide).length).toBeGreaterThan(0);
		vi.advanceTimersByTime(1);
		expect(repaint).toHaveBeenCalledTimes(1);
		expect(renderWidget(120, theme, hide)).toEqual([]);
	});

	// Recurrence: PR #5725 r1 (CodeRabbit). A file with a completed snapshot
	// and a failed formatter has no error or warning, so the gate read it as
	// clean and hid the `fmt-failed` row the user needs.
	it("keeps drawing a failed-formatter row after the hide delay", () => {
		clean();
		recordFormatter("/repo/a.ts", "biome", false, false);
		expect(visibleFrame(renderWidget(120, theme, hide))).toContain("x a.ts");
		vi.advanceTimersByTime(delay * 2);
		expect(visibleFrame(renderWidget(120, theme, hide))).toContain("x a.ts");
		expect(visibleFrame(renderWidget(60, theme, hide))).toContain(
			"fmt-failed:biome",
		);
	});

	it("arms no timer and keeps drawing when hideWhenClean is off", () => {
		clean();
		const before = vi.getTimerCount();
		expect(visibleFrame(renderWidget(120, theme))).toContain("✓ clean");
		expect(vi.getTimerCount()).toBe(before);
		vi.advanceTimersByTime(delay * 2);
		expect(visibleFrame(renderWidget(120, theme))).toContain("✓ clean");
	});

	it("hides the compact summary after the delay", () => {
		clean();
		const opts = { compact: true, hideWhenClean: true } as const;
		expect(visibleFrame(renderWidget(120, theme, opts))).toContain("✓ clean");
		vi.advanceTimersByTime(delay);
		expect(renderWidget(120, theme, opts)).toEqual([]);
	});

	describe("a resumed session", () => {
		let env: ReturnType<typeof setupTestEnvironment>;

		beforeEach(() => {
			env = setupTestEnvironment("pi-lens-hide-resume-");
		});
		afterEach(() => {
			clearWidgetState();
			env.cleanup();
		});

		it("shows ✓ clean for the full delay after the store restores a clean sidecar, then hides", async () => {
			// A restore starts a session, which refuses the small order tokens
			// that other cases here write with: this case takes its own module.
			vi.resetModules();
			const own = await import("../../clients/widget-state.js");
			const file = path.join(env.tmpDir, "a.ts");
			nodeFs.writeFileSync(file, "export {};\n");
			own.setSessionLanguages(["jsts"]);
			own.recordRunner(file, "type-safety", "succeeded", 0);
			own.recordDiagnostics(file, []);
			// The previous session hid its clean widget before it saved.
			own.renderWidget(120, theme, hide);
			vi.advanceTimersByTime(delay);
			expect(own.renderWidget(120, theme, hide)).toEqual([]);
			const saved = own.exportWidgetState();

			await own.widgetStore.restore(beginScope({ role: "primary" }), saved, {
				reason: "resume",
				source: "own-sidecar",
				savedAt: nodeFs.statSync(file).mtimeMs + 1000,
				sessionManager: undefined,
				cwd: env.tmpDir,
			});

			expect(own.getFileDiagnosticSummaries().map((f) => f.filePath)).toEqual([
				file,
			]);
			expect(visibleFrame(own.renderWidget(120, theme, hide))).toContain(
				"✓ clean",
			);
			vi.advanceTimersByTime(delay - 1);
			expect(visibleFrame(own.renderWidget(120, theme, hide))).toContain(
				"✓ clean",
			);
			vi.advanceTimersByTime(1);
			expect(own.renderWidget(120, theme, hide)).toEqual([]);
		});
	});
});

// #3959: opt-in one-line widget summary (ui.compactWidget / --lens-compact-widget).
describe("renderWidget compact summary (#3959)", () => {
	const summaryFixture = () => {
		const filePath = `${process.cwd()}/compact-widget.ts`;
		setSessionLanguages(["css", "html", "json", "jsts", "markdown", "shell"]);
		recordRunner(filePath, "type-safety", "failed", 1);
		recordDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "blocking",
				message: "blocking detail that must not render",
				line: 2278,
				rule: "typescript:2451",
			},
			{
				severity: "warning",
				message: "warning detail that must not render",
				line: 497,
				rule: "ts-react-antipatterns",
			},
		]);
		return filePath;
	};

	it("renders exactly one line: the summary header with languages and totals", () => {
		summaryFixture();

		const lines = renderWidget(120, theme, { compact: true });

		expect(lines).toHaveLength(1);
		const header = lines[0] ?? "";
		expect(header).toContain("pi-lens");
		expect(header).toContain("css html json jsts markdown shell");
		expect(header).toContain("1E");
		expect(header).toContain("1W");
		// No file rows, no blocker details in compact mode.
		expect(header).not.toContain("compact-widget.ts");
		expect(header).not.toContain("blocking detail that must not render");
		expect(header).not.toContain("warning detail that must not render");
		expect(visibleWidth(header)).toBeLessThanOrEqual(120);
	});

	// #3959 review 1: narrow mode must not rely on whole-line tail truncation —
	// it swallows the totals, which are this line's primary datum. The language
	// text is what gets truncated.
	it("keeps totals visible in narrow mode while language text is truncated", () => {
		summaryFixture();

		const lines = renderWidget(40, theme, { compact: true });

		expect(lines).toHaveLength(1);
		const header = lines[0] ?? "";
		expect(header).toContain("1E");
		expect(header).toContain("1W");
		expect(header).not.toContain("css html json jsts markdown shell");
		expect(visibleWidth(header)).toBeLessThanOrEqual(40);
	});

	// #3959 review 2: compact narrow mode keeps the LSP spawning state too,
	// or it would diverge from wide-mode behavior.
	it("keeps the LSP spawning chip in compact narrow mode", () => {
		summaryFixture();
		recordLsp("typescript", "/repo", "spawn_start");

		const lines = renderWidget(40, theme, { compact: true });

		expect(lines).toHaveLength(1);
		const header = lines[0] ?? "";
		expect(header).toContain("LSP↑");
		expect(header).toContain("1E");
		expect(header).toContain("1W");
		expect(visibleWidth(header)).toBeLessThanOrEqual(40);
	});

	it("keeps the default multi-line rendering when compact is off", () => {
		summaryFixture();

		const lines = renderWidget(120, theme);

		expect(lines.length).toBeGreaterThan(1);
		expect(lines.join("\n")).toContain("compact-widget.ts");
	});
});

// A left click on the widget's header row collapses the body. The header is the
// click target, so it stays byte-identical in both states and one dim hint line
// stands in for every row below it.
describe("renderWidget collapsed body", () => {
	const bodyFixture = () => {
		const filePath = `${process.cwd()}/collapsed-widget.ts`;
		setSessionLanguages(["jsts"]);
		recordRunner(filePath, "type-safety", "failed", 1);
		recordDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "blocking",
				message: "blocking detail that collapsing hides",
				line: 2278,
				rule: "typescript:2451",
			},
		]);
	};

	// Both layouts: wide packs the file rows into one line, narrow stacks them
	// under the header, and the collapse has to answer for either body.
	for (const width of [120, 50] as const) {
		it(`keeps the header plus one hint line at width ${width}`, () => {
			bodyFixture();
			const expanded = renderWidget(width, theme);
			expect(expanded.length).toBeGreaterThan(1);

			const collapsed = renderWidget(width, theme, { collapsed: true });

			expect(collapsed).toHaveLength(2);
			expect(collapsed[0]).toBe(expanded[0]);
			const hint = visibleLine(collapsed[1] ?? "");
			// Expanded carries its own hint row (#6147), so the hidden count is
			// every expanded row below the header, that hint excluded.
			expect(hint).toContain(`${expanded.length - 2} more line`);
			expect(hint).toContain("click to expand");
			expect(visibleWidth(collapsed[1] ?? "")).toBeLessThanOrEqual(width);
			// Nothing the expanded body showed survives the collapse.
			expect(visibleFrame(collapsed)).not.toContain("collapsed-widget.ts");
			expect(visibleFrame(collapsed)).not.toContain(
				"blocking detail that collapsing hides",
			);
		});
	}

	// #6147: the expanded frame answers the collapsed hint with its own dim
	// line, so a click's second half is discoverable without guessing. The
	// header is the click target and must stay byte-identical in both states.
	it("ends the expanded frame with a collapse hint over an unchanged header", () => {
		bodyFixture();

		const expanded = renderWidget(120, theme);
		const collapsed = renderWidget(120, theme, { collapsed: true });

		expect(collapsed[0]).toBe(expanded[0]);
		expect(visibleLine(collapsed[1] ?? "")).toContain("click to expand");
		const hint = expanded.at(-1) ?? "";
		expect(visibleLine(hint)).toContain("└─ click to collapse");
		expect(visibleWidth(hint)).toBeLessThanOrEqual(120);
		expect(visibleFrame(expanded.slice(0, -1))).toContain(
			"collapsed-widget.ts",
		);
	});

	// Recurrence prevented: a plural-only hint, `1 more lines`. The width cases
	// above check `more line`, a prefix of `more lines`, so they pass on both
	// spellings. Only a body with exactly one hidden row pins the singular.
	it("reads the singular hint when one row is hidden", () => {
		const filePath = `${process.cwd()}/collapsed-warning.ts`;
		recordDiagnostics(filePath, [
			{ severity: "warning", line: 4, rule: "no-console", message: "w" },
		]);
		// Header, the one body row, and the expanded collapse hint (#6147).
		expect(renderWidget(120, theme)).toHaveLength(3);

		const collapsed = renderWidget(120, theme, { collapsed: true });

		expect(collapsed).toHaveLength(2);
		const hint = visibleLine(collapsed[1] ?? "");
		expect(hint).toContain("1 more line (click to expand)");
		expect(hint).not.toContain("1 more lines");
	});

	// #3959's one-line summary already answers "show me only the header"; a
	// collapse state on top of it must not add a second line back.
	it("leaves the compact summary as one line when compact is on", () => {
		bodyFixture();

		const lines = renderWidget(120, theme, {
			compact: true,
			collapsed: true,
		});

		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("1E");
		expect(visibleFrame(lines)).not.toContain("click to expand");
	});

	// An LSP-only session at wide width renders the header alone. A hint line
	// there would make a collapse GROW the widget.
	it("adds no hint line when the header is the whole body", () => {
		recordLsp("typescript", "/repo", "spawn_start");

		// #6147: the expanded hint obeys the same header-only rule.
		const expanded = renderWidget(120, theme);
		expect(expanded).toHaveLength(1);
		expect(visibleFrame(expanded)).not.toContain("click to collapse");

		const lines = renderWidget(120, theme, { collapsed: true });

		expect(lines).toHaveLength(1);
		expect(visibleFrame(lines)).toContain("LSP↑");
		expect(visibleFrame(lines)).not.toContain("click to expand");
	});

	it("draws nothing for an empty store", () => {
		expect(renderWidget(120, theme, { collapsed: true })).toEqual([]);
	});

	// #6049 review 1: the #2275 delivery cap charges rows the human actually saw,
	// so a collapsed frame must not mark a drift row as delivered.
	it("does not charge a hidden dependency-drift row to the delivery cap", () => {
		const filePath = `${process.cwd()}/collapsed-drift.ts`;
		recordDiagnostics(
			filePath,
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "drift-demoted row",
					line: 12,
					tool: "lsp",
				},
			],
			1,
		);
		markWidgetFileBlockersStale(filePath, "dependency-drift");
		drainRenderedDependencyDriftFilePaths();

		expect(visibleFrame(renderWidget(120, theme))).toContain(
			"drift-demoted row",
		);
		expect(drainRenderedDependencyDriftFilePaths()).toHaveLength(1);

		const collapsed = renderWidget(120, theme, { collapsed: true });
		expect(visibleFrame(collapsed)).not.toContain("drift-demoted row");
		expect(drainRenderedDependencyDriftFilePaths()).toEqual([]);
	});
});

// Recurrence prevented: #5258. The footer's `✓ clean` gated only on a stored
// final snapshot, and a final snapshot of "no findings" is also what a file no
// check completed on leaves behind (`--no-lsp` TypeScript, a generated file),
// so the footer claimed clean over the very write whose tool result said
// `⚠ … unconfirmed`. The verdict reaches the record through
// `recordDiagnostics`'s `unchecked` argument.
describe("a file no check completed on is not clean in the footer (#5258)", () => {
	const reason = "no primary checker is enabled for this kind";

	it("withholds ✓ clean and names the reason, until a completed check retires it", () => {
		recordDiagnostics("/repo/checked.ts", []);
		expect(renderWidget(120, theme).join("\n")).toContain("✓ clean");

		recordDiagnostics("/repo/open.ts", [], undefined, undefined, { reason });
		const frame = renderWidget(120, theme).join("\n");
		expect(frame).not.toContain("✓ clean");
		expect(frame).toContain("1 unchecked");
		expect(frame).toContain(`open.ts: ${reason}`);

		recordDiagnostics("/repo/open.ts", []);
		expect(renderWidget(120, theme).join("\n")).toContain("✓ clean");
	});

	// #5460 review F1: the unchecked line named its file by basename, so two
	// same-named unchecked files read `⚠ index.ts: …` above rows labelled
	// `a/index.ts` and `b/index.ts`. The line names the row its reason belongs to.
	it("names the unchecked file by its row label when a same-named file shares its basename", () => {
		const observed = Date.now() - 5_000;
		recordDiagnostics("/repo/a/index.ts", [], undefined, observed, { reason });
		recordDiagnostics("/repo/b/index.ts", [], undefined, observed + 100, {
			reason,
		});

		const frame = visibleFrame(renderWidget(120, theme));

		expect(frame).toContain(`⚠ b/index.ts: ${reason}`);
		expect(frame).not.toContain(`⚠ index.ts: ${reason}`);
	});

	it("keeps a file's findings ahead of its unchecked mark", () => {
		recordDiagnostics(
			"/repo/found.ts",
			[{ severity: "error", semantic: "blocking", message: "boom", line: 1 }],
			undefined,
			undefined,
			{ reason },
		);
		const frame = renderWidget(120, theme).join("\n");
		expect(frame).toContain("1E");
		expect(frame).not.toContain("unchecked");
	});

	it("a full scan's correlated commit keeps every unchecked reason; a confirmed scan result retires it", () => {
		// Recurrence prevented: #5285 review F3, verify r1 N1 and r3 (CodeRabbit,
		// Greptile). A `lens_diagnostics` full scan commits every file through
		// `reconcileCorrelatedScanDiagnostics`, confirmed or not. Clearing every
		// reason there turned a `--no-lsp` file's `⚠ 1 unchecked` into `✓ clean`
		// (N1); clearing the in-flight one did the same for a file whose language
		// server timed out in the scan (r3). F3's stale "still running" line is
		// retired by the scan result that confirms the file.
		for (const [file, reason] of [
			["/repo/lib.rs", IN_FLIGHT_REASON],
			["/repo/index.ts", noPrimaryCheckerReason(false)],
		] as const) {
			clearWidgetState();
			recordDiagnostics(file, [], undefined, undefined, { reason });
			reconcileCorrelatedScanDiagnostics(file, []);
			const kept = renderWidget(120, theme).join("\n");
			expect(kept).toContain("1 unchecked");
			expect(kept).toContain(`${path.basename(file)}: ${reason}`);
			expect(kept).not.toContain("✓ clean");

			// A scan an LSP server confirmed answers for the file.
			reconcileScanDiagnostics(file, [], true);
			const confirmed = renderWidget(120, theme).join("\n");
			expect(confirmed).not.toContain("unchecked");
			expect(confirmed).toContain("✓ clean");
		}
	});

	it("marks the vertical row and the compact header, not only the wide frame", () => {
		recordDiagnostics("/repo/open.ts", [], undefined, undefined, { reason });
		expect(renderWidget(60, theme).join("\n")).toContain("unchecked");
		expect(renderWidget(60, theme, { compact: true }).join("\n")).toContain(
			"1 unchecked",
		);
	});

	it("survives a resume, and a snapshot older than the field reads as before", () => {
		recordDiagnostics("/repo/open.ts", [], undefined, undefined, { reason });
		const saved = JSON.parse(JSON.stringify(exportWidgetState()));
		expect(saved.files[0].uncheckedReason).toBe(reason);
		clearWidgetState();
		expect(importWidgetState(saved)).toBe(true);
		expect(renderWidget(120, theme).join("\n")).toContain("1 unchecked");

		// A record the previous build saved has no such key: it parses and is
		// read as checked, the only thing it can say.
		clearWidgetState();
		const older = JSON.parse(JSON.stringify(saved));
		delete older.files[0].uncheckedReason;
		expect(importWidgetState(older)).toBe(true);
		expect(renderWidget(120, theme).join("\n")).toContain("✓ clean");
		expect(visibleFrame(renderWidget(60, theme))).toContain("✓ open.ts");
	});
});

// Recurrence prevented: #5287 (and #5258's remaining footer case). A kindless
// or generated file left a final snapshot with no finding, and the footer
// counted it as a clean file: `pi-lens ✓ clean` over a session whose only file
// no check could ever cover, plus a `✓ notes.zzz clean` row. The cache-only
// reports read the same record through `getFileDiagnosticSummaries`, which
// dropped the reason, so `lens_diagnostics` opened with "No issues ... ✓".
describe("a file no check can ever cover (#5287)", () => {
	const inapplicable = { reason: "no analyzer handles this file type" };
	const flagged = { ...inapplicable, inapplicable: true as const };

	it("neither draws a row nor stands for a clean session in the footer", () => {
		recordDiagnostics("/repo/notes.zzz", [], undefined, undefined, flagged);
		for (const width of [120, 60]) {
			const frame = renderWidget(width, theme).join("\n");
			expect(frame, `width ${width}`).not.toContain("✓");
			expect(frame, `width ${width}`).not.toContain("notes.zzz");
			expect(frame, `width ${width}`).not.toContain("unchecked");
		}
		expect(
			renderWidget(60, theme, { compact: true }).join("\n"),
			"compact",
		).not.toContain("✓");

		// A completed check elsewhere is what earns `✓ clean`; the kindless file
		// still draws nothing.
		recordDiagnostics("/repo/checked.ts", []);
		const mixed = renderWidget(120, theme).join("\n");
		expect(mixed).toContain("✓ clean");
		expect(mixed).not.toContain("notes.zzz");
	});

	// Recurrence prevented: #5391 review B3. format-service records a formatter
	// run for a generated file, which earns a row, and the header then read
	// `✓ clean` with no completed check anywhere in the session.
	it("a formatter row for a file no check can cover does not earn the header's clean", () => {
		recordFormatter("/repo/gen.ts", "biome", true, true);
		recordDiagnostics("/repo/gen.ts", [], undefined, undefined, flagged);
		for (const opts of [undefined, { compact: true }]) {
			const frame = renderWidget(120, theme, opts).join("\n");
			expect(frame, JSON.stringify(opts)).not.toContain("✓ clean");
		}
		expect(renderWidget(120, theme).join("\n")).toContain("gen.ts");

		recordDiagnostics("/repo/checked.ts", []);
		expect(renderWidget(120, theme).join("\n")).toContain("✓ clean");
	});

	// Recurrence prevented: #5258 r7. The header withheld `✓ clean`, and the
	// narrow frame's row for the same file read `✓ gen.ts  fmt:biome clean`:
	// the row's dot and word were the fall-through after the coverable
	// unchecked case, so a formatted file nothing analysed read clean.
	it.each([
		["a generated file", { changed: true, success: true }, "· gen.ts"],
		["a failed format", { changed: false, success: false }, "x gen.ts"],
	])(
		"the vertical row names the reason, never clean (%s)",
		(_name, run, lead) => {
			recordFormatter("/repo/gen.ts", "biome", run.changed, run.success);
			recordDiagnostics("/repo/gen.ts", [], undefined, undefined, flagged);
			const row = visibleFrame(renderWidget(69, theme))
				.split("\n")
				.find((line) => line.includes("gen.ts"));
			expect(row?.trimStart().startsWith(lead), row).toBe(true);
			expect(row).toContain(inapplicable.reason);
			expect(row).not.toContain("✓");
			expect(row).not.toContain("clean");
		},
	);

	// The same fall-through drew a formatted file's next edit as clean while its
	// checks were still running: a runner completion drops the final snapshot.
	it("a formatted file's vertical row reads pending until its check completes", () => {
		const rowOf = () =>
			visibleFrame(renderWidget(69, theme))
				.split("\n")
				.find((line) => line.includes("a.ts")) ?? "";
		recordFormatter("/repo/a.ts", "biome", true, true);
		recordDiagnostics("/repo/a.ts", [], undefined, undefined, {
			reason: "no primary checker is enabled for this kind",
		});
		recordRunner("/repo/a.ts", "tree-sitter", "succeeded", 0);
		expect(rowOf().trimStart().startsWith("· a.ts"), rowOf()).toBe(true);
		expect(rowOf()).toContain("pending");
		expect(rowOf()).not.toContain("clean");
		// The last run's reason is not this run's answer.
		expect(rowOf()).not.toContain("no primary checker");

		recordDiagnostics("/repo/a.ts", []);
		expect(rowOf().trimStart().startsWith("✓ a.ts"), rowOf()).toBe(true);
		expect(rowOf()).toContain("clean");
	});

	it("still draws a finding the file holds", () => {
		recordDiagnostics(
			"/repo/gen.ts",
			[{ severity: "warning", semantic: "warning", message: "w", line: 1 }],
			undefined,
			undefined,
			flagged,
		);
		const frame = renderWidget(120, theme).join("\n");
		expect(frame).toContain("1W");
		expect(frame).toContain("gen.ts");
	});

	it("projects the reason for every unchecked file, covered or not", () => {
		recordDiagnostics("/repo/notes.zzz", [], undefined, undefined, flagged);
		recordDiagnostics("/repo/a.lua", [], undefined, undefined, {
			reason: "no primary checker is enabled for this kind",
		});
		recordDiagnostics("/repo/checked.ts", []);
		const reasons = Object.fromEntries(
			getFileDiagnosticSummaries().map((s) => [
				path.basename(s.filePath),
				s.uncheckedReason ?? "none",
			]),
		);
		expect(reasons).toEqual({
			"notes.zzz": inapplicable.reason,
			"a.lua": "no primary checker is enabled for this kind",
			"checked.ts": "none",
		});
	});

	it("a later write retires the flag with the reason, and a covered reason drops it", () => {
		recordDiagnostics("/repo/f.ts", [], undefined, undefined, flagged);
		recordDiagnostics("/repo/f.ts", [], undefined, undefined, {
			reason: "the primary check is still running",
		});
		expect(renderWidget(120, theme).join("\n")).toContain("1 unchecked");

		recordDiagnostics("/repo/f.ts", []);
		expect(getFileDiagnosticSummaries()[0]?.uncheckedReason).toBeUndefined();
		expect(exportWidgetState().files[0]).not.toHaveProperty(
			"uncheckedInapplicable",
		);
	});

	it("survives a resume; a snapshot with a reason and no flag stays coverable", () => {
		recordDiagnostics("/repo/notes.zzz", [], undefined, undefined, flagged);
		const saved = JSON.parse(JSON.stringify(exportWidgetState()));
		expect(saved.files[0]).toMatchObject({
			uncheckedReason: inapplicable.reason,
			uncheckedInapplicable: true,
		});
		clearWidgetState();
		expect(importWidgetState(saved)).toBe(true);
		// Recurrence prevented: #5391 review F7. An import that dropped the flag
		// read the kindless file back as coverable, drawing `⚠ 1 unchecked`.
		const resumed = renderWidget(120, theme).join("\n");
		expect(resumed).not.toContain("✓");
		expect(resumed).not.toContain("unchecked");
		expect(getFileDiagnosticSummaries()[0]?.uncheckedReason).toBe(
			inapplicable.reason,
		);

		// The build before the flag stored a reason only for a coverable file.
		clearWidgetState();
		const older = JSON.parse(JSON.stringify(saved));
		delete older.files[0].uncheckedInapplicable;
		expect(importWidgetState(older)).toBe(true);
		expect(renderWidget(120, theme).join("\n")).toContain("1 unchecked");
	});
});

// The widget header and the `pi-lens-issues` status come from one tally. These
// cases pin the projection's fields to what the header actually draws, so a
// future header change cannot leave the status counting on its own.
describe("getWidgetSummary", () => {
	it("reports the same counts the header draws for errors and warnings", () => {
		recordDiagnostics("/repo/summary.ts", [
			{
				severity: "error",
				semantic: "blocking",
				message: "blocking",
				line: 1,
				rule: "typescript:1",
			},
			{
				severity: "warning",
				message: "warning",
				line: 2,
				rule: "ts-react-antipatterns",
			},
		]);

		const bag = getWidgetSummary();
		expect(bag).toMatchObject({
			totalBlocking: 1,
			totalErrors: 1,
			totalWarnings: 1,
			totalSuppressed: 0,
			hasPendingAnalysis: false,
			uncheckedCount: 0,
			hasRenderableCheckedFile: true,
			hasFiles: true,
		});
		const header = renderWidget(120, theme)[0] ?? "";
		expect(header).toContain(`●${bag.totalErrors}E`);
		expect(header).toContain(`!${bag.totalWarnings}W`);
	});

	it("reports clean only when the header draws ✓ clean", () => {
		recordDiagnostics("/repo/clean.ts", []);

		const bag = getWidgetSummary();
		expect(bag.hasPendingAnalysis).toBe(false);
		expect(bag.uncheckedCount).toBe(0);
		expect(bag.hasRenderableCheckedFile).toBe(true);
		expect(renderWidget(120, theme).join("\n")).toContain("✓ clean");
	});

	it("reports the unchecked count the header draws", () => {
		recordDiagnostics("/repo/unchecked.ts", [], undefined, undefined, {
			reason: "no primary checker is enabled for this kind",
		});

		const bag = getWidgetSummary();
		expect(bag.uncheckedCount).toBe(1);
		expect(renderWidget(120, theme).join("\n")).toContain("⚠ 1 unchecked");
	});

	it("reports no files and no clean claim on an empty store", () => {
		const bag = getWidgetSummary();
		expect(bag.hasFiles).toBe(false);
		expect(bag.totalErrors).toBe(0);
		expect(bag.totalWarnings).toBe(0);
		// A record with no final snapshot is unfinished evidence, not clean.
		recordFormatter("/repo/formatted.ts", "prettier", false, true);
		expect(getWidgetSummary().hasPendingAnalysis).toBe(true);
	});
});

describe("clearWidgetState notifies the activation listener (#5588)", () => {
	it("publishes the reset emptiness even though the render callback is dropped", () => {
		const listener = vi.fn();
		setWidgetChangeCallback(listener);
		try {
			recordDiagnostics("/repo/reset.ts", [
				{
					severity: "error",
					semantic: "blocking",
					message: "blocking",
					line: 1,
					rule: "typescript:1",
				},
			]);
			listener.mockClear();

			clearWidgetState();

			expect(listener).toHaveBeenCalledTimes(1);
		} finally {
			clearWidgetChangeCallback(listener);
		}
	});

	it("a throwing store-change listener cannot break the write", () => {
		const listener = vi.fn(() => {
			throw new Error("projection failed");
		});
		setWidgetChangeCallback(listener);
		try {
			expect(() =>
				recordDiagnostics("/repo/throwing-listener.ts", [
					{
						severity: "error",
						semantic: "blocking",
						message: "blocking",
						line: 1,
						rule: "typescript:1",
					},
				]),
			).not.toThrow();
			expect(listener).toHaveBeenCalled();
			expect(getFileDiagnostics("/repo/throwing-listener.ts")).toHaveLength(1);
		} finally {
			clearWidgetChangeCallback(listener);
		}
	});
});

// #5588 review: four writers moved from the render callback to
// `requestRender()` had no test. Swapping any one of them back to
// `requestRenderFn?.()` stayed green, so the store-change feed that the
// `pi-lens-issues` footer relies on could silently stop for that writer. One
// listener-call test per writer, through the real store, pins each move.
describe("every store writer notifies the activation listener (#5588)", () => {
	it("importWidgetState notifies the listener when it imports a snapshot", () => {
		recordDiagnostics("/repo/import-listener.ts", [
			{
				severity: "error",
				semantic: "blocking",
				message: "blocking",
				line: 1,
				rule: "typescript:1",
			},
		]);
		const snapshot = exportWidgetState();
		clearWidgetState();
		const listener = vi.fn();
		setWidgetChangeCallback(listener);
		try {
			expect(importWidgetState(snapshot)).toBe(true);
			expect(getFileDiagnostics("/repo/import-listener.ts")).toHaveLength(1);
			expect(listener).toHaveBeenCalledTimes(1);
		} finally {
			clearWidgetChangeCallback(listener);
		}
	});

	it("reconcileStaleWidgetDependencyBlockers notifies the listener when a dependency drift demotes a finding", async () => {
		const tmpDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-listener-reconcile-"),
		);
		try {
			const consumer = path.join(tmpDir, "consumer.ts");
			const dep = path.join(tmpDir, "dep.ts");
			await fs.writeFile(dep, "export const x = 1;\n");
			await fs.writeFile(
				consumer,
				'import { x } from "./dep.js";\nexport const y = x;\n',
			);
			recordDiagnostics(
				consumer,
				[
					{
						severity: "error",
						semantic: "blocking",
						message: "type error",
						tool: "lsp",
					},
				],
				1,
				Date.now() - 60_000,
			);
			const future = new Date(Date.now() + 60_000);
			await fs.utimes(dep, future, future);

			const listener = vi.fn();
			setWidgetChangeCallback(listener);
			try {
				const { demoted } =
					await reconcileStaleWidgetDependencyBlockers(tmpDir);
				expect(demoted).toBe(1);
				expect(listener).toHaveBeenCalledTimes(1);
			} finally {
				clearWidgetChangeCallback(listener);
			}
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("markWidgetFileBlockersStale notifies the listener when it marks a file's blockers stale", () => {
		recordDiagnostics(
			"/repo/mark-listener.ts",
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "type error",
					tool: "lsp",
				},
			],
			1,
			Date.now() - 60_000,
		);
		const listener = vi.fn();
		setWidgetChangeCallback(listener);
		try {
			expect(
				markWidgetFileBlockersStale(
					"/repo/mark-listener.ts",
					"dependency-drift",
				),
			).toBe(true);
			expect(listener).toHaveBeenCalledTimes(1);
		} finally {
			clearWidgetChangeCallback(listener);
		}
	});

	it("retireWidgetDependencyDriftBlockers notifies the listener when it retires a demoted finding", () => {
		recordDiagnostics(
			"/repo/retire-listener.ts",
			[
				{
					severity: "error",
					semantic: "blocking",
					message: "type error",
					tool: "lsp",
				},
			],
			1,
			Date.now() - 60_000,
		);
		expect(
			markWidgetFileBlockersStale(
				"/repo/retire-listener.ts",
				"dependency-drift",
			),
		).toBe(true);
		const listener = vi.fn();
		setWidgetChangeCallback(listener);
		try {
			expect(
				retireWidgetDependencyDriftBlockers("/repo/retire-listener.ts"),
			).toBe(true);
			expect(listener).toHaveBeenCalledTimes(1);
		} finally {
			clearWidgetChangeCallback(listener);
		}
	});
});

// Recurrence prevented: #5258, PR #6078 verify F1 and F2. A formatter-only record whose
// snapshot was final and carried no reason read `✓ clean` once restored, though
// no check completed on the file. Two writers made that shape: every release
// before 4.4.9 (no verdict, so no reason), and 4.6.0's mode=full correlated
// write, which finished a record no lane confirmed. The fixtures are the
// `exportWidgetState()` output of the tagged builds, produced by running the
// same sequence of store calls on `git archive v4.4.8` and `v4.6.0` (bundled
// with esbuild): recordFormatter then recordDiagnostics for `gen.ts` (with the
// unchecked reason in 4.6.0), recordFormatter then
// reconcileCorrelatedScanDiagnostics for `minted.ts` (4.6.0 only),
// recordFormatter, recordRunner(succeeded) and recordDiagnostics for
// `checked.ts`, and recordDiagnostics alone for `scanned.ts`.
describe("a record saved with a final snapshot and no proof of a check (#5258)", () => {
	const savedBy = (version: string) =>
		JSON.parse(
			nodeFs.readFileSync(
				path.resolve(
					__dirname,
					`../fixtures/widget-state/saved-v${version}.json`,
				),
				"utf8",
			),
		) as ReturnType<typeof exportWidgetState>;
	const finalOf = (name: string) =>
		getFileDiagnosticSummaries().find((f) => f.filePath.endsWith(name))
			?.hasFinalSnapshot;
	const rowOf = (name: string) =>
		visibleFrame(renderWidget(69, theme))
			.split("\n")
			.find((line) => line.includes(name)) ?? "";

	it("restores a v4.4.8 formatter-only record as pending, not clean", () => {
		expect(importWidgetState(savedBy("4.4.8"))).toBe(true);
		expect(finalOf("gen.ts")).toBe(false);
		expect(
			rowOf("gen.ts").trimStart().startsWith("· gen.ts"),
			rowOf("gen.ts"),
		).toBe(true);
		expect(rowOf("gen.ts")).toContain("pending");
		expect(rowOf("gen.ts")).not.toContain("clean");
		// A check's own final write clears it.
		recordDiagnostics("/repo/gen.ts", []);
		expect(finalOf("gen.ts")).toBe(true);
		expect(rowOf("gen.ts")).toContain("clean");
	});

	it("restores a v4.6.0 record that a full scan finished without a lane as pending", () => {
		expect(importWidgetState(savedBy("4.6.0"))).toBe(true);
		expect(finalOf("minted.ts")).toBe(false);
		expect(rowOf("minted.ts")).toContain("pending");
		expect(rowOf("minted.ts")).not.toContain("clean");
	});

	// The controls: three shapes the same builds wrote that are proven or are not
	// a formatter's record, which must come back as they were saved.
	it.each(["4.4.8", "4.6.0"])(
		"keeps a v%s record a runner or a confirmed scan finished final and clean",
		(version) => {
			expect(importWidgetState(savedBy(version))).toBe(true);
			expect(finalOf("checked.ts")).toBe(true);
			expect(rowOf("checked.ts")).toContain("✓ checked.ts");
			expect(rowOf("checked.ts")).toContain("clean");
			// A confirmed scan writes neither a formatter row nor a runner row.
			expect(finalOf("scanned.ts")).toBe(true);
		},
	);

	it("keeps the reason of a v4.6.0 record that has one", () => {
		expect(importWidgetState(savedBy("4.6.0"))).toBe(true);
		expect(finalOf("gen.ts")).toBe(true);
		expect(rowOf("gen.ts")).toContain("unchecked");
		expect(rowOf("gen.ts")).not.toContain("clean");
	});

	it("keeps a record that holds findings: only a check writes those", () => {
		const saved = savedBy("4.6.0");
		const finding = {
			tool: "biome",
			rule: "lint/x",
			message: "bad",
			line: 1,
			column: 1,
			severity: "error",
			semantic: "blocking",
			observedAt: 1,
		};
		const gen = saved.files.find((f) => f.filePath.endsWith("minted.ts"))!;
		gen.runners = [["biome", { status: "failed", count: 1 }]];
		gen.diagnostics = [finding];
		gen.allDiagnostics = [finding];
		expect(importWidgetState({ ...saved, files: [gen] })).toBe(true);
		expect(finalOf("minted.ts")).toBe(true);
		expect(rowOf("minted.ts")).toContain("1E");
	});

	// A failed format entry does not survive a restore, so the restored record
	// has no formatter row; the saved one still proves a formatter touched it.
	it("restores a record whose only formatter row failed as pending", () => {
		const saved = savedBy("4.4.8");
		const gen = saved.files.find((f) => f.filePath.endsWith("gen.ts"))!;
		gen.formatters = [["biome", { changed: false, success: false }]];
		expect(importWidgetState({ ...saved, files: [gen] })).toBe(true);
		expect(finalOf("gen.ts")).toBe(false);
	});
});

describe("the full scan's correlated write is not a check (#5258)", () => {
	const finalOf = (name: string) =>
		getFileDiagnosticSummaries().find((f) => f.filePath.endsWith(name))
			?.hasFinalSnapshot;
	const finding = {
		tool: "ast-grep-napi",
		rule: "no-x",
		message: "x is banned",
		line: 3,
		column: 1,
		severity: "error",
		semantic: "blocking",
	};

	// A record this write creates starts unfinished; its findings are still
	// stored and drawn, and the header counts them.
	it("stores a new file's findings without finishing it", () => {
		reconcileCorrelatedScanDiagnostics("/repo/new.ts", [finding]);
		expect(finalOf("new.ts")).toBe(false);
		expect(getFileDiagnostics("/repo/new.ts")).toHaveLength(1);
		const frame = visibleFrame(renderWidget(120, theme));
		expect(frame).toContain("1E");
		expect(frame).not.toContain("✓ clean");
	});

	// Recurrence prevented: the same commit finished a record a lane had already
	// confirmed through `reconcileScanDiagnostics`; that one must stay final.
	it("leaves a file a lane confirmed first final", () => {
		reconcileScanDiagnostics("/repo/lane.ts", [], true);
		reconcileCorrelatedScanDiagnostics("/repo/lane.ts", []);
		expect(finalOf("lane.ts")).toBe(true);
	});

	// Recurrence prevented: the guard the disposition seam used to carry inline
	// restored the flag after the commit, so the store-change listener (the
	// footer projection) was notified of a final snapshot first.
	it("never tells a listener the record is final", () => {
		recordFormatter("/repo/seen.ts", "biome", true, true);
		const seen: boolean[] = [];
		const listener = () => {
			seen.push(exportWidgetState().files[0].hasFinalDiagnosticsSnapshot);
		};
		setWidgetChangeCallback(listener);
		try {
			reconcileCorrelatedScanDiagnostics("/repo/seen.ts", []);
		} finally {
			clearWidgetChangeCallback(listener);
		}
		expect(seen.length).toBeGreaterThan(0);
		expect(seen).not.toContain(true);
	});

	it("never moves the clock of an unfinished record", () => {
		recordFormatter("/repo/fmt.ts", "biome", true, true);
		const before = exportWidgetState().files[0];
		reconcileCorrelatedScanDiagnostics(
			"/repo/fmt.ts",
			[],
			undefined,
			before.touchedAt + 5000,
		);
		const after = exportWidgetState().files[0];
		expect(after.hasFinalDiagnosticsSnapshot).toBe(false);
		expect(after.touchedAt).toBe(before.touchedAt);
	});
});

// #6746 / #6753: the commit gate compares a row's `answeredAt` with a record's
// age. Recurrence: the field stored but not read back, so a restored row states
// no answer and the record it superseded blocks again after a resume.
describe("a widget row's answeredAt survives the stored snapshot", () => {
	it("is written on export and read back on import", () => {
		recordDiagnostics("/repo/answered.ts", [], undefined, 1_000);
		const answered = widgetAnswerOf("/repo/answered.ts");
		const stored = JSON.stringify(exportWidgetState());
		clearWidgetState();
		expect(importWidgetState(JSON.parse(stored))).toBe(true);
		expect(answered).toEqual({ atMs: 1_000, clean: true });
		expect(widgetAnswerOf("/repo/answered.ts")).toEqual(answered);
	});
});

// Recurrence prevented (#6790 review F2/B3): the sentence about a finding's age
// was put before its message, so a one-row surface showed no message at all.
describe("a finding of unknown age (#4483)", () => {
	afterEach(() => clearWidgetState());

	it("shows the message first and a short label after it", async () => {
		const env = setupTestEnvironment("pi-lens-4483-widget-");
		try {
			const file = path.join(env.tmpDir, "a.sh");
			await fs.writeFile(file, "#!/bin/sh\nBAD_SH\n");
			recordDiagnostics(file, [
				{
					tool: "shellcheck",
					severity: "error",
					semantic: "blocking",
					line: 2,
					message: "Unexpected BAD_SH token ".repeat(8),
					originUnknown: "no-answer",
				} as never,
				{
					tool: "shellcheck",
					severity: "error",
					semantic: "blocking",
					line: 3,
					message: "A new one",
				},
			]);
			const row = renderWidget(80, theme)
				.map(stripTerminalSequences)
				.find((line) => line.includes("L2"));
			expect(row).toMatch(/Unexpected BAD_SH.* \(age unknown\)/);
			expect(row).not.toContain("does not know");
			expect(
				renderWidget(80, theme)
					.map(stripTerminalSequences)
					.find((line) => line.includes("L3")),
			).not.toContain("age unknown");

			const tool = createLensDiagnosticsTool(
				{ readCache: () => undefined } as never,
				() => env.tmpDir,
			);
			const result = (await tool.execute(
				"1",
				{ mode: "all" },
				new AbortController().signal,
				null as never,
				{ cwd: env.tmpDir } as never,
			)) as { content: Array<{ text: string }> };
			expect(result.content.map((c) => c.text).join("\n")).toMatch(
				/Unexpected BAD_SH.* \(age unknown\)/,
			);
		} finally {
			env.cleanup();
		}
	});
});
