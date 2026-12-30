/**
 * Tree-sitter rule post-filters (#277).
 *
 * `evaluatePostFilter` is the one entry: it takes a rule's `post_filter` name,
 * the match's captures and the parsed root, and says whether the match is kept.
 * Each `POST_FILTERS` entry is an independent predicate; a name with no entry
 * drops the match and warns once. The module holds no client state. The caller supplies the
 * navigator and the reporters through `PostFilterEnv`, so the per-client
 * once-only latches and the Wasm-trap accounting (`reportWasmAbort`, shape 60)
 * stay with `TreeSitterClient`.
 */

import {
	isProvenSqlAlchemySessionReceiver,
	isSafePsycopgIdentifierComposition,
	isSqlAlchemyEntityQueryArgument,
	isSqlAlchemyStatementArgument,
	PYTHON_SQLALCHEMY_RECEIVER_NAMES,
	PYTHON_SQLALCHEMY_STATEMENT_BUILDERS,
} from "./python-provenance.js";
import { escapeRegExp, splitIdentifierWords } from "./string-utils.js";
import type { TreeSitterNavigator } from "./tree-sitter-navigator.js";

// Keep post-filter tree walks bounded. A malformed or unexpectedly huge tree
// must not stall the batched query walk; the filter fails open when this cap
// is reached so unrelated diagnostics and the current match are preserved.
const NO_NESTED_ANCHOR_VISIT_CAP = 10_000;
// #5466: `has_react_context` is keyed on the import source, never a `use*` name.
const REACT_FAMILY_MODULE_SEGMENT = /^(react|preact)(-[a-z0-9-]+)?$/;
const REACT_JSX_NODE_TYPES: ReadonlySet<string> = new Set([
	"jsx_element",
	"jsx_self_closing_element",
]);
// The execute-style Python DB-API/ORM methods this rule treats as SQL sinks.
// Hoisted so the post-filter does not rebuild the set per match.
const PYTHON_SQL_SINK_METHODS: ReadonlySet<string> = new Set([
	"execute",
	"executemany",
	"query",
	"raw",
]);

// The statement prefix of a template literal (#6253: a module constant so the
// SonarCloud typescript:S8786 suppression sits on one line; the pattern is
// anchored and runs on one literal's raw prefix).
const TYPESCRIPT_SQL_PREFIX_RE =
	/^(?:SELECT[\s\S]*(?:\bFROM\b|\$\{)|INSERT\s+INTO\b|UPDATE\s+[\s\S]*\bSET\b|DELETE\s+FROM\b|CREATE\s+(?:OR\s+REPLACE\s+|TEMP(?:ORARY)?\s+|UNIQUE\s+|MATERIALIZED\s+)*(?:TABLE|INDEX|VIEW|SCHEMA|DATABASE|TRIGGER|FUNCTION|PROCEDURE|SEQUENCE|TYPE|EXTENSION)\b|DROP\s+(?:OR\s+REPLACE\s+|TEMP(?:ORARY)?\s+|UNIQUE\s+|MATERIALIZED\s+)*(?:TABLE|INDEX|VIEW|SCHEMA|DATABASE|TRIGGER|FUNCTION|PROCEDURE|SEQUENCE|TYPE|EXTENSION)\b|ALTER\s+(?:OR\s+REPLACE\s+|TEMP(?:ORARY)?\s+|UNIQUE\s+|MATERIALIZED\s+)*(?:TABLE|INDEX|VIEW|SCHEMA|DATABASE|TRIGGER|FUNCTION|PROCEDURE|SEQUENCE|TYPE|EXTENSION)\b|GRANT\b|REVOKE\b|WITH[\s\S]*\bSELECT\b|MERGE\s+INTO\b|TRUNCATE\s+TABLE\b|REPLACE\s+INTO\b)/i; // NOSONAR S8786: one template literal's text, bounded only by the file size; quadratic on a long blank run after `UPDATE` (#6253)

const TYPESCRIPT_SQL_KNOWN_PACKAGES: ReadonlySet<string> = new Set([
	"pg",
	"mysql2",
	"better-sqlite3",
	"knex",
	"@prisma/client",
]);

const TYPESCRIPT_SQL_IMPORTS = new WeakMap<
	TreeSitterNode,
	ReadonlySet<string>
>();

/** One parsed file's `const`/binding and import facts, by local name (#6586). */
interface FileBindings {
	constDeclarators: Map<string, TreeSitterNode[]>;
	/** Names with a `let`/`var` declarator or a write that re-taints them. */
	refused: Set<string>;
	/** Import local name to imported name, first one in walk order. */
	imports: Map<string, string | null>;
}
const FILE_BINDINGS = new WeakMap<TreeSitterNode, FileBindings>();

export interface TreeSitterNode {
	type: string;
	text: string;
	children: TreeSitterNode[];
	parent?: TreeSitterNode | null;
	isNamed: boolean;
	childCount: number;
	startPosition: { row: number; column: number };
	startIndex: number;
	endIndex: number;
	/** web-tree-sitter field accessor — optional so mock nodes in tests
	 * without field support still satisfy the interface. */
	childForFieldName?: (field: string) => TreeSitterNode | null;
}

/** What a post-filter needs from the client that runs it. */
export interface PostFilterEnv {
	navigator: TreeSitterNavigator;
	/** Keep a failed filter's match and leave one bounded diagnostic. */
	reportFailure(postFilter: string, reason: string): void;
	/** Warn once per post_filter name that has no implementation. */
	reportMissing(postFilter: string): void;
	/** Classify a thrown value; true when the wasm runtime is dead (#3605). */
	reportWasmAbort(thrown: unknown): boolean;
}

// Words that hold a secret stem and name something else.
const SECRET_FALSE_FRIENDS =
	/passwordless|secretar(?:y|i)|tokeni[sz](?:e|ing|ation)/g;
const SECRET_STEM =
	/password|passwd|apikey|privatekey|credentials|secret|token/;
// Any word ending in auth (`bearerauth`), so not `author` or `authority`.
const AUTH_WORD =
	/(?:auth(?:key|pass|pwd)?|(?:authentication|authorization)(?:key)?)$/;
// A name ending in one of these holds the secret's type, name or location.
const DESCRIPTOR_WORDS = new Set([
	"type",
	"name",
	"field",
	"url",
	"uri",
	"path",
	"file",
	"pattern",
]);

/** Whether a variable name means a secret, judged on its words (#6608). */
function isSecretName(name: string): boolean {
	const words = splitIdentifierWords(name).map((word) => word.toLowerCase());
	if (DESCRIPTOR_WORDS.has(words.at(-1) ?? "")) return false;
	// The joined form reads `passWord`, `APIkey` and `api_key` as one word.
	const joined = words.join("").replace(SECRET_FALSE_FRIENDS, "");
	return SECRET_STEM.test(joined) || words.some((word) => AUTH_WORD.test(word));
}

/**
 * Whether a string node holds literal text other than whitespace. Its first and
 * last children are the delimiters in every grammar these rules use. A string
 * inside an interpolation counts too.
 */
function hasLiteralText(node: TreeSitterNode | undefined, depth = 0): boolean {
	const children = node?.children ?? [];
	const open = children[0];
	const close = children.at(-1);
	if (!node || !open || !close || open === close) return true;
	let text = node.text.slice(open.text.length, -close.text.length);
	for (const child of children) {
		if (child.type === "interpolation") text = text.replace(child.text, "");
	}
	return (
		text.trim().length > 0 ||
		children.some(
			(child) =>
				child.type === "interpolation" && hasNestedLiteral(child, depth + 1),
		)
	);
}

/**
 * Whether an interpolation holds a string literal with text. A lookup key
 * (`ENV['PW']`) and a first call argument (`getenv("PW")`) do not count;
 * every other shape does. Depth-bounded so a pathological nesting cannot blow
 * the stack; past the bound the value counts as text, so the rule still fires.
 */
function hasNestedLiteral(node: TreeSitterNode, depth: number): boolean {
	if (depth > 50) return true;
	const lookup = node.type === "subscript" || node.type === "element_reference";
	const named = (node.children ?? []).filter((child) => child.isNamed);
	return named.some((child, i) => {
		if (child.type !== "string") return hasNestedLiteral(child, depth + 1);
		const isKey =
			(lookup && i > 0) || (node.type === "argument_list" && i === 0);
		return !isKey && hasLiteralText(child, depth + 1);
	});
}

function hasChildToken(node: TreeSitterNode, token: string): boolean {
	return node.children?.some(
		(child) => child.type === token || child.text === token,
	);
}

/**
 * Collect names introduced by a parameter binding pattern.
 *
 * Binding-aware: only identifiers in a *binding* position are counted.
 * Two node shapes hold reference expressions rather than bindings and
 * must not be descended into:
 *  - `assignment_pattern` / `object_assignment_pattern` (`pattern = default`,
 *    e.g. `[a = b]` or `{a = b}`) — the `value`/`right` side is a default
 *    *expression*, not a new name (`b` in `{a = b}` is a reference).
 *  - `computed_property_name` (`[expr]:` in a destructuring pattern,
 *    e.g. `{[key]: a}`) — `expr` is a reference, not a binding.
 * Nested binding positions (destructured sub-patterns) are still walked
 * so renamed/duplicate collisions inside them are found.
 */
function bindingNames(node: TreeSitterNode | undefined): Set<string> {
	const names = new Set<string>();
	if (!node) return names;
	const stack: TreeSitterNode[] = [node];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current.type === "identifier") names.add(current.text);
		else if (current.type === "shorthand_property_identifier_pattern") {
			names.add(current.text);
		}
		if (
			current.type === "property_identifier" ||
			current.type === "type_identifier" ||
			current.type === "computed_property_name"
		)
			continue;
		if (
			current.type === "assignment_pattern" ||
			current.type === "object_assignment_pattern"
		) {
			const left = current.childForFieldName?.("left");
			if (left) stack.push(left);
			continue;
		}
		stack.push(...(current.children ?? []));
	}
	return names;
}

function containsYieldInFunctionBody(
	node: TreeSitterNode,
	root: TreeSitterNode = node,
): boolean {
	for (const child of node.children ?? []) {
		if (child.type === "yield") return true;
		if (
			child !== root &&
			["function_definition", "class_definition", "lambda"].includes(child.type)
		) {
			continue;
		}
		if (containsYieldInFunctionBody(child, root)) return true;
	}
	return false;
}

/**
 * SQLAlchemy sessions are conventionally bound to one of a handful of
 * receiver names. Structural provenance (`python-provenance.ts`) proves the
 * annotated case; this name check keeps the far more common unannotated
 * `session.execute(stmt)` quiet, as it has been since the exemption was
 * added. Removing it regresses every codebase that never annotates.
 */
function isLikelySqlAlchemyReceiver(text: string): boolean {
	const tail = text.split(".").pop() ?? text;
	return PYTHON_SQLALCHEMY_RECEIVER_NAMES.has(tail.toLowerCase());
}

/**
 * The body statements of a `switch_case`, in order. A switch_case's named
 * children are `[value, ...statements]` (its statements are direct children,
 * not a wrapping statement_block), so drop the leading `case <value>` and any
 * comments.
 */
function switchCaseBodyStatements(caseNode: TreeSitterNode): TreeSitterNode[] {
	// biome-ignore lint/suspicious/noExplicitAny: AST child iteration
	const named = (caseNode.children ?? []).filter(
		(c: any) => c.isNamed && !c.type.includes("comment"),
	);
	// First named child is the case's value expression (`case <value>`).
	return named.slice(1);
}

/**
 * Whether a case body carries an intentional fallthrough marker comment
 * (`// fallthrough`, `// falls through`, …). Only a *trailing* marker is
 * honored: a comment attached to the case node after its body statements
 * (TypeScript), the case's next sibling in the switch body (JavaScript), or
 * one inside the trailing body statement's block. A comment in a nested
 * function or an earlier statement is not a marker for this case and must
 * not suppress a genuine fall-through. Only comment nodes are checked, never
 * the case value or statement text.
 */
function hasFallthroughMarker(caseNode: TreeSitterNode): boolean {
	const comments: TreeSitterNode[] = [];
	const body = switchCaseBodyStatements(caseNode);
	const last = body[body.length - 1];
	const lastEnd = last?.endIndex ?? caseNode.startIndex;
	// TypeScript attaches a trailing `// fallthrough` as a direct child of the
	// case node, after the body statements.
	for (const c of caseNode.children ?? []) {
		if (c.type.includes("comment") && c.startIndex >= lastEnd) {
			comments.push(c);
		}
	}
	// JavaScript attaches it to the switch body as the case's next sibling.
	const siblings = (caseNode.parent?.children ?? []).filter((c) => c.isNamed);
	const index = siblings.findIndex((c) => c.startIndex === caseNode.startIndex);
	const next = index >= 0 ? siblings[index + 1] : undefined;
	if (next?.type.includes("comment")) comments.push(next);
	// A marker inside the trailing body statement's block (e.g. `{ work();
	// /* fallthrough */ }`). Only the trailing statement is walked, and nested
	// functions are not descended into, so a comment in a nested function or
	// an earlier statement can't suppress a genuine fall-through.
	if (last) {
		const NESTED_FN = new Set([
			"function_declaration",
			"function_expression",
			"arrow_function",
			"method_definition",
			"generator_function",
			"generator_function_declaration",
			"class_declaration",
		]);
		const stack: TreeSitterNode[] = [last];
		for (let visited = 0; stack.length > 0 && visited < 500; visited++) {
			const node = stack.pop();
			if (!node) break;
			if (node.type.includes("comment")) comments.push(node);
			if (!NESTED_FN.has(node.type)) {
				stack.push(...(node.children ?? []));
			}
		}
	}
	return comments.some((c) => /falls?\s?through/i.test(c.text));
}

/**
 * Whether a statement terminates control flow (does not fall through to the
 * next statement). Handles terminators, trailing blocks, try/catch/finally,
 * and exhaustive if/else. Fail-safe: any unrecognized shape returns false
 * (falls through), so a blocking rule never under-reports. Depth-bounded so a
 * pathological nesting cannot blow the stack.
 */
function statementTerminates(node: TreeSitterNode, depth = 0): boolean {
	if (depth > 20) return false;
	const t = node.type;
	const TERMINATORS = new Set([
		"break_statement",
		"return_statement",
		"throw_statement",
		"continue_statement",
	]);
	if (TERMINATORS.has(t)) return true;
	// Wrapper nodes whose trailing statement decides termination: a block, an
	// `else` clause, a `catch` clause, or a `finally` clause.
	if (
		t === "statement_block" ||
		t === "else_clause" ||
		t === "catch_clause" ||
		t === "finally_clause"
	) {
		const inner = (node.children ?? []).filter(
			(c) => c.isNamed && !c.type.includes("comment"),
		);
		const last = inner[inner.length - 1];
		if (!last) return false; // empty wrapper falls through
		return statementTerminates(last, depth + 1);
	}
	if (t === "try_statement") {
		// The try body is the first statement_block child. A returning/throwing
		// try completes after finally, so only a catch that handles a thrown try
		// and falls through can still reach the end. A try body that completes
		// normally reaches the end unless a finally terminates it.
		const tryBody = (node.children ?? []).find(
			(c) => c.type === "statement_block",
		);
		const tryTerminates = tryBody
			? statementTerminates(tryBody, depth + 1)
			: false;
		const catches = (node.children ?? []).filter(
			(c) => c.type === "catch_clause",
		);
		const fin = (node.children ?? []).find((c) => c.type === "finally_clause");
		if (tryTerminates) {
			return catches.every((c) => statementTerminates(c, depth + 1));
		}
		return !!fin && statementTerminates(fin, depth + 1);
	}
	if (t === "if_statement") {
		// An if only terminates when it has an else and both branches do.
		const named = (node.children ?? []).filter(
			(c) => c.isNamed && !c.type.includes("comment"),
		);
		// named = [condition, consequence, (else_clause)]
		const consequence = named[1];
		const alternative = named[2];
		if (!consequence || !alternative) return false;
		return (
			statementTerminates(consequence, depth + 1) &&
			statementTerminates(alternative, depth + 1)
		);
	}
	return false;
}

/**
 * Whether a `switch_case`'s next sibling is another label — `case "a": case
 * "b": handle()` groups two labels onto one body, which is idiomatic, not a
 * dead case.
 */
function nextSiblingIsSwitchLabel(caseNode: TreeSitterNode): boolean {
	const siblings = (caseNode.parent?.children ?? []).filter(
		(c) => c.isNamed && !c.type.includes("comment"),
	);
	// Match by source offset: web-tree-sitter hands out fresh node wrappers per
	// access, so identity comparison against `caseNode` is not reliable.
	const index = siblings.findIndex((c) => c.startIndex === caseNode.startIndex);
	const next = index >= 0 ? siblings[index + 1] : undefined;
	return next?.type === "switch_case" || next?.type === "switch_default";
}

/**
 * Whether a loop body contains a statement that can terminate the loop:
 * `return`/`throw` anywhere (they unwind past the loop), or a `break` that is
 * not swallowed by a nested loop/switch. Does not descend into nested
 * functions, whose `return` exits the function rather than the loop.
 */
function bodyHasLoopExit(
	node: TreeSitterNode,
	insideNestedLoop: boolean,
): boolean {
	const NESTS_BREAK = new Set([
		"for_statement",
		"for_in_statement",
		"while_statement",
		"do_statement",
		"switch_statement",
	]);
	const NESTED_FN = new Set([
		"function_declaration",
		"function_expression",
		"arrow_function",
		"method_definition",
		"generator_function",
		"generator_function_declaration",
		"class_declaration",
	]);
	for (const child of node.children ?? []) {
		const t = child.type;
		if (NESTED_FN.has(t)) continue;
		if (t === "return_statement" || t === "throw_statement") return true;
		// A labeled `break outer;` is not swallowed by the nested loop it sits
		// in. Which label it targets isn't resolved here — counting any labeled
		// break as an exit errs toward not flagging, the safe direction for a
		// blocking rule.
		if (t === "break_statement") {
			const labeled = (child.children ?? []).some((c) => c.isNamed);
			if (!insideNestedLoop || labeled) return true;
		}
		if (bodyHasLoopExit(child, insideNestedLoop || NESTS_BREAK.has(t))) {
			return true;
		}
	}
	return false;
}

/**
 * Name of the binding a node's value flows into: the declared name of an
 * enclosing `variable_declarator`, or the left-hand side of an enclosing
 * `assignment_expression`. Returns "" if the node is not part of a binding
 * (the walk stops at function/block/program boundaries so it never reaches
 * out to an unrelated outer binding).
 */
function enclosingBindingName(node: TreeSitterNode | undefined): string {
	let cur: TreeSitterNode | null | undefined = node?.parent;
	for (let depth = 0; cur && depth < 12; depth++) {
		const t = cur.type;
		if (t === "variable_declarator") {
			const name = cur.children?.find((c) => c.isNamed);
			return name?.text ?? "";
		}
		if (t === "assignment_expression") {
			return cur.children?.[0]?.text ?? "";
		}
		if (
			t === "statement_block" ||
			t === "program" ||
			t === "function_declaration" ||
			t === "function_expression" ||
			t === "arrow_function" ||
			t === "method_definition"
		) {
			return "";
		}
		cur = cur.parent;
	}
	return "";
}

/**
 * Resolves `name` (as used in the *same file*) to a provably fixed URL:
 * a `const` declarator whose initializer is a string literal, or a
 * template literal with no `${...}` substitutions.
 *
 * This is deliberately conservative — naming convention (e.g.
 * SCREAMING_SNAKE_CASE) proves nothing about provenance, so it is never
 * consulted here. Any of the following makes resolution fail (and the
 * caller must then treat the identifier as potentially tainted):
 *   - no declarator found for `name` in this file;
 *   - more than one declarator for `name` (ambiguous/shadowed — refuse
 *     rather than guess which one applies at the use site);
 *   - declared with `let`/`var` (not `const`);
 *   - the identifier is reassigned anywhere in the file
 *     (`name = ...`), even if the declaration itself is `const`-like in
 *     spirit — this also catches destructuring/compound-assignment
 *     edge cases conservatively since we only special-case a clean
 *     assignment_expression;
 *   - the initializer is not a plain string/no-substitution template
 *     literal (e.g. `process.env.X`, a function call, a member
 *     expression, another identifier).
 */
function resolvesToFileLiteralConst(
	name: string,
	rootNode: TreeSitterNode,
): boolean {
	const valueNode = resolveFileConstValueNode(name, rootNode);
	if (!valueNode) return false;
	return isFixedUrlLiteralExpr(valueNode);
}

/**
 * Resolves `name` to the initializer value node of its *single, clean*
 * file-local `const` declarator, or `null` when resolution must be refused.
 *
 * Refusal (returns `null`) on any of: no declarator; more than one
 * declarator (shadowed/ambiguous — don't guess); a `let`/`var` binding for
 * the same name anywhere; or a reassignment (`name = ...`) anywhere in the
 * file. This is the shared, provenance-safe gate used by every "provably
 * fixed value" check; callers inspect the returned value node themselves.
 */
function resolveFileConstValueNode(
	name: string,
	rootNode: TreeSitterNode,
): TreeSitterNode | null {
	const { constDeclarators, refused } = fileBindings(rootNode);
	const declarators = constDeclarators.get(name);
	// Ambiguous (shadowed/duplicated), reassigned anywhere, or backed by a
	// non-const binding somewhere in the file: refuse to resolve.
	return !refused.has(name) && declarators?.length === 1
		? (declarators[0].childForFieldName?.("value") ?? null)
		: null;
}

/**
 * The file's binding facts, from one tree walk per parsed root: a walk per
 * rule match is quadratic in the file's size (#6586).
 */
function fileBindings(rootNode: TreeSitterNode): FileBindings {
	const cached = FILE_BINDINGS.get(rootNode);
	if (cached) return cached;
	const constDeclarators = new Map<string, TreeSitterNode[]>();
	const refused = new Set<string>();
	const imports = new Map<string, string | null>();
	const addImport = (local: string, imported: string | null): void => {
		if (!imports.has(local)) imports.set(local, imported);
	};

	const stack: TreeSitterNode[] = [rootNode];
	while (stack.length > 0) {
		const node = stack.pop();
		if (!node) continue;
		if (node.type === "variable_declarator") {
			const nameNode = node.childForFieldName?.("name");
			if (nameNode?.type === "identifier") {
				const decl = node.parent;
				const isConst =
					decl?.type === "lexical_declaration" &&
					decl.childForFieldName?.("kind")?.type === "const";
				if (isConst) {
					const found = constDeclarators.get(nameNode.text);
					if (found) found.push(node);
					else constDeclarators.set(nameNode.text, [node]);
				} else {
					refused.add(nameNode.text);
				}
			}
		} else if (
			node.type === "assignment_expression" ||
			node.type === "augmented_assignment_expression"
		) {
			const left = node.childForFieldName?.("left");
			if (left?.type === "identifier") {
				refused.add(left.text);
			} else if (
				(left?.type === "member_expression" ||
					left?.type === "subscript_expression") &&
				left.childForFieldName?.("object")?.type === "identifier"
			) {
				// Property/subscript write to the bound receiver
				// (`name.<prop> = …` / `name[…] = …`). Any origin/host/path/
				// protocol/port/href mutation re-taints the destination after
				// construction, so fail closed and treat it as a reassignment
				// (#1008). The ONE safe exception is a query-string-only write
				// (`name.search = …`), which never alters the origin;
				// `name.searchParams.<method>(…)` is a call_expression (not an
				// assignment) and so never reaches this branch, staying exempt.
				const searchOnly =
					left.type === "member_expression" &&
					left.childForFieldName?.("property")?.text === "search";
				const object = left.childForFieldName?.("object")?.text;
				if (!searchOnly && object !== undefined) refused.add(object);
			}
		} else if (node.type === "import_specifier") {
			const nameNode = node.childForFieldName?.("name");
			const local = (node.childForFieldName?.("alias") ?? nameNode)?.text;
			if (local !== undefined) addImport(local, nameNode?.text ?? null);
		} else if (
			node.type === "namespace_import" ||
			node.type === "import_clause"
		) {
			// `import X from …` / `import * as X from …` — default/namespace
			// local binding is a direct identifier child.
			for (const c of node.children ?? []) {
				if (c.type === "identifier") addImport(c.text, c.text);
			}
		}
		for (const child of node.children ?? []) stack.push(child);
	}

	const bindings = { constDeclarators, refused, imports };
	FILE_BINDINGS.set(rootNode, bindings);
	return bindings;
}

/**
 * True when `node` is a self-contained fixed URL string: a plain string
 * literal, or a template literal with no `${...}` substitutions.
 */
function isFixedUrlLiteralExpr(node: TreeSitterNode): boolean {
	if (node.type === "string") return true;
	if (node.type === "template_string") {
		return !(node.children ?? []).some(
			(c) => c.type === "template_substitution",
		);
	}
	return false;
}

/**
 * True when `name` is a binding introduced by an `import` in this file
 * (named/aliased/default/namespace). An import binding is immutable and its
 * value is fixed at module-load time from source — it is never request- or
 * attacker-scoped, so an imported base URL is treated as fixed. (Limitation:
 * we cannot see the exporting module, so an imported value that is itself
 * `process.env.X` in another file is not distinguished — an accepted, bounded
 * gap; direct env/param/request taint at the sink still fires.)
 */
function isImportedBinding(name: string, rootNode: TreeSitterNode): boolean {
	return importedAs(name, rootNode) !== null;
}

/**
 * If `name` is an import binding, returns the *imported* name (e.g. `URL`
 * for `import { URL as NodeURL }` → `importedAs("NodeURL") === "URL"`, and
 * `importedAs("URL") === "URL"`). Returns `null` when `name` is not imported.
 */
function importedAs(name: string, rootNode: TreeSitterNode): string | null {
	return fileBindings(rootNode).imports.get(name) ?? null;
}

/**
 * True when `base` (the second argument of `new URL(path, base)`) is a
 * provably fixed origin: a literal/substitution-free template, an identifier
 * resolving to a file-local literal `const` or an import binding, or a
 * template whose every `${…}` substitution is such an identifier. Anything
 * else (function params, `process.env.X`, member expressions, calls) fails.
 */
function isFixedUrlBaseExpr(
	base: TreeSitterNode,
	rootNode: TreeSitterNode,
): boolean {
	if (base.type === "string") return true;
	if (base.type === "identifier") {
		return isFixedBaseIdentifier(base, rootNode);
	}
	if (base.type === "template_string") {
		for (const child of base.children ?? []) {
			if (child.type !== "template_substitution") continue;
			const inner = (child.children ?? []).find((c) => c.isNamed);
			if (
				!inner ||
				inner.type !== "identifier" ||
				!isFixedBaseIdentifier(inner, rootNode)
			) {
				return false;
			}
		}
		return true;
	}
	return false;
}

/**
 * True when the identifier `ident` (used as, or inside, a `new URL` base) is
 * a provably fixed origin AT ITS USE SITE. A file-local literal `const` is
 * only trusted when no nearer binding shadows it: `resolveFileConstValueNode`
 * already fails closed on any `let`/`var` of the same name and on multiple
 * `const` declarators, but function/method PARAMETERS are not variable
 * declarators and so slip past that gate — a request-tainted parameter base
 * would otherwise be exempted merely because an unrelated same-named
 * module-level `const` literal exists (#1008). So we additionally refuse the
 * file-const path when an enclosing function on the path from the use site to
 * the module root binds a parameter of the same name. Imported bindings stay
 * trusted unconditionally (imported-base-as-fixed is sound; see #1000).
 */
function isFixedBaseIdentifier(
	ident: TreeSitterNode,
	rootNode: TreeSitterNode,
): boolean {
	const name = ident.text;
	if (
		!isShadowedByEnclosingParam(ident, name) &&
		resolvesToFileLiteralConst(name, rootNode)
	) {
		return true;
	}
	return isImportedBinding(name, rootNode);
}

/**
 * True when some function/method/arrow on the ancestor chain of `node` (up to
 * the module root) binds a PARAMETER named `name` — i.e. `name` at `node`'s
 * location resolves to a parameter, not to an outer `const`. Only binding
 * positions are inspected (a parameter's `pattern`, including destructured
 * bindings); default-value expressions (`= expr`) are uses, not bindings, and
 * are skipped so an outer const referenced in a default is not mistaken for a
 * shadow. Fail-closed bias: unknown parameter shapes that surface a matching
 * identifier in a binding position are treated as a shadow.
 */
function isShadowedByEnclosingParam(
	node: TreeSitterNode,
	name: string,
): boolean {
	const FUNCTION_TYPES = new Set([
		"function_declaration",
		"function_expression",
		"generator_function",
		"generator_function_declaration",
		"arrow_function",
		"method_definition",
	]);
	let current: TreeSitterNode | null | undefined = node.parent;
	while (current) {
		if (FUNCTION_TYPES.has(current.type)) {
			// Bare-identifier arrow parameter: `name => …`.
			const bare = current.childForFieldName?.("parameter");
			if (bare?.type === "identifier" && bare.text === name) return true;
			const params = current.childForFieldName?.("parameters");
			if (params && paramsBindName(params, name)) return true;
		}
		current = current.parent;
	}
	return false;
}

/** True when a `formal_parameters` node binds `name` in any binding position. */
function paramsBindName(params: TreeSitterNode, name: string): boolean {
	for (const param of params.children ?? []) {
		if (!param.isNamed) continue;
		// required_parameter / optional_parameter carry the binding in `pattern`
		// and the default (a use, not a binding) in `value`.
		const pattern =
			param.type === "required_parameter" || param.type === "optional_parameter"
				? param.childForFieldName?.("pattern")
				: param;
		if (pattern && patternBindsName(pattern, name)) return true;
	}
	return false;
}

/**
 * True when a binding pattern (`identifier`, or a destructuring
 * object/array/rest pattern) introduces `name`. Walks the pattern but skips
 * `assignment_pattern` default values (`= expr`), which are uses.
 */
function patternBindsName(pattern: TreeSitterNode, name: string): boolean {
	if (pattern.type === "identifier") return pattern.text === name;
	const stack: TreeSitterNode[] = [pattern];
	while (stack.length > 0) {
		const n = stack.pop();
		if (!n) continue;
		if (
			(n.type === "identifier" ||
				n.type === "shorthand_property_identifier_pattern") &&
			n.text === name
		) {
			return true;
		}
		if (n.type === "assignment_pattern") {
			// Only the left (binding) side introduces names; skip the default.
			const left = n.childForFieldName?.("left") ?? n.children?.[0];
			if (left) stack.push(left);
			continue;
		}
		for (const c of n.children ?? []) stack.push(c);
	}
	return false;
}

/**
 * True when `name` resolves (same file) to a `const` initialized with
 * `new URL(<literalPath>, <fixedBase>)` — a fully fixed destination origin
 * and path. Query parameters added later via `url.searchParams.set(...)` do
 * not alter origin/path, so they never taint the destination. The `URL`
 * constructor may be imported under an alias (e.g. `NodeURL`).
 */
function resolvesToFixedNewUrlConst(
	name: string,
	rootNode: TreeSitterNode,
): boolean {
	const value = resolveFileConstValueNode(name, rootNode);
	if (!value || value.type !== "new_expression") return false;

	const ctor = value.childForFieldName?.("constructor");
	const ctorName = ctor?.text ?? "";
	const isUrlCtor =
		ctorName === "URL" ||
		(ctor?.type === "identifier" && importedAs(ctorName, rootNode) === "URL");
	if (!isUrlCtor) return false;

	const args = (value.childForFieldName?.("arguments")?.children ?? []).filter(
		(c) => c.isNamed && c.type !== "comment",
	);
	if (args.length === 0) return false;
	// First arg (relative path / full URL) must be a literal.
	if (!isFixedUrlLiteralExpr(args[0])) return false;
	// Single-arg form: `new URL("https://host/path")` — already fully fixed.
	if (args.length === 1) return true;
	// Two-arg form: base must resolve to a fixed origin.
	return isFixedUrlBaseExpr(args[1], rootNode);
}

/**
 * For a fetch URL argument of the form `u.toString()` (call_expression) or
 * `u.href` (member_expression), returns the receiver identifier name `u`
 * (only for the `toString`/`href` accessors a `URL` yields). Returns `null`
 * for any other shape so the caller falls through to taint heuristics.
 */
function newUrlBaseVarName(urlNode: TreeSitterNode): string | null {
	let member: TreeSitterNode | null | undefined;
	if (urlNode.type === "call_expression") {
		member = urlNode.childForFieldName?.("function");
	} else if (urlNode.type === "member_expression") {
		member = urlNode;
	}
	if (!member || member.type !== "member_expression") return null;
	const prop = member.childForFieldName?.("property")?.text;
	if (prop !== "toString" && prop !== "href") return null;
	const object = member.childForFieldName?.("object");
	if (object?.type !== "identifier") return null;
	return object.text;
}

/**
 * `session.execute(select(...))` and friends pass a statement OBJECT, not a
 * SQL string: parameterized by construction, and far too noisy as blockers.
 */
function isSafeSqlAlchemyExpressionCall(node: TreeSitterNode): boolean {
	if (node.type !== "call") return false;
	const callee = node.children?.[0]?.text ?? "";
	const expression = node.text;
	for (const name of PYTHON_SQLALCHEMY_STATEMENT_BUILDERS) {
		if (callee === name || expression.startsWith(`${name}(`)) return true;
	}
	return false;
}

/**
 * Extract the list of declared slot names from a class_definition's
 * `__slots__` assignment. Returns:
 *   - `null` if the class has no `__slots__` declaration
 *   - an array of slot names (strings) otherwise
 *
 * Handles both common shapes:
 *   - string tuple/list: `__slots__ = ("a", "b")` or `['a', 'b']`
 *   - single string:     `__slots__ = "a"` (Python's quirky single-slot form)
 *   - parent inheritance: returns null (we don't follow MRO)
 */
function extractSlots(classNode: any): string[] | null {
	const classText = classNode.text ?? "";
	if (!classText.includes("__slots__")) return null;
	// biome-ignore lint/suspicious/noExplicitAny: AST iteration
	const body = classNode.children?.find((c: any) => c.type === "block");
	if (!body) return null;
	const slots: string[] = [];
	// biome-ignore lint/suspicious/noExplicitAny: AST iteration
	for (const stmt of body.children ?? []) {
		if (stmt.type !== "expression_statement") continue;
		// biome-ignore lint/suspicious/noExplicitAny: AST traversal
		const assignment = stmt.children?.find((c: any) => c.type === "assignment");
		if (!assignment) continue;
		// biome-ignore lint/suspicious/noExplicitAny: LHS check
		// LHS text may include a leading whitespace token from the AST
		// (tree-sitter separates the space before the LHS identifier).
		const lhsText = (assignment.children?.[0]?.text ?? "").trim();
		if (lhsText !== "__slots__") continue;
		// biome-ignore lint/suspicious/noExplicitAny: RHS extraction
		// children layout: [LHS identifier, `=` operator, RHS expression]
		const rhs = assignment.children?.[2];
		if (!rhs) continue;
		if (rhs.type === "string") {
			// __slots__ = "a" — single string form (Python quirk)
			const s = (rhs.text ?? "").replace(/^["']|["']$/g, "");
			if (s) slots.push(s);
		} else if (rhs.type === "tuple" || rhs.type === "list") {
			// biome-ignore lint/suspicious/noExplicitAny: list element extraction
			for (const el of rhs.children ?? []) {
				if (!el.isNamed) continue; // skip "," punctuation
				if (el.type === "string") {
					slots.push((el.text ?? "").replace(/^["']|["']$/g, ""));
				}
			}
		}
		break; // first __slots__ wins
	}
	return slots;
}

/** The match one post-filter judges, and what it may use to judge it. */
interface PostFilterMatch {
	postFilter: string;
	// biome-ignore lint/suspicious/noExplicitAny: untyped per-filter config
	postFilterParams: any;
	captures: Record<string, TreeSitterNode>;
	rootNode: TreeSitterNode | undefined;
	invocationState: { reactContext?: boolean } | undefined;
	env: PostFilterEnv;
}

/**
 * Every post-filter by its `post_filter` name: true keeps the match, false
 * drops it. Entries are independent, and each shows in a CPU profile and a
 * stack trace under its own name.
 */
const POST_FILTERS: Readonly<
	Record<string, (match: PostFilterMatch) => boolean>
> = {
	no_nested_anchor_chain({ postFilter, captures, env }) {
		// Tree-sitter queries can express the opening-tag shape, but they
		// cannot express both an arbitrary-depth descendant relationship and
		// an ancestor exclusion. Walk the captured JSX element here so the
		// TSX path agrees with the ast-grep rule: keep exactly the outermost
		// anchor that contains another anchor, including through wrappers.
		// This post-filter runs inside a batched query walk. It must never
		// abort that walk or turn a malformed tree into a false negative.
		try {
			const outer = captures.OUTER_ELEMENT;
			if (!outer) {
				env.reportFailure(postFilter, "missing OUTER_ELEMENT capture");
				return true;
			}
			const isAnchorElement = (node: TreeSitterNode): boolean => {
				if (node.type !== "jsx_element") return false;
				const opening =
					node.childForFieldName?.("open_tag") ??
					node.children?.find((child) => child.type === "jsx_opening_element");
				const name =
					opening?.childForFieldName?.("name") ??
					opening?.children?.find((child) => child.type === "identifier");
				return name?.text === "a";
			};

			let visited = 0;
			let ancestor = outer.parent;
			while (ancestor) {
				if (++visited > NO_NESTED_ANCHOR_VISIT_CAP) {
					env.reportFailure(
						postFilter,
						`ancestor walk exceeded ${NO_NESTED_ANCHOR_VISIT_CAP} nodes`,
					);
					return true;
				}
				if (isAnchorElement(ancestor)) return false;
				ancestor = ancestor.parent;
			}

			const pending = [...(outer.children ?? [])];
			while (pending.length > 0) {
				const node = pending.pop();
				if (!node) continue;
				if (++visited > NO_NESTED_ANCHOR_VISIT_CAP) {
					env.reportFailure(
						postFilter,
						`descendant walk exceeded ${NO_NESTED_ANCHOR_VISIT_CAP} nodes`,
					);
					return true;
				}
				if (isAnchorElement(node)) return true;
				pending.push(...(node.children ?? []));
			}
			return false;
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			env.reportFailure(
				postFilter,
				`tree walk failed${reason ? `: ${reason}` : ""}`,
			);
			return true;
		}
	},

	differs_only_by_case({ captures }) {
		try {
			const field = captures.FIELD?.text ?? "";
			const method = captures.METHOD?.text ?? "";
			return (
				field !== method &&
				field.toLocaleLowerCase() === method.toLocaleLowerCase()
			);
		} catch {
			return true;
		}
	},

	in_default_package({ rootNode }) {
		try {
			if (!rootNode) return true;
			return !(rootNode.children ?? []).some(
				(node) => node.type === "package_declaration",
			);
		} catch {
			return true;
		}
	},

	has_react_context({ postFilter, rootNode, invocationState, env }) {
		// #5466: React context = a top-level ES `import` from the react/preact
		// family, or any JSX node. `require("react")`,
		// `import X = require("react")`, `export ... from "react"` and dynamic
		// `import()` do not count; a failed probe keeps the finding.
		if (invocationState?.reactContext !== undefined) {
			return invocationState.reactContext;
		}
		try {
			if (!rootNode) return true;
			for (const child of rootNode.children ?? []) {
				if (child.type !== "import_statement") continue;
				const source =
					child.childForFieldName?.("source")?.text ??
					child.children?.find((node) => node.type === "string")?.text ??
					"";
				const spec = source.replace(/^["'`]|["'`]$/g, "");
				const reactFamily =
					spec.startsWith("@preact/") ||
					spec
						.split("/")
						.some((segment) => REACT_FAMILY_MODULE_SEGMENT.test(segment));
				if (reactFamily) {
					if (invocationState) invocationState.reactContext = true;
					return true;
				}
			}
			const pending: TreeSitterNode[] = [...(rootNode.children ?? [])];
			while (pending.length > 0) {
				const node = pending.pop();
				if (!node) continue;
				if (REACT_JSX_NODE_TYPES.has(node.type)) {
					if (invocationState) invocationState.reactContext = true;
					return true;
				}
				pending.push(...node.children);
			}
			if (invocationState) invocationState.reactContext = false;
			return false;
		} catch (thrown) {
			// none: reportPostFilterFailure records once per filter and client.
			env.reportWasmAbort(thrown);
			const reason = thrown instanceof Error ? thrown.message : String(thrown);
			env.reportFailure(
				postFilter,
				`context probe failed${reason ? `: ${reason}` : ""}`,
			);
			if (invocationState) invocationState.reactContext = true;
			return true;
		}
	},

	missing_mimetype_and_download_name({ captures }) {
		try {
			const firstArg = captures.FIRST_ARG;
			if (!firstArg) return true;
			// Flask can infer a MIME type from a filesystem path. The warning
			// is for file-like objects, where it needs an explicit MIME type or
			// download name.
			if (firstArg.type === "string") return false;
			const args = firstArg.parent;
			if (!args) return true;
			return !(args.children ?? []).some((node) => {
				if (node.type !== "keyword_argument") return false;
				const name = node.childForFieldName?.("name")?.text;
				return name === "mimetype" || name === "download_name";
			});
		} catch {
			return true;
		}
	},

	missing_super_call({ captures }) {
		try {
			const body = captures.BODY;
			const method = captures.METHOD?.text ?? "";
			if (!body || !method) return true;
			const stack = [body];
			for (let visited = 0; stack.length > 0 && visited < 10_000; visited++) {
				const node = stack.pop();
				if (!node) break;
				if (
					node.type === "method_invocation" &&
					node.childForFieldName?.("object")?.text === "super" &&
					node.childForFieldName?.("name")?.text === method
				) {
					return false;
				}
				stack.push(...(node.children ?? []));
			}
			return true;
		} catch {
			return true;
		}
	},

	no_assertion_call({ captures }) {
		try {
			const body = captures.BODY;
			if (!body) return true;
			const assertionNames =
				/^(?:assert\w*|fail|verify|expect|check|assume\w*)$/i;
			const stack = [body];
			for (let visited = 0; stack.length > 0 && visited < 10_000; visited++) {
				const node = stack.pop();
				if (!node) break;
				if (node.type === "method_invocation") {
					const name = node.childForFieldName?.("name")?.text ?? "";
					if (assertionNames.test(name)) return false;
				}
				stack.push(...(node.children ?? []));
			}
			return true;
		} catch {
			return true;
		}
	},

	not_closed_or_try_with_resources({ captures, rootNode, env }) {
		try {
			const declaration = captures.DECL;
			const resource = captures.RESOURCE?.text ?? "";
			if (!declaration || !resource) return true;
			// (#956 review: the old resource_specification ANCESTOR walk was
			// dead code — the query only matches local_variable_declaration,
			// which the Java grammar never places inside a try header. The
			// real try-with-resources shapes are handled in the scope scan
			// below: a `resource` node naming this variable covers both
			// `try (Type x = …)` and the Java 9 `try (x)` form.)
			const scope =
				env.navigator.findParent(declaration, [
					"method_declaration",
					"constructor_declaration",
					"block",
				]) ?? rootNode;
			if (!scope) return true;
			// `\b` in a template literal is the BACKSPACE control char
			// (U+0008), not a regex word-boundary escape — that requires
			// the literal two-character sequence `\\b`. The identifier
			// itself must also be regex-escaped (#1089 P2).
			const resourceWord = new RegExp(`\\b${escapeRegExp(resource)}\\b`);
			const stack = [scope];
			for (let visited = 0; stack.length > 0 && visited < 10_000; visited++) {
				const node = stack.pop();
				if (!node) break;
				if (
					node.type === "method_invocation" &&
					node.childForFieldName?.("object")?.text === resource &&
					node.childForFieldName?.("name")?.text === "close"
				) {
					return false;
				}
				if (node.type === "resource" && resourceWord.test(node.text ?? "")) {
					return false;
				}
				stack.push(...(node.children ?? []));
			}
			return true;
		} catch {
			return true;
		}
	},

	same_method_no_base_case({ captures, env }) {
		try {
			const method = captures.NAME?.text ?? "";
			if (!method || captures.RECURSE?.text !== method) return false;
			const call = captures.CALL;
			const declaration = call
				? env.navigator.findParent(call, ["method_declaration"])
				: undefined;
			if (!declaration) return true;
			const stack = [declaration];
			for (let visited = 0; stack.length > 0 && visited < 10_000; visited++) {
				const node = stack.pop();
				if (!node) break;
				// Any conditional or loop construct is a plausible base-case
				// guard (#956 review: while/for-guarded recursion and ternary
				// base cases are common). This errs toward suppressing a
				// blocking diagnostic, never inventing one.
				if (
					node.type === "if_statement" ||
					node.type === "switch_expression" ||
					node.type === "switch_statement" ||
					node.type === "while_statement" ||
					node.type === "do_statement" ||
					node.type === "for_statement" ||
					node.type === "enhanced_for_statement" ||
					node.type === "ternary_expression"
				) {
					return false;
				}
				stack.push(...(node.children ?? []));
			}
			// Cap exhausted without a verdict: this rule is BLOCKING, so a
			// >10k-node method whose guard sits beyond the budget must not
			// become a silent blocking FP — suppress instead (#956 review;
			// the advisory filters keep their keep-the-diagnostic default).
			return stack.length > 0 ? false : true;
		} catch {
			return true;
		}
	},

	memset_for_sensitive_data({ captures }) {
		try {
			const destination = captures.DEST?.text ?? "";
			const value = captures.VALUE?.text?.trim() ?? "";
			if (!/^(?:0|0x0+|NULL|nullptr)$/.test(value)) return false;
			return /(?:pass(?:word)?|passwd|secret|token|api_?key|private_?key|credential|auth|pin)/i.test(
				destination,
			);
		} catch {
			return true;
		}
	},

	unsafe_regex_dynamic_identifier({ captures, rootNode }) {
		// unsafe-regex is intentionally a coarse advisory heuristic. When the
		// interpolation is a plain identifier, recover the common safe-before-
		// assignment pattern without pretending to perform whole-program
		// dataflow. #949 review hardening: the LAST write (declarator or
		// assignment) textually BEFORE the use decides — a later reassignment
		// to user input un-suppresses, and an unrelated declaration after the
		// use never suppresses. Initializers come from the "value" field (a
		// type annotation is not an initializer), and bare .replace("a","b")
		// is not escaping — only escape-named callees or .replace(/regex/
		// count. Any internal error keeps the diagnostic: never silently
		// suppress via a filter crash, and a throw here would abort the whole
		// file's batch.
		try {
			const interpolationNode = captures.INTERPOLATION;
			const interpolation = interpolationNode?.text ?? "";
			const identifier = interpolation.match(
				/^\$\{\s*([A-Za-z_$][\w$]*)\s*\}$/,
			)?.[1];
			if (!identifier || !rootNode || !interpolationNode) return true;
			const useRow = interpolationNode.startPosition.row;

			const hasEscapeSignal = (text: string): boolean =>
				/\b(?:escape|Escape)\w*\s*\(/.test(text) ||
				/\.\s*replace\s*\(\s*\//.test(text);

			// Track the last write to the identifier before the use site.
			let lastWriteRow = -1;
			let lastWriteSafe = false;
			const consider = (row: number, valueText: string | undefined): void => {
				if (row >= useRow || row < lastWriteRow) return;
				lastWriteRow = row;
				lastWriteSafe = valueText !== undefined && hasEscapeSignal(valueText);
			};

			const stack: TreeSitterNode[] = [rootNode];
			while (stack.length > 0) {
				const node = stack.pop();
				if (!node) continue;
				if (node.type === "variable_declarator") {
					const name = node.childForFieldName?.("name");
					if (name?.text === identifier) {
						const initializer = node.childForFieldName?.("value");
						consider(node.startPosition.row, initializer?.text);
					}
				} else if (node.type === "assignment_expression") {
					const left = node.childForFieldName?.("left");
					if (left?.type === "identifier" && left.text === identifier) {
						const right = node.childForFieldName?.("right");
						consider(node.startPosition.row, right?.text);
					}
				}
				stack.push(...node.children);
			}
			return lastWriteRow >= 0 && lastWriteSafe ? false : true;
		} catch {
			return true;
		}
	},

	is_generator_with_valued_return({ captures, env }) {
		const returnNode = captures.RETURN;
		const functionNode =
			captures.FUNCTION ??
			(returnNode
				? env.navigator.findParent(returnNode, ["function_definition"])
				: undefined);
		if (!functionNode) return false;
		// In the Python grammar, `async def` is also a function_definition with
		// an anonymous `async` child. Coroutines may return values normally;
		// only synchronous generator functions should be flagged.
		if (hasChildToken(functionNode, "async")) return false;
		return containsYieldInFunctionBody(functionNode);
	},

	count_params({ postFilterParams, captures }) {
		const paramsNode = captures.PARAMS;
		if (!paramsNode) return true;
		// Count only truly required params — exclude:
		//   • optional_parameter nodes (foo?: T) if the grammar uses that type
		//   • required_parameter nodes that have a "?" child (same semantic,
		//     different grammar version — web-tree-sitter-typescript collapses
		//     both into required_parameter with a "?" token child)
		//   • params with a default value (text contains "=")
		// biome-ignore lint/suspicious/noExplicitAny: Count parameter nodes
		const paramCount = paramsNode.children.filter((c: any) => {
			if (c.type !== "required_parameter") return false;
			if (c.text.includes("=")) return false;
			// biome-ignore lint/suspicious/noExplicitAny: child node check
			if (c.children?.some((ch: any) => ch.text === "?")) return false;
			return true;
		}).length;
		return paramCount >= (postFilterParams?.min_params ?? 6);
	},

	empty_body({ captures }) {
		const bodyNode = captures.BODY;
		if (!bodyNode) return true;
		// biome-ignore lint/suspicious/noExplicitAny: Check for meaningful statements
		const meaningful = bodyNode.children.filter(
			(c: any) =>
				c.isNamed &&
				c.type !== "comment" &&
				c.type !== "line_comment" &&
				c.type !== "block_comment",
		);
		return meaningful.length === 0;
	},

	is_empty_block({ captures }) {
		// empty-switch-case: keep a `switch_case` that has no body statements.
		// A switch_case's named children are `[value, ...body statements]`
		// (the case's statements are direct children, not a statement_block),
		// so an empty case is one whose only named child is its `case <value>`.
		// An empty case followed by another label is a fall-through group, not
		// a dead case — only the last label of a group carries the body.
		const caseNode = captures.CASE;
		if (!caseNode) return false;
		if (switchCaseBodyStatements(caseNode).length > 0) return false;
		return !nextSiblingIsSwitchLabel(caseNode);
	},

	no_break_or_return_in_body({ captures }) {
		// infinite-loop: keep a `while(true)`/`for(;;)` whose body contains no
		// statement that can terminate the loop (break/return/throw). `continue`
		// does not count — it keeps the loop running.
		const bodyNode = captures.BODY;
		if (!bodyNode) return false;
		return !bodyHasLoopExit(bodyNode, false);
	},

	same_param_name({ captures }) {
		// duplicate-function-arg: keep the pair when the captured binding
		// patterns share any name.
		const first = bindingNames(captures.PARAM1);
		const second = bindingNames(captures.NAME);
		return [...first].some((name) => second.has(name));
	},

	no_terminating_statement({ captures }) {
		// switch-case-termination: keep a non-empty case (already known to be
		// followed by another case via the query) whose last body statement
		// does not terminate, i.e. it falls through. Empty cases are handled
		// by empty-switch-case, so require at least one body statement here.
		// An intentional `// fallthrough` marker suppresses the finding.
		const caseNode = captures.CASE;
		if (!caseNode) return false;
		if (hasFallthroughMarker(caseNode)) return false;
		const body = switchCaseBodyStatements(caseNode);
		if (body.length === 0) return false;
		return !statementTerminates(body[body.length - 1]);
	},

	no_break_or_return({ captures }) {
		// infinite-loop-java: keep a `while(true)`/`for(;;)` whose body has no
		// break/return/throw reachable in this loop's scope.
		const bodyNode = captures.BODY;
		if (!bodyNode) return false;
		return !bodyHasLoopExit(bodyNode, false);
	},

	is_double_checked_locking({ captures }) {
		// no-double-checked-locking: the query pins the if→synchronized→if
		// shape; keep it only when both null-checks test the same field.
		const outer = captures.FIELD?.text;
		const inner = captures.FIELD2?.text;
		return !!outer && outer === inner;
	},

	shadows_parent_field({ captures }) {
		// no-field-shadowing: keep only when the named parent class is
		// declared in the same file and it declares a field with the same
		// name. Cross-file inheritance can't be resolved here — fail closed.
		const parentName = captures.PARENT?.text;
		const fieldName = captures.NAME?.text;
		if (!parentName || !fieldName) return false;
		// biome-ignore lint/suspicious/noExplicitAny: AST traversal
		let root: any = captures.NAME;
		while (root.parent) root = root.parent;
		// biome-ignore lint/suspicious/noExplicitAny: AST traversal
		const stack: any[] = [root];
		while (stack.length) {
			const node = stack.pop();
			if (
				node.type === "class_declaration" &&
				node.childForFieldName?.("name")?.text === parentName
			) {
				const body = node.childForFieldName?.("body");
				for (const member of body?.children ?? []) {
					if (member.type !== "field_declaration") continue;
					for (const declarator of member.children ?? []) {
						if (
							declarator.type === "variable_declarator" &&
							declarator.childForFieldName?.("name")?.text === fieldName
						) {
							return true;
						}
					}
				}
			}
			for (const child of node.children ?? []) stack.push(child);
		}
		return false;
	},

	missing_break_between_cases({ captures }) {
		// switch-fall-through: keep when the labeled statement group contains
		// no terminating statement at all — its control flow reaches the next
		// case. The query already requires a following group.
		const label = captures.LABEL;
		const group = label?.parent;
		if (!group) return false;
		const TERMINATORS = new Set([
			"break_statement",
			"return_statement",
			"throw_statement",
			"continue_statement",
			"yield_statement",
		]);
		for (const child of group.children ?? []) {
			if (TERMINATORS.has(child.type)) return false;
		}
		return true;
	},

	scoped_lock_empty_args({ captures }) {
		// no-scoped-lock-without-args: the query only matches a bare
		// `declarator: (identifier)` — an arg-taking declaration parses as an
		// init/function declarator instead — so a match IS the defect. Keep it
		// as long as the captured declarator has no sibling argument list.
		const decl = captures.DECL;
		if (!decl) return false;
		for (const sibling of decl.parent?.children ?? []) {
			if (sibling.type === "argument_list") return false;
		}
		return true;
	},

	calc_missing_spaces({ captures }) {
		// calc-spacing: keep a calc() whose +/- has an operand directly on
		// both sides (e.g. `100%-20px`). A leading sign after `(` or a comma
		// is legitimate and stays allowed.
		const text = captures.EXPR?.text ?? "";
		return /[\w%)][+-][\w.(]/.test(text);
	},

	bare_except_only({ captures }) {
		const clauseNode = captures.CLAUSE;
		if (!clauseNode) return true;
		// A typed `except` clause has a named child for the exception
		// spec — one of: identifier (e.g. `except ValueError`),
		// attribute (e.g. `except asyncio.TimeoutError` — dotted name),
		// tuple (e.g. `except (E, F)`), as_pattern (e.g. `except E as e`),
		// parenthesized_expression (e.g. `except (E)`), or subscript
		// (e.g. `except dict[str, int]` — #1244, mirrors the ast-grep
		// rule's shape space).
		// Bare `except:` has NO named children (just the `except` keyword,
		// the `:` colon, and the body block).
		// biome-ignore lint/suspicious/noExplicitAny: AST iteration
		const hasExceptionSpec = clauseNode.children.some((c: any) => {
			if (!c.isNamed) return false;
			return c.type !== "block";
		});
		// Fire ONLY when bare (no exception spec)
		return !hasExceptionSpec;
	},

	eq_mod_fn({ captures }) {
		// Belt-and-braces re-check of the #eq? predicates that
		// evaluatePredicates already enforces (clients/tree-sitter-client.ts).
		// This filter re-applies the #eq? checks at post_filter time.
		const mod = captures.MOD?.text ?? "";
		const fn = captures.FN?.text ?? "";
		return mod === "threading" && fn === "Thread";
	},

	regex_first_arg_identifier({ captures }) {
		// Belt-and-braces re-check of the #eq?/#match? predicates that
		// evaluatePredicates already enforces, plus the first-argument
		// check that predicates can't express. This post_filter re-applies
		// both predicate checks AND the first-argument check:
		// 1. MOD must be "re"  (would-be #eq? @MOD "re")
		// 2. FUNC must match the regex method pattern (#match? @FUNC ...)
		// 3. First arg must be an identifier (dynamic pattern)
		//    String literals (r"...", "...") are safe static patterns.
		const mod = captures.MOD?.text ?? "";
		if (mod !== "re") return false;
		const func = captures.FUNC?.text ?? "";
		if (
			!/^(compile|match|search|fullmatch|findall|finditer|sub|subn|split)$/.test(
				func,
			)
		) {
			return false;
		}
		const argsNode = captures.ARGS;
		if (!argsNode) return false;
		// biome-ignore lint/suspicious/noExplicitAny: AST iteration
		const firstNamed = (argsNode.children ?? []).find((c: any) => c.isNamed);
		if (!firstNamed) return false;
		return firstNamed.type === "identifier";
	},

	open_mode_invalid({ captures }) {
		const modeNode = captures.MODE;
		if (!modeNode) return false;
		// Python's open() mode accepts: r, w, a, x (basic), b/t/+ (suffix).
		// Strip surrounding quotes from the string literal text.
		const text = modeNode.text ?? "";
		const stripped = text.replace(/^["']|["']$/g, "");
		// Skip empty mode (defaults to 'r')
		if (stripped.length === 0) return false;
		// Skip single-char modes (r/w/a/x — always valid)
		if (stripped.length === 1) return false;
		// Must contain only valid characters
		if (!/^[rwxabt+]+$/.test(stripped)) return true;
		// Multi-char must be exactly: basic + optional (b|t) + optional +
		// Examples valid: "rb", "rb+", "r+", "ab", "rt"
		// Examples invalid: "rwb", "rrr", "rw", "rbb" (no + between r and w is invalid)
		// The "rw" case (basic mode followed by another basic mode without +) is invalid
		// Allow: [basic][bt]?[+]
		const validShape = /^[rwax][bt]?\+?$/;
		if (!validShape.test(stripped)) return true;
		return false;
	},

	status_204_with_value_return({ captures }) {
		const funcNode = captures.FUNC;
		const valNode = captures.VAL;
		if (!funcNode || !valNode) return false;
		// Only fire if status_code=204
		if (Number(valNode.text ?? 0) !== 204) return false;
		// Walk the function subtree looking for return_statement nodes.
		// Manual BFS because web-tree-sitter doesn't expose
		// descendantsOfType directly.
		// biome-ignore lint/suspicious/noExplicitAny: tree-sitter node iteration
		const queue: any[] = [funcNode];
		while (queue.length > 0) {
			const node = queue.shift();
			if (node.type === "return_statement") {
				// Has a value child (not just the `return` keyword)
				// biome-ignore lint/suspicious/noExplicitAny: child check
				const hasValue = node.children.some(
					(c: any) => c.isNamed && c.type !== "comment",
				);
				if (hasValue) return true;
			}
			// biome-ignore lint/suspicious/noExplicitAny: child queue
			if (node.children) queue.push(...node.children);
		}
		return false;
	},

	has_mixed_async({ captures }) {
		const bodyNode = captures.BODY;
		if (!bodyNode) return true;
		const bodyText = bodyNode.text;
		return (
			bodyText.includes("await") && /\.\s*(then|catch)\s*\(/.test(bodyText)
		);
	},

	format_arity_mismatch({ captures }) {
		const formatNode = captures.FORMAT;
		const argsNode = captures.ARGS;
		if (!formatNode || !argsNode) return false;
		// Strip quotes from format string
		const fmtText = (formatNode.text ?? "").replace(/^["']|["']$/g, "");
		// Don't strip a leading "%" — the format string's contents are
		// intact after stripping only the surrounding quotes. The original
		// code stripped the first "%" thinking it was the operator, but
		// the operator is a separate binary_operator node, not part of
		// the string literal's text.
		const fmt = fmtText;
		// Count placeholders: %s, %d, %f, %(name)s, %i, etc.
		// The simple %s/%d style: each %X counts as 1
		// The %(name)s style: counts as 1 with name
		// The %% escape: doesn't count
		let placeholderCount = 0;
		const namedKeys: string[] = [];
		// biome-ignore lint/suspicious/noExplicitAny: regex match
		const positionalRegex =
			/%(?:\([^)]+\))?[#0\- +]*\d*(?:\.\d+)?[hlL]?[diouxXeEfFgGcrs%]/g; // NOSONAR S8786: the text of one parsed node, bounded only by the file size (one format string); quadratic on a long run of repeated `%(` (#6253)
		// biome-ignore lint/suspicious/noExplicitAny: regex match
		const positionalMatches = fmt.match(positionalRegex) ?? [];
		for (const m of positionalMatches) {
			if (m === "%%") continue;
			placeholderCount++;
			// biome-ignore lint/suspicious/noExplicitAny: capture group
			const namedMatch = m.match(/^%\(([^)]+)\)/);
			if (namedMatch) namedKeys.push(namedMatch[1]);
		}
		// If format uses named placeholders, RHS should be a dict
		if (namedKeys.length > 0) {
			// Check if dict contains all named keys
			if (argsNode.type === "dictionary") {
				// biome-ignore lint/suspicious/noExplicitAny: AST iteration
				const dictKeys: string[] = [];
				for (const child of argsNode.children ?? []) {
					// biome-ignore lint/suspicious/noExplicitAny: child check
					if (child.type === "pair" && child.children?.[0]) {
						// biome-ignore lint/suspicious/noExplicitAny: child text
						// Strip quotes — child is a string literal node,
						// text includes the surrounding "...".
						dictKeys.push(
							(child.children[0].text ?? "").replace(/^["']|["']$/g, ""),
						);
					}
				}
				const missing = namedKeys.filter((k) => !dictKeys.includes(k));
				return missing.length > 0;
			}
			// Format uses named but RHS isn't a dict — definitely wrong
			return true;
		}
		// Positional: count tuple args
		if (argsNode.type === "tuple") {
			const argCount = (argsNode.children ?? []).filter(
				(c: any) => c.isNamed,
			).length;
			if (argCount !== placeholderCount) return true;
		}
		return false;
	},

	aws_policy_public({ captures }) {
		const policyNode = captures.POLICY;
		if (!policyNode) return false;
		const text = policyNode.text ?? "";
		// Match patterns indicating public access
		const patterns = [
			/"Principal"\s*:\s*"\*"/, // direct wildcard
			/"Principal"\s*:\s*\{\s*"AWS"\s*:\s*"\*"\s*\}/, // AWS wildcard
			/"Effect"\s*:\s*"Allow"[\s\S]*?"Action"\s*:\s*"\*"[\s\S]*?"Resource"\s*:\s*"\*"/, // full admin
			/"Principal"\s*:\s*"\*"/,
		];
		return patterns.some((p) => p.test(text));
	},

	slots_attribute_mismatch({ captures }) {
		const selfNode = captures.SELF;
		const attrNode = captures.ATTR;
		const methodNode = captures.METHOD;
		if (!selfNode || !attrNode || !methodNode) return false;
		// Only consider self.X = (not other.X)
		if (selfNode.text !== "self") return false;
		const attrName = attrNode.text ?? "";
		// Find parent class_definition
		// biome-ignore lint/suspicious/noExplicitAny: AST navigation
		let parent = methodNode.parent;
		while (parent && parent.type !== "class_definition") {
			parent = parent.parent;
		}
		if (!parent) return false;
		// Parse the class's __slots__ list and check if attrName is in it.
		// Fires ONLY when self.X = ... assigns to an attribute NOT in __slots__
		// (a real S8494 violation — the assignment will raise AttributeError).
		const slots = extractSlots(parent);
		// null = no __slots__ declared in this class. [] = __slots__ declared
		// but we couldn't parse it (treat as null to avoid FPs on inner-class
		// parent walks where the parent text mentions __slots__ but the
		// direct children don't contain the assignment).
		if (slots === null || slots.length === 0) return false;
		return !slots.includes(attrName);
	},

	special_method_arity({ captures }) {
		const nameNode = captures.NAME;
		const paramsNode = captures.PARAMS;
		if (!nameNode || !paramsNode) return false;
		const name = nameNode.text ?? "";
		// Expected arities: {method_name: expected_arg_count}
		// (excluding `self`/`cls` which is always 1)
		const expected: Record<string, number> = {
			__del__: 0,
			__repr__: 0,
			__str__: 0,
			__hash__: 0,
			__bool__: 0,
			__len__: 0,
			__eq__: 1,
			__lt__: 1,
			__le__: 1,
			__gt__: 1,
			__ge__: 1,
			__ne__: 1,
		};
		const expectedCount = expected[name];
		if (expectedCount === undefined) return false; // not in our list
		// Count required params (excluding defaults)
		// biome-ignore lint/suspicious/noExplicitAny: AST iteration
		const paramCount = (paramsNode.children ?? []).filter((c: any) => {
			if (c.type !== "identifier" && c.type !== "typed_parameter") return false;
			if (c.text.includes("=")) return false;
			return true;
		}).length;
		// Expected total = expectedCount + 1 (for self/cls)
		return paramCount !== expectedCount + 1;
	},

	no_super_call({ captures }) {
		const bodyNode = captures.BODY;
		if (!bodyNode) return true;
		return !/(?<!\/\/.*)super\s*\(/.test(bodyNode.text); // NOSONAR S8786: the text of one parsed node, bounded only by the file size; quadratic on a long run of repeated `super` (#6253)
	},

	in_test_block({ captures, env }) {
		const first = Object.values(captures)[0];
		return !!first && env.navigator.isInTestBlock(first);
	},

	not_in_test_block({ captures, env }) {
		const first = Object.values(captures)[0];
		return !first || !env.navigator.isInTestBlock(first);
	},

	not_in_try_catch({ captures, env }) {
		const first = Object.values(captures)[0];
		return !first || !env.navigator.isInTryCatch(first);
	},

	in_try_catch({ captures, env }) {
		const first = Object.values(captures)[0];
		return !!first && env.navigator.isInTryCatch(first);
	},

	name_matches_param({ captures }) {
		const nameNode = captures.NAME;
		const paramNode = captures.PARAM;
		return !!nameNode && !!paramNode && nameNode.text === paramNode.text;
	},

	not_in_function({ captures, env }) {
		const first = Object.values(captures)[0];
		return (
			!first ||
			!env.navigator.isInside(first, [
				"function_definition",
				"function_declaration",
				"method_definition",
				"arrow_function",
			])
		);
	},

	check_secret_pattern({ captures }) {
		const varName = captures.VARNAME?.text ?? "";
		// Skip UPPER_CASE constants — they're module-level constants
		// (e.g. `GITHUB_TYPE_FOR_PERSONAL_API_KEY = "..."`), not secrets.
		// A constant has no lowercase letters in its name.
		if (varName === varName.toUpperCase() && /[A-Z]/.test(varName)) {
			return false;
		}
		return (
			isSecretName(varName) && hasLiteralText(captures.VALUE ?? captures.SECRET)
		);
	},

	returns_error({ captures, env }) {
		const first = Object.values(captures)[0];
		if (!first) return false;
		const funcNode = env.navigator.findParent(first, [
			"function_declaration",
			"method_declaration",
		]);
		if (!funcNode) return false;
		const signature =
			String(funcNode.text ?? "")
				.split("{", 1)[0]
				?.trim() ?? "";
		const returnPart =
			signature
				.match(
					/func\s*(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\([^)]*\)\s*(.*)$/s, // NOSONAR S8786: the text of one parsed node, bounded only by the file size; quadratic on a long run of repeated `func(` (#6253)
				)?.[1]
				?.trim() ?? "";
		return returnPart.length > 0 && /\berror\b/.test(returnPart);
	},

	python_empty_except({ captures }) {
		const bodyNode = captures.BODY;
		if (!bodyNode) return true;
		// biome-ignore lint/suspicious/noExplicitAny: tree-sitter node
		return !bodyNode.children.some(
			(c: any) =>
				c.isNamed && c.type !== "pass_statement" && c.type !== "comment",
		);
	},

	check_in_operator_types({ captures }) {
		// `in`/`not in` require __contains__, __iter__ or __getitem__. We can't
		// do real type inference from a bare identifier, so only flag when the
		// right-hand side is a literal of a type known NOT to support
		// containment (None, bool, int, float) — identifiers, strings, lists,
		// dicts, sets, tuples etc. are left alone to avoid false positives.
		const target = captures.TARGET;
		if (!target) return false;
		return ["none", "true", "false", "integer", "float"].includes(target.type);
	},

	torchscript_super_call({ captures, env }) {
		// The query only anchors on the `super()` call itself (so it can find
		// it at any nesting depth inside the method body); this filter walks
		// back up to confirm the enclosing method OR its class actually carries
		// a @torch.jit.script / @jit.script decorator.
		const call = captures.CALL;
		if (!call) return false;
		const isTorchScriptDecorated = (
			node: TreeSitterNode | null | undefined,
		): boolean => {
			const decorated = node?.parent;
			if (!decorated || decorated.type !== "decorated_definition") return false;
			// biome-ignore lint/suspicious/noExplicitAny: tree-sitter node
			return (decorated.children ?? []).some(
				(c: any) =>
					c.type === "decorator" &&
					/^@(torch\.jit\.script|jit\.script)$/.test(c.text ?? ""),
			);
		};
		const methodNode = env.navigator.findParent(call, ["function_definition"]);
		if (!methodNode) return false;
		const classNode = env.navigator.findParent(methodNode, [
			"class_definition",
		]);
		return (
			isTorchScriptDecorated(methodNode) || isTorchScriptDecorated(classNode)
		);
	},

	exit_params_insufficient({ captures }) {
		// __exit__ must accept (self, exc_type, exc_value, traceback) — 4 named
		// parameters total. The query captures the whole `parameters` node
		// rather than binding each slot individually: tree-sitter's optional
		// (`?`) quantifiers on consecutive anchored siblings match every valid
		// sub-alignment (e.g. self+exc_type alone, or self+exc_type+exc_value),
		// not just the maximal one, so per-slot captures produce spurious
		// duplicate/partial matches for a single, fully-correct signature.
		// Counting named children of the whole node sidesteps that entirely.
		const params = captures.PARAMS;
		if (!params) return true;
		// biome-ignore lint/suspicious/noExplicitAny: tree-sitter node
		const named = (params.children ?? []).filter((c: any) => c.isNamed);
		// `def __exit__(self, *args)` / `(self, *exc_info)` are valid: the splat
		// absorbs the whole exception triple, so it satisfies every remaining
		// slot no matter how few named children the node has.
		if (
			named.some(
				(c) =>
					c.type === "list_splat_pattern" ||
					c.type === "dictionary_splat_pattern",
			)
		) {
			return false;
		}
		return named.length < 4;
	},

	ruby_empty_rescue({ captures }) {
		const bodyNode = captures.BODY;
		if (!bodyNode) return true;
		// biome-ignore lint/suspicious/noExplicitAny: tree-sitter node
		return !bodyNode.children.some(
			(c: any) =>
				c.isNamed && !["comment", "nil", "nil_literal"].includes(c.type),
		);
	},

	ts_command_injection_sink({ captures }) {
		return (
			captures.MOD?.text === "child_process" &&
			/^(exec|execSync)$/.test(captures.FN?.text ?? "")
		);
	},

	ts_sql_injection_sink({ captures, rootNode }) {
		const template = captures.TEMPLATE?.text ?? "";
		// Inspect only the template's raw prefix. Leading SQL comments are
		// ignored; comments and unrelated strings elsewhere cannot satisfy it.
		const rawPrefix = template
			.replace(/^`/, "")
			.replace(/`$/, "")
			.replace(/^(?:\s|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))*/, "");
		if (TYPESCRIPT_SQL_PREFIX_RE.test(rawPrefix)) return true;

		if (!rootNode || !captures.OBJ) return false;
		let imported = TYPESCRIPT_SQL_IMPORTS.get(rootNode);
		if (!imported) {
			const names = new Set<string>();
			const stack = [rootNode];
			while (stack.length > 0) {
				const node = stack.pop();
				if (!node) continue;
				if (node.type === "import_statement") {
					const source = node.childForFieldName?.("source")?.text ?? "";
					const packageName = source.replace(/^['"]|['"]$/g, "");
					const isKnown = [...TYPESCRIPT_SQL_KNOWN_PACKAGES].some(
						(pkg) => packageName === pkg || packageName.startsWith(`${pkg}/`),
					);
					if (isKnown) {
						const importStack = [node];
						while (importStack.length > 0) {
							const importNode = importStack.pop();
							if (!importNode) continue;
							if (
								importNode.type === "identifier" ||
								importNode.type === "import_specifier"
							) {
								names.add(importNode.text);
							}
							importStack.push(...importNode.children);
						}
					}
				}
				stack.push(...node.children);
			}
			const declarations = new Map<string, TreeSitterNode>();
			const declarationStack = [rootNode];
			while (declarationStack.length > 0) {
				const node = declarationStack.pop();
				if (!node) continue;
				if (node.type === "variable_declarator") {
					const name = node.childForFieldName?.("name")?.text;
					const value = node.childForFieldName?.("value");
					if (name && value) declarations.set(name, value);
				}
				declarationStack.push(...node.children);
			}
			const resolvesKnownValue = (
				node: TreeSitterNode,
				seen = new Set<string>(),
			): boolean => {
				if (node.type === "identifier") {
					if (names.has(node.text)) return true;
					if (seen.has(node.text)) return false;
					const value = declarations.get(node.text);
					if (!value) return false;
					seen.add(node.text);
					return resolvesKnownValue(value, seen);
				}
				if (node.type === "await_expression") {
					const value = node.children.find((child) => child.isNamed);
					return value ? resolvesKnownValue(value, seen) : false;
				}
				if (node.type === "new_expression") {
					const ctor = node.childForFieldName?.("constructor");
					return ctor ? resolvesKnownValue(ctor, seen) : false;
				}
				if (node.type === "call_expression") {
					const fn = node.childForFieldName?.("function");
					return fn ? resolvesKnownValue(fn, seen) : false;
				}
				return false;
			};
			let changed = true;
			while (changed) {
				changed = false;
				for (const [name, value] of declarations) {
					if (!names.has(name) && resolvesKnownValue(value)) {
						names.add(name);
						changed = true;
					}
				}
			}
			imported = names;
			TYPESCRIPT_SQL_IMPORTS.set(rootNode, imported);
		}

		const resolvesToKnownClient = (node: TreeSitterNode): boolean => {
			if (node.type === "identifier") return imported.has(node.text);
			if (node.type === "await_expression") {
				const value = node.children.find((child) => child.isNamed);
				return value ? resolvesToKnownClient(value) : false;
			}
			if (node.type === "new_expression") {
				const ctor = node.childForFieldName?.("constructor");
				return ctor ? resolvesToKnownClient(ctor) : false;
			}
			if (node.type === "call_expression") {
				const fn = node.childForFieldName?.("function");
				return fn ? resolvesToKnownClient(fn) : false;
			}
			return false;
		};
		return resolvesToKnownClient(captures.OBJ);
	},

	ts_ssrf_sink({ captures, rootNode }) {
		const fn = captures.FN?.text ?? "";
		const obj = captures.OBJ?.text ?? "";
		const urlText = captures.URL?.text ?? "";
		const allowedFns = new Set([
			"fetch",
			"request",
			"get",
			"post",
			"put",
			"patch",
			"delete",
		]);
		if (!allowedFns.has(fn)) return false;
		// Only flag when the URL argument looks like it could carry external
		// input: member expressions (req.url, ctx.query.x) or identifiers
		// whose names suggest user/external provenance. Plain generic names
		// like `url` or `path` in internal download utilities produce too
		// many false positives — those need data-flow analysis to resolve.
		const looksLikeExternalInput =
			urlText.includes(".") ||
			/user|external|remote|input|target|webhook|callback|redirect|untrusted|arbitrary/i.test(
				urlText,
			);
		if (!looksLikeExternalInput) return false;
		const sinkObject = obj
			? new Set([
					"axios",
					"http",
					"https",
					"got",
					"request",
					"superagent",
					"undici",
				]).has(obj)
			: fn === "fetch";
		if (!sinkObject) return false;
		// The two exemptions below read the file's bindings, so the name
		// checks above run first: they rule out most `map.get(key)` calls
		// without any tree walk (#6586).
		// A bare identifier that provably resolves (in this file) to a
		// `const` initialized with a fixed string/template literal is a
		// genuinely fixed URL — exempt it regardless of naming
		// convention (SCREAMING_SNAKE_CASE proves nothing about
		// provenance; see #963). Anything we cannot definitively prove
		// is reported, so
		// member expressions, non-literal consts, reassigned
		// bindings, and unresolved identifiers all keep being
		// evaluated for taint as before — a false positive here is
		// acceptable, a missed SSRF is not.
		if (
			rootNode &&
			captures.URL?.type === "identifier" &&
			resolvesToFileLiteralConst(urlText, rootNode)
		) {
			return false;
		}
		// `fetch(u.toString())` / `fetch(u.href)` where `u` is a file-local
		// `const u = new URL(<literalPath>, <fixedBase>)`. The origin+path are
		// fully fixed; dynamic query params set later via
		// `u.searchParams.set(...)` don't control the destination. Anything we
		// cannot prove fixed (param/env/member/tainted base) still fires. See
		// #1000.
		if (rootNode && captures.URL) {
			const urlVar = newUrlBaseVarName(captures.URL);
			if (urlVar && resolvesToFixedNewUrlConst(urlVar, rootNode)) {
				return false;
			}
		}
		return true;
	},

	ts_weak_hash_algorithm({ captures }) {
		return (
			captures.FN?.text === "createHash" &&
			/^(md5|sha1)$/i.test(captures.ALG?.text ?? "")
		);
	},

	ts_insecure_random_source({ captures }) {
		if (captures.OBJ?.text !== "Math" || captures.FN?.text !== "random")
			return false;
		// Only flag when the result flows into a security-sensitive binding.
		// Walk up from the `Math.random()` call so chained forms such as
		// `Math.random().toString(36)` are still attributed to their binding.
		const varName = enclosingBindingName(captures.CALL ?? captures.VAR);
		return /token|secret|password|key|nonce|salt|csrf|auth|session|credential|hash|otp|pin/i.test(
			varName,
		);
	},

	ts_detached_async_call({ captures }) {
		return /(Async$|fetch$|request$)/.test(captures.FN?.text ?? "");
	},

	incomplete_assertion({ captures }) {
		const expectNode = captures.EXPECT;
		if (!expectNode) return false;
		const CHAI_PROPERTY_ASSERTIONS = new Set([
			"true",
			"false",
			"null",
			"undefined",
			"empty",
			"NaN",
			"finite",
			"exist",
			"arguments",
			"extensible",
			"sealed",
			"frozen",
			"locked",
		]);
		// The expect identifier is inside a call_expression. Walk up past that
		// call_expression to the container that determines if it's a complete
		// assertion or an incomplete one.
		let current: TreeSitterNode | null | undefined = expectNode.parent;
		if (!current) return false;
		current = current.parent; // skip the expect(...) call_expression
		if (!current) return false;
		// Bare expect(foo); or return expect(foo);
		if (
			current.type === "expression_statement" ||
			current.type === "return_statement"
		)
			return true;
		let lastPropertyName: string | null = null;
		while (current && current.type === "member_expression") {
			const propNode = current.children?.find(
				(c: any) => c.type === "property_identifier",
			);
			if (propNode) lastPropertyName = propNode.text;
			const parent: TreeSitterNode | null | undefined = current.parent;
			if (!parent) return false;
			if (
				parent.type === "expression_statement" ||
				parent.type === "return_statement"
			) {
				if (lastPropertyName && CHAI_PROPERTY_ASSERTIONS.has(lastPropertyName))
					return false;
				return true;
			}
			if (parent.type === "call_expression") return false;
			current = parent;
		}
		return false;
	},

	py_command_injection_sink({ captures }) {
		const mod = captures.MOD?.text ?? "";
		const fn = captures.FN?.text ?? "";
		const kw = captures.KW?.text ?? "";
		return (
			(mod === "os" && /^(system|popen)$/.test(fn)) ||
			(mod === "subprocess" &&
				/^(run|Popen|call|check_output|check_call)$/.test(fn) &&
				kw === "shell")
		);
	},

	go_command_injection_sink({ captures }) {
		return (
			captures.PKG?.text === "exec" &&
			/^(Command|CommandContext)$/.test(captures.FN?.text ?? "") &&
			/^"(sh|bash|zsh|cmd|powershell|pwsh)"$/.test(
				captures.SHELL?.text ?? "",
			) &&
			/^"(-c|\/c)"$/.test(captures.FLAG?.text ?? "")
		);
	},

	ruby_command_injection_sink({ captures }) {
		return /^(system|exec|spawn|popen|capture3|capture2|capture2e)$/.test(
			captures.FN?.text ?? "",
		);
	},

	py_ssrf_sink({ captures }) {
		return (
			captures.MOD?.text === "requests" &&
			/^(get|post|put|patch|delete|request|head|options)$/.test(
				captures.FN?.text ?? "",
			)
		);
	},

	py_path_traversal_sink({ captures }) {
		return /^(open|read_text|read_bytes|write_text|write_bytes|remove|unlink|rmdir)$/.test(
			captures.FN?.text ?? "",
		);
	},

	go_path_traversal_sink({ captures }) {
		return (
			/^(os|ioutil)$/.test(captures.PKG?.text ?? "") &&
			/^(Open|OpenFile|ReadFile|WriteFile|Create|Remove|RemoveAll)$/.test(
				captures.FN?.text ?? "",
			)
		);
	},

	py_sql_injection_sink({ captures, rootNode }) {
		const fn = captures.FN?.text ?? "";
		if (!PYTHON_SQL_SINK_METHODS.has(fn)) return false;

		const sqlNode = captures.SQL;
		const receiver = captures.OBJ;

		// Pre-existing exemptions — kept verbatim so no current user
		// regresses (#2577 review): an unannotated session receiver, and a
		// statement-builder call in argument position.
		if (fn === "execute" && isLikelySqlAlchemyReceiver(receiver?.text ?? "")) {
			return false;
		}
		if (sqlNode && isSafeSqlAlchemyExpressionCall(sqlNode)) {
			return false;
		}

		// #2576: a receiver PROVEN to be a sqlalchemy Session/AsyncSession.
		// `Session.query` takes entity classes and `Session.execute` a
		// statement object (a builder call, or a name bound to one —
		// `stmt = select(User)`, which the check above cannot see). Neither
		// suppression may swallow composed SQL text (#2577 review F1/F2).
		if (isProvenSqlAlchemySessionReceiver(receiver, rootNode)) {
			if (
				fn === "query" &&
				isSqlAlchemyEntityQueryArgument(sqlNode, rootNode)
			) {
				return false;
			}
			if (
				fn === "execute" &&
				isSqlAlchemyStatementArgument(sqlNode, rootNode)
			) {
				return false;
			}
		}

		// #2576: psycopg `sql.SQL("...").format(sql.Identifier(...))`.
		if (isSafePsycopgIdentifierComposition(sqlNode, rootNode)) {
			return false;
		}
		return true;
	},

	go_sql_injection_sink({ captures }) {
		return (
			/^(Query|QueryContext|QueryRow|QueryRowContext|Exec|ExecContext)$/.test(
				captures.DBFN?.text ?? "",
			) &&
			captures.FMTPKG?.text === "fmt" &&
			captures.FMTFN?.text === "Sprintf"
		);
	},

	py_insecure_deserialization_sink({ captures }) {
		return (
			/^(pickle|yaml)$/.test(captures.MOD?.text ?? "") &&
			/^(load|loads|unsafe_load)$/.test(captures.FN?.text ?? "")
		);
	},

	ruby_insecure_deserialization_sink({ captures }) {
		return (
			/^(Marshal|YAML|Psych)$/.test(captures.MOD?.text ?? "") &&
			/^(load|unsafe_load)$/.test(captures.FN?.text ?? "")
		);
	},

	match_captures({ postFilterParams, captures }) {
		// Generic filter: each key in postFilterParams is a capture name,
		// value is a regex string. All must match.
		for (const [captureName, pattern] of Object.entries(
			postFilterParams ?? {},
		)) {
			const node = captures[captureName];
			if (!node) return false;
			if (!new RegExp(pattern as string).test(node.text)) return false;
		}
		return true;
	},

	case_range_single_value({ captures }) {
		const start = captures.START?.text ?? "";
		const end = captures.END?.text ?? "";
		return start === end;
	},

	goto_jumps_backward({ captures }) {
		const label = captures.LABEL;
		const gotoNode = captures.GOTO;
		if (!label || !gotoNode) return false;
		return label.startIndex < gotoNode.startIndex;
	},

	goto_targets_inner_block({ captures }) {
		const target = captures.TARGET;
		if (!target) return false;
		// A goto targets an inner block if its label is inside a
		// compound_statement that is nested inside another compound_statement.
		let depth = 0;
		let node: TreeSitterNode | null | undefined = target.parent;
		while (node) {
			if (node.type === "compound_statement") depth++;
			node = node.parent;
		}
		return depth >= 2;
	},

	c_memset_sensitive_arg({ captures }) {
		const callNode = captures.CALL;
		if (!callNode || callNode.type !== "call_expression") return false;
		// Find the first argument in the argument_list
		const argList = callNode.children?.find(
			(c: any) => c.type === "argument_list",
		);
		if (!argList) return false;
		// First named child after the opening paren is the first arg
		const firstArg = argList.children?.find((c: any) => c.isNamed);
		if (!firstArg) return false;
		const argName = firstArg.text ?? "";
		return /password|secret|key|token|credential|auth|private|passwd|pin|salt|nonce|iv|seed/i.test(
			argName,
		);
	},

	c_stdlib_name({ captures }) {
		const name = captures.NAME?.text ?? "";
		const STDLIB_NAMES = new Set([
			"malloc",
			"calloc",
			"realloc",
			"free",
			"alloca",
			"printf",
			"fprintf",
			"sprintf",
			"snprintf",
			"vprintf",
			"vfprintf",
			"vsprintf",
			"vsnprintf",
			"scanf",
			"fscanf",
			"sscanf",
			"vscanf",
			"vfscanf",
			"vsscanf",
			"strcpy",
			"strncpy",
			"strcat",
			"strncat",
			"strcmp",
			"strncmp",
			"strlen",
			"strchr",
			"strrchr",
			"strstr",
			"strerror",
			"memcpy",
			"memmove",
			"memset",
			"memcmp",
			"memchr",
			"fopen",
			"fclose",
			"fread",
			"fwrite",
			"fgets",
			"fputs",
			"getc",
			"putc",
			"getchar",
			"putchar",
			"exit",
			"abort",
			"assert",
			"errno",
			"abs",
			"labs",
			"llabs",
			"div",
			"ldiv",
			"lldiv",
			"atoi",
			"atol",
			"atoll",
			"strtol",
			"strtoll",
			"strtoul",
			"strtoull",
			"strtod",
			"strtof",
			"strtold",
			"qsort",
			"bsearch",
			"time",
			"clock",
			"difftime",
			"mktime",
			"strftime",
			"getenv",
			"setenv",
			"putenv",
			"system",
			"isalpha",
			"isdigit",
			"isalnum",
			"isspace",
			"isupper",
			"islower",
			"toupper",
			"tolower",
			"sizeof",
			"offsetof",
			"NULL",
			"EXIT_SUCCESS",
			"EXIT_FAILURE",
		]);
		return STDLIB_NAMES.has(name);
	},

	c_octal_literal({ captures }) {
		const num = captures.NUM?.text ?? "";
		return /^0[0-7]+$/.test(num);
	},

	c_noreturn_attr({ captures }) {
		const attr = captures.ATTR?.text ?? "";
		return attr === "noreturn";
	},

	c_label_in_switch({ captures }) {
		const stmt = captures.STMT;
		if (!stmt) return false;
		let node: TreeSitterNode | null | undefined = stmt.parent;
		while (node) {
			if (node.type === "switch_statement") return true;
			node = node.parent;
		}
		return false;
	},
};

/** Whether the rule's post-filter keeps the match. */
export function evaluatePostFilter(
	postFilter: string,
	// biome-ignore lint/suspicious/noExplicitAny: untyped per-filter config
	postFilterParams: any,
	captures: Record<string, TreeSitterNode>,
	rootNode: TreeSitterNode | undefined,
	invocationState: { reactContext?: boolean } | undefined,
	env: PostFilterEnv,
): boolean {
	// `hasOwn`: a rule may name `constructor`, which every object inherits.
	const filter = Object.hasOwn(POST_FILTERS, postFilter)
		? POST_FILTERS[postFilter]
		: undefined;
	if (!filter) {
		// A rule whose post_filter has no implementation cannot honour its
		// own definition, so DROP the match instead of reporting every raw
		// structural hit. Failing open here made `duplicate-function-arg`
		// (`same_param_name`, unimplemented) fire on 59 of 60 files that
		// contain no duplicate parameter at all.
		env.reportMissing(postFilter);
		return false;
	}
	return filter({
		postFilter,
		postFilterParams,
		captures,
		rootNode,
		invocationState,
		env,
	});
}
