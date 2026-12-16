/**
 * #6247 slice 2: the census of every LSP method the client sends or handles.
 *
 * The census reads source, not the wire: every send and every handler exists
 * in the source at once, while a wire tap sees only the paths a test drives.
 * The state table is in the slice-2 PR body; in short, it admits four forms
 * and every other form is a hit:
 *
 * 1. A string literal as the method argument of a vscode-jsonrpc primitive
 *    (`sendRequest`, `sendNotification`, `onRequest`, `onNotification`) or of
 *    a derived wrapper. `sendProgress` and `onProgress` name `$/progress`.
 * 2. A parameter of a named function, passed on as a primitive's or a
 *    wrapper's method argument and never reassigned. The function becomes a
 *    wrapper with that argument index, and its own call sites are classified.
 * 3. An expression a {@link TypeResolver} row names, bound the way the row says,
 *    whose source type is a closed union of string literals. The union's
 *    members are the methods; TypeScript holds every writer to them.
 * 4. A primitive `sendRequest` that passes a cancellation token: vscode-jsonrpc
 *    sends `$/cancelRequest` for it, so the method joins the sent set as
 *    `wire`, the one method no source line names.
 *
 * Gates fail closed (principles §1): a computed, concatenated or templated
 * method, a local variable, a needle used other than as a callee or a
 * declaration (an alias, a destructure, `.call`, a value passed on), a string
 * literal spelling a needle (`connection["sendRequest"]`), a call through a
 * computed subscript, `onUnhandledNotification`, and a `trace` call that may
 * send `$/setTrace` are each a hit. The needle count over comment- and
 * string-blanked source must equal the count of AST identifier leaves, so a
 * needle in a comment is never evidence and an occurrence the AST pass did not
 * classify is a hit.
 */

import type { SgNode } from "@ast-grep/napi";
import { parseNodes } from "./ast-census.js";
import { literalOf, stripSource } from "./sweep-kit.js";

export type MethodDirection = "send" | "handle";

/** How a method reached the census: a literal, a resolver row, or the library. */
export type MethodForm = "literal" | "resolver" | "wire";

export interface MethodSite {
	readonly file: string;
	readonly line: number;
	readonly direction: MethodDirection;
	readonly method: string;
	readonly form: MethodForm;
}

export type HitForm =
	| "computed"
	| "aliased"
	| "via-variable"
	| "needle-as-string"
	| "computed-callee"
	| "unknown"
	| "uncounted";

export interface CensusHit {
	readonly file: string;
	readonly line: number;
	readonly form: HitForm;
	readonly text: string;
}

/**
 * A non-literal method argument the census may resolve through a declared
 * type. The row is an admission, and each of its claims is checked against the
 * source: the site, the binding, and the closed union.
 */
export interface TypeResolver {
	/** Repo-relative file of the site. */
	readonly file: string;
	/** The named function the site sits in. */
	readonly inFunction: string;
	/** The method argument's exact text at the site. */
	readonly expression: string;
	/** The local the expression reads, and the value its one declarator must have. */
	readonly binding: { readonly name: string; readonly value: RegExp };
	/** The interface or function whose `property` type is the closed union. */
	readonly source: {
		readonly file: string;
		readonly owner: string;
		readonly property: string;
	};
	readonly why: string;
}

export interface CensusFile {
	/** Repo-relative posix path. */
	readonly file: string;
	readonly source: string;
}

export interface MethodCensus {
	readonly sites: readonly MethodSite[];
	readonly hits: readonly CensusHit[];
	/** Every wrapper the census derived, name to method-argument index. */
	readonly wrappers: ReadonlyMap<string, number>;
	/** The files {@link AMBIGUOUS} needles are read in. */
	readonly boundFiles: readonly string[];
}

interface Sender {
	readonly index: number;
	readonly direction: MethodDirection;
	/** True for the vscode-jsonrpc request primitive: a token there means `$/cancelRequest`. */
	readonly request?: boolean;
}

const PRIMITIVES: ReadonlyMap<string, Sender> = new Map([
	["sendRequest", { index: 0, direction: "send", request: true }],
	["sendNotification", { index: 0, direction: "send" }],
	["onRequest", { index: 0, direction: "handle" }],
	["onNotification", { index: 0, direction: "handle" }],
]);

/** Primitives whose method is fixed by the library. */
const IMPLICIT: ReadonlyMap<string, MethodDirection> = new Map([
	["sendProgress", "send"],
	["onProgress", "handle"],
]);

/** Primitives that handle any method: never resolvable to a literal. */
const UNRESOLVABLE = new Set([
	"onUnhandledNotification",
	"onUnhandledProgress",
]);

/** `connection.trace(value, tracer, options)` sends `$/setTrace` when asked to. */
const TRACE = "trace";

/**
 * Primitive names that are also everyday names (`options.onProgress`, a
 * logger's `trace`). They are read only in a file bound to vscode-jsonrpc: one
 * that imports it or names its `MessageConnection` type. The test pins that
 * file list, so a file that starts holding a connection reds there first.
 */
const AMBIGUOUS = new Set([...IMPLICIT.keys(), ...UNRESOLVABLE, TRACE]);
const BOUND = /vscode-jsonrpc|\bMessageConnection\b/;

const FUNCTION_KINDS = new Set([
	"function_declaration",
	"generator_function_declaration",
	"function_expression",
	"function",
	"arrow_function",
	"method_definition",
]);

const IDENTIFIER_LEAVES = new Set([
	"identifier",
	"property_identifier",
	"shorthand_property_identifier",
	"shorthand_property_identifier_pattern",
	"type_identifier",
]);

/** The one child-list read this module makes: a node's named children. */
const kids = (node: SgNode | null | undefined): SgNode[] =>
	node ? node.namedChildren() : [];

const lineOf = (node: SgNode): number => node.range().start.line + 1;

const inside = (node: SgNode, outer: SgNode): boolean => {
	const a = node.range();
	const b = outer.range();
	return a.start.index >= b.start.index && a.end.index <= b.end.index;
};

/** Strip `as`, `satisfies`, `!` and parentheses: they change no value. */
function unwrap(node: SgNode | undefined): SgNode | undefined {
	let current = node;
	while (current) {
		const kind = current.kind();
		if (
			kind === "as_expression" ||
			kind === "satisfies_expression" ||
			kind === "non_null_expression"
		) {
			current = kids(current)[0];
		} else if (kind === "parenthesized_expression") {
			current = kids(current)[0];
		} else return current;
	}
	return undefined;
}

/**
 * A call's callee. tree-sitter reads `await f<T>(x)` as a call whose function
 * is `await f`, so the `await` is looked through.
 */
function calleeOf(call: SgNode): SgNode | undefined {
	const fn = call.field("function") ?? undefined;
	return fn?.kind() === "await_expression" ? kids(fn)[0] : fn;
}

/** The simple callee name of a call: `f(...)` or `x.f(...)`. */
function calleeName(call: SgNode): string | undefined {
	const fn = calleeOf(call);
	if (!fn) return undefined;
	if (fn.kind() === "identifier") return fn.text();
	if (fn.kind() === "member_expression") return fn.field("property")?.text();
	return undefined;
}

/** The name a function is known by, or undefined when it has none. */
function functionName(fn: SgNode): string | undefined {
	const named = fn.field("name");
	if (named) return named.text();
	const parent = fn.parent();
	if (parent?.kind() === "variable_declarator")
		return parent.field("name")?.text();
	return undefined;
}

/** A function's parameter names in order; a non-identifier pattern is `undefined`. */
function parameterNames(fn: SgNode): Array<string | undefined> {
	const single = fn.field("parameter");
	if (single)
		return [single.kind() === "identifier" ? single.text() : undefined];
	return kids(fn.field("parameters")).map((param) => {
		const pattern = param.field("pattern");
		return pattern?.kind() === "identifier" ? pattern.text() : undefined;
	});
}

function enclosingFunctions(node: SgNode): SgNode[] {
	return node.ancestors().filter((a) => FUNCTION_KINDS.has(String(a.kind())));
}

/** A `"a" | "b"` type text, as its members; undefined for any other type. */
function closedUnion(typeText: string): string[] | undefined {
	const text = typeText.trim().replace(/^\|/, "").trim();
	if (!/^"[^"\\]+"(\s*\|\s*"[^"\\]+")*$/.test(text)) return undefined;
	return text.split("|").map((member) => member.trim().slice(1, -1));
}

export function runMethodCensus(
	files: readonly CensusFile[],
	resolvers: readonly TypeResolver[] = [],
): MethodCensus {
	const parsed = files.map((f) => ({
		...f,
		nodes: parseNodes(f.source),
		bound: BOUND.test(stripSource(f.source, { strings: "keep" })),
	}));
	const boundFiles = new Set(parsed.filter((f) => f.bound).map((f) => f.file));
	const hits: CensusHit[] = [];
	const hit = (file: string, node: SgNode, form: HitForm): void => {
		hits.push({
			file,
			line: lineOf(node),
			form,
			text: node.text().split("\n")[0].trim().slice(0, 120),
		});
	};

	const resolved = resolveTypes(parsed, resolvers, hits);

	// Derive wrappers to a fixpoint: a wrapper's parameter feeding another
	// sender's method argument makes that function a sender too.
	const senders = new Map<string, Sender>(PRIMITIVES);
	const wrappers = new Map<string, number>();
	const calls = parsed.flatMap(({ file, nodes }) =>
		nodes
			.filter((n) => n.kind() === "call_expression")
			.map((call) => ({ file, call, name: calleeName(call) })),
	);
	for (let grew = true; grew;) {
		grew = false;
		for (const { call, name } of calls) {
			const sender = name === undefined ? undefined : senders.get(name);
			if (!sender) continue;
			const arg = unwrap(kids(call.field("arguments"))[sender.index]);
			const param = arg && wrapperParameter(arg);
			if (!param || senders.has(param.name)) continue;
			senders.set(param.name, {
				index: param.index,
				direction: sender.direction,
			});
			wrappers.set(param.name, param.index);
			grew = true;
		}
	}

	const sites: MethodSite[] = [];
	for (const { file, call, name } of calls) {
		if (name === undefined) {
			const fn = calleeOf(call);
			const index =
				fn?.kind() === "subscript_expression" ? fn.field("index") : null;
			// A number or a well-known symbol (`[Symbol.iterator]()`) names no method.
			if (
				index &&
				index.kind() !== "number" &&
				!/^Symbol\.[a-zA-Z]+$/.test(index.text())
			)
				hit(file, call, "computed-callee");
			continue;
		}
		if (AMBIGUOUS.has(name) && !boundFiles.has(file)) continue;
		if (UNRESOLVABLE.has(name)) {
			hit(file, call, "unknown");
			continue;
		}
		const implicit = IMPLICIT.get(name);
		if (implicit) {
			sites.push({
				file,
				line: lineOf(call),
				direction: implicit,
				method: "$/progress",
				form: "literal",
			});
			continue;
		}
		if (name === TRACE) {
			if (calleeOf(call)?.kind() === "member_expression")
				classifyTrace(file, call, hit);
			continue;
		}
		const sender = senders.get(name);
		if (!sender) continue;
		const args = kids(call.field("arguments"));
		if (sender.request && args.length >= 3) {
			sites.push({
				file,
				line: lineOf(call),
				direction: "send",
				method: "$/cancelRequest",
				form: "wire",
			});
		}
		const arg = unwrap(args[sender.index]);
		if (!arg) {
			hit(file, call, "unknown");
			continue;
		}
		const literal = literalOf(arg);
		if (literal !== undefined && literal.length > 0) {
			sites.push({
				file,
				line: lineOf(call),
				direction: sender.direction,
				method: literal,
				form: "literal",
			});
			continue;
		}
		if (wrapperParameter(arg)) continue; // classified at the wrapper's callers
		const viaType = resolved.get(siteKey(file, call, arg));
		if (viaType) {
			for (const method of viaType)
				sites.push({
					file,
					line: lineOf(call),
					direction: sender.direction,
					method,
					form: "resolver",
				});
			continue;
		}
		const kind = arg.kind();
		hit(
			file,
			arg,
			kind === "identifier" || kind === "member_expression"
				? "via-variable"
				: kind === "binary_expression" ||
					  kind === "template_string" ||
					  kind === "call_expression" ||
					  kind === "string"
					? "computed"
					: "unknown",
		);
	}

	const plain = new Set(senders.keys());
	const all = new Set([...plain, ...AMBIGUOUS]);
	for (const { file, source, nodes, bound } of parsed) {
		classifyNeedles(file, source, nodes, bound ? all : plain, hit);
	}
	return { sites, hits, wrappers, boundFiles: [...boundFiles] };
}

const siteKey = (file: string, call: SgNode, arg: SgNode): string =>
	`${file}:${call.range().start.index}:${arg.text()}`;

/**
 * The enclosing named function and index when `arg` is one of its
 * parameters, never reassigned and never shadowed between the two.
 */
function wrapperParameter(
	arg: SgNode,
): { name: string; index: number } | undefined {
	if (arg.kind() !== "identifier") return undefined;
	const id = arg.text();
	for (const fn of enclosingFunctions(arg)) {
		const index = parameterNames(fn).indexOf(id);
		if (index < 0) {
			// A nested function that declares the name hides the parameter.
			if (declares(fn, id)) return undefined;
			continue;
		}
		const name = functionName(fn);
		if (!name || declares(fn, id) || reassigns(fn, id)) return undefined;
		return { name, index };
	}
	return undefined;
}

function declares(fn: SgNode, id: string): boolean {
	return fn
		.findAll({ rule: { kind: "variable_declarator" } })
		.some((d) => d.field("name")?.text() === id);
}

function reassigns(fn: SgNode, id: string): boolean {
	return fn
		.findAll({
			rule: {
				any: [
					{ kind: "assignment_expression" },
					{ kind: "augmented_assignment_expression" },
				],
			},
		})
		.some((a) => a.field("left")?.text() === id);
}

/** `trace(v, t)` sends nothing; a third argument may ask for `$/setTrace`. */
function classifyTrace(
	file: string,
	call: SgNode,
	hit: (file: string, node: SgNode, form: HitForm) => void,
): void {
	const options = unwrap(kids(call.field("arguments"))[2]);
	if (!options) return;
	if (options.kind() === "false") return;
	if (
		options.kind() === "object" &&
		!kids(options).some(
			(entry) =>
				entry.kind() !== "pair" ||
				/^["']?sendNotification["']?$/.test(entry.field("key")?.text() ?? ""),
		)
	)
		return;
	hit(file, call, "unknown");
}

/**
 * Every needle occurrence in code. One the AST classifies as a callee, a
 * declaration name, an import or export specifier, or a type member is
 * admitted; any other is an alias. A string literal spelling a needle is a
 * hit. The blanked-source count must match the AST count.
 */
function classifyNeedles(
	file: string,
	source: string,
	nodes: readonly SgNode[],
	needles: ReadonlySet<string>,
	hit: (file: string, node: SgNode, form: HitForm) => void,
): void {
	const blanked = stripSource(source, { strings: "blank" });
	const pattern = new RegExp(
		`(?<![\\w$])(?:${[...needles].join("|")})(?![\\w$])`,
		"g",
	);
	const blankedCount = [...blanked.matchAll(pattern)].length;
	let astCount = 0;
	for (const node of nodes) {
		const kind = node.kind();
		if (kind === "string" || kind === "template_string") {
			const value = literalOf(node);
			if (value !== undefined && needles.has(value))
				hit(file, node, "needle-as-string");
			continue;
		}
		if (!IDENTIFIER_LEAVES.has(String(kind)) || !needles.has(node.text()))
			continue;
		astCount++;
		if (!admittedOccurrence(node)) hit(file, node, "aliased");
	}
	if (astCount !== blankedCount && nodes[0]) hit(file, nodes[0], "uncounted");
}

function admittedOccurrence(node: SgNode): boolean {
	const parent = node.parent();
	if (!parent) return false;
	const kind = parent.kind();
	const isCallee = (callee: SgNode): boolean => {
		const up = callee.parent();
		const call = up?.kind() === "await_expression" ? up.parent() : up;
		return (
			call?.kind() === "call_expression" && calleeOf(call)?.id() === callee.id()
		);
	};
	if (kind === "call_expression" || kind === "await_expression")
		return isCallee(node);
	if (kind === "member_expression")
		return parent.field("property")?.id() === node.id() && isCallee(parent);
	if (FUNCTION_KINDS.has(String(kind)))
		return parent.field("name")?.id() === node.id();
	if (kind === "variable_declarator") {
		const value = parent.field("value");
		return (
			parent.field("name")?.id() === node.id() &&
			value !== null &&
			FUNCTION_KINDS.has(String(value.kind()))
		);
	}
	return (
		kind === "import_specifier" ||
		kind === "export_specifier" ||
		kind === "property_signature" ||
		kind === "method_signature" ||
		// `typeof f` in a type position reads the type, never the value.
		kind === "type_query"
	);
}

/** Check every resolver row against the source and map its site to the union. */
function resolveTypes(
	parsed: ReadonlyArray<CensusFile & { nodes: SgNode[] }>,
	resolvers: readonly TypeResolver[],
	hits: CensusHit[],
): Map<string, string[]> {
	const out = new Map<string, string[]>();
	const refuse = (resolver: TypeResolver, why: string): void => {
		hits.push({
			file: resolver.file,
			line: 0,
			form: "via-variable",
			text: `resolver ${resolver.inFunction}(${resolver.expression}): ${why}`,
		});
	};
	for (const resolver of resolvers) {
		const site = parsed.find((f) => f.file === resolver.file);
		const source = parsed.find((f) => f.file === resolver.source.file);
		if (!site || !source) {
			refuse(resolver, "file not in the census");
			continue;
		}
		const owner = source.nodes.find(
			(n) =>
				(n.kind() === "interface_declaration" ||
					n.kind() === "function_declaration" ||
					n.kind() === "type_alias_declaration") &&
				n.field("name")?.text() === resolver.source.owner,
		);
		const property = owner
			?.findAll({ rule: { kind: "property_signature" } })
			.find((p) => p.field("name")?.text() === resolver.source.property);
		const typeText = property?.field("type")?.text().replace(/^:/, "");
		const union = typeText === undefined ? undefined : closedUnion(typeText);
		if (!union) {
			refuse(
				resolver,
				`type is not a closed union of string literals: ${typeText}`,
			);
			continue;
		}
		const fn = site.nodes.find(
			(n) =>
				FUNCTION_KINDS.has(String(n.kind())) &&
				functionName(n) === resolver.inFunction,
		);
		const declarators = (
			fn?.findAll({ rule: { kind: "variable_declarator" } }) ?? []
		).filter((d) => d.field("name")?.text() === resolver.binding.name);
		const value = declarators[0]?.field("value")?.text().replace(/\s+/g, " ");
		if (
			!fn ||
			declarators.length !== 1 ||
			value === undefined ||
			!resolver.binding.value.test(value) ||
			reassigns(fn, resolver.binding.name)
		) {
			refuse(
				resolver,
				`binding of ${resolver.binding.name} is not ${resolver.binding.value}`,
			);
			continue;
		}
		const matches = site.nodes.filter(
			(n) =>
				n.kind() === "call_expression" &&
				inside(n, fn) &&
				kids(n.field("arguments")).some(
					(a) => unwrap(a)?.text() === resolver.expression,
				),
		);
		if (matches.length === 0) {
			refuse(resolver, "no call passes the expression");
			continue;
		}
		for (const call of matches) {
			const arg = kids(call.field("arguments"))
				.map((a) => unwrap(a))
				.find((a) => a?.text() === resolver.expression);
			if (arg) out.set(siteKey(site.file, call, arg), union);
		}
	}
	return out;
}
