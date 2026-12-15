// Fixture for mutate.test.ts (#6154): every case is skipped, so a mutation
// run against this file executes nothing. It must classify NOT-RUN, never
// SURVIVED.
import { expect, it } from "vitest";

it.skip("mutation not-run fixture case one", () => {
	expect(true).toBe(true);
});

it.skip("mutation not-run fixture case two", () => {
	expect(true).toBe(true);
});
