/**
 * #6291: the #6230 I4 census of the diagnostic evidence owner, read through
 * the TypeScript checker (the typescript 7 `unstable/sync` API over the
 * production tree), never through a list of spellings.
 *
 * The owner may read an admitted subset of the client state's fields and must
 * not let the state reach code that could read the rest (the server identity).
 * The census finds the state by type and symbol, so an alias, an import alias,
 * a type alias or a shadowing local is the checker's to resolve, and a comment
 * is not a node at all. A *carrier* is an owner value that is, or may be, the
 * state:
 *
 * - one the checker types as state-bearing (the state, a view or copy of it,
 *   or a value holding one, a local object type with a property the state fits
 *   included), or a reference whose symbol is declared so (a type guard cannot
 *   narrow it away);
 * - any value typed *open*, whatever its syntax (a read, a call, a `yield`,
 *   an `await`, a spread): `any`, a type the state is assignable to, a type
 *   parameter that admits it, a union with an open member or an intersection
 *   of open members. Code out of sight can hand the state in through it. A
 *   literal is new and a wrapper is its operand, so neither is a value; a
 *   binary operator's result is judged through its operands (F6).
 *   One inlet is admitted, because its every writer is judged: an owner
 *   parameter (its writers are the calls, judged below);
 * - an implicit `this` (no explicit `this` parameter), whatever its type:
 *   `Function.prototype.call` does not check it;
 * - a reference to a local the owner initialised from a carrier.
 *
 * Each carrier is judged where it stands, stepped out through parentheses,
 * `!`, `as`, `<T>` and `satisfies`; one that is not state-bearing is judged as
 * a cast. These flows are admitted:
 *
 * - F1 a field read `C.f` (or `C?.f`) where `f` resolves to a declared state
 *   member on the policy's read list;
 * - F2 `C.<labelField>` as the value of a label property (through object
 *   literals only) in a direct argument of a call the checker resolves to a
 *   telemetry function in its own module, or as a substitution in a template
 *   that is a direct argument of one;
 * - F3 argument i of a call whose callee is an identifier naming an owner
 *   function (a declaration with a body, or a `const` initialised with a
 *   function), which is also the signature the checker resolves, with no
 *   spread at or before i, and whose parameter i is a plain, non-rest
 *   identifier typed state-bearing;
 * - F4 the initializer of a variable with a plain identifier name (its
 *   references become carriers);
 * - F5 on a carrier whose cast or annotation hid the state, a read `C.f` that
 *   is not invoked (a call, `new` or a tagged template would hand it the state
 *   as `this`), where `f` resolves to a property the owner itself declares
 *   and is not a state field off the read list;
 * - F6 an operand of `??`, `||`, `&&`, a comma's right side, a conditional's
 *   branch or `await`, whose result is itself a carrier;
 * - F7 the operand of `typeof`, or a side of `===`, `!==`, `==` or `!=`
 *   whose other side is a literal (these read no field; the server-id
 *   tripwire below still reads the literal).
 *
 * Everything else a carrier meets is a hit, wherever its target is declared:
 * JSON.stringify, Reflect, Object.*, `.call`, a member that is not an admitted
 * field, an element access, a spread, a template, a return, an assignment, a
 * pattern, any other comparison.
 *
 * The parameter inlet: a state-bearing parameter bound by a pattern is a hit,
 * and a parameter typed `any` is a hit. An *open* parameter (not
 * state-bearing, but open as above) is a hit when its function
 * has no name a call can reach (a callback: its caller is out of sight);
 * otherwise it is a hit at every production call that hands it a
 * state-bearing or `any` argument, and at every reference that is not a
 * direct call. Reassigning an owner function declaration is a hit.
 *
 * Kept from the spelling census, as syntax: the owner's imports are a fixed
 * list; a dynamic `import()`, a `require` or `eval` reference and `arguments`
 * are hits; and a string or template text holding a registered server id as
 * a word is a hit (a tripwire for a value another module hands in).
 */

import * as path from "node:path";
import type { Node, SourceFile } from "typescript/unstable/ast";
import { isExpression, NodeFlags, SyntaxKind } from "typescript/unstable/ast";
import {
	API,
	type Checker,
	type NodeHandle,
	ObjectFlags,
	type Project,
	SignatureKind,
	type Symbol as TsSymbol,
	SymbolFlags,
	type Type,
	TypeFlags,
	type TypeParameter,
	type TypeReference,
} from "typescript/unstable/sync";
import {
	callOf,
	inType,
	isWriteTarget,
	normal,
	overlayFs,
	sameNode as same,
} from "./lsp-method-census.js";

export type OwnerHitForm =
	| "field"
	| "member"
	| "cast-read"
	| "escape"
	| "pattern"
	| "any-parameter"
	| "open-parameter"
	| "open-reference"
	| "rebound-function"
	| "arguments"
	| "import"
	| "dynamic-import"
	| "server-id";

export interface OwnerHit {
	/** The owner file whose judgement found it (a plant's copy, for a plant). */
	readonly owner: string;
	/** Repo-relative posix path of the file the hit stands in. */
	readonly file: string;
	readonly line: number;
	readonly form: OwnerHitForm;
	readonly what: string;
}

export interface OwnerPolicy {
	/** Repo-relative file declaring the state interface. */
	readonly stateFile: string;
	readonly stateType: string;
	/** State fields the owner may read (F1). */
	readonly stateReads: ReadonlySet<string>;
	/** The identity field a telemetry label may carry (F2). */
	readonly labelField: string;
	readonly labelKeys: ReadonlySet<string>;
	/** Telemetry functions, by repo-relative declaring file and name (F2). */
	readonly telemetry: ReadonlyArray<{ file: string; name: string }>;
	/** The owner's admitted import specifiers. */
	readonly imports: ReadonlyArray<{ from: string; typeOnly: boolean }>;
	readonly serverIds: ReadonlySet<string>;
}

export interface OwnerCensusOptions {
	/** Absolute repo root. */
	readonly root: string;
	/** tsconfig `include` globs relative to the root: the production program. */
	readonly include: readonly string[];
	/** Repo-relative files judged as the owner (the owner, or planted copies). */
	readonly owners: readonly string[];
	/** Repo-relative path to content, read in place of the disk. */
	readonly overlay?: Readonly<Record<string, string>>;
	readonly policy: OwnerPolicy;
}

export interface OwnerCensus {
	readonly hits: readonly OwnerHit[];
	/** Every field the state interface declares, from the checker. */
	readonly stateFields: readonly string[];
}

/** The fields this module reads off a node. */
interface N extends Node {
	readonly parent: N;
	readonly name?: N;
	readonly propertyName?: N;
	readonly expression?: N;
	readonly arguments?: readonly N[];
	readonly parameters?: readonly N[];
	readonly members?: readonly N[];
	readonly initializer?: N;
	readonly left?: N;
	readonly right?: N;
	readonly operatorToken?: N;
	readonly whenTrue?: N;
	readonly whenFalse?: N;
	readonly body?: N;
	readonly dotDotDotToken?: N;
	readonly importClause?: N & { readonly phaseModifier?: SyntaxKind };
	readonly moduleSpecifier?: N;
	readonly text?: string;
}

/** Layers that change no value; a cast may hide the type, never the value. */
const WRAPPERS = new Set([
	SyntaxKind.ParenthesizedExpression,
	SyntaxKind.NonNullExpression,
	SyntaxKind.AsExpression,
	SyntaxKind.TypeAssertionExpression,
	SyntaxKind.SatisfiesExpression,
]);

const CASTS = new Set([
	SyntaxKind.AsExpression,
	SyntaxKind.TypeAssertionExpression,
]);

/** F7: equality operators, and the literals a carrier may be compared to. */
const EQUALITIES = new Set([
	SyntaxKind.EqualsEqualsEqualsToken,
	SyntaxKind.ExclamationEqualsEqualsToken,
	SyntaxKind.EqualsEqualsToken,
	SyntaxKind.ExclamationEqualsToken,
]);

const LITERALS = new Set([
	SyntaxKind.StringLiteral,
	SyntaxKind.NumericLiteral,
	SyntaxKind.BigIntLiteral,
	SyntaxKind.NoSubstitutionTemplateLiteral,
	SyntaxKind.NullKeyword,
	SyntaxKind.TrueKeyword,
	SyntaxKind.FalseKeyword,
]);

/** Expressions whose value is new, never one read from anywhere: a literal
 *  (a module specifier has no type, which reads as open) and an array literal
 *  (an element that is the state is judged where it stands; the checker API
 *  panics typing `[] as []`). With the wrappers, whose value is their
 *  operand's, these are the expressions that are not values. */
const FRESH = new Set([...LITERALS, SyntaxKind.ArrayLiteralExpression]);

/** Operators whose result can be one of their operands (F6). */
const PASSING_OPERATORS = new Set([
	SyntaxKind.QuestionQuestionToken,
	SyntaxKind.BarBarToken,
	SyntaxKind.AmpersandAmpersandToken,
	SyntaxKind.CommaToken,
]);

const FUNCTION_LIKE = new Set([
	SyntaxKind.FunctionDeclaration,
	SyntaxKind.FunctionExpression,
	SyntaxKind.ArrowFunction,
	SyntaxKind.MethodDeclaration,
	SyntaxKind.Constructor,
	SyntaxKind.GetAccessor,
	SyntaxKind.SetAccessor,
]);

/** Nodes whose `name` declares a binding or member: the name reads nothing. */
const NAMING = new Set([
	...FUNCTION_LIKE,
	SyntaxKind.VariableDeclaration,
	SyntaxKind.Parameter,
	SyntaxKind.BindingElement,
	SyntaxKind.PropertyAssignment,
	SyntaxKind.PropertyDeclaration,
	SyntaxKind.PropertySignature,
	SyntaxKind.MethodSignature,
	SyntaxKind.InterfaceDeclaration,
	SyntaxKind.TypeAliasDeclaration,
	SyntaxKind.ClassDeclaration,
	SyntaxKind.EnumDeclaration,
	SyntaxKind.EnumMember,
	SyntaxKind.TypeParameter,
	SyntaxKind.ImportClause,
	SyntaxKind.ImportSpecifier,
	SyntaxKind.NamespaceImport,
	SyntaxKind.ExportSpecifier,
	SyntaxKind.ImportEqualsDeclaration,
	SyntaxKind.LabeledStatement,
]);

/** Plain primitives (plus `never`), excluding template-literal and
 *  string-mapping types which carry `TypeFlags.Primitive` even when they
 *  contain an unresolved type parameter. */
const PLAIN_PRIMITIVE =
	(TypeFlags.Primitive &
		~(TypeFlags.TemplateLiteral | TypeFlags.StringMapping)) |
	TypeFlags.Never;

const nodeKey = (node: Node): string =>
	[node.pos, node.end, node.kind].join(":");

const handleKey = (handle: NodeHandle): string =>
	`${normal(handle.path)}#${handle.index}`;

/** True when the identifier only names a declaration, a member or a type. */
function namesOnly(id: N): boolean {
	const parent = id.parent;
	if (!parent) return true;
	if (parent.kind === SyntaxKind.PropertyAccessExpression)
		return same(parent.name, id);
	if (
		parent.kind === SyntaxKind.QualifiedName ||
		parent.kind === SyntaxKind.BreakStatement ||
		parent.kind === SyntaxKind.ContinueStatement
	)
		return true;
	if (
		NAMING.has(parent.kind) &&
		(same(parent.name, id) || same(parent.propertyName, id))
	)
		return true;
	return inType(id);
}

/** True when `node` is a `this` keyword with no explicit `this` parameter on
 *  its enclosing non-arrow function (so any caller can bind it via `.call`). */
function hasImplicitThis(node: N): boolean {
	for (let p: N | undefined = node.parent; p; p = p.parent) {
		if (!FUNCTION_LIKE.has(p.kind) || p.kind === SyntaxKind.ArrowFunction)
			continue;
		return !(p.parameters ?? []).some(
			(param) =>
				param.name?.kind === SyntaxKind.Identifier &&
				param.name.text === "this",
		);
	}
	return true;
}

/** Is `node` (through value-preserving wrappers) a callee, so its receiver
 *  becomes `this`? A call, an optional call, `new` and a tagged template. */
function invoked(node: N): boolean {
	let value = node;
	let parent = node.parent;
	while (parent && WRAPPERS.has(parent.kind)) {
		value = parent;
		parent = parent.parent;
	}
	if (!parent) return false;
	if (
		parent.kind === SyntaxKind.CallExpression ||
		parent.kind === SyntaxKind.NewExpression
	)
		return same(parent.expression, value);
	return (
		parent.kind === SyntaxKind.TaggedTemplateExpression &&
		same((parent as N & { tag?: N }).tag, value)
	);
}

function nameText(node: N | undefined): string | undefined {
	if (!node) return undefined;
	if (
		node.kind === SyntaxKind.Identifier ||
		node.kind === SyntaxKind.StringLiteral ||
		node.kind === SyntaxKind.NoSubstitutionTemplateLiteral
	)
		return node.text;
	return undefined;
}

export function runOwnerCensus(options: OwnerCensusOptions): OwnerCensus {
	const configDir = path.join(options.root, ".owner-census");
	const config = path.join(configDir, "tsconfig.json");
	const files: Record<string, string> = {
		[config]: JSON.stringify({
			extends: "../tsconfig.json",
			include: options.include.map((glob) => `../${glob}`),
			exclude: ["../**/*.test.ts"],
			files: options.owners.map((owner) => `../${owner}`),
		}),
	};
	for (const [rel, text] of Object.entries(options.overlay ?? {}))
		files[path.join(options.root, rel)] = text;
	const api = new API({
		cwd: options.root,
		fs: overlayFs(new Map(Object.entries(files))),
	});
	try {
		const snapshot = api.updateSnapshot({ openProjects: [config] });
		const project = snapshot.getProjects()[0];
		if (!project) throw new Error(`no project for ${config}`);
		return new OwnerCensusRun(project, options).run();
	} finally {
		api.close();
	}
}

class OwnerCensusRun {
	private readonly checker: Checker;
	private readonly hits: OwnerHit[] = [];
	private readonly bearing = new Map<number, boolean>();
	private readonly openness = new Map<number, boolean>();
	private readonly inlets = new Map<number, boolean>();
	private stateType!: Type;
	/** Handle keys of every declaration of a state member. */
	private readonly memberKeys = new Set<string>();
	private readonly stateFields = new Set<string>();
	private owner!: SourceFile;
	private ownerRel = "";
	/** Per owner: every identifier's and member name's symbol, and every
	 *  parameter name's type, each fetched in one batch. */
	private symbolAt = new Map<string, TsSymbol | undefined>();
	private parameterTypeAt = new Map<string, Type | undefined>();

	constructor(
		private readonly project: Project,
		private readonly options: OwnerCensusOptions,
	) {
		this.checker = project.checker;
	}

	run(): OwnerCensus {
		this.resolveState();
		this.requireTelemetry();
		for (const rel of this.options.owners) {
			const file = this.project.program.getSourceFile(
				path.join(this.options.root, rel),
			);
			if (!file) throw new Error(`${rel} is not in the checker's program`);
			this.owner = file;
			this.ownerRel = rel;
			this.judgeOwner();
		}
		return { hits: this.hits, stateFields: [...this.stateFields].sort() };
	}

	// ---- setup -------------------------------------------------------------

	private resolveState(): void {
		const { stateFile, stateType } = this.options.policy;
		const file = this.project.program.getSourceFile(
			path.join(this.options.root, stateFile),
		);
		let name: N | undefined;
		file?.forEachChild((node) => {
			const n = node as N;
			if (
				n.kind === SyntaxKind.InterfaceDeclaration &&
				n.name?.text === stateType
			)
				name = n.name;
		});
		const symbol = name ? this.checker.getSymbolAtLocation(name) : undefined;
		if (!symbol)
			throw new Error(`${stateFile} no longer declares ${stateType}`);
		this.stateType = this.checker.getDeclaredTypeOfSymbol(symbol);
		for (const member of this.checker.getPropertiesOfType(this.stateType)) {
			this.stateFields.add(member.name);
			for (const declaration of member.declarations)
				this.memberKeys.add(handleKey(declaration));
		}
	}

	/** Each telemetry function must still be declared where the policy says. */
	private requireTelemetry(): void {
		for (const { file, name } of this.options.policy.telemetry) {
			const source = this.project.program.getSourceFile(
				path.join(this.options.root, file),
			);
			let found = false;
			source?.forEachChild((node) => {
				const n = node as N;
				if (n.kind === SyntaxKind.FunctionDeclaration && n.name?.text === name)
					found = true;
			});
			if (!found) throw new Error(`${file} no longer declares ${name}`);
		}
	}

	// ---- types -------------------------------------------------------------

	/** Is `type` the state, a view or copy of it, or a type that holds one? */
	private bears(type: Type | undefined): boolean {
		return this.bearsImpl(type, new Set()).result;
	}

	private bearsImpl(
		type: Type | undefined,
		inProgress: Set<number>,
	): { result: boolean; dependedOnCycle: boolean } {
		if (!type) return { result: false, dependedOnCycle: false };
		if (type.id === this.stateType.id)
			return { result: true, dependedOnCycle: false };
		const known = this.bearing.get(type.id);
		if (known !== undefined) return { result: known, dependedOnCycle: false };
		if (inProgress.has(type.id))
			return { result: false, dependedOnCycle: true };
		inProgress.add(type.id);
		const answer = this.computeBears(type, inProgress);
		inProgress.delete(type.id);
		// Cache true unconditionally; cache false only when no in-progress cycle
		// entry was consulted (otherwise an ancestor may turn out state-bearing).
		if (answer.result || !answer.dependedOnCycle)
			this.bearing.set(type.id, answer.result);
		return answer;
	}

	private isLocalObjectType(type: Type): boolean {
		const declarations = type.getSymbol()?.declarations ?? [];
		return (
			declarations.length === 0 ||
			declarations.every((d) => {
				const p = normal(d.path);
				return (
					p.startsWith(normal(this.options.root)) &&
					!p.includes("/node_modules/") &&
					!p.endsWith(".d.ts")
				);
			})
		);
	}

	private computeBears(
		type: Type,
		inProgress: Set<number>,
	): { result: boolean; dependedOnCycle: boolean } {
		if (type.flags & TypeFlags.Any)
			return { result: false, dependedOnCycle: false };
		if (type.isTypeParameter())
			return this.bearsImpl(
				this.checker.getBaseConstraintOfType(type as TypeParameter),
				inProgress,
			);
		let dependedOnCycle = false;
		const check = (member: Type | undefined): boolean => {
			const sub = this.bearsImpl(member, inProgress);
			if (sub.result) return true;
			dependedOnCycle ||= sub.dependedOnCycle;
			return false;
		};
		if (type.isUnionType() || type.isIntersectionType()) {
			for (const member of type.getTypes())
				if (check(member)) return { result: true, dependedOnCycle: false };
			return { result: false, dependedOnCycle };
		}
		if (!type.isObjectType()) return { result: false, dependedOnCycle: false };
		if (type.isTypeReference()) {
			for (const arg of this.checker.getTypeArguments(type as TypeReference))
				if (check(arg)) return { result: true, dependedOnCycle: false };
		}
		for (const info of this.checker.getIndexInfosOfType(type))
			if (this.open(info.valueType) || check(info.valueType))
				return { result: true, dependedOnCycle: false };
		const properties = this.checker.getPropertiesOfType(type);
		if (
			properties.some((p) =>
				p.declarations.some((d) => this.memberKeys.has(handleKey(d))),
			)
		)
			return { result: true, dependedOnCycle: false };
		// A holder declared in this tree (or anonymous) bears the state through
		// a property, or through a property the state fits (code out of sight
		// can put it there); a library type's members are its own.
		if (!this.isLocalObjectType(type) || properties.length === 0)
			return { result: false, dependedOnCycle };
		for (const t of this.checker.getTypeOfSymbol(properties))
			if (this.open(t) || check(t))
				return { result: true, dependedOnCycle: false };
		return { result: false, dependedOnCycle };
	}

	/**
	 * Can a value of `type` be the state with no cast? It fails closed: a type
	 * is closed only when the checker shows it cannot be. That is a plain
	 * primitive, a template-literal or string-mapping type holding no free type
	 * parameter, or an object type holding no free type parameter that the
	 * state is not assignable to. A union is open through any member, an
	 * intersection through every member (`T & string` is closed), an array or
	 * tuple through any element. Any other type is open: `any`, `unknown`,
	 * `object`, a free type parameter, a deferred indexed, conditional or
	 * substitution type, a cycle, and any unclassified type.
	 */
	private open(type: Type | undefined): boolean {
		if (!type) return true;
		let answer = this.openness.get(type.id);
		if (answer === undefined) {
			this.openness.set(type.id, true);
			if (type.isUnionType())
				answer = type.getTypes().some((t) => this.open(t));
			else if (type.isIntersectionType())
				answer = type.getTypes().every((t) => this.open(t));
			else if (this.checker.isArrayType(type) || type.isTupleType())
				answer = this.checker
					.getTypeArguments(type as TypeReference)
					.some((t) => this.open(t));
			else if (type.isTemplateLiteralType() || type.isStringMappingType())
				answer = this.holdsParameter(type, new Set(), new Set());
			else if (type.flags & PLAIN_PRIMITIVE) answer = false;
			else if (type.flags & TypeFlags.Object)
				answer =
					this.holdsParameter(type, new Set(), new Set()) ||
					this.checker.isTypeAssignableTo(this.stateType, type);
			else answer = true;
			this.openness.set(type.id, answer);
		}
		return answer;
	}

	/**
	 * Does `type` mention a free type parameter (or deferred instantiable type)
	 * from an enclosing scope, so `isTypeAssignableTo` cannot be trusted yet?
	 * Fails closed: any unclassified type or cycle returns `true`.
	 *
	 * - `any`/`unknown` in a nested position are not type parameters (`false`);
	 * - type parameters bound by a walked call/construct signature
	 *   (`sig.getTypeParameters()`) are not free (`false`);
	 * - library and `.d.ts` object types with no type arguments are closed and
	 *   not walked (`false`);
	 * - anonymous and project-source object types are closed only when every
	 *   property, call/construct signature (parameters and return, minus its
	 *   own bound parameters), and index-info type holds no free parameter.
	 */
	private holdsParameter(
		type: Type | undefined,
		inProgress: Set<number>,
		bound: ReadonlySet<number>,
	): boolean {
		if (!type) return true;
		if (inProgress.has(type.id)) return true;
		if (type.isTypeParameter()) return !bound.has(type.id);
		if (
			type.flags &
			(TypeFlags.Any | TypeFlags.Unknown | TypeFlags.NonPrimitive)
		)
			return type.isErrorType();
		if (type.flags & PLAIN_PRIMITIVE) return false;
		const holds = (types: readonly (Type | undefined)[]) =>
			types.some((t) => this.holdsParameter(t, inProgress, bound));
		inProgress.add(type.id);
		try {
			if (type.isTemplateLiteralType()) return holds(type.getTypes());
			if (type.isStringMappingType())
				return this.holdsParameter(type.getTarget(), inProgress, bound);
			if (type.isUnionType() || type.isIntersectionType())
				return holds(type.getTypes());
			if (type.isObjectType()) {
				if (type.objectFlags & ObjectFlags.Mapped) {
					const aliasArgs = type.getAliasTypeArguments();
					const holdsAliasArgs = aliasArgs.length > 0 ? holds(aliasArgs) : true;
					if (holdsAliasArgs) return true;
					// F13: getAliasTypeArguments() lists only the arguments the
					// alias was given, never a type parameter the alias body
					// captures from an enclosing scope. A lib or .d.ts alias
					// (Record, Partial, Omit, Pick, Readonly) cannot capture
					// one; an inline or project-declared mapped type also
					// holds through its template and index infos.
					if (!this.isLocalObjectType(type)) return false;
					const mappedProps = this.checker.getPropertiesOfType(type);
					if (
						mappedProps.length > 0 &&
						holds(this.checker.getTypeOfSymbol(mappedProps))
					)
						return true;
					for (const info of this.checker.getIndexInfosOfType(type)) {
						if (
							this.holdsParameter(info.keyType, inProgress, bound) ||
							this.holdsParameter(info.valueType, inProgress, bound)
						)
							return true;
					}
					return false;
				}
				if (this.checker.isArrayType(type) || type.isTupleType())
					return holds(this.checker.getTypeArguments(type as TypeReference));
				if (type.isTypeReference()) {
					const args = this.checker.getTypeArguments(type as TypeReference);
					if (args.length > 0) return holds(args);
				}
				if (!this.isLocalObjectType(type)) return false;
				const properties = this.checker.getPropertiesOfType(type);
				if (
					properties.length > 0 &&
					holds(this.checker.getTypeOfSymbol(properties))
				)
					return true;
				for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
					for (const sig of this.checker.getSignaturesOfType(type, kind)) {
						const sigBound = sig.getTypeParameters();
						const nextBound =
							sigBound.length > 0
								? new Set([...bound, ...sigBound.map((tp) => tp.id)])
								: bound;
						const params = sig.getParameters();
						const thisParam = sig.getThisParameter();
						const paramSymbols = thisParam ? [thisParam, ...params] : params;
						if (
							paramSymbols.length > 0 &&
							this.checker
								.getTypeOfSymbol(paramSymbols)
								.some((t) => this.holdsParameter(t, inProgress, nextBound))
						)
							return true;
						if (
							this.holdsParameter(
								this.checker.getReturnTypeOfSignature(sig),
								inProgress,
								nextBound,
							)
						)
							return true;
					}
				}
				for (const info of this.checker.getIndexInfosOfType(type)) {
					if (
						this.holdsParameter(info.keyType, inProgress, bound) ||
						this.holdsParameter(info.valueType, inProgress, bound)
					)
						return true;
				}
				return false;
			}
			return true;
		} finally {
			inProgress.delete(type.id);
		}
	}

	private isAny(type: Type | undefined): boolean {
		if (!type) return true;
		if (type.flags & TypeFlags.Any) return true;
		return (
			this.checker.isArrayType(type) &&
			this.checker
				.getTypeArguments(type as TypeReference)
				.some((arg) => (arg.flags & TypeFlags.Any) !== 0)
		);
	}

	// ---- hits --------------------------------------------------------------

	private rel(node: Node): string {
		const file = normal(node.getSourceFile().fileName);
		const root = `${normal(this.options.root)}/`;
		return file.startsWith(root) ? file.slice(root.length) : file;
	}

	private hit(node: Node, form: OwnerHitForm, what: string): void {
		const file = node.getSourceFile();
		this.hits.push({
			owner: this.ownerRel,
			file: this.rel(node),
			line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
			form,
			what,
		});
	}

	// ---- the owner ---------------------------------------------------------

	private judgeOwner(): void {
		const values: N[] = [];
		const identifiers: N[] = [];
		const parameters: N[] = [];
		const memberNames: N[] = [];
		const visit = (node: Node): void => {
			const n = node as N;
			this.judgeSyntax(n);
			if (n.kind === SyntaxKind.Parameter && n.name) parameters.push(n);
			if (n.kind === SyntaxKind.PropertyAccessExpression && n.name)
				memberNames.push(n.name);
			if (
				isExpression(n) &&
				!FRESH.has(n.kind) &&
				!WRAPPERS.has(n.kind) &&
				!namesOnly(n)
			) {
				values.push(n);
				if (n.kind === SyntaxKind.Identifier) identifiers.push(n);
			}
			node.forEachChild(visit);
		};
		this.owner.forEachChild(visit);

		const types = this.checker.getTypeAtLocation(values);
		const symbols = this.checker.getSymbolAtLocation(identifiers);
		this.symbolAt = new Map();
		identifiers.forEach((id, i) => this.symbolAt.set(nodeKey(id), symbols[i]));
		const memberSymbols = this.checker.getSymbolAtLocation(memberNames);
		memberNames.forEach((name, i) =>
			this.symbolAt.set(nodeKey(name), memberSymbols[i]),
		);
		const parameterNames = parameters.map((p) => p.name as N);
		const parameterTypes = this.checker.getTypeAtLocation(parameterNames);
		this.parameterTypeAt = new Map();
		parameterNames.forEach((name, i) =>
			this.parameterTypeAt.set(nodeKey(name), parameterTypes[i]),
		);

		// Each carrier, and whether it is judged as a cast (its type does not
		// show the state).
		const carriers = new Map<N, boolean>();
		values.forEach((node, i) => {
			if (this.bears(types[i])) carriers.set(node, false);
		});
		// A reference is a carrier by its declared type too: a type guard can
		// narrow the state to `never`, which bears nothing at that location.
		const declared = this.checker.getTypeOfSymbol(
			symbols.filter((s): s is TsSymbol => s !== undefined),
		);
		const declaredBears = new Set<number>();
		symbols
			.filter((s): s is TsSymbol => s !== undefined)
			.forEach((s, i) => {
				if (this.bears(declared[i])) declaredBears.add(s.id);
			});
		identifiers.forEach((id, i) => {
			const symbol = symbols[i];
			if (symbol && declaredBears.has(symbol.id)) carriers.set(id, false);
		});
		// Any value typed open may be the state, whatever its syntax, unless it
		// reads an admitted inlet; an implicit `this` is open whatever its type.
		// A binary operator yields an operand's value or a new one: its
		// operands are judged, and F6 passes one on.
		values.forEach((node, i) => {
			if (carriers.has(node) || node.kind === SyntaxKind.BinaryExpression)
				return;
			const implicit =
				node.kind === SyntaxKind.ThisKeyword && hasImplicitThis(node);
			if (!implicit && !this.open(types[i])) return;
			if (
				node.kind === SyntaxKind.Identifier &&
				this.admittedInlet(this.symbolOf(node))
			)
				return;
			carriers.set(node, true);
		});
		for (const [i, id] of identifiers.entries()) {
			const symbol = symbols[i];
			if (symbol && this.checker.isArgumentsSymbol(symbol))
				this.hit(id, "arguments", "the arguments object");
			// `require` loads a module and a direct `eval` reads the locals by
			// name, the state included: neither is a flow the checker can see.
			if (
				(id.text === "require" || id.text === "eval") &&
				!this.declaredInOwner(symbol)
			)
				this.hit(id, "dynamic-import", `a reference to ${id.text}`);
			if (
				isWriteTarget(id) &&
				symbol?.valueDeclaration &&
				this.declaredInOwner(symbol) &&
				symbol.valueDeclaration.resolve(this.project)?.kind ===
					SyntaxKind.FunctionDeclaration
			)
				this.hit(
					id,
					"rebound-function",
					`owner function ${id.text ?? "?"} reassigned`,
				);
		}

		// Aliases (F4) whose type no longer bears the state carry it under
		// another type: their references are judged as cast carriers, to a
		// fixed point. A result an operand passes on (F6) is judged in turn.
		const laundered = new Set<number>();
		const judged = new Set<string>();
		const pending = [...carriers].map(([node, cast]) => ({ node, cast }));
		const passOn = (node: N, cast: boolean) => pending.push({ node, cast });
		while (pending.length > 0) {
			const next = pending.shift();
			if (!next) break;
			const alias = this.judgeCarrier(next.node, next.cast, judged, passOn);
			if (!alias) continue;
			const aliasSymbol = this.checker.getSymbolAtLocation(alias);
			if (!aliasSymbol || laundered.has(aliasSymbol.id)) continue;
			if (this.bears(this.checker.getTypeAtLocation(alias))) continue;
			laundered.add(aliasSymbol.id);
			identifiers.forEach((id, i) => {
				if (symbols[i]?.id === aliasSymbol.id && !carriers.has(id))
					pending.push({ node: id, cast: true });
			});
		}

		this.judgeParameters(parameters);
	}

	/** The batch-fetched symbol at `node`, or the checker's answer. */
	private symbolOf(node: N): TsSymbol | undefined {
		const key = nodeKey(node);
		return this.symbolAt.has(key)
			? this.symbolAt.get(key)
			: this.checker.getSymbolAtLocation(node);
	}

	/**
	 * The one admitted inlet: a reference to an owner parameter, whose
	 * writers are the calls P3 judges (a name a pattern binds resolves to its
	 * binding element, not the parameter). Anything else open (a variable at
	 * any scope, a binding element, a loop or catch variable, a namespace
	 * member, an import) is a carrier.
	 */
	private admittedInlet(symbol: TsSymbol | undefined): boolean {
		if (!symbol?.valueDeclaration || !this.declaredInOwner(symbol))
			return false;
		let answer = this.inlets.get(symbol.id);
		if (answer === undefined) {
			answer =
				symbol.valueDeclaration.resolve(this.project)?.kind ===
				SyntaxKind.Parameter;
			this.inlets.set(symbol.id, answer);
		}
		return answer;
	}

	private declaredInOwner(symbol: TsSymbol | undefined): boolean {
		return (
			!!symbol &&
			symbol.declarations.length > 0 &&
			symbol.declarations.every(
				(d) => normal(d.path) === normal(this.owner.fileName),
			)
		);
	}

	/** The module boundary and the server-id tripwire, read from syntax. */
	private judgeSyntax(n: N): void {
		const { imports, serverIds } = this.options.policy;
		if (n.kind === SyntaxKind.ImportDeclaration) {
			const from = nameText(n.moduleSpecifier) ?? "";
			const typeOnly = n.importClause?.phaseModifier === SyntaxKind.TypeKeyword;
			if (
				!imports.some(
					(entry) => entry.from === from && (typeOnly || !entry.typeOnly),
				)
			)
				this.hit(n, "import", `import from ${from} outside the list`);
		} else if (n.kind === SyntaxKind.ExportDeclaration && n.moduleSpecifier)
			this.hit(
				n,
				"import",
				`re-export from ${nameText(n.moduleSpecifier) ?? "?"} outside the list`,
			);
		else if (n.kind === SyntaxKind.ImportEqualsDeclaration)
			this.hit(n, "import", "an import-equals declaration");
		else if (
			n.kind === SyntaxKind.CallExpression &&
			n.expression?.kind === SyntaxKind.ImportKeyword
		)
			this.hit(n, "dynamic-import", "a dynamic import");
		else if (
			n.kind === SyntaxKind.StringLiteral ||
			n.kind === SyntaxKind.NoSubstitutionTemplateLiteral ||
			n.kind === SyntaxKind.TemplateHead ||
			n.kind === SyntaxKind.TemplateMiddle ||
			n.kind === SyntaxKind.TemplateTail
		) {
			for (const word of (n.text ?? "").split(/[^A-Za-z0-9_+-]+/))
				if (serverIds.has(word)) this.hit(n, "server-id", `server id ${word}`);
		}
	}

	/**
	 * Judge one carrier where it stands. Returns the alias name when the flow
	 * is F4, so the caller can follow an alias that hides the state's type.
	 */
	private judgeCarrier(
		node: N,
		cast: boolean,
		judged: Set<string>,
		passOn: (result: N, cast: boolean) => void,
	): N | undefined {
		let value = node;
		let parent = node.parent;
		let hidden = cast;
		while (parent && WRAPPERS.has(parent.kind)) {
			if (CASTS.has(parent.kind)) hidden = true;
			value = parent;
			parent = parent.parent;
		}
		const key = `${value.pos}:${value.end}:${value.kind}`;
		if (judged.has(key)) return undefined;
		judged.add(key);
		if (hidden && !same(value, node))
			hidden = !this.bears(this.checker.getTypeAtLocation(value));
		const label = (value.getText?.() ?? "").split("\n")[0].slice(0, 60);
		if (!parent) return undefined;

		if (
			parent.kind === SyntaxKind.PropertyAccessExpression &&
			same(parent.expression, value)
		) {
			this.judgeMember(parent, hidden);
			return undefined;
		}
		if (
			(parent.kind === SyntaxKind.CallExpression ||
				parent.kind === SyntaxKind.NewExpression) &&
			!same(parent.expression, value)
		) {
			const index = (parent.arguments ?? []).findIndex((a) => same(a, value));
			if (
				parent.kind === SyntaxKind.CallExpression &&
				index !== -1 &&
				this.ownerCall(parent, index)
			)
				return undefined;
			const callee = (parent.expression?.getText?.() ?? "?").slice(0, 60);
			this.hit(value, "escape", `${label} passed to ${callee}`);
			return undefined;
		}
		if (
			parent.kind === SyntaxKind.VariableDeclaration &&
			same(parent.initializer, value) &&
			parent.name?.kind === SyntaxKind.Identifier
		)
			return parent.name;
		if (this.passes(parent, value)) {
			passOn(parent, hidden);
			return undefined;
		}
		if (this.readsNoField(parent, value)) return undefined;
		this.hit(
			value,
			"escape",
			`${label} in ${SyntaxKind[parent.kind] ?? parent.kind}`,
		);
		return undefined;
	}

	/** F6: does `parent` hand `value` on as its own result? */
	private passes(parent: N, value: N): boolean {
		if (parent.kind === SyntaxKind.AwaitExpression) return true;
		if (parent.kind === SyntaxKind.ConditionalExpression)
			return same(parent.whenTrue, value) || same(parent.whenFalse, value);
		if (parent.kind !== SyntaxKind.BinaryExpression) return false;
		const op = parent.operatorToken?.kind ?? SyntaxKind.Unknown;
		if (!PASSING_OPERATORS.has(op)) return false;
		return op !== SyntaxKind.CommaToken || same(parent.right, value);
	}

	/** F7: `typeof value`, or `value` compared to a literal. */
	private readsNoField(parent: N, value: N): boolean {
		if (parent.kind === SyntaxKind.TypeOfExpression) return true;
		if (
			parent.kind !== SyntaxKind.BinaryExpression ||
			!EQUALITIES.has(parent.operatorToken?.kind ?? SyntaxKind.Unknown)
		)
			return false;
		const other = same(parent.left, value) ? parent.right : parent.left;
		return !!other && LITERALS.has(other.kind);
	}

	/** F1, F2 and F5: a member read on a carrier. */
	private judgeMember(access: N, hidden: boolean): void {
		const { stateReads, labelField } = this.options.policy;
		const name = access.name?.text ?? "";
		const symbol = access.name ? this.symbolOf(access.name) : undefined;
		const isMember =
			!!symbol &&
			symbol.declarations.some((d) => this.memberKeys.has(handleKey(d)));
		if (hidden) {
			const called = invoked(access);
			const ownDeclared =
				this.declaredInOwner(symbol) &&
				!isMember &&
				!(this.stateFields.has(name) && !stateReads.has(name));
			if (!called && ownDeclared) return;
			this.hit(access, "cast-read", `${name} read through a cast of the state`);
			return;
		}
		if (isMember) {
			if (stateReads.has(name)) return;
			if (name === labelField && this.isTelemetryLabel(access)) return;
			this.hit(access, "field", `client-state field ${name}`);
			return;
		}
		this.hit(access, "member", `${name}, not a declared client-state field`);
	}

	/** F2: `access` labels a telemetry record. */
	private isTelemetryLabel(access: N): boolean {
		const { labelKeys } = this.options.policy;
		const holder = access.parent;
		if (
			holder?.kind === SyntaxKind.TemplateSpan &&
			same(holder.expression, access)
		) {
			const template = holder.parent;
			return this.isTelemetryArgument(template);
		}
		if (
			holder?.kind !== SyntaxKind.PropertyAssignment ||
			!same(holder.initializer, access) ||
			!labelKeys.has(nameText(holder.name) ?? "")
		)
			return false;
		let literal = holder.parent;
		while (
			literal?.kind === SyntaxKind.ObjectLiteralExpression &&
			literal.parent?.kind === SyntaxKind.PropertyAssignment &&
			same(literal.parent.initializer, literal)
		)
			literal = literal.parent.parent;
		return (
			literal?.kind === SyntaxKind.ObjectLiteralExpression &&
			this.isTelemetryArgument(literal)
		);
	}

	private isTelemetryArgument(node: N | undefined): boolean {
		const call = node?.parent;
		if (
			!node ||
			call?.kind !== SyntaxKind.CallExpression ||
			!(call.arguments ?? []).some((a) => same(a, node)) ||
			!call.expression
		)
			return false;
		let symbol = this.checker.getSymbolAtLocation(call.expression);
		if (symbol && symbol.flags & SymbolFlags.Alias)
			symbol = this.checker.getAliasedSymbol(symbol);
		if (!symbol) return false;
		const root = `${normal(this.options.root)}/`;
		return this.options.policy.telemetry.some(
			({ file, name }) =>
				symbol.name === name &&
				symbol.declarations.length > 0 &&
				symbol.declarations.every(
					(d) => normal(d.path) === normal(`${root}${file}`),
				),
		);
	}

	/** F3: argument `index` of `call` lands in a state parameter of an owner function. */
	private ownerCall(call: N, index: number): boolean {
		const args = call.arguments ?? [];
		if (
			args.slice(0, index + 1).some((a) => a.kind === SyntaxKind.SpreadElement)
		)
			return false;
		// The callee must name an owner function itself: a signature alone says
		// where the callee's TYPE came from (`typeof f`, a union, a cast), not
		// which function runs.
		const fn = this.ownerFunction(call.expression);
		if (!fn) return false;
		const params = (fn.parameters ?? []).filter(
			(p) =>
				!(p.name?.kind === SyntaxKind.Identifier && p.name.text === "this"),
		);
		const param = params[index];
		if (!param?.name || param.dotDotDotToken) return false;
		return this.bears(this.parameterTypeAt.get(nodeKey(param.name)));
	}

	/**
	 * The owner function `callee` names: an identifier whose symbol is a
	 * function declaration with a body in the owner, or a `const` the owner
	 * initialises with a function expression or arrow. Anything else (a `let`,
	 * a property, a parameter, a pattern, an import) is not known to run owner
	 * code.
	 */
	private ownerFunction(callee: N | undefined): N | undefined {
		let id = callee;
		while (id && id.kind === SyntaxKind.ParenthesizedExpression)
			id = id.expression;
		if (id?.kind !== SyntaxKind.Identifier) return undefined;
		const symbol = this.symbolOf(id);
		const handle = symbol?.valueDeclaration;
		if (!symbol || !handle || !this.declaredInOwner(symbol)) return undefined;
		const declaration = handle.resolve(this.project) as N | undefined;
		if (!declaration) return undefined;
		if (declaration.kind === SyntaxKind.FunctionDeclaration)
			return declaration.body ? declaration : undefined;
		const init = declaration.initializer;
		return declaration.kind === SyntaxKind.VariableDeclaration &&
			declaration.parent?.kind === SyntaxKind.VariableDeclarationList &&
			(declaration.parent.flags & NodeFlags.Const) !== 0 &&
			(init?.kind === SyntaxKind.ArrowFunction ||
				init?.kind === SyntaxKind.FunctionExpression)
			? init
			: undefined;
	}

	// ---- parameters --------------------------------------------------------

	private judgeParameters(parameters: readonly N[]): void {
		for (const param of parameters) {
			const name = param.name as N;
			const type = this.parameterTypeAt.get(nodeKey(name));
			if (this.bears(type)) {
				if (name.kind !== SyntaxKind.Identifier)
					this.hit(param, "pattern", "a state parameter bound by a pattern");
				continue;
			}
			if (this.isAny(type)) {
				this.hit(
					param,
					"any-parameter",
					`parameter ${name.getText()} typed any`,
				);
				continue;
			}
			if (this.open(type)) this.judgeOpenParameter(param);
		}
	}

	/** P3: every production caller of an open parameter hands it no state. */
	private judgeOpenParameter(param: N): void {
		const fn = param.parent;
		const names = this.callableNames(fn);
		const label = `${fn.name?.text ?? "?"}(${param.name?.getText() ?? "?"})`;
		if (!names) {
			this.hit(param, "open-parameter", `${label} in a function no call names`);
			return;
		}
		const params = (fn.parameters ?? []).filter(
			(p) =>
				!(p.name?.kind === SyntaxKind.Identifier && p.name.text === "this"),
		);
		const index = params.findIndex((p) => same(p, param));
		for (const name of names) {
			for (const entry of this.checker.getReferencedSymbolsForNode(
				name,
				name.getStart(),
			)) {
				for (const handle of entry.references) {
					const ref = handle.resolve(this.project) as N | undefined;
					if (!ref || this.isDeclarationReference(ref)) continue;
					const call = callOf(ref);
					if (!call) {
						this.hit(ref, "open-reference", `${label} referenced, not called`);
						continue;
					}
					const args = call.arguments ?? [];
					const spread = args.findIndex(
						(a) => a.kind === SyntaxKind.SpreadElement,
					);
					if (spread !== -1 && spread <= index) {
						this.hit(call, "open-parameter", `${label} reached by a spread`);
						continue;
					}
					const handed = param.dotDotDotToken
						? args.slice(index)
						: args.slice(index, index + 1);
					if (handed.length === 0) continue;
					const types = this.checker.getTypeAtLocation(handed);
					handed.forEach((arg, i) => {
						const type = types[i];
						if (this.bears(type) || this.isAny(type))
							this.hit(arg, "open-parameter", `${label} handed the state`);
					});
				}
			}
		}
	}

	/** The names a caller reaches a function by, or undefined when it has none. */
	private callableNames(fn: N): N[] | undefined {
		if (fn.kind === SyntaxKind.FunctionDeclaration)
			return fn.name?.kind === SyntaxKind.Identifier ? [fn.name] : undefined;
		if (
			fn.kind !== SyntaxKind.FunctionExpression &&
			fn.kind !== SyntaxKind.ArrowFunction
		)
			return undefined;
		const holder = fn.parent;
		if (
			holder?.kind !== SyntaxKind.VariableDeclaration ||
			!same(holder.initializer, fn) ||
			holder.name?.kind !== SyntaxKind.Identifier
		)
			return undefined;
		return [holder.name];
	}

	/** A reference that only declares, imports or re-exports the name. */
	private isDeclarationReference(ref: N): boolean {
		const parent = ref.parent;
		if (!parent) return true;
		if (
			parent.kind === SyntaxKind.ImportSpecifier ||
			parent.kind === SyntaxKind.ExportSpecifier ||
			parent.kind === SyntaxKind.ImportClause ||
			inType(ref)
		)
			return true;
		return (
			same(parent.name, ref) &&
			(FUNCTION_LIKE.has(parent.kind) ||
				parent.kind === SyntaxKind.VariableDeclaration)
		);
	}
}
