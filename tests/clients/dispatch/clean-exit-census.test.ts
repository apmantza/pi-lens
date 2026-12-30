/**
 * #5258: a runner never reads an exit-0 run it could not read as clean.
 *
 * Recurrence prevented: 37 CLI runners parsed their tool's report, got nothing
 * back (a crash banner, an HTML error page, a truncated or foreign document),
 * and returned "no findings" because the exit status was 0. A garbled report
 * rendered as a clean file. Two census rounds then enumerated bad spellings of
 * a clean claim and each review found the next one (#6205 F18, F29, F30: 13
 * spellings passed the second census).
 *
 * The claim is now a type. `RunnerDefinition.run` answers a `RunnerVerdict`,
 * whose `succeeded` arm carries a brand only `clients/dispatch/types.ts`
 * builds (`cleanResult`, `findingsResult` with a non-empty list), and a parser
 * answers a `ReportAnswer` (`clients/dispatch/runners/utils/tool-failure.ts`):
 * its entries as a non-empty list, `EMPTY_REPORT` for a report it read that
 * holds nothing here, or `null`. A literal, a spread copy, an empty list in any
 * spelling and a hand-built reading fail `tsc`
 * (tests/clients/dispatch/verdict-brand.typecheck.ts pins each).
 *
 * This census covers what `tsc` cannot see. Over the AST of each runner
 * source, every rule admits known-good forms and counts the rest as a hit:
 *
 * | rule  | admitted                                       | hit                    |
 * | ----- | ---------------------------------------------- | ---------------------- |
 * | CLAIM | a registered site of a claim token (below)     | any other site         |
 * | TYPE  | an `as`, `<T>`, type predicate or overload     | any other type there:  |
 * |       |   whose type is built only from the vocabulary |   an owner type, an    |
 * |       |   (primitives but `any`/`never`, literals,     |   alias of one, a type |
 * |       |   object and tuple shapes, Record/Array/...,   |   parameter, `typeof`, |
 * |       |   listed globals, local types that pass)       |   an unlisted import   |
 * | ANY   | none                                           | the `any` keyword      |
 * | TSDIR | none                                           | a `@ts-` comment       |
 * | DECL  | none                                           | a `declare` statement  |
 * | JSON  | `JSON.stringify` (#6216: a report is read by   | any other `JSON` or    |
 * |       |   the owner's `ReportSink.json`, which checks  |   `globalThis` use,    |
 * |       |   each record against its parser's shape);     |   any other `.json`    |
 * |       |   `sink.json` on a `sink` the file binds only  |   member               |
 * |       |   as a parameter                               |                        |
 * | GLOBAL| a free name in RUNNER_GLOBALS (none decodes    | any other free name:   |
 * |       |   text)                                        |   `Response`, `eval`,  |
 * |       |                                                |   `Function`, `fetch`  |
 * | OBJ   | `Object.getPrototypeOf/prototype/keys/values/  | any other `Object.` or |
 * |       |   entries/fromEntries/hasOwn/freeze/isFrozen`; |   `Reflect.` member    |
 * |       |   `Object.create` under `as <vocab>` or a      |                        |
 * |       |   declarator annotated with one                |                        |
 * | IMP   | a plain named import of an owner module        | a namespace, default,  |
 * |       |                                                |   renamed, dynamic or  |
 * |       |                                                |   re-exported one; an  |
 * |       |                                                |   owner name imported  |
 * |       |                                                |   from another module  |
 * | FIN   | `finishParsedRun({ ... })`, an object literal  | a spread, a binding,   |
 * |       |   whose `statusIsVerdict` is the literal true  |   any other value      |
 * | EXT   | a `.ts` source (a `.js` only as a `.ts` twin)  | any other extension    |
 *
 * Claim tokens: `cleanResult` (the one clean verdict), `EMPTY_REPORT`,
 * `REPORT_LINE` (a report read that holds nothing),
 * `silentWhenClean` (blank output is a clean run) and `statusIsVerdict` (exit
 * 0 is clean whatever was printed). Each use is a judgement about one tool,
 * so each site is registered with its reason; a site the scan no longer
 * finds is stale and reds. Outside the runners, the owner names appear in no
 * module under clients/ but the two owners (OUT).
 *
 * Residuals (stated, not covered): a name imported from a module outside the
 * runners is trusted by its declared type, so a helper elsewhere that returns
 * `any` reaches a parser unseen. Two live helpers decode JSON that way
 * (`parseProjectJsonBytes` in clients/json-cache-read.ts and `parseReportJson`
 * in clients/report-scan.ts), and a YAML decoder would too. No runner reads a
 * report through one: markdownlint-api imports `readProjectJson` for a
 * project's config, and no report. Closing it takes an admit-list of imported
 * names for ~70 modules, which #6250 r1 judged dearer than the gap. The brand
 * is a compile-time fact, so a runtime caller that bypasses `tsc` is
 * unchecked.
 *
 * Accepted residual (#6250 r2, F6): seven spellings still pass with no hit, and
 * each needs deliberate evasion by an author who could as well write a cast.
 * They are `.constructor` chains to `Function` (an arrow's and a String's),
 * `process.getBuiltinModule("vm")`, a computed `["json"]` or `["js" + "on"]`
 * member, a global shadowed by a binding elsewhere in the file (scope is
 * ignored on purpose), and an imported decoder (above). Two rounds of new
 * spellings on this gate is the signal to stop: it admits a short list and
 * refuses the rest, and patching each further spelling is the enumeration that
 * "gates fail closed" forbids. A new spelling is a finding for review, not a
 * rule here.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { TREE_WALK_TIMEOUT_MS } from "../../support/test-timeout-scale.js";
import {
	auditRegistry,
	entriesOf,
	listSourceFiles,
	readWalkedFile,
	relativePosix,
	stableOccurrenceKey,
} from "../../support/sweep-kit.js";
import { STATUS_VERDICT_RUNNERS } from "../../helpers/status-verdict-runners.js";

const REPO = path.resolve(import.meta.dirname, "../../..");
const CLIENTS = path.join(REPO, "clients");
const ROOT = path.join(CLIENTS, "dispatch", "runners");
const OWNERS = new Set([
	path.join(CLIENTS, "dispatch", "types.ts"),
	path.join(ROOT, "utils", "tool-failure.ts"),
]);

/** Names exported by the owners that state or forge a verdict. */
const OWNER_NAMES = new Set([
	"RunnerVerdict",
	"OwnedVerdict",
	"NonEmptyDiagnostics",
	"VerdictFields",
	"cleanResult",
	"findingsResult",
	"withVerdictFields",
	"EMPTY_REPORT",
	"REPORT_LINE",
	"ReportAnswer",
	"ReportReading",
	"ReportParser",
	"readReport",
	"readReportLines",
	"parseToolRun",
	"finishParsedRun",
	"entriesOnly",
	"LaneCheck",
	"OwnedCheck",
	"checkCompleted",
	"checkUnchecked",
	"finishLaneRun",
]);
const CLAIM_IDS = new Set([
	"cleanResult",
	"EMPTY_REPORT",
	"REPORT_LINE",
	"checkCompleted",
]);
const CLAIM_KEYS = new Set(["silentWhenClean", "statusIsVerdict"]);

/** Generic types whose arguments are judged like any other type. */
const GENERICS = new Set([
	"Array",
	"ReadonlyArray",
	"Record",
	"Partial",
	"Readonly",
	"Pick",
	"Omit",
	"Map",
	"ReadonlyMap",
	"Set",
	"ReadonlySet",
]);
/** Global names an assertion may use: none states a verdict. */
const GLOBALS = new Set([
	"Error",
	"NodeJS.ErrnoException",
	"RegExpMatchArray",
	"RegExpExecArray",
]);
/** Structural type kinds: a type is admitted when every leaf under them is. */
const STRUCTURAL = new Set([
	"union_type",
	"intersection_type",
	"array_type",
	"tuple_type",
	"readonly_type",
	"parenthesized_type",
	"object_type",
	"property_signature",
	"index_signature",
	"method_signature",
	"call_signature",
	"optional_type",
	"rest_type",
	"function_type",
	"type_annotation",
	"optional_type_annotation",
	"formal_parameters",
	"required_parameter",
	"optional_parameter",
	"type_arguments",
	"literal_type",
	"template_literal_type",
	"template_type",
	"property_identifier",
	"identifier",
	"string",
	"string_fragment",
	"escape_sequence",
	"number",
	"true",
	"false",
	"null",
	"undefined",
	"unary_expression",
	"comment",
	"extends_type_clause",
	"interface_body",
]);
const OBJECT_MEMBERS = new Set([
	// `create` answers `any`: the OBJ rule asks for its stated type.
	"create",
	"getPrototypeOf",
	"prototype",
	"keys",
	"values",
	"entries",
	"fromEntries",
	"hasOwn",
	"freeze",
	"isFrozen",
]);

export interface Hit {
	/** 0-based line of the offending node. */
	lineIndex: number;
	rule: string;
	why: string;
}

/** The type declarations of one file, judged once each. */
class Vocabulary {
	private readonly declared = new Map<string, SgNode[]>();
	private readonly verdicts = new Map<string, boolean>();

	constructor(root: SgNode) {
		for (const decl of root.findAll({
			rule: {
				any: [
					{ kind: "type_alias_declaration" },
					{ kind: "interface_declaration" },
				],
			},
		})) {
			const name = decl.field("name")?.text();
			if (!name) continue;
			// A generic local type judges a type parameter, which is no vocabulary.
			const parts = decl.field("type_parameters")
				? [decl]
				: [decl.field("value"), decl.field("body")].filter(
						(n): n is SgNode => n !== null,
					);
			const heritage = decl
				.children()
				.filter((c) => c.kind() === "extends_type_clause");
			this.declared.set(name, [...parts, ...heritage]);
		}
	}

	private local(name: string): boolean {
		const known = this.verdicts.get(name);
		if (known !== undefined) return known;
		const parts = this.declared.get(name);
		if (!parts) return false;
		// A cycle (an interface naming itself) judges the rest of its body.
		this.verdicts.set(name, true);
		const ok = parts.every((part) =>
			part.kind() === "type_alias_declaration" ||
			part.kind() === "interface_declaration"
				? false
				: this.admits(part),
		);
		this.verdicts.set(name, ok);
		return ok;
	}

	/**
	 * Whether every node of a type is in the vocabulary. `never` is admitted
	 * only as a parameter type, where it narrows what a call accepts; anywhere
	 * else a `never` value is assignable to every type, a verdict included.
	 */
	admits(node: SgNode, inParameter = false): boolean {
		const kind = String(node.kind());
		if (!node.isNamed()) return true;
		if (kind === "predefined_type")
			return node.text() !== "any" && (node.text() !== "never" || inParameter);
		if (kind === "type_identifier")
			return GLOBALS.has(node.text()) || this.local(node.text());
		if (kind === "nested_type_identifier") return GLOBALS.has(node.text());
		if (kind === "generic_type") {
			const name = node.field("name");
			if (!name || !GENERICS.has(name.text())) return false;
			const args = node.field("type_arguments");
			return args !== null && this.admits(args);
		}
		if (!STRUCTURAL.has(kind)) return false;
		// A signature's return is no parameter position, whatever encloses it.
		const signature =
			kind === "function_type" ||
			kind === "method_signature" ||
			kind === "call_signature";
		return node
			.children()
			.every((c) =>
				this.admits(
					c,
					c.kind() === "formal_parameters" || (inParameter && !signature),
				),
			);
	}
}

/** Peels parentheses; the node a value really is. */
function unparen(node: SgNode | null): SgNode | null {
	let current = node;
	while (current?.kind() === "parenthesized_expression")
		current = current.children().find((c) => c.isNamed()) ?? null;
	return current;
}

/** The type an `as`, `satisfies` or `<T>` names (last named child, or `const`). */
function assertedType(node: SgNode): SgNode | null {
	const named = node.children().filter((c) => c.isNamed());
	if (node.kind() === "type_assertion") return named[0] ?? null;
	return named.length >= 2 ? (named[named.length - 1] ?? null) : null;
}

function isAsConst(node: SgNode): boolean {
	const last = node.children()[node.children().length - 1];
	return node.kind() === "as_expression" && last?.text() === "const";
}

function resolvesToOwner(file: string, specifier: string): boolean {
	if (!specifier.startsWith(".")) return false;
	const target = path
		.resolve(path.dirname(file), specifier)
		.replace(/\.js$/, ".ts");
	return OWNERS.has(target) || OWNERS.has(`${target}.ts`);
}

function importHits(root: SgNode, file: string): Hit[] {
	const hits: Hit[] = [];
	const at = (node: SgNode, why: string) =>
		hits.push({ lineIndex: node.range().start.line, rule: "IMP", why });
	for (const statement of root.findAll({
		rule: { kind: "import_statement" },
	})) {
		const source = statement.field("source");
		const spec = source?.text().slice(1, -1) ?? "";
		const owner = resolvesToOwner(file, spec);
		const clause = statement
			.children()
			.find((c) => c.kind() === "import_clause");
		if (owner) {
			if (clause?.find({ rule: { kind: "namespace_import" } }))
				at(statement, "a namespace import of an owner module");
			if (clause?.children().some((c) => c.kind() === "identifier"))
				at(statement, "a default import of an owner module");
		}
		for (const specifier of statement.findAll({
			rule: { kind: "import_specifier" },
		})) {
			const imported = specifier.field("name")?.text() ?? "";
			const alias = specifier.field("alias")?.text();
			if (owner && alias !== undefined && alias !== imported)
				at(
					specifier,
					`\`${imported}\` imported from an owner under another name`,
				);
			if (!owner && (OWNER_NAMES.has(imported) || OWNER_NAMES.has(alias ?? "")))
				at(
					specifier,
					`\`${imported}\` imported from a module that is not its owner`,
				);
		}
	}
	for (const statement of root.findAll({
		rule: { kind: "export_statement" },
	})) {
		const source = statement.field("source");
		if (source && resolvesToOwner(file, source.text().slice(1, -1)))
			at(statement, "a re-export of an owner module");
		for (const specifier of statement.findAll({
			rule: { kind: "export_specifier" },
		}))
			if (OWNER_NAMES.has(specifier.field("name")?.text() ?? ""))
				at(specifier, "a re-export of an owner name");
	}
	for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
		if (call.field("function")?.kind() !== "import") continue;
		const arg = call
			.field("arguments")
			?.children()
			.find((c) => c.isNamed());
		const literal =
			arg?.kind() === "string" ? arg.text().slice(1, -1) : undefined;
		if (literal === undefined || resolvesToOwner(file, literal))
			at(call, "a dynamic import of an owner module, or of a computed one");
	}
	return hits;
}

/**
 * The globals a runner may name (#6250 F3). None decodes text: `JSON` and
 * `globalThis` are judged by the JSON rule and `Object` by the OBJ rule. Any
 * other free name (`Response`, `eval`, `Function`, `fetch`, `require`,
 * `structuredClone`, ...) is a hit, so a new reader of text past the owner
 * needs an entry here, with a reviewer reading it.
 */
const RUNNER_GLOBALS = new Set([
	"Array",
	"Boolean",
	"Buffer",
	"Date",
	"Error",
	"JSON",
	"Map",
	"Math",
	"NodeJS",
	"Number",
	"Object",
	"Promise",
	"RegExp",
	"Set",
	"String",
	"Symbol",
	"WeakMap",
	"clearInterval",
	"globalThis",
	"parseInt",
	"performance",
	"process",
	"setInterval",
]);

/** How a source binds a name: as a parameter, or in any other way. */
type Binding = "param" | "other";

/**
 * Every name the source binds, by how it binds it. Scope is ignored on
 * purpose: a name bound anywhere counts as bound everywhere, so a local
 * `Response` hides the global one. That only widens what is NOT a free global,
 * and a local value is built from forms the other rules judge.
 */
function bindings(root: SgNode): Map<string, Set<Binding>> {
	const bound = new Map<string, Set<Binding>>();
	const add = (name: string, how: Binding) => {
		const hows = bound.get(name) ?? new Set<Binding>();
		hows.add(how);
		bound.set(name, hows);
	};
	for (const id of root.findAll({
		rule: {
			any: [
				{ kind: "identifier" },
				{ kind: "shorthand_property_identifier_pattern" },
			],
		},
	})) {
		const parent = id.parent();
		if (!parent) continue;
		const kind = String(parent.kind());
		const is = (field: string) => parent.field(field)?.id() === id.id();
		if (id.kind() === "shorthand_property_identifier_pattern")
			add(id.text(), "other");
		else if (
			((kind === "required_parameter" || kind === "optional_parameter") &&
				is("pattern")) ||
			(kind === "arrow_function" && is("parameter"))
		)
			add(id.text(), "param");
		else if (
			is("name") ||
			(kind === "assignment_pattern" && is("left")) ||
			(kind === "pair_pattern" && is("value")) ||
			(kind === "for_in_statement" && is("left")) ||
			[
				"import_specifier",
				"import_clause",
				"namespace_import",
				"array_pattern",
				"rest_pattern",
				"catch_clause",
			].includes(kind)
		)
			add(id.text(), "other");
	}
	return bound;
}

/** The forge hits of one runner source (every rule but CLAIM). */
function forgeHits(root: SgNode, file: string): Hit[] {
	const hits: Hit[] = importHits(root, file);
	const vocab = new Vocabulary(root);
	const at = (node: SgNode, rule: string, why: string) =>
		hits.push({ lineIndex: node.range().start.line, rule, why });

	for (const node of root.findAll({
		rule: {
			any: [
				{ kind: "as_expression" },
				{ kind: "type_assertion" },
				{ kind: "satisfies_expression" },
			],
		},
	})) {
		if (node.kind() === "satisfies_expression" || isAsConst(node)) continue;
		const type = assertedType(node);
		if (!type || !vocab.admits(type))
			at(
				node,
				"TYPE",
				`an assertion to \`${type?.text() ?? "?"}\`, outside the vocabulary`,
			);
	}
	for (const node of root.findAll({ rule: { kind: "type_predicate" } })) {
		const type = node.children().filter((c) => c.isNamed())[1] ?? null;
		if (!type || !vocab.admits(type))
			at(
				node,
				"TYPE",
				`a type predicate to \`${type?.text() ?? "?"}\`, outside the vocabulary`,
			);
	}
	for (const node of root.findAll({ rule: { kind: "function_signature" } }))
		if (
			!node
				.children()
				.every((c) => vocab.admits(c) || c.kind() === "identifier")
		)
			at(
				node,
				"TYPE",
				"an overload signature with a type outside the vocabulary",
			);
	for (const node of root.findAll({ rule: { kind: "predefined_type" } }))
		if (node.text() === "any") at(node, "ANY", "the `any` type");
	for (const node of root.findAll({ rule: { kind: "comment" } }))
		if (/@ts-/.test(node.text()))
			at(node, "TSDIR", "a `@ts-` directive switches the type check off");
	for (const node of root.findAll({ rule: { kind: "ambient_declaration" } }))
		at(node, "DECL", "a `declare` statement states a value no code builds");
	// #6216: a report is read through the owner (`ReportSink.json`), which
	// checks each record against the fields its parser declared. The one
	// admitted use of `JSON` is `JSON.stringify`; every other reference
	// (`JSON.parse`, a computed member, an alias, `JSON` passed or destructured)
	// reads text past the owner and is a hit, as is a reach for `JSON` through
	// the global object.
	for (const id of root.findAll({
		rule: {
			any: [
				{ kind: "identifier", regex: "^(JSON|globalThis)$" },
				{ kind: "property_identifier", regex: "^JSON$" },
			],
		},
	})) {
		const parent = id.parent();
		const stringify =
			id.kind() === "identifier" &&
			id.text() === "JSON" &&
			parent?.kind() === "member_expression" &&
			parent.field("object")?.id() === id.id() &&
			parent.field("property")?.text() === "stringify";
		if (stringify) continue;
		at(
			id,
			"JSON",
			`\`${parent?.text().slice(0, 40) ?? id.text()}\` reads text past the owner; read a report through \`sink.json(text, shape)\``,
		);
	}
	// #6250 F3: a global the runners do not use decodes nothing the owner
	// checks (`new Response(raw).json()`, `eval`, `new Function`, `fetch`,
	// `structuredClone`, `require`), so a free name outside RUNNER_GLOBALS is a
	// hit; and the one admitted `.json` member is the owner's sink, which the
	// file binds only as a parameter.
	const bound = bindings(root);
	for (const id of root.findAll({
		rule: {
			any: [{ kind: "identifier" }, { kind: "shorthand_property_identifier" }],
		},
	}))
		if (!bound.has(id.text()) && !RUNNER_GLOBALS.has(id.text()))
			at(
				id,
				"GLOBAL",
				`\`${id.text()}\` is a global the runners do not use; add it to RUNNER_GLOBALS only if it decodes no text`,
			);
	const sinkIsParameter = [...(bound.get("sink") ?? [])].join() === "param";
	for (const member of root.findAll({ rule: { kind: "member_expression" } })) {
		const property = member.field("property");
		if (
			property?.kind() !== "property_identifier" ||
			property.text() !== "json"
		)
			continue;
		const object = member.field("object");
		if (
			sinkIsParameter &&
			object?.kind() === "identifier" &&
			object.text() === "sink"
		)
			continue;
		at(
			member,
			"JSON",
			`\`${member.text().slice(0, 40)}\` reads text past the owner; the one admitted \`.json\` is a \`sink\` parameter's`,
		);
	}
	for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
		const callee = call.field("function");
		const name = callee?.text().replace(/\s+/g, "");
		if (name !== "Object.create") continue;
		let parent = call.parent();
		while (parent?.kind() === "parenthesized_expression")
			parent = parent.parent();
		const asserted = parent?.kind() === "as_expression" && !isAsConst(parent);
		const annotated =
			parent?.kind() === "variable_declarator" &&
			parent.field("value") !== null &&
			unparen(parent.field("value"))?.id() === call.id() &&
			parent.field("type") !== null;
		if (asserted) continue;
		if (annotated) {
			const type = parent?.field("type");
			if (type && vocab.admits(type)) continue;
		}
		at(
			call,
			"OBJ",
			`\`${name}\` answers \`any\`; state its type with \`as\` or an annotation`,
		);
	}
	for (const member of root.findAll({ rule: { kind: "member_expression" } })) {
		const object = member.field("object")?.text();
		const property = member.field("property")?.text() ?? "";
		if (
			object === "Reflect" ||
			(object === "Object" && !OBJECT_MEMBERS.has(property))
		)
			at(
				member,
				"OBJ",
				`\`${object}.${property}\` can rewrite or mint an object past its type`,
			);
	}
	for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
		const callee = call.field("function");
		if (callee?.kind() !== "identifier" || callee.text() !== "finishParsedRun")
			continue;
		const first = call
			.field("arguments")
			?.children()
			.find((c) => c.isNamed());
		if (first?.kind() !== "object") {
			at(
				call,
				"FIN",
				"finishParsedRun takes an argument that is not an object literal",
			);
			continue;
		}
		if (entriesOf(first).spreads > 0)
			at(call, "FIN", "finishParsedRun takes an object with a spread");
	}
	for (const pair of root.findAll({ rule: { kind: "pair" } })) {
		if (pair.field("key")?.text() !== "statusIsVerdict") continue;
		if (unparen(pair.field("value"))?.kind() !== "true")
			at(pair, "FIN", "statusIsVerdict is not the literal true");
	}
	return hits;
}

/** The claim-token sites of one runner source. */
function claimSites(root: SgNode): Hit[] {
	const sites: Hit[] = [];
	for (const id of root.findAll({ rule: { kind: "identifier" } })) {
		if (!CLAIM_IDS.has(id.text())) continue;
		if (id.parent()?.kind() === "import_specifier") continue;
		sites.push({
			lineIndex: id.range().start.line,
			rule: "CLAIM",
			why: `\`${id.text()}\``,
		});
	}
	for (const key of root.findAll({
		rule: {
			any: [
				{ kind: "property_identifier" },
				{ kind: "shorthand_property_identifier" },
			],
		},
	})) {
		if (!CLAIM_KEYS.has(key.text())) continue;
		const parent = key.parent();
		if (key.kind() === "property_identifier" && parent?.kind() !== "pair")
			continue;
		sites.push({
			lineIndex: key.range().start.line,
			rule: "CLAIM",
			why: `\`${key.text()}\``,
		});
	}
	return sites;
}

/** Whether a source sets `statusIsVerdict: true`. */
function setsStatusVerdict(root: SgNode): boolean {
	return root
		.findAll({ rule: { kind: "pair" } })
		.some(
			(pair) =>
				pair.field("key")?.text() === "statusIsVerdict" &&
				unparen(pair.field("value"))?.kind() === "true",
		);
}

/** Every rule over one runner source, as a planted file at `file` would be judged. */
export function cleanExitHits(
	source: string,
	file = path.join(ROOT, "planted.ts"),
): { hits: Hit[]; claims: Hit[]; statusVerdict: boolean } {
	const root = parse(Lang.TypeScript, source).root();
	return {
		hits: forgeHits(root, file),
		claims: claimSites(root),
		statusVerdict: setsStatusVerdict(root),
	};
}

/**
 * OUT: an owner name in a module under clients/ that is neither owner nor
 * runner. `findingsResult` is admitted: it takes a non-empty list, so it
 * states findings anywhere and never a clean file.
 */
export function outsideHits(source: string): Hit[] {
	const hits: Hit[] = [];
	for (const id of parse(Lang.TypeScript, source)
		.root()
		.findAll({
			rule: { any: [{ kind: "identifier" }, { kind: "type_identifier" }] },
		}))
		if (OWNER_NAMES.has(id.text()) && id.text() !== "findingsResult")
			hits.push({
				lineIndex: id.range().start.line,
				rule: "OUT",
				why: `\`${id.text()}\` outside the owners and the runners`,
			});
	return hits;
}

// ── The registered claim sites ──────────────────────────────────────────────
// Keys are `stableOccurrenceKey`s (`~n` is the nth occurrence of an identical
// line under one symbol). Each reason names the tool's own evidence.

const READ_REPORT =
	"EMPTY_REPORT for a document of the tool's own report shape, checked above it in the parser, that names nothing for this file; any other text answers null, and blank output never reaches the parser (readReport reads it as no report)";
const OTHER_FILES_ONLY =
	"EMPTY_REPORT only after the tool's own record grammar read at least one record, every one about another file (#3295); no record read answers null";
const LINE_GRAMMAR =
	"a line the tool's own grammar names as its report (a summary, a note, a finding about another file); readReportLines refuses the whole output when a finding-shaped line fails the grammar";
const GOLANGCI =
	"a golangci-lint report always carries `Issues`; the key present and null is a clean run, its absence or any value but null or an array answers null (#6205 F35: a non-array throws at `.filter` and the catch answers null)";
const TRIVY =
	"trivy leaves `Results` out when it found nothing and prints `SchemaVersion` either way: the key present is the report, its absence answers null";
const PS_EMPTY =
	"the runner's own PowerShell script prints the literal `[]` when Invoke-ScriptAnalyzer returns nothing (`if ($results.Count -eq 0) { Write-Output '[]' }`); every other text must be a ConvertTo-Json object or array whose items carry string RuleName and Severity, or it answers null (#6205 F19)";
const PS_CLEAN =
	"the runner's tail: no entry read from parsePSAnalyzerOutput (the script's `[]`, through readReport) is the one clean answer, reached after the empty-stdout and unreadable-stdout checks above";
const CARGO_STREAM =
	"cargo prints its JSON message stream on every run, a clean one included (`compiler-artifact`, `build-finished`; fixture rust-clippy/real, clean run): EMPTY_REPORT only after such a line was read and no `compiler-message` named a finding; none answers null (#6205 F11)";
const STATUS =
	"statusIsVerdict: a row of tests/helpers/status-verdict-runners.ts with its fixture or documented contract; the set-equality test below keeps the two in step";
const SILENT =
	"silentWhenClean: the tool prints nothing on a clean run (fixture tests/fixtures/runner-output/<runner>/real.captured.json, `clean`: exit 0, empty stdout and stderr)";
const GO_VET_SILENT =
	"silentWhenClean: `go vet` prints nothing when it finds nothing (documented: it reports only suspicious constructs); no captured fixture";
// The three in-process lanes (#5258): `checkCompleted` is the one claim that a
// lane's check ran to its end on this file; `finishLaneRun` turns no finding
// into a clean verdict only with it, and answers the lane's own unchecked
// verdict (a skip, a fault, a deferred run) otherwise.
const LANE_FACT_RULES =
	"fact-rules: reached only when at least one rule applied to the file's kind (none is a stated `no-files-matched` skip) and every applicable rule's required facts were read (`runRules` counts a missing fact, or a provider whose coverage fact is not `complete`, as unevaluated, which is a `did-not-run` fault)";
const LANE_LSP =
	"lsp: reached only when the touch's primary answered these bytes (`touchPrimaryAnswered`, bound to the current disk, no row past the end of the file): a server that did not answer, a stale-bound answer and a timed-out wait answer the lane's deferred or skipped verdict instead, and an answer whose rows carry no range is a `report-unreadable` fault";
const LANE_TREE_SITTER =
	"tree-sitter: reached only when `runQueriesChecked` parsed the file and ran the batch (`parsed: true`); no parse, a failed match or a thrown run answers the `did-not-run` fault, and no rule for the language or file answers the stated `no-files-matched` skip";
const LANE_ASTGREP =
	"ast-grep-napi: reached only when the catalog holds a rule and none was rejected or threw and no embedded `<script>` body was lost (`unevaluated` empty); otherwise the lane answers the `did-not-run` fault";
const SIBLING =
	"cue vet reported real errors, none in the touched file: a verdict about this file read from a report that WAS parsed (the F1 tradeoff)";
const PARSED_RUN =
	"clean only after the runner read its tool's report above (an unreadable or missing one returned its fault first) and found no finding for this file";

const CLAIMS: Record<string, string> = {
	"clients/dispatch/runners/actionlint.ts#parseActionlintJson:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/biome-check.ts#biomeCheckJsonRunner:d4bf594e":
		READ_REPORT,
	"clients/dispatch/runners/credo.ts#parseCredoJson:a465bcce": READ_REPORT,
	"clients/dispatch/runners/detekt.ts#parseDetektOutput:a465bcce": READ_REPORT,
	"clients/dispatch/runners/eslint.ts#eslintRunner:b3cc09e2": READ_REPORT,
	"clients/dispatch/runners/golangci-lint.ts#parseGolangciJson:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/hadolint.ts#parseHadolintOutput:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/ktlint.ts#parseKtlintOutput:a465bcce": READ_REPORT,
	"clients/dispatch/runners/oxlint.ts#oxlintRunner:a0a86f48": READ_REPORT,
	"clients/dispatch/runners/phpstan.ts#parsePhpstanJson:a465bcce": READ_REPORT,
	"clients/dispatch/runners/pyright.ts#pyrightRunner:a465bcce": READ_REPORT,
	"clients/dispatch/runners/rubocop.ts#parseRubocopJson:a465bcce": READ_REPORT,
	"clients/dispatch/runners/ruff.ts#ruffRunner:a0a86f48": READ_REPORT,
	"clients/dispatch/runners/shellcheck.ts#parseShellcheckOutput:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/sqlfluff.ts#parseSqlfluffOutput:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/stylelint.ts#parseStylelintJson:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/swiftlint.ts#parseSwiftLintOutput:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/terragrunt.ts#parseTerragruntOutput:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/tflint.ts#parseTflintOutput:a465bcce": READ_REPORT,
	"clients/dispatch/runners/trivy-config.ts#parseTrivyConfigOutput:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/vale.ts#parseValeOutput:a465bcce": READ_REPORT,
	"clients/dispatch/runners/psscriptanalyzer.ts#parsePSAnalyzerOutput:a465bcce":
		READ_REPORT,
	"clients/dispatch/runners/go-vet.ts#goVetRunner:a465bcce": OTHER_FILES_ONLY,
	"clients/dispatch/runners/spellcheck.ts#parseTyposOutput:d2a791de":
		OTHER_FILES_ONLY,
	"clients/dispatch/runners/taplo.ts#parseTaploOutput:a465bcce":
		OTHER_FILES_ONLY,
	"clients/dispatch/runners/helm-lint.ts#lintChart:f2a7b250": LINE_GRAMMAR,
	"clients/dispatch/runners/markdownlint.ts#parseMarkdownlintOutput:811fa57d":
		LINE_GRAMMAR,
	"clients/dispatch/runners/markdownlint.ts#parseMarkdownlintOutput:f1c3ca19":
		LINE_GRAMMAR,
	"clients/dispatch/runners/mypy.ts#parseMypyOutput:2ffec87b": LINE_GRAMMAR,
	"clients/dispatch/runners/yamllint.ts#parseYamllintParsable:f1c3ca19":
		LINE_GRAMMAR,
	"clients/dispatch/runners/golangci-lint.ts#parseGolangciJson:a941558f":
		GOLANGCI,
	"clients/dispatch/runners/trivy-config.ts#parseTrivyConfigOutput:abb1a2cc":
		TRIVY,
	"clients/dispatch/runners/psscriptanalyzer.ts#parsePSAnalyzerOutput:3d4fd363":
		PS_EMPTY,
	"clients/dispatch/runners/psscriptanalyzer.ts#psScriptAnalyzerRunner:677076b5":
		PS_CLEAN,
	"clients/dispatch/runners/helm-render.ts#parseRenderedTrivyOutput:25708c4a":
		READ_REPORT,
	"clients/dispatch/runners/rust-clippy.ts#parseClippyOutput:5eab8dc3":
		CARGO_STREAM,
	"clients/dispatch/runners/cpp-check.ts#cppCheckRunner:4075614e": STATUS,
	"clients/dispatch/runners/dart-analyze.ts#dartAnalyzeRunner:4075614e": STATUS,
	"clients/dispatch/runners/detekt.ts#detektRunner:4075614e": STATUS,
	"clients/dispatch/runners/dotnet-build.ts#dotnetBuildRunner:4075614e": STATUS,
	"clients/dispatch/runners/elixir-check.ts#elixirCheckRunner:4075614e": STATUS,
	"clients/dispatch/runners/gleam-check.ts#gleamCheckRunner:4075614e": STATUS,
	"clients/dispatch/runners/javac.ts#javacRunner:4075614e": STATUS,
	"clients/dispatch/runners/php-lint.ts#phpLintRunner:4075614e": STATUS,
	"clients/dispatch/runners/prisma-validate.ts#prismaValidateRunner:4075614e":
		STATUS,
	"clients/dispatch/runners/prisma-validate.ts#prismaValidateRunner:4075614e~2":
		STATUS,
	"clients/dispatch/runners/taplo.ts#taploRunner:4075614e": STATUS,
	"clients/dispatch/runners/zig-check.ts#zigCheckRunner:4075614e": STATUS,
	"clients/dispatch/runners/cue-vet.ts#cueVetRunner:38eb8f9f": SILENT,
	"clients/dispatch/runners/fish-indent.ts#fishIndentRunner:38eb8f9f": SILENT,
	"clients/dispatch/runners/htmlhint.ts#htmlhintRunner:38eb8f9f": SILENT,
	"clients/dispatch/runners/mypy.ts#mypyRunner:62a0819d": SILENT,
	"clients/dispatch/runners/shfmt.ts#shfmtRunner:38eb8f9f": SILENT,
	"clients/dispatch/runners/spellcheck.ts#spellcheckRunner:317fa71b": SILENT,
	"clients/dispatch/runners/terragrunt.ts#terragruntRunner:38eb8f9f": SILENT,
	"clients/dispatch/runners/yamllint.ts#yamllintRunner:62a0819d": SILENT,
	"clients/dispatch/runners/go-vet.ts#goVetRunner:38eb8f9f": GO_VET_SILENT,
	"clients/dispatch/runners/ast-grep-napi.ts#astGrepNapiRunner:1fac9fb5":
		LANE_ASTGREP,
	"clients/dispatch/runners/fact-rules.ts#factRulesRunner:1fac9fb5":
		LANE_FACT_RULES,
	"clients/dispatch/runners/lsp.ts#lspRunner:6d172858": LANE_LSP,
	"clients/dispatch/runners/tree-sitter.ts#treeSitterRunner:1fac9fb5":
		LANE_TREE_SITTER,
	"clients/dispatch/runners/cue-vet.ts#cueVetRunner:e22f70cb": SIBLING,
	"clients/dispatch/runners/helm-render.ts#summarize:677076b5": PARSED_RUN,
	"clients/dispatch/runners/rust-clippy.ts#rustClippyRunner:738fedc5":
		PARSED_RUN,
	"clients/dispatch/runners/spotbugs.ts#verdictOf:677076b5": PARSED_RUN,
};

/** Forge hits a source cannot avoid, each with its reason. */
const EXEMPT: Record<string, string> = {
	"clients/dispatch/runners/biome-check.ts#biomeProcessedNothing:c3ff7f09":
		"JSON: reads only biome's two `summary` file counts to tell a run that read nothing (#6733); it states no finding, any failure says false, and the report itself is read by parseBiomeJson through the owner",
	"clients/dispatch/runners/rust-clippy.ts#compiledFile:c22602df":
		"JSON: reads only the `filenames` of cargo's compiler-artifact lines to find rustc's dep-info (#6733); it states no finding, and a line it cannot read proves nothing was compiled",
	"clients/dispatch/runners/biome-check.ts#biomeCheckJsonRunner:bf71eafa":
		"JSON: a pre-read of biome's `category` strings to ask `biome explain` for each rule's fix tier; any failure yields no categories, and the report itself is read by parseBiomeJson through the owner",
	"clients/dispatch/runners/oxlint.ts#decideOxlintNoFiles:b7a0f681":
		"JSON: the no-files decision admits one exact five-key summary object and refuses every other key, value or shape as unconfirmed (#1998); it states no finding and no clean reading",
	"clients/dispatch/runners/phpstan.ts#anchorPhpstanConfig:5c74fbe2":
		"JSON: `phpstan dump-parameters` output, the project config (excludePaths, ignoreErrors) to anchor; no report, and anything unreadable returns `unapplied`, which withholds the clean verdict",
	"clients/dispatch/runners/tree-sitter.ts#treeSitterRunner:56da3e04":
		"a cached query row cast to TreeSitterQuery (pre-existing): a query record, never a verdict or a reading",
	"clients/dispatch/runners/tree-sitter.ts#treeSitterRunner:614b9d34":
		"a query file's `defect_class` string passed as the finding's label (pre-existing): it sets a label, never a status or a reading",
	"clients/dispatch/runners/tree-sitter.ts#treeSitterRunner:614b9d34~2":
		"the same `defect_class` label cast, counted by the ANY rule",
	"clients/dispatch/runners/utils/runner-helpers.ts#createCwdCachedProbe:79431ad5":
		"an availability probe function given its methods before it is returned (CwdCachedProbe): no verdict or reading passes through it",
};

function keyed(
	relPath: string,
	lines: string[],
	hits: Hit[],
): Array<{ key: string; detail: string }> {
	const seen = new Map<string, number>();
	return hits.map((hit) => {
		const base = stableOccurrenceKey(relPath, lines, hit.lineIndex);
		const ordinal = (seen.get(base) ?? 0) + 1;
		seen.set(base, ordinal);
		return {
			key: ordinal === 1 ? base : `${base}~${ordinal}`,
			detail: `${relPath}:${hit.lineIndex + 1} [${hit.rule}] ${hit.why}`,
		};
	});
}

/** A `.ts` source `tsc` checks (a `.d.ts` declares, it builds nothing). */
function isTypeChecked(file: string): boolean {
	return file.endsWith(".ts") && !file.endsWith(".d.ts");
}

/**
 * EXT: a file under the runners that `tsc` does not check. A `.js` is admitted
 * only as the build's twin of a `.ts`; every other file escapes the brand.
 */
export function escapesTypeCheck(
	file: string,
	exists: (candidate: string) => boolean,
): boolean {
	if (isTypeChecked(file)) return false;
	return !(file.endsWith(".js") && exists(file.replace(/\.js$/, ".ts")));
}

function scan(): {
	forged: Array<{ key: string; detail: string }>;
	claimed: Array<{ key: string; detail: string }>;
	statusVerdictRunners: string[];
	scanned: number;
} {
	const forged: Array<{ key: string; detail: string }> = [];
	const claimed: Array<{ key: string; detail: string }> = [];
	const statusVerdictRunners: string[] = [];
	// Every file under the runners, whatever its extension.
	const all = listSourceFiles(ROOT, {
		skipTests: true,
		extensions: [""],
		skipDeclarations: false,
	});
	const files = all.filter(isTypeChecked);
	for (const file of all) {
		if (escapesTypeCheck(file, fs.existsSync))
			forged.push({
				key: relativePosix(REPO, file),
				detail: `${relativePosix(REPO, file)} [EXT] a runner source \`tsc\` does not check`,
			});
	}
	for (const file of files) {
		if (OWNERS.has(file)) continue;
		const source = readWalkedFile(file);
		if (source === undefined) continue;
		const lines = source.split("\n");
		const relPath = relativePosix(REPO, file);
		const result = cleanExitHits(source, file);
		if (result.statusVerdict)
			statusVerdictRunners.push(path.basename(file, ".ts"));
		forged.push(...keyed(relPath, lines, result.hits));
		claimed.push(...keyed(relPath, lines, result.claims));
	}
	for (const file of listSourceFiles(CLIENTS, { skipTests: true })) {
		if (OWNERS.has(file) || file.startsWith(`${ROOT}${path.sep}`)) continue;
		const source = readWalkedFile(file);
		if (source === undefined) continue;
		if (![...OWNER_NAMES].some((name) => source.includes(name))) continue;
		const relPath = relativePosix(REPO, file);
		forged.push(...keyed(relPath, source.split("\n"), outsideHits(source)));
	}
	return { forged, claimed, statusVerdictRunners, scanned: files.length };
}

describe("a runner never reads an exit-0 run it could not read as clean (#5258)", () => {
	it(
		"admits no forge of a verdict or a reading under clients/dispatch/runners",
		() => {
			const { forged, scanned } = scan();
			const audit = auditRegistry({
				sweepName: "clean-exit census (forge)",
				flagged: forged,
				registered: [],
				exemptions: EXEMPT,
				minFlagged: 0,
				scannedCount: scanned,
				minScanned: 60,
				remediation:
					"build a verdict only through clients/dispatch/types.ts (`cleanResult`, `findingsResult`) and a reading only through `parseToolRun`/`readReport`; read a report's JSON through `sink.json(text, shape)` with the fields its records must carry (#6216), and register a JSON read that is no report in EXEMPT with its reason; never `any`, an owner type or a `@ts-` directive",
			});
			expect(audit.problems).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"registers every claim site with its reason",
		() => {
			const { claimed } = scan();
			const audit = auditRegistry({
				sweepName: "clean-exit census (claims)",
				flagged: claimed,
				registered: [],
				exemptions: CLAIMS,
				minFlagged: 20,
				remediation:
					"a clean claim is a judgement about one tool: add the site to CLAIMS with the fixture or documented contract that shows the tool's clean output, or answer `null` (no report) instead",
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

	// Plants for what `tsc` cannot see. The spellings `tsc` refuses (a literal,
	// a spread copy, every empty list, a hand-built reading) are pinned in
	// tests/clients/dispatch/verdict-brand.typecheck.ts.
	describe("plants (spellings the census author did not design for)", () => {
		const hitsOf = (source: string) => cleanExitHits(source).hits;
		const owner = `import { cleanResult, type RunnerVerdict } from "../types.js";\nimport { finishParsedRun, readReport, EMPTY_REPORT } from "./utils/tool-failure.js";\n`;

		it.each([
			// #6205 F18 P7, P26: Object.assign rewrites a verdict or a reading.
			[
				"P7 Object.assign over a verdict",
				`${owner}export const r = Object.assign(cleanResult(), { diagnostics: d });`,
			],
			[
				"P26 Object.assign over a reading",
				`${owner}export function go(run) { Object.assign(run, { report: x }); }`,
			],
			[
				"Reflect.set",
				`export function go(v) { Reflect.set(v, "status", "succeeded"); }`,
			],
			["Object.create", `export const v = Object.create(null);`],
			[
				"Object.setPrototypeOf",
				`export const v = Object.setPrototypeOf(x, y);`,
			],
			// The cast `tsc` admits once it widens through `unknown`.
			[
				"a double cast to the verdict",
				`${owner}export const r = ({ status: "succeeded", diagnostics: [], semantic: "none" }) as unknown as RunnerVerdict;`,
			],
			[
				"a cast to a local alias of the verdict",
				`${owner}type V = RunnerVerdict;\nexport const r = x as unknown as V;`,
			],
			[
				"a cast to a local shape holding the verdict",
				`${owner}interface W { v: RunnerVerdict }\nexport const r = (x as unknown as W).v;`,
			],
			["a cast to any", `export const r = x as any;`],
			["a cast to never", `export const r = x as never;`],
			[
				"a cast whose method returns never",
				`export const r = (x as unknown as { v(): never }).v();`,
			],
			["an angle-bracket cast", `export const r = <any>x;`],
			[
				"a cast to a type parameter",
				`export function f<D>(x: unknown) { return x as D; }`,
			],
			["a cast through typeof", `export const r = x as typeof y;`],
			[
				"a cast to an unlisted import",
				`import type { Foo } from "./elsewhere.js";\nexport const r = x as unknown as Foo;`,
			],
			["an any annotation", `export function f(data: any) { return data; }`],
			[
				"a type predicate to the verdict",
				`${owner}export function isV(x: unknown): x is RunnerVerdict { return true; }`,
			],
			[
				"an overload that promises the verdict",
				`${owner}export function f(): RunnerVerdict;\nexport function f() { return { status: "succeeded" }; }`,
			],
			["a declare statement", `declare function forge(): unknown;`],
			[
				"a ts-ignore directive",
				`export function f() {\n// @ts-ignore\nreturn 1;\n}`,
			],
			[
				"a ts-expect-error directive",
				`export function f() {\n/* @ts-expect-error */\nreturn 1;\n}`,
			],
			// #6205 F18 P24: `JSON.parse` answers `any`, so its value passes any
			// parser signature unseen.
			[
				"P24 JSON.parse returned bare",
				`export function p(raw: string) { return JSON.parse(raw); }`,
			],
			[
				"JSON.parse read through a field",
				`export function p(raw: string) { return JSON.parse(raw).issues; }`,
			],
			[
				"JSON.parse bound with no annotation",
				`export function p(raw: string) { const output = JSON.parse(raw); return output; }`,
			],
			[
				"JSON.parse under an any annotation",
				`export function p(raw: string) { const o: any = JSON.parse(raw); return o; }`,
			],
			// #6216: a report parsed past the owner states fields nobody checked.
			// sqlfluff `[{filepath, error}]` cast to its shape read as clean.
			[
				"JSON.parse cast to unknown",
				`export const p = (raw: string) => JSON.parse(raw) as unknown;`,
			],
			[
				"JSON.parse cast to a local tool shape",
				`interface R { files: unknown[] }\nexport const p = (raw: string) => JSON.parse(raw) as R;`,
			],
			[
				"JSON.parse under a vocabulary annotation",
				`interface R { files: unknown[] }\nexport function p(raw: string) { const o: R = JSON.parse(raw); return o; }`,
			],
			[
				"a computed JSON member",
				`export const p = (raw: string) => JSON["parse"](raw) as unknown;`,
			],
			[
				"JSON bound to another name",
				`const codec = JSON;\nexport const p = (raw: string) => codec.parse(raw) as unknown;`,
			],
			[
				"parse destructured from JSON",
				`const { parse } = JSON;\nexport const p = (raw: string) => parse(raw) as unknown;`,
			],
			[
				"JSON reached through the global object",
				`export const p = (raw: string) => globalThis.JSON.parse(raw) as unknown;`,
			],
			[
				"the global object indexed by name",
				`export const p = (raw: string) => globalThis["JSO" + "N"].parse(raw) as unknown;`,
			],
			[
				"JSON passed to a helper",
				`import { read } from "./elsewhere.js";\nexport const p = () => read(JSON);`,
			],
			// Imports: the census reads an owner name only through a plain import.
			[
				"a namespace import of an owner",
				`import * as tf from "./utils/tool-failure.js";\nexport const r = tf.finishParsedRun({ tool: "x" });`,
			],
			[
				"a renamed owner import",
				`import { cleanResult as ok } from "../types.js";\nexport const r = ok();`,
			],
			[
				"an owner name from another module",
				`import { cleanResult } from "./elsewhere.js";\nexport const r = cleanResult();`,
			],
			[
				"a dynamic import of an owner",
				`export async function f() { return (await import("../types.js")).cleanResult(); }`,
			],
			[
				"a computed dynamic import",
				`export async function f(m: string) { return import(m); }`,
			],
			["a re-export of an owner", `export { cleanResult } from "../types.js";`],
			// FIN: the census reads `statusIsVerdict` only as a literal.
			[
				"finishParsedRun on a binding",
				`${owner}export const r = (x) => finishParsedRun(x);`,
			],
			[
				"finishParsedRun on a spread",
				`${owner}export const r = (x) => finishParsedRun({ ...x });`,
			],
			[
				"statusIsVerdict set to a variable",
				`${owner}export const r = (x) => finishParsedRun({ tool: "x", ctx: x, result: x, diagnostics: [], statusIsVerdict: flag });`,
			],
		])("refuses %s", (_name, source) => {
			expect(hitsOf(source).length).toBeGreaterThan(0);
		});

		// #6250 r1 F3: the JSON rule once refused `JSON` and `globalThis` only, so
		// a report read past the owner by `new Response(raw).json()`, `eval` or
		// `new Function` raised no hit. The census now admits one reader, the
		// owner's `sink.json`, and one list of globals; any other global, and
		// any other `.json` member, is a hit.
		it.each([
			[
				"Response(...).json()",
				`export const p = async (raw: string) => (await new Response(raw).json()) as { files: unknown[] };`,
				["GLOBAL", "JSON"],
			],
			[
				"Response bound to another name",
				`const R = Response;\nexport const p = (raw: string) => new R(raw);`,
				["GLOBAL"],
			],
			[
				"eval",
				`export const p = (raw: string) => eval("(" + raw + ")");`,
				["GLOBAL"],
			],
			[
				"an indirect eval",
				`export const p = (raw: string) => (0, eval)(raw);`,
				["GLOBAL"],
			],
			[
				"new Function",
				`export const p = (raw: string) => new Function("return " + raw)();`,
				["GLOBAL"],
			],
			[
				"Function called",
				`export const p = (raw: string) => Function("return " + raw)();`,
				["GLOBAL"],
			],
			[
				"eval reached through a shorthand property",
				`export const p = (raw: string) => { const o = { eval }; return o.eval(raw); };`,
				["GLOBAL"],
			],
			["fetch", `export const p = (u: string) => fetch(u);`, ["GLOBAL"]],
			[
				"structuredClone",
				`export const p = (x: unknown) => structuredClone(x);`,
				["GLOBAL"],
			],
			[
				"require",
				`export const p = () => require("./report.json");`,
				["GLOBAL"],
			],
			[
				"an imported object's json()",
				`import { res } from "./elsewhere.js";\nexport const p = () => res.json();`,
				["JSON"],
			],
			[
				"a json member on an object literal",
				`export const p = (raw: string) => ({ json: (t: string) => t }).json(raw);`,
				["JSON"],
			],
			[
				"sink.json on a sink that is no parameter",
				`import { make } from "./elsewhere.js";\nconst sink = make();\nexport const p = (raw: string) => sink.json(raw, {});`,
				["JSON"],
			],
			[
				"sink.json where sink is also rebound",
				`export function p(raw: string, sink: unknown) {\n\tconst { sink: other } = { sink };\n\tconst sink2 = other;\n\treturn sink.json(raw, {});\n}\nexport const { sink } = { sink: 1 };`,
				["JSON"],
			],
			[
				"json on another object named like the sink",
				`export function p(raw: string, tool: { sink: { json(t: string): unknown } }) { return tool.sink.json(raw); }`,
				["JSON"],
			],
		])("refuses %s, as the named rules", (_name, source, rules) => {
			expect([...new Set(hitsOf(source).map((h) => h.rule))].sort()).toEqual(
				[...rules].sort(),
			);
		});

		// A file holding a real `sink` parameter still refuses every other
		// object's `.json`: the one admitted reader is the sink's own.
		it("refuses another object's json() beside a sink parameter, and only that one", () => {
			const source = `import { res } from "./elsewhere.js";\nexport function p(raw: string, sink: { json(t: string, s: string): unknown }) {\n\treturn [sink.json(raw, "text"), res.json()];\n}`;
			expect(hitsOf(source).map((h) => [h.rule, h.lineIndex])).toEqual([
				["JSON", 2],
			]);
		});

		it.each([
			[
				"sink.json on a ReportSink parameter",
				`import type { ReportSink } from "./utils/tool-failure.js";\nexport function p(raw: string, sink: ReportSink) { return sink.json(raw, "text"); }`,
			],
			[
				"sink.json on an untyped arrow parameter",
				`${owner}export const r = (raw: string) => readReport(raw, (out, sink) => (sink.json(out, "text") ? EMPTY_REPORT : null));`,
			],
			[
				"the globals a runner uses today",
				`export const p = (a: unknown[]) => [Array.isArray(a), new Map(), new Set(), Number(a), String(a), Boolean(a), Math.max(1), Date.now(), parseInt("1"), new RegExp("x"), process.platform, Buffer.from("x"), Symbol("x"), new WeakMap(), Promise.resolve(), performance.now(), new Error("x")];`,
			],
			[
				"a local that shadows no global",
				`export function p(raw: string) { const parts = raw.split("\\n"); return parts.map((line) => line.trim()); }`,
			],
		])("admits %s", (_name, source) => {
			expect(hitsOf(source)).toEqual([]);
		});

		it.each([
			[
				"a namespace import from a real path",
				path.join(ROOT, "x.ts"),
				`import * as tf from "./utils/tool-failure.js";`,
			],
			[
				"a default import of types",
				path.join(ROOT, "x.ts"),
				`import types from "../types.js";`,
			],
			[
				"a nested-dir owner import, renamed",
				path.join(ROOT, "utils", "x.ts"),
				`import { readReport as r } from "./tool-failure.js";`,
			],
		])("resolves the owner by path: refuses %s", (_name, file, source) => {
			expect(cleanExitHits(source, file).hits.length).toBeGreaterThan(0);
		});

		it.each([
			[
				"the cleanResult call",
				`${owner}export const r = cleanResult();`,
				"cleanResult",
			],
			[
				"an EMPTY_REPORT answer",
				`${owner}export const p = () => EMPTY_REPORT;`,
				"EMPTY_REPORT",
			],
			[
				"a silentWhenClean option",
				`${owner}export const r = readReport(o, p, { silentWhenClean: true });`,
				"silentWhenClean",
			],
			[
				"a statusIsVerdict flag",
				`${owner}export const r = (x) => finishParsedRun({ tool: "x", ctx: x, result: x, diagnostics: [], statusIsVerdict: true });`,
				"statusIsVerdict",
			],
		])("finds %s as a claim site to register", (_name, source, token) => {
			expect(cleanExitHits(source).claims.map((c) => c.why)).toContain(
				`\`${token}\``,
			);
		});

		it.each([
			["a cast to unknown", `export const r = (x: unknown) => x as unknown;`],
			[
				"a cast to a record",
				`export const r = (x: unknown) => x as Record<string, unknown>;`,
			],
			[
				"a cast to a tool shape",
				`export const r = (x: unknown) => x as { Results?: unknown; n: 1 | 2 }[];`,
			],
			[
				"a cast to a local tool interface",
				`interface Item { RuleName: string; extra?: Array<{ a: number }> }\nexport const r = (x: unknown) => x as Item[];`,
			],
			["as const", `export const r = ["a"] as const;`],
			[
				"an errno cast",
				`export const r = (e: unknown) => e as NodeJS.ErrnoException;`,
			],
			[
				"never as a parameter type",
				`export const r = (x: unknown) => x as { findAll(config: never): unknown[] };`,
			],
			[
				"a satisfies check",
				`export const r = (x: unknown) => x satisfies unknown;`,
			],
			["JSON.stringify", `export const t = (x: unknown) => JSON.stringify(x);`],
			[
				"Object.create cast to unknown",
				`export const o = Object.create(null) as unknown;`,
			],
			["Object.keys", `export const k = (x: object) => Object.keys(x);`],
			[
				"plain owner imports and a finishParsedRun literal",
				`${owner}export const r = (x) => finishParsedRun({ tool: "x", ctx: x, result: x, diagnostics: [], statusIsVerdict: true });`,
			],
		])("admits %s", (_name, source) => {
			expect(hitsOf(source)).toEqual([]);
		});

		it.each([
			["a .mjs runner", "x/runner.mjs", false],
			["a .js file with no .ts twin", "x/runner.js", false],
			["a .d.ts declaration", "x/runner.d.ts", false],
			["a .tsx runner", "x/runner.tsx", false],
			["a .js twin of a .ts", "x/runner.js", true],
		])("judges %s by whether tsc checks it", (_name, file, twin) => {
			expect(escapesTypeCheck(file, () => twin)).toBe(!twin);
		});
		it("admits a .ts source", () => {
			expect(escapesTypeCheck("x/runner.ts", () => false)).toBe(false);
		});

		it("finds an owner name outside the owners and the runners", () => {
			expect(
				outsideHits(
					`import type { RunnerVerdict } from "./dispatch/types.js";\nexport const v = x as unknown as RunnerVerdict;`,
				).length,
			).toBeGreaterThan(0);
			expect(outsideHits(`export const v = 1;`)).toEqual([]);
		});
	});
});
