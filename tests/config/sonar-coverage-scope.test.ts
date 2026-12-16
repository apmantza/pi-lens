// #6266: SonarCloud analysis moved from automatic analysis into ci.yml so the
// quality gate's new-code coverage condition can run. Three seams must agree,
// and each case below names the drift that breaks it:
//   - sonar-project.properties (what Sonar reads),
//   - vitest.config.ts resolveShardCoverage (what the shards measure),
//   - ci.yml (where the report is written, uploaded, merged and scanned).
// scripts/merge-lcov.mjs's own cases are tests/scripts/merge-lcov.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { minimatch } from "../../clients/deps/minimatch.js";
import yaml from "../../clients/deps/js-yaml.js";
import { SHARD_ARTIFACT_RE } from "../../scripts/merge-lcov.mjs";
import { resolveShardCoverage } from "../../vitest.config.js";
import {
	assertNonEmptyScan,
	listSourceFiles,
	relativePosix,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const ROOT = resolve(import.meta.dirname, "../..");

type Step = {
	name?: string;
	id?: string;
	if?: string;
	uses?: string;
	run?: string;
	"continue-on-error"?: boolean;
	env?: Record<string, string>;
	with?: Record<string, string>;
};
type Job = {
	name?: string;
	needs?: string | string[];
	if?: string;
	"continue-on-error"?: boolean;
	permissions?: Record<string, string>;
	steps?: Step[];
};

const ci = (
	yaml.load(
		readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8"),
	) as { jobs: Record<string, Job> }
).jobs;
const sonar = ci["sonar-scan"];
const shardJob = ci.test;
const asList = (needs: string | string[] | undefined) =>
	Array.isArray(needs) ? needs : needs ? [needs] : [];

function properties(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of readFileSync(
		resolve(ROOT, "sonar-project.properties"),
		"utf8",
	).split("\n")) {
		const text = line.trim();
		if (text === "" || text.startsWith("#")) continue;
		const at = text.indexOf("=");
		out[text.slice(0, at)] = text.slice(at + 1);
	}
	return out;
}
const csv = (value: string | undefined) =>
	(value ?? "").split(",").filter((entry) => entry !== "");
const matchesAny = (file: string, globs: string[]) =>
	globs.some((glob) => minimatch(file, glob, { dot: true }));

describe("SonarCloud scan job (#6266)", () => {
	// Recurrence: a Sonar scan becoming a merge gate. It is advisory by the name
	// suffix ci-verdict reads, by continue-on-error, and by staying out of CI
	// gate's needs; it also must not start on a workflow_dispatch run, which
	// writes no shared state (#4053).
	it("is advisory, behind every shard, and never on a dispatch run", () => {
		expect(sonar.name).toBe("SonarCloud scan (advisory)");
		expect(sonar["continue-on-error"]).toBe(true);
		expect(asList(sonar.needs)).toEqual(["test"]);
		expect(String(sonar.if)).toContain("needs.test.result == 'success'");
		expect(String(sonar.if)).toContain(
			"github.event_name != 'workflow_dispatch'",
		);
		expect(asList(ci["ci-gate"].needs)).not.toContain("sonar-scan");
		expect(sonar.permissions).toEqual({ contents: "read" });
	});

	// Recurrence: a fork or Dependabot pull request has no SONAR_TOKEN, and a
	// scan step run without one reds the job. A secret cannot be read in an `if`,
	// so the first step turns it into an output and every later step follows.
	it("skips every step after the token check when there is no token", () => {
		const steps = sonar.steps ?? [];
		expect(steps[0].id).toBe("token");
		expect(steps[0].env).toEqual({ SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}" });
		expect(steps[0].run).toContain("::notice::SONAR_TOKEN is not available");
		expect(steps[0].if).toBeUndefined();
		for (const step of steps.slice(1))
			expect(step.if, step.name ?? step.uses).toBe(
				"steps.token.outputs.present == 'true'",
			);
		expect(steps.length).toBeGreaterThan(4);
	});

	// Recurrence: a floating tag on a third-party action that sees the token.
	it("pins the scan action by commit sha with a version comment", () => {
		const scan = (sonar.steps ?? []).find((step) =>
			step.uses?.startsWith("SonarSource/sonarqube-scan-action@"),
		);
		expect(scan?.uses).toMatch(/@[0-9a-f]{40}$/);
		expect(scan?.env).toEqual({ SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}" });
		expect(
			readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8"),
		).toMatch(/sonarqube-scan-action@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
	});

	// Recurrence (producer/consumer basename drift, test-history round 3): the
	// shard names its artifact, the merge reads the name. A shard name the merge
	// cannot read reds the job on every run.
	it("uploads an artifact the merge script accepts, from the dir vitest writes to", () => {
		const run = (shardJob.steps ?? []).find(
			(step) => step.name === "Run tests",
		);
		const upload = (shardJob.steps ?? []).find(
			(step) => step.name === "Upload coverage report",
		);
		const dir = run?.env?.PI_LENS_TEST_COVERAGE_DIR;
		expect(dir).toBe("${{ runner.temp }}/unit-coverage");
		expect(upload?.with?.path).toBe(`${dir}/lcov.info`);
		expect(upload?.["continue-on-error"]).toBe(true);
		expect(upload?.if).toBe("always()");
		const name = String(upload?.with?.name)
			.replace("${{ matrix.shard }}", "3")
			.replace("${{ strategy.job-total }}", "5");
		expect(SHARD_ARTIFACT_RE.test(name)).toBe(true);
		// The scan job downloads exactly those names, into the dir the merge reads.
		const download = (sonar.steps ?? []).find((step) =>
			step.uses?.startsWith("actions/download-artifact@"),
		);
		expect(download?.with?.pattern).toBe("unit-coverage-lcov-*");
		const merge = (sonar.steps ?? []).find((step) =>
			step.run?.startsWith("node scripts/merge-lcov.mjs"),
		);
		expect(merge?.run).toBe(
			`node scripts/merge-lcov.mjs --root . --shards "$RUNNER_TEMP/unit-coverage-shards" --out ${properties()["sonar.javascript.lcov.reportPaths"]}`,
		);
		expect(download?.with?.path).toBe(
			"${{ runner.temp }}/unit-coverage-shards",
		);
	});

	// Recurrence: coverage on every vitest start is a cost on runs that read it
	// nowhere (the hygiene owner re-run, the Windows subset, the mutation and
	// diff-coverage probes, which pass their own `--coverage.*` flags).
	it("measures the Run tests step only", () => {
		const withEnv = (shardJob.steps ?? []).filter(
			(step) => step.env?.PI_LENS_TEST_COVERAGE_DIR !== undefined,
		);
		expect(withEnv.map((step) => step.name)).toEqual(["Run tests"]);
		expect(resolveShardCoverage({})).toEqual({});
		const on = resolveShardCoverage({ PI_LENS_TEST_COVERAGE_DIR: "/x" });
		expect(on.coverage?.reportsDirectory).toBe("/x");
		expect(on.coverage?.reporter).toEqual(["lcovonly"]);
		// Recurrence: a `.ts` include measured nothing (vitest.config.ts comment).
		expect(on.coverage).not.toHaveProperty("include");
	});
});

describe("sonar-project.properties (#6266)", () => {
	// Recurrence: two analysis-config homes. Automatic analysis read
	// .sonarcloud.properties; a CI scan reads sonar-project.properties. Keeping
	// both lets one drift from the other and says nothing about which is live.
	it("is the one home: the automatic-analysis file is gone and its keys moved", () => {
		expect(existsSync(resolve(ROOT, ".sonarcloud.properties"))).toBe(false);
		const keys = properties();
		expect(keys["sonar.test.inclusions"]).toBe("vitest.config.ts");
		expect(keys["sonar.cpd.exclusions"]).toBe("clients/lsp/spec-contract.ts");
		expect(keys["sonar.projectKey"]).toBe("apmantza_pi-lens");
		expect(keys["sonar.organization"]).toBe("apmantza");
		// The test file is out of main sources, or the scanner indexes it twice.
		expect(csv(keys["sonar.exclusions"])).toContain("vitest.config.ts");
	});

	// Recurrence (#6266): Sonar counts a source the lcov omits as uncovered, so a
	// source that ships but is excluded from the figure hides real coverage, and
	// a non-shipped source that is not excluded drags every PR that touches it to
	// 0% new-code coverage. Shipped = tsconfig.dist.json's own include list.
	it(
		"measures exactly the shipped source: every tracked source file is in or out on both sides",
		() => {
			const dist = JSON.parse(
				readFileSync(resolve(ROOT, "tsconfig.dist.json"), "utf8"),
			) as { include: string[] };
			const keys = properties();
			const notMain = csv(keys["sonar.exclusions"]);
			const coverageOut = csv(keys["sonar.coverage.exclusions"]);
			// Shipped through the bundle but read by vitest from scripts/, which the
			// shard report leaves out (`scripts/**`): stated, and tied to the list.
			const shippedScripts = dist.include.filter((glob) =>
				glob.startsWith("scripts/"),
			);
			expect(shippedScripts.sort()).toEqual([
				"scripts/lib/latency-log-phases.mjs",
				"scripts/lib/process-scan.mjs",
				"scripts/lib/skills-predicate.mjs",
				"scripts/lib/web-tree-sitter-dir.mjs",
			]);
			// A walk, not `git ls-files`: a real git child needs a flake-shape
			// admission, and the checked-in sources are every file with these
			// extensions outside the build and scratch trees (gitignored compiled
			// `.js` twins are not in the list).
			const tracked = listSourceFiles(ROOT, {
				extensions: [".ts", ".tsx", ".mts", ".mjs", ".cjs"],
				skipDeclarations: false,
				exclude: (file) => /^(?:dist|coverage|reports|grammars)\//.test(file),
			})
				.map((file) => relativePosix(ROOT, file))
				.filter((file) => !matchesAny(file, notMain));
			assertNonEmptyScan(
				"tracked source files Sonar analyses",
				tracked.length,
				500,
			);
			const wrong: string[] = [];
			for (const file of tracked) {
				const shipped =
					matchesAny(
						file,
						dist.include.filter((glob) => !glob.startsWith("scripts/")),
					) && !file.endsWith(".d.ts");
				const out = matchesAny(file, coverageOut);
				if (shipped && out)
					wrong.push(`${file}: shipped but coverage-excluded`);
				if (!shipped && !out)
					wrong.push(`${file}: not shipped and not coverage-excluded`);
			}
			expect(wrong.slice(0, 20)).toEqual([]);
			// What the shard report leaves out is what the properties exclude.
			const vitestOut = resolveShardCoverage({
				PI_LENS_TEST_COVERAGE_DIR: "/x",
			}).coverage?.exclude;
			for (const glob of ["tests/**", "scripts/**"]) {
				expect(vitestOut).toContain(glob);
				expect(
					matchesAny(glob.replace("**", "x.ts"), [...coverageOut, ...notMain]),
				).toBe(true);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
});
