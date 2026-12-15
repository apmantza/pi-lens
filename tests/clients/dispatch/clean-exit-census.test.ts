/**
 * #5258: a runner never reads an exit-0 run it could not read as clean.
 *
 * Recurrence prevented: 37 CLI runners parsed their tool's report, got nothing
 * back (a crash banner, an HTML error page, a truncated or foreign document),
 * and returned "no findings" because the exit status was 0. A garbled report
 * rendered as a clean file. `finishParsedRun`
 * (clients/dispatch/runners/utils/tool-failure.ts) is the one producer of that
 * verdict: it reads the owner's reading of the report (`report`, computed by
 * `parseToolRun` or `readReport`) and refuses clean to a report it did not
 * read (`report-unreadable` at exit 0, a parse error at a nonzero exit), and
 * lets a runner whose exit status IS its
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
 * | in the branch taken only on empty input: the raw output (`raw`,     | admitted |
 * |   `output`, `trimmed`, ...) negated or compared to "" in the `then`  |          |
 * |   arm, or tested non-empty in the `else` arm (#6205 F14)             |          |
 * | in the branch taken on NON-empty input (polarity reversed)           | HIT      |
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
 * |   or another binding, an escaped string, #6205 F17)|          |
 * | `findingsResult([] , ...)`: the builder, no finding| HIT      |
 *
 * RULE C, `finishParsedRun`: a call must state how its report was read, in an
 * object literal with no spread. Known-good forms only (#6205 F2, F15: the
 * first census admitted any `unreadable` value, a constant and an alias
 * included):
 *
 * | form                                                  | read as  |
 * | ----------------------------------------------------- | -------- |
 * | `report: <run>.report`, `<run>` the one `const` bound | admitted |
 * |   to a plain `parseToolRun(...)` or `readReport(...)` |          |
 * |   call (through `await`) in the same function         |          |
 * | `statusIsVerdict: true` (a row of the shared table)   | admitted |
 * | any other `report` value: a literal, `undefined`, a   | HIT      |
 * |   constant, a ternary, a `let`, a parameter, an       |          |
 * |   object literal's field, another call's result       |          |
 * | `statusIsVerdict` of anything but the literal `true`  | HIT      |
 * | neither key; a spread; an argument that is not an     | HIT      |
 * |   object literal                                      |          |
 * | an owner name (`finishParsedRun`, `parseToolRun`,     | HIT      |
 * |   `readReport`) anywhere but a call's callee or an    |          |
 * |   import; imported renamed, through a namespace, or   |          |
 * |   from a module other than the owner                  |          |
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
const RAW =
	"(?:raw|output|trimmed|rawOutput|stdout|text|out|input)(?:\\.trim\\(\\))?";
/** The raw output tested EMPTY: `!raw`, `!raw.trim()`, `raw === ""`. */
const EMPTY_INPUT = new RegExp(`^(?:!\\s*${RAW}|${RAW}\\s*===?\\s*"")$`);
/** The raw output tested NON-EMPTY: `raw`, `raw.trim()`, `raw !== ""`. */
const NONEMPTY_INPUT = new RegExp(`^(?:${RAW}|${RAW}\\s*!==?\\s*"")$`);

/**
 * Whether the branch an empty report sits in is reached only on empty input
 * (#6205 F14: the polarity was ignored, so `if (raw.trim()) return []` passed).
 */
function guardIsEmptyInput(guard: Guard | null): boolean {
	if (!guard) return false;
	let text = guard.condition.text().replace(/\s+/g, " ").trim();
	while (text.startsWith("(") && text.endsWith(")"))
		text = text.slice(1, -1).trim();
	return (guard.arm === "then" ? EMPTY_INPUT : NONEMPTY_INPUT).test(text);
}

/** A condition, and which of its branches a value sits in. */
interface Guard {
	condition: SgNode;
	arm: "then" | "else";
}

interface Empty {
	node: SgNode;
	/** The nearest condition the value sits under (a ternary's, else an `if`'s). */
	guard: Guard | null;
}

/** The empty arrays an expression can evaluate to, through ternary arms. */
function emptiesOf(expr: SgNode | null, guard: Guard | null): Empty[] {
	const value = unwrap(expr);
	if (!value) return [];
	if (value.kind() === "ternary_expression") {
		const condition = value.field("condition");
		if (!condition) return [];
		return [
			...emptiesOf(value.field("consequence"), { condition, arm: "then" }),
			...emptiesOf(value.field("alternative"), { condition, arm: "else" }),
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

/** The `if` a statement sits under in the same function, and which branch. */
function enclosingIfCondition(node: SgNode): Guard | null {
	for (const ancestor of node.ancestors()) {
		if (FUNCTION_KINDS.has(String(ancestor.kind()))) return null;
		if (ancestor.kind() !== "if_statement") continue;
		const condition = ancestor.field("condition");
		if (!condition) return null;
		const otherwise = ancestor.field("alternative");
		const inElse =
			otherwise !== null &&
			node.range().start.index >= otherwise.range().start.index &&
			node.range().end.index <= otherwise.range().end.index;
		return { condition, arm: inElse ? "else" : "then" };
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
	// The findings builder with no finding is a clean result by another name.
	for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
		if (call.field("function")?.text() !== "findingsResult") continue;
		const first =
			call
				.field("arguments")
				?.children()
				.find((c) => c.isNamed()) ?? null;
		if (isEmptyArray(first))
			hits.push({
				lineIndex: call.range().start.line,
				rule: "B",
				why: "findingsResult with no finding is a local clean result",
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

/** The owner's producer and the two functions that build its reading. */
const READERS = new Set(["parseToolRun", "readReport"]);
const OWNER_NAMES = new Set(["finishParsedRun", ...READERS]);
/** The owner module, as a runner imports it. */
const OWNER_MODULE = /(?:^|\/)tool-failure(?:\.js)?$/;

/**
 * Whether `name` is bound, everywhere in the function enclosing `from`, only
 * by `const name = [await] parseToolRun(...)` or `readReport(...)`: the one
 * binding whose `.report` the owner computed. A parameter, a `let`, a
 * destructuring, or any other initializer is not.
 */
function boundToReader(name: string, from: SgNode): boolean {
	const scope = enclosingFunction(from);
	if (!scope) return false;
	let bindings = 0;
	for (const id of scope.findAll({ rule: { kind: "identifier" } })) {
		if (id.text() !== name) continue;
		const parent = id.parent();
		if (!parent) continue;
		const kind = String(parent.kind());
		if (kind === "variable_declarator") {
			if (parent.field("name")?.id() !== id.id()) continue;
			bindings += 1;
			const declaration = parent.parent();
			const isConst =
				declaration?.kind() === "lexical_declaration" &&
				declaration.children()[0]?.text() === "const";
			let value = unwrap(parent.field("value"));
			if (value?.kind() === "await_expression")
				value = unwrap(value.children().find((c) => c.isNamed()) ?? null);
			const callee =
				value?.kind() === "call_expression" ? value.field("function") : null;
			if (
				!isConst ||
				callee?.kind() !== "identifier" ||
				!READERS.has(callee.text())
			)
				return false;
		} else if (
			kind === "required_parameter" ||
			kind === "optional_parameter" ||
			kind === "shorthand_property_identifier_pattern" ||
			kind === "pair_pattern" ||
			kind === "array_pattern" ||
			kind === "assignment_expression"
		)
			return false;
	}
	return bindings === 1;
}

/** The owner's names, imported anywhere but plainly from the owner module. */
function importHits(root: SgNode): Hit[] {
	const hits: Hit[] = [];
	for (const statement of root.findAll({
		rule: { kind: "import_statement" },
	})) {
		const source = literalOf(statement.field("source"));
		const fromOwner = source !== undefined && OWNER_MODULE.test(source);
		const line = statement.range().start.line;
		if (
			fromOwner &&
			statement.findAll({ rule: { kind: "namespace_import" } }).length > 0
		)
			hits.push({
				lineIndex: line,
				rule: "C",
				why: "a namespace import of the owner (`* as x`): the census reads only a plain call of its exported names",
			});
		for (const specifier of statement.findAll({
			rule: { kind: "import_specifier" },
		})) {
			const imported = specifier.field("name")?.text() ?? "";
			const local = specifier.field("alias")?.text();
			if (!OWNER_NAMES.has(imported) && !OWNER_NAMES.has(local ?? "")) continue;
			if (!fromOwner)
				hits.push({
					lineIndex: line,
					rule: "C",
					why: `\`${imported}\` imported from a module other than the owner`,
				});
			else if (local !== undefined && local !== imported)
				hits.push({
					lineIndex: line,
					rule: "C",
					why: `\`${imported}\` imported under another name (\`${local}\`)`,
				});
		}
	}
	return hits;
}

/**
 * The `finishParsedRun` calls, plus the hits on every other spelling. Admitted:
 * a plain call of the owner's exported name with an object literal that states
 * `statusIsVerdict: true` and/or `report: <run>.report`, where `<run>` is the
 * one `const` bound to a plain `parseToolRun` or `readReport` call. Every other
 * form is a hit (#6205 F2, F15: a constant, a literal, `undefined`, a ternary,
 * an alias, a namespace import all read as admitted before).
 */
function ruleC(root: SgNode): { hits: Hit[]; statusVerdict: boolean } {
	const hits: Hit[] = importHits(root);
	let statusVerdict = false;
	for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
		const callee = call.field("function");
		if (callee?.kind() !== "identifier" || callee.text() !== "finishParsedRun")
			continue;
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
		const verdictKey = entries.values.has("statusIsVerdict");
		if (verdictKey) {
			const literal = unwrap(entries.values.get("statusIsVerdict") ?? null);
			if (literal?.kind() === "true") statusVerdict = true;
			else
				hits.push({
					lineIndex: line,
					rule: "C",
					why: "statusIsVerdict is not the literal true",
				});
		}
		if (entries.values.has("report")) {
			const value = entries.values.get("report") ?? null;
			const object =
				value?.kind() === "member_expression" &&
				value.field("property")?.text() === "report"
					? value.field("object")
					: null;
			if (
				object?.kind() !== "identifier" ||
				!boundToReader(object.text(), call)
			)
				hits.push({
					lineIndex: line,
					rule: "C",
					why: "`report` is not `<run>.report` of the one const bound to a plain parseToolRun or readReport call",
				});
		} else if (!verdictKey)
			hits.push({
				lineIndex: line,
				rule: "C",
				why: "finishParsedRun states neither `report` nor `statusIsVerdict`: the reading falls back to the bytes",
			});
	}
	for (const id of root.findAll({ rule: { kind: "identifier" } })) {
		if (!OWNER_NAMES.has(id.text())) continue;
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
			why: `${id.text()} is named where the census cannot see its call (an alias)`,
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
	"an empty list from a report that WAS read (a JSON array or object the parser recognised, holding nothing); anything else in the same expression answers null, and blank output never reaches the parser (readReport reads it as no report)";
const EXIT0_PARSE_ERROR =
	"php -l prints `Parse error:` only for a broken file and its clean run prints a banner (fixture php-lint/real); the runner is a statusIsVerdict row, so output without the pattern at exit 0 is clean by its contract";
const PS_EMPTY =
	"PSScriptAnalyzer prints the empty JSON array `[]` for a clean file; the exact literal is the read report, any other text is parsed or refused";
const PS_CLEAN =
	"reached only after the exit-0 empty-stdout and unreadable-stdout checks above, with a report that parsed to nothing";
const SIBLING =
	"cue vet reported real errors, none in the touched file: a verdict about this file read from a report that WAS parsed (the F1 tradeoff)";
const GOLANGCI =
	"a golangci-lint report always carries `Issues`; the key present and null/empty is a clean run (the parser answers null when the key is absent)";
const TRIVY =
	"trivy leaves `Results` out when it found nothing, and prints `SchemaVersion` either way: the key present is the report, its absence answers null";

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
	"clients/dispatch/runners/oxlint.ts#oxlintRunner:5107cf7c": READ_JSON,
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
	"clients/dispatch/runners/ruff.ts#ruffRunner:5107cf7c": READ_JSON,
	"clients/dispatch/runners/shfmt.ts#shfmtRunner:5ca645ec": SILENT,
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
					"end the runner in `finishParsedRun` with `report: run.report`, where `run` is the const bound to `parseToolRun` or `readReport` (a parser returns `null` for output that is no report, `[]` only for a report that holds nothing), or `statusIsVerdict: true` plus a row in tests/helpers/status-verdict-runners.ts when its exit status is its verdict; an empty report returned for empty input must be guarded by a test of the raw output alone",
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
		/** A runner body: `bind` declares `run`, then the call states `report`. */
		const runner = (bind: string, report: string, imports = "") =>
			`import { finishParsedRun, parseToolRun } from "./utils/tool-failure.js";\n${imports}export async function go(x) {\n${bind}\nreturn finishParsedRun({ tool: "x", ctx: x, result: x, diagnostics: [], report: ${report} });\n}\n`;
		const plain = `const run = parseToolRun("x", { result: x }, () => null);`;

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
			// #6205 F2/F15: each spelling below was admitted, and each is a clean
			// verdict on a report nobody read.
			["a report of false", runner(plain, "false")],
			["a report of undefined", runner(plain, "undefined")],
			["a report through a constant", runner(`const U = undefined;`, "U")],
			[
				"a report under a ternary",
				runner(plain, "ok ? run.report : undefined"),
			],
			[
				"a report of an object literal",
				runner(`const fake = { report: { kind: "nothing" } };`, "fake.report"),
			],
			[
				"a report of a let binding",
				runner(
					`let run = parseToolRun("x", { result: x }, () => null);`,
					"run.report",
				),
			],
			[
				"a report of a rebound const",
				runner(`const run = other(x);`, "run.report"),
			],
			[
				"a report of a destructured binding",
				runner(`const { run } = wrap(x);`, "run.report"),
			],
			[
				"a report of a parameter",
				`import { finishParsedRun } from "./utils/tool-failure.js";\nexport function go(x, run) {\nreturn finishParsedRun({ tool: "x", ctx: x, result: x, diagnostics: [], report: run.report });\n}\n`,
			],
			[
				"a renamed producer import",
				`import { finishParsedRun as done } from "./utils/tool-failure.js";\nexport const r = (x) => done({ tool: "x" });`,
			],
			[
				"a namespace import of the owner",
				`import * as tf from "./utils/tool-failure.js";\nexport const r = (x) => tf.finishParsedRun({ tool: "x" });`,
			],
			[
				"a renamed reader import",
				`import { finishParsedRun, parseToolRun as p } from "./utils/tool-failure.js";\nexport async function go(x) {\nconst run = p("x", { result: x }, () => []);\nreturn finishParsedRun({ tool: "x", ctx: x, result: x, diagnostics: [], report: run.report });\n}\n`,
			],
			[
				"the producer from another module",
				`import { finishParsedRun } from "./elsewhere.js";\nexport const r = (x) => finishParsedRun({ tool: "x", statusIsVerdict: true });`,
			],
		])("refuses %s", (_name, source) => {
			expect(hitsOf(source).length).toBeGreaterThan(0);
		});

		// #6205 F14/F17 and the findings builder: three spellings the first
		// census admitted.
		it.each([
			[
				"an empty report on NON-empty input",
				wrapFn(`if (raw.trim()) return [];\nreturn null;`),
			],
			[
				"an empty ternary arm on NON-empty input",
				`export const parse = (raw: string) => !raw.trim() ? null : [];\n`,
			],
			[
				"an else branch of an empty-input test",
				wrapFn(`if (!raw) { return null; } else { return []; }`),
			],
			[
				"an escaped clean status",
				`export const r = { status: "succ\\u0065eded", diagnostics: [], semantic: "none" };`,
			],
			[
				"the findings builder with no finding",
				`export const r = findingsResult([], { semantic: "none" });`,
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
			["the owner's reading of a parseToolRun", runner(plain, "run.report")],
			[
				"the owner's reading through await",
				runner(
					`const run = await parseToolRun("x", { result: x }, () => null);`,
					"run.report",
				),
			],
			[
				"the owner's reading of a readReport",
				runner(
					`const read = readReport(x, () => null);`,
					"read.report",
					'import { readReport } from "./utils/tool-failure.js";\n',
				),
			],
			[
				"an empty report in the else branch of a NON-empty test",
				wrapFn(
					`if (raw.trim()) { return JSON.parse(raw); } else { return []; }`,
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
