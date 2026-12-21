/**
 * #6247 slice 2: the census of every LSP method the client sends or handles.
 *
 * The census reads source through the TypeScript checker (the typescript 7
 * `unstable/sync` API over the repo's tsconfig program), never through a list
 * of spellings. The state table is in the slice-2 PR body. It admits these
 * forms, and every other form is a hit:
 *
 * 1. A primitive is a member of vscode-jsonrpc's `MessageConnection`,
 *    identified by its declaration in the library. Every reference to it is
 *    found by the checker's reference search, so a rename, a re-export or a
 *    destructure arrives as a reference and is judged where it stands.
 * 2. A primitive's or a wrapper's method argument is a site when the checker
 *    types it as one string literal, or as a union whose every member is a
 *    string literal (each member is a site and needs its own rule).
 * 3. A method argument that is a parameter of an enclosing function, and never
 *    an assignment target, makes that function a wrapper with one edge. The
 *    wrapper's callable symbol (its name, or the variable a function
 *    expression initialises) is searched the same way, so its callers'
 *    arguments are classified in turn.
 * 4. A primitive `sendRequest` with three or more arguments passes a
 *    cancellation token: vscode-jsonrpc sends `$/cancelRequest` for it, so the
 *    method joins the sent set as `wire`.
 *
 * A hit is anything the census cannot prove: a widened argument (an assertion
 * is looked through, so the type is the checker's, never the author's), a
 * missing or spread one, a reference that is not a direct call, a function
 * with no callable symbol, a second edge, a written parameter, an identifier
 * with a primitive or wrapper name the checker cannot resolve, a computed
 * callee it cannot resolve, a string spelling a primitive name, a catch-all
 * handler name anywhere, a `trace` that may send `$/setTrace`, and a
 * population file the checker never saw.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Node, SourceFile } from "typescript/ast";
import { SyntaxKind } from "typescript/ast";
import { type FileSystemCallbacks, serverFS } from "typescript/fs";
import {
	API,
	type Checker,
	type Project,
	type Symbol as TsSymbol,
	type Type,
	SymbolFlags,
	TypeFlags,
	type UnionType,
} from "typescript/sync";

export type MethodDirection = "send" | "handle";

/** How a method reached the census: a literal type, a literal union, or the library. */
export type MethodForm = "literal" | "union" | "wire";

export interface MethodSite {
	readonly file: string;
	readonly line: number;
	readonly direction: MethodDirection;
	readonly method: string;
	readonly form: MethodForm;
}

export type HitForm =
	| "widened"
	| "foreign"
	| "unseen"
	| "aliased"
	| "anonymous-wrapper"
	| "two-edges"
	| "written"
	| "unresolved"
	| "computed-callee"
	| "needle-as-string"
	| "catch-all"
	| "trace-sends"
	| "unchecked";

export interface CensusHit {
	readonly file: string;
	readonly line: number;
	readonly form: HitForm;
	readonly text: string;
}

export interface MethodCensus {
	readonly sites: readonly MethodSite[];
	readonly hits: readonly CensusHit[];
	/** Every wrapper the census derived, callable name to method-argument index. */
	readonly wrappers: ReadonlyMap<string, number>;
}

export interface CensusOptions {
	/** Absolute repo root; population paths are relative to it. */
	readonly root: string;
	/** Absolute tsconfig whose program the checker builds. */
	readonly tsconfig: string;
	/** Repo-relative posix paths of every population source file, any extension. */
	readonly population: readonly string[];
	/** Absolute path to content, read in place of the disk (plants). */
	readonly overlay?: Readonly<Record<string, string>>;
}

/** The fields this module reads off a node. */
interface N extends Node {
	readonly parent: N;
	readonly name?: N;
	readonly expression?: N;
	readonly arguments?: readonly N[];
	readonly parameters?: readonly N[];
	readonly members?: readonly N[];
	readonly properties?: readonly N[];
	readonly initializer?: N;
	readonly left?: N;
	readonly operatorToken?: N;
	readonly operator?: SyntaxKind;
	readonly dotDotDotToken?: N;
	readonly text?: string;
}

type MethodEdge = {
	readonly kind: "method";
	readonly index: number;
	readonly direction: MethodDirection;
	/** The library's `sendRequest` only: a token there means `$/cancelRequest`. */
	readonly request?: true;
};

type Edge =
	| MethodEdge
	| { readonly kind: "progress"; readonly direction: MethodDirection }
	| { readonly kind: "catch-all" }
	| { readonly kind: "trace" };

const PRIMITIVES: ReadonlyMap<string, Edge> = new Map<string, Edge>([
	[
		"sendRequest",
		{ kind: "method", index: 0, direction: "send", request: true },
	],
	["sendNotification", { kind: "method", index: 0, direction: "send" }],
	["onRequest", { kind: "method", index: 0, direction: "handle" }],
	["onNotification", { kind: "method", index: 0, direction: "handle" }],
	["sendProgress", { kind: "progress", direction: "send" }],
	["onProgress", { kind: "progress", direction: "handle" }],
	["onUnhandledNotification", { kind: "catch-all" }],
	["onUnhandledProgress", { kind: "catch-all" }],
	["trace", { kind: "trace" }],
]);

/**
 * Names no other population code uses: any occurrence that is not a resolved
 * call of the primitive is a hit, in every file.
 */
const CATCH_ALL_NAMES = new Set([
	"onUnhandledNotification",
	"onUnhandledProgress",
	"sendProgress",
]);

const LIBRARY_DECLARATION = "/vscode-jsonrpc/lib/common/connection.d.ts";

const FUNCTION_LIKE = new Set([
	SyntaxKind.FunctionDeclaration,
	SyntaxKind.FunctionExpression,
	SyntaxKind.ArrowFunction,
	SyntaxKind.MethodDeclaration,
	SyntaxKind.Constructor,
	SyntaxKind.GetAccessor,
	SyntaxKind.SetAccessor,
]);

/** Nodes whose `name` declares a member or binding: the name itself runs nothing. */
const DECLARATIONS = new Set([
	...FUNCTION_LIKE,
	SyntaxKind.VariableDeclaration,
	SyntaxKind.Parameter,
	SyntaxKind.PropertyAssignment,
	SyntaxKind.PropertyDeclaration,
	SyntaxKind.PropertySignature,
	SyntaxKind.MethodSignature,
]);

/**
 * Layers that change no value. The census types the core under them, so an
 * assertion (`x as "exit"`) is never read as the checker's proof.
 */
const VALUE_PRESERVING = new Set([
	SyntaxKind.ParenthesizedExpression,
	SyntaxKind.NonNullExpression,
	SyntaxKind.SatisfiesExpression,
	SyntaxKind.AsExpression,
	SyntaxKind.TypeAssertionExpression,
]);

/**
 * Primitive names that are also everyday words (a log level `"trace"`, an
 * `options.onProgress` callback). Their identifiers are judged by symbol like
 * every other; only a string spelling them is not a hit.
 */
const EVERYDAY_NAMES = new Set(["trace", "onProgress"]);

/** A path in the checker's spelling: posix, lowercased on Windows. */
export const normal = (file: string): string => {
	const posix = file.replace(/\\/g, "/");
	return process.platform === "win32" ? posix.toLowerCase() : posix;
};

export const sameNode = (a: Node | undefined, b: Node | undefined): boolean =>
	a !== undefined &&
	b !== undefined &&
	a.pos === b.pos &&
	a.end === b.end &&
	a.kind === b.kind;

const valueOf = (type: Type): string =>
	String((type as Type & { value: unknown }).value);

const isFalse = (type: Type | undefined): boolean =>
	type !== undefined &&
	(type.flags & TypeFlags.BooleanLiteral) !== 0 &&
	(type as Type & { value?: unknown }).value === false;

/** Every string-literal member of `type`, or undefined when one member is not. */
function literalMembers(type: Type | undefined): string[] | undefined {
	if (!type) return undefined;
	if (type.flags & TypeFlags.StringLiteral) return [valueOf(type)];
	if (!(type.flags & TypeFlags.Union)) return undefined;
	const out: string[] = [];
	for (const member of (type as UnionType).getTypes()) {
		if (!(member.flags & TypeFlags.StringLiteral)) return undefined;
		out.push(valueOf(member));
	}
	return out.length > 0 ? out : undefined;
}

/**
 * True when `node` is written. This is TypeScript's own assignment-target
 * grammar (`getAssignmentTargetKind`), which is closed: an assignment's left
 * side, a `++`/`--` operand, a for-in/of head, or an element of a
 * destructuring pattern in one of those.
 */
export function isWriteTarget(node: Node): boolean {
	let current = node as N;
	for (;;) {
		const parent = current.parent;
		if (!parent) return false;
		switch (parent.kind) {
			case SyntaxKind.BinaryExpression: {
				const op = parent.operatorToken?.kind ?? SyntaxKind.Unknown;
				return (
					sameNode(parent.left, current) &&
					op >= SyntaxKind.FirstAssignment &&
					op <= SyntaxKind.LastAssignment
				);
			}
			case SyntaxKind.PrefixUnaryExpression:
			case SyntaxKind.PostfixUnaryExpression:
				return (
					parent.operator === SyntaxKind.PlusPlusToken ||
					parent.operator === SyntaxKind.MinusMinusToken
				);
			case SyntaxKind.ForInStatement:
			case SyntaxKind.ForOfStatement:
				return sameNode(parent.initializer, current);
			case SyntaxKind.ParenthesizedExpression:
			case SyntaxKind.ArrayLiteralExpression:
			case SyntaxKind.SpreadElement:
			case SyntaxKind.NonNullExpression:
			case SyntaxKind.AsExpression:
			case SyntaxKind.SatisfiesExpression:
			case SyntaxKind.TypeAssertionExpression:
				current = parent;
				continue;
			case SyntaxKind.SpreadAssignment:
				current = parent.parent;
				continue;
			case SyntaxKind.ShorthandPropertyAssignment:
				if (!sameNode(parent.name, current)) return false;
				current = parent.parent;
				continue;
			case SyntaxKind.PropertyAssignment:
				if (sameNode(parent.name, current)) return false;
				current = parent.parent;
				continue;
			default:
				return false;
		}
	}
}

/** The call whose callee is `ref` (`f(...)`, `x.f(...)`, `x?.f(...)`), if any. */
export function callOf<T extends Node>(ref: T): T | undefined {
	const r = ref as unknown as N;
	const parent = r.parent;
	const callee =
		parent?.kind === SyntaxKind.PropertyAccessExpression &&
		sameNode(parent.name, r)
			? parent
			: r;
	const call = callee.parent;
	return call?.kind === SyntaxKind.CallExpression &&
		sameNode(call.expression, callee)
		? (call as unknown as T)
		: undefined;
}

/** True inside a type (`typeof f`, `C["trace"]`), which never runs. */
export function inType(ref: Node): boolean {
	for (let n: N | undefined = (ref as N).parent; n; n = n.parent)
		if (n.kind >= SyntaxKind.FirstTypeNode && n.kind <= SyntaxKind.LastTypeNode)
			return true;
	return false;
}

/**
 * True when `ref` names its own declaration, is an import or export specifier
 * (the reference search returns the alias's own uses), or sits in a type.
 */
function isDeclarationName(ref: N): boolean {
	const parent = ref.parent;
	if (!parent) return false;
	if (
		parent.kind === SyntaxKind.ImportSpecifier ||
		parent.kind === SyntaxKind.ExportSpecifier ||
		inType(ref)
	)
		return true;
	return (
		sameNode(parent.name, ref) &&
		(FUNCTION_LIKE.has(parent.kind) ||
			parent.kind === SyntaxKind.VariableDeclaration ||
			parent.kind === SyntaxKind.MethodSignature ||
			parent.kind === SyntaxKind.PropertySignature)
	);
}

/** The names a caller reaches a function by, or undefined when it has none. */
function callableNames(fn: N): N[] | undefined {
	const named = fn.name?.kind === SyntaxKind.Identifier ? fn.name : undefined;
	if (
		fn.kind === SyntaxKind.FunctionDeclaration ||
		fn.kind === SyntaxKind.MethodDeclaration
	)
		return named ? [named] : undefined;
	if (
		fn.kind !== SyntaxKind.FunctionExpression &&
		fn.kind !== SyntaxKind.ArrowFunction
	)
		return undefined;
	const holder = fn.parent;
	if (
		holder?.kind !== SyntaxKind.VariableDeclaration ||
		!sameNode(holder.initializer, fn) ||
		holder.name?.kind !== SyntaxKind.Identifier
	)
		return undefined;
	return named ? [holder.name, named] : [holder.name];
}

/** The disk, with `overlay` files (and their directories) laid over it. */
export function overlayFs(
	files: ReadonlyMap<string, string>,
): FileSystemCallbacks {
	const overlay = new Map(
		[...files].map(([file, text]) => [normal(file), text]),
	);
	const dirs = new Map<string, Set<string>>();
	for (const file of overlay.keys()) {
		let child = file;
		for (let dir = path.posix.dirname(file); dir !== child;) {
			const entries = dirs.get(dir) ?? new Set<string>();
			entries.add(path.posix.basename(child));
			dirs.set(dir, entries);
			child = dir;
			dir = path.posix.dirname(dir);
		}
	}
	return {
		readFile: (file) => {
			const at = normal(file);
			return overlay.has(at) ? overlay.get(at) : serverFS.useOS;
		},
		fileExists: (file) => (overlay.has(normal(file)) ? true : serverFS.useOS),
		directoryExists: (dir) => (dirs.has(normal(dir)) ? true : serverFS.useOS),
		// A directory holding an overlay entry lists the disk's entries plus the
		// overlay's; every other directory is the disk's alone.
		getAccessibleEntries: (dir) => {
			const at = normal(dir);
			const entries = dirs.get(at);
			if (!entries) return serverFS.useOS;
			const files = new Set<string>();
			const directories = new Set<string>();
			for (const entry of fs.existsSync(dir)
				? fs.readdirSync(dir, { withFileTypes: true })
				: []) {
				const real = entry.isSymbolicLink()
					? fs.statSync(path.join(dir, entry.name), { throwIfNoEntry: false })
					: entry;
				if (real?.isDirectory()) directories.add(entry.name);
				else if (real?.isFile()) files.add(entry.name);
			}
			for (const entry of entries)
				(overlay.has(`${at}/${entry}`) ? files : directories).add(entry);
			return {
				files: [...files],
				directories: [...directories],
				symlinks: undefined,
			};
		},
		realpath: serverFS.useOS,
		stat: serverFS.useOS,
		writeFile: serverFS.useOS,
		removeFile: serverFS.useOS,
	};
}

export function runMethodCensus(options: CensusOptions): MethodCensus {
	const overlay = new Map(
		Object.entries(options.overlay ?? {}).map(([k, v]) => [normal(k), v]),
	);
	const api = new API({ cwd: options.root, fs: overlayFs(overlay) });
	try {
		const snapshot = api.createSnapshot({ openProjects: [options.tsconfig] });
		const project = snapshot.getProjects()[0];
		if (!project) throw new Error(`no project for ${options.tsconfig}`);
		return new Census(project, options).run();
	} finally {
		api.close();
	}
}

class Census {
	private readonly checker: Checker;
	private readonly files: SourceFile[] = [];
	private readonly relOf = new Map<string, string>();
	private readonly sites: MethodSite[] = [];
	private readonly hits: CensusHit[] = [];
	/** Wrapper function key to its one edge; `null` once it was refused. */
	private readonly edges = new Map<string, MethodEdge | null>();
	private readonly wrappers = new Map<string, number>();
	/** Every classified call: a catch-all name there is already judged. */
	private readonly classified = new Set<string>();
	/** The declaration node of every followed wrapper's callable name. */
	private readonly wrapperDeclarations = new Set<string>();
	private readonly queue: Array<{ names: readonly N[]; edge: Edge }> = [];

	constructor(
		private readonly project: Project,
		private readonly options: CensusOptions,
	) {
		this.checker = project.checker;
	}

	run(): MethodCensus {
		const program = this.project.program;
		const inProgram = new Set(program.getSourceFileNames().map(normal));
		for (const rel of this.options.population) {
			const abs = normal(path.join(this.options.root, rel));
			this.relOf.set(abs, rel);
			const file = inProgram.has(abs) ? program.getSourceFile(abs) : undefined;
			if (!file) {
				this.hits.push({ file: rel, line: 0, form: "unchecked", text: rel });
				continue;
			}
			this.files.push(file);
		}
		for (const [name, member] of this.libraryMembers(inProgram)) {
			const edge = PRIMITIVES.get(name);
			if (edge) this.queue.push({ names: [member], edge });
		}
		for (let next = this.queue.shift(); next; next = this.queue.shift())
			this.follow(next.names, next.edge);
		this.scanNames();
		return { sites: this.sites, hits: this.hits, wrappers: this.wrappers };
	}

	/** The name node of each primitive's declaration in `MessageConnection`. */
	private libraryMembers(inProgram: ReadonlySet<string>): Map<string, N> {
		const lib = [...inProgram].find((f) => f.endsWith(LIBRARY_DECLARATION));
		const source = lib ? this.project.program.getSourceFile(lib) : undefined;
		if (!source)
			throw new Error(`${LIBRARY_DECLARATION} is not in the checker's program`);
		const out = new Map<string, N>();
		const visit = (node: Node): void => {
			const n = node as N;
			if (
				n.kind === SyntaxKind.InterfaceDeclaration &&
				n.name?.text === "MessageConnection"
			) {
				for (const member of n.members ?? []) {
					const name = member.name?.text;
					if (name && PRIMITIVES.has(name) && !out.has(name) && member.name)
						out.set(name, member.name);
				}
			}
			node.forEachChild(visit);
		};
		source.forEachChild(visit);
		const missing = [...PRIMITIVES.keys()].filter((name) => !out.has(name));
		if (missing.length > 0)
			throw new Error(
				`MessageConnection no longer declares ${missing.join(", ")}`,
			);
		return out;
	}

	private rel(node: Node): string | undefined {
		return this.relOf.get(normal(node.getSourceFile().fileName));
	}

	private line(node: Node): number {
		const file = node.getSourceFile();
		return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
	}

	private key(node: Node): string {
		return `${normal(node.getSourceFile().fileName)}:${node.pos}:${node.end}`;
	}

	private hit(node: Node, form: HitForm): void {
		this.hits.push({
			file: this.rel(node) ?? normal(node.getSourceFile().fileName),
			line: this.line(node),
			form,
			text: node.getText().split("\n")[0].trim().slice(0, 120),
		});
	}

	private site(
		node: Node,
		direction: MethodDirection,
		method: string,
		form: MethodForm,
	): void {
		this.sites.push({
			file: this.rel(node) ?? "",
			line: this.line(node),
			direction,
			method,
			form,
		});
	}

	/** Judge every population reference to the symbol `names` declare. */
	private follow(names: readonly N[], edge: Edge): void {
		for (const name of names) {
			for (const entry of this.project.languageService.getReferencedSymbolsForNode(
				name,
				name.getStart(),
			)) {
				for (const handle of entry.references) {
					if (!this.relOf.has(normal(handle.path))) continue;
					const ref = handle.resolve(this.project) as N | undefined;
					if (!ref || isDeclarationName(ref)) continue;
					const call = callOf(ref);
					if (!call) {
						this.hit(ref, "aliased");
						continue;
					}
					this.classified.add(this.key(call));
					this.classifyCall(call, edge);
				}
			}
		}
	}

	private classifyCall(call: N, edge: Edge): void {
		const args = call.arguments ?? [];
		if (edge.kind === "catch-all") {
			this.hit(call, "catch-all");
			return;
		}
		if (edge.kind === "progress") {
			this.site(call, edge.direction, "$/progress", "literal");
			return;
		}
		if (edge.kind === "trace") {
			this.classifyTrace(call, args);
			return;
		}
		if (edge.request && args.length >= 3)
			this.site(call, "send", "$/cancelRequest", "wire");
		const spread = args.findIndex((a) => a.kind === SyntaxKind.SpreadElement);
		const arg = args[edge.index];
		if (!arg || (spread !== -1 && spread <= edge.index)) {
			this.hit(call, "unseen");
			return;
		}
		let core = arg;
		while (VALUE_PRESERVING.has(core.kind) && core.expression)
			core = core.expression;
		if (
			core.kind === SyntaxKind.Identifier &&
			this.forwardParameter(core, edge)
		)
			return;
		const members = literalMembers(this.checker.getTypeAtLocation(core));
		if (!members) {
			this.hit(arg, "widened");
			return;
		}
		for (const method of members)
			this.site(
				call,
				edge.direction,
				method,
				members.length > 1 ? "union" : "literal",
			);
	}

	/**
	 * A computed callee the checker types as a function declared outside
	 * vscode-jsonrpc (`[Symbol.iterator]()`); an `any` callee, or one that
	 * reaches a primitive, is not known.
	 */
	private knownComputedCallee(callee: N): boolean {
		const type = this.checker.getTypeAtLocation(callee);
		const declarations = type?.getSymbol()?.declarations ?? [];
		return (
			declarations.length > 0 &&
			!declarations.some((d) => normal(d.path).endsWith(LIBRARY_DECLARATION))
		);
	}

	/**
	 * When `id` is a parameter of an enclosing function, record that function
	 * as a wrapper (or refuse it) and return true: its callers carry the method.
	 */
	private forwardParameter(id: N, edge: MethodEdge): boolean {
		const symbol = this.checker.getSymbolAtLocation(id);
		const declaration = symbol?.declarations[0];
		if (!symbol || declaration?.kind !== SyntaxKind.Parameter) return false;
		const param = declaration.resolve(this.project) as N | undefined;
		const fn = param?.parent;
		if (!param || !fn) return false;
		const params = fn.parameters ?? [];
		const index = params.findIndex((p) => sameNode(p, param));
		// A rest parameter collects several arguments, and a `this` parameter
		// shifts every index: neither maps to one caller argument.
		if (param.dotDotDotToken || params[0]?.name?.text === "this") {
			this.hit(id, "widened");
			return true;
		}
		if (this.written(symbol, fn)) {
			this.hit(id, "written");
			return true;
		}
		const fnKey = this.key(fn);
		const known = this.edges.get(fnKey);
		if (known !== undefined) {
			if (
				known !== null &&
				(known.index !== index || known.direction !== edge.direction)
			) {
				this.edges.set(fnKey, null);
				this.hit(fn.name ?? fn, "two-edges");
			}
			return true;
		}
		const names = callableNames(fn);
		if (!names) {
			this.edges.set(fnKey, null);
			this.hit(fn, "anonymous-wrapper");
			return true;
		}
		const next: MethodEdge = {
			kind: "method",
			index,
			direction: edge.direction,
		};
		this.edges.set(fnKey, next);
		this.wrappers.set(names[0].text ?? "", index);
		for (const name of names)
			this.wrapperDeclarations.add(this.key(name.parent));
		this.queue.push({ names, edge: next });
		return true;
	}

	private written(symbol: TsSymbol, fn: N): boolean {
		return this.checker
			.getReferencesToSymbolInFile(fn.getSourceFile().fileName, symbol)
			.some((handle) => {
				const ref = handle.resolve(this.project) as N | undefined;
				return ref !== undefined && isWriteTarget(ref);
			});
	}

	/** `trace(v, t)` sends nothing; a third argument may ask for `$/setTrace`. */
	private classifyTrace(call: N, args: readonly N[]): void {
		if (args.some((a) => a.kind === SyntaxKind.SpreadElement)) {
			this.hit(call, "trace-sends");
			return;
		}
		const options = args[2];
		if (!options) return;
		const type = this.checker.getTypeAtLocation(options);
		if (isFalse(type)) return;
		// Only a fresh object literal proves its own keys: a value typed
		// without `sendNotification` may still carry it at run time, and a
		// spread or computed key adds keys the type does not list.
		const literal =
			options.kind === SyntaxKind.ObjectLiteralExpression &&
			(options.properties ?? []).every(
				(p) =>
					p.kind !== SyntaxKind.SpreadAssignment &&
					p.name?.kind !== SyntaxKind.ComputedPropertyName,
			);
		if (literal && type && type.flags & TypeFlags.Object) {
			const flag = this.checker
				.getPropertiesOfType(type)
				.find((p) => p.name === "sendNotification");
			if (!flag || isFalse(this.checker.getTypeOfSymbol(flag))) return;
		}
		this.hit(call, "trace-sends");
	}

	/**
	 * True when `symbol` (through an import alias) is declared by vscode-jsonrpc
	 * or is a followed wrapper. A local interface, a generic constraint, a
	 * structural object or a class that implements the connection declares its
	 * own member, which the reference search never reaches (#6268 verify F16).
	 */
	private known(symbol: TsSymbol): boolean {
		const target =
			symbol.flags & SymbolFlags.Alias
				? this.checker.getAliasedSymbol(symbol)
				: symbol;
		return target.declarations.some((d) => {
			if (normal(d.path).endsWith(LIBRARY_DECLARATION)) return true;
			const node = d.resolve(this.project);
			return node !== undefined && this.wrapperDeclarations.has(this.key(node));
		});
	}

	/**
	 * Every population identifier and string the reference search cannot
	 * vouch for: a primitive or wrapper name the checker cannot resolve, a
	 * catch-all name outside a classified call, a string spelling a
	 * primitive, and a computed callee the checker cannot resolve.
	 */
	private scanNames(): void {
		const names = new Set([...PRIMITIVES.keys(), ...this.wrappers.keys()]);
		for (const file of this.files) {
			const identifiers: N[] = [];
			const visit = (node: Node): void => {
				const n = node as N;
				if (n.kind === SyntaxKind.Identifier) {
					if (names.has(n.text ?? "")) identifiers.push(n);
				} else if (
					(n.kind === SyntaxKind.StringLiteral ||
						n.kind === SyntaxKind.NoSubstitutionTemplateLiteral) &&
					PRIMITIVES.has(n.text ?? "") &&
					!EVERYDAY_NAMES.has(n.text ?? "") &&
					!inType(n)
				)
					this.hit(n, "needle-as-string");
				else if (
					n.kind === SyntaxKind.CallExpression &&
					n.expression?.kind === SyntaxKind.ElementAccessExpression &&
					!this.knownComputedCallee(n.expression)
				)
					this.hit(n, "computed-callee");
				node.forEachChild(visit);
			};
			file.forEachChild(visit);
			if (identifiers.length === 0) continue;
			const symbols = this.checker.getSymbolAtLocation(identifiers);
			identifiers.forEach((id, i) => {
				const symbol = symbols[i];
				if (!symbol) {
					this.hit(id, "unresolved");
					return;
				}
				const call = callOf(id);
				if (
					CATCH_ALL_NAMES.has(id.text ?? "") &&
					!(call && this.classified.has(this.key(call)))
				)
					this.hit(id, "catch-all");
				else if (
					!EVERYDAY_NAMES.has(id.text ?? "") &&
					// A declaration sends nothing; each use of it is judged here.
					!(
						DECLARATIONS.has(id.parent?.kind ?? SyntaxKind.Unknown) &&
						sameNode(id.parent?.name, id)
					) &&
					!this.known(symbol)
				)
					this.hit(id, "foreign");
			});
		}
	}
}
