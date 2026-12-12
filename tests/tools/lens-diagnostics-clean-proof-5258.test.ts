/**
 * #5258: `lens_diagnostics` says clean, in its text or its one-line summary,
 * only with positive proof that a check completed on every file it speaks for
 * (`cleanVerdict`, `clients/dispatch/types.ts`).
 *
 * Recurrence prevented: the 2026-11-13 clean-emitter matrix (probe P1, P2).
 * A mode=full sweep that did not answer for a file the session cache held as
 * checked printed `No issues across 1 file diagnosed this session. ✓` above
 * `⚠ LSP sweep: 0 file(s) confirmed via LSP, 1 unconfirmed`, and its summary
 * read `lens_diagnostics full — clean (1 files)`; a sweep that proved nothing
 * read `clean (0 files)`; the delta summary read `clean` with no file checked
 * and beside findings carried over from earlier in the session.
 *
 * Driven through the real tool and the real widget store; only the language
 * server process is doubled (`makeLspServiceDouble`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
	clearWidgetState,
	getFileDiagnosticSummaries,
	getWidgetSummary,
	reconcileStaleWidgetFiles,
	recordDiagnostics,
	recordFormatter,
	recordRunner,
	renderWidget,
} from "../../clients/widget-state.js";
import { formatIssuesStatus } from "../../clients/issues-status.js";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { cleanVerdict } from "../../clients/dispatch/types.js";

type SweepRow = Record<string, unknown>;

describe("lens_diagnostics claims clean only with proof (#5258)", () => {
	let tmp: string;
	let file: string;

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-5258-proof-").tmpDir);
		file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
	});

	afterEach(() => {
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	function tool(service: unknown) {
		return createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
		);
	}

	async function run(
		args: Record<string, unknown>,
		service: unknown,
		signal = new AbortController().signal,
	) {
		const lens = tool(service);
		const result = await lens.execute(
			"1",
			args,
			signal,
			null as never,
			{
				cwd: tmp,
			} as never,
		);
		const text = (result as { content: Array<{ text: string }> }).content
			.map((c) => c.text)
			.join("\n");
		const summary = lens
			.renderResult(result as never, { expanded: false }, {} as Theme, {
				args,
			})
			.render(400)
			.join("\n");
		return { text, summary };
	}

	const sweepOf = (rows: SweepRow[]) =>
		makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () =>
				rows.map((row) => ({
					filePath: file,
					diagnostics: [],
					count: 0,
					...row,
				})),
			),
		});

	it.each([
		["did not answer in time", { timedOut: true }],
		["errored", { error: "server crashed" }],
		["answered for the primary only", { unconfirmedServerIds: ["typos"] }],
	])(
		"a sweep that %s withholds the ✓ and the summary's clean for a checked file",
		async (_label, row) => {
			recordDiagnostics(file, []);
			const { text, summary } = await run(
				{ mode: "full", paths: [file] },
				sweepOf([row]),
			);
			expect(text).not.toContain("✓");
			expect(text).not.toContain("No issues across");
			expect(summary).toContain("lens_diagnostics full — unconfirmed");
			expect(summary).not.toContain("clean");
		},
	);

	it("a sweep cut short by its abort never reads clean", async () => {
		recordDiagnostics(file, []);
		const controller = new AbortController();
		const service = makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () => {
				controller.abort();
				return [{ filePath: file, diagnostics: [], count: 0 }];
			}),
		});
		const { text, summary } = await run(
			{ mode: "full", paths: [file] },
			service,
			controller.signal,
		);
		expect(text).toContain("Scan cancelled before completion");
		expect(text).not.toContain("✓");
		expect(summary).not.toContain("clean");
	});

	it("a sweep that proved nothing is not clean (0 files)", async () => {
		const { summary } = await run(
			{ mode: "full", paths: [file] },
			sweepOf([{ timedOut: true }]),
		);
		expect(summary).not.toContain("clean");
		expect(summary).toContain("unconfirmed");
	});

	it("a service with no workspace sweep is not clean", async () => {
		const { text, summary } = await run(
			{ mode: "full", paths: [file] },
			makeLspServiceDouble({}, { omit: ["runWorkspaceDiagnostics"] }),
		);
		expect(text).toContain("does not support project-wide");
		expect(summary).not.toContain("clean");
	});

	// The positive control for every case above: the same sweep, answered.
	it("a sweep that confirmed the file reads clean and counts it", async () => {
		const { summary } = await run(
			{ mode: "full", paths: [file] },
			sweepOf([{}]),
		);
		expect(summary).toContain("lens_diagnostics full — clean (1 files)");
	});

	it("a checked file no sweep row speaks for keeps its ✓", async () => {
		recordDiagnostics(file, []);
		const { text, summary } = await run(
			{ mode: "full", paths: [file] },
			sweepOf([]),
		);
		expect(text).toContain("No issues across 1 file diagnosed this session. ✓");
		expect(summary).toContain("lens_diagnostics full — clean (1 files)");
	});

	// #5554 r2 F3/B7: mode=all reads a session whose record an edit dropped as
	// inconclusive; mode=full kept the ✓ for the files left beside it.
	it("a cached file edited after its snapshot withholds the full-mode ✓", async () => {
		const other = path.join(tmp, "b.ts");
		fs.writeFileSync(other, "export const other = 2;\n");
		recordDiagnostics(file, []);
		recordDiagnostics(other, []);
		const later = new Date(Date.now() + 60_000);
		fs.utimesSync(other, later, later);
		const { text, summary } = await run(
			{ mode: "full", paths: [file, other] },
			sweepOf([]),
		);
		expect(text).not.toContain("✓");
		expect(summary).not.toContain("clean");
	});

	// #5554 r2 F3/B3: a snapshot still pending is not a completed check.
	it("a cached file whose snapshot is pending withholds the full-mode ✓", async () => {
		recordDiagnostics(file, []);
		recordRunner(file, "eslint", "done", 0);
		const { text, summary } = await run(
			{ mode: "full", paths: [file] },
			sweepOf([]),
		);
		expect(text).not.toContain("✓");
		expect(summary).not.toContain("clean");
	});

	// #5554 r2 B4: a swept error past the end of the file is demoted stale,
	// not gone; the summary read `clean (1 files)` beside it (CodeRabbit
	// PRRT_kwDORt8rec63Bg2K, the review's probe pI2 I3).
	it("a stale finding withholds the full-mode clean", async () => {
		const pastEof = {
			severity: 1,
			message: "Type 'string' is not assignable to type 'number'.",
			source: "ts",
			code: 2322,
			range: {
				start: { line: 39, character: 0 },
				end: { line: 39, character: 4 },
			},
		};
		const { summary } = await run(
			{ mode: "full", paths: [file] },
			sweepOf([{ diagnostics: [pastEof], count: 1 }]),
		);
		expect(summary).not.toContain("clean");
	});

	it("the delta summary never says clean: a delta checks nothing", async () => {
		const { text, summary } = await run({ mode: "delta" }, sweepOf([]));
		expect(text).toContain("No new findings in the current turn delta.");
		expect(summary).toContain("lens_diagnostics delta — no new findings");
		expect(summary).not.toContain("clean");
	});

	it("the delta summary does not read clean beside findings carried over", async () => {
		recordDiagnostics(file, [
			{
				tool: "typescript",
				rule: "ts:2322",
				message: "Type 'string' is not assignable to type 'number'.",
				line: 1,
				column: 1,
				severity: "error",
				semantic: "blocking",
			},
		]);
		const { text, summary } = await run({ mode: "delta" }, sweepOf([]));
		expect(text).toContain("carried over from earlier this session");
		expect(summary).not.toContain("clean");
	});

	// The producer each clean claim reads. Its findings clause is not yet
	// decisive on this tool's rendered surface (the header branch already
	// requires zero findings), so the producer is pinned here for the callers
	// slice 2 moves onto it (#5258).
	it("cleanVerdict refuses findings, an empty scope and a partial proof", () => {
		expect(cleanVerdict({ scope: 2, proven: 2, findings: 0 })).toBe(true);
		expect(cleanVerdict({ scope: 2, proven: 2, findings: 1 })).toBe(false);
		expect(cleanVerdict({ scope: 0, proven: 0, findings: 0 })).toBe(false);
		expect(cleanVerdict({ scope: 2, proven: 1, findings: 0 })).toBe(false);
	});

	// Recurrence prevented: #5258, PR #6078 verify F2. `reconcileCorrelatedScanDiagnostics`
	// committed every file a mode=full scan handed it, confirmed or not, and the
	// commit made the snapshot final: a formatted file no check had covered went
	// from `· pending` to `✓ clean` after any full scan, on master as well.
	describe("a file the full scan did not confirm stays unproven", () => {
		let other: string;

		beforeEach(() => {
			other = path.join(tmp, "b.ts");
			fs.writeFileSync(other, "export const other = 2;\n");
		});

		const rowOf = (name: string) =>
			stripTerminalSequences(
				renderWidget(69, { fg: (_c: string, s: string) => s }).join("\n"),
			)
				.split("\n")
				.find((line) => line.includes(name)) ?? "";

		const finalOf = (name: string) =>
			getFileDiagnosticSummaries().find((s) => s.filePath.endsWith(name))
				?.hasFinalSnapshot;

		it("a formatted file no lane confirmed reads pending, never clean", async () => {
			recordFormatter(file, "biome", true, true);
			recordFormatter(other, "biome", true, true);
			expect(rowOf("a.ts")).toContain("pending");
			// The sweep answers for b.ts only; a.ts is handed over unconfirmed.
			const { text, summary } = await run(
				{ mode: "full", paths: [file, other] },
				sweepOf([{ filePath: other }]),
			);
			expect(
				rowOf("a.ts").trimStart().startsWith("· a.ts"),
				rowOf("a.ts"),
			).toBe(true);
			expect(rowOf("a.ts")).toContain("pending");
			expect(rowOf("a.ts")).not.toContain("clean");
			expect(finalOf("a.ts")).toBe(false);
			expect(getWidgetSummary().hasPendingAnalysis).toBe(true);
			expect(formatIssuesStatus(getWidgetSummary()) ?? "").not.toContain(
				"clean",
			);
			expect(text).not.toContain("No issues across");
			expect(summary).not.toContain("clean");
			// The other surfaces say the same.
			const all = await run({ mode: "all" }, sweepOf([]));
			expect(all.text).not.toContain("✓");
			expect(all.summary).not.toContain("clean");
			const delta = await run({ mode: "delta" }, sweepOf([]));
			expect(delta.summary).not.toContain("clean");
		});

		// The control: a file a lane confirmed in the same scan still ends final,
		// because `reconcileScanDiagnostics` commits it before the correlated write.
		it("a formatted file a lane confirmed in the same scan ends final and clean", async () => {
			recordFormatter(file, "biome", true, true);
			await run({ mode: "full", paths: [file] }, sweepOf([{ filePath: file }]));
			expect(finalOf("a.ts")).toBe(true);
			expect(
				rowOf("a.ts").trimStart().startsWith("✓ a.ts"),
				rowOf("a.ts"),
			).toBe(true);
			expect(rowOf("a.ts")).toContain("clean");
		});

		it("a stale record the sweep marked unfinished stays unfinished", async () => {
			recordDiagnostics(file, []);
			const later = new Date(Date.now() + 60_000);
			fs.utimesSync(file, later, later);
			expect(await reconcileStaleWidgetFiles()).toBe(1);
			expect(finalOf("a.ts")).toBe(false);
			await run({ mode: "full", paths: [file] }, sweepOf([]));
			expect(finalOf("a.ts")).toBe(false);
			expect(getWidgetSummary().hasPendingAnalysis).toBe(true);
		});
	});
});
