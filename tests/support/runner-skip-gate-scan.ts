/**
 * Detector behind the skip-gate half of
 * `tests/config/runner-config-presence-census.test.ts` (#5830): which dispatch
 * runner modules can skip a file for a reason `effective_config` has to ask,
 * so that each one declares the predicate the report asks.
 *
 * Fail closed (AGENTS.md shapes 34 and 69). A skip reason reaches a
 * `RunnerResult` only through its `skipReason` property, set by `skipped()`
 * (`clients/dispatch/types.ts`) or by an object that names the key. The scan
 * judges every node through which a module could name that property, reach
 * `skipped`, or load another module, and admits only the forms listed below.
 * Every other form is UNRESOLVED and requires `policySkip`. It lists no bad
 * spellings: a loader under a new name is a free name, a write through a new
 * operator is a computed member outside a read role, and a key spelled with
 * escapes cooks to `skipReason`. It reads the AST, never raw text, so a
 * comment naming a reason is not a hit.
 *
 * Nodes judged: every reference to a name the module does not declare; every
 * module specifier; every token or cooked string whose value is `skipReason`,
 * and the `skipped` helper's binding; every computed name.
 *
 * ADMITTED (the whole list; a production user in brackets):
 *
 * | A1  | `import { skipped } from "<.../types.js>"`, unaliased [oxlint.ts]       |
 * | A2  | `skipped("<literal>")`, the A1 binding as direct callee; a gate         |
 * |     |   literal is read as that gate [detekt.ts `skipped("not-configured")`]  |
 * | A3  | `skipReason: "<literal>"` as an object-literal key, bare or quoted,     |
 * |     |   under `as const` / `satisfies` / parentheses [oxlint.ts, lsp.ts]      |
 * | A4  | an identifier `skipped` the module declares and does not import         |
 * |     |   [go-vet.ts, prisma-validate.ts, rust-clippy.ts,                      |
 * |     |   utils/tool-failure.ts]                                                |
 * | A5  | `x.skipped`, a `skipped:` key: another record's field [tool-failure.ts] |
 * | A6  | a free name in {@link GLOBALS}, any use [JSON in 27 runners]            |
 * | A7  | `Object.<m>` / `process.<m>` for a member in {@link GLOBAL_MEMBERS}     |
 * |     |   [detekt.ts, oxlint.ts, elixir-check.ts, pyright.ts]                   |
 * | A8  | `import.meta.url` [utils/markdownlint-api.ts]                           |
 * | A9  | a static import, re-export or literal `import("...")` of a relative     |
 * |     |   module other than `types`, or of a module in {@link ADMITTED_BARE}    |
 * |     |   [every runner; `import()` in utils/runner-helpers.ts]                 |
 * |     |   (`import("x").T` in a type annotation names a type: lsp.ts)           |
 * | A10 | `x[expr]` in a role in {@link READ_ROLES} [ast-grep-napi.ts,           |
 * |     |   cpp-check.ts, helm-render.ts, elixir-check.ts]                        |
 * | A11 | an object spread `{ ...x }`: it copies properties set where `x` was     |
 * |     |   built, and that site is judged (this module, or the runners/ module   |
 * |     |   that built it) [lsp.ts]                                               |
 * | A12 | a static member or key name other than `skipReason` [every runner]      |
 *
 * Unresolved labels name the form, so a census row mutes one form while the
 * module's gate reasons still need their predicate.
 *
 * Residuals (admitted forms that are too broad):
 * - A9: a relative module outside `clients/dispatch/runners/` is not read; a
 *   skip result it builds, or a loader it wraps, reaches the runner unseen.
 * - A6: `JSON.parse` of a string assembled from pieces can carry a
 *   `skipReason` key that no literal spells.
 * - A12: a static member chain reaches the Function constructor
 *   (`x.constructor.constructor("...")`) without naming it.
 * - Declarations are collected without scopes: a binding named `require`
 *   anywhere admits a bare `require` reference elsewhere in the module.
 */
import { Lang, parse } from "@ast-grep/napi";

type SgNode = ReturnType<ReturnType<typeof parse>["root"]>;

/** Skip reason -> the `RunnerDefinition` predicate `effective_config` asks for it. */
export const GATE_PREDICATE = {
	"not-preferred": "policySkip",
	"configured-non-biome-linter": "policySkip",
	"not-enabled": "policySkip",
	"not-configured": "requiresConfig",
} as const;

export type GatePredicate =
	(typeof GATE_PREDICATE)[keyof typeof GATE_PREDICATE];

export interface SkipGateScan {
	/** The gate reasons the module spells, sorted. */
	readonly reasons: readonly string[];
	/** The forms the scan does not admit, one label per form, sorted. */
	readonly unresolved: readonly string[];
}

/** The module that exports `skipped`: `../types.js` from a runner, `./types.js` beside it. */
const TYPES_MODULE = /(?:^|\/)types(?:\.js)?$/;

/** A6: globals a runner may name in any use; none loads a module or writes a property by a runtime name. */
const GLOBALS = new Set([
	"Array",
	"Boolean",
	"Buffer",
	"Date",
	"Error",
	"JSON",
	"Map",
	"Math",
	"Number",
	"Promise",
	"RegExp",
	"Set",
	"String",
	"Symbol",
	"WeakMap",
	"clearInterval",
	"parseInt",
	"performance",
	"setInterval",
]);

/** A7: globals admitted only through these static members. */
const GLOBAL_MEMBERS: Readonly<Record<string, ReadonlySet<string>>> = {
	Object: new Set([
		"create",
		"entries",
		"getPrototypeOf",
		"hasOwn",
		"keys",
		"prototype",
	]),
	process: new Set(["cwd", "env", "execPath", "pid", "platform"]),
};

/** A9: bare module specifiers a runner may import. */
const ADMITTED_BARE = new Set([
	"node:crypto",
	"node:fs",
	"node:fs/promises",
	"node:path",
]);

/**
 * A10: the roles, `<parent kind>.<field>`, in which a computed member is a
 * read. Any other role, every assignment and pattern form included, is
 * unresolved: an index the scan cannot read may spell `skipReason`.
 */
const READ_ROLES = new Set([
	"arguments",
	"binary_expression.left",
	"binary_expression.right",
	"member_expression.object",
	"variable_declarator.value",
]);

/** Where `import("x")` names a type (`let s: import("x").T`) and loads nothing. */
const TYPE_POSITIONS = [
	{ kind: "type_annotation" },
	{ kind: "type_alias_declaration" },
];

const WRAPPERS = new Set<string>([
	"as_expression",
	"satisfies_expression",
	"parenthesized_expression",
	"non_null_expression",
]);

/** Pattern kinds a declared name can sit under. */
const PATTERNS = new Set<string>([
	"object_pattern",
	"array_pattern",
	"pair_pattern",
	"rest_pattern",
	"assignment_pattern",
	"object_assignment_pattern",
]);

/** The expression under `as const`, `satisfies` and parentheses. */
function unwrap(node: SgNode): SgNode {
	let current = node;
	while (WRAPPERS.has(String(current.kind()))) {
		const inner = current.child(
			current.kind() === "parenthesized_expression" ? 1 : 0,
		);
		if (!inner) break;
		current = inner;
	}
	return current;
}

/** The value one escape sequence stands for (ECMAScript string semantics). */
function cookEscape(sequence: string): string {
	const body = sequence.slice(1);
	const hex = /^x([0-9a-f]{2})$|^u([0-9a-f]{4})$|^u\{([0-9a-f]+)\}$/i.exec(
		body,
	);
	if (hex) {
		return String.fromCodePoint(
			Number.parseInt(hex[1] ?? hex[2] ?? hex[3] ?? "0", 16),
		);
	}
	const named: Readonly<Record<string, string>> = {
		n: "\n",
		t: "\t",
		r: "\r",
		b: "\b",
		f: "\f",
		v: "\v",
		"0": "\0",
	};
	if (Object.hasOwn(named, body)) return named[body] ?? "";
	if (/^(?:\r\n|[\n\r\u2028\u2029])$/.test(body)) return "";
	return body;
}

/**
 * The runtime value of a string or template literal, escapes cooked; a
 * substitution reads as NUL and makes `literal` false.
 */
function cooked(node: SgNode): { value: string; literal: boolean } {
	let value = "";
	let literal = true;
	for (const child of node.children()) {
		const kind = child.kind();
		if (kind === "string_fragment") value += child.text();
		else if (kind === "escape_sequence") value += cookEscape(child.text());
		else if (kind === "template_substitution") {
			value += "\0";
			literal = false;
		}
	}
	return { value, literal };
}

/** The value of a string, or of a template without substitutions, under wrappers. */
function stringValue(rawNode: SgNode | null | undefined): string | undefined {
	if (!rawNode) return undefined;
	const node = unwrap(rawNode);
	const kind = node.kind();
	if (kind !== "string" && kind !== "template_string") return undefined;
	const { value, literal } = cooked(node);
	return literal ? value : undefined;
}

const isLiteral = (node: SgNode | null | undefined): boolean =>
	stringValue(node) !== undefined ||
	(node !== null && node !== undefined && unwrap(node).kind() === "number");

const fieldIs = (parent: SgNode, field: string, node: SgNode): boolean =>
	parent.field(field)?.id() === node.id();

/** Whether a pattern node sits in a declaration, not a destructuring assignment. */
function patternDeclares(node: SgNode): boolean {
	let current = node;
	let parent = current.parent();
	while (parent && PATTERNS.has(String(parent.kind()))) {
		current = parent;
		parent = current.parent();
	}
	if (!parent) return false;
	switch (parent.kind()) {
		case "variable_declarator":
			return fieldIs(parent, "name", current);
		case "required_parameter":
		case "optional_parameter":
			return fieldIs(parent, "pattern", current);
		case "catch_clause":
			return fieldIs(parent, "parameter", current);
		case "for_in_statement":
			return fieldIs(parent, "left", current) && !!parent.field("kind");
		default:
			return false;
	}
}

/** Whether an identifier is the name a declaration binds. */
function isBinding(node: SgNode): boolean {
	const parent = node.parent();
	if (!parent) return false;
	switch (parent.kind()) {
		case "variable_declarator":
			// `declare const require: ...` describes a global; it binds nothing.
			return (
				fieldIs(parent, "name", node) &&
				!node.inside({ rule: { kind: "ambient_declaration" } })
			);
		case "function_declaration":
		case "function_expression":
		case "generator_function_declaration":
		case "generator_function":
		case "class_declaration":
		case "class":
		case "enum_declaration":
			return fieldIs(parent, "name", node);
		case "arrow_function":
			return fieldIs(parent, "parameter", node);
		case "import_specifier":
			return parent.field("alias")
				? fieldIs(parent, "alias", node)
				: fieldIs(parent, "name", node);
		case "namespace_import":
		case "import_clause":
		case "import_require_clause":
			return true;
		default:
			return patternDeclares(node);
	}
}

/** Every name the module declares, scope-blind. */
function declaredNames(root: SgNode): Set<string> {
	const names = new Set<string>();
	for (const node of root.findAll({
		rule: {
			any: [
				{ kind: "identifier" },
				{ kind: "type_identifier" },
				{ kind: "shorthand_property_identifier_pattern" },
			],
		},
	})) {
		if (isBinding(node)) names.add(node.text());
	}
	return names;
}

/** Whether an identifier is a name that reads no value. */
function isNotReference(node: SgNode): boolean {
	const parent = node.parent();
	if (!parent) return true;
	const kind = parent.kind();
	if (
		kind === "import_specifier" ||
		kind === "namespace_import" ||
		kind === "import_clause" ||
		kind === "import_require_clause" ||
		kind === "nested_type_identifier" ||
		kind === "type_query"
	) {
		return true;
	}
	if (kind === "export_specifier") {
		// `export { a as b }`: `b` is a name; under `from`, so is `a`.
		const statement = parent.parent()?.parent();
		return !!statement?.field("source") || fieldIs(parent, "alias", node);
	}
	return false;
}

/** The role of `node` under its parent: `<parent kind>.<field>`, or the bare kind. */
function roleOf(node: SgNode): string {
	const parent = node.parent();
	if (!parent) return "program";
	for (const field of [
		"left",
		"right",
		"object",
		"function",
		"value",
		"name",
		"argument",
		"body",
		"condition",
		"index",
	]) {
		if (fieldIs(parent, field, node)) return `${parent.kind()}.${field}`;
	}
	return String(parent.kind());
}

/** The reasons a runner module spells and the forms the scan does not admit. */
export function skipGateScan(source: string): SkipGateScan {
	const reasons = new Set<string>();
	const unresolved = new Set<string>();
	const root = parse(Lang.TypeScript, source).root();
	const declared = declaredNames(root);

	/** A9 for one specifier, static or `import()`. */
	const judgeSpecifier = (specifier: string): void => {
		if (!specifier.startsWith(".") && !ADMITTED_BARE.has(specifier)) {
			unresolved.add(`import of unadmitted module \`${specifier}\``);
		}
	};

	// Specifiers (A1, A9), and whether `skipped` is the types helper here.
	let importsSkipped = false;
	for (const statement of root.findAll({
		rule: {
			any: [{ kind: "import_statement" }, { kind: "export_statement" }],
		},
	})) {
		const isImport = statement.kind() === "import_statement";
		if (/^(?:import|export)\s+type\b/.test(statement.text())) continue;
		const sourceNode = statement.field("source");
		if (!sourceNode) {
			if (isImport) unresolved.add("`import = require`");
			continue;
		}
		const specifier = stringValue(sourceNode) ?? "";
		judgeSpecifier(specifier);
		const fromTypes = TYPES_MODULE.test(specifier);
		if (fromTypes && isImport) {
			const clause = statement.find({ rule: { kind: "import_clause" } });
			const hasDefault = clause
				?.children()
				.some((child) => child.kind() === "identifier");
			if (
				hasDefault ||
				statement.find({ rule: { kind: "namespace_import" } })
			) {
				unresolved.add("`types` imported as a whole module");
			}
		}
		if (
			fromTypes &&
			!isImport &&
			!statement.find({ rule: { kind: "export_clause" } })
		) {
			unresolved.add("`types` re-exported whole");
		}
		for (const spec of statement.findAll({
			rule: {
				any: [{ kind: "import_specifier" }, { kind: "export_specifier" }],
			},
		})) {
			const name = spec.field("name")?.text();
			const alias = spec.field("alias")?.text();
			if (name !== "skipped" && alias !== "skipped") continue;
			if (fromTypes && isImport && name === "skipped" && !alias) {
				importsSkipped = true;
			} else if (!isImport) {
				unresolved.add("`skipped` re-exported");
			} else {
				unresolved.add(
					"`skipped` imported under another name or from another module",
				);
			}
		}
	}

	/** A3: `skipReason` only as an object-literal key beside a literal value. */
	const judgeSkipReasonName = (node: SgNode): void => {
		const parent = node.parent();
		const isKey =
			parent?.kind() === "pair" &&
			fieldIs(parent, "key", node) &&
			parent.parent()?.kind() === "object" &&
			(node.kind() === "property_identifier"
				? node.text() === "skipReason"
				: stringValue(node) === "skipReason");
		if (!isKey || !parent) {
			unresolved.add("`skipReason` named outside an object-literal key");
		} else if (!isLiteral(parent.field("value"))) {
			unresolved.add("`skipReason` set to a value that is not a literal");
		}
	};

	/** A2/A4/A6/A7 for one name reference. */
	const judgeReference = (node: SgNode): void => {
		if (isNotReference(node)) return;
		const name = node.text();
		if (name === "skipReason") {
			judgeSkipReasonName(node);
			return;
		}
		if (name === "skipped" && importsSkipped) {
			const parent = node.parent();
			const isCallee =
				node.kind() === "identifier" &&
				parent?.kind() === "call_expression" &&
				fieldIs(parent, "function", node);
			if (!isCallee || !parent) {
				unresolved.add("`skipped` used other than as a direct callee");
			} else if (
				stringValue(parent.field("arguments")?.child(1)) === undefined
			) {
				unresolved.add("`skipped(...)` with a reason that is not a literal");
			}
			return;
		}
		if (isBinding(node) || declared.has(name) || GLOBALS.has(name)) return;
		const members = GLOBAL_MEMBERS[name];
		if (!members) {
			unresolved.add(`free name \`${name}\``);
			return;
		}
		const parent = node.parent();
		const property = parent?.field("property");
		const isMember =
			node.kind() === "identifier" &&
			parent?.kind() === "member_expression" &&
			fieldIs(parent, "object", node) &&
			property?.kind() === "property_identifier";
		if (!isMember || !property) {
			unresolved.add(`\`${name}\` used other than by a member`);
		} else if (!members.has(property.text())) {
			unresolved.add(`\`${name}.${property.text()}\``);
		}
	};

	for (const node of root.findAll({
		rule: {
			any: [
				{ kind: "identifier" },
				{ kind: "shorthand_property_identifier" },
				{ kind: "property_identifier", regex: "^skipReason$" },
				{
					kind: "shorthand_property_identifier_pattern",
					regex: "^skipReason$",
				},
				{ kind: "string" },
				{ kind: "template_string" },
				{ kind: "call_expression" },
				{ kind: "meta_property" },
				{ kind: "computed_property_name" },
				{ kind: "subscript_expression" },
			],
		},
	})) {
		const kind = node.kind();
		if (kind === "identifier" || kind === "shorthand_property_identifier") {
			judgeReference(node);
		} else if (
			kind === "property_identifier" ||
			kind === "shorthand_property_identifier_pattern"
		) {
			judgeSkipReasonName(node);
		} else if (kind === "string" || kind === "template_string") {
			const { value, literal } = cooked(node);
			if (literal && Object.hasOwn(GATE_PREDICATE, value)) reasons.add(value);
			if (value.includes("skipReason")) judgeSkipReasonName(node);
		} else if (kind === "call_expression") {
			if (node.field("function")?.kind() !== "import") continue;
			// `let s: import("x").T` names a type and loads nothing.
			if (node.inside({ rule: { any: TYPE_POSITIONS } })) continue;
			const specifier = stringValue(node.field("arguments")?.child(1));
			if (specifier === undefined) {
				unresolved.add("`import()` of a specifier that is not a literal");
			} else if (TYPES_MODULE.test(specifier)) {
				unresolved.add("`types` loaded by `import()`");
			} else {
				judgeSpecifier(specifier);
			}
		} else if (kind === "meta_property") {
			const parent = node.parent();
			const isUrl =
				parent?.kind() === "member_expression" &&
				fieldIs(parent, "object", node) &&
				parent.field("property")?.text() === "url";
			if (!isUrl) unresolved.add("`import.meta` other than `import.meta.url`");
		} else if (kind === "computed_property_name") {
			if (!isLiteral(node.child(1))) unresolved.add("a computed key");
		} else if (kind === "subscript_expression") {
			if (isLiteral(node.field("index"))) continue;
			const role = roleOf(node);
			if (!READ_ROLES.has(role)) {
				unresolved.add(`a computed member in \`${role}\``);
			}
		}
	}
	return { reasons: [...reasons].sort(), unresolved: [...unresolved].sort() };
}

/** The predicates a module's definition has to declare, from its scan. */
export function requiredPredicates(scan: SkipGateScan): GatePredicate[] {
	const required = new Set<GatePredicate>(
		scan.reasons.map(
			(reason) => GATE_PREDICATE[reason as keyof typeof GATE_PREDICATE],
		),
	);
	if (scan.unresolved.length > 0) required.add("policySkip");
	return [...required].sort();
}
