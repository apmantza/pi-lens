import { describe, expect, it } from "vitest";
import { capFindings } from "../../clients/findings-cap.js";

// #6680: four callers each had their own cut, and one hid an error behind
// warnings. A caller sorts the kept rows, so they must not be its input array.
describe("capFindings", () => {
	const rank = (row: { rank: number }) => row.rank;

	it("keeps the lowest ranks, the first rows of a tie, and input order", () => {
		const rows = [
			{ id: "a", rank: 10 },
			{ id: "b", rank: 2 },
			{ id: "c", rank: 10 },
			{ id: "d", rank: 1 },
		];
		const { kept, hidden } = capFindings(rows, 3, rank);
		expect(kept.map((row) => row.id)).toEqual(["a", "b", "d"]);
		expect(hidden.map((row) => row.id)).toEqual(["c"]);
	});

	it.each([2, 1])(
		"leaves the input unchanged when kept is sorted (cap %i)",
		(cap) => {
			const rows = [
				{ id: "a", rank: 2 },
				{ id: "b", rank: 1 },
			];
			capFindings(rows, cap, rank).kept.sort((l, r) => l.rank - r.rank);
			expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
		},
	);
});
