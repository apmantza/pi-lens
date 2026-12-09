// #5949 recurrence guard: the real-server LSP rows witnessed one shape (one
// project, first touch, a finding appears) and stayed green 12 of 12 nights
// while users reported a fix that never confirmed clean (#5932, #5784), a
// created module left unresolved (#5835), a second project left stale
// (#5937), and a row exempt for a defect whose issue had closed (#5904, the
// fsharp row under closed #3311). Every gated row now answers every phase with
// a cell, and an exemption must cite an issue that is still OPEN.
//
// Rows and phases are read as DATA (`LSP_FIXTURES`, `LSP_PHASES`), never by
// scanning source text, so no comment or string can satisfy the census. Issue
// states come from the committed snapshot, never the network: a cited issue
// the snapshot does not hold reds, so an offline run cannot pass on an issue
// nobody recorded. The nightly gate step checks the snapshot against live
// state (`smoke-tools.mjs --grid-issues=check`).
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertNonEmptyScan } from "../support/sweep-kit.js";
import { LSP_FIXTURES, runGridIssues } from "../../scripts/smoke-tools.mjs";
import {
	cellKind,
	citedIssues,
	gridCitedIssues,
	gridPopulation,
	gridProblems,
	LSP_PHASES,
	readIssueSnapshot,
	type IssueSnapshot,
} from "../../scripts/lib/lsp-phase-grid.mjs";

type Row = { lang: string; phases?: Record<string, unknown> };

const snapshot = readIssueSnapshot();
const OPEN: IssueSnapshot = {
	issues: { "100": "OPEN", "200": "CLOSED", "300": "OPEN" },
};
const reason = (refs: string) =>
	`the server publishes nothing for this phase; ${refs}`;
const allRun = () =>
	Object.fromEntries(LSP_PHASES.map((phase) => [phase, "run"]));
const row = (phases: Record<string, unknown> | undefined): Row[] => [
	{ lang: "probe", phases },
];

describe("LSP phase grid census (#5949)", () => {
	it("gives every gated LSP row a valid cell for every phase", () => {
		const rows = gridPopulation(LSP_FIXTURES);
		assertNonEmptyScan("LSP phase-grid rows", rows.length, 30);
		expect(gridProblems(LSP_FIXTURES, snapshot)).toEqual([]);
	});

	it("records every issue a cell cites in the snapshot, and nothing else", () => {
		// A stale snapshot entry is dead weight; a missing one fails above.
		expect(
			Object.keys(snapshot.issues)
				.map(Number)
				.sort((a, b) => a - b),
		).toEqual(gridCitedIssues(LSP_FIXTURES));
	});

	it("reds a row with no phases and a row missing one cell", () => {
		expect(gridProblems(row(undefined), OPEN)).toEqual(["probe: no phases"]);
		const { secondProject: _dropped, ...rest } = allRun();
		expect(gridProblems(row(rest), OPEN)).toEqual([
			"probe.secondProject: missing cell",
		]);
	});

	it("reds an unknown phase key and every cell shape it does not admit", () => {
		expect(gridProblems(row({ ...allRun(), firstTouch: "run" }), OPEN)).toEqual(
			["probe: unknown phase firstTouch"],
		);
		for (const bad of [
			"Run",
			true,
			{},
			{ exempt: reason("#100"), run: true },
			{ exempt: "#100" },
			{ skip: reason("#100") },
			[reason("#100")],
		]) {
			expect(cellKind(bad), JSON.stringify(bad)).toBeNull();
			expect(
				gridProblems(row({ ...allRun(), fixToClean: bad }), OPEN),
			).toHaveLength(1);
		}
	});

	it("reds a reason with no bare #issue, including a URL-style reference", () => {
		for (const refs of ["see issue 100", "see apmantza/pi-lens#100"]) {
			expect(
				gridProblems(
					row({ ...allRun(), fixToClean: { exempt: reason(refs) } }),
					OPEN,
				),
			).toEqual(["probe.fixToClean: exempt reason cites no #issue"]);
		}
	});

	it("reds a reason whose issues are all closed, or absent from the snapshot", () => {
		expect(
			gridProblems(
				row({ ...allRun(), fixToClean: { exempt: reason("#200") } }),
				OPEN,
			),
		).toEqual(["probe.fixToClean: every cited issue is closed (#200)"]);
		expect(
			gridProblems(
				row({ ...allRun(), fixToClean: { knownRed: reason("#999") } }),
				OPEN,
			),
		).toEqual([
			"probe.fixToClean: cites #999, absent from the issue snapshot (run --grid-issues=refresh)",
		]);
	});

	it("admits a reason that cites one closed and one open issue", () => {
		expect(
			gridProblems(
				row({ ...allRun(), fixToClean: { exempt: reason("#200, #300") } }),
				OPEN,
			),
		).toEqual([]);
	});

	it("reds a run cell on a row the gate never drives", () => {
		expect(
			gridProblems(
				row({ ...allRun(), appears: { exempt: reason("#100") } }),
				OPEN,
			),
		).toEqual(
			LSP_PHASES.filter((phase) => phase !== "appears").map(
				(phase) =>
					`probe.${phase}: run on a row whose appears cell is exempt never runs`,
			),
		);
	});

	// The nightly half: a cited issue that closes after the snapshot was taken
	// is the #5904 shape (exempt under closed #3311 for weeks). The live check
	// must red on it, and on a state it cannot read.
	describe("--grid-issues live check", () => {
		const fixtures = [
			{
				lang: "probe",
				phases: { ...allRun(), fixToClean: { exempt: reason("#100") } },
			},
		];
		const quiet = () => {
			vi.spyOn(console, "error").mockImplementation(() => undefined);
			vi.spyOn(console, "log").mockImplementation(() => undefined);
		};
		afterEach(() => vi.restoreAllMocks());

		it("passes when live state matches the snapshot and the cell cites an open issue", async () => {
			quiet();
			expect(
				await runGridIssues("check", {
					fixtures,
					fetchState: () => "OPEN",
					snapshot: OPEN,
				}),
			).toBe(0);
		});

		it("reds an issue that closed after the snapshot", async () => {
			quiet();
			// drift from the snapshot, and the cell now cites only a closed issue
			expect(
				await runGridIssues("check", {
					fixtures,
					fetchState: () => "CLOSED",
					snapshot: OPEN,
				}),
			).toBe(2);
		});

		// Review 5966 R9: the unreadable state is one red, judged on the
		// snapshot for its cells; it used to add an "absent from the issue
		// snapshot" line per citing cell, advice refresh cannot act on.
		it("reds a state it cannot read once, and refresh then writes nothing", async () => {
			quiet();
			const errors: string[] = [];
			vi.mocked(console.error).mockImplementation((line: string) => {
				errors.push(line);
			});
			const failing = () => {
				throw new Error("gh: offline");
			};
			expect(
				await runGridIssues("check", {
					fixtures,
					fetchState: failing,
					snapshot: OPEN,
				}),
			).toBe(1);
			expect(errors).toEqual([
				"phase grid: #100: live state unreadable (gh: offline)",
			]);
			const write = vi.fn();
			expect(
				await runGridIssues("refresh", {
					fixtures,
					fetchState: failing,
					write,
				}),
			).toBe(1);
			expect(write).not.toHaveBeenCalled();
		});
	});

	it("reads only bare #N tokens as citations", () => {
		expect(citedIssues("see #12 and #34; not x#5 or o/r#6")).toEqual([12, 34]);
	});
});
