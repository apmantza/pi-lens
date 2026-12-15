/**
 * #5258: a runner never reads an exit-0 run it could not read as clean.
 *
 * Recurrence prevented: 37 CLI runners parsed their tool's report, got nothing
 * back (a crash banner, an HTML error page, a truncated or foreign document),
 * and returned "no findings" because the exit status was 0. A garbled report
 * rendered as a clean file. `finishParsedRun`
 * (clients/dispatch/runners/utils/tool-failure.ts) is the one producer of that
 * verdict: it reads "the parser answered `null`" (`unreadable`) at exit 0 as
 * not checked (`report-unreadable`), and lets a runner whose exit status IS its
 * verdict say so (`statusIsVerdict`, the rows of
 * tests/helpers/status-verdict-runners.ts). This census admits a short list of
 * known-good source forms under clients/dispatch/runners/ and refuses the rest,
 * so a runner added later cannot reintroduce the shape by a spelling nobody
 * planned for. The behavioural net is tests/clients/dispatch/tool-state-matrix
 * (`malformed report (exit 0)`, every captured runner) and
 * clean-exit-dispatch.test.ts (a real shim binary through `dispatchForFile`);
 * this file guards the source spelling.
 *
 * STATE TABLE (written before the detector). Over the AST of each runner
 * source (comments and string contents are separate node kinds, never code):
 *
 * RULE A, an empty report in a value position (a `return` argument, an arrow
 * body, either arm of a ternary there, through `as`/`satisfies`/parentheses):
 *
 * | form                                                                 | read as  |
 * | -------------------------------------------------------------------- | -------- |
 * | guarded by an empty-input test: the raw output (`raw`, `output`,    | admitted |
 * |   `trimmed`, ...) alone, negated, or `.trim()`ed, or compared to ""  |          |
 * | in a `catch` clause: `null`, an object, a call (a failed result)     | admitted |
 * | in a `catch` clause: `[]`, a binding, `new X()` (an alias of empty)  | HIT      |
 * | `[]` under any other guard, or none                                  | HIT      |
 *
 * RULE B, a clean result: an object literal with a `status` and a `diagnostics`
 * that is `[]` is
 *
 * | form                                               | read as  |
 * | -------------------------------------------------- | -------- |
 * | status literal other than "succeeded"              | admitted |
 * | status "succeeded" (or a ternary arm of it)        | HIT      |
 * | status that is not a literal (alias, concatenation | HIT      |
 * |   or another binding)                              |          |
 *
 * RULE C, `finishParsedRun`: a call must state how exit 0 plus nothing read is
 * judged, in an object literal with no spread:
 *
 * | form                                                  | read as  |
 * | ----------------------------------------------------- | -------- |
 * | an `unreadable` key (the parser's own answer, or the  | admitted |
 * |   runner's judgement of its report)                   |          |
 * | `statusIsVerdict: true` (a row of the shared table)   | admitted |
 * | `statusIsVerdict` of anything but the literal `true`  | HIT      |
 * | neither key; a spread; an argument that is not an     | HIT      |
 * |   object literal                                      |          |
 * | `finishParsedRun` named anywhere but a call's callee  | HIT      |
 * |   or an import (an alias the census cannot follow)    |          |
 *
 * Every HIT is an exemption below with its reason; an exemption the scan no
 * longer flags is stale and reds, so the list only shrinks. Set-equality with
 * the status-verdict table is checked both ways.
 */
import * as path from "node:path";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { TREE_WALK_TIMEOUT_MS } from "../../support/test-timeout-scale.js";
import {
	auditRegistry,
	entriesOf,
	listSourceFiles,
	literalOf,
	readWalkedFile,
	relativePosix,
	stableOccurrenceKey,
} from "../../support/sweep-kit.js";
import { STATUS_VERDICT_RUNNERS } from "../../helpers/status-verdict-runners.js";

const REPO = path.resolve(import.meta.dirname, "../../..");
const ROOT = path.join(REPO, "clients", "dispatch", "runners");

interface Hit {
	/** 0-based line of the offending node. */
	lineIndex: number;
	rule: "A" | "B" | "C";
	why: string;
}

const FUNCTION_KINDS = new Set([
	"arrow_function",
	"function_declaration",
	"function_expression",
	"function",
	"method_definition",
	"generator_function_declaration",
	"generator_function",
]);

/** Peels `as`, `satisfies`, `!` and parentheses; the node a value really is. */
function unwrap(node: SgNode | null): SgNode | null {
	let current = node;
	while (
		current &&
		[
			"as_expression",
			"satisfies_expression",
			"non_null_expression",
			"parenthesized_expression",
		].includes(String(current.kind()))
	) {
		const inner = current.children().find((c) => c.isNamed());
		if (!inner || inner.id() === current.id()) break;
		current = inner;
	}
	return current;
}

function isEmptyArray(node: SgNode | null): boolean {
	const value = unwrap(node);
	return (
		value?.kind() === "array" &&
		value.children().every((c) => !c.isNamed() || c.kind() === "comment")
	);
}

/**
 * The raw output tested alone: the form a silent-on-clean tool answers with
 * nothing to parse. Anything that tests a PARSED value, a field, or a regex
 * over the output is not this form.
 */
const EMPTY_INPUT =
	/^!?\s*(?:raw|output|trimmed|rawOutput|stdout|text|out|input)(?:\.trim\(\))?(?:\s*===?\s*"")?$/;

function guardIsEmptyInput(condition: SgNode | null): boolean {
	if (!condition) return false;
	let text = condition.text().replace(/\s+/g, " ").trim();
	while (text.startsWith("(") && text.endsWith(")"))
		text = text.slice(1, -1).trim();
	return EMPTY_INPUT.test(text);
}

interface Empty {
	node: SgNode;
	/** The nearest condition the value sits under (a ternary's, else an `if`'s). */
	guard: SgNode | null;
}

/** The empty arrays an expression can evaluate to, through ternary arms. */
function emptiesOf(expr: SgNode | null, guard: SgNode | null): Empty[] {
	const value = unwrap(expr);
	if (!value) return [];
	if (value.kind() === "ternary_expression") {
		const condition = value.field("condition");
		return [
			...emptiesOf(value.field("consequence"), condition),
			...emptiesOf(value.field("alternative"), condition),
		];
	}
	return isEmptyArray(value) ? [{ node: value, guard }] : [];
}

function enclosingFunction(node: SgNode): SgNode | null {
	for (const ancestor of node.ancestors())
		if (FUNCTION_KINDS.has(String(ancestor.kind()))) return ancestor;
	return null;
}

/**
 * A `flatMap` callback: its `[]` says "this element yields nothing" (a finding
 * about another file, say), not "the report held nothing".
 */
function isFlatMapCallback(fn: SgNode | null): boolean {
	const args = fn?.parent();
	const call = args?.parent();
	return (
		args?.kind() === "arguments" &&
		call?.kind() === "call_expression" &&
		(call.field("function")?.text() ?? "").endsWith(".flatMap")
	);
}

/** The nearest `catch` clause in the same function as `node`, if any. */
function enclosingCatch(node: SgNode): SgNode | null {
	for (const ancestor of node.ancestors()) {
		if (FUNCTION_KINDS.has(String(ancestor.kind()))) return null;
		if (ancestor.kind() === "catch_clause") return ancestor;
	}
	return null;
}

/** The `if` condition a statement sits under in the same function, if any. */
function enclosingIfCondition(node: SgNode): SgNode | null {
	for (const ancestor of node.ancestors()) {
		if (FUNCTION_KINDS.has(String(ancestor.kind()))) return null;
		if (ancestor.kind() === "if_statement") return ancestor.field("condition");
	}
	return null;
}

function ruleA(root: SgNode): Hit[] {
	const hits: Hit[] = [];
	const judge = (empties: Empty[], where: SgNode, via: string) => {
		for (const empty of empties) {
			if (guardIsEmptyInput(empty.guard)) continue;
			hits.push({
				lineIndex: empty.node.range().start.line,
				rule: "A",
				why: `an empty report ${via} that no empty-input test guards (a report that was not read must be \`null\`, not \`[]\`)`,
			});
		}
		void where;
	};
	for (const ret of root.findAll({ rule: { kind: "return_statement" } })) {
		if (isFlatMapCallback(enclosingFunction(ret))) continue;
		const value =
			ret.children().find((c) => c.isNamed() && c.kind() !== "comment") ?? null;
		if (!value) continue;
		const inCatch = enclosingCatch(ret) !== null;
		const ifGuard = enclosingIfCondition(ret);
		judge(
			emptiesOf(value, ifGuard),
			ret,
			inCatch ? "returned from a catch" : "returned",
		);
		if (inCatch) {
			const bare = unwrap(value);
			if (
				bare &&
				["identifier", "new_expression"].includes(String(bare.kind()))
			)
				hits.push({
					lineIndex: ret.range().start.line,
					rule: "A",
					why: `a catch returns ${bare.kind() === "identifier" ? "a binding" : "a constructed value"} the census cannot read as not-a-report`,
				});
		}
	}
	for (const arrow of root.findAll({ rule: { kind: "arrow_function" } })) {
		const body = arrow.field("body");
		if (!body || body.kind() === "statement_block") continue;
		if (isFlatMapCallback(arrow)) continue;
		judge(emptiesOf(body, null), arrow, "as an arrow body");
	}
	return hits;
}

function ruleB(root: SgNode): Hit[] {
	const hits: Hit[] = [];
	for (const obj of root.findAll({ rule: { kind: "object" } })) {
		const entries = entriesOf(obj);
		const status = entries.values.get("status");
		const diagnostics = entries.values.get("diagnostics");
		if (status === undefined || !isEmptyArray(diagnostics ?? null)) continue;
		const arms = statusLiterals(status);
		if (arms !== undefined && !arms.includes("succeeded")) continue;
		hits.push({
			lineIndex: obj.range().start.line,
			rule: "B",
			why:
				arms === undefined
					? "a clean-shaped result whose status is not a literal"
					: "a local clean result",
		});
	}
	return hits;
}

function statusLiterals(node: SgNode | null): string[] | undefined {
	const value = unwrap(node);
	if (!value) return undefined;
	if (value.kind() === "ternary_expression") {
		const arms = [value.field("consequence"), value.field("alternative")].map(
			(arm) => statusLiterals(arm),
		);
		return arms.every((arm) => arm !== undefined)
			? arms.flatMap((arm) => arm ?? [])
			: undefined;
	}
	const literal = literalOf(value);
	return literal === undefined ? undefined : [literal];
}

/** The `finishParsedRun` argument objects, plus the hits on the call forms. */
function ruleC(root: SgNode): { hits: Hit[]; statusVerdict: boolean } {
	const hits: Hit[] = [];
	let statusVerdict = false;
	for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
		if (call.field("function")?.text() !== "finishParsedRun") continue;
		const args = call.field("arguments");
		const first = args?.children().find((c) => c.isNamed()) ?? null;
		const line = call.range().start.line;
		if (first?.kind() !== "object") {
			hits.push({
				lineIndex: line,
				rule: "C",
				why: "finishParsedRun takes an argument that is not an object literal",
			});
			continue;
		}
		const entries = entriesOf(first);
		if (entries.spreads > 0 || entries.unresolvedKeys > 0) {
			hits.push({
				lineIndex: line,
				rule: "C",
				why: "finishParsedRun takes an object with a spread or a computed key",
			});
			continue;
		}
		if (entries.values.has("statusIsVerdict")) {
			const literal = unwrap(entries.values.get("statusIsVerdict") ?? null);
			if (literal?.kind() === "true") statusVerdict = true;
			else
				hits.push({
					lineIndex: line,
					rule: "C",
					why: "statusIsVerdict is not the literal true",
				});
			continue;
		}
		if (!entries.values.has("unreadable"))
			hits.push({
				lineIndex: line,
				rule: "C",
				why: "finishParsedRun states neither `unreadable` nor `statusIsVerdict`: exit 0 plus an unread report reads clean",
			});
	}
	for (const id of root.findAll({ rule: { kind: "identifier" } })) {
		if (id.text() !== "finishParsedRun") continue;
		const parent = id.parent();
		if (!parent) continue;
		if (
			["import_specifier", "function_declaration"].includes(
				String(parent.kind()),
			)
		)
			continue;
		if (
			parent.kind() === "call_expression" &&
			parent.field("function")?.id() === id.id()
		)
			continue;
		hits.push({
			lineIndex: id.range().start.line,
			rule: "C",
			why: "finishParsedRun is named where the census cannot see its call (an alias)",
		});
	}
	return { hits, statusVerdict };
}

/** The unadmitted forms of one source text, and whether it sets `statusIsVerdict: true`. */
export function cleanExitHits(source: string): {
	hits: Hit[];
	statusVerdict: boolean;
} {
	const root = parse(Lang.TypeScript, source).root();
	const c = ruleC(root);
	return {
		hits: [...ruleA(root), ...ruleB(root), ...c.hits],
		statusVerdict: c.statusVerdict,
	};
}

// ── The named remainder ─────────────────────────────────────────────────────
// Keys are `stableOccurrenceKey`s (`~n` is the nth occurrence of an identical
// line under one symbol).

const PRODUCER =
	"the producer itself: the one local clean result, reached only for exit 0 with a read report or an exit status that is the verdict (the seam owner, #5258)";
const NOT_CLI =
	"not a CLI runner: it spawns no tool and reads no exit status or report, so there is no exit-0 report to misread";
const NOT_A_REPORT =
	"not a tool report: the empty list is a candidate set or a path, read before any run";
const SILENT =
	"silent on clean, per the fixture (tests/fixtures/runner-output/<runner>/real clean run: empty stdout and stderr at exit 0): the producer's default reading, where any output at exit 0 is unreadable";
const ONLY_NONZERO =
	"reached only at a nonzero exit (the exit-0 run returned above through finishParsedRun), where the verdict is the findings";
const READ_JSON =
	"an empty list from a report that WAS read (a JSON array or object the parser recognised, holding nothing) or from output that is empty; anything else in the same expression answers null";
const EXIT0_PARSE_ERROR =
	"php -l prints `Parse error:` only for a broken file and its clean run prints a banner (fixture php-lint/real); the runner is a statusIsVerdict row, so output without the pattern at exit 0 is clean by its contract";
const PS_EMPTY =
	"PSScriptAnalyzer prints the empty JSON array `[]` for a clean file; the exact literal is the read report, any other text is parsed or refused";
const PS_CLEAN =
	"reached only after the exit-0 empty-stdout and unreadable-stdout checks above, with a report that parsed to nothing";
const SIBLING =
	"cue vet reported real errors, none in the touched file: a verdict about this file read from a report that WAS parsed (the F1 tradeoff)";
const CLIPPY_SILENT =
	"cargo clippy -q prints nothing on a clean run; exit 0 with no output on either stream is the silent-on-clean form, and any output goes on to the parser";
const SPOT_NO_FILE =
	"no XML file after a run that exited 0 or 1: spotbugs writes the file whenever it ran, and an absent report after a clean exit is read as nothing to report (pinned by classifyRunOutcome `reportMissing`, run-outcome.test.ts); a present file that is no BugCollection document is report-unreadable";
const GOLANGCI =
	"a golangci-lint report always carries `Issues`; the key present and null/empty is a clean run (the parser answers null when the key is absent)";
const TRIVY =
	"trivy leaves `Results` out when it found nothing, and prints `SchemaVersion` either way: the key present is the report, its absence answers null";
const STYLE_TERN =
	"an exit-0 run whose output is neither a JSON report nor empty answers null; the empty arm is empty output only";

const PYRIGHT_EMPTY =
	"the empty-stdout branch only: pyright's clean run prints a JSON document (fixture pyright/real) and takes the parsed path, so an empty stdout at exit 0 is the silent form, and stderr chatter beside it is unreadable";

const EXEMPT: Record<string, string> = {
	"clients/dispatch/runners/cpp-check.ts#getGccLikeCandidates:6f248448":
		NOT_A_REPORT,
	"clients/dispatch/runners/cue-vet.ts#cueVetRunner:b6ef8b0b": SIBLING,
	"clients/dispatch/runners/cue-vet.ts#cueVetRunner:3780a02b": SILENT,
	"clients/dispatch/runners/fact-rules.ts#factRulesRunner:b6ef8b0b": NOT_CLI,
	"clients/dispatch/runners/fish-indent.ts#fishIndentRunner:c44ea2b3": SILENT,
	"clients/dispatch/runners/golangci-lint.ts#parseGolangciJson:702a5150":
		GOLANGCI,
	"clients/dispatch/runners/helm-render.ts#canonicalChartRoot:c3d054fe":
		NOT_A_REPORT,
	"clients/dispatch/runners/htmlhint.ts#htmlhintRunner:c44ea2b3": SILENT,
	"clients/dispatch/runners/lsp.ts#lspRunner:9a01c98c": NOT_CLI,
	"clients/dispatch/runners/lsp.ts#lspRunner:9a01c98c~2": NOT_CLI,
	"clients/dispatch/runners/lsp.ts#lspRunner:9a01c98c~3": NOT_CLI,
	"clients/dispatch/runners/oxlint.ts#oxlintRunner:d7f09c44": READ_JSON,
	"clients/dispatch/runners/php-lint.ts#parsePhpLintOutput:126728ae":
		EXIT0_PARSE_ERROR,
	"clients/dispatch/runners/php-lint.ts#parsePhpLintOutput:6f248448":
		EXIT0_PARSE_ERROR,
	"clients/dispatch/runners/prisma-validate.ts#prismaValidateRunner:c44ea2b3":
		ONLY_NONZERO,
	"clients/dispatch/runners/psscriptanalyzer.ts#parsePSAnalyzerOutput:e1df7963":
		PS_EMPTY,
	"clients/dispatch/runners/psscriptanalyzer.ts#psScriptAnalyzerRunner:b6ef8b0b":
		PS_CLEAN,
	"clients/dispatch/runners/pyright.ts#pyrightRunner:c44ea2b3": PYRIGHT_EMPTY,
	"clients/dispatch/runners/ruff.ts#ruffRunner:357c319d": READ_JSON,
	"clients/dispatch/runners/rust-clippy.ts#rustClippyRunner:b6ef8b0b":
		CLIPPY_SILENT,
	"clients/dispatch/runners/shfmt.ts#shfmtRunner:5ca645ec": SILENT,
	"clients/dispatch/runners/spotbugs.ts#spotbugsRunner:b6ef8b0b": SPOT_NO_FILE,
	"clients/dispatch/runners/stylelint.ts#stylelintRunner:d4f25173": STYLE_TERN,
	"clients/dispatch/runners/tree-sitter.ts#treeSitterRunner:b6ef8b0b": NOT_CLI,
	"clients/dispatch/runners/tree-sitter.ts#treeSitterRunner:b6ef8b0b~2":
		NOT_CLI,
	"clients/dispatch/runners/tree-sitter.ts#treeSitterRunner:9a01c98c": NOT_CLI,
	"clients/dispatch/runners/trivy-config.ts#parseTrivyConfigOutput:b87e9518":
		TRIVY,
	"clients/dispatch/runners/utils/tool-failure.ts#finishParsedRun:b6ef8b0b":
		PRODUCER,
	"clients/dispatch/runners/yaml-rule-parser.ts#findYamlRuleFiles:6f248448":
		NOT_A_REPORT,
	"clients/dispatch/runners/yaml-rule-parser.ts#getCachedRules:6f248448":
		NOT_A_REPORT,
};

function relevantFiles(): string[] {
	return listSourceFiles(ROOT, { skipTests: true });
}

function scan(): {
	flagged: Array<{ key: string; detail: string }>;
	statusVerdictRunners: string[];
	scanned: number;
} {
	const flagged: Array<{ key: string; detail: string }> = [];
	const statusVerdictRunners: string[] = [];
	const files = relevantFiles();
	for (const file of files) {
		const source = readWalkedFile(file);
		if (source === undefined) continue;
		const lines = source.split("\n");
		const relPath = relativePosix(REPO, file);
		const seen = new Map<string, number>();
		const result = cleanExitHits(source);
		if (result.statusVerdict)
			statusVerdictRunners.push(path.basename(file, ".ts"));
		for (const hit of result.hits) {
			const base = stableOccurrenceKey(relPath, lines, hit.lineIndex);
			const ordinal = (seen.get(base) ?? 0) + 1;
			seen.set(base, ordinal);
			flagged.push({
				key: ordinal === 1 ? base : `${base}~${ordinal}`,
				detail: `${relPath}:${hit.lineIndex + 1} [${hit.rule}] ${hit.why}`,
			});
		}
	}
	return { flagged, statusVerdictRunners, scanned: files.length };
}

describe("a runner never reads an exit-0 run it could not read as clean (#5258)", () => {
	it(
		"admits only stated readings under clients/dispatch/runners, except the named remainder",
		() => {
			const { flagged, scanned } = scan();
			const audit = auditRegistry({
				sweepName: "clean-exit census",
				flagged,
				registered: [],
				exemptions: EXEMPT,
				minFlagged: 0,
				scannedCount: scanned,
				minScanned: 60,
				remediation:
					"end the runner in `finishParsedRun` with the parser's `unreadable` answer (a parser returns `null` for output that is no report, `[]` only for a report that holds nothing), or `statusIsVerdict: true` plus a row in tests/helpers/status-verdict-runners.ts when its exit status is its verdict; an empty report returned for empty input must be guarded by a test of the raw output alone",
			});
			expect(audit.problems).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"keeps the status-verdict table and the runners that set statusIsVerdict the same set",
		() => {
			// #5258: a runner that sets `statusIsVerdict` reads exit 0 as clean
			// whatever it printed. Each such runner states why in one table the
			// tool-state matrix also reads; a runner in the table that no longer
			// sets it, or one that sets it unlisted, would leave that matrix cell
			// excused (or the reason unwritten).
			const { statusVerdictRunners } = scan();
			expect(statusVerdictRunners.sort()).toEqual(
				Object.keys(STATUS_VERDICT_RUNNERS).sort(),
			);
			for (const [id, reason] of Object.entries(STATUS_VERDICT_RUNNERS))
				expect(reason.length, id).toBeGreaterThan(40);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	describe("plants (spellings the census author did not design for)", () => {
		const hitsOf = (source: string) => cleanExitHits(source).hits;
		const wrapFn = (body: string) =>
			`export function parse(raw: string) {\n${body}\n}\n`;
		const finish = (arg: string) =>
			`import { finishParsedRun } from "./utils/tool-failure.js";\nexport const r = (x) => finishParsedRun(${arg});\n`;

		it.each([
			[
				"a catch returning []",
				wrapFn(`try { return JSON.parse(raw); } catch { return []; }`),
			],
			[
				"a catch returning [] cast",
				wrapFn(
					`try { return JSON.parse(raw); } catch { return [] as Diagnostic[]; }`,
				),
			],
			[
				"a catch returning a parenthesized []",
				wrapFn(`try { return JSON.parse(raw); } catch { return ([]); }`),
			],
			[
				"a catch returning an alias of empty",
				`const EMPTY = [];\n` +
					wrapFn(`try { return JSON.parse(raw); } catch { return EMPTY; }`),
			],
			[
				"a catch returning a constructed array",
				wrapFn(`try { return JSON.parse(raw); } catch { return new Array(); }`),
			],
			[
				"a shape guard returning []",
				wrapFn(`const p = JSON.parse(raw);\nif (!Array.isArray(p)) return [];`),
			],
			[
				"a field guard returning []",
				wrapFn(`const p = JSON.parse(raw);\nif (!p.issues) return [];`),
			],
			[
				"an empty-input look-alike over a parsed value",
				wrapFn(
					`const output = JSON.parse(raw);\nif (!output.issues) return [];`,
				),
			],
			[
				"an empty-input test beside another test",
				wrapFn(`if (!raw || raw === "x") return [];`),
			],
			["an unguarded [] return", wrapFn(`return [];`)],
			[
				"a ternary arm of [] under a parsed test",
				wrapFn(`const p = JSON.parse(raw);\nreturn p.ok ? p.items : [];`),
			],
			["an arrow body of []", `export const parse = (raw: string) => [];\n`],
			[
				"an arrow body ternary of [] under a parsed test",
				`export const parse = (raw: string) => JSON.parse(raw).ok ? 1 : [];\n`,
			],
		])("refuses %s", (_name, source) => {
			expect(hitsOf(source).length).toBeGreaterThan(0);
		});

		it.each([
			[
				"a local clean result",
				`export const r = { status: "succeeded", diagnostics: [], semantic: "none" };`,
			],
			[
				"a single-quoted clean result",
				`export const r = { status: 'succeeded', diagnostics: [], semantic: 'none' };`,
			],
			[
				"a cast empty list",
				`export const r = { status: "succeeded", diagnostics: [] as Diagnostic[] };`,
			],
			[
				"a clean arm of a ternary status",
				`export const r = { status: ok ? "succeeded" : "failed", diagnostics: [] };`,
			],
			[
				"a status through an alias",
				`const S = "succeeded";\nexport const r = { status: S, diagnostics: [], semantic: "none" };`,
			],
			[
				"a status through another binding",
				`export const r = { status: prior.status, diagnostics: [], semantic: "none" };`,
			],
			[
				"a quoted status key",
				`export const r = { "status": "succeeded", diagnostics: [] };`,
			],
		])("refuses %s", (_name, source) => {
			expect(hitsOf(source).length).toBeGreaterThan(0);
		});

		it.each([
			[
				"a call stating neither reading",
				finish(`{ tool: "x", ctx: x, result: x, diagnostics: [] }`),
			],
			["a spread", finish(`{ ...input, tool: "x" }`)],
			["a computed key", finish(`{ [k]: 1, tool: "x" }`)],
			["an argument that is a binding", finish(`input`)],
			[
				"statusIsVerdict set to a variable",
				finish(`{ tool: "x", statusIsVerdict: flag }`),
			],
			[
				"statusIsVerdict set to false",
				finish(`{ tool: "x", statusIsVerdict: false }`),
			],
			[
				"an alias of the producer",
				`import { finishParsedRun } from "./utils/tool-failure.js";\nconst done = finishParsedRun;\nexport const r = (x) => done({ tool: "x" });`,
			],
		])("refuses %s", (_name, source) => {
			expect(hitsOf(source).length).toBeGreaterThan(0);
		});

		it.each([
			[
				"an empty-input guard on the raw output",
				wrapFn(`if (!raw.trim()) return [];\nreturn JSON.parse(raw);`),
			],
			["a bare negated raw guard", wrapFn(`if (!raw) return [];`)],
			[
				"a parenthesized trim comparison",
				wrapFn(`if ((raw.trim() === "")) return [];`),
			],
			[
				"a ternary on the trimmed output",
				`export const parse = (output: string) => output.trim() ? JSON.parse(output) : [];\n`,
			],
			[
				"a catch returning null",
				wrapFn(`try { return JSON.parse(raw); } catch { return null; }`),
			],
			[
				"a catch returning a failed result",
				wrapFn(
					`try { return JSON.parse(raw); } catch { return { status: "failed", diagnostics: [], semantic: "blocking" }; }`,
				),
			],
			[
				"a skipped result",
				`export const r = { status: "skipped", diagnostics: [], semantic: "none" };`,
			],
			[
				"a succeeded result with findings",
				`export const r = { status: "succeeded", diagnostics, semantic: "warning" };`,
			],
			[
				"the parser's own unreadable answer",
				finish(
					`{ tool: "x", ctx: x, result: x, diagnostics: d, unreadable: run.unreadable }`,
				),
			],
			[
				"a stated exit-status verdict",
				finish(
					`{ tool: "x", ctx: x, result: x, diagnostics: d, statusIsVerdict: true }`,
				),
			],
		])("admits %s", (_name, source) => {
			expect(hitsOf(source)).toEqual([]);
		});
	});
});
