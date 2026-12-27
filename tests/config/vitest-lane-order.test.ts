/** Governance sweep for #2671's hand-kept Vitest lane registries. */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.ts";
import { assertSortedRegistry } from "../support/sweep-kit.js";

const CONFIG = path.join(process.cwd(), "vitest.config.ts");
const LANE_LISTS = path.join(
	process.cwd(),
	"scripts/lib/vitest-lane-lists.mjs",
);
const SHARED_LISTS = new Set([
	"integrationInclude",
	"lspSpawnHeavyInclude",
	"realHarnessInclude",
]);

function laneEntries(name: string): string[] {
	const source = fs.readFileSync(
		SHARED_LISTS.has(name) ? LANE_LISTS : CONFIG,
		"utf8",
	);
	const body = source.match(
		new RegExp(`const ${name} = \\[([\\s\\S]*?)\\n\\];`),
	)?.[1];
	expect(body, `${name} must remain a literal registry`).toBeDefined();
	return [...(body ?? "").matchAll(/^\s*"([^"]+)"/gm)].map((match) => match[1]);
}

describe("Vitest lane registries (#2671)", () => {
	it("rejects unsorted entries and keeps every lane sorted", () => {
		// Recurrence: parallel PRs inserted adjacent lane rows in arbitrary order,
		// creating avoidable conflicts and leaving declaration order unstable.
		expect(() => assertSortedRegistry("fixture", ["b", "a"])).toThrow(
			"first out-of-order key is b",
		);
		for (const name of [
			"integrationInclude",
			"grammarHeavyInclude",
			"timingSensitiveInclude",
			"lspSpawnHeavyInclude",
			"wallClockBudgetInclude",
			"waitingInclude",
			"tmpFixtureHygieneInclude",
		]) {
			assertSortedRegistry(name, laneEntries(name));
		}
	});
	it("keeps every test file in at most one lane registry (#5182)", () => {
		// Recurrence: fixture-shape and outside-root sat in both
		// realHarnessInclude and wallClockBudgetInclude, so vitest collected and
		// ran each twice, once per maxWorkers-1 project.
		// integrationInclude is omitted: it only feeds unitOnlyExclude (a
		// subtraction from the wall-clock lane), not a project of its own.
		const owners = new Map<string, string[]>();
		for (const name of [
			"realHarnessInclude",
			"grammarHeavyInclude",
			"timingSensitiveInclude",
			"lspSpawnHeavyInclude",
			"wallClockBudgetInclude",
			"tmpFixtureHygieneInclude",
		]) {
			for (const file of laneEntries(name)) {
				owners.set(file, [...(owners.get(file) ?? []), name]);
			}
		}
		const duplicated = [...owners]
			.filter(([, lanes]) => lanes.length > 1)
			.map(([file, lanes]) => `${file}: ${lanes.join(" + ")}`);
		expect(duplicated, "a file in two lanes runs once per project").toEqual([]);
	});
	// Recurrence (#5182): the shape above again. A waiting file that launches a
	// language server or asserts elapsed time keeps its row in the registry whose
	// rule asks for it, so without the exclude both projects would run it.
	it("runs every waiting file once, in the waiting lane", () => {
		const waiting = laneEntries("waitingInclude");
		expect(waiting.length).toBeGreaterThan(0);
		const registries = ["waiting", "lsp-spawn-heavy", "wall-clock-budget"];
		// `npm run test:unit` leaves the integration files out of every project.
		const unitOnly =
			process.env.npm_lifecycle_event === "test:unit"
				? laneEntries("integrationInclude")
				: [];
		const projects = (
			vitestConfig as {
				test: {
					projects: {
						test: { name: string; include?: string[]; exclude: string[] };
					}[];
				};
			}
		).test.projects.map((project) => project.test);
		for (const file of waiting) {
			const listed = projects.filter((project) =>
				project.include?.includes(file),
			);
			expect(listed.length, file).toBeLessThanOrEqual(2);
			expect(
				registries,
				`${file}: listed in a lane that has no rule for it`,
			).toEqual(expect.arrayContaining(listed.map((project) => project.name)));
			expect(
				projects
					.filter((project) => !project.exclude.includes(file))
					.filter((project) => !project.include || listed.includes(project))
					.map((project) => project.name),
				file,
			).toEqual(unitOnly.includes(file) ? [] : ["waiting"]);
			expect(fs.existsSync(file), file).toBe(true);
		}
	});
});
