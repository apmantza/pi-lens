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
type Job = {
	name?: string;
	needs?: string | string[];
	if?: string;
	uses?: string;
	with?: Record<string, unknown>;
	"continue-on-error"?: unknown;
	steps?: Array<{ name?: string; run?: string }>;
};
const load = (file: string) =>
	yaml.load(
		fs.readFileSync(path.join(ROOT, ".github/workflows", file), "utf8"),
	) as { on?: Record<string, unknown>; jobs: Record<string, Job> };
const needsOf = (job: Job) =>
	Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
const flat = (expr: unknown) =>
	String(expr ?? "")
		.replace(/\s+/g, " ")
		.trim();

const release = load("release.yml").jobs;

// Recurrence (#6193, #6209 review F1 and F2): 4.6.2 published while a `git:`
// install of it failed under Bun and pnpm. The cells that judge installs ran
// in install-smoke.yml, whose push trigger is path-filtered, so a release
// commit touching no install path started none, and the first gate waited for
// them only after the tag and the GitHub release existed. The release now runs
// the cells on its own commit and tags only after they pass.
describe("release.yml runs the install cells before it tags (#6193)", () => {
	const cells = release["install-cells"];

	it("calls install-cells.yml on the commit it tags or publishes", () => {
		expect(cells.uses).toBe("./.github/workflows/install-cells.yml");
		expect(cells.with).toEqual({
			ref: "${{ needs.prepare.outputs.publish_ref }}",
		});
		expect(needsOf(cells)).toEqual(["prepare"]);
		// Every run that may publish runs the cells; nothing about the commit's
		// paths decides it.
		expect(flat(cells.if)).toBe(
			"needs.prepare.outputs.should_publish == 'true' || github.event_name == 'workflow_dispatch'",
		);
		expect(cells["continue-on-error"]).toBeUndefined();
	});

	it("runs every strict cell, and no path filter can skip them", () => {
		const wf = load("install-cells.yml");
		expect(Object.keys(wf.on ?? {})).toEqual(["workflow_call"]);
		expect(Object.keys(wf.jobs).sort()).toEqual(["git-install", "npm-strict"]);
		for (const job of Object.values(wf.jobs)) {
			expect(job.if).toBeUndefined();
			expect(job["continue-on-error"]).toBeUndefined();
		}
	});

	// A red, cancelled or skipped cell must leave no tag: the tag job needs the
	// cells, its `if` requires their success, and it carries no status function
	// (`always()`, `!cancelled()`, `failure()`) that would run it past a red.
	it("creates the tag and the GitHub release only after the cells pass", () => {
		const tag = release.release;
		expect(needsOf(tag)).toEqual(
			expect.arrayContaining(["prepare", "install-cells"]),
		);
		expect(flat(tag.if)).toContain("needs.install-cells.result == 'success'");
		expect(flat(tag.if)).not.toMatch(/always\(\)|cancelled\(\)|failure\(\)/);
		expect(
			(tag.steps ?? []).some((s) =>
				String(s.run ?? "").includes("gh release create"),
			),
		).toBe(true);
	});

	// publish-npm's own condition is evaluated in release-publish-gate.test.ts.
	it("publish-npm needs the cells", () => {
		expect(needsOf(release["publish-npm"])).toEqual(
			expect.arrayContaining(["prepare", "install-cells", "release"]),
		);
	});
});
