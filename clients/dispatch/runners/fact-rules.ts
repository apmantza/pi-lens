/**
 * Fact-rules runner — executes all registered FactRule instances against
 * the populated fact store. Each FactRule has its own appliesTo() guard
 * so this runner can be registered broadly; rules self-select.
 *
 * Severity semantics follow each rule's own diagnostic output.
 * Blocking rules surface on every write; warning-tier rules surface
 * only during full scans (blockingOnly === false).
 *
 * A file is clean only when the rules ran (#5258): no rule applying to its
 * kind is a skip that says so, and a rule whose facts were never read (the
 * file did not parse, a provider did not run) is a run that did not complete,
 * never a rule that found nothing.
 */

import type {
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { faultSkip, skipped } from "../types.js";
import { PRIORITY } from "../priorities.js";
import { tooLargeForOwnRules } from "../../own-rules-limit.js";
import { runRules } from "../fact-rule-runner.js";
import {
	checkCompleted,
	checkUnchecked,
	finishLaneRun,
} from "./utils/tool-failure.js";

const factRulesRunner: RunnerDefinition = {
	id: "fact-rules",
	appliesTo: ["jsts", "python", "go", "rust", "ruby", "shell", "cmake"],
	priority: PRIORITY.GENERAL_ANALYSIS + 1,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const content = ctx.facts.getFileFact<string | null>(
			ctx.filePath,
			"file.content",
		);
		if (tooLargeForOwnRules(ctx.filePath, content))
			return skipped("file-too-large");
		const run = runRules(ctx);
		return finishLaneRun({
			findings: run.diagnostics,
			check:
				run.applicable === 0
					? checkUnchecked(skipped("no-files-matched"))
					: run.unevaluated.length > 0
						? checkUnchecked(faultSkip("did-not-run"))
						: checkCompleted(),
			// A rule may mark a finding `error` without `blocking`; both fail the
			// run, as they did before the seam (#5258 r2 F4).
			classify: (findings) => {
				const blocking = findings.some(
					(d) => d.semantic === "blocking" || d.severity === "error",
				);
				return {
					status: blocking ? "failed" : "succeeded",
					semantic: blocking ? "blocking" : "warning",
				};
			},
		});
	},
};

export default factRulesRunner;
