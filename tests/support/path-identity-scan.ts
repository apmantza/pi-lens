/**
 * The path identity detector (#4689): finds the two code shapes that derive a
 * file's identity outside `clients/path-utils.ts`. Its state table, one named
 * case per admitted form and per plant, is `tests/support/path-identity-scan.test.ts`.
 * It is the matcher of the `path-identity` row of the kernel registry
 * (`tests/support/kernel-registry.ts`, #6001), whose sweep runs it over the
 * shipped runtime. The shapes it cannot see are listed at the end of this
 * header.
 *
 * The rule is derived from the seam, not from a list of spellings (AGENTS.md
 * shape 69). The detector parses the file (`@ast-grep/napi`), so a comment is
 * never code and a string is read only by its cooked value.
 *
 * - `raw-realpath`: any name whose cooked text is `realpath` or
 *   `realpathSync` (an identifier, a property, a shorthand or destructured
 *   key, an import or export specifier), and any string literal whose cooked
 *   value is one of them (`fs["realpathSync"]`, `spawn("realpath")`). A
 *   string the reader cannot cook fails closed as a site. Every reach of the
 *   kernel's realpath names one of the two, whichever binding carries it.
 * - `path-resolve-keyed`: a resolve value in a key position. A resolve value
 *   is a call of a member `.resolve` (or `["resolve"]`: a member read
 *   through a bracket with a literal key is that member, here and for every
 *   method below) or of a name bound to resolve in this
 *   file, an uncalled reference to one (a mapper), or a name this file binds
 *   to such a call (one hop). A key position is the first argument of
 *   `.set/.get/.has/.delete/.add`, the second of `<method>.call(…)`, a
 *   subscript index, or an element reached through arrays, spreads, mappers
 *   and arrow bodies inside `new Map/Set/WeakMap/WeakSet(…)`. A type cast,
 *   a non-null assertion or parentheses do not change the value; any other
 *   call around the resolve does, and decides the key itself.
 * - `hand-rolled-upward-walk` (#4966): an upward climb that `walkUpDirs`
 *   (`clients/path-utils.ts`) owns, written by hand. A parent value is a
 *   `dirname` call (a member read, a bracket read, a name bound to it, a
 *   `.call`/`.apply` of it, a comma-expression callee), a `resolve`/`join`
 *   call with a `".."` argument, or `parse(x).dir`. A site is a `while`, `do`
 *   or C-style `for` loop holding a parent value, a `for…of`/`for…in` (other
 *   than one over `walkUpDirs`) holding a parent value and a carried assignment
 *   (any target but a member write), or a
 *   function that calls itself with a parent value in an argument. A climb
 *   that starts from the caller's spelling is the defect the needle exists
 *   for (shapes 1 and 32): the loop never says which axis it climbs.
 * - `raw-file-uri` (#5970): a file URI built or read outside `pathToUri`,
 *   `uriToPath`, `uriToDiskPath` and `decodeFileUri`. A site is any name
 *   whose cooked text is `pathToFileURL` or `fileURLToPath` (an identifier, a
 *   property, a shorthand or destructured key, an import alias, an export
 *   specifier), a string literal whose cooked value is one of them, a string
 *   or a template's fixed text that holds `file://` (any case), any
 *   mention of `FileUri` or its `fileUriBrand` symbol inside an assertion
 *   (`as`, `<T>`, nested at any depth), a call's or constructor's type
 *   argument, or a type alias or interface (each forges, or names a carrier
 *   a cast can forge through, the brand only `pathToUri` may give), and a
 *   `decodeURIComponent` / `decodeURI` call whose argument reads a
 *   `pathname` (a URI decoded by hand). Two forms are admitted, and only these: an
 *   unaliased import specifier of either name from `node:url` or `url` (every
 *   use of the binding is a name site), and the call
 *   `fileURLToPath(import.meta.url)` whose one argument is that literal text
 *   (the module's own location, not a document). Any other argument, computed
 *   or passed in, is a site. An uncookable string is already a
 *   `raw-realpath` site, so the census fails closed on it once.
 *
 * KNOWN MISSED SHAPES (accepted floor — the needle cannot see them):
 * - a realpath reached through a name built at runtime: a concatenated or
 *   substituted member name (`fs["real" + "path"]`, `` fs[`${n}Sync`] ``), or a
 *   name that arrives from another module (`import { canon } from "./x"`
 *   where `x` re-exports `realpathSync` under another name; `x` itself is
 *   scanned when it lives under `clients/`);
 * - an identity taken by another syscall: `fs.readlink` chains, a
 *   `child_process` call to a binary other than `realpath`, `fs.statSync`
 *   inode comparison, or a native addon;
 * - a raw `path.resolve` key reached through more than one binding
 *   (`const a = path.resolve(x); const b = a; m.set(b, …)`), through a
 *   function's return value (`m.set(keyOf(x), …)` where `keyOf` returns
 *   `path.resolve(x)`), through an object field (`m.set(rec.path, …)`), or
 *   through a collection method this needle does not name (`Array.prototype.includes`,
 *   `indexOf`, a `Record` built with `Object.fromEntries`);
 * - a `path.relative` / `path.join` key, or a `path.resolve` key wrapped in
 *   any call that is not identity (a wrapper is judged as deciding the key);
 * - a `path.resolve` key as an operand rather than the whole argument: a
 *   ternary arm, a `||` / `??` operand, a template literal, a comma
 *   expression (`(0, path.resolve)(x)`), an `await`, a `Reflect.apply` of a
 *   map method, or a `let` assigned the value after its declaration (#4689
 *   review r1 F7 planted each; live population 0 by grep on 2026-10-21);
 * - a comparison between axes: a key (path identity) tested against a root
 *   held as a spelling, or the reverse. No needle sees which axis a value is
 *   on; `isUnderDir` answers containment on either axis instead (#4689 r2).
 * - an upward climb written without a parent call the third needle
 *   (`hand-rolled-upward-walk`, #4966) reads: a `reduce`, a regex or
 *   `slice`/`lastIndexOf` strip of the last segment, a split on the separator,
 *   a climb through `new URL("..", base)`, or a parent call hidden inside a
 *   helper arrow bound to a name (`const up = (p) => path.dirname(p)`, called
 *   in the loop; the loop calls `up`, and the `dirname` sits in another
 *   function), a recursive climb whose parent call is bound before the
 *   recursion (`const parent = path.dirname(dir); return climb(parent)`), a
 *   `dirname` reached through `.bind` or an in-file re-export
 *   (`export { dirname as up }`). Live population 0 for each (#5037 r3 F9).
 *   Each review round closed one spelling and found the next, so the redesign
 *   (a call-graph population instead of named parents) stays on #4966. The twin suite
 *   (`tests/clients/walker-symlink-twin-4966.test.ts`) runs the registered
 *   walkers from a symlink twin instead of reading their spelling.
 * - a `walkUpDirs(…, { spelling: true })` call. The option is the seam's own
 *   named escape; the census of files that climb is the twin suite's, whose
 *   exemptions name each spelled-by-design file and the suite pinning it.
 *
 * - a file URI whose scheme is assembled from pieces (`"file:" + "//"`), a
 *   `node:url` function reached through a name built at runtime
 *   (`url["pathTo" + "FileURL"]`) or through `Object.values(url)`, and a
 *   `new URL(...)` whose protocol is set after construction (`raw-file-uri`,
 *   #5970; live population 0 by grep on 2026-12-09).
 * - a URL pathname decoded through a binding rather than in the decoder's
 *   own argument (`const raw = u.pathname.slice(1); decodeURIComponent(raw)`).
 *   Live population 1, `clients/lsp/index.ts` `destinationUriPreservingSpelling`,
 *   which decodes one basename segment only to compare it with the old name
 *   and keeps the URI's own percent-encoding (#5970 r2).
 * - a value of type `any` (a `JSON.parse` result, an untyped catch binding)
 *   placed in a `FileUri` field: tsc accepts it and no assertion appears.
 *   The same holds for a cast in another module to an exported carrier alias
 *   (`raw as TsserverFileRequestArgs`; live population 0 by grep on
 *   2026-12-09). The carrier's own declaration is a pinned site.
 * - a brand forged through a name the needle does not read: an imported
 *   alias of `FileUri` (`import type { FileUri as F }`, then `raw as F`),
 *   `raw as never`, an inferred generic (`declare function forge<T>(raw:
 *   string): T`, then `const u: FileUri = forge(raw)`), `raw as
 *   ReturnType<typeof pathToUri>`, or `raw as typeof aFileUri`. `tsc` accepts
 *   all five, and the sweep names only `FileUri` and `fileUriBrand`, so none is
 *   a site. Live population 0 by grep on 2026-12-09: 10 `as never` casts in
 *   `clients/lsp/client.ts` and `clients/dispatch/runners/ast-grep-napi.ts`
 *   cast a method, params or a runner value, not a `FileUri`; 2 mentions of
 *   `FileUri` outside the seam (an import and a parameter type).
 * - a decoder the decoder arm does not read: an aliased decoder (`const d =
 *   decodeURIComponent; d(new URL(u).pathname)`), `unescape(u.pathname)`, or a
 *   `pathname` destructured and passed by name (`const { pathname } =
 *   new URL(u); decodeURIComponent(pathname)`). Live population 0 by grep on
 *   2026-12-09 for each.
 * - an undecoded `pathname` read (`const p = new URL(u).pathname`): the arm
 *   reads a decode call only, so a raw pathname with no decoder is no site.
 *   Live population 5, `clients/lsp/index.ts` `destinationUriPreservingSpelling`,
 *   whose reads only build the returned URI text (the sixth read in that
 *   function is the decoded one above).
 */
import { Lang, parse } from "@ast-grep/napi";
import type { SgNode } from "../../clients/deps/ast-grep-napi.js";
import { cookedIdentifier, cookedString } from "./cooked-literal.js";

export type PathIdentityNeedle =
	| "raw-realpath"
	| "path-resolve-keyed"
	| "hand-rolled-upward-walk"
	| "raw-file-uri";

export interface PathIdentitySite {
	needle: PathIdentityNeedle;
	/** 0-based line of the node that made the site. */
	line: number;
	/** Which admitted form matched, for messages and the state table. */
	form: string;
}

const REALPATH_NAMES: ReadonlySet<string> = new Set([
	"realpath",
	"realpathSync",
]);

const NAME_KINDS: ReadonlySet<string> = new Set([
	"identifier",
	"property_identifier",
	"shorthand_property_identifier",
	"shorthand_property_identifier_pattern",
]);

const KEY_METHODS: ReadonlySet<string> = new Set([
	"set",
	"get",
	"has",
	"delete",
	"add",
]);

const KEYED_COLLECTIONS: ReadonlySet<string> = new Set([
	"Map",
	"Set",
	"WeakMap",
	"WeakSet",
]);

/** Wrappers that keep the value they hold: spelling, not a key decision. */
const TRANSPARENT: ReadonlySet<string> = new Set([
	"parenthesized_expression",
	"as_expression",
	"satisfies_expression",
	"non_null_expression",
	"type_assertion",
]);

function named(node: SgNode): SgNode[] {
	return node
		.children()
		.filter((child) => child.isNamed() && child.kind() !== "comment");
}

function unwrap(node: SgNode): SgNode {
	let current = node;
	while (TRANSPARENT.has(String(current.kind()))) {
		const inner = named(current)[0];
		if (inner === undefined) return current;
		current = inner;
	}
	return current;
}

/** A literal's single cooked value, or `undefined` when it has none. */
function literalValue(node: SgNode): string | undefined {
	const text = node.text();
	if (!isQuoted(text)) return undefined;
	if (node.kind() === "string")
		return cookedString(text) ?? cookedString(lenient(text));
	if (
		node.kind() === "template_string" &&
		!named(node).some((child) => child.kind() === "template_substitution")
	)
		return cookedString(text) ?? cookedString(lenient(text));
	return undefined;
}

/** A member access: `a.b`, or `a[k]` (whose name is static only for a literal `k`). */
function isMember(node: SgNode): boolean {
	const kind = node.kind();
	return kind === "member_expression" || kind === "subscript_expression";
}

/**
 * The static name a member access reads: `a.b`, and `a["b"]` with a literal
 * key (review r5 LOW: `path["resolve"](p)` and `m["set"](…)` read the same
 * member as the dotted spelling). A computed key has none.
 */
function memberName(member: SgNode): string | undefined {
	if (member.kind() === "subscript_expression") {
		const index = member.field("index");
		return index ? literalValue(unwrap(index)) : undefined;
	}
	const property = member.field("property");
	return property ? cookedIdentifier(property.text()) : undefined;
}

function argumentsOf(call: SgNode): SgNode[] {
	const args = call.field("arguments");
	return args ? named(args) : [];
}

/**
 * A literal's text with the escapes `cookedString` refuses rewritten to the
 * character they hold in sloppy-mode JavaScript: a legacy octal escape, and an
 * unknown escape (`\.` is `.`). A tagged template such as `String.raw` keeps
 * its raw text at runtime, which this reading covers too: a raw backslash
 * cannot spell a letter.
 */
function lenient(text: string): string {
	return text.replace(
		/\\([0-7]{1,3}|[^xu0-7\n\r])/g,
		(whole, escape: string) => {
			if (/^[0-7]+$/.test(escape)) {
				const hex = Number.parseInt(escape, 8).toString(16).padStart(2, "0");
				return hex.length === 2 ? `\\x${hex}` : whole;
			}
			return whole.length === 2 && "bfnrtv'\"`\\".includes(escape)
				? whole
				: escape;
		},
	);
}

function isQuoted(text: string): boolean {
	return text.startsWith('"') || text.startsWith("'") || text.startsWith("`");
}

function realpathSites(root: SgNode): PathIdentitySite[] {
	const sites: PathIdentitySite[] = [];
	for (const node of root.findAll({
		rule: { any: [...NAME_KINDS].map((kind) => ({ kind })) },
	})) {
		if (REALPATH_NAMES.has(cookedIdentifier(node.text())))
			sites.push({
				needle: "raw-realpath",
				line: node.range().start.line,
				form: `name ${node.kind()}`,
			});
	}
	for (const node of root.findAll({
		rule: { any: [{ kind: "string" }, { kind: "template_string" }] },
	})) {
		const text = node.text();
		if (!isQuoted(text)) continue;
		// A template with a substitution has no single cooked value; its pieces
		// are the concatenation residual the sweep header names.
		if (
			node.kind() === "template_string" &&
			named(node).some((child) => child.kind() === "template_substitution")
		)
			continue;
		const cooked = cookedString(text) ?? cookedString(lenient(text));
		if (cooked === undefined)
			sites.push({
				needle: "raw-realpath",
				line: node.range().start.line,
				form: "uncookable string",
			});
		else if (REALPATH_NAMES.has(cooked))
			sites.push({
				needle: "raw-realpath",
				line: node.range().start.line,
				form: "string value",
			});
	}
	return sites;
}

interface ResolveBindings {
	/** Local names that ARE resolve: `import { resolve as r }`, `const r = path.resolve`. */
	callees: Set<string>;
}

function isResolveCallee(node: SgNode, bindings: ResolveBindings): boolean {
	const value = unwrap(node);
	if (isMember(value)) return memberName(value) === "resolve";
	if (value.kind() === "identifier") {
		const name = cookedIdentifier(value.text());
		return name === "resolve" || bindings.callees.has(name);
	}
	return false;
}

function isResolveCall(node: SgNode, bindings: ResolveBindings): boolean {
	const value = unwrap(node);
	if (value.kind() !== "call_expression") return false;
	const callee = value.field("function");
	return callee !== null && isResolveCallee(callee, bindings);
}

function isResolveValue(node: SgNode, bindings: ResolveBindings): boolean {
	const value = unwrap(node);
	if (isResolveCall(value, bindings)) return true;
	if (value.kind() === "identifier" && boundToResolveCall(value, bindings))
		return true;
	// An uncalled resolve: `xs.map(path.resolve)` keys by its result.
	return isResolveCallee(value, bindings);
}

/** Scopes that own declarations, nearest first as a use walks outward. */
const SCOPE_KINDS: ReadonlySet<string> = new Set([
	"program",
	"statement_block",
	"switch_case",
	"switch_default",
	"for_statement",
	"for_in_statement",
	"catch_clause",
	"arrow_function",
	"function_declaration",
	"function_expression",
	"generator_function_declaration",
	"generator_function",
	"method_definition",
]);

/** The names a binding pattern introduces (default values excluded). */
function patternNames(pattern: SgNode): string[] {
	switch (pattern.kind()) {
		case "identifier":
		case "shorthand_property_identifier_pattern":
			return [cookedIdentifier(pattern.text())];
		case "assignment_pattern":
		case "object_assignment_pattern": {
			const left = pattern.field("left") ?? named(pattern)[0];
			return left ? patternNames(left) : [];
		}
		case "pair_pattern": {
			const value = pattern.field("value");
			return value ? patternNames(value) : [];
		}
		case "required_parameter":
		case "optional_parameter": {
			const inner = pattern.field("pattern") ?? named(pattern)[0];
			return inner ? patternNames(inner) : [];
		}
		default:
			return named(pattern).flatMap(patternNames);
	}
}

type Declared = "resolve-call" | "other" | undefined;

function declaratorsOf(declaration: SgNode): SgNode[] {
	return named(declaration).filter(
		(child) => child.kind() === "variable_declarator",
	);
}

function fromDeclarators(
	declarators: SgNode[],
	name: string,
	bindings: ResolveBindings,
): Declared {
	for (const declarator of declarators) {
		const pattern = declarator.field("name");
		if (!pattern || !patternNames(pattern).includes(name)) continue;
		const value = declarator.field("value");
		return pattern.kind() === "identifier" &&
			value &&
			isResolveCall(value, bindings)
			? "resolve-call"
			: "other";
	}
	return undefined;
}

/** What `scope` itself declares `name` as, or `undefined` when it does not. */
function declaredIn(
	scope: SgNode,
	name: string,
	bindings: ResolveBindings,
): Declared {
	switch (scope.kind()) {
		case "program":
		case "statement_block":
		case "switch_case":
		case "switch_default":
			for (const child of named(scope)) {
				const statement =
					child.kind() === "export_statement"
						? (named(child)[0] ?? child)
						: child;
				const kind = statement.kind();
				if (kind === "lexical_declaration" || kind === "variable_declaration") {
					const found = fromDeclarators(
						declaratorsOf(statement),
						name,
						bindings,
					);
					if (found) return found;
				} else if (
					(kind === "function_declaration" ||
						kind === "class_declaration" ||
						kind === "generator_function_declaration") &&
					statement.field("name")?.text() === name
				)
					return "other";
			}
			return undefined;
		case "for_statement": {
			const init = scope.field("initializer");
			return init
				? fromDeclarators(declaratorsOf(init), name, bindings)
				: undefined;
		}
		case "for_in_statement": {
			const left = scope.field("left");
			return left && patternNames(left).includes(name) ? "other" : undefined;
		}
		case "catch_clause": {
			const parameter = scope.field("parameter");
			return parameter && patternNames(parameter).includes(name)
				? "other"
				: undefined;
		}
		default: {
			const parameters = scope.field("parameters") ?? scope.field("parameter");
			return parameters && patternNames(parameters).includes(name)
				? "other"
				: undefined;
		}
	}
}

/** True when the nearest declaration of `use` binds it to a resolve call. */
function boundToResolveCall(use: SgNode, bindings: ResolveBindings): boolean {
	const name = cookedIdentifier(use.text());
	for (let scope = use.parent(); scope; scope = scope.parent()) {
		if (!SCOPE_KINDS.has(String(scope.kind()))) continue;
		const declared = declaredIn(scope, name, bindings);
		if (declared) return declared === "resolve-call";
	}
	return false;
}

function resolveBindings(root: SgNode): ResolveBindings {
	const bindings: ResolveBindings = { callees: new Set() };
	for (const specifier of root.findAll({
		rule: { kind: "import_specifier" },
	})) {
		const parts = named(specifier);
		const imported = parts[0];
		const local = parts[1] ?? parts[0];
		if (imported && local && cookedIdentifier(imported.text()) === "resolve")
			bindings.callees.add(cookedIdentifier(local.text()));
	}
	for (const pair of root.findAll({ rule: { kind: "pair_pattern" } })) {
		const key = pair.field("key");
		const value = pair.field("value");
		if (
			key &&
			value &&
			cookedIdentifier(key.text()) === "resolve" &&
			value.kind() === "identifier"
		)
			bindings.callees.add(cookedIdentifier(value.text()));
	}
	for (const declarator of root.findAll({
		rule: { kind: "variable_declarator" },
	})) {
		const name = declarator.field("name");
		const value = declarator.field("value");
		if (!name || !value || name.kind() !== "identifier") continue;
		const held = unwrap(value);
		if (isMember(held) && memberName(held) === "resolve")
			bindings.callees.add(cookedIdentifier(name.text()));
	}
	return bindings;
}

/** Key values inside `new Map/Set(…)`'s arguments, through the shapes that carry them. */
function collectionKeyValues(node: SgNode, out: SgNode[]): void {
	const value = unwrap(node);
	switch (value.kind()) {
		case "array":
			for (const element of named(value)) collectionKeyValues(element, out);
			return;
		case "spread_element":
			for (const inner of named(value)) collectionKeyValues(inner, out);
			return;
		case "arrow_function": {
			const body = value.field("body");
			if (!body) return;
			if (body.kind() === "statement_block") {
				for (const ret of body.findAll({ rule: { kind: "return_statement" } }))
					for (const inner of named(ret)) collectionKeyValues(inner, out);
			} else collectionKeyValues(body, out);
			return;
		}
		case "call_expression": {
			const callee = value.field("function");
			const method =
				callee && isMember(callee) ? memberName(callee) : undefined;
			if (method === "map" || method === "flatMap") {
				for (const arg of argumentsOf(value)) collectionKeyValues(arg, out);
				return;
			}
			if (method === "from" && callee?.field("object")?.text() === "Array") {
				for (const arg of argumentsOf(value)) collectionKeyValues(arg, out);
				return;
			}
			out.push(value);
			return;
		}
		default:
			out.push(value);
	}
}

function resolveKeyedSites(root: SgNode): PathIdentitySite[] {
	const bindings = resolveBindings(root);
	const sites: PathIdentitySite[] = [];
	const site = (node: SgNode, form: string): void => {
		sites.push({
			needle: "path-resolve-keyed",
			line: node.range().start.line,
			form,
		});
	};
	for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
		const callee = call.field("function");
		if (!callee || !isMember(callee)) continue;
		const method = memberName(callee);
		const args = argumentsOf(call);
		if (method && KEY_METHODS.has(method)) {
			const key = args[0];
			if (key && isResolveValue(key, bindings)) site(key, `.${method} key`);
			continue;
		}
		const target = callee.field("object");
		if (method === "call" && target && isMember(target)) {
			const inner = memberName(target);
			const key = args[1];
			if (
				inner &&
				KEY_METHODS.has(inner) &&
				key &&
				isResolveValue(key, bindings)
			)
				site(key, `.${inner}.call key`);
		}
	}
	for (const subscript of root.findAll({
		rule: { kind: "subscript_expression" },
	})) {
		const index = subscript.field("index");
		if (index && isResolveValue(index, bindings))
			site(index, "subscript index");
	}
	for (const created of root.findAll({ rule: { kind: "new_expression" } })) {
		const constructor = created.field("constructor");
		if (
			!constructor ||
			!KEYED_COLLECTIONS.has(cookedIdentifier(constructor.text()))
		)
			continue;
		const values: SgNode[] = [];
		for (const arg of argumentsOf(created)) collectionKeyValues(arg, values);
		for (const value of values)
			if (isResolveValue(value, bindings))
				site(value, `new ${constructor.text()} element`);
	}
	return sites;
}

const LOOP_KINDS: ReadonlySet<string> = new Set([
	"while_statement",
	"do_statement",
	"for_statement",
	"for_in_statement",
]);

const FUNCTION_KINDS: ReadonlySet<string> = new Set([
	"function_declaration",
	"function_expression",
	"generator_function_declaration",
	"generator_function",
	"arrow_function",
	"method_definition",
]);

/** A comma expression's last operand: `(0, dirname)` calls `dirname`. */
function lastOperand(node: SgNode): SgNode {
	let value = unwrap(node);
	while (value.kind() === "sequence_expression") {
		const parts = named(value);
		const last = parts[parts.length - 1];
		if (last === undefined) break;
		value = unwrap(last);
	}
	return value;
}

/** Local names bound to `dirname`: an import or destructure alias, `const up = path.dirname`, `const up = dirname`, and a `const` of any of these. */
function dirnameBindings(root: SgNode): Set<string> {
	const names = new Set<string>();
	for (const specifier of root.findAll({
		rule: { kind: "import_specifier" },
	})) {
		const parts = named(specifier);
		const imported = parts[0];
		const local = parts[1] ?? parts[0];
		if (imported && local && cookedIdentifier(imported.text()) === "dirname")
			names.add(cookedIdentifier(local.text()));
	}
	for (const pair of root.findAll({ rule: { kind: "pair_pattern" } })) {
		const key = pair.field("key");
		const value = pair.field("value");
		if (
			key &&
			value &&
			cookedIdentifier(key.text()) === "dirname" &&
			value.kind() === "identifier"
		)
			names.add(cookedIdentifier(value.text()));
	}
	// A `const` binding of `dirname` (`path.dirname`, or a bare name already
	// bound) is followed to a fixed point, so `const up = dirname` and
	// `const again = up` bind too (PR #5037 review, Greptile).
	const declarators = root.findAll({ rule: { kind: "variable_declarator" } });
	for (let grew = true; grew;) {
		grew = false;
		for (const declarator of declarators) {
			const name = declarator.field("name");
			const value = declarator.field("value");
			if (!name || !value || name.kind() !== "identifier") continue;
			const bound = cookedIdentifier(name.text());
			if (names.has(bound)) continue;
			const held = lastOperand(value);
			const holdsDirname = isMember(held)
				? memberName(held) === "dirname"
				: held.kind() === "identifier" &&
					(cookedIdentifier(held.text()) === "dirname" ||
						names.has(cookedIdentifier(held.text())));
			if (!holdsDirname) continue;
			names.add(bound);
			grew = true;
		}
	}
	return names;
}

function isDirnameCallee(callee: SgNode, bound: ReadonlySet<string>): boolean {
	const value = lastOperand(callee);
	if (isMember(value)) {
		const name = memberName(value);
		if (name === "dirname") return true;
		// `dirname.call(path, x)` and `dirname.apply(path, [x])`.
		if (name === "call" || name === "apply") {
			const target = value.field("object");
			return target !== null && isDirnameCallee(target, bound);
		}
		return false;
	}
	if (value.kind() !== "identifier") return false;
	const name = cookedIdentifier(value.text());
	return name === "dirname" || bound.has(name);
}

function isParentCall(call: SgNode, bound: ReadonlySet<string>): boolean {
	const callee = call.field("function");
	if (callee === null) return false;
	if (isDirnameCallee(callee, bound)) return true;
	// `resolve(x, "..")` / `join(x, "..")`.
	const target = lastOperand(callee);
	const name = isMember(target)
		? memberName(target)
		: target.kind() === "identifier"
			? cookedIdentifier(target.text())
			: undefined;
	if (name === "resolve" || name === "join")
		return argumentsOf(call).some((arg) => {
			const value = unwrap(arg);
			return value.kind() === "string" && literalValue(value) === "..";
		});
	return false;
}

/** `path.parse(x).dir`. */
function isParseDir(node: SgNode): boolean {
	if (!isMember(node) || memberName(node) !== "dir") return false;
	const object = node.field("object");
	if (object === null) return false;
	const inner = unwrap(object);
	if (inner.kind() !== "call_expression") return false;
	const callee = inner.field("function");
	if (callee === null) return false;
	const target = lastOperand(callee);
	const name = isMember(target)
		? memberName(target)
		: target.kind() === "identifier"
			? cookedIdentifier(target.text())
			: undefined;
	return name === "parse";
}

function isParentValue(node: SgNode, bound: ReadonlySet<string>): boolean {
	if (node.kind() === "call_expression") return isParentCall(node, bound);
	return isParseDir(node);
}

function containsRange(outer: SgNode, inner: SgNode): boolean {
	const a = outer.range();
	const b = inner.range();
	return a.start.index <= b.start.index && b.end.index <= a.end.index;
}

/** The loop a parent value iterates in, stopping at a function boundary. */
function enclosingLoop(node: SgNode): SgNode | undefined {
	for (let scope = node.parent(); scope; scope = scope.parent()) {
		const kind = String(scope.kind());
		if (FUNCTION_KINDS.has(kind)) return undefined;
		if (!LOOP_KINDS.has(kind)) continue;
		// A for-of/for-in iterable is evaluated once, outside the iteration.
		if (kind === "for_in_statement") {
			const body = scope.field("body");
			if (body === null || !containsRange(body, node)) continue;
		}
		return scope;
	}
	return undefined;
}

function iteratesWalkUpDirs(loop: SgNode): boolean {
	const right = loop.field("right");
	if (right === null) return false;
	const value = unwrap(right);
	if (value.kind() !== "call_expression") return false;
	const callee = value.field("function");
	return (
		callee !== null &&
		callee.kind() === "identifier" &&
		cookedIdentifier(callee.text()) === "walkUpDirs"
	);
}

/** A carried value: any assignment whose target is not a member write (`rec.x = …`, `rec[k] = …`). */
function hasCarriedAssignment(loop: SgNode): boolean {
	for (const kind of [
		"assignment_expression",
		"augmented_assignment_expression",
	]) {
		for (const assignment of loop.findAll({ rule: { kind } })) {
			const target = assignment.field("left");
			if (target === null || !isMember(unwrap(target))) return true;
		}
	}
	return false;
}

/** The name a function binds: a declaration, or `const f = () => …`. */
function functionName(fn: SgNode): string | undefined {
	const own = fn.field("name");
	if (own !== null) return cookedIdentifier(own.text());
	const parent = fn.parent();
	if (parent?.kind() === "variable_declarator") {
		const name = parent.field("name");
		if (name !== null && name.kind() === "identifier")
			return cookedIdentifier(name.text());
	}
	return undefined;
}

function upwardWalkSites(root: SgNode): PathIdentitySite[] {
	const bound = dirnameBindings(root);
	const sites: PathIdentitySite[] = [];
	const loops = new Map<number, { loop: SgNode }>();
	const parentValues = [
		...root.findAll({ rule: { kind: "call_expression" } }),
		...root.findAll({ rule: { kind: "member_expression" } }),
		...root.findAll({ rule: { kind: "subscript_expression" } }),
	].filter((node) => isParentValue(node, bound));
	for (const value of parentValues) {
		const loop = enclosingLoop(value);
		if (loop) loops.set(loop.range().start.index, { loop });
	}
	for (const { loop } of loops.values()) {
		const kind = String(loop.kind());
		if (kind === "for_in_statement") {
			if (iteratesWalkUpDirs(loop) || !hasCarriedAssignment(loop)) continue;
			sites.push({
				needle: "hand-rolled-upward-walk",
				line: loop.range().start.line,
				form: "for-of loop with a parent value and a carried assignment",
			});
		} else
			sites.push({
				needle: "hand-rolled-upward-walk",
				line: loop.range().start.line,
				form: kind.replace("_statement", " loop"),
			});
	}
	// A recursive climb: a function calling itself with a parent value inside an argument.
	for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
		const callee = call.field("function");
		if (callee === null || callee.kind() !== "identifier") continue;
		const name = cookedIdentifier(callee.text());
		let fn: SgNode | null = call.parent();
		while (fn && !FUNCTION_KINDS.has(String(fn.kind()))) fn = fn.parent();
		if (fn === null || functionName(fn) !== name) continue;
		const hasParentArg = argumentsOf(call).some(
			(arg) =>
				isParentValue(arg, bound) ||
				[
					...arg.findAll({ rule: { kind: "call_expression" } }),
					...arg.findAll({ rule: { kind: "member_expression" } }),
				].some((inner) => isParentValue(inner, bound)),
		);
		if (hasParentArg)
			sites.push({
				needle: "hand-rolled-upward-walk",
				line: call.range().start.line,
				form: "recursive call with a parent value",
			});
	}
	return sites;
}

const FILE_URI_NAMES: ReadonlySet<string> = new Set([
	"pathToFileURL",
	"fileURLToPath",
]);

const URL_MODULES: ReadonlySet<string> = new Set(["node:url", "url"]);

/** `import { pathToFileURL } from "node:url"`: the unaliased specifier only. */
function isAdmittedUrlImport(name: SgNode): boolean {
	const specifier = name.parent();
	if (specifier?.kind() !== "import_specifier") return false;
	if (named(specifier).length !== 1) return false;
	let statement = specifier.parent();
	while (statement && statement.kind() !== "import_statement")
		statement = statement.parent();
	const source = statement?.field("source");
	if (!source) return false;
	const value = literalValue(source);
	return value !== undefined && URL_MODULES.has(value);
}

/** `fileURLToPath(import.meta.url)`, the callee a bare name and the one argument that literal text. */
function isAdmittedModuleLocation(name: SgNode): boolean {
	if (name.kind() !== "identifier") return false;
	if (cookedIdentifier(name.text()) !== "fileURLToPath") return false;
	const call = name.parent();
	if (call?.kind() !== "call_expression") return false;
	const callee = call.field("function");
	if (!callee || callee.range().start.index !== name.range().start.index)
		return false;
	const args = argumentsOf(call);
	return args.length === 1 && args[0]?.text() === "import.meta.url";
}

function holdsFileScheme(value: string): boolean {
	return value.toLowerCase().includes("file://");
}

function rawFileUriSites(root: SgNode): PathIdentitySite[] {
	const sites: PathIdentitySite[] = [];
	const site = (node: SgNode, form: string): void => {
		sites.push({
			needle: "raw-file-uri",
			line: node.range().start.line,
			form,
		});
	};
	for (const node of root.findAll({
		rule: { any: [...NAME_KINDS].map((kind) => ({ kind })) },
	})) {
		if (!FILE_URI_NAMES.has(cookedIdentifier(node.text()))) continue;
		if (isAdmittedUrlImport(node) || isAdmittedModuleLocation(node)) continue;
		site(node, `name ${node.kind()}`);
	}
	for (const node of root.findAll({ rule: { kind: "string" } })) {
		const value = literalValue(node);
		if (value === undefined) continue;
		if (FILE_URI_NAMES.has(value)) site(node, "string value");
		else if (holdsFileScheme(value)) site(node, "file:// literal");
	}
	for (const node of root.findAll({ rule: { kind: "template_string" } })) {
		const fixed = named(node)
			.filter((child) => child.kind() === "string_fragment")
			.map((child) => {
				const text = child.text();
				return cookedString(`\`${text}\``) ?? text;
			})
			.join("\u0000");
		if (FILE_URI_NAMES.has(fixed)) site(node, "template value");
		else if (holdsFileScheme(fixed)) site(node, "file:// template text");
	}
	for (const node of root.findAll({
		rule: {
			any: [...NAME_KINDS, "type_identifier"].map((kind) => ({ kind })),
		},
	})) {
		if (!BRAND_NAMES.has(cookedIdentifier(node.text()))) continue;
		const forge = brandForgeAncestor(node);
		if (forge !== undefined) site(node, `FileUri in ${forge}`);
	}
	for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
		const callee = call.field("function");
		if (!callee || !URI_DECODERS.has(calleeName(callee))) continue;
		if (argumentsOf(call).some(readsPathname))
			site(call, "hand decode of a URL pathname");
	}
	return sites;
}

/** The brand type and its symbol; only `clients/path-utils.ts` may forge them. */
const BRAND_NAMES: ReadonlySet<string> = new Set(["FileUri", "fileUriBrand"]);

/**
 * Ancestors that turn a mention of the brand into a forge or a carrier: an
 * assertion (`as`, `<T>`) makes a value the brand without `pathToUri`, a
 * call's or constructor's type argument hands it to a generic that may
 * assert inside (`forge<FileUri>(raw)`), and an alias or interface is a
 * new name a cast elsewhere can use (`type F = FileUri; raw as F`), so the
 * carrier itself is the site. A plain annotation (a parameter, a field, a
 * return type, `Promise<FileUri>`) only asks for the brand and is not one.
 */
function brandForgeAncestor(node: SgNode): string | undefined {
	for (let up = node.parent(); up !== null; up = up.parent()) {
		const kind = String(up.kind());
		if (kind === "as_expression" || kind === "type_assertion")
			return "an assertion";
		if (kind === "type_alias_declaration" || kind === "interface_declaration")
			return "a carrier type";
		if (kind === "type_arguments") {
			const owner = up.parent()?.kind();
			if (owner === "call_expression" || owner === "new_expression")
				return "a call's type argument";
		}
	}
	return undefined;
}

const URI_DECODERS: ReadonlySet<string> = new Set([
	"decodeURIComponent",
	"decodeURI",
]);

function calleeName(callee: SgNode): string {
	const target = unwrap(callee);
	if (target.kind() === "member_expression") {
		const property = target.field("property");
		return property ? cookedIdentifier(property.text()) : "";
	}
	if (target.kind() === "subscript_expression") {
		const index = target.field("index");
		return index?.kind() === "string" ? (literalValue(index) ?? "") : "";
	}
	return cookedIdentifier(target.text());
}

/** Whether a value reads `.pathname` (or `["pathname"]`) anywhere inside it. */
function readsPathname(value: SgNode): boolean {
	return [
		value,
		...value.findAll({ rule: { kind: "member_expression" } }),
		...value.findAll({ rule: { kind: "subscript_expression" } }),
	].some((node) => {
		if (node.kind() === "member_expression") {
			const property = node.field("property");
			return (
				property !== null && cookedIdentifier(property.text()) === "pathname"
			);
		}
		if (node.kind() === "subscript_expression") {
			const index = node.field("index");
			return index?.kind() === "string" && literalValue(index) === "pathname";
		}
		return false;
	});
}

/** Every path identity site in one TypeScript source, in source order. */
export function scanPathIdentitySites(source: string): PathIdentitySite[] {
	const root = parse(Lang.TypeScript, source).root();
	return [
		...realpathSites(root),
		...resolveKeyedSites(root),
		...upwardWalkSites(root),
		...rawFileUriSites(root),
	].sort((a, b) => a.line - b.line || a.needle.localeCompare(b.needle));
}
