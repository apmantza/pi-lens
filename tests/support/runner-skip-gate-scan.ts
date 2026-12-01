/**
 * Detector behind the skip-gate half of
 * `tests/config/runner-config-presence-census.test.ts` (#5830): which dispatch
 * runner modules can skip a file for a reason `effective_config` has to ask,
 * so that each one declares the predicate the report asks.
 *
 * Fail closed (AGENTS.md shape 34/69): a reason is a GATE reason when the
 * module spells it, and any skip reason the scan cannot resolve to a known
 * literal is treated as a gate too. It reads the AST, never text, so a comment
 * naming a reason is not a hit.
 *
 * STATE TABLE (every form not named as admitted is a member):
 *
 * | form in a module                                                     | verdict             |
 * |----------------------------------------------------------------------|---------------------|
 * | string (or substitution-free template) equal to a gate reason, in any | gate hit            |
 * |   position: call argument, property value, constant, type, array      |                     |
 * | `skipped(<string literal>)`, a non-gate reason                        | admitted            |
 * | `skipped(<anything else>)`: identifier, ternary, call, template       | unresolved (member) |
 * | `skipped` imported from `types` unaliased, then used other than as a  | unresolved (member) |
 * |   direct callee (alias, value, argument, shorthand)                   |                     |
 * | `skipped` imported under another name, `types` imported as a whole    | unresolved (member) |
 * |   module, or loaded by `import()` / `require()`                       |                     |
 * | a call whose callee is a binding initialized from the bare `require`  | unresolved (member) |
 * |   identifier (`const __require = require`), or a member `.require()`  |                     |
 * |   / `.import()` callee — the loader under another spelling (#5875 F4) |                     |
 * | an identifier `skipped` in a module that does not import it from      | admitted (a local   |
 * |   `types` (a local binding such as `const skipped = ...`)             |   binding)          |
 * | `skipReason: <string literal>`, a non-gate reason, with or without    | admitted            |
 * |   `as const` / `satisfies` / parentheses                              |                     |
 * | `skipReason: <anything else>`, a shorthand `{ skipReason }`, a key    | unresolved (member) |
 * |   spelled by a computed expression, `x.skipReason = <non-literal>`,   |                     |
 * |   `x["skipReason"] = <non-literal>`, or a computed assignment target  |                     |
 * |   `x[key] = <non-literal>` — the pair branch's twin (#5875 F5)        |                     |
 * | a computed assignment target beside a literal value                   | admitted (the       |
 * |   (`x[key] = "not-installed"`)                                        |   whole-module      |
 * |                                                                       |   string scan reads |
 * |                                                                       |   every literal)    |
 * | a reason built in a module outside `clients/dispatch/runners/`        | not read (residual) |
 *
 * The gate reasons and the predicate a definition must declare for each are
 * {@link GATE_PREDICATE}; an unresolved reason needs `policySkip`, because a
 * computed reason is the answer of the predicate the report asks.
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
	/** Why a skip reason in the module could not be resolved to a literal. */
	readonly unresolved: readonly string[];
}

/** The module that exports `skipped`: `../types.js` from a runner, `./types.js` beside it. */
const TYPES_MODULE = /(?:^|\/)types(?:\.js)?$/;

const WRAPPERS = new Set<string>([
	"as_expression",
	"satisfies_expression",
	"parenthesized_expression",
	"non_null_expression",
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

function stringValue(rawNode: SgNode): string | undefined {
	const node = unwrap(rawNode);
	const kind = node.kind();
	if (kind === "string") return node.text().slice(1, -1);
	if (kind === "template_string" && !node.text().includes("${")) {
		return node.text().slice(1, -1);
	}
	return undefined;
}

const isStringLiteral = (node: SgNode | null | undefined): boolean =>
	node !== null && node !== undefined && stringValue(node) !== undefined;

/**
 * Bindings that hold the `require` loader itself (`const __require = require`),
 * collected before the main pass so a call through one is unresolved wherever
 * it sits (#5875 F4): the value it returns is whatever the call loaded, and
 * `types` is a reachable answer the scan cannot rule out.
 */
function loaderAliasesOf(root: SgNode): Set<string> {
	const aliases = new Set<string>();
	for (const binding of root.findAll({
		rule: {
			any: [{ kind: "variable_declarator" }, { kind: "assignment_expression" }],
		},
	})) {
		const value = binding.field("value");
		if (value?.kind() !== "identifier" || value.text() !== "require") continue;
		const name = binding.field("name")?.text();
		if (name) aliases.add(name);
	}
	return aliases;
}

/** The one place a `skipReason` key is read: a bare or quoted property name. */
function keyIsSkipReason(key: SgNode): boolean {
	const kind = key.kind();
	if (kind === "property_identifier") return key.text() === "skipReason";
	return kind === "string" && stringValue(key) === "skipReason";
}

/** The reasons a runner module spells and the forms it hides them behind. */
export function skipGateScan(source: string): SkipGateScan {
	const reasons = new Set<string>();
	const unresolved = new Set<string>();
	const root = parse(Lang.TypeScript, source).root();
	const loaderAliases = loaderAliasesOf(root);
	// `skipped` is the types helper only where the module imports it by name.
	let importsSkipped = false;
	for (const statement of root.findAll({
		rule: { kind: "import_statement" },
	})) {
		const specifier = statement.field("source")?.text().slice(1, -1) ?? "";
		if (!TYPES_MODULE.test(specifier)) continue;
		if (statement.find({ rule: { kind: "namespace_import" } })) {
			unresolved.add("`types` imported as a whole module");
		}
		for (const named of statement.findAll({
			rule: { kind: "import_specifier" },
		})) {
			if (named.field("name")?.text() !== "skipped") continue;
			if (named.field("alias"))
				unresolved.add("`skipped` imported under another name");
			else importsSkipped = true;
		}
	}
	for (const node of root.findAll({
		rule: {
			any: [
				{ kind: "call_expression" },
				{ kind: "string" },
				{ kind: "template_string" },
				{ kind: "identifier", regex: "^skipped$" },
				{ kind: "pair" },
				{ kind: "shorthand_property_identifier", regex: "^skipReason$" },
				{ kind: "assignment_expression" },
			],
		},
	})) {
		const kind = node.kind();
		if (kind === "call_expression") {
			const fn = node.field("function");
			const name = fn?.text() ?? "";
			const arg = node.field("arguments")?.child(1);
			const specifier = arg ? stringValue(arg) : undefined;
			// A loader call keeps its unresolved verdict on every spelling:
			// the bare `require`/`import()`, a call through a binding that
			// holds one (#5875 F4), and a member callee that names one.
			const isLoaderCall =
				name === "import" ||
				name === "require" ||
				(fn?.kind() === "identifier" && loaderAliases.has(name)) ||
				(fn?.kind() === "member_expression" &&
					(fn.field("property")?.text() === "require" ||
						fn.field("property")?.text() === "import"));
			if (!isLoaderCall) continue;
			if (specifier === undefined || TYPES_MODULE.test(specifier)) {
				unresolved.add("`types` loaded by `import()` or `require()`");
			}
		} else if (kind === "string" || kind === "template_string") {
			const value = stringValue(node);
			if (value !== undefined && Object.hasOwn(GATE_PREDICATE, value)) {
				reasons.add(value);
			}
		} else if (kind === "identifier") {
			const parent = node.parent();
			if (parent?.kind() === "import_specifier" || !importsSkipped) continue;
			const isCallee =
				parent?.kind() === "call_expression" &&
				parent.field("function")?.id() === node.id();
			if (!isCallee) {
				unresolved.add("`skipped` used other than as a direct callee");
			} else if (!isStringLiteral(parent?.field("arguments")?.child(1))) {
				unresolved.add("`skipped(...)` with a reason that is not a literal");
			}
		} else if (kind === "pair") {
			const key = node.field("key");
			const value = node.field("value");
			if (!key || !value) continue;
			if (key.kind() === "computed_property_name") {
				// A key spelled by an expression may be `skipReason`.
				if (!isStringLiteral(value)) {
					unresolved.add("a computed key beside a value that is not a literal");
				}
			} else if (keyIsSkipReason(key) && !isStringLiteral(value)) {
				unresolved.add("`skipReason` set to a value that is not a literal");
			}
		} else if (kind === "shorthand_property_identifier") {
			unresolved.add("`skipReason` set by shorthand");
		} else if (kind === "assignment_expression") {
			const left = node.field("left");
			const right = node.field("right");
			if (left?.kind() === "subscript_expression") {
				// The pair branch's twin (#5875 F5): a target spelled by an
				// expression may be `skipReason`, so only a literal value on it is
				// admitted — the whole-module string scan already read every
				// literal, and a non-literal value could be the gate's answer. A
				// literal index falls through to the named check below.
				const index = left.field("index");
				if (index && !isStringLiteral(index) && !isStringLiteral(right)) {
					unresolved.add(
						"a computed assignment target beside a value that is not a literal",
					);
					continue;
				}
			}
			const target =
				left?.kind() === "member_expression"
					? left.field("property")
					: left?.kind() === "subscript_expression"
						? left.field("index")
						: undefined;
			const named =
				target !== undefined &&
				target !== null &&
				(target.text() === "skipReason" ||
					stringValue(target) === "skipReason");
			if (named && !isStringLiteral(right)) {
				unresolved.add("`skipReason` assigned a value that is not a literal");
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
