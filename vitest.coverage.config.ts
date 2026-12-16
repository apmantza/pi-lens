import { defineConfig, mergeConfig } from "vitest/config";
import base, { resolveVitestCacheDir } from "./vitest.config.js";

/**
 * #6266: the config the Unit shards take on a push to master (ci.yml `Run
 * tests`, `--config=vitest.coverage.config.ts`). It is vitest.config.ts plus V8
 * coverage, so the lcov report the `SonarCloud scan (advisory)` job merges comes
 * from the same run, sharding and budgets as the required one.
 *
 * Why a second config and a flag, not an environment variable on the step: the
 * vitest runs some tests start themselves (scripts/mutate.mjs, the pi-mock
 * harness) inherit the environment, load the repo's default config, and with
 * coverage on would share one report directory with the outer run, which vitest
 * 5.1.2 refuses (22 tests red). A nested run finds vitest.config.ts, which has
 * no coverage; this file is reached only by the `--config` flag, and
 * ci-diff-coverage.mjs, which passes its own `--coverage.*` flags, never loads it.
 *
 * No `include`: with a `.ts` glob over the sources (measured on vitest 5.1.2)
 * all 585 sources came back with zero hits, because vitest matches `include`
 * against the compiled `.js` twins the tests load. Without one the report holds
 * what the tests loaded, mapped back to the `.ts` sources through the source
 * maps the push build inlines (ci.yml `Build with inline source maps`). A file
 * no test loads is absent, and Sonar counts an absent source as uncovered.
 * `coverageConfigDefaults.exclude` is empty on 5.1.2, so `exclude` names what
 * is left out: `tests/` and `scripts/` load under test but ship nothing
 * (sonar.coverage.exclusions in sonar-project.properties is the same boundary),
 * and `dist/` and `*.json` are what tests import but no source map explains
 * (the first shard report held three `dist/*.js` records and `package.json`).
 * `lcovonly` skips the HTML report nothing reads. The report directory comes
 * from `--coverage.reportsDirectory`.
 */
export default mergeConfig(
	base,
	defineConfig({
		test: {
			// The same value as the base config, restated: the census of every
			// vitest config in the tree (tests/config/vitest-cache-root.test.ts)
			// reads each file's own source for a per-worktree cache path.
			fsModuleCachePath: resolveVitestCacheDir(process.cwd()),
			coverage: {
				enabled: true,
				provider: "v8",
				reporter: ["lcovonly"],
				exclude: ["tests/**", "scripts/**", "dist/**", "**/*.json"],
			},
		},
	}),
);
