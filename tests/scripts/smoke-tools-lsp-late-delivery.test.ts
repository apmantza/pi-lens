// #6475: the --lsp-late-delivery layer's row states, over a stubbed driver (no
// server spawns). The judge itself is pinned in drive-late-delivery.test.ts.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	productionBudgetPopulation,
	runLspLateDelivery,
} from "../../scripts/smoke-tools.mjs";

const fixtures = productionBudgetPopulation().filter((f) =>
	["python", "typescript", "go"].includes(f.lang),
);
const census = Object.fromEntries(
	fixtures.map((f) => [f.lang, { state: "pass" }]),
);

let printed = "";
beforeEach(() => {
	printed = "";
	vi.spyOn(console, "log").mockImplementation((line) => {
		printed += String(line) + "\n";
	});
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
});

function run(
	drive: (options: { wanted: string }) => Promise<unknown>,
	more: { minPass?: number; census?: object; parallel?: number } = {},
) {
	return runLspLateDelivery({
		minPass: more.minPass,
		parallel: more.parallel,
		deps: {
			population: fixtures,
			census: more.census ?? census,
			driveLateDelivery: drive,
		},
	});
}
const answering = (state: string) => async () => ({
	state,
	detail: state,
	attempts: [],
});

describe("runLspLateDelivery", () => {
	// Recurrence: a server that always answered in time counted as a proof.
	it("shows inline as its own state and never counts it toward the floor", async () => {
		expect(await run(answering("inline"))).toBe(0);
		expect(printed).toContain("3 inline (never late, not a pass)");
		expect(await run(answering("inline"), { minPass: 1 })).toBe(1);
		expect(await run(answering("pass"), { minPass: 3 })).toBe(0);
	});

	it("skips a server whose handshake did not complete, without driving it", async () => {
		const drive = vi.fn(answering("pass"));
		await run(drive, {
			census: { ...census, go: { state: "skip" } },
		});
		expect(drive).toHaveBeenCalledTimes(2);
		expect(printed).toContain("handshake did not complete");
	});

	it("reds a driver that threw, and keeps the other servers' rows", async () => {
		let calls = 0;
		const failures = await run(async () => {
			if (calls++ === 0) throw new Error("boom");
			return { state: "pass", detail: "ok", attempts: [] };
		});
		expect(failures).toBe(1);
		expect(printed).toContain("driver error: boom");
		expect(printed).toContain("2 passed · 1 failed");
	});

	// Recurrence: an unbounded pool starts every server at once on the runner.
	it("drives at most the given number of servers at once", async () => {
		let live = 0;
		let peak = 0;
		await run(
			async () => {
				peak = Math.max(peak, ++live);
				await new Promise((resolve) => setImmediate(resolve));
				live--;
				return { state: "pass", detail: "ok", attempts: [] };
			},
			{ parallel: 2 },
		);
		expect(peak).toBe(2);
	});

	it("drives the seeded file's own text and finding", async () => {
		const seen: string[] = [];
		await run(async (options) => {
			seen.push(options.wanted);
			return { state: "pass", detail: "ok", attempts: [] };
		});
		expect(seen.sort()).toEqual(
			fixtures.map((f) => f.finding?.message ?? f.finding?.code).sort(),
		);
		for (const f of fixtures)
			expect(fs.existsSync(path.join(f.dir, f.file))).toBe(true);
	});
});
