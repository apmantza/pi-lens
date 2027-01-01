/**
 * The verdicts of the format and autofix rows (#6475). A row that proved
 * nothing fails unless it is declared here with a reason, the linter nightly's
 * rule (`declare`), so these layers cannot read green while every row skips.
 */
import fs from "node:fs";
import path from "node:path";
import { safeRm } from "./safe-rm.mjs";
import { claimScratchDir, SCRATCH_DIR_ROOT } from "./scratch-dir.mjs";
import { declare, judgeAutofix } from "./smoke-linter-events.mjs";

/**
 * Rows of a local run that may skip, with why the image cannot hold the tool,
 * keyed by row name. GitHub's runner excuses nothing.
 */
export const DECLARED_FORMAT_SKIPS = {
	powershell: "the local image has pwsh without the PSScriptAnalyzer module",
};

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
					idle: true,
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
			idle: true,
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

/**
 * The harder events of a format row, one per formatter family (#6475): the
 * Node formatter a project chose by config (prettier), the Rust one pi-lens
 * defaults to (biome), the Python one (ruff) and a standalone binary (stylua).
 * Each writes `files` over a copy of its row, so the mis-formatted file the
 * row itself reformats is the control.
 *
 *   excluded  the tool's own ignore setting names the file: the bytes stay
 *   clean     the file is already formatted: the bytes stay
 *   broken    the tool's config does not parse: the bytes stay and the
 *             formatter is told as failed
 */
export const FORMAT_EVENTS = {
	javascript: {
		excluded: {
			"biome.json": '{ "files": { "includes": ["**", "!messy.js"] } }\n',
		},
		clean: { "messy.js": "const a = 1;\nif (a) {\n\tconsole.log(a);\n}\n" },
		broken: { "biome.json": "{ broken\n" },
	},
	yaml: {
		excluded: { ".prettierignore": "messy.yaml\n" },
		clean: { "messy.yaml": "a: 1\nb: 2\n" },
		broken: { ".prettierrc": "{ broken\n" },
	},
	python: {
		excluded: {
			"ruff.toml": 'line-length = 88\nextend-exclude = ["messy.py"]\n',
		},
		clean: { "messy.py": "def f():\n    return 1\n" },
		broken: { "ruff.toml": "[format\n" },
	},
	lua: {
		excluded: { ".styluaignore": "messy.lua\n" },
		clean: { "messy.lua": "local x = { 1, 2, 3 }\nprint(x)\n" },
		broken: { "stylua.toml": "column_width = \n" },
	},
};

/**
 * One event's verdict from the formatter's typed result and the file's bytes.
 * An excluded or clean file is "unchanged"; a broken config is "failed".
 */
export function classifyFormatEvent(event, target, unchanged) {
	if (!target)
		return { status: "skip", detail: "the formatter was not selected" };
	if (target.outcome === "unavailable")
		return {
			status: "skip",
			detail: `tool not installed (${target.error ?? "unknown error"})`,
		};
	const told = `success=${target.success} outcome=${target.outcome}${target.error ? ` error=${target.error}` : ""}`;
	if (!unchanged)
		return { status: "fail", detail: `the file was rewritten (${told})` };
	// Only the outcome proves the tool ran: a refusal to format is "skipped".
	if (target.outcome !== (event === "broken" ? "failed" : "unchanged"))
		return {
			status: "fail",
			detail: `the file kept its bytes, but the formatter answered otherwise (${told})`,
		};
	return {
		status: "pass",
		idle: true,
		detail: `the file kept its bytes (${told})`,
	};
}

/**
 * One real format of a copy of a row, with `files` written over it: what the
 * pipeline's format phase does (`recordRead`, then `formatFile`). The caller
 * removes `workspace`.
 */
export async function formatCopy(repoRoot, formatService, fx, files = {}) {
	const workspace = claimScratchDir(SCRATCH_DIR_ROOT, "pi-lens-smoke-");
	try {
		fs.cpSync(path.join(repoRoot, fx.dir), workspace, { recursive: true });
		for (const [name, content] of Object.entries(files))
			fs.writeFileSync(path.join(workspace, name), content);
		const file = path.join(workspace, fx.file);
		const before = fs.readFileSync(file);
		formatService.recordRead(file);
		// The service classifies the file's identity against the session root
		// (#4689), so the scratch workspace is the session here.
		const summary = await formatService.formatFile(file, {
			sessionRoot: fs.realpathSync.native(workspace),
		});
		const target = summary.formatters.find((f) => f.name === fx.formatter);
		const unchanged = before.equals(fs.readFileSync(file));
		return { workspace, summary, target, unchanged };
	} catch (err) {
		safeRm(workspace);
		throw err;
	}
}

/**
 * Does `formatter` answer here? It reformats the file of its own row, the
 * first of `fixtures` that expects a rewrite. An absent tool, or one that
 * only exits nonzero, leaves it as it was.
 */
export async function formatterAnswers(
	repoRoot,
	formatService,
	fixtures,
	formatter,
) {
	const control = fixtures.find((f) => f.formatter === formatter && !f.expect);
	if (!control) return false;
	try {
		const run = await formatCopy(repoRoot, formatService, control);
		safeRm(run.workspace);
		return run.target?.success === true && run.target.changed === true;
	} catch {
		// none: a control that throws is no answer, and the row is then a skip.
		return false;
	}
}

/** Every event of one format row, pushed onto `rows` and `expected`. */
export async function runFormatEvents(
	repoRoot,
	formatService,
	fx,
	{ events, rows, expected, answers },
) {
	for (const [event, files] of Object.entries(events[fx.lang] ?? {})) {
		const runner = `${fx.formatter}:${event}`;
		expected.push({ lang: fx.lang, runner });
		let verdict;
		try {
			const run = await formatCopy(repoRoot, formatService, fx, files);
			safeRm(run.workspace);
			verdict = classifyFormatEvent(event, run.target, run.unchanged);
		} catch (err) {
			verdict = { status: "fail", detail: `error: ${err?.message ?? err}` };
		}
		rows.push({
			lang: fx.lang,
			runner,
			diags: 0,
			...settleRow(fx.lang, `format-${event}`, verdict, {
				answers: verdict.idle && (await answers(fx.formatter)),
			}),
		});
	}
}

/**
 * Wrong answers the product gives today, keyed `row/layer`, stated exactly.
 * A row that starts to pass, or answers otherwise, is red.
 */
export const FORMAT_KNOWN_DEFECTS = {};

const KINDS = { pass: "ok", fail: "wrong", skip: "skip" };

/**
 * The row state of a verdict, after the declared skips. A pass that needed no
 * work (`idle`) and a known defect can both read the same with no tool at all,
 * so each stands only when the caller shows that the tool `answers`; else the
 * row is a skip.
 */
export function settleRow(
	row,
	layer,
	{ status, detail, idle },
	{
		skips = process.env.GITHUB_ACTIONS ? {} : DECLARED_FORMAT_SKIPS,
		answers = false,
	} = {},
) {
	const tables = { skips, known: FORMAT_KNOWN_DEFECTS };
	const judged = { kind: KINDS[status], detail, got: detail };
	const settled = declare(row, layer, judged, tables);
	const unproven =
		settled.state === "known-defect" || (idle && settled.state === "pass");
	if (!unproven || answers) return settled;
	const skipped = `the tool did not show that it answers: ${detail}`;
	return declare(row, layer, { kind: "skip", detail: skipped }, tables);
}

/** One autofix row's verdict: the tool must be selected and apply its fix. */
export function classifyAutofixRow({ before, after, result }, fx) {
	const attempted = result.attemptedTools.includes(fx.tool);
	const failures = result.failures?.join("; ");
	if (fx.excluded && attempted) {
		return before === after && !failures
			? {
					status: "pass",
					detail: `${fx.tool} left the excluded file alone`,
					idle: true,
				}
			: {
					status: "fail",
					detail: `${fx.tool} on an excluded file: ${failures || "rewrote it"}`,
				};
	}
	// A fixer can rewrite the file and then fail (#6839).
	if (attempted && failures)
		return { status: "fail", detail: `${fx.tool} failed: ${failures}` };
	// The tool itself fixed it: `.kt` runs ktlint beside detekt.
	const applied =
		result.autofixTools.some((t) => t.startsWith(`${fx.tool}:`)) &&
		before !== after;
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
