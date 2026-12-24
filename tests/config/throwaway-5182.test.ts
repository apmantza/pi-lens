import { expect, it } from "vitest";

// Throwaway proof (refs #5182), reverted in the next commit: `CI gate` must be
// red when one Unit test fails. It fails on a runner only.
it("fails on a CI runner", () => {
	expect(process.env.GITHUB_ACTIONS).toBeUndefined();
});
