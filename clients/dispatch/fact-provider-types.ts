import type { FactStore, ReadonlyFactStore } from "./fact-store.js";
import type { DispatchContext } from "./types.js";

export interface FactProvider {
	/** e.g. "fact.file.content" */
	id: string;
	/** Keys this provider writes, e.g. ["file.content", "file.lineCount"] */
	provides: string[];
	/** Keys that must exist in the store before this provider runs */
	requires: string[];
	/**
	 * The fact this provider writes `"complete"` or `"unavailable"` (#5258):
	 * whether it read this file. An unavailable read still writes the empty
	 * defaults, so the values alone cannot tell a file with no try/catch from a
	 * file that was never parsed. `null` for a provider whose fact is a plain
	 * read, absent or `null` when it failed. A rule that requires a fact is
	 * evaluated only when its provider read the file (`runRules`).
	 */
	coverage: string | null;
	appliesTo(ctx: DispatchContext): boolean;
	run(ctx: DispatchContext, store: FactStore): Promise<void> | void;
}

export interface FactRule {
	/** e.g. "rule.defensive.error-obscuring" */
	id: string;
	/**
	 * Keys required from the store. A rule whose required fact is absent, or
	 * whose provider could not read the file, is not evaluated: `runRules`
	 * counts it as not run, never as a rule that found nothing.
	 */
	requires: string[];
	appliesTo(ctx: DispatchContext): boolean;
	evaluate(
		ctx: DispatchContext,
		store: ReadonlyFactStore,
	): import("./types.js").Diagnostic[];
}
