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
	strategy?: unknown;
	steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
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
		expect(Object.keys(wf.jobs).sort()).toEqual([
			"git-install",
			"git-install-pnpm12",
			"npm-strict",
		]);
		for (const job of Object.values(wf.jobs)) {
			expect(job.if).toBeUndefined();
			expect(job["continue-on-error"]).toBeUndefined();
		}
	});

	// Recurrence (#6209 verify r2, F15): `matrix: { exclude: [{ pm: bun }] }`
	// dropped the Bun cell from the gate while the pm list still read
	// `[npm, bun, pnpm]` and every test passed; a skipped matrix cell is not a
	// red job. The whole strategy is pinned, so an `exclude`, an `include`, a
	// `max-parallel` or any other key refuses.
	it("pins the git-install strategy exactly, with no exclude or include", () => {
		const wf = load("install-cells.yml");
		expect(wf.jobs["git-install"].strategy).toEqual({
			"fail-fast": false,
			matrix: { pm: ["npm", "bun", "pnpm"] },
		});
		expect(wf.jobs["npm-strict"].strategy).toBeUndefined();
	});

	// A red, cancelled or skipped cell must leave no tag: the tag job needs the
	// cells and its whole `if` is pinned. Recurrence (#6209 verify r2, F14): the
	// check was a substring plus a ban on `always()`, `cancelled()` and
	// `failure()`, so `(cells == 'success' || cells == 'failure') && ...` kept
	// the substring, avoided the banned calls and tagged on a red cell with 917
	// tests green. A gate admits one known-good form and refuses every other.
	it("creates the tag and the GitHub release only after the cells pass", () => {
		const tag = release.release;
		expect(needsOf(tag)).toEqual(
			expect.arrayContaining(["prepare", "install-cells"]),
		);
		expect(flat(tag.if)).toBe(
			"needs.prepare.outputs.should_release == 'true' && needs.install-cells.result == 'success' && needs.install-gate.result == 'success' && (github.event_name == 'schedule' || github.ref == 'refs/heads/master')",
		);
		expect(tag["continue-on-error"]).toBeUndefined();
		expect(
			(tag.steps ?? []).some((s) =>
				String(s.run ?? "").includes("gh release create"),
			),
		).toBe(true);
	});

	// Recurrence (#6209 verify r2, F16): `gh release create` with no --target
	// tags the default branch tip, not the commit the cells judged. The cells
	// take a few minutes (more on a re-run), and a merge to master in that
	// window would tag a commit no cell tested. The tag job runs only when
	// should_release is true, where publish_ref is the run's own sha.
	it("tags the commit the cells tested, never the branch tip", () => {
		const steps = release.release.steps ?? [];
		const creating = steps.filter((s) =>
			/gh release|git tag|git push/.test(String(s.run ?? "")),
		);
		expect(creating.map((s) => s.name)).toEqual(["Create GitHub release"]);
		expect(creating[0].env?.PUBLISH_REF).toBe(
			"${{ needs.prepare.outputs.publish_ref }}",
		);
		expect(flat(creating[0].run)).toBe(
			'gh release create "$TAG" --title "$TAG" --notes-file "$RUNNER_TEMP/release-notes.md" --target "$PUBLISH_REF"',
		);
	});

	// publish-npm's own condition is evaluated in release-publish-gate.test.ts.
	it("publish-npm needs the cells", () => {
		expect(needsOf(release["publish-npm"])).toEqual(
			expect.arrayContaining(["prepare", "install-cells", "release"]),
		);
	});
});
