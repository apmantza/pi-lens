import { defineConfig } from "vitest/config";
import base, { resolveVitestCacheDir } from "./vitest.config.js";

/**
 * #6266: the config the nightly `SonarCloud coverage scan (advisory)` workflow
 * runs each Unit shard under (`--config=vitest.coverage.config.ts`). It is
 * vitest.config.ts plus V8 coverage and wider default budgets, so the lcov
 * report the workflow merges comes from the same sharding as the required run.
 *
 * Why a second config and a flag, never an environment variable: the vitest
 * runs some tests start themselves (scripts/mutate.mjs, the pi-mock harness)
 * inherit the environment, load the repo's default config, and with coverage on
 * would share one report directory with the outer run, which vitest 5.1.2
 * refuses (22 tests red). A nested run finds vitest.config.ts, which has no
 * coverage. ci-diff-coverage.mjs, which passes its own `--coverage.*` flags,
 * never loads this file.
 *
 * Budgets: V8 coverage slows in-process-heavy tests by up to 2.1x (check-pr-body
 * 31.7 s to 56.6 s a file, word-index-persist 18.0 s to 37.4 s, measured one file
 * at a time), and the forced run 49847578499 timed out nine cases at the 5 s
 * default and one at 30 s. Each project's default test and hook budgets are
 * multiplied by COVERAGE_BUDGET_FACTOR; a test that names its own literal budget
 * keeps it. `reportOnFailure` writes the report from a run that has a failing
 * test, so one timeout costs that test's coverage and not the shard's report.
 *
 * Coverage: no `include`: with a `.ts` glob over the sources (measured on vitest
 * 5.1.2) all 585 sources came back with zero hits, because vitest matches
 * `include` against the compiled `.js` twins the tests load. Without one the
 * report holds what the tests loaded, mapped back to the `.ts` sources through
 * the source maps the workflow's build inlines. A file no test loads is absent,
 * and Sonar counts an absent source as uncovered. `coverageConfigDefaults.exclude`
 * is empty on 5.1.2, so `exclude` names what is left out: `tests/` and
 * `scripts/`, `.claude/` and the two root tooling files load under test but ship
 * nothing (sonar.coverage.exclusions in sonar-project.properties is the same
 * boundary; the scanner could not resolve the `.claude/` paths in run
 * 49870909315's report), and `dist/` and `*.json` are
 * what tests import but no source map explains (the first shard report held
 * three `dist/*.js` records and `package.json`). `lcovonly` skips the HTML report
 * nothing reads. The report directory comes from `--coverage.reportsDirectory`.
 */
export const COVERAGE_BUDGET_FACTOR = 4;
/** Vitest's own defaults, which a project that sets none runs on. */
const DEFAULT_TEST_TIMEOUT_MS = 5_000;
const DEFAULT_HOOK_TIMEOUT_MS = 10_000;

type BudgetProject = { test?: { testTimeout?: number; hookTimeout?: number } };

const baseTest = base.test ?? {};
const projects = (baseTest.projects ?? []).map((project) => {
	const { test = {} } = project as BudgetProject;
	return {
		...(project as object),
		test: {
			...test,
			testTimeout:
				(test.testTimeout ?? DEFAULT_TEST_TIMEOUT_MS) * COVERAGE_BUDGET_FACTOR,
			hookTimeout:
				(test.hookTimeout ?? DEFAULT_HOOK_TIMEOUT_MS) * COVERAGE_BUDGET_FACTOR,
		},
	};
});

export default defineConfig({
	...base,
	test: {
		...baseTest,
		// The same value as the base config, restated: the census of every
		// vitest config in the tree (tests/config/vitest-cache-root.test.ts)
		// reads each file's own source for a per-worktree cache path.
		fsModuleCachePath: resolveVitestCacheDir(process.cwd()),
		projects,
		coverage: {
			enabled: true,
			provider: "v8",
			reporter: ["lcovonly"],
			reportOnFailure: true,
			exclude: [
				"tests/**",
				"scripts/**",
				".claude/**",
				".dependency-cruiser.cjs",
				"extension-build-guard.mjs",
				"dist/**",
				"**/*.json",
			],
		},
	},
});
