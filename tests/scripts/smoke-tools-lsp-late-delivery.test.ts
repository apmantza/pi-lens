// #6475: the --lsp-late-delivery layer's row states, over a stubbed driver (no
// server spawns). The judge itself is pinned in drive-late-delivery.test.ts.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	lateDeliveryPopulation,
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
	drive: (options: { wanted: string; dirtyText: string }) => Promise<unknown>,
	more: {
		minPass?: number;
		census?: object;
		parallel?: number;
		population?: typeof fixtures;
	} = {},
) {
	return runLspLateDelivery({
		minPass: more.minPass,
		parallel: more.parallel,
		deps: {
			population: more.population ?? fixtures,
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

	// Recurrence: cmake read as a broken start, though its server has no
	// diagnostics and its handshake row says so.
	it("names a server without diagnostics as such, whatever its handshake row", async () => {
		const drive = vi.fn(answering("pass"));
		await run(drive, {
			population: productionBudgetPopulation().filter(
				(f) => f.lang === "cmake",
			),
			census: { cmake: { state: "no-diagnostics" } },
		});
		expect(drive).not.toHaveBeenCalled();
		expect(printed).toContain("no seeded finding to deliver");
		expect(printed).not.toContain("handshake did not complete");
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

	it("prints a failed attempt's extension errors", async () => {
		await run(async () => ({
			state: "fail",
			detail: "lost",
			attempts: [
				{
					mode: "frozen",
					record: { messages: [], errors: ["turn_end: boom"] },
				},
			],
		}));
		expect(printed).toContain("frozen extension error: turn_end: boom");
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
		const texts: string[] = [];
		await run(async (options) => {
			seen.push(options.wanted);
			texts.push(options.dirtyText);
			return { state: "pass", detail: "ok", attempts: [] };
		});
		expect(seen.sort()).toEqual(
			fixtures.map((f) => f.finding?.message ?? f.finding?.code).sort(),
		);
		expect(texts.sort()).toEqual(
			fixtures
				.map((f) => fs.readFileSync(path.join(f.dir, f.file), "utf8"))
				.sort(),
		);
	});

	// Recurrence (#6475): a code-only finding could never match the inline
	// line, a hint was judged as an error, and opt-in fallow never started.
	it("hands the driver each row's printed words, severity and flags", async () => {
		const population = productionBudgetPopulation().filter((f) =>
			["dockerfile-official", "shell", "fallow"].includes(f.lang),
		);
		const seen = new Map<string, unknown>();
		await runLspLateDelivery({
			deps: {
				population,
				census: Object.fromEntries(
					population.map((f) => [f.lang, { state: "pass" }]),
				),
				driveLateDelivery: async (o: {
					wanted: string;
					severity?: string;
					flags?: string[];
					cleanText?: string;
				}) => {
					seen.set(o.severity + ":" + o.wanted.slice(0, 14), o.flags);
					return { state: "pass", detail: "ok", attempts: [] };
				},
			},
		});
		expect([...seen.keys()].sort()).toEqual([
			"hint:Double quote t",
			"hint:Export 'unused",
			"warning:JSON arguments",
		]);
		expect(seen.get("hint:Export 'unused")).toEqual(["lens-fallow"]);
	});

	// Recurrence (#6745): no row covered an error the edit caused in another file.
	it("drives a broken export and the importer that must show it", async () => {
		const seen: Record<string, unknown>[] = [];
		await runLspLateDelivery({
			deps: {
				population: lateDeliveryPopulation().filter((f) => f.dependent),
				census,
				driveLateDelivery: async (options: Record<string, unknown>) => {
					seen.push(options);
					return { state: "pass", detail: "ok", attempts: [] };
				},
			},
		});
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({
			dependent: "app/app.go",
			wanted: "cannot use",
		});
		expect(seen[0].cleanText).toContain("func Foo(x int) int");
		expect(seen[0].dirtyText).toContain("func Foo(x string) string");
		expect(printed).toContain("dependent file, push server");
	});
});
