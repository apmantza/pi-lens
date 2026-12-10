// #3878: nightly reports source drift without requiring note-only declarations.
import { describe, expect, it } from "vitest";
import {
	driftForFiles,
	collectDrift,
} from "../../scripts/tla-nightly-drift.mjs";
const map = {
	families: ["file-locks", "read-guard"],
	map: { "clients/a.ts": ["file-locks", "read-guard"] },
};
describe("TLA+ nightly drift", () => {
	it("reports only note-only families and deduplicates source paths", () => {
		expect(driftForFiles(map, ["clients/a.ts"])).toEqual([
			["file-locks", ["clients/a.ts"]],
		]);
	});
	it("requires a model file in the same family to clear drift", () => {
		expect(
			driftForFiles(map, ["clients/a.ts", "formal/file-locks/M.cfg"]),
		).toEqual([]);
		expect(
			driftForFiles(map, [
				"clients/a.ts",
				"formal/read-guard/M.tla",
				"formal/file-locks/README.md",
			]),
		).toHaveLength(1);
	});
	it("refuses an unknown family and malformed row", () => {
		expect(() =>
			driftForFiles({ ...map, families: [] }, ["clients/a.ts"]),
		).toThrow("unknown family");
		expect(() =>
			driftForFiles({ ...map, map: { "clients/a.ts": [] } }, []),
		).toThrow("unclassifiable");
	});
	it("pages past unmerged and other-base PRs and bounds merges to the run window", () => {
		const pr = (number: number, merged_at: string | null, base = "master") => ({
			number,
			merged_at,
			updated_at: "2026-12-10T02:00:00Z",
			base: { ref: base },
		});
		const pages = [
			[
				pr(1, null),
				pr(2, "2026-12-10T01:00:00Z", "other"),
				pr(3, "2026-12-10T03:00:00Z"),
			],
			[
				pr(4, "2026-12-10T01:00:00Z"),
				pr(5, "2026-12-09T01:00:00Z"),
				pr(6, "2026-12-10T02:00:00Z"),
			],
			[],
		];
		const rows = collectDrift({
			map,
			since: "2026-12-09T02:00:00Z",
			until: "2026-12-10T02:00:00Z",
			listPage: (page) => pages[page - 1],
			filesForPr: () => ["clients/a.ts"],
		});
		expect(rows).toEqual([
			"- #4: file-locks (model: formal/file-locks/); clients/a.ts",
			"- #6: file-locks (model: formal/file-locks/); clients/a.ts",
		]);
	});
});
