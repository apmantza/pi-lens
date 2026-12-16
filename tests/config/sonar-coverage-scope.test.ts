// #6266: SonarCloud analysis moved from automatic analysis into ci.yml so the
// quality gate's new-code coverage condition can run. Three seams must agree,
// and each case below names the drift that breaks it:
//   - sonar-project.properties (what Sonar reads),
//   - vitest.coverage.config.ts (what the shards measure, on a push only),
//   - ci.yml (where the report is written, uploaded, merged and scanned).
// scripts/merge-lcov.mjs's own cases are tests/scripts/merge-lcov.test.ts.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { minimatch } from "../../clients/deps/minimatch.js";
import yaml from "../../clients/deps/js-yaml.js";
import { SHARD_ARTIFACT_RE } from "../../scripts/merge-lcov.mjs";
import baseConfig from "../../vitest.config.js";
import coverageConfig from "../../vitest.coverage.config.js";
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
	with?: Record<string, string | boolean>;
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
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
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
		// The whole script, not a fragment: inverting the test (`-n` to `-z`)
		// would skip every scan that has a token and run every one that has none.
		expect(steps[0].run).toBe(
			[
				'if [ -n "$SONAR_TOKEN" ]; then',
				'  echo "present=true" >> "$GITHUB_OUTPUT"',
				"else",
				'  echo "present=false" >> "$GITHUB_OUTPUT"',
				'  echo "::notice::SONAR_TOKEN is not available to this run (a fork or Dependabot pull request, or the secret is unset); the SonarCloud scan is skipped."',
				"fi",
				"",
			].join("\n"),
		);
		expect(steps[0].if).toBeUndefined();
		// Only the two report steps are push-only: a pull request scans without
		// a coverage report.
		const pushOnly = [
			"Download the shard coverage reports",
			"Merge the shard reports",
		];
		for (const step of steps.slice(1))
			expect(step.if, step.name ?? step.uses).toBe(
				pushOnly.includes(step.name ?? "")
					? "steps.token.outputs.present == 'true' && github.event_name == 'push'"
					: "steps.token.outputs.present == 'true'",
			);
		expect(steps.length).toBeGreaterThan(4);
	});

	// Recurrence (#6266 F7): the checkout runs beside the token step; a
	// persisted GITHUB_TOKEN would sit in the workspace the scanner reads.
	it("checks out without persisting credentials, with full history", () => {
		const checkout = (sonar.steps ?? []).find((step) =>
			step.uses?.startsWith("actions/checkout@"),
		);
		expect(checkout?.with?.["persist-credentials"]).toBe(false);
		expect(checkout?.with?.["fetch-depth"]).toBe(0);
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
		const dir = String(run?.run).match(
			/--coverage\.reportsDirectory=\{0\}\/(\S+?)'/,
		)?.[1];
		expect(dir).toBe("unit-coverage");
		expect(upload?.with?.path).toBe(
			"${{ runner.temp }}/unit-coverage/lcov.info",
		);
		expect(upload?.["continue-on-error"]).toBe(true);
		expect(upload?.if).toBe("always()");
		// A pull request run has no report: silent, not a warning on every run.
		expect(upload?.with?.["if-no-files-found"]).toBe("ignore");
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

	// Recurrence (#6266 round 1, CI run 49825026778): coverage on every shard run
	// reds required checks. The `PI_LENS_TEST_COVERAGE_DIR` variable it used was
	// inherited by the vitest runs tests start (22 red), the external source maps
	// tripped the clean-exit census (62 flagged), and v8 doubled two tests past
	// their budgets. So the pull request shards keep the plain build and the plain
	// config; only a push to master takes the coverage config and the inline-map
	// build, and neither is an environment variable.
	it("measures on a push to master only, by flag, and builds plain for a pull request", () => {
		const steps = shardJob.steps ?? [];
		const run = steps.find((step) => step.name === "Run tests");
		const coverageFlags =
			"${{ github.event_name == 'push' && format('--config=vitest.coverage.config.ts --coverage.reportsDirectory={0}/unit-coverage', runner.temp) || '' }}";
		expect(String(run?.run)).toMatch(
			/ --outputFile=\$\{\{ runner\.temp \}\}\/vitest-results\.json /,
		);
		expect(String(run?.run).endsWith(` ${coverageFlags}`)).toBe(true);
		// No step puts a coverage setting in the environment a nested vitest reads.
		const text = readFileSync(
			resolve(ROOT, ".github/workflows/ci.yml"),
			"utf8",
		);
		expect(text).not.toContain("PI_LENS_TEST_COVERAGE_DIR");
		const plain = steps.find((step) => step.name === "Build");
		expect(plain?.run).toBe("npm run build");
		expect(plain?.if).toBe("github.event_name != 'push'");
		const inline = steps.find(
			(step) => step.name === "Build with inline source maps",
		);
		expect(inline?.if).toBe("github.event_name == 'push'");
		// Inline, never external: `.js.map` files sit beside the runner sources
		// the clean-exit census walks.
		expect(inline?.run).toBe(
			"node_modules/.bin/tsc --project tsconfig.mutation.json --sourceMap false --inlineSourceMap",
		);
		// The two builds are the only steps keyed on the event; the flags ride
		// the Run tests command line.
		expect(
			steps
				.filter((step) => String(step.if).includes("'push'"))
				.map((step) => step.name),
		).toEqual(["Build", "Build with inline source maps"]);
	});

	// Recurrence (#6266 F1): the coverage setting reached a nested vitest through
	// the default config. The default config must carry none, and the coverage
	// config must add exactly the coverage block on top of it.
	it("keeps coverage out of the default vitest config", () => {
		const defaults = (baseConfig as { test?: { coverage?: unknown } }).test;
		expect(defaults?.coverage).toBeUndefined();
		const test = (coverageConfig as { test: Record<string, unknown> }).test;
		const coverage = test.coverage as Record<string, unknown>;
		expect(coverage.enabled).toBe(true);
		expect(coverage.provider).toBe("v8");
		expect(coverage.reporter).toEqual(["lcovonly"]);
		// Recurrence: a `.ts` include measured nothing (the config's comment).
		expect(coverage).not.toHaveProperty("include");
		// Recurrence (#6266 F4): the first shard report held `dist/*.js` and
		// `package.json` records, which the merge refuses (no `.ts` file backs them).
		expect(coverage.exclude).toEqual(
			expect.arrayContaining(["dist/**", "**/*.json"]),
		);
		// The report directory is a flag, so a stray local run cannot collide.
		expect(coverage).not.toHaveProperty("reportsDirectory");
		// Everything else is the default config: same sharding sequencer.
		const sequence = (test.sequence ?? {}) as Record<string, unknown>;
		expect(sequence.sequencer).toBe(
			(defaults as { sequence?: { sequencer?: unknown } })?.sequence?.sequencer,
		);
		expect(sequence.sequencer).toBeDefined();
	});
});

describe("sonar-project.properties (#6266)", () => {
	// Recurrence (#6266 F11): deleting .sonarcloud.properties before automatic
	// analysis is switched off dropped sonar.test.inclusions from the live
	// analysis (two CRITICAL typescript:S5443 on vitest.config.ts, gate D). Until
	// a maintainer switches it off the two files must agree key for key; the
	// retirement note in the old file names the step that deletes it.
	it("keeps the automatic-analysis file in step with its keys until it is retired", () => {
		const legacy: Record<string, string> = {};
		for (const line of readFileSync(
			resolve(ROOT, ".sonarcloud.properties"),
			"utf8",
		).split("\n")) {
			const text = line.trim();
			if (text === "" || text.startsWith("#")) continue;
			legacy[text.slice(0, text.indexOf("="))] = text.slice(
				text.indexOf("=") + 1,
			);
		}
		const keys = properties();
		for (const [key, value] of Object.entries(legacy))
			expect(keys[key], key).toBe(value);
		expect(Object.keys(legacy).sort()).toEqual([
			"sonar.cpd.exclusions",
			"sonar.test.inclusions",
		]);
		expect(
			readFileSync(resolve(ROOT, ".sonarcloud.properties"), "utf8"),
		).toContain("Delete this file in");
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
			const vitestOut = (
				coverageConfig as { test: { coverage: { exclude: string[] } } }
			).test.coverage.exclude;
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
