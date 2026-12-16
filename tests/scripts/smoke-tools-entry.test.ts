// mutation-lane: exclude
// #5257: this case reads the text of `scripts/smoke-tools.mjs`. Stryker rewrites
// that text, so in `test-runner-smoke.test.ts` the case failed the dry run and
// no mutant ran for any PR that touches the script (#5944).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripCommentsAndStrings } from "../support/session-state-scan.js";

const ROOT = resolve(import.meta.dirname, "../..");

describe("smoke-tools.mjs entry", () => {
	// Recurrence prevented: the layer exists but `main()` stops dispatching it,
	// or exits 0 whatever the failure count, so a planted-failure row going red
	// never fails the nightly step (the #5257 drift would stay silent).
	it("dispatches --test-runners and exits non-zero on any failed row", () => {
		const code = stripCommentsAndStrings(
			readFileSync(resolve(ROOT, "scripts/smoke-tools.mjs"), "utf8"),
		);
		expect(code).toMatch(
			/if \(testRunners\) \{\s*process\.exit\(\(await runTestRunnerSmoke\(\{ verbose \}\)\) > 0 \? 1 : 0\);/,
		);
	});
});
