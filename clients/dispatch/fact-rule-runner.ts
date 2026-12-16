import type { FactRule } from "./fact-provider-types.js";
import { listProviders } from "./fact-runner.js";
import type { Diagnostic, DispatchContext } from "./types.js";

const rules: FactRule[] = [];

export function registerRule(r: FactRule): void {
	rules.push(r);
}

export function clearRules(): void {
	rules.length = 0;
}

/** Read the live rule registry: the array `evaluateRules` walks. */
export function listRules(): readonly FactRule[] {
	return rules;
}

/** What one pass over the registered rules did for a file (#5258). */
export interface RuleRun {
	diagnostics: Diagnostic[];
	/** Rules whose `appliesTo` held for this file. */
	applicable: number;
	/**
	 * Applicable rules that were not evaluated: a required fact is missing, or
	 * its provider could not read the file. Such a rule found nothing only in the
	 * sense that it never looked.
	 */
	unevaluated: string[];
}

/**
 * Whether every fact `rule` requires was read for this file: present, and
 * (for a provider that states its coverage) written `complete`. A required
 * key no registered provider provides counts as unread, so a rule cannot pass
 * on a fact nothing extracts.
 */
export function factsRead(rule: FactRule, ctx: DispatchContext): boolean {
	const providers = listProviders();
	return rule.requires.every((key) => {
		const owner = providers.find((p) => p.provides.includes(key));
		if (!owner || !ctx.facts.hasFileFact(ctx.filePath, key)) return false;
		return owner.coverage === null
			? ctx.facts.getFileFact(ctx.filePath, key) !== null
			: ctx.facts.getFileFact(ctx.filePath, owner.coverage) === "complete";
	});
}

/**
 * The one pass over the rules, with the coverage `evaluateRules` drops. The
 * fact-rules runner answers from it (`finishLaneRun`): a file is clean only
 * when at least one rule applied and every applicable rule was evaluated.
 */
export function runRules(ctx: DispatchContext): RuleRun {
	const run: RuleRun = { diagnostics: [], applicable: 0, unevaluated: [] };
	for (const rule of rules) {
		if (!rule.appliesTo(ctx)) continue;
		run.applicable++;
		if (!factsRead(rule, ctx)) {
			run.unevaluated.push(rule.id);
			continue;
		}
		run.diagnostics.push(...rule.evaluate(ctx, ctx.facts));
	}
	return run;
}

/** The findings of {@link runRules}, for a caller that states no coverage (the project scan). */
export function evaluateRules(ctx: DispatchContext): Diagnostic[] {
	return runRules(ctx).diagnostics;
}
