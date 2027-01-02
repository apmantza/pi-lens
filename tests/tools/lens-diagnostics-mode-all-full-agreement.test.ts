/**
 * #1634 criterion 4 (#1631 criterion 3): `lens_diagnostics mode=all` never
 * contradicts a same-minute `mode=full` on the same paths without a label
 * saying why.
 *
 * Driven through the real tool for both calls, the real widget store mode=full
 * writes and mode=all reads, and real dispositions made by the real mark tool.
 * Only the language-server process is doubled (`makeLspServiceDouble`); the
 * calls run in quick mode, so no analyzer or project scan is involved.
 *
 * Recurrence: the earlier pin (`lens-diagnostics-mode-all-freshness.test.ts`)
 * seeded the widget by hand, so it could not see mode=full and mode=all
 * disagree about the rows mode=full itself wrote; and a mark made after the
 * sweep left mode=all reading "No issues ✓" with no reason given.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IN_FLIGHT_REASON } from "../../clients/dispatch/types.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	clearWidgetState,
	exportWidgetState,
	recordDiagnostics,
} from "../../clients/widget-state.js";
import {
	_resetDeferredForTests,
	_resetStateCacheForTests,
} from "../../clients/diagnostic-dispositions.js";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { createLensDiagnosticMarkTool } from "../../tools/lens-diagnostic-mark.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import type { ToolData } from "../../tools/tool-data.js";

const PREFIX = "pi-lens-1634-all-full-";
const KEPT = "Cannot find name 'missing'.";
const MARKED = "Type 'string' is not assignable to type 'number'.";

const OTHER = "'unused' is declared but its value is never read.";

/** A warning in a second file, outside a `paths: [a.ts]` call's scope. */
function otherWarning() {
	return {
		severity: 2,
		message: OTHER,
		source: "typescript",
		code: 6133,
		range: {
			start: { line: 0, character: 6 },
			end: { line: 0, character: 12 },
		},
	};
}

function serverDiagnostics() {
	return [
		{
			severity: 1,
			message: KEPT,
			source: "typescript",
			code: 2304,
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
		},
		{
			severity: 1,
			message: MARKED,
			source: "typescript",
			code: 2322,
			range: {
				start: { line: 1, character: 6 },
				end: { line: 1, character: 11 },
			},
		},
	];
}

describe("lens_diagnostics mode=all agrees with a same-minute mode=full (#1634 criterion 4)", () => {
	let tmp: string;
	let file: string;
	let dep: string;
	let other: string;
	let previousDataDir: string | undefined;

	async function run(
		params: Record<string, unknown>,
		diagnostics = serverDiagnostics(),
	): Promise<string> {
		return (await runBoth(params, diagnostics)).text;
	}

	async function runBoth(
		params: Record<string, unknown>,
		diagnostics = serverDiagnostics(),
	): Promise<{ text: string; data: ToolData | undefined }> {
		const service = makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () => [
				{ filePath: file, diagnostics, count: diagnostics.length },
				{ filePath: other, diagnostics: [otherWarning()], count: 1 },
			]),
		});
		const tool = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
		);
		const result = (await tool.execute(
			"1",
			params,
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		)) as {
			content: Array<{ text: string }>;
			structuredContent?: ToolData;
		};
		return {
			text: result.content.map((c) => c.text).join("\n"),
			data: result.structuredContent,
		};
	}

	async function mark(
		message: string,
		line: number,
		code: number,
		filePath = file,
		disposition = "false-positive",
	) {
		const result = await createLensDiagnosticMarkTool(() => tmp).execute(
			"mark-1634",
			{
				filePath,
				line,
				message,
				rule: `typescript:${code}`,
				tool: "lsp",
				disposition,
			},
			undefined,
			() => {},
			{ cwd: tmp },
		);
		expect(result.isError).toBeFalsy();
	}

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment(PREFIX).tmpDir);
		previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(tmp, ".data");
		_resetDeferredForTests();
		_resetStateCacheForTests();
		file = path.join(tmp, "a.ts");
		dep = path.join(tmp, "dep.ts");
		other = path.join(tmp, "b.ts");
		fs.writeFileSync(other, "const unused = 1;\nexport {};\n");
		fs.writeFileSync(dep, "export const y = 1;\n");
		fs.writeFileSync(
			file,
			'import { y } from "./dep.js";\nconst value: number = y;\nexport { value };\n',
		);
		const past = (Date.now() - 60_000) / 1000;
		for (const p of [file, dep, other]) fs.utimesSync(p, past, past);
	});

	afterEach(() => {
		if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = previousDataDir;
		_resetDeferredForTests();
		_resetStateCacheForTests();
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	/** The finding rows a report lists for `a.ts`, markers and tags kept. */
	function rows(report: string): string[] {
		return report
			.split("\n")
			.filter((line) => /^\s+(?:🔴 )?L\d+: /.test(line))
			.map((line) => line.trim());
	}

	it("mode=full splits a file no more often for more findings (#1649)", async () => {
		const body = fs.readFileSync(file, "utf8");
		async function splits(findings: number): Promise<number> {
			const real = String.prototype.split;
			let count = 0;
			const spy = vi
				.spyOn(String.prototype, "split")
				.mockImplementation(function (this: string, ...args: unknown[]) {
					if (String(this) === body) count += 1;
					return real.apply(this, args as never) as string[];
				});
			try {
				await run(
					{ mode: "full", paths: [file] },
					Array.from({ length: findings }, () => serverDiagnostics()[0]),
				);
			} finally {
				spy.mockRestore();
			}
			return count;
		}
		// A flagged mark hides nothing: every finding is filtered, then tagged.
		await mark(KEPT, 1, 2304, file, "flagged");
		expect(await run({ mode: "full", paths: [file] })).toContain(
			"flagged-to-fix",
		);
		expect(await splits(12)).toBe(await splits(1));
	});

	it("lists the same rows as the sweep that wrote them, a stored disposition included", async () => {
		await mark(MARKED, 2, 2322);
		const full = await run({ mode: "full", paths: [file] });
		const all = await run({ mode: "all", paths: [file] });

		expect(rows(full)).toEqual([`🔴 L1: ${KEPT} [typescript:2304]`]);
		expect(rows(all)).toEqual(rows(full));
	});

	it("labels a row whose import changed after the sweep instead of re-asserting it", async () => {
		const full = await run({ mode: "full", paths: [file] });
		const future = (Date.now() + 60_000) / 1000;
		fs.utimesSync(dep, future, future);
		const all = await run({ mode: "all", paths: [file] });

		expect(rows(full)).toContain(`🔴 L1: ${KEPT} [typescript:2304]`);
		expect(rows(all)).toContain(
			`L1: ${KEPT} [typescript:2304] [stale — re-run to confirm]`,
		);
		expect(all).not.toContain("🔴");
	});

	it("says what a mark made after the sweep hides instead of reading clean", async () => {
		const full = await run({ mode: "full", paths: [file] });
		await mark(KEPT, 1, 2304);
		await mark(MARKED, 2, 2322);
		const { text: all, data } = await runBoth({ mode: "all", paths: [file] });

		expect(rows(full)).toHaveLength(2);
		expect(rows(all)).toEqual([]);
		expect(all).toContain("suppressed by disposition: 2 finding(s)");
		expect(all).toContain("Not a clean verdict");
		expect(data).toMatchObject({
			status: "unavailable",
			items: [],
			notChecked: [
				{
					what: "findings not listed",
					reason: expect.stringContaining("Not a clean verdict"),
				},
			],
		});
	});

	it("counts only what is hidden inside the call's paths and severity", async () => {
		await run({ mode: "full", paths: [file, other] });
		await mark(KEPT, 1, 2304);
		await mark(MARKED, 2, 2322);
		await mark(OTHER, 1, 6133, other);

		const everything = await run({ mode: "all" });
		const onePath = await run({ mode: "all", paths: [file] });
		const errorsOnly = await run({ mode: "all", severity: "error" });

		expect(everything).toContain("suppressed by disposition: 3 finding(s)");
		expect(onePath).toContain("suppressed by disposition: 2 finding(s)");
		expect(errorsOnly).toContain("suppressed by disposition: 2 finding(s)");
	});

	// A `.pi-lens.json` rule is not a mark: the count said "suppressed by
	// disposition" for a finding the project's rule policy disabled.
	it("does not count a rule-policy drop as a disposition", async () => {
		await run({ mode: "full", paths: [file, other] });
		fs.writeFileSync(
			path.join(tmp, ".pi-lens.json"),
			JSON.stringify({
				rules: { "typescript:6133": { disable: ["typescript:6133"] } },
			}),
		);
		const all = await run({ mode: "all", paths: [other] });

		expect(rows(all)).toEqual([]);
		expect(all).not.toContain("suppressed by disposition");
	});

	// #4459 review F2 (probe S3): mode=full's first widget write handed the
	// pre-policy sweep to the store, so the re-reported marked rows replaced
	// their disposition-tagged rows and the post-policy write then dropped them.
	// The next mode=all read "No issues ✓" with no count, and mode=full itself
	// never said what it dropped.
	it("keeps saying what a mark hides across a second mode=full", async () => {
		await run({ mode: "full", paths: [file] });
		await mark(KEPT, 1, 2304);
		await mark(MARKED, 2, 2322);
		const allBefore = await run({ mode: "all", paths: [file] });
		const fullAgain = await run({ mode: "full", paths: [file] });
		const allAfter = await run({ mode: "all", paths: [file] });

		expect(allBefore).toContain("suppressed by disposition: 2 finding(s)");
		expect(rows(fullAgain)).toEqual([]);
		expect(fullAgain).toContain("suppressed by disposition: 2 finding(s)");
		expect(rows(allAfter)).toEqual([]);
		expect(allAfter).toContain("suppressed by disposition: 2 finding(s)");
	});

	// Recurrence prevented: #5285 r3 (CodeRabbit and Greptile on 548fc8d4c). The
	// scan's correlated commit retired the in-flight reason of every file it was
	// handed, so a file whose language server timed out in the scan read
	// `✓ clean` in the footer while its slow primary was still running. Only a
	// file the scan confirmed loses its reason; the sidecar is what a resume
	// restores, so it is the record read here.
	it("a full scan retires the unchecked reason of the file it confirmed and keeps the other's", async () => {
		for (const p of [file, other])
			recordDiagnostics(p, [], undefined, undefined, {
				reason: IN_FLIGHT_REASON,
			});
		const service = makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () => [
				{ filePath: file, diagnostics: [], count: 0 },
				{ filePath: other, diagnostics: [], count: 0, timedOut: true },
			]),
		});
		const tool = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
		);
		await tool.execute(
			"1",
			{ mode: "full", paths: [file, other] },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		);

		const reasons = Object.fromEntries(
			exportWidgetState().files.map((f) => [
				path.basename(f.filePath),
				f.uncheckedReason ?? "none",
			]),
		);
		expect(reasons).toEqual({ "a.ts": "none", "b.ts": IN_FLIGHT_REASON });
	});

	// Same review: mode=full dropped marked findings without a count, so its
	// "No issues ✓" was the unlabeled side of the contradiction.
	it("mode=full counts what a mark hides inside the call's paths and severity", async () => {
		await mark(MARKED, 2, 2322);
		await mark(OTHER, 1, 6133, other);

		const everything = await run({ mode: "full" });
		const onePath = await run({ mode: "full", paths: [file] });
		const errorsOnly = await run({ mode: "full", severity: "error" });

		expect(rows(onePath)).toEqual([`🔴 L1: ${KEPT} [typescript:2304]`]);
		expect(everything).toContain("suppressed by disposition: 2 finding(s)");
		expect(onePath).toContain("suppressed by disposition: 1 finding(s)");
		expect(errorsOnly).toContain("suppressed by disposition: 1 finding(s)");
	});

	// Seeds one file whose check timed out, with a carried typescript row, and
	// reads it through the MCP caller's host. Shared by the U09A and C5.1 cells.
	async function runUncheckedThroughMcp(
		params: Record<string, unknown>,
	): Promise<string> {
		recordDiagnostics(
			file,
			[
				{
					tool: "typescript",
					rule: "2304",
					message: KEPT,
					line: 1,
					severity: "error",
					semantic: "blocking",
					unconfirmedBy: "typescript",
					serverId: "typescript",
				} as never,
			],
			undefined,
			undefined,
			{ reason: IN_FLIGHT_REASON },
		);
		const service = makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () => [
				{ filePath: file, diagnostics: [], count: 0, timedOut: true },
			]),
		});
		const tool = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
		);
		const result = (await tool.execute(
			"1",
			params,
			new AbortController().signal,
			null as never,
			{ cwd: tmp, host: "mcp" } as never,
		)) as { content: Array<{ text: string }> };
		return result.content.map((c) => c.text).join("\n");
	}

	// #5788 review U09A: mode=full built its unchecked note with no host, so an
	// MCP caller read `lens_diagnostics`, a tool the MCP server does not
	// register. mode=all reads the caller's host and names `pilens_diagnostics`.
	// The word boundary keeps `pilens_diagnostics` from matching the bare name.
	// Recurrence: #5788 review at 9b0409aa6 (U09A).
	it("names the MCP caller's settle tool in mode=full, as mode=all does", async () => {
		const full = await runUncheckedThroughMcp({ mode: "full", paths: [file] });

		expect(full).toContain("pilens_diagnostics source=lsp path=a.ts");
		expect(full).not.toMatch(/\blens_diagnostics source=lsp/);
	});

	// #5788 review C5.1 (U09A's sibling): the default delta route built the same
	// unchecked note with no host, so an MCP caller read `lens_diagnostics`.
	// Recurrence: #5788 final review at bc191dde3 (C5.1).
	it("names the MCP caller's settle tool in mode=delta, as mode=full does", async () => {
		const delta = await runUncheckedThroughMcp({
			mode: "delta",
			paths: [file],
		});

		expect(delta).toContain("pilens_diagnostics source=lsp path=a.ts");
		expect(delta).not.toMatch(/\blens_diagnostics source=lsp/);
	});

	// #5788 review C8.1 (the R3-4 sibling): a held blocker record withholds the
	// all-clear, but `validationStatus` came from the widget alone. A checked,
	// finding-free file then reported `no-matching-findings` beside `clean: false`.
	// Recurrence: #5788 final review at bc191dde3 (C8.1).
	it("reports a held blocker record as findings, never as no-matching-findings", async () => {
		recordDiagnostics(file, []);
		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(file, "🔴 STOP cors-wildcard", 1, [
			"ast-grep",
		]);
		const tool = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => makeLspServiceDouble({}) as never,
			undefined,
			undefined,
			() => runtime as never,
		);
		const result = (await tool.execute(
			"1",
			{ mode: "all" },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		)) as { details: { clean: boolean; validationStatus: string } };

		expect(result.details.clean).toBe(false);
		expect(result.details.validationStatus).toBe("findings");
	});
});
