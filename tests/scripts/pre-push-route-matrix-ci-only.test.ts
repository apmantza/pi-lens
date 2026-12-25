import { describe, expect, it } from "vitest";
import { CI_ONLY_PRE_PUSH_TESTS } from "../../scripts/pre-push-targeted-tests.mjs";

describe("route-matrix column shards stay off the local pre-push selection (#6418)", () => {
	it("lists every split column shard in CI_ONLY_PRE_PUSH_TESTS", () => {
		for (let n = 1; n <= 5; n += 1) {
			const file = `tests/tools/diagnostics-route-switch-matrix-cols-${n}.test.ts`;
			expect(CI_ONLY_PRE_PUSH_TESTS[file], file).toBeTypeOf("string");
		}
	});
});
