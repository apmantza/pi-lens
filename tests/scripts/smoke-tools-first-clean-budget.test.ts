// #6117: the first-clean-check time budget on the LSP phase grid. A verdict
// that is right but late passed every verdict-only layer in 4.6.1 (#6114:
// ~21 s vs ~2.7 s), so a budgeted row's confirmedClean cell compares its
// measured first clean check with the row's committed baseline: over the
// stated multiple reds with both numbers, and a budgeted row with no usable
// baseline entry reds "no baseline", never green.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	evaluateFirstCleanBudget,
	LSP_FIXTURES,
	readFirstCleanBaselines,
	runGridPhases,
} from "../../scripts/smoke-tools.mjs";
import type { LspFixture } from "../../scripts/smoke-tools.mjs";
import { RUN } from "../../scripts/lib/lsp-phase-grid.mjs";
import {
	expectPlantedStaleRow,
	rowsWithoutLiveMember,
} from "../support/baseline-staleness.js";

const typescript = LSP_FIXTURES.find((f) => f.lang === "typescript")!;
const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
});

/** A budgeted copy of a real row: only `confirmedClean` runs. */
function budgetedRow(multiple: number, lang = typescript.lang) {
	return {
		...typescript,
		lang,
		phases: {
			appears: RUN,
			fixToClean: {
				exempt: "the budget cell is the measurement under test #6117",
			},
			repeatWriteSilent: {
				exempt: "the budget cell is the measurement under test #6117",
			},
			createdModule: {
				exempt: "the budget cell is the measurement under test #6117",
			},
			secondProject: {
				exempt: "the budget cell is the measurement under test #6117",
			},
			confirmedClean: RUN,
		},
		firstCleanBudget: { multiple },
	};
}

/**
 * The grid's own context seam, with only the measurement scripted: the real
 * `nestedFixtureCopy` copies the real fixture, and `untilClean` answers the
 * elapsed time the case under test compares. A budget is a comparison of a
 * measured number, so the number is the input here; the real-server night is
 * the nightly's job, not this file's.
 */
function ctxWith(
	workspace: string,
	clean: { ok: boolean; elapsedMs: number },
	initRepo?: (dir: string) => void,
) {
	return {
		workspace,
		initRepo,
		untilClean: async () => ({
			ok: clean.ok,
			elapsedMs: clean.elapsedMs,
			polls: 1,
			detail: clean.ok
				? `confirmed clean on call 1 (${clean.elapsedMs} ms)`
				: `never confirmed clean: silent after 1 calls over ${clean.elapsedMs} ms`,
		}),
	};
}

function ctxWithOverrideWitness(
	workspace: string,
	clean: { ok: boolean; elapsedMs: number },
	initRepo?: (dir: string) => void,
) {
	return {
		workspace,
		initRepo,
		untilClean: async (file: string) => {
			const copiedConfig = JSON.parse(
				fs.readFileSync(
					path.join(path.dirname(file), ".pi-lens", "lsp.json"),
					"utf8",
				),
			);
			expect(copiedConfig.serverOverrides).toEqual({
				python: { command: "/tmp/tools/pyright-langserver" },
			});
			return {
				ok: clean.ok,
				elapsedMs: clean.elapsedMs,
				polls: 1,
				detail: `confirmed clean on call 1 (${clean.elapsedMs} ms)`,
			};
		},
	};
}

function tempWorkspace() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-budget-"));
	temps.push(dir);
	return dir;
}

const baselineFile = path.resolve(
	import.meta.dirname,
	"../../scripts/lib/smoke-first-clean-baselines.json",
);

describe("evaluateFirstCleanBudget (#6117)", () => {
	it("passes a first clean check within the stated multiple", () => {
		const verdict = evaluateFirstCleanBudget({
			lang: "row",
			multiple: 3,
			elapsedMs: 2500,
			baselines: { row: { baselineMs: 1000 } },
		});
		expect(verdict.verdict).toBe("within-budget");
		expect(verdict.detail).toContain("2500 ms");
	});

	it("reds over the multiple with both numbers in the detail", () => {
		const verdict = evaluateFirstCleanBudget({
			lang: "row",
			multiple: 3,
			elapsedMs: 20123,
			baselines: { row: { baselineMs: 3000 } },
		});
		expect(verdict.verdict).toBe("over-budget");
		expect(verdict.detail).toContain("20123 ms");
		expect(verdict.detail).toContain("baseline of 3000 ms");
		expect(verdict.detail).toContain("limit 9000 ms");
	});

	it("reds a missing baseline entry as 'no baseline', never green", () => {
		const verdict = evaluateFirstCleanBudget({
			lang: "row",
			multiple: 3,
			elapsedMs: 10,
			baselines: {},
		});
		expect(verdict.verdict).toBe("no-baseline");
		expect(verdict.detail).toContain("no usable baseline for row");
	});

	it("reds a malformed baseline or multiple as 'no baseline'", () => {
		const malformed: Array<
			Record<string, { baselineMs?: number; note?: string } | undefined>
		> = [
			{ row: { baselineMs: 0 } },
			// A hand-edited file can carry any JSON shape; the evaluator must
			// refuse it, not trust the declaration.
			{ row: { baselineMs: "fast" } } as unknown as Record<
				string,
				{ baselineMs?: number; note?: string }
			>,
			{ row: {} },
		];
		for (const baselines of malformed) {
			const verdict = evaluateFirstCleanBudget({
				lang: "row",
				multiple: 3,
				elapsedMs: 10,
				baselines,
			});
			expect(verdict.verdict, JSON.stringify(baselines)).toBe("no-baseline");
		}
		const verdict = evaluateFirstCleanBudget({
			lang: "row",
			multiple: 0,
			elapsedMs: 10,
			baselines: { row: { baselineMs: 100 } },
		});
		expect(verdict.verdict).toBe("no-baseline");
	});
});

describe("runGridPhases applies the budget (#6117)", () => {
	it("resolves the explicit command when an importing consumer invokes the callback", async () => {
		const bin = tempWorkspace();
		const pyright = path.join(bin, "pyright");
		const langserver = path.join(bin, "pyright-langserver");
		fs.writeFileSync(pyright, "#!/bin/sh\n");
		fs.writeFileSync(langserver, "#!/bin/sh\n");
		fs.chmodSync(pyright, 0o755);
		fs.chmodSync(langserver, 0o755);
		const previousPath = process.env.PATH;
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
		try {
			const fixture = LSP_FIXTURES.find(
				(f) => f.lang === "python-explicit-command",
			) as { serverOverrides: (ctx: unknown) => unknown };
			const override = await fixture.serverOverrides({
				resolvedTools: new Map([["pyright", "pyright"]]),
			});
			expect(override).toEqual({
				python: { command: langserver },
			});
			// DfYeO: importers without resolvedTools must discover the same command.
			expect(await fixture.serverOverrides({})).toEqual(override);
		} finally {
			process.env.PATH = previousPath;
		}
	});

	it("throws a named error when the explicit command cannot be resolved", async () => {
		const fixture = LSP_FIXTURES.find(
			(f) => f.lang === "python-explicit-command",
		) as { serverOverrides: (ctx: unknown) => unknown };
		await expect(
			fixture.serverOverrides({
				resolvedTools: new Map([["pyright", "missing-pyright"]]),
			}),
		).rejects.toMatchObject({ name: "FixtureCommandResolutionError" });
	});

	it("carries the live explicit-command override into the fresh clean copy", async () => {
		const workspace = tempWorkspace();
		fs.mkdirSync(path.join(workspace, ".pi-lens"));
		fs.writeFileSync(
			path.join(workspace, ".pi-lens", "lsp.json"),
			JSON.stringify({
				serverOverrides: {
					python: { command: "/tmp/tools/pyright-langserver" },
				},
			}),
		);
		const rows = await runGridPhases(
			budgetedRow(3),
			true,
			ctxWithOverrideWitness(workspace, { ok: true, elapsedMs: 1200 }),
			{ typescript: { baselineMs: 3000 } },
		);
		expect(rows[0].state).toBe("pass");
	});

	it("fails the row when its fresh project boundary cannot be created", async () => {
		const workspace = tempWorkspace();
		const rows = await runGridPhases(
			{
				...budgetedRow(3, "python-explicit-command"),
				confirmedCleanProjectBoundary: true,
			},
			true,
			ctxWith(workspace, { ok: true, elapsedMs: 1200 }, () => {
				throw new Error("git init denied by probe");
			}),
			{ "python-explicit-command": { baselineMs: 3000 } },
		);
		expect(rows[0].state).toBe("fail");
		expect(rows[0].detail).toContain("fresh project boundary setup failed");
		expect(rows[0].detail).toContain("git init denied by probe");
	});

	it("fails a budgeted row with no baseline entry, naming the row", async () => {
		const rows = await runGridPhases(
			budgetedRow(3),
			true,
			ctxWith(tempWorkspace(), { ok: true, elapsedMs: 1200 }),
			{},
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].state).toBe("fail");
		expect(rows[0].detail).toContain("no usable baseline");
	});

	it("fails a budgeted row over its multiple, with both numbers", async () => {
		const rows = await runGridPhases(
			budgetedRow(3, "python-explicit-command"),
			true,
			ctxWith(tempWorkspace(), { ok: true, elapsedMs: 20123 }),
			{
				"python-explicit-command": { baselineMs: 3000 },
			},
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].state).toBe("fail");
		expect(rows[0].detail).toContain("20123 ms");
		expect(rows[0].detail).toContain("baseline of 3000 ms");
	});

	it("passes a budgeted row within its multiple", async () => {
		const rows = await runGridPhases(
			budgetedRow(3, "python-explicit-command"),
			true,
			ctxWith(tempWorkspace(), { ok: true, elapsedMs: 1200 }),
			{ "python-explicit-command": { baselineMs: 3000 } },
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].state).toBe("pass");
		expect(rows[0].detail).toContain("confirmed clean");
	});

	it("leaves an unbudgeted row's verdict alone whatever its time", async () => {
		const rows = await runGridPhases(
			{ ...typescript },
			true,
			ctxWith(tempWorkspace(), { ok: true, elapsedMs: 999999 }),
			{},
		);
		// The real row runs every phase; only the confirmedClean cell carries a
		// time, and only a budgeted row compares it.
		const confirmed = rows.find((row) => row.runner.endsWith("confirmedClean"));
		expect(confirmed?.state).toBe("pass");
	});

	it("keeps a phase that never confirmed clean failing without a budget verdict", async () => {
		const rows = await runGridPhases(
			budgetedRow(3),
			true,
			ctxWith(tempWorkspace(), { ok: false, elapsedMs: 400 }),
			{},
		);
		expect(rows[0].state).toBe("fail");
		expect(rows[0].detail).toContain("never confirmed clean");
		expect(rows[0].detail).not.toContain("no usable baseline");
	});
});

describe("the committed baseline table (#6117)", () => {
	it("holds a usable, reasoned entry for every budgeted fixture row", () => {
		const baselines = readFirstCleanBaselines(baselineFile);
		const budgeted = LSP_FIXTURES.filter((f) => f.firstCleanBudget);
		expect(budgeted.length).toBeGreaterThan(0);
		const langs = new Set(LSP_FIXTURES.map((f) => f.lang));
		for (const [key, entry] of Object.entries(baselines)) {
			// #6475: a late-answer entry is keyed `<lang>|<cell>`.
			const [lang, cell] = key.split("|");
			expect(langs.has(lang), key).toBe(true);
			if (cell) {
				expect([
					"edit",
					"sweep",
					"fixToClean",
					"repeatWriteSilent",
					"secondProject",
				]).toContain(cell);
				expect(entry.issue, key).toMatch(/^#\d+ /);
				expect(entry.multiple, key).toBeGreaterThan(0);
			}
			expect(entry.baselineMs, lang).toBeGreaterThan(0);
			expect(String(entry.note ?? "").length, lang).toBeGreaterThan(20);
		}
		for (const fx of budgeted) {
			expect(fx.firstCleanBudget?.multiple, fx.lang).toBeGreaterThan(0);
			expect(baselines[fx.lang], fx.lang).toBeDefined();
		}
	});

	it("reads an unreadable table as empty, so budgeted rows red instead of pass", () => {
		expect(
			readFirstCleanBaselines(path.join(os.tmpdir(), "no-such-file.json")),
		).toEqual({});
	});

	// #5072: the row-without-producer direction. A baseline entry for a lang no
	// fixture carries is a free pass the shape check above would report; this
	// cell plants one and runs the same comparison over the falsified corpus.
	it("a planted row for a lang no fixture carries is reported (#5072)", () => {
		const planted = "5072-gone-row";
		const rows = {
			...readFirstCleanBaselines(baselineFile),
			[planted]: { baselineMs: 100, note: "planted row with no producer" },
		};
		const langs = new Set(LSP_FIXTURES.map((f) => f.lang));
		const verdict = rowsWithoutLiveMember(
			Object.keys(rows).map((key) => key.split("|")[0]),
			langs,
		);
		expectPlantedStaleRow({
			baseline: "scripts/lib/smoke-first-clean-baselines.json",
			rowKey: planted,
			verdict,
		});
	});
});

// #6129 DfYeR: the declaration must admit the callback bootstrap awaits.
const asyncOverride: LspFixture["serverOverrides"] = async () => ({
	python: { command: "pyright-langserver" },
});
it("awaits an async fixture override admitted by the declaration", async () => {
	expect(typeof asyncOverride).toBe("function");
	if (typeof asyncOverride === "function") {
		expect(await asyncOverride({})).toEqual({
			python: { command: "pyright-langserver" },
		});
	}
});
