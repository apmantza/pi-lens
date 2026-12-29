// #6266: SonarCloud analysis moved from automatic analysis into the nightly
// sonar-coverage.yml workflow so the quality gate's new-code coverage condition
// can run, and out of ci.yml, whose required Unit shards cannot carry V8
// coverage (round 1: four of five shards red; round 2 on the forced push path:
// three of five red). Four seams must agree, and each case below names the
// drift that breaks it:
//   - sonar-project.properties (what Sonar reads),
//   - vitest.coverage.config.ts (what the shards measure, and their budgets),
//   - sonar-coverage.yml (where the report is written, uploaded, merged and
//     scanned),
//   - ci.yml (which carries none of it).
// scripts/merge-lcov.mjs's own cases are tests/scripts/merge-lcov.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { minimatch } from "../../clients/deps/minimatch.js";
import { SHARD_ARTIFACT_RE } from "../../scripts/merge-lcov.mjs";
import baseConfig from "../../vitest.config.js";
import coverageConfig, {
	COVERAGE_BUDGET_FACTOR,
} from "../../vitest.coverage.config.js";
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
	with?: Record<string, string | boolean | number>;
};
type Job = {
	name?: string;
	needs?: string | string[];
	if?: string;
	"continue-on-error"?: boolean;
	permissions?: Record<string, string>;
	strategy?: { "fail-fast"?: boolean; matrix?: { shard?: number[] } };
	steps?: Step[];
};
type Workflow = {
	on: Record<string, unknown>;
	permissions: Record<string, string>;
	jobs: Record<string, Job>;
};

const read = (file: string) => readFileSync(resolve(ROOT, file), "utf8");
const load = (file: string) => yaml.load(read(file)) as Workflow;
const workflow = load(".github/workflows/sonar-coverage.yml");
const ci = load(".github/workflows/ci.yml");
const shards = workflow.jobs.coverage;
const report = workflow.jobs.report;
const asList = (needs: string | string[] | undefined) =>
	Array.isArray(needs) ? needs : needs ? [needs] : [];
const stepNamed = (job: Job, name: string) => {
	const found = job.steps?.find((entry) => entry.name === name);
	if (!found) throw new Error(`no "${name}" step`);
	return found;
};

function properties(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of read("sonar-project.properties").split("\n")) {
		const text = line.trim();
		if (text === "" || text.startsWith("#")) continue;
		const at = text.indexOf("=");
		out[text.slice(0, at)] = text.slice(at + 1);
	}
	return out;
}
const csv = (value: string | undefined) =>
	(value ?? "").split(",").filter((entry) => entry !== "");
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const matchesAny = (file: string, globs: string[]) =>
	globs.some((glob) => minimatch(file, glob, { dot: true }));

describe("SonarCloud coverage workflow (#6266)", () => {
	// Recurrence (#6266 rounds 1 and 2, runs 49825026778 and 49847578499): V8
	// coverage in the required Unit shards redded them (a nested vitest sharing
	// the report directory, source-map files in the census trees, timeouts at the
	// 5 s and 30 s budgets). Required runs carry none of it.
	it("keeps coverage out of ci.yml, the required run", () => {
		const text = read(".github/workflows/ci.yml");
		for (const needle of [
			"vitest.coverage.config",
			"inlineSourceMap",
			"unit-coverage",
			"merge-lcov",
			"sonarqube-scan-action",
			"SONAR_TOKEN",
		])
			expect(text, needle).not.toContain(needle);
		expect(ci.jobs).not.toHaveProperty("sonar-scan");
		expect(stepNamed(ci.jobs.test, "Build").run).toBe("npm run build");
		expect(stepNamed(ci.jobs.test, "Build").if).toBeUndefined();
	});

	// Recurrence: a scan that gates. Nothing waits on this workflow: it has no
	// pull_request or push trigger, so it reports no check, and it holds only a
	// read token (#4053).
	it("runs on the schedule and a manual dispatch only, with a read-only token", () => {
		expect(Object.keys(workflow.on).sort(byText)).toEqual([
			"schedule",
			"workflow_dispatch",
		]);
		expect(workflow.permissions).toEqual({});
		for (const job of Object.values(workflow.jobs))
			expect(job.permissions).toEqual({ contents: "read" });
	});

	// Recurrence: a different shard split than the required run. The report
	// merge refuses a count that disagrees with the artifact names, and a split
	// other than ci.yml's would measure a different partition of the suite.
	it("runs the same shards as the required Unit tests, none cancelling another", () => {
		expect(shards.strategy?.matrix?.shard).toEqual(
			ci.jobs.test.strategy?.matrix?.shard,
		);
		expect(shards.strategy?.["fail-fast"]).toBe(false);
	});

	// Recurrence (round 2, F2): external `.js.map` files put 590 entries into the
	// trees the clean-exit census walks. The flag is a command-line `--config`,
	// never an environment variable, because a nested vitest inherits the
	// environment (round 1, F1).
	it("installs from the lockfile without lifecycle scripts and runs prepare's needed pieces explicitly", () => {
		expect(stepNamed(shards, "Install dependencies").run).toBe(
			"npm ci --no-audit --no-fund --ignore-scripts",
		);
		const names = (shards.steps ?? []).map((step) => step.name);
		const install = names.indexOf("Install dependencies");
		const build = names.indexOf("Build with inline source maps");
		const runTests = names.indexOf("Run tests with coverage");
		const astgrep = names.indexOf("Install approved @ast-grep/cli binary");
		const verify = names.indexOf("Verify ast-grep CLI is on PATH");
		expect(install).toBeGreaterThan(-1);
		expect(build, "Build with inline source maps").toBeGreaterThan(-1);
		expect(runTests, "Run tests with coverage").toBeGreaterThan(-1);
		for (const name of [
			"Download core grammars",
			"Install approved @ast-grep/cli binary",
			"Build dist",
		]) {
			const index = names.indexOf(name);
			expect(index, name).toBeGreaterThan(install);
			expect(
				index,
				`${name} before Build with inline source maps`,
			).toBeLessThan(build);
			expect(index, `${name} before Run tests with coverage`).toBeLessThan(
				runTests,
			);
		}
		expect(astgrep).toBeGreaterThan(-1);
		expect(verify).toBeGreaterThan(-1);
		expect(astgrep).toBeLessThan(verify);
		expect(stepNamed(shards, "Download core grammars").run).toBe(
			"node scripts/download-grammars.js --core --dest grammars",
		);
		expect(stepNamed(shards, "Install approved @ast-grep/cli binary").run).toBe(
			"node node_modules/@ast-grep/cli/postinstall.js",
		);
		expect(stepNamed(shards, "Build dist").run).toBe("npm run build:dist");
	});

	it("builds with inline source maps and runs each shard under the coverage config by flag", () => {
		expect(stepNamed(shards, "Build with inline source maps").run).toBe(
			"node_modules/.bin/tsc --project tsconfig.mutation.json --sourceMap false --inlineSourceMap",
		);
		expect(stepNamed(shards, "Run tests with coverage").run).toBe(
			"npm test -- --shard=${{ matrix.shard }}/${{ strategy.job-total }} --config=vitest.coverage.config.ts --coverage.reportsDirectory=${{ runner.temp }}/unit-coverage",
		);
		expect(read(".github/workflows/sonar-coverage.yml")).not.toContain(
			"COVERAGE_DIR",
		);
	});

	// Recurrence (producer/consumer basename drift, test-history round 3): the
	// shard names its artifact, the merge reads the name. A shard name the merge
	// cannot read reds the report on every run.
	it("uploads an artifact the merge script accepts, from the dir vitest writes to", () => {
		const upload = stepNamed(shards, "Upload coverage report");
		expect(upload.with?.path).toBe(
			"${{ runner.temp }}/unit-coverage/lcov.info",
		);
		expect(upload.if).toBe("always()");
		expect(upload.with?.["if-no-files-found"]).toBe("error");
		const name = String(upload.with?.name)
			.replace("${{ matrix.shard }}", "3")
			.replace("${{ strategy.job-total }}", "5");
		expect(SHARD_ARTIFACT_RE.test(name)).toBe(true);
		// The report job downloads exactly those names, into the dir the merge reads.
		const download = stepNamed(report, "Download the shard coverage reports");
		expect(download.with?.pattern).toBe("unit-coverage-lcov-*");
		expect(download.with?.path).toBe("${{ runner.temp }}/unit-coverage-shards");
		// `pipefail`: without it the `tee` would hide a refused merge.
		expect(stepNamed(report, "Merge the shard reports").run).toBe(
			[
				"set -o pipefail",
				`node scripts/merge-lcov.mjs --root . --shards "$RUNNER_TEMP/unit-coverage-shards" --out ${properties()["sonar.javascript.lcov.reportPaths"]} | tee -a "$GITHUB_STEP_SUMMARY"`,
				"",
			].join("\n"),
		);
	});

	// Recurrence: a failing shard whose report is lost reads as low coverage. The
	// report job runs after a red shard (its report is still written) and a
	// missing report reds the merge, which refuses it by name.
	it("merges after a red shard and says the figure is understated", () => {
		expect(asList(report.needs)).toEqual(["coverage"]);
		expect(report.if).toBe("${{ !cancelled() }}");
		const warn = stepNamed(report, "Name the shards with failing tests");
		expect(warn.if).toBe("needs.coverage.result != 'success'");
	});

	// Recurrence (#4053): a dispatch from a branch must not write to SonarCloud;
	// only the schedule or master may. The token test and that test are one shell
	// condition, so the whole script is pinned: inverting `-n` or dropping the
	// run condition would scan every branch dispatch or skip every nightly.
	it("scans only with a token and a run that may write", () => {
		const token = stepNamed(
			report,
			"Check for SONAR_TOKEN and a run that may write",
		);
		expect(token.id).toBe("token");
		expect(token.env).toEqual({
			SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}",
			MAY_WRITE:
				"${{ github.event_name == 'schedule' || github.ref == 'refs/heads/master' }}",
		});
		expect(token.run).toBe(
			[
				'if [ -n "$SONAR_TOKEN" ] && [ "$MAY_WRITE" = "true" ]; then',
				'  echo "present=true" >> "$GITHUB_OUTPUT"',
				"else",
				'  echo "present=false" >> "$GITHUB_OUTPUT"',
				'  echo "::notice::The SonarCloud scan is skipped: SONAR_TOKEN is unset, or this run is a branch dispatch."',
				"fi",
				"",
			].join("\n"),
		);
		const scan = stepNamed(report, "SonarCloud scan");
		expect(scan.if).toBe("steps.token.outputs.present == 'true'");
		// Recurrence: a floating tag on a third-party action that sees the token.
		expect(scan.uses).toMatch(
			/^SonarSource\/sonarqube-scan-action@[0-9a-f]{40}$/,
		);
		expect(scan.env).toEqual({ SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}" });
		expect(read(".github/workflows/sonar-coverage.yml")).toMatch(
			/sonarqube-scan-action@[0-9a-f]{40} # v\d+\.\d+\.\d+/,
		);
		// Only the scan and verdict steps may see the secret besides the token step.
		const holders = (report.steps ?? [])
			.filter((step) => JSON.stringify(step).includes("secrets.SONAR_TOKEN"))
			.map((step) => step.name);
		expect(holders).toEqual([
			"Check for SONAR_TOKEN and a run that may write",
			"SonarCloud scan",
			"Wait for SonarCloud processing verdict",
		]);
	});

	// Recurrence (#6266): master run 50022557321 printed ANALYSIS SUCCESSFUL and
	// EXECUTION SUCCESS, and the job stayed green, while SonarCloud's processing
	// task AaKDckat8NMy3slmGa-9 FAILED ("The new code period couldn't be
	// resolved"). The scanner exits 0 once it has sent the report. Waiting on
	// sonar.qualitygate.wait also fails the step on a red quality gate, which
	// this advisory workflow keeps out of the verdict.
	it("waits for the CE processing task without gating on the quality gate", () => {
		const scan = stepNamed(report, "SonarCloud scan");
		const verdict = stepNamed(report, "Wait for SonarCloud processing verdict");
		const steps = report.steps ?? [];
		expect(steps.indexOf(verdict)).toBe(steps.indexOf(scan) + 1);
		expect(verdict.if).toBe(
			"steps.token.outputs.present == 'true' && success()",
		);
		expect(verdict.env).toEqual({
			SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}",
		});
		expect(verdict.run).toBe("node scripts/sonar-processing-verdict.mjs");
		expect(verdict["continue-on-error"]).not.toBe(true);
		expect(read("sonar-project.properties")).not.toContain(
			"sonar.qualitygate.wait",
		);
		expect(read(".github/workflows/sonar-coverage.yml")).not.toMatch(
			/-Dsonar\.qualitygate\.wait|sonar\.qualitygate\.wait\s*[=:]/,
		);
	});

	// Recurrence (#6266 F7): the checkouts sit beside the token; a persisted
	// GITHUB_TOKEN would sit in the workspace the scanner reads.
	it("checks out without persisting credentials, with full history for the scan", () => {
		for (const job of [shards, report]) {
			const checkout = (job.steps ?? []).find((step) =>
				step.uses?.startsWith("actions/checkout@"),
			);
			expect(checkout?.with?.["persist-credentials"]).toBe(false);
		}
		const full = (report.steps ?? []).find((step) =>
			step.uses?.startsWith("actions/checkout@"),
		);
		expect(full?.with?.["fetch-depth"]).toBe(0);
	});
});

describe("vitest coverage config (#6266)", () => {
	type ProjectTest = {
		name?: string;
		testTimeout?: number;
		hookTimeout?: number;
	};
	const projectTests = (config: unknown) =>
		(
			(config as { test: { projects: Array<{ test: ProjectTest }> } }).test
				.projects ?? []
		).map((project) => project.test);

	// Recurrence (#6266 F1): the coverage setting reached a nested vitest through
	// the default config. The default config carries none, and the coverage config
	// is the one the nightly run is pointed at.
	it("keeps coverage out of the default vitest config", () => {
		expect(
			(baseConfig as { test?: { coverage?: unknown } }).test?.coverage,
		).toBeUndefined();
		const test = (coverageConfig as { test: Record<string, unknown> }).test;
		const coverage = test.coverage as Record<string, unknown>;
		expect(coverage.enabled).toBe(true);
		expect(coverage.provider).toBe("v8");
		expect(coverage.reporter).toEqual(["lcovonly"]);
		// A failing test must not take its shard's report with it.
		expect(coverage.reportOnFailure).toBe(true);
		// Recurrence: a `.ts` include measured nothing (the config's comment).
		expect(coverage).not.toHaveProperty("include");
		// Recurrence (#6266 F4): the first shard report held `dist/*.js` and
		// `package.json` records, which the merge refuses (no `.ts` file backs them).
		expect(coverage.exclude).toEqual(
			expect.arrayContaining(["dist/**", "**/*.json"]),
		);
		// The report directory is a flag, so a stray local run cannot collide.
		expect(coverage).not.toHaveProperty("reportsDirectory");
	});

	// Recurrence (round 2, F5): check-pr-body.test.ts timed out nine cases at the
	// 5 s default under coverage (31.7 s to 56.6 s a file). Every project's
	// default budgets are widened, no project is dropped or reordered, and the
	// sharding sequencer is the one the required run uses.
	it("widens every project's default budgets and keeps the project set and the sequencer", () => {
		const base = projectTests(baseConfig);
		const wide = projectTests(coverageConfig);
		expect(wide.map((test) => test.name)).toEqual(
			base.map((test) => test.name),
		);
		expect(base.length).toBeGreaterThan(5);
		// Not derived from the constant under test: coverage slowed a file 2.1x
		// (check-pr-body 31.7 s to 56.6 s), so a factor under 3 leaves no margin.
		expect(COVERAGE_BUDGET_FACTOR).toBeGreaterThanOrEqual(3);
		for (const [index, test] of wide.entries()) {
			expect(test.testTimeout, test.name).toBe(
				(base[index].testTimeout ?? 5_000) * COVERAGE_BUDGET_FACTOR,
			);
			expect(test.hookTimeout, test.name).toBe(
				(base[index].hookTimeout ?? 10_000) * COVERAGE_BUDGET_FACTOR,
			);
		}
		const sequencer = (config: unknown) =>
			(config as { test: { sequence?: { sequencer?: unknown } } }).test.sequence
				?.sequencer;
		expect(sequencer(coverageConfig)).toBe(sequencer(baseConfig));
		expect(sequencer(coverageConfig)).toBeDefined();
	});
});

describe("sonar-project.properties (#6266)", () => {
	// Recurrence (#6266 F11): deleting .sonarcloud.properties dropped
	// sonar.test.inclusions from the live analysis (two CRITICAL typescript:S5443
	// on vitest.config.ts, gate D). Automatic analysis is off and the file is
	// gone, so its two keys live here alone; a file that returns would be read by
	// nothing and drift from this one.
	it("holds the keys the retired automatic-analysis file carried, and that file stays gone", () => {
		expect(existsSync(resolve(ROOT, ".sonarcloud.properties"))).toBe(false);
		const keys = properties();
		expect(keys["sonar.test.inclusions"]).toBe("vitest.config.ts");
		expect(keys["sonar.cpd.exclusions"]).toBe("clients/lsp/spec-contract.ts");
		expect(keys["sonar.projectKey"]).toBe("apmantza_pi-lens");
		expect(keys["sonar.organization"]).toBe("apmantza");
		// The test file is out of main sources, or the scanner indexes it twice.
		expect(csv(keys["sonar.exclusions"])).toEqual(
			expect.arrayContaining(["vitest.config.ts", "vitest.coverage.config.ts"]),
		);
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
			expect([...shippedScripts].sort(byText)).toEqual([
				"scripts/lib/bounded-cache.mjs",
				"scripts/lib/display-path.mjs",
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
				// Stryker's dry run copies changed files under .stryker-tmp/; neither
				// tree is tracked source.
				exclude: (file) =>
					/^(?:dist|coverage|reports|grammars|\.stryker(?:-tmp)?)\//.test(file),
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
			const vitestOut = (
				coverageConfig as { test: { coverage: { exclude: string[] } } }
			).test.coverage.exclude;
			// Run 49870909315's report held `.claude/` scenario scripts and two root
			// tooling files the scanner could not resolve (7 unresolved paths).
			for (const glob of [
				"tests/**",
				"scripts/**",
				".claude/**",
				".dependency-cruiser.cjs",
				"extension-build-guard.mjs",
			]) {
				expect(vitestOut).toContain(glob);
				expect(
					matchesAny(glob.replace("**", "x.ts"), [...coverageOut, ...notMain]),
				).toBe(true);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
});

// Recurrence (#6475): the gate ran as a job of tool-smoke.yml, so a Sonar ERROR
// reddened the language server nightly (runs 52108885251 and 52325086869 had no
// other failed job).
describe("the SonarCloud master gate (#3319, #6475)", () => {
	// Reads MASTER's gate: a branch dispatch must not go red on it (2026-09-24,
	// PR #3350), and it reads the gate after tonight's analysis.
	it("is its own read-only job here, after the scan, on the schedule or master", () => {
		const job = workflow.jobs["sonar-master-gate"] as any;
		expect(job.needs).toBe("report");
		expect(job.if).toBe(
			"${{ !cancelled() && (github.event_name == 'schedule' || github.ref == 'refs/heads/master') }}",
		);
		expect(job.permissions).toEqual({ contents: "read" });
		expect(typeof job["timeout-minutes"]).toBe("number");
		expect(job["continue-on-error"]).not.toBe(true);
		const step = stepNamed(job, "SonarCloud master quality gate") as any;
		expect(step.run).toBe("node scripts/sonar-master-gate.mjs");
		expect(step["continue-on-error"]).not.toBe(true);
	});
});
