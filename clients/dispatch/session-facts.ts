import { FactStore } from "./fact-store.js";

/**
 * The session's dispatch facts: the delta baselines and the pre-edit seeds.
 * Apart from `integration.ts`, which loads late and with every runner, so the
 * blocker record can ask a seed how old an error is (#4483).
 */
export const sessionFacts = new FactStore("dispatch");
