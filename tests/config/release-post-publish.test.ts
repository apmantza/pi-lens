// flake-shape: none — reads committed workflow files only.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
type Step = {
	name?: string;
	if?: string;
	uses?: string;
	with?: Record<string, unknown>;
	run?: string;
	env?: Record<string, string>;
	"continue-on-error"?: unknown;
	"timeout-minutes"?: number;
};
type Job = {
	name?: string;
	needs?: string | string[];
	if?: string;
	permissions?: Record<string, string>;
	strategy?: unknown;
	"timeout-minutes"?: number;
	"continue-on-error"?: unknown;
	steps?: Step[];
};
const jobs = (
	yaml.load(
		fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8"),
	) as { jobs: Record<string, Job> }
).jobs;
const needsOf = (job: Job) =>
	Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
const flat = (text: unknown) =>
	String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();

const check = jobs["post-publish"];
const notify = jobs["post-publish-notify"];
const CHECKOUT = {
	ref: "${{ needs.prepare.outputs.publish_ref }}",
	"persist-credentials": false,
};

// Recurrence (#6239): nothing witnessed the npm package a release publishes;
// the next 06:00 nightly was the first install of it, and it notifies nobody
// (#6238). The job that does must run after the publish, in every package
// manager pi supports, and a skipped cell must not read as a green one.
describe("release.yml witnesses the published package (#6239)", () => {
	it("runs after publish-npm, and nothing but the notifier waits on it", () => {
		expect(check, "release.yml has no post-publish job").toBeDefined();
		expect([...needsOf(check)].sort((a, b) => a.localeCompare(b))).toEqual([
			"prepare",
			"publish-npm",
		]);
		// No `if`: it runs exactly when publish-npm succeeded (the implicit
		// success() over `needs`), so a skipped publish skips it too.
		expect(check.if).toBeUndefined();
		const waiting = Object.entries(jobs)
			.filter(([, job]) => needsOf(job).includes("post-publish"))
			.map(([name]) => name);
		expect(waiting).toEqual(["post-publish-notify"]);
	});

	// Recurrence (#6209 verify r2, F15): `matrix: { exclude: [{ pm: bun }] }`
	// dropped the Bun cell from the gate while the pm list still read
	// `[npm, bun, pnpm]`. A skipped matrix cell is not a red job, so the whole
	// strategy is pinned: an `exclude`, an `include` or any other key refuses.
	it("pins the matrix to the package managers pi supports, with no exclude or include", () => {
		expect(check.strategy).toEqual({
			"fail-fast": false,
			matrix: { pm: ["npm", "pnpm", "bun"] },
		});
	});

	it("has one verdict step, with no `if` and no `continue-on-error`", () => {
		expect(check["continue-on-error"]).toBeUndefined();
		const verdicts = (check.steps ?? []).filter((step) =>
			(step.run ?? "").includes("scripts/post-publish-check.mjs"),
		);
		expect(verdicts).toHaveLength(1);
		const verdict = verdicts[0];
		expect(verdict?.if).toBeUndefined();
		expect(verdict?.["continue-on-error"]).toBeUndefined();
		expect(verdict?.env).toEqual({
			PM: "${{ matrix.pm }}",
			PUBLISHED_VERSION: "${{ needs.prepare.outputs.version }}",
		});
		expect(flat(verdict?.run)).toBe(
			'set -euxo pipefail mkdir -p "$RUNNER_TEMP/post-publish" node scripts/post-publish-check.mjs --pm "$PM" --version "$PUBLISHED_VERSION" --pi "$RUNNER_TEMP/tools/node_modules/.bin/pi" --work "$RUNNER_TEMP/post-publish"',
		);
	});

	// #6364: the matrix result only says `failure`; the outcome file carries the
	// registry timeout the notifier must name as a timeout, including on a red
	// verdict step.
	it("uploads the check outcome for the notifier on every outcome", () => {
		const upload = (check.steps ?? []).find((s) =>
			String(s.uses).startsWith("actions/upload-artifact@"),
		);
		expect(upload?.if).toBe("always()");
		expect(upload?.["continue-on-error"]).toBe(true);
		expect(upload?.with).toEqual({
			name: "post-publish-outcome-${{ matrix.pm }}",
			path: "${{ runner.temp }}/post-publish/post-publish-outcome.json",
			"if-no-files-found": "ignore",
			overwrite: true,
			"retention-days": 1,
		});
	});

	it("checks out the release commit only, and holds read scope only", () => {
		expect(check.permissions).toEqual({ contents: "read" });
		const checkouts = (check.steps ?? []).filter((s) =>
			String(s.uses).startsWith("actions/checkout@"),
		);
		expect(checkouts).toHaveLength(1);
		expect(checkouts[0].with).toEqual(CHECKOUT);
		// #6364, #6481: 30 min wait cap + 8 min each for install, list, load and
		// the start and command check (32).
		expect(check["timeout-minutes"]).toBe(70);
	});

	// Recurrence (#4053 and the `with:` shell-variable census): an expression
	// spliced into `run:` is shell text, and the job installs and runs a package
	// from the registry. Values reach a command through `env:` only.
	it("splices no expression into any command of the two jobs", () => {
		for (const job of [check, notify])
			for (const step of job.steps ?? [])
				expect(step.run ?? "", step.name).not.toContain("${{");
	});
});

describe("release.yml files the p1 issue on a red check (#6239)", () => {
	it("runs after the publish, on a check that did not pass, from master or a schedule only", () => {
		expect(notify, "release.yml has no post-publish-notify job").toBeDefined();
		expect([...needsOf(notify)].sort((a, b) => a.localeCompare(b))).toEqual([
			"post-publish",
			"prepare",
			"publish-npm",
		]);
		// One known-good form (the writers census reads the same guard): a
		// failed, cancelled or skipped check all file, a passing one does not.
		expect(flat(notify.if)).toBe(
			"${{ !cancelled() && needs.publish-npm.result == 'success' && needs.post-publish.result != 'success' && (github.event_name == 'schedule' || github.ref == 'refs/heads/master') }}",
		);
		expect(notify["continue-on-error"]).toBeUndefined();
	});

	it("is the only job with a write scope, and holds issues alone", () => {
		expect(notify.permissions).toEqual({ contents: "read", issues: "write" });
		expect(check.permissions).toEqual({ contents: "read" });
		const checkouts = (notify.steps ?? []).filter((s) =>
			String(s.uses).startsWith("actions/checkout@"),
		);
		expect(checkouts).toHaveLength(1);
		expect(checkouts[0].with).toEqual(CHECKOUT);
	});

	it("passes the matrix result, the version and the outcomes by env, and runs the notifier", () => {
		const step = (notify.steps ?? []).at(-1);
		expect(step?.env).toEqual({
			GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
			POST_PUBLISH_OUTCOMES_DIR: "${{ runner.temp }}/post-publish-outcomes",
			POST_PUBLISH_RESULT: "${{ needs.post-publish.result }}",
			PUBLISHED_VERSION: "${{ needs.prepare.outputs.version }}",
		});
		expect(flat(step?.run)).toBe("node scripts/notify-post-publish.mjs");
	});

	// #6364: a failed matrix run uploaded one outcome file per cell; the notifier
	// downloads them before it files so a registry timeout keeps its identity.
	it("downloads the outcome artifacts before filing when the matrix failed", () => {
		const steps = notify.steps ?? [];
		const downloadIndex = steps.findIndex((s) =>
			String(s.uses).startsWith("actions/download-artifact@"),
		);
		expect(downloadIndex).toBeGreaterThanOrEqual(0);
		const download = steps[downloadIndex];
		expect(download?.if).toBe("${{ needs.post-publish.result == 'failure' }}");
		expect(download?.["continue-on-error"]).toBe(true);
		expect(download?.with).toEqual({
			pattern: "post-publish-outcome-*",
			path: "${{ runner.temp }}/post-publish-outcomes",
		});
		const fileIndex = steps.findIndex((s) =>
			(s.run ?? "").includes("notify-post-publish.mjs"),
		);
		expect(downloadIndex).toBeLessThan(fileIndex);
		// A failed download is tolerated, so the file step still runs on the
		// default success condition.
		expect(steps[fileIndex]?.if).toBeUndefined();
	});

	// Verify r3 B7: a stalled download can spend the whole job cap before the
	// file step starts. The step cap leaves at least 3 minutes of the 5-minute
	// job for File the p1 issue.
	it("bounds the diagnostic download below the notifier job deadline", () => {
		const download = (notify.steps ?? []).find((s) =>
			String(s.uses).startsWith("actions/download-artifact@"),
		);
		expect(download?.["timeout-minutes"]).toBe(2);
		expect(notify["timeout-minutes"]).toBe(5);
		expect(
			(notify["timeout-minutes"] ?? 0) - (download?.["timeout-minutes"] ?? 0),
		).toBeGreaterThanOrEqual(3);
	});
});
