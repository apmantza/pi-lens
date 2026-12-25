/**
 * #6166: no source outside `clients/env-utils.ts` turns environment text into a
 * number.
 *
 * ## The recurrence this guards
 *
 * `clients/env-utils.ts` owns how a `PI_LENS_*` value becomes a number
 * (`nonNegativeIntEnv`, `positiveIntEnv`), yet 40 sites in 19 files (seven of
 * them through a `const raw = process.env.X` alias) parsed their own with
 * `Number(process.env.X)` or `Number.parseInt(process.env.X ?? "d", 10)` and a
 * guard of their own, so one input gave a different answer depending on which
 * knob the user set: `PI_LENS_TOOLCALL_TOUCH_MS=12ms` was 12 and
 * `PI_LENS_LSP_NOTIFY_BUDGET_MS=12ms` was ignored; `PI_LENS_INSTALL_TIMEOUT_MS=-5`
 * was a lock age already past. The defect shape is AGENTS.md shape 83 (a rule
 * re-derived beside its owner). On `ccc4c7ad25` this census reports 42 hits
 * (the 40 plus the two admitted below); it is red there and green here.
 *
 * ## Fail closed: the population is every numeric coercion of environment text
 *
 * A guard that lists the spellings `Number(process.env.PI_LENS_` and
 * `parseInt(process.env.PI_LENS_` finds the next spelling the way every
 * enumerated gate does (AGENTS.md shape 69): `const raw = process.env.X;
 * Number(raw)`, `const { X } = process.env`, a `Number.parseInt` kept in a
 * `const`, a helper that parses its parameter. So the census reads the code's
 * structure (an AST, so a comment or a string that quotes the needle can
 * neither satisfy nor excuse it) and judges two facts:
 *
 * 1. a name is TAINTED when it is bound from an expression that mentions
 *    `process.env`/`process[...]` or another tainted name: a `const`/`let`
 *    initializer, a destructuring pattern, an assignment, a parameter default,
 *    a parameter of a same-file function that is called with a tainted
 *    argument, and the name of a function that returns a tainted value;
 * 2. a numeric COERCER is `Number`, `parseInt`, `parseFloat`, `isNaN`,
 *    `isFinite`, `BigInt`, any member of `Number`, `Math` or `globalThis`
 *    reached by `.` or `[...]`, and any name bound to one of them.
 *
 * ## STATE TABLE (written before the detector)
 *
 * | form                                                              | read as |
 * | ----------------------------------------------------------------- | ------- |
 * | a coercer called with an argument that IS environment text: a     | HIT     |
 * |   property of `process.env`/`process[...]`, a tainted name, a     |         |
 * |   `??`/`||`/ternary branch, a template or array holding one, or  |         |
 * |   a text method (`TEXT_METHODS`) of one; direct, aliased,         |         |
 * |   destructured, through a same-file helper                        |         |
 * | a coercer passed as a value to a call on a tainted receiver       | HIT     |
 * |   (`raw.split(",").map(Number)`)                                  |         |
 * | unary `+`, `-`, `~` or a binary `* / % - \| & ^ << >> >>> **` with  | HIT     |
 * |   a tainted operand                                               |         |
 * | `toPositiveFinite(<env>)`: the owner's float coercer, for numbers | HIT     |
 * |   a config file or an option already holds; the owner's READERS   |         |
 * |   take the name of the variable, never its text                   |         |
 * | `toPositiveFinite` imported under another name                    | HIT     |
 * | a comparison, `.trim()`, `=== "1"`, a path or string use          | no hit  |
 * | everything else that coerces (a coercer this list does not name)  | not read|
 *
 * The last row is the stated residual: a coercer outside the list (`JSON.parse`,
 * an `Intl` call) is not seen. The first rows are closed over the coercers a
 * numeric knob can be parsed with; what they miss is listed below.
 *
 * The first row classifies by SHAPE, not by containment. These spellings of
 * environment text pass (live population 0, PR #6202 verify-r3 F5, F8, F13,
 * F15): a method outside `TEXT_METHODS` (`.charAt(0)`, `.match(/\d+/)?.[0]`,
 * an index into `.split(":")`), a namespace import of the owner
 * (`eu.toPositiveFinite(env)`), a coercer reached by `.call`, `.apply`, `.bind`
 * or `Reflect.apply`, a coercer destructured from `Math`, two same-named
 * helpers in different scopes, `import { env } from "node:process"`,
 * `const { env } = process`, `globalThis.process.env`, `this.raw`,
 * `Object.assign({}, process.env)` and a helper in another file.
 *
 * Every hit outside the admission table below is a failure. A row of the table
 * pins its file's exact hit count, so a new hit and a stale row each red.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseNodes, walkAst } from "../support/ast-census.js";
import {
	assertNonEmptyScan,
	listSourceFiles,
	relativePosix,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";
import { currentPeakRssMb, reportPeakRss } from "../support/worker-peak-rss.js";

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/** The owner: the one module allowed to coerce environment text. */
const OWNER = "clients/env-utils.ts";

/**
 * The owner's `toPositiveFinite` counts too: a consumer that hands it
 * environment text has written a second rule beside the readers (it kept
 * fractions and read `12ms` as the default while the readers read it as 12; 14
 * sites did until #6166's last fold).
 */
const COERCER_NAMES = new Set([
	"Number",
	"parseInt",
	"parseFloat",
	"isNaN",
	"isFinite",
	"BigInt",
	"toPositiveFinite",
]);
const COERCER_NAMESPACES = new Set(["Number", "Math", "globalThis", "global"]);
const ARITHMETIC = new Set([
	"*",
	"/",
	"%",
	"-",
	"|",
	"&",
	"^",
	"<<",
	">>",
	">>>",
	"**",
]);
const UNARY = new Set(["+", "-", "~"]);

/**
 * One admitted reader. The admission names the EXACT hit (its normalised text)
 * and the text of the declarator its input comes from, never only a file and a
 * count: a count admits any single coercion in the file, so `Number(parentPidRaw)`
 * swapped for `Number(process.env.PI_LENS_TIMEOUT_MS)` kept the census green
 * (shape 36, a baseline that launders a new member in place of the old).
 *
 * The declarator check is textual: that text appears exactly once in the file.
 * It does not resolve the hit's identifier through scope, so a same-named
 * shadow inside the admitted file passes (accepted residual, PR #6202 F21).
 */
interface Admission {
	/** The whitespace-normalised text of each admitted hit, in source order. */
	readonly hits: readonly string[];
	/** The declarator text (`name = value`, normalised) that must appear once. */
	readonly binding: string;
	readonly reason: string;
}

/**
 * Hits the census admits, by file. Each is a reader that is NOT a plain number
 * knob: it answers more than a number, so it cannot ride
 * `nonNegativeIntEnv`/`positiveIntEnv`.
 */
const ADMITTED: Readonly<Record<string, Admission>> = {
	"clients/safe-spawn.ts": {
		hits: ["Number(env.GIT_CONFIG_COUNT ?? 0)", "Number.isInteger(count)"],
		binding: "count = Number(env.GIT_CONFIG_COUNT ?? 0)",
		reason:
			"GIT_CONFIG_COUNT is git's own variable (not a PI_LENS_* knob), read from the environment built for one child; a value that is not a count is left for git to refuse, where a default-bearing reader would overwrite the caller's entries",
	},
	"clients/subagent-mode.ts": {
		hits: ["Number(parentPidRaw)"],
		binding: "parentPidRaw = process.env.PI_SUBAGENT_PARENT_PID || undefined",
		reason:
			"PI_SUBAGENT_PARENT_PID is a process id the pi-subagents host hands over (not a PI_LENS_* knob), checked as a safe positive integer on the next lines; a leading-integer or default-bearing reader would turn a malformed pid into a live one",
	},
};

export interface Hit {
	line: number;
	form: string;
	text: string;
}

type Node = ReturnType<typeof parseNodes>[number];

function textOf(node: Node | null | undefined): string {
	return node?.text() ?? "";
}

/** `process.env` itself, or `process[...]` (computed, so fail closed). */
function isProcessEnvBag(node: Node): boolean {
	const kind = String(node.kind());
	if (kind === "member_expression") {
		return (
			textOf(node.field("object")) === "process" &&
			textOf(node.field("property")) === "env"
		);
	}
	if (kind === "subscript_expression") {
		return textOf(node.field("object")) === "process";
	}
	return false;
}

/** The named children of a node: the one child read in this census. */
function kids(node: Node | null | undefined): Node[] {
	return node ? node.namedChildren() : [];
}

/** Every identifier name bound by a pattern (a name, a destructuring, a default). */
function boundNames(node: Node | null | undefined): string[] {
	if (!node) return [];
	const kind = String(node.kind());
	if (kind === "identifier" || kind === "shorthand_property_identifier_pattern")
		return [node.text()];
	const names: string[] = [];
	for (const child of kids(node)) {
		// A pair pattern `{ key: name }` binds `name`, never `key`.
		if (kind === "pair_pattern" && child === node.field("key")) continue;
		names.push(...boundNames(child));
	}
	return names;
}

function isDestructuring(node: Node | null | undefined): boolean {
	const kind = String(node?.kind());
	return kind === "object_pattern" || kind === "array_pattern";
}

const SCOPE_KINDS = new Set([
	"function_declaration",
	"function_expression",
	"function",
	"arrow_function",
	"method_definition",
	"generator_function",
	"generator_function_declaration",
	"program",
]);

/** The scope keys enclosing `node`, nearest first (a scope node counts itself). */
function scopeChain(node: Node): string[] {
	const chain: string[] = [];
	let current: Node | null = node;
	while (current) {
		const kind = String(current.kind());
		if (SCOPE_KINDS.has(kind))
			chain.push(String(current.range().start.index) + ":" + kind);
		current = current.parent();
	}
	return chain;
}

/**
 * Names keyed by the function scope that binds them, so a `raw` tainted in one
 * function never taints a `raw` in another (a whole file shares dozens of them).
 * A lookup walks the enclosing scopes, so a closure still sees its outer names.
 */
class ScopedNames {
	private readonly entries = new Set<string>();
	/** Binds `name` in the scope enclosing `site`. */
	add(site: Node, name: string): void {
		const [scope] = scopeChain(site);
		if (scope !== undefined) this.entries.add(scope + "|" + name);
	}
	/** Binds `name` in every scope enclosing `site` (an assignment's target). */
	addEverywhere(site: Node, name: string): void {
		for (const scope of scopeChain(site)) this.entries.add(scope + "|" + name);
	}
	has(site: Node, name: string): boolean {
		return scopeChain(site).some((scope) =>
			this.entries.has(scope + "|" + name),
		);
	}
	get size(): number {
		return this.entries.size;
	}
}

interface FileFacts {
	/** Names bound to the environment BAG (`process.env`, a copy, a spread). */
	bags: ScopedNames;
	/** Names bound to an object that HOLDS a bag (`{ env: process.env }`). */
	holders: ScopedNames;
	/** Names bound to environment TEXT (a property read of a bag). */
	texts: ScopedNames;
	/** Names bound to a numeric coercer (`const toInt = Number.parseInt`). */
	coercers: ScopedNames;
	/** Same-file functions whose return is a bag / environment text. */
	bagFunctions: Set<string>;
	textFunctions: Set<string>;
	/** True when the passes ran out before the facts stopped growing. */
	exhausted: boolean;
}

function descendantsOf(node: Node): Node[] {
	const out: Node[] = [];
	walkAst(node, (n) => out.push(n));
	return out;
}

/** String methods whose result is still environment text. */
const TEXT_METHODS = new Set([
	"trim",
	"trimStart",
	"trimEnd",
	"toLowerCase",
	"toUpperCase",
	"slice",
	"substring",
	"substr",
	"replace",
	"replaceAll",
	"split",
	"at",
	"toString",
	"normalize",
	"padStart",
	"padEnd",
	"concat",
]);
const WRAPPERS = new Set([
	"parenthesized_expression",
	"as_expression",
	"non_null_expression",
	"satisfies_expression",
	"await_expression",
]);

/** The operands a `??`, `||`, `&&` or ternary can evaluate to. */
function valueBranches(node: Node): Node[] | undefined {
	const kind = String(node.kind());
	if (WRAPPERS.has(kind)) return kids(node);
	if (kind === "binary_expression") {
		return ["??", "||", "&&"].includes(textOf(node.field("operator")))
			? [node.field("left"), node.field("right")].filter(
					(n): n is Node => n !== null && n !== undefined,
				)
			: undefined;
	}
	if (kind === "ternary_expression") {
		return [node.field("consequence"), node.field("alternative")].filter(
			(n): n is Node => n !== null && n !== undefined,
		);
	}
	return undefined;
}

/**
 * Whether `node` is an object that HOLDS a bag as one property
 * (`{ env: process.env }`): its other properties are not environment text, but
 * the property that holds the bag is a bag.
 */
function isHolder(node: Node | null | undefined, facts: FileFacts): boolean {
	if (!node) return false;
	const kind = String(node.kind());
	if (kind === "identifier") return facts.holders.has(node, node.text());
	const branches = valueBranches(node);
	if (branches) return branches.some((b) => isHolder(b, facts));
	if (kind === "object") {
		return kids(node).some((child) => {
			const childKind = String(child.kind());
			if (childKind === "pair") return isBag(child.field("value"), facts);
			if (childKind === "shorthand_property_identifier")
				return facts.bags.has(child, child.text());
			return false;
		});
	}
	return false;
}

/**
 * Whether `node` can evaluate to the environment BAG: `process.env`, a name
 * bound to it, an object that spreads it or holds environment text, the bag
 * property of a holder, or a same-file function that returns one.
 */
function isBag(node: Node | null | undefined, facts: FileFacts): boolean {
	if (!node) return false;
	if (isProcessEnvBag(node)) return true;
	const kind = String(node.kind());
	if (kind === "identifier") return facts.bags.has(node, node.text());
	const branches = valueBranches(node);
	if (branches) return branches.some((b) => isBag(b, facts));
	if (kind === "member_expression" || kind === "subscript_expression")
		return isHolder(node.field("object"), facts);
	if (kind === "object") {
		return kids(node).some((child) => {
			const childKind = String(child.kind());
			if (childKind === "spread_element") return isBag(kids(child)[0], facts);
			if (childKind === "pair") return isText(child.field("value"), facts);
			if (childKind === "shorthand_property_identifier")
				return facts.texts.has(child, child.text());
			return false;
		});
	}
	if (kind === "call_expression") {
		const callee = node.field("function");
		return (
			String(callee?.kind()) === "identifier" &&
			facts.bagFunctions.has(callee?.text() ?? "")
		);
	}
	return false;
}

/**
 * Whether `node` can evaluate to environment TEXT: a property read of a bag, a
 * tainted name, or that text carried through `??`, `||`, `&&`, a ternary
 * branch, a string method, a template, an array literal or a same-file
 * function's return. A comparison, an arithmetic result and the return of an
 * owner reader are numbers or booleans, not text, so taint stops there.
 */
function isText(node: Node | null | undefined, facts: FileFacts): boolean {
	if (!node) return false;
	const kind = String(node.kind());
	if (kind === "member_expression" || kind === "subscript_expression")
		return isBag(node.field("object"), facts);
	if (kind === "identifier" || kind === "shorthand_property_identifier")
		return facts.texts.has(node, node.text());
	const branches = valueBranches(node);
	if (branches) return branches.some((b) => isText(b, facts));
	if (kind === "template_string")
		return descendantsOf(node).some(
			(n) =>
				String(n.kind()) === "template_substitution" &&
				isText(kids(n)[0], facts),
		);
	if (kind === "array")
		return kids(node).some((child) =>
			isText(
				String(child.kind()) === "spread_element" ? kids(child)[0] : child,
				facts,
			),
		);
	if (kind === "call_expression") {
		const callee = node.field("function");
		if (!callee) return false;
		if (String(callee.kind()) === "member_expression")
			return (
				TEXT_METHODS.has(textOf(callee.field("property"))) &&
				isText(callee.field("object"), facts)
			);
		if (String(callee.kind()) === "identifier") {
			if (callee.text() === "String")
				return kids(node.field("arguments")).some((a) => isText(a, facts));
			return facts.textFunctions.has(callee.text());
		}
	}
	return false;
}

/** Whether `node` names a numeric coercer (directly, by member, or by alias). */
function isCoercer(node: Node | null | undefined, facts: FileFacts): boolean {
	if (!node) return false;
	const kind = String(node.kind());
	if (kind === "parenthesized_expression") {
		return isCoercer(kids(node)[0], facts);
	}
	if (kind === "identifier") {
		return (
			COERCER_NAMES.has(node.text()) || facts.coercers.has(node, node.text())
		);
	}
	if (kind === "member_expression" || kind === "subscript_expression") {
		const object = textOf(node.field("object"));
		if (!COERCER_NAMESPACES.has(object)) return false;
		// `Number.x` and `Math.x` count whatever `x` is (fail closed);
		// `globalThis.x` counts when `x` is a coercer or computed.
		if (object === "globalThis" || object === "global") {
			const prop = node.field("property") ?? node.field("index");
			return COERCER_NAMES.has(textOf(prop)) || kind === "subscript_expression";
		}
		return true;
	}
	return false;
}

function functionParams(fn: Node): Node[] {
	const params = fn.field("parameters");
	if (params) return kids(params);
	const single = fn.field("parameter");
	return single ? [single] : [];
}

function patternOf(param: Node): Node | null | undefined {
	return param.field("pattern") ?? param;
}

/** Binds `names` by what `value` evaluates to; a destructuring binds text. */
function bind(
	pattern: Node | null | undefined,
	value: Node | null | undefined,
	facts: FileFacts,
	everywhere = false,
): void {
	const names = boundNames(pattern);
	if (!pattern || names.length === 0 || !value) return;
	const into = (set: ScopedNames, name: string) =>
		everywhere ? set.addEverywhere(pattern, name) : set.add(pattern, name);
	if (isCoercer(value, facts)) for (const n of names) into(facts.coercers, n);
	const holder = isHolder(value, facts);
	const bag = isBag(value, facts);
	const text = isText(value, facts);
	if (!holder && !bag && !text) return;
	// `const { X } = process.env` and `const [a] = raw.split(",")` read text out;
	// `const { env } = options` reads the held bag out.
	if (isDestructuring(pattern)) {
		for (const n of names) {
			if (bag || text) into(facts.texts, n);
			if (holder) into(facts.bags, n);
		}
	} else {
		if (holder) for (const n of names) into(facts.holders, n);
		if (bag) for (const n of names) into(facts.bags, n);
		if (text) for (const n of names) into(facts.texts, n);
	}
}

/** The most passes the fixpoint takes before the scan reads as unfinished. */
const TAINT_PASSES = 12;

/** Builds the bag, text and coercer-alias sets to a fixpoint. */
function collectFacts(nodes: Node[]): FileFacts {
	const facts: FileFacts = {
		bags: new ScopedNames(),
		holders: new ScopedNames(),
		texts: new ScopedNames(),
		coercers: new ScopedNames(),
		bagFunctions: new Set(),
		textFunctions: new Set(),
		exhausted: true,
	};
	const functions = new Map<string, Node>();
	for (const node of nodes) {
		const kind = String(node.kind());
		if (kind === "function_declaration") {
			const name = textOf(node.field("name"));
			if (name) functions.set(name, node);
		} else if (kind === "variable_declarator") {
			const value = node.field("value");
			const name = node.field("name");
			if (
				name &&
				String(name.kind()) === "identifier" &&
				value &&
				["arrow_function", "function_expression", "function"].includes(
					String(value.kind()),
				)
			) {
				functions.set(name.text(), value);
			}
		}
	}
	const size = () =>
		facts.bags.size +
		facts.holders.size +
		facts.texts.size +
		facts.coercers.size +
		facts.bagFunctions.size +
		facts.textFunctions.size;
	for (let pass = 0; pass < TAINT_PASSES; pass++) {
		const before = size();
		for (const node of nodes) {
			const kind = String(node.kind());
			if (kind === "variable_declarator") {
				bind(node.field("name"), node.field("value"), facts);
			} else if (kind === "assignment_expression") {
				bind(node.field("left"), node.field("right"), facts, true);
			} else if (
				kind === "required_parameter" ||
				kind === "optional_parameter"
			) {
				bind(patternOf(node), node.field("value"), facts);
			} else if (kind === "call_expression") {
				const callee = node.field("function");
				const fn = callee ? functions.get(callee.text()) : undefined;
				if (fn) {
					const params = functionParams(fn);
					const args = kids(node.field("arguments"));
					args.forEach((arg, index) => {
						const param = params[index];
						if (param) bind(patternOf(param), arg, facts);
					});
				}
			}
		}
		// A function that returns a bag or text makes its own calls the same.
		for (const [name, fn] of functions) {
			const body = fn.field("body");
			if (!body) continue;
			const returns =
				String(body.kind()) !== "statement_block"
					? [body]
					: descendantsOf(body)
							.filter((n) => String(n.kind()) === "return_statement")
							.map((n) => kids(n)[0]);
			if (returns.some((r) => isBag(r, facts))) facts.bagFunctions.add(name);
			if (returns.some((r) => isText(r, facts))) facts.textFunctions.add(name);
		}
		if (size() === before) {
			facts.exhausted = false;
			break;
		}
	}
	return facts;
}

/** Every numeric coercion of environment text in one source text. */
export function scanEnvCoercions(source: string): Hit[] {
	const nodes = parseNodes(source);
	const facts = collectFacts(nodes);
	const hits: Hit[] = [];
	const add = (node: Node, form: string) =>
		hits.push({
			line: node.range().start.line + 1,
			form,
			text: node.text().replace(/\s+/g, " ").slice(0, 120),
		});
	// A scan that ran out of passes holds partial facts: it cannot say the file
	// is clean, so it says so as a hit (fail closed, never a clean read).
	if (facts.exhausted)
		hits.push({
			line: 1,
			form: "taint-passes-exhausted",
			text:
				"the taint fixpoint did not converge in " + TAINT_PASSES + " passes",
		});
	for (const node of nodes) {
		const kind = String(node.kind());
		if (kind === "call_expression" || kind === "new_expression") {
			const callee = node.field(
				kind === "new_expression" ? "constructor" : "function",
			);
			const args = kids(node.field("arguments"));
			if (isCoercer(callee, facts) && args.some((a) => isText(a, facts))) {
				add(node, "coercer-of-env");
			} else if (
				callee &&
				String(callee.kind()) === "member_expression" &&
				isText(callee.field("object"), facts) &&
				args.some((a) => isCoercer(a, facts))
			) {
				add(node, "coercer-passed-to-env-text");
			}
		} else if (kind === "unary_expression") {
			const operator = textOf(node.field("operator"));
			if (UNARY.has(operator) && isText(node.field("argument"), facts))
				add(node, "unary-coercion");
		} else if (kind === "binary_expression") {
			const operator = textOf(node.field("operator"));
			if (
				ARITHMETIC.has(operator) &&
				(isText(node.field("left"), facts) ||
					isText(node.field("right"), facts))
			)
				add(node, "arithmetic-coercion");
		} else if (kind === "import_specifier") {
			// A renamed import hides the name the coercer set knows.
			const name = textOf(node.field("name"));
			const alias = textOf(node.field("alias"));
			if (alias && name === "toPositiveFinite")
				add(node, "renamed-owner-coercer");
		}
	}
	return hits;
}

/**
 * Why `hits` in `source` are not what `admission` names, or `undefined` when
 * they are: the same hits as text, in order, and exactly one declarator with
 * the admitted text (read from the AST, so a comment quoting the binding
 * cannot satisfy it; matched by text, not by scope, see F21 above).
 */
export function admissionProblem(
	admission: Admission,
	source: string,
	hits: readonly Hit[],
): string | undefined {
	const found = hits.map((hit) => hit.text);
	if (
		found.length !== admission.hits.length ||
		found.some((text, index) => text !== admission.hits[index])
	)
		return `admitted ${JSON.stringify(admission.hits)}, found ${JSON.stringify(found)}`;
	const bindings = parseNodes(source).filter(
		(node) =>
			String(node.kind()) === "variable_declarator" &&
			node.text().replace(/\s+/g, " ") === admission.binding,
	);
	if (bindings.length !== 1)
		return `the input is bound by "${admission.binding}" ${bindings.length} time(s), not once`;
	return undefined;
}

/**
 * What the grammar allows between two tokens: whitespace, a block comment and a
 * line comment. Each alternative has one way to match (a block comment stops
 * at its first `*\/`, a line comment at its newline), so the repetition never
 * backtracks over a split.
 */
const GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n)*`;

/**
 * The scan's environment sources ({@link isProcessEnvBag}) as raw text: the
 * token `process`, then `.env`, `?.env`, `[` or `?.[`, with only {@link GAP}
 * between the tokens. A string cannot sit there, so no lexer is needed.
 */
const ENV_SOURCE = new RegExp(
	String.raw`\bprocess${GAP}(?:(?:\?\.|\.)${GAP}env\b|(?:\?\.${GAP})?\[)`,
);

/**
 * Whether a file can read the environment at all, so the scan skips one that
 * cannot. It keeps every file the scan can flag: a comment between `process`
 * and `.env` (`process /* c *\/ .env`) is still a read (F18). A file it keeps
 * needlessly (a `process.env` inside a string or a comment) costs parse time
 * only. The word test `\bprocess\b` kept 299 of 579 files and the scan ran 29 s
 * of its 30 s budget on CI (PR #6202 F19).
 */
export function mentionsEnvironment(source: string): boolean {
	return ENV_SOURCE.test(source);
}

/**
 * The runtime sources: every `.ts` root `tsconfig.dist.json` ships, so a source
 * the package ships cannot sit outside the census (`i18n.ts` did). A `dir/**`
 * entry is that directory's tree; a directory the config names but the tree
 * does not have yet (`commands/`) is skipped.
 */
function runtimeFiles(): string[] {
	const include: string[] = JSON.parse(
		fs.readFileSync(path.join(ROOT, "tsconfig.dist.json"), "utf8"),
	).include;
	const files: string[] = [];
	for (const entry of include.filter((e) => e.endsWith(".ts"))) {
		const tree = entry.indexOf("/**");
		if (tree === -1) {
			files.push(path.join(ROOT, entry));
		} else if (fs.existsSync(path.join(ROOT, entry.slice(0, tree)))) {
			files.push(
				...listSourceFiles(path.join(ROOT, entry.slice(0, tree)), {
					extensions: [".ts"],
					skipTests: true,
				}),
			);
		}
	}
	return files.filter((file) => relativePosix(ROOT, file) !== OWNER);
}

describe("env knob parse census (#6166)", () => {
	it(
		"no runtime source outside the owner turns environment text into a number",
		async () => {
			const files = runtimeFiles();
			// Floors, half of the population measured on 2026-12-16 (579 files, 64
			// of them reading the environment): a mistyped root or a broken pre-filter
			// would otherwise read as a clean tree (AGENTS.md shape 10).
			assertNonEmptyScan("env knob census files", files.length, 290);
			const found = new Map<string, { hits: Hit[]; source: string }>();
			let envFiles = 0;
			for (const file of files) {
				const source = fs.readFileSync(file, "utf8");
				// Cheap pre-filter: a file with no environment mention has no hit.
				if (!mentionsEnvironment(source)) continue;
				envFiles++;
				const hits = scanEnvCoercions(source);
				if (hits.length > 0)
					found.set(relativePosix(ROOT, file), { hits, source });
				// #6202 F19: turn the loop so `@ast-grep/napi` frees this file's
				// tree before the next parse (#3565, #4736). A synchronous pass
				// held every tree at once: 2787 MB of the 2048 MB per-worker
				// budget over the 299 files a word filter kept.
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			assertNonEmptyScan(
				"env knob census files naming the environment",
				envFiles,
				32,
			);
			const problems: string[] = [];
			for (const [file, { hits, source }] of found) {
				const admitted = ADMITTED[file];
				if (admitted && admissionProblem(admitted, source, hits) === undefined)
					continue;
				const why = admitted
					? ` (${admissionProblem(admitted, source, hits)})`
					: "";
				problems.push(
					`${file}: ${hits.length} coercion(s)${why}:\n${hits.map((h) => `  :${h.line} [${h.form}] ${h.text}`).join("\n")}`,
				);
			}
			for (const file of Object.keys(ADMITTED)) {
				if (!found.has(file))
					problems.push(
						`${file}: admitted but no longer a hit; delete its row`,
					);
			}
			expect(
				problems,
				`Read a PI_LENS_* number through nonNegativeIntEnv, positiveIntEnv or lazyEnvNumber in clients/env-utils.ts:\n${problems.join("\n")}`,
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Recurrence (PR #6202 F19): the walk parsed 299 files in one synchronous
	// loop and peaked at 2,787 MB, over the 2,048 MB budget (#3058), and red CI
	// shard 3/5. With the exact pre-filter and a turn per file it peaks at
	// ~550 MB; the filter alone peaks at ~1,400 MB, which the budget would pass.
	// This ceiling sits ~550 MB above the fixed peak and below that one, the
	// way silent-catch-sweep pins its own (#4736). It reads the fork's peak,
	// so it holds only when it runs after the walk above (file order).
	it("holds the census's peak RSS under 1,100 MB (F19)", () => {
		expect(() =>
			reportPeakRss({
				file: "tests/config/env-knob-parse-census.test.ts",
				peakRssMb: currentPeakRssMb(),
				heapUsedMb: 0,
				externalMb: 0,
				write: () => {},
				ceilingMb: 1100,
			}),
		).not.toThrow();
	});

	// Recurrence: #6166. The first draft of this census matched the two literal
	// spellings the issue named; each plant below is a spelling it would have
	// passed (an alias, a destructuring, an indirect call, a helper).
	describe("plants: every spelling of a coercion is a hit", () => {
		const PLANTS: ReadonlyArray<readonly [label: string, source: string]> = [
			["direct Number", "const a = Number(process.env.PI_LENS_X);"],
			[
				"parseInt with a default",
				'const a = Number.parseInt(process.env.PI_LENS_X ?? "5", 10) || 5;',
			],
			["parseFloat", "const a = parseFloat(process.env.PI_LENS_X);"],
			[
				"a const holding the text, parsed later",
				"const raw = process.env.PI_LENS_X;\nconst a = Number(raw);",
			],
			[
				"a destructured name",
				"const { PI_LENS_X } = process.env;\nconst a = Number(PI_LENS_X);",
			],
			[
				"a renamed destructured name",
				"const { PI_LENS_X: raw } = process.env;\nconst a = parseInt(raw, 10);",
			],
			[
				"process.env kept in a const",
				"const env = process.env;\nconst a = Number(env.PI_LENS_X);",
			],
			[
				"a coercer kept in a const",
				"const toInt = Number.parseInt;\nconst a = toInt(process.env.PI_LENS_X, 10);",
			],
			[
				"a coercer destructured from Number",
				"const { parseInt: toInt } = Number;\nconst a = toInt(process.env.PI_LENS_X, 10);",
			],
			[
				"a helper that parses its parameter",
				"function parse(v: string | undefined) { return Number(v); }\nconst a = parse(process.env.PI_LENS_X);",
			],
			[
				"a helper that returns the text",
				"function rawKnob() { return process.env.PI_LENS_X; }\nconst a = Number(rawKnob());",
			],
			[
				"an arrow helper returning the text",
				"const rawKnob = () => process.env.PI_LENS_X;\nconst a = Number(rawKnob());",
			],
			["unary plus", "const a = +process.env.PI_LENS_X;"],
			[
				"arithmetic on the text",
				"const raw = process.env.PI_LENS_X;\nconst a = raw * 1000;",
			],
			[
				"a Math call on the text",
				'const a = Math.min(process.env.PI_LENS_X ?? "5", 10);',
			],
			[
				"a coercer passed to map",
				'const a = (process.env.PI_LENS_X ?? "").split(",").map(Number);',
			],
			[
				"a computed member of Number",
				'const a = Number["parseInt"](process.env.PI_LENS_X, 10);',
			],
			["a computed process.env", 'const a = Number(process["env"].PI_LENS_X);'],
			[
				"a parameter defaulting to process.env",
				"function read(env = process.env) { return Number(env.PI_LENS_X); }",
			],
			[
				"a reassigned name",
				'let raw = "5";\nraw = process.env.PI_LENS_X ?? raw;\nconst a = Number(raw);',
			],
			[
				"the owner's float coercer on environment text",
				"const a = toPositiveFinite(process.env.PI_LENS_X);",
			],
			[
				"the float coercer kept in a const",
				"const parse = toPositiveFinite;\nconst a = parse(process.env.PI_LENS_X);",
			],
			[
				"the float coercer on an aliased text",
				"const raw = process.env.PI_LENS_X;\nconst a = toPositiveFinite(raw) || 5;",
			],
			[
				"the owner's coercer under another name",
				'import { toPositiveFinite as parse } from "./env-utils.js";',
			],
		];

		it.each(PLANTS)("%s", (_label, source) => {
			expect(scanEnvCoercions(source).length).toBeGreaterThan(0);
		});

		const CLEAN: ReadonlyArray<readonly [label: string, source: string]> = [
			["a literal comparison", 'const a = process.env.PI_LENS_X === "1";'],
			[
				"trimmed text",
				"const raw = process.env.PI_LENS_X?.trim();\nconst a = raw === undefined ? 0 : raw.length;",
			],
			[
				"the owner's readers",
				'const a = positiveIntEnv("PI_LENS_X", 5);\nconst b = nonNegativeIntEnv("PI_LENS_Y", 0);',
			],
			[
				"a number that did not come from the environment",
				"const a = Number(options.timeout);\nconst b = Number.parseInt(line, 10);",
			],
			[
				"the needle in a comment and a string",
				'// Number(process.env.PI_LENS_X)\nconst note = "Number(process.env.PI_LENS_X)";',
			],
		];

		it.each(CLEAN)("%s is not a hit", (_label, source) => {
			expect(scanEnvCoercions(source)).toEqual([]);
		});
	});

	// Recurrence: the admission was a file and a count, so `Number(parentPidRaw)`
	// swapped for `Number(process.env.PI_LENS_TIMEOUT_MS)` kept the census green
	// (CodeRabbit PRRT_kwDORt8rec7EpghT, verify-r3 F10; AGENTS.md shape 36). Each
	// cell edits the real file's source and asks the admission about it.
	describe("the admission names the exact reader and its input (F10)", () => {
		const FILE = "clients/subagent-mode.ts";
		const live = fs.readFileSync(path.join(ROOT, FILE), "utf8");
		const problem = (source: string) =>
			admissionProblem(ADMITTED[FILE], source, scanEnvCoercions(source));

		it("accepts the file as it stands", () => {
			expect(problem(live)).toBeUndefined();
		});

		it.each([
			[
				"another variable parsed in place of the pid",
				(t: string) =>
					t.replace(
						"Number(parentPidRaw)",
						"Number(process.env.PI_LENS_TIMEOUT_MS)",
					),
			],
			[
				"the pid binding read from another variable",
				(t: string) =>
					t.replace(
						"parentPidRaw = process.env.PI_SUBAGENT_PARENT_PID || undefined",
						"parentPidRaw = process.env.PI_LENS_TIMEOUT_MS || undefined",
					),
			],
			[
				"a second coercion beside the admitted one",
				(t: string) => t + "\nconst extra = Number(process.env.PI_LENS_X);\n",
			],
			[
				"a comment that quotes the old binding while the code reads another",
				(t: string) =>
					t.replace(
						"parentPidRaw = process.env.PI_SUBAGENT_PARENT_PID || undefined",
						"parentPidRaw = process.env.PI_LENS_TIMEOUT_MS || undefined; // parentPidRaw = process.env.PI_SUBAGENT_PARENT_PID || undefined",
					),
			],
		])("refuses %s", (_label, mutate) => {
			const mutated = mutate(live);
			expect(mutated).not.toBe(live);
			expect(problem(mutated)).toEqual(expect.any(String));
		});
	});

	// Recurrence: the taint fixpoint stopped after 12 passes and returned the
	// partial facts as a clean scan, so a 13-deep forwarding chain ending in
	// `Number(v)` read as no hit (CodeRabbit, verify-r3 F14). A gate that must
	// fail closed reads an unfinished scan as a hit.
	describe("a taint scan that does not converge is a hit (F14)", () => {
		function forwardingChain(depth: number): string {
			const functions: string[] = [];
			for (let i = 0; i < depth; i++) {
				functions.push(
					i === depth - 1
						? "function f" + i + "(v: string) { return Number(v); }"
						: "function f" + i + "(v: string) { return f" + (i + 1) + "(v); }",
				);
			}
			// Callee first: a pass then moves the taint one link, never the chain.
			return (
				functions.reverse().join("\n") +
				"\nconst a = f0(process.env.PI_LENS_X);\n"
			);
		}

		it.each([1, 6, 12, 13, 14, 40])(
			"a %i-deep forwarding chain ending in Number(v) is a hit",
			(depth) => {
				expect(scanEnvCoercions(forwardingChain(depth)).length).toBeGreaterThan(
					0,
				);
			},
		);

		it("names the exhaustion, not a coercion, when the passes ran out", () => {
			const forms = scanEnvCoercions(forwardingChain(40)).map((h) => h.form);
			expect(forms).toContain("taint-passes-exhausted");
		});

		it("does not report exhaustion for a file that converges", () => {
			const forms = scanEnvCoercions(forwardingChain(3)).map((h) => h.form);
			expect(forms).not.toContain("taint-passes-exhausted");
		});
	});

	// Recurrence: tsconfig.dist.json ships `i18n.ts` and the census roots named
	// only `clients`, `mcp`, `tools` and `index.ts`, so a read added there would
	// never be scanned (CodeRabbit, verify-r3 F17).
	describe("the roots are the shipped sources (F17)", () => {
		it(
			"scans every .ts entry point tsconfig.dist.json ships",
			() => {
				const scanned = runtimeFiles().map((file) => relativePosix(ROOT, file));
				expect(scanned).toContain("index.ts");
				expect(scanned).toContain("i18n.ts");
				expect(scanned).not.toContain(OWNER);
			},
			TREE_WALK_TIMEOUT_MS,
		);
	});

	// Recurrence: the pre-filter skipped a file whose only read was
	// `process /* c */ .env`, a spelling the scan itself reports as a hit
	// (CodeRabbit, verify-r3 F18). The filter may keep a file it need not;
	// it may never drop one the scan would flag.
	describe("the pre-filter keeps every file that can read the environment (F18)", () => {
		it.each([
			[
				"a comment between process and env",
				"const a = Number(process /* c */ .env.PI_LENS_X);",
			],
			[
				"a line comment between them",
				"const a = Number(process // c\n.env.PI_LENS_X);",
			],
			[
				"whitespace between them",
				"const a = Number(process\n\t.env.PI_LENS_X);",
			],
			[
				"a computed read",
				'const a = Number(process /* c */ ["env"].PI_LENS_X);',
			],
			["an optional chain", "const a = Number(process?.env.PI_LENS_X);"],
			[
				"an optional computed read",
				'const a = Number(process?.["env"].PI_LENS_X);',
			],
			[
				"two comments, one holding a star",
				"const a = Number(process /* a * b */ /* c */ .env.PI_LENS_X);",
			],
		])("%s", (_label, source) => {
			expect(scanEnvCoercions(source).length).toBeGreaterThan(0);
			expect(mentionsEnvironment(source)).toBe(true);
		});

		it("skips a file that never names process", () => {
			expect(mentionsEnvironment("const a = Number(options.timeout);")).toBe(
				false,
			);
		});

		// The word filter kept every file that names `process` at all (299 of
		// 579), and the scan ran 29 s of its 30 s budget on CI (F19).
		it.each([
			["process.argv", "const a = Number(process.argv[2]);"],
			["process.pid", "const a = process.pid + 1;"],
			["a property named env elsewhere", "const a = Number(options.env.X);"],
			[
				"an identifier ending in process",
				"const a = Number(subprocess.env.X);",
			],
		])(
			"skips a file that reads %s but not the environment",
			(_label, source) => {
				expect(scanEnvCoercions(source)).toEqual([]);
				expect(mentionsEnvironment(source)).toBe(false);
			},
		);
	});
});
