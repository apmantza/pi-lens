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
import { runInstalledCommands } from "../../scripts/installed-commands.mjs";
import {
	GATE_DEADLINE_MS,
	judgeInstallJobs,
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
	const gate = async (gh: (args: string[]) => string) => {
		let clock = 0;
		const lines: string[] = [];
		const code = await runGate({
			repository: "o/r",
			runId: "1",
			gh,
			now: () => clock,
			sleep: async () => {
				clock += GATE_DEADLINE_MS / 2;
			},
			log: (line: string) => lines.push(line),
		});
		return { code, out: lines.join("\n") };
	};

	/**
	 * What GitHub answers about a run whose macOS npm cell is `queued`, got no
	 * runner, or was `taken` between the list and the re-read. The gate reads it
	 * through ci-verdict.mjs's own `readUntestedLeg`.
	 */
	const world = (
		cell: "queued" | "no-runner" | "taken",
		{
			jobs = (rows: Job[]) => rows,
			failedReads = 0,
		}: { jobs?: (rows: Job[]) => Job[]; failedReads?: number } = {},
	) => {
		const name = cellJobName(MAC);
		const noRunner = cell === "no-runner";
		const status = noRunner ? "completed" : "queued";
		const conclusion = noRunner ? "cancelled" : null;
		const rows = withCell("macos-latest", status, conclusion).map((job) =>
			job.name === name
				? {
						...job,
						id: 7,
						html_url: "https://github.com/o/r/actions/runs/1/job/7",
					}
				: job,
		);
		const detail = {
			id: 7,
			name,
			head_sha: "abc",
			status: cell === "taken" ? "in_progress" : status,
			conclusion,
			runner_id: cell === "taken" ? 3 : 0,
			runner_name: cell === "taken" ? "mac-3" : "",
			steps: [],
		};
		const reads = { job: 0 };
		const gh = (args: string[]) => {
			const url = args[1] ?? "";
			if (url.includes("/runs/1/jobs")) return listing(jobs(rows));
			if (url.endsWith("/annotations"))
				return JSON.stringify([
					{
						annotation_level: "failure",
						message: "The job was not acquired by Runner of type hosted",
					},
				]);
			if (url.endsWith("/actions/jobs/7")) {
				if (++reads.job <= failedReads) throw new Error("HTTP 502");
				return JSON.stringify(detail);
			}
			return JSON.stringify({
				total_count: 1,
				check_runs: [
					{
						id: 7,
						status,
						conclusion,
						started_at: "2026-12-22T00:00:00Z",
					},
				],
			});
		};
		return { gh, reads };
	};

	it("publishes a passed matrix", async () => {
		expect((await gate(() => listing(passed()))).code).toBe(0);
	});

	// Recurrence: a busy macOS queue blocked the release after 45 minutes.
	it("publishes a macOS cell still queued at the deadline, and prints it", async () => {
		const result = await gate(world("queued").gh);
		expect(result.code).toBe(0);
		expect(result.out).toContain(
			`not measured on macOS: ${cellJobName(MAC)} (queued)`,
		);
		expect(result.out).toContain("waiting on 1 job(s)");
	});

	it("publishes past a macOS cell no runner took, at once", async () => {
		const result = await gate(world("no-runner").gh);
		expect(result.code).toBe(0);
		expect(result.out).toContain(`${cellJobName(MAC)} (no-runner)`);
		expect(result.out).not.toContain("waiting");
	});

	// Recurrence: #6486 F4. One failed re-read, or a runner taking the job
	// between the list and the re-read, blocked the release at once.
	it.each(["queued", "no-runner"] as const)(
		"polls again after a failed read of a %s cell",
		async (cell) => {
			const run = world(cell, { failedReads: 1 });
			const result = await gate(run.gh);
			expect(result.code).toBe(0);
			expect(run.reads.job).toBeGreaterThan(1);
			expect(result.out).toContain("waiting on 1 job(s)");
		},
	);

	it("waits on a cell a runner has just taken, and blocks at the deadline", async () => {
		const result = await gate(world("taken").gh);
		expect(result.code).toBe(1);
		expect(result.out).toContain("waiting on 1 job(s)");
		expect(result.out).toContain(`BLOCK ${cellJobName(MAC)}: queued/null`);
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

	it.each(["macos-latest", "ubuntu-latest"])(
		"blocks a %s cell still running at the deadline",
		async (os) => {
			const result = await gate(() => listing(withCell(os, "in_progress")));
			expect(result.code).toBe(1);
			expect(result.out).toContain(
				`BLOCK ${cellJobName({ os, pm: "npm" })}: in_progress`,
			);
		},
	);

	it("blocks a Linux cell still queued at the deadline", async () => {
		const result = await gate(() =>
			listing(withCell("ubuntu-latest", "queued")),
		);
		expect(result.code).toBe(1);
		expect(result.out).toContain("BLOCK ");
	});

	it("blocks a queued macOS cell beside a failed one", async () => {
		const failed = cellJobName({ os: "macos-latest", pm: "pnpm" });
		const result = await gate(
			world("queued", {
				jobs: (rows) =>
					rows.map((job) =>
						job.name === failed ? { ...job, conclusion: "failure" } : job,
					),
			}).gh,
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

	// Recurrence: #6486 C6. `uses["toString"]` is inherited, ran as the
	// command's use and passed without starting anything.
	it.each(["toString", "constructor", "__proto__"])(
		"refuses a bin command named %s",
		async (command) => {
			root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-install-cell-"));
			fs.writeFileSync(
				path.join(root, "package.json"),
				`{"bin":{"${command}":"x.js"}}`,
			);
			expect(
				await runInstalledCommands(root, path.join(root, "scratch"), {
					env: {},
				}),
			).toEqual([
				`${command}: no use listed in scripts/installed-commands.mjs`,
			]);
		},
	);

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
