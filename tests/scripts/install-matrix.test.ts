/**
 * #6481 — the decisions of the install matrix.
 *
 * Recurrence: pi-lens 4.7.0 published with a 7-9 s first start, 1212 MB peak
 * memory and two commands that crash at launch, because CI never installed the
 * package the way a user does. These pin which cells a run has, what a cell
 * refuses and what the release does with the cells' job fields.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import {
	cellBudgetFailures,
	resolvableHostPackages,
	START_BUDGETS,
} from "../../scripts/install-cell.mjs";
import {
	CELL_OSES,
	CELL_PMS,
	cellJobName,
	cellsFor,
} from "../../scripts/install-matrix-cells.mjs";
import {
	GATE_DEADLINE_MS,
	judgeInstallJobs,
	readFromCiVerdict,
	runGate,
} from "../../scripts/release-install-gate.mjs";

const ALL = cellsFor({ event: "release" });
const names = (cells: ReturnType<typeof cellsFor>) =>
	cells.map((c) => `${c.os}/${c.pm}`);

describe("cellsFor (#6481)", () => {
	it("runs every platform and manager outside a pull request", () => {
		expect(ALL).toHaveLength(CELL_OSES.length * CELL_PMS.length);
		for (const event of ["schedule", "workflow_dispatch", "push"])
			expect(cellsFor({ event, code: "false", install: "false" })).toEqual(ALL);
	});

	it("runs only the Linux npm cell for a pull request that changes code", () => {
		expect(
			names(
				cellsFor({ event: "pull_request", code: "true", install: "false" }),
			),
		).toEqual(["ubuntu-latest/npm"]);
	});

	it("runs eight cells, two of them macOS, when install paths change", () => {
		const cells = cellsFor({
			event: "pull_request",
			code: "true",
			install: "true",
		});
		expect(cells).toHaveLength(8);
		expect(names(cells.filter((c) => c.os === "macos-latest"))).toEqual([
			"macos-latest/npm",
			"macos-latest/pnpm",
		]);
	});

	it("runs no cell for a docs-only pull request", () => {
		expect(
			cellsFor({ event: "pull_request", code: "false", install: "false" }),
		).toEqual([]);
	});

	// A failed classify step leaves both outputs empty.
	it("runs the wide set when the classification is missing", () => {
		expect(
			cellsFor({ event: "pull_request", code: "", install: "" }),
		).toHaveLength(8);
	});
});

type Job = { name: string; status: string; conclusion: string | null };
const PACK: Job = {
	name: "install-matrix / pack",
	status: "completed",
	conclusion: "success",
};
const passed = () => [
	PACK,
	...ALL.map((c) => ({
		name: cellJobName(c),
		status: "completed",
		conclusion: "success" as string | null,
	})),
];
const withCell = (
	os: string,
	status: string,
	conclusion: string | null = null,
) =>
	passed().map((job) =>
		job.name === cellJobName({ os, pm: "npm" })
			? { ...job, status, conclusion }
			: job,
	);
const never = () => null;
const MAC = { os: "macos-latest", pm: "npm" };

describe("judgeInstallJobs (#6481)", () => {
	it("passes when every cell succeeded", () => {
		expect(judgeInstallJobs(passed(), never)).toEqual({
			block: [],
			wait: [],
			notMeasured: [],
		});
	});

	it.each(["ubuntu-latest", "windows-latest", "macos-latest"])(
		"blocks a failed %s cell",
		(os) => {
			const verdict = judgeInstallJobs(
				withCell(os, "completed", "failure"),
				never,
			);
			expect(verdict.block).toEqual([
				`${cellJobName({ os, pm: "npm" })}: completed/failure`,
			]);
		},
	);

	it.each(["cancelled", "skipped", "timed_out", null])(
		"blocks a Linux cell that concluded %s, whatever a runner probe says",
		(conclusion) => {
			expect(
				judgeInstallJobs(
					withCell("ubuntu-latest", "completed", conclusion),
					() => "no-runner",
				).block,
			).toHaveLength(1);
		},
	);

	it("waits for a queued or running Linux cell", () => {
		for (const status of ["queued", "in_progress"])
			expect(
				judgeInstallJobs(withCell("ubuntu-latest", status), never).wait,
			).toHaveLength(1);
	});

	it("waits for a running macOS cell even when the probe would excuse it", () => {
		const verdict = judgeInstallJobs(
			withCell("macos-latest", "in_progress"),
			() => "no-runner",
		);
		expect(verdict.wait).toHaveLength(1);
		expect(verdict.notMeasured).toEqual([]);
	});

	it("publishes past a macOS cell that got no runner", () => {
		const verdict = judgeInstallJobs(
			withCell("macos-latest", "completed", "cancelled"),
			() => "no-runner",
		);
		expect(verdict.block).toEqual([]);
		expect(verdict.wait).toEqual([]);
		expect(verdict.notMeasured).toEqual([
			`${cellJobName({ os: "macos-latest", pm: "npm" })} (no-runner)`,
		]);
	});

	it("waits for a queued macOS cell and publishes nothing past it", () => {
		const verdict = judgeInstallJobs(
			withCell("macos-latest", "queued"),
			() => "queued",
		);
		expect(verdict).toMatchObject({ block: [], notMeasured: [] });
		expect(verdict.wait).toHaveLength(1);
	});

	it("waits on a cancelled macOS cell that may have run", () => {
		const verdict = judgeInstallJobs(
			withCell("macos-latest", "completed", "cancelled"),
			never,
		);
		expect(verdict).toMatchObject({ block: [], notMeasured: [] });
		expect(verdict.wait).toHaveLength(1);
	});

	it("blocks a missing cell once the pack failed, and waits for it before", () => {
		const failedPack = [{ ...PACK, conclusion: "failure" }];
		expect(judgeInstallJobs(failedPack, never).block).toHaveLength(ALL.length);
		expect(judgeInstallJobs([PACK], never).wait).toHaveLength(ALL.length);
	});
});

describe("runGate (#6481)", () => {
	const listing = (jobs: Job[]) =>
		JSON.stringify({ total_count: jobs.length, jobs });
	const gate = async (gh: () => string, readUntested = never) => {
		let clock = 0;
		const lines: string[] = [];
		const code = await runGate({
			repository: "o/r",
			runId: "1",
			gh,
			readUntested,
			now: () => clock,
			sleep: async () => {
				clock += GATE_DEADLINE_MS / 2;
			},
			log: (line: string) => lines.push(line),
		});
		return { code, out: lines.join("\n") };
	};

	it("publishes a passed matrix", async () => {
		expect((await gate(() => listing(passed()))).code).toBe(0);
	});

	// Recurrence: a busy macOS queue blocked the release after 45 minutes.
	const queued = (() => "queued") as unknown as typeof never;

	it("publishes a macOS cell still queued at the deadline, and prints it", async () => {
		const result = await gate(
			() => listing(withCell("macos-latest", "queued")),
			queued,
		);
		expect(result.code).toBe(0);
		expect(result.out).toContain(
			`not measured on macOS: ${cellJobName(MAC)} (queued)`,
		);
		expect(result.out).toContain("waiting on 1 job(s)");
	});

	it.each(["macos-latest", "ubuntu-latest"])(
		"blocks a %s cell still running at the deadline",
		async (os) => {
			const result = await gate(
				() => listing(withCell(os, "in_progress")),
				queued,
			);
			expect(result.code).toBe(1);
			expect(result.out).toContain(
				`BLOCK ${cellJobName({ os, pm: "npm" })}: in_progress`,
			);
		},
	);

	it("blocks a Linux cell still queued at the deadline", async () => {
		const result = await gate(
			() => listing(withCell("ubuntu-latest", "queued")),
			queued,
		);
		expect(result.code).toBe(1);
		expect(result.out).toContain("BLOCK ");
	});

	it("blocks a queued macOS cell beside a failed one", async () => {
		const failed = cellJobName({ os: "macos-latest", pm: "pnpm" });
		const result = await gate(
			() =>
				listing(
					withCell("macos-latest", "queued").map((job) =>
						job.name === failed ? { ...job, conclusion: "failure" } : job,
					),
				),
			queued,
		);
		expect(result.code).toBe(1);
		expect(result.out).toContain(`BLOCK ${failed}: completed/failure`);
	});

	it("judges the deadline on a reading taken at it", async () => {
		let reads = 0;
		const result = await gate(() =>
			listing(
				++reads < 3 ? withCell("ubuntu-latest", "in_progress") : passed(),
			),
		);
		expect(result.code).toBe(0);
		expect(reads).toBe(3);
	});

	// Recurrence: #6486 F4. One failed re-read, or a runner taking the job
	// between the list and the re-read, blocked the release at once.
	it.each([
		["queued", null],
		["completed", "cancelled"],
	])(
		"polls again when a %s macOS cell gets no answer",
		async (status, conclusion) => {
			let asked = 0;
			const result = await gate(
				() => listing(withCell("macos-latest", status, conclusion)),
				(() => (++asked < 2 ? null : "no-runner")) as unknown as typeof never,
			);
			expect(result.code).toBe(0);
			expect(asked).toBe(2);
		},
	);

	it("blocks a macOS cell that never gets an answer, at the deadline", async () => {
		const result = await gate(() =>
			listing(withCell("macos-latest", "queued")),
		);
		expect(result.code).toBe(1);
		expect(result.out).toContain(`BLOCK ${cellJobName(MAC)}: queued/null`);
		expect(result.out).toContain("waiting on 1 job(s): ");
	});

	it.each(["failure", "skipped", null, "timed_out"])(
		"blocks at once on a macOS cell that finished with %s",
		async (conclusion) => {
			const result = await gate(() =>
				listing(withCell("macos-latest", "completed", conclusion)),
			);
			expect(result.code).toBe(1);
			expect(result.out).not.toContain("waiting");
		},
	);

	// Recurrence: #6486 F5. Run 51112239403 printed six waiting cells as blocked.
	it("prints a waiting cell as waiting beside a blocked one", async () => {
		const failed = cellJobName({ os: "windows-latest", pm: "npm" });
		const waiting = cellJobName({ os: "ubuntu-latest", pm: "npm" });
		const result = await gate(() =>
			listing(
				withCell("ubuntu-latest", "queued").map((job) =>
					job.name === failed ? { ...job, conclusion: "failure" } : job,
				),
			),
		);
		expect(result.out).toContain(`BLOCK ${failed}`);
		expect(result.out).toContain(`still waiting: ${waiting}`);
		expect(result.out).not.toContain(`BLOCK ${waiting}`);
	});

	it("prints a macOS cell that got no runner and publishes", async () => {
		const result = await gate(
			() => listing(withCell("macos-latest", "completed", "cancelled")),
			(() => "no-runner") as unknown as typeof never,
		);
		expect(result.code).toBe(0);
		expect(result.out).toContain("not measured on macOS");
	});

	it.each([
		[
			"an API error",
			() => {
				throw new Error("HTTP 502");
			},
		],
		["a body that is not JSON", () => "<html>"],
		[
			"a truncated job list",
			() => JSON.stringify({ total_count: 200, jobs: passed() }),
		],
	])("blocks on %s at the deadline", async (_label, gh) => {
		const result = await gate(gh);
		expect(result.code).toBe(1);
		expect(result.out).toContain("BLOCK unreadable");
	});
});

describe("readFromCiVerdict (#6481)", () => {
	// Recurrence: an Actions job carries `html_url`, and the shared rule reads a
	// check-run's `detailsUrl`, so every cancelled macOS cell would block.
	it("hands the shared rule the job's URL as detailsUrl", () => {
		const read = readFromCiVerdict("o/r", (_repository, row) => ({
			untested: row.detailsUrl === "u/job/7" ? "no-runner" : null,
		}));
		expect(read({ id: 7, html_url: "u/job/7" })).toBe("no-runner");
		expect(read({ id: 7 })).toBeNull();
	});

	it("answers null on a tree without the shared rule", () => {
		expect(readFromCiVerdict("o/r", undefined)({ id: 7 })).toBeNull();
	});
});

describe("the job names the gate reads (#6481)", () => {
	// Recurrence: a renamed job or caller reads as "not in the run" and every
	// release blocks, or a renamed matrix key drops a platform from the gate.
	const read = (file: string) =>
		yaml.load(
			fs.readFileSync(
				path.resolve(import.meta.dirname, "../../.github/workflows", file),
				"utf8",
			),
		) as { jobs: Record<string, { name?: string; uses?: string }> };

	// Recurrence: #6486 F7. `if: false` on the verdict step left every test
	// green and the gate reading the job as a success.
	it("runs the cell's verdict step unconditionally", () => {
		const cell = read("install-matrix.yml").jobs.cell as unknown as {
			if?: unknown;
			"continue-on-error"?: unknown;
			steps: Array<Record<string, unknown>>;
		};
		const verdict = cell.steps.filter((step) =>
			String(step.run).includes("scripts/install-cell.mjs"),
		);
		expect(verdict).toHaveLength(1);
		for (const part of [cell, verdict[0]]) {
			expect(part).not.toHaveProperty("if");
			expect(part).not.toHaveProperty("continue-on-error");
		}
	});

	it("match install-matrix.yml as release.yml calls it", () => {
		const matrix = read("install-matrix.yml").jobs;
		expect(read("release.yml").jobs["install-matrix"]?.uses).toBe(
			"./.github/workflows/install-matrix.yml",
		);
		expect(matrix.pack?.name).toBe("pack");
		expect(matrix.cell?.name).toBe(
			"cell · ${{ matrix.os }} · ${{ matrix.pm }}",
		);
	});
});

describe("install cell verdicts (#6481)", () => {
	let root: string | undefined;
	afterEach(() => {
		if (root) fs.rmSync(root, { recursive: true, force: true });
		root = undefined;
	});

	const plant = (...dir: string[]) => {
		fs.mkdirSync(path.join(...dir), { recursive: true });
		fs.writeFileSync(path.join(...dir, "package.json"), "{}");
	};

	it("finds a host package that resolves from the installed tree", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-install-cell-"));
		const packageDir = path.join(root, "node_modules", "pi-lens");
		plant(packageDir);
		expect(resolvableHostPackages(packageDir)).toEqual([]);
		plant(root, "node_modules", "typebox");
		expect(resolvableHostPackages(packageDir)).toEqual([
			expect.stringContaining("typebox at "),
		]);
	});

	const round = (over: Partial<Record<string, number>> = {}) => ({
		first: 800,
		second: 700,
		peakKb: 190_000,
		cachedBytes: 2575,
		...over,
	});

	it("passes starts inside the budget", () => {
		expect(cellBudgetFailures([round(), round()], "linux")).toEqual([]);
	});

	// The numbers 4.7.0 gave on Linux.
	it.each(Object.keys(START_BUDGETS))("reds 4.7.0 on %s", (platform) => {
		const old = round({ first: 7926, peakKb: 1_241_000 });
		const failures = cellBudgetFailures([old, old], platform).join("\n");
		expect(failures).toContain("first start took 7926 ms");
		expect(failures).toContain("peak memory 1212 MB");
	});

	it("judges the measured rounds when one round lost its peak sample", () => {
		const lost = round({ peakKb: undefined });
		expect(cellBudgetFailures([round(), lost], "win32")).toEqual([]);
		expect(
			cellBudgetFailures([round({ peakKb: 1212 * 1024 }), lost], "win32"),
		).toContain("peak memory 1212 MB, budget 600 MB");
	});

	it("refuses an unmeasured peak and an unknown platform", () => {
		expect(cellBudgetFailures([round({ peakKb: 0 })], "linux")).toContain(
			"peak memory was not measured",
		);
		expect(cellBudgetFailures([round()], "aix")).toEqual([
			"no start budget for platform aix",
		]);
	});
});
