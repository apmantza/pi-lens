/**
 * The verdicts of the format and autofix rows (#6475). A row that proved
 * nothing fails unless it is declared here with a reason, the linter nightly's
 * rule (`declare`), so these layers cannot read green while every row skips.
 */
import { declare, judgeAutofix } from "./smoke-linter-events.mjs";

/**
 * Rows of a local run that may skip, with why the image cannot hold the tool,
 * keyed by row name. GitHub's runner excuses nothing.
 */
export const DECLARED_FORMAT_SKIPS = {
	powershell: "the local image has pwsh without the PSScriptAnalyzer module",
};

/** Wrong answers the nightly knows, keyed `<row>/<layer>`. */
export const FORMAT_KNOWN_DEFECTS = {};

/** pi-lens's words for a tool the project never chose (#3005). */
const DECLINED = "project tool agreement could not be established";

/**
 * Classify one format smoke row from the formatter's typed result (#2767).
 * `formatFile` intentionally reports an unavailable executable with
 * `success: true`; the typed outcome must win over the success flag.
 */
export function classifyFormatRow(target, fx) {
	// A row with no evidence: pi-lens must leave the file alone and say why.
	if (fx.expect === "decline") {
		return !target.changed && (target.error ?? "").includes(DECLINED)
			? {
					status: "pass",
					detail: `${fx.formatter} left the file alone: ${target.error}`,
				}
			: {
					status: "fail",
					detail: `expected ${fx.formatter} to decline an unchosen file; got ${target.changed ? "a rewrite" : (target.error ?? target.outcome ?? "no reason")}`,
				};
	}
	if (target.outcome === "unavailable") {
		const err = target.error ?? "unknown error";
		return { status: "skip", detail: `tool not installed (${err})` };
	}
	if (!target.success) {
		const err = target.error ?? "unknown error";
		// A missing binary is "unavailable", not a failure (the runner is
		// selected via config, but the tool isn't installed here).
		if (/ENOENT|not found|not recognized|No such file/i.test(err)) {
			return { status: "skip", detail: `tool not installed (${err})` };
		}
		return { status: "fail", detail: `formatter failed to run: ${err}` };
	}
	if (fx.expect === "preserve") {
		// #1144: unconfigured workspace + no indentation evidence ⇒ the
		// formatter must refuse rather than impose its stock style.
		if (target.changed) {
			return {
				status: "fail",
				detail: `${fx.formatter} rewrote an unconfigured file with no detectable style (style-preserving refusal expected)`,
			};
		}
		return {
			status: "pass",
			detail: `${fx.formatter} preserved the unconfigured file`,
		};
	}
	if (target.changed) {
		return { status: "pass", detail: `${fx.formatter} reformatted the file` };
	}
	return {
		status: "fail",
		detail: "ran clean but left the mis-formatted file unchanged",
	};
}

const KINDS = { pass: "ok", fail: "wrong", skip: "skip" };

/** The row state of a verdict, after the declared skips and known defects. */
export function settleRow(
	row,
	layer,
	{ status, detail },
	{
		skips = process.env.GITHUB_ACTIONS ? {} : DECLARED_FORMAT_SKIPS,
		known = FORMAT_KNOWN_DEFECTS,
	} = {},
) {
	return declare(row, layer, { kind: KINDS[status], detail }, { skips, known });
}

/** One autofix row's verdict: the tool must be selected and apply its fix. */
export function classifyAutofixRow({ before, after, result }, fx) {
	const attempted = result.attemptedTools.includes(fx.tool);
	const applied = result.fixedCount > 0 && before !== after;
	const judged = judgeAutofix({
		attempted,
		after,
		expected: fx.expected ?? (applied ? after : undefined),
		skipReason: result.attemptedTools.length
			? `expected '${fx.tool}' not policy-selected (attempted: ${result.attemptedTools.join(",")})`
			: result.skipReason,
	});
	if (judged.kind === "skip") return { status: "skip", detail: judged.detail };
	if (judged.kind === "ok" && applied)
		return { status: "pass", detail: judged.detail };
	return {
		status: "fail",
		detail: `${fx.tool} attempted but applied no fix, or not the expected one: ${judged.detail}`,
	};
}
