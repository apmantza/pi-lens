// flake-shape: none — pure verdicts, a fake clock and fetch, and committed workflow files.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import {
	judgeInstallChecks,
	main,
	REQUIRED_INSTALL_CHECKS,
} from "../../scripts/release-install-gate.mjs";

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
type Step = { name?: string; run?: string; if?: unknown; env?: unknown };
type Job = {
	name?: string;
	steps?: Step[];
	permissions?: Record<string, string>;
	strategy?: { matrix?: Record<string, unknown> };
	"continue-on-error"?: unknown;
};
const load = (file: string) =>
	yaml.load(
		fs.readFileSync(path.join(ROOT, ".github/workflows", file), "utf8"),
	) as { jobs: Record<string, Job> };

const SHA = "a".repeat(40);
const passing = () =>
	REQUIRED_INSTALL_CHECKS.map((name: string, i: number) => ({
		name,
		status: "completed",
		conclusion: "success",
		started_at: `2026-12-15T10:0${i}:00Z`,
	}));
const withCell = (name: string, over: Record<string, unknown> | null) =>
	passing()
		.filter((r: { name: string }) => r.name !== name || over !== null)
		.map((r: { name: string }) => (r.name === name ? { ...r, ...over } : r));

// Recurrence: 4.6.2 published while its `git:` install failed under Bun
// (#6193) and pnpm (#6194); the install cells ran in other workflows and the
// publish did not wait for them. Every cell must have concluded success.
describe("release install gate verdict (#6193)", () => {
	const cell = REQUIRED_INSTALL_CHECKS[2];

	it("passes only when every strict install cell concluded success", () => {
		expect(judgeInstallChecks(passing(), { final: false }).verdict).toBe(
			"pass",
		);
		expect(judgeInstallChecks(passing(), { final: true }).verdict).toBe("pass");
	});

	it.each([
		["absent", null],
		["cancelled", { conclusion: "cancelled" }],
		["skipped", { conclusion: "skipped" }],
		["failed", { conclusion: "failure" }],
		["timed out", { conclusion: "timed_out" }],
		["neutral", { conclusion: "neutral" }],
		[
			"still running at the deadline",
			{ status: "in_progress", conclusion: null },
		],
	])("blocks the publish when a cell is %s", (_label, over) => {
		const { verdict, lines } = judgeInstallChecks(withCell(cell, over), {
			final: true,
		});
		expect(verdict).toBe("fail");
		expect(lines.find((l: string) => l.startsWith(cell))).not.toMatch(
			/success$/,
		);
	});

	it("waits, rather than passes, before the deadline on an absent or running cell", () => {
		for (const over of [null, { status: "queued", conclusion: null }]) {
			expect(
				judgeInstallChecks(withCell(cell, over), { final: false }).verdict,
			).toBe("wait");
		}
		// A concluded failure does not wait for the deadline.
		expect(
			judgeInstallChecks(withCell(cell, { conclusion: "failure" }), {
				final: false,
			}).verdict,
		).toBe("fail");
	});

	it("judges the newest run of a rerun cell", () => {
		const runs = passing();
		const older = {
			...runs[0],
			conclusion: "failure",
			started_at: "2026-12-15T09:00:00Z",
		};
		expect(judgeInstallChecks([...runs, older], { final: true }).verdict).toBe(
			"pass",
		);
		const newer = {
			...runs[0],
			conclusion: "failure",
			started_at: "2026-12-15T11:00:00Z",
		};
		expect(judgeInstallChecks([...runs, newer], { final: true }).verdict).toBe(
			"fail",
		);
	});
});

describe("release install gate CLI (#6193)", () => {
	const clock = () => {
		let t = 0;
		return {
			now: () => t,
			sleep: async (ms: number) => {
				t += ms;
			},
		};
	};
	const quiet = () => {};

	it("exits 1 when a cell never appears before the deadline", async () => {
		const c = clock();
		let reads = 0;
		const code = await main(
			[
				"--repo",
				"o/r",
				"--sha",
				SHA,
				"--deadline-minutes",
				"1",
				"--poll-seconds",
				"30",
			],
			{
				fetchRuns: async () => {
					reads += 1;
					return { check_runs: withCell(REQUIRED_INSTALL_CHECKS[0], null) };
				},
				...c,
				log: quiet,
			},
		);
		expect(code).toBe(1);
		expect(reads).toBeGreaterThan(1);
	});

	it("exits 0 once every cell passes, and 1 when the runs cannot be read", async () => {
		expect(
			await main(["--repo", "o/r", "--sha", SHA], {
				fetchRuns: async () => ({ check_runs: passing() }),
				...clock(),
				log: quiet,
			}),
		).toBe(0);
		expect(
			await main(["--repo", "o/r", "--sha", SHA, "--deadline-minutes", "0"], {
				fetchRuns: async () => {
					throw new Error("HTTP 502");
				},
				...clock(),
				log: quiet,
			}),
		).toBe(1);
		expect(await main(["--repo", "o/r", "--sha", "main"], { log: quiet })).toBe(
			1,
		);
	});
});

describe("release.yml publish-npm waits for the install gate (#6193)", () => {
	const job = load("release.yml").jobs["publish-npm"];
	const steps = job.steps ?? [];
	const at = (pred: (s: Step) => boolean) => steps.findIndex(pred);
	const gate = at((s) =>
		String(s.run ?? "").includes("release-install-gate.mjs"),
	);

	it("runs the gate, unconditionally, before anything is installed or published", () => {
		expect(gate).toBeGreaterThanOrEqual(0);
		expect(String(steps[gate].run).trim()).toBe(
			'node scripts/release-install-gate.mjs --repo "$GITHUB_REPOSITORY" --sha "$(git rev-parse HEAD)"',
		);
		expect(steps[gate].if).toBeUndefined();
		expect(job["continue-on-error"]).toBeUndefined();
		for (const s of steps)
			expect(
				(s as Record<string, unknown>)["continue-on-error"],
			).toBeUndefined();
		expect(gate).toBeLessThan(at((s) => s.name === "Install dependencies"));
		expect(gate).toBeLessThan(at((s) => s.name === "Publish to npm"));
		expect(job.permissions?.checks).toBe("read");
	});

	// Recurrence: a renamed job would leave the gate waiting on a name no run
	// carries and block every release. The names come from the workflows.
	it("requires exactly the check names the install jobs report", () => {
		const ci = load("ci.yml").jobs;
		const smoke = load("install-smoke.yml").jobs;
		const git = smoke["git-install"];
		const pms = git.strategy?.matrix?.pm as string[];
		expect(pms).toEqual(["bun", "pnpm"]);
		expect([...REQUIRED_INSTALL_CHECKS].sort()).toEqual(
			[
				ci["prod-install-build"].name,
				smoke["npm-strict"].name,
				...pms.map((pm) => String(git.name).replace("${{ matrix.pm }}", pm)),
			].sort(),
		);
	});
});
