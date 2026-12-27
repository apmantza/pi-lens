import { describe, expect, it } from "vitest";
import { run } from "../../scripts/last-macos-pass.mjs";

// #3801: macOS runs nightly and a night with no machine is not a red, so the
// release preflight must be able to say when macOS last passed. Recurrence
// prevented: a run with skipped, cancelled or missing macOS jobs read as a pass.
const NIGHTLY = "macos-nightly / Install test (macos-latest)";
const PI = "pi-load · macos-latest · curl";
const NOW = Date.parse("2026-12-26T12:00:00Z");

const runRow = (id: number, day: number, event = "schedule") => ({
	id,
	event,
	head_sha: `${id}`.repeat(40).slice(0, 40),
	created_at: `2026-12-${day}T06:00:00Z`,
});
const job = (name: string, conclusion: string) => ({ name, conclusion });

function judge(
	runs: ReturnType<typeof runRow>[],
	jobs: Record<number, ReturnType<typeof job>[]>,
) {
	const lines: string[] = [];
	const code = run({
		repository: "o/r",
		now: () => NOW,
		log: (line: string) => lines.push(line),
		ghExec: (args: string[]) => {
			expect(args[0]).toBe("api");
			const endpoint = args[1] ?? "";
			const id = /runs\/(\d+)\/jobs/.exec(endpoint)?.[1];
			if (id) return JSON.stringify({ jobs: jobs[Number(id)] ?? [] });
			// GitHub's own filter and page size.
			const url = new URL(endpoint, "https://api.github.com/");
			expect(url.pathname).toBe(
				"/repos/o/r/actions/workflows/install-smoke.yml/runs",
			);
			const event = url.searchParams.get("event");
			const matching = runs.filter((row) => !event || row.event === event);
			return JSON.stringify({
				workflow_runs: matching.slice(
					0,
					Number(url.searchParams.get("per_page")),
				),
			});
		},
	});
	return { code, lines };
}

describe("last-macos-pass", () => {
	it("prints the newest run whose macOS jobs all succeeded", () => {
		const { code, lines } = judge([runRow(2, 25), runRow(1, 24)], {
			2: [job(NIGHTLY, "success"), job(PI, "success")],
			1: [job(NIGHTLY, "success"), job(PI, "success")],
		});
		expect(code).toBe(0);
		expect(lines).toEqual(["macOS last passed 2026-12-25 on 2222222 (run 2)"]);
	});

	it.each([
		["no machine", [job(NIGHTLY, "cancelled")]],
		["a skipped leg", [job(NIGHTLY, "skipped")]],
		["no nightly leg", [job(PI, "success")]],
		["no pi-load cell", [job(NIGHTLY, "success")]],
		[
			"a skipped pi-load job",
			[job(NIGHTLY, "success"), job("pi-load · ${{ matrix.os }}", "skipped")],
		],
		["a red pi-load cell", [job(NIGHTLY, "success"), job(PI, "failure")]],
	])("does not count a run with %s", (_label, jobs) => {
		const { code, lines } = judge([runRow(2, 25), runRow(1, 24)], {
			2: jobs,
			1: [job(NIGHTLY, "success"), job(PI, "success")],
		});
		expect(code).toBe(0);
		expect(lines[0]).toContain("2026-12-24");
	});

	// Recurrence: a Linux cell or the continue-on-error mise probe deciding a
	// macOS verdict.
	it("reads only the macOS legs, and counts a dispatch at three days", () => {
		const { code, lines } = judge(
			[
				{
					...runRow(2, 23, "workflow_dispatch"),
					created_at: "2026-12-23T12:00:00Z",
				},
			],
			{
				2: [
					job(NIGHTLY, "success"),
					job(PI, "success"),
					job("pi-load · ubuntu-latest · curl", "failure"),
					job("mise-repro · macos-latest · mise-node", "failure"),
					job("Deep smoke scope (advisory)", "skipped"),
				],
			},
		);
		expect(code).toBe(0);
		expect(lines[0]).toContain("2026-12-23");
	});

	it("warns (exit 1) when the last pass is older than three days", () => {
		const { code, lines } = judge([runRow(1, 20)], {
			1: [job(NIGHTLY, "success"), job(PI, "success")],
		});
		expect(code).toBe(1);
		expect(lines[0]).toContain("2026-12-20");
	});

	it("warns when no listed run passed, and ignores pushes", () => {
		const { code, lines } = judge([runRow(1, 25, "push")], {
			1: [job(NIGHTLY, "success"), job(PI, "success")],
		});
		expect(code).toBe(1);
		expect(lines).toEqual(["macOS: no pass in the last 0 runs"]);
	});

	// Recurrence: pushes outnumber the nightly and filled the listed page.
	it("finds a pass behind a page of pushes, newest first", () => {
		const pushes = Array.from({ length: 30 }, (_, i) =>
			runRow(100 + i, 25, "push"),
		);
		const { code, lines } = judge(
			[...pushes, runRow(1, 24), runRow(2, 25, "workflow_dispatch")],
			{
				1: [job(NIGHTLY, "success"), job(PI, "success")],
				2: [job(NIGHTLY, "success"), job(PI, "success")],
			},
		);
		expect(code).toBe(0);
		expect(lines[0]).toContain("(run 2)");
	});

	it("exits 2 when the runs cannot be read", () => {
		const lines: string[] = [];
		const code = run({
			repository: "o/r",
			now: () => NOW,
			log: (line: string) => lines.push(line),
			ghExec: () => {
				throw new Error("HTTP 502\nbody");
			},
		});
		expect(code).toBe(2);
		expect(lines).toEqual(["macOS: last pass unreadable: HTTP 502"]);
	});
});
