/**
 * One fail-closed census seam for governance tests (slice 0 of the census
 * design, refs #6372).
 *
 * The seam owns the blanking, the one parse and walk, producer resolution
 * through local bindings, escape decoding through `cooked-literal.ts`,
 * fail-closed classification, line-anchored admission rows with meta-guards,
 * and the population floor. A census supplies only its roots, its scope
 * classifier, its `knownGood` classifier, and its admission rows.
 *
 * It is a consumer of `ast-census.ts` and adds no traversal of its own: every
 * classification reads the one `parseNodes` array and `field()` reads.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { censusSourceFiles, parseNodes } from "./ast-census.js";
import { cookedIdentifier, cookedString } from "./cooked-literal.js";
import {
	assertNonEmptyScan,
	readWalkedFile,
	relativePosix,
	stripSource,
} from "./sweep-kit.js";

/** A census's per-file scope: owner module, guarded population, or ignored. */
export type CensusRootClass = "owner" | "population" | "outside";

/** What `stripSource` does with string and template literal contents. */
export type CensusStringPolicy = "keep" | "blank";

/** The three answers a census's `knownGood` classifier may return. */
export type CensusVerdict =
	| "outside"
	| { knownGood: true; why: string }
	| { hit: true; name: string };

/** One line-anchored admission row. */
export interface CensusAdmission {
	/** Repo-relative posix path. */
	file: string;
	/** The engine-stamped hit form (`<escape:...>`, `status-branch`, ...). */
	name: string;
	/** `enclosingDeclaration :: whitespace-collapsed blanked line`. */
	anchor: string;
	/** Sites sharing this anchor; defaults to 1. */
	count?: number;
	/** Why the reach is admitted; at least 40 characters. */
	reason: string;
}

/** One live, unadmitted hit. */
export interface CensusHit {
	file: string;
	line: number;
	name: string;
	anchor: string;
	/** The raw source line, trimmed, for the failure message. */
	text: string;
}

/** The seam's verdict for a population. */
export interface CensusResult {
	hits: CensusHit[];
	problems: string[];
}

export type Resolved =
	| { kind: "literal"; value: string | number | boolean | null; node: SgNode }
	| { kind: "identifier"; name: string; node: SgNode }
	| {
			kind: "member";
			object: Resolved;
			property: string | undefined;
			computed: boolean;
			keyNode?: SgNode;
			node: SgNode;
	  }
	| {
			kind: "call";
			callee?: Resolved;
			calleeNode?: SgNode;
			calleeName?: string;
			args: readonly SgNode[];
			resolvedArgs: readonly Resolved[];
			node: SgNode;
	  }
	| { kind: "import"; specifier: string; imported: string; node: SgNode }
	| {
			kind: "parameter";
			name: string;
			defaultValue?: Resolved;
			node: SgNode;
	  }
	| { kind: "function"; name?: string; node: SgNode }
	| { kind: "array"; items: readonly Resolved[]; node: SgNode }
	| {
			kind: "object";
			properties: ReadonlyMap<string, Resolved>;
			node: SgNode;
	  }
	| { kind: "spread"; inner: Resolved; node: SgNode }
	| { kind: "opaque"; wrapper: string; inner: Resolved; node: SgNode }
	| { kind: "unresolved"; reason: string; node?: SgNode };

/** A member/subscript access's decoded key and whether it was spelled at the site. */
export interface ResolvedProperty {
	name?: string;
	computed: boolean;
	keyNode?: SgNode;
	/** True only for a string/template literal spelled at the access site. */
	decodedAtSite: boolean;
}

/** The resolver the engine hands to a census's `knownGood` classifier. */
export interface CensusResolver {
	value(node: SgNode): Resolved;
	string(node: SgNode): string | undefined;
	property(node: SgNode): ResolvedProperty | undefined;
	arguments(node: SgNode): readonly SgNode[];
	callee(node: SgNode): SgNode | undefined;
	calleeName(node: SgNode): string | undefined;
	/** Local binding name for an identifier, or undefined for an unbound global. */
	bindingName(node: SgNode): string | undefined;
}

export interface CensusHitOptions {
	roots: readonly string[];
	extensions?: readonly string[];
	strings?: CensusStringPolicy;
	isGuardedRoot: (rel: string) => CensusRootClass;
	knownGood: (node: SgNode, resolve: CensusResolver) => CensusVerdict;
	minPopulation?: number;
	admissions?: readonly CensusAdmission[];
	/** Base directory for repo-relative admission paths; defaults to cwd. */
	base?: string;
}

export interface CensusSourceOptions {
	strings?: CensusStringPolicy;
	isGuardedRoot?: (rel: string) => CensusRootClass;
	knownGood: (node: SgNode, resolve: CensusResolver) => CensusVerdict;
	admissions?: readonly CensusAdmission[];
}

/** The seam's admission reason floor, inherited from continue-on-error-census. */
export const ADMISSION_REASON_FLOOR = 40;

interface Binding {
	name: string;
	kind: "variable" | "parameter" | "function" | "import";
	declNode: SgNode;
	scope: SgNode;
	nameNode?: SgNode;
	valueNode?: SgNode;
	projection: readonly string[];
	defaultNode?: SgNode;
	defaultValueNode?: SgNode;
	mutable: boolean;
	multipleWriters: boolean;
	importSpecifier?: string;
	imported?: string;
}

interface FunctionTerm {
	kind: "function";
	name?: string;
	node: SgNode;
}

type Scanned = {
	hits: CensusHit[];
	normalizedLines: Set<string>;
};

const LITERAL_KINDS = new Set([
	"string",
	"number",
	"true",
	"false",
	"null",
	"undefined",
]);

function normalizeText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function lineFromIndex(text: string, index: number): number {
	let line = 1;
	for (let at = 0; at < index && at < text.length; at++)
		if (text.charCodeAt(at) === 10) line += 1;
	return line;
}

/** Nearest enclosing named declaration, so same-text lines stay distinct. */
function enclosingDeclarationName(node: SgNode): string {
	let parent = node.parent();
	while (parent) {
		const kind = parent.kind();
		if (
			kind === "function_declaration" ||
			kind === "method_definition" ||
			kind === "class_declaration"
		) {
			const name = parent.field("name" as never) as SgNode | null;
			if (name) return name.text();
		}
		parent = parent.parent();
	}
	return "";
}

function isTransparentWrapper(kind: string): boolean {
	return (
		kind === "parenthesized_expression" ||
		kind === "non_null_expression" ||
		kind === "await_expression"
	);
}

function isOpaqueWrapper(kind: string): boolean {
	return (
		kind === "as_expression" ||
		kind === "satisfies_expression" ||
		kind === "type_assertion"
	);
}

function createResolver(nodes: readonly SgNode[]): CensusResolver {
	const kids = new Map<number, SgNode[]>();
	for (const node of nodes) {
		const parent = node.parent();
		if (!parent) continue;
		const list = kids.get(parent.id());
		if (list) list.push(node);
		else kids.set(parent.id(), [node]);
	}
	const program = nodes[0] as SgNode;
	const kidsOf = (node: SgNode | null | undefined): SgNode[] =>
		node ? (kids.get(node.id()) ?? []) : [];
	const namedKidsOf = (node: SgNode | null | undefined): SgNode[] =>
		kidsOf(node).filter((item) => item.isNamed());
	const firstNamedKid = (node: SgNode | null | undefined): SgNode | undefined =>
		namedKidsOf(node)[0];
	const lastNamedKid = (
		node: SgNode | null | undefined,
	): SgNode | undefined => {
		const named = namedKidsOf(node);
		return named[named.length - 1];
	};
	const fieldNode = (node: SgNode, name: string): SgNode | undefined => {
		const value = node.field(name as never) as SgNode | null | undefined;
		return value ?? undefined;
	};

	const bindingsByScope = new Map<number, Map<string, Binding[]>>();
	const addBinding = (binding: Binding): void => {
		let byName = bindingsByScope.get(binding.scope.id());
		if (!byName) {
			byName = new Map();
			bindingsByScope.set(binding.scope.id(), byName);
		}
		const list = byName.get(binding.name);
		if (list) list.push(binding);
		else byName.set(binding.name, [binding]);
	};

	const scopeOf = (node: SgNode): SgNode => {
		let current: SgNode | null | undefined = node;
		while (current) {
			const kind = current.kind();
			if (
				kind === "function_declaration" ||
				kind === "function_expression" ||
				kind === "arrow_function" ||
				kind === "method_definition" ||
				kind === "statement_block" ||
				kind === "program"
			)
				return current;
			current = current.parent();
		}
		return program;
	};

	const outerScopeOf = (node: SgNode): SgNode => {
		const parent = node.parent();
		return parent ? scopeOf(parent) : program;
	};

	const decodePatternKey = (
		keyNode: SgNode | undefined,
	): string | undefined => {
		if (!keyNode) return undefined;
		const kind = keyNode.kind();
		if (
			kind === "property_identifier" ||
			kind === "shorthand_property_identifier_pattern" ||
			kind === "shorthand_property_identifier"
		)
			return cookedIdentifier(keyNode.text());
		if (kind === "computed_property_name") {
			const inner = firstNamedKid(keyNode);
			if (!inner) return undefined;
			const text = inner.text();
			const quote = text[0];
			if (quote === '"' || quote === "'" || quote === "`") {
				if (inner.kind() === "template_string" && text.includes("${"))
					return undefined;
				return cookedString(text);
			}
			return undefined;
		}
		if (kind === "string") return cookedString(keyNode.text());
		return undefined;
	};

	const collectPattern = (
		pattern: SgNode,
		args: {
			scope: SgNode;
			kind: "variable" | "parameter";
			valueNode?: SgNode;
			projection: readonly string[];
			defaultNode?: SgNode;
			defaultValueNode?: SgNode;
			mutable: boolean;
			declNode: SgNode;
		},
	): void => {
		const kind = pattern.kind();
		if (kind === "identifier") {
			addBinding({
				name: cookedIdentifier(pattern.text()),
				kind: args.kind,
				declNode: args.declNode,
				scope: args.scope,
				nameNode: pattern,
				valueNode: args.valueNode,
				projection: args.projection,
				defaultNode: args.defaultNode,
				defaultValueNode: args.defaultValueNode,
				mutable: args.mutable,
				multipleWriters: false,
			});
			return;
		}
		if (kind === "shorthand_property_identifier_pattern") {
			const name = cookedIdentifier(pattern.text());
			addBinding({
				name,
				kind: args.kind,
				declNode: args.declNode,
				scope: args.scope,
				nameNode: pattern,
				valueNode: args.valueNode,
				projection: [...args.projection, name],
				defaultNode: args.defaultNode,
				defaultValueNode: args.defaultValueNode,
				mutable: args.mutable,
				multipleWriters: false,
			});
			return;
		}
		if (kind === "object_pattern") {
			for (const part of namedKidsOf(pattern)) {
				const partKind = part.kind();
				if (partKind === "shorthand_property_identifier_pattern") {
					collectPattern(part, args);
					continue;
				}
				if (partKind === "pair_pattern") {
					const names = namedKidsOf(part);
					const keyNode = names[0];
					const valuePattern =
						fieldNode(part, "value") ?? names[names.length - 1] ?? part;
					const key = decodePatternKey(keyNode);
					if (key === undefined) continue;
					collectPattern(valuePattern, {
						...args,
						projection: [...args.projection, key],
					});
					continue;
				}
				if (partKind === "object_assignment_pattern") {
					const left = fieldNode(part, "left") ?? firstNamedKid(part) ?? part;
					const right = fieldNode(part, "right") ?? firstNamedKid(part);
					const key =
						left.kind() === "shorthand_property_identifier_pattern" ||
						left.kind() === "identifier"
							? cookedIdentifier(left.text())
							: decodePatternKey(left);
					if (key === undefined) continue;
					if (
						left.kind() === "shorthand_property_identifier_pattern" ||
						left.kind() === "identifier"
					) {
						addBinding({
							name: cookedIdentifier(left.text()),
							kind: args.kind,
							declNode: args.declNode,
							scope: args.scope,
							nameNode: left,
							valueNode: args.valueNode,
							projection: [...args.projection, key],
							defaultNode: right,
							defaultValueNode: args.defaultValueNode,
							mutable: args.mutable,
							multipleWriters: false,
						});
					} else {
						collectPattern(left, {
							...args,
							projection: [...args.projection, key],
							defaultNode: right,
						});
					}
					continue;
				}
				if (partKind === "rest_pattern") {
					const inner = firstNamedKid(part);
					if (inner?.kind() === "identifier")
						addBinding({
							name: cookedIdentifier(inner.text()),
							kind: args.kind,
							declNode: args.declNode,
							scope: args.scope,
							nameNode: inner,
							valueNode: args.valueNode,
							projection: [...args.projection, "<rest>"],
							defaultNode: args.defaultNode,
							defaultValueNode: args.defaultValueNode,
							mutable: args.mutable,
							multipleWriters: false,
						});
					continue;
				}
			}
			return;
		}
		if (kind === "array_pattern") {
			let index = 0;
			for (const part of namedKidsOf(pattern)) {
				if (part.kind() === "rest_pattern") {
					const inner = firstNamedKid(part);
					if (inner?.kind() === "identifier")
						addBinding({
							name: cookedIdentifier(inner.text()),
							kind: args.kind,
							declNode: args.declNode,
							scope: args.scope,
							nameNode: inner,
							valueNode: args.valueNode,
							projection: [...args.projection, "<rest>"],
							defaultNode: args.defaultNode,
							defaultValueNode: args.defaultValueNode,
							mutable: args.mutable,
							multipleWriters: false,
						});
					continue;
				}
				if (part.kind() === "object_assignment_pattern") {
					const left = fieldNode(part, "left") ?? firstNamedKid(part);
					const right = fieldNode(part, "right") ?? firstNamedKid(part);
					if (left?.kind() === "identifier")
						addBinding({
							name: cookedIdentifier(left.text()),
							kind: args.kind,
							declNode: args.declNode,
							scope: args.scope,
							nameNode: left,
							valueNode: args.valueNode,
							projection: [...args.projection, String(index)],
							defaultNode: right,
							defaultValueNode: args.defaultValueNode,
							mutable: args.mutable,
							multipleWriters: false,
						});
				} else {
					const projection = [...args.projection, String(index)];
					if (part.kind() === "object_pattern")
						collectPattern(part, { ...args, projection });
					else if (part.kind() === "identifier")
						collectPattern(part, { ...args, projection });
				}
				index += 1;
			}
		}
	};

	const declarationKind = (declarator: SgNode): string => {
		const parent = declarator.parent();
		if (!parent) return "const";
		const token = kidsOf(parent).find((item) => !item.isNamed());
		return token?.text() ?? "const";
	};

	const isBindingContext = (node: SgNode): boolean => {
		let parent = node.parent();
		while (parent) {
			const kind = parent.kind();
			if (
				kind === "import_specifier" ||
				kind === "import_clause" ||
				kind === "named_imports" ||
				kind === "namespace_import" ||
				kind === "import_statement"
			)
				return true;
			if (
				kind === "variable_declarator" &&
				fieldNode(parent, "name")?.id() === node.id()
			)
				return true;
			if (
				kind === "object_pattern" ||
				kind === "array_pattern" ||
				kind === "pair_pattern" ||
				kind === "object_assignment_pattern" ||
				kind === "rest_pattern" ||
				kind === "shorthand_property_identifier_pattern"
			) {
				// A binding pattern name is a declaration, not a read.
				if (
					parent.kind() !== "object_pattern" &&
					parent.kind() !== "array_pattern"
				)
					return true;
				if (
					parent.kind() === "object_pattern" ||
					parent.kind() === "array_pattern"
				)
					return true;
			}
			if (
				kind === "required_parameter" ||
				kind === "optional_parameter" ||
				kind === "formal_parameters"
			) {
				if (fieldNode(parent, "pattern")?.id() === node.id()) return true;
				if (
					parent.kind() === "required_parameter" ||
					parent.kind() === "optional_parameter"
				)
					return true;
			}
			if (
				kind === "function_declaration" &&
				fieldNode(parent, "name")?.id() === node.id()
			)
				return true;
			if (
				(kind === "function_expression" || kind === "class_declaration") &&
				fieldNode(parent, "name")?.id() === node.id()
			)
				return true;
			parent = parent.parent();
		}
		return false;
	};

	// Imports: default, named/renamed, and namespace bindings.
	for (const node of nodes) {
		if (node.kind() !== "import_statement") continue;
		const sourceNode = fieldNode(node, "source");
		const specifier = sourceNode ? cookedString(sourceNode.text()) : undefined;
		if (specifier === undefined) continue;
		for (const decl of namedKidsOf(node)) {
			if (decl.kind() === "import_clause") {
				for (const clausePart of namedKidsOf(decl)) {
					if (clausePart.kind() === "identifier") {
						addBinding({
							name: cookedIdentifier(clausePart.text()),
							kind: "import",
							declNode: clausePart,
							scope: program,
							nameNode: clausePart,
							projection: [],
							mutable: false,
							multipleWriters: false,
							importSpecifier: specifier,
							imported: "*",
						});
					} else if (clausePart.kind() === "named_imports") {
						for (const spec of namedKidsOf(clausePart)) {
							if (spec.kind() !== "import_specifier") continue;
							const importedNode = fieldNode(spec, "name");
							const aliasNode = fieldNode(spec, "alias");
							const imported = importedNode
								? cookedIdentifier(importedNode.text())
								: undefined;
							const local = aliasNode ?? importedNode;
							if (!imported || !local) continue;
							addBinding({
								name: cookedIdentifier(local.text()),
								kind: "import",
								declNode: local,
								scope: program,
								nameNode: local,
								projection: [],
								mutable: false,
								multipleWriters: false,
								importSpecifier: specifier,
								imported,
							});
						}
					} else if (clausePart.kind() === "namespace_import") {
						const local = namedKidsOf(clausePart).find(
							(item) => item.kind() === "identifier",
						);
						if (!local) continue;
						addBinding({
							name: cookedIdentifier(local.text()),
							kind: "import",
							declNode: local,
							scope: program,
							nameNode: local,
							projection: [],
							mutable: false,
							multipleWriters: false,
							importSpecifier: specifier,
							imported: "*",
						});
					}
				}
			}
		}
	}

	// Function declarations and variable declarators.
	for (const node of nodes) {
		if (node.kind() === "function_declaration") {
			const nameNode = fieldNode(node, "name");
			if (nameNode)
				addBinding({
					name: cookedIdentifier(nameNode.text()),
					kind: "function",
					declNode: node,
					scope: outerScopeOf(node),
					nameNode,
					valueNode: node,
					projection: [],
					mutable: false,
					multipleWriters: false,
				});
		}
		if (
			node.kind() === "arrow_function" ||
			node.kind() === "function_expression" ||
			node.kind() === "function_declaration"
		) {
			const parameters = fieldNode(node, "parameters");
			if (!parameters) continue;
			for (const parameter of namedKidsOf(parameters)) {
				if (
					parameter.kind() !== "required_parameter" &&
					parameter.kind() !== "optional_parameter"
				)
					continue;
				const pattern = fieldNode(parameter, "pattern");
				const value = fieldNode(parameter, "value");
				if (!pattern) continue;
				collectPattern(pattern, {
					scope: node,
					kind: "parameter",
					projection: [],
					defaultValueNode: value,
					mutable: false,
					declNode: parameter,
				});
			}
			continue;
		}
		if (node.kind() === "variable_declarator") {
			const nameNode = fieldNode(node, "name");
			const valueNode = fieldNode(node, "value");
			if (!nameNode) continue;
			const scope = scopeOf(node);
			const mutability = declarationKind(node);
			collectPattern(nameNode, {
				scope,
				kind: "variable",
				valueNode,
				projection: [],
				mutable: mutability !== "const",
				declNode: node,
			});
			continue;
		}
	}

	// Reassignments make a binding multi-writer, so it never resolves.
	const assignedNames = (
		target: SgNode | undefined,
		out: string[] = [],
	): string[] => {
		if (!target) return out;
		const kind = target.kind();
		if (kind === "identifier") {
			out.push(cookedIdentifier(target.text()));
			return out;
		}
		if (kind === "object_pattern" || kind === "array_pattern") {
			for (const part of namedKidsOf(target)) {
				if (
					part.kind() === "shorthand_property_identifier_pattern" ||
					part.kind() === "identifier"
				)
					out.push(cookedIdentifier(part.text()));
				else if (part.kind() === "pair_pattern") {
					const names = namedKidsOf(part);
					assignedNames(names[names.length - 1], out);
				} else if (part.kind() === "object_assignment_pattern") {
					assignedNames(fieldNode(part, "left") ?? firstNamedKid(part), out);
				} else if (part.kind() === "rest_pattern") {
					assignedNames(firstNamedKid(part), out);
				} else assignedNames(part, out);
			}
		}
		return out;
	};

	const scopeChain = (node: SgNode): SgNode[] => {
		const chain: SgNode[] = [];
		let current: SgNode | null | undefined = node;
		while (current) {
			const kind = current.kind();
			if (
				kind === "function_declaration" ||
				kind === "function_expression" ||
				kind === "arrow_function" ||
				kind === "method_definition" ||
				kind === "statement_block" ||
				kind === "program"
			) {
				chain.push(current);
				if (kind === "program") break;
			}
			current = current.parent();
		}
		return chain;
	};

	const lookupBinding = (
		name: string,
		node: SgNode,
	): { binding?: Binding; ambiguous?: boolean } => {
		for (const scope of scopeChain(node)) {
			const list = bindingsByScope.get(scope.id())?.get(name);
			if (!list || list.length === 0) continue;
			if (list.length > 1) return { ambiguous: true };
			return { binding: list[0] };
		}
		return {};
	};

	for (const node of nodes) {
		const kind = node.kind();
		if (
			kind !== "assignment_expression" &&
			kind !== "augmented_assignment_expression" &&
			kind !== "update_expression"
		)
			continue;
		const target =
			kind === "update_expression"
				? firstNamedKid(node)
				: (fieldNode(node, "left") ?? firstNamedKid(node));
		for (const name of assignedNames(target)) {
			const found = lookupBinding(name, node);
			if (found.binding && found.binding.kind === "variable")
				found.binding.multipleWriters = true;
			else if (found.binding && found.binding.kind === "parameter")
				found.binding.multipleWriters = true;
		}
	}

	const active = new Set<string>();
	const cache = new Map<number, Resolved>();
	const functionTerm = (node: SgNode): FunctionTerm => ({
		kind: "function",
		name: fieldNode(node, "name")?.text(),
		node,
	});

	const resolveNode = (node: SgNode): Resolved => {
		const cached = cache.get(node.id());
		if (cached) return cached;
		const key = `${node.kind()}:${node.id()}`;
		if (active.has(key))
			return { kind: "unresolved", reason: "recursive binding", node };
		active.add(key);
		let resolved: Resolved;
		try {
			resolved = resolveUncached(node);
		} finally {
			active.delete(key);
		}
		cache.set(node.id(), resolved);
		return resolved;
	};

	const resolveProjection = (
		base: Resolved,
		projection: readonly string[],
		binding: Binding,
	): Resolved => {
		let current = base;
		for (const segment of projection) {
			if (segment === "<rest>") {
				current = {
					kind: "unresolved",
					reason: "rest projection",
					node: binding.declNode,
				};
				break;
			}
			if (current.kind === "unresolved" || current.kind === "opaque") break;
			if (current.kind === "object") {
				const found = current.properties.get(segment);
				if (found) {
					current = found;
					continue;
				}
				if (binding.defaultNode) {
					current = resolveNode(binding.defaultNode);
					continue;
				}
				current = {
					kind: "unresolved",
					reason: `missing property ${segment}`,
					node: binding.declNode,
				};
				continue;
			}
			if (current.kind === "array") {
				const index = Number(segment);
				if (Number.isInteger(index) && current.items[index])
					current = current.items[index] as Resolved;
				else
					current = {
						kind: "unresolved",
						reason: `missing index ${segment}`,
						node: binding.declNode,
					};
				continue;
			}
			if (current.kind === "literal") {
				if (binding.defaultNode) {
					current = resolveNode(binding.defaultNode);
					continue;
				}
				current = {
					kind: "unresolved",
					reason: `property of literal ${segment}`,
					node: binding.declNode,
				};
				continue;
			}
			current = {
				kind: "member",
				object: current,
				property: segment,
				computed: false,
				node: binding.nameNode ?? binding.declNode,
			};
		}
		return current;
	};

	const resolveBinding = (binding: Binding, node: SgNode): Resolved => {
		if (binding.multipleWriters)
			return {
				kind: "unresolved",
				reason: `multiple writers for ${binding.name}`,
				node: binding.nameNode ?? node,
			};
		if (binding.kind === "import") {
			return {
				kind: "import",
				specifier: binding.importSpecifier ?? "",
				imported: binding.imported ?? "*",
				node: binding.nameNode ?? node,
			};
		}
		if (binding.kind === "parameter") {
			const defaultValue = binding.defaultValueNode
				? resolveNode(binding.defaultValueNode)
				: undefined;
			return {
				kind: "parameter",
				name: binding.name,
				defaultValue,
				node: binding.nameNode ?? node,
			};
		}
		if (binding.kind === "function") {
			const decl = binding.valueNode ?? binding.declNode;
			const fn: Resolved = {
				kind: "function",
				name: binding.name,
				node: decl,
			};
			return resolveProjection(fn, binding.projection, binding);
		}
		if (!binding.valueNode)
			return {
				kind: "unresolved",
				reason: `binding ${binding.name} has no initializer`,
				node: binding.nameNode ?? node,
			};
		const initializer = resolveNode(binding.valueNode);
		return resolveProjection(initializer, binding.projection, binding);
	};

	const resolveIdentifier = (node: SgNode): Resolved => {
		const name = cookedIdentifier(node.text());
		const found = lookupBinding(name, node);
		if (found.ambiguous)
			return {
				kind: "unresolved",
				reason: `ambiguous binding for ${name}`,
				node,
			};
		if (found.binding) return resolveBinding(found.binding, node);
		return { kind: "identifier", name, node };
	};

	const constantStringValue = (node: SgNode): string | undefined => {
		const resolved = resolveNode(node);
		return resolved.kind === "literal" && typeof resolved.value === "string"
			? resolved.value
			: undefined;
	};

	const siteString = (node: SgNode): string | undefined => {
		const kind = node.kind();
		if (kind === "string") return cookedString(node.text());
		if (kind === "template_string") {
			if (
				namedKidsOf(node).some(
					(part) => part.kind() === "template_substitution",
				)
			)
				return undefined;
			return cookedString(node.text());
		}
		return undefined;
	};

	const literalSpecifierAtSite = (
		node: SgNode | undefined,
	): string | undefined => (node ? siteString(node) : undefined);

	const resolveCall = (node: SgNode): Resolved => {
		const calleeNode = fieldNode(node, "function");
		const argsNode = fieldNode(node, "arguments");
		const args = namedKidsOf(argsNode);
		const resolvedArgs = args.map((arg) =>
			arg.kind() === "spread_element"
				? {
						kind: "spread" as const,
						inner: resolveNode(firstNamedKid(arg) ?? arg),
						node: arg,
					}
				: resolveNode(arg),
		);
		if (calleeNode) {
			const calleeKind = calleeNode.kind();
			const calleeText = calleeNode.text();
			const isRequire =
				(calleeKind === "identifier" && calleeText === "require") ||
				(calleeKind === "member_expression" && calleeText === "module.require");
			if (calleeKind === "import") {
				const specifier = literalSpecifierAtSite(args[0]);
				if (specifier !== undefined)
					return {
						kind: "import",
						specifier,
						imported: "*",
						node,
					};
			}
			if (isRequire) {
				const specifier = literalSpecifierAtSite(args[0]);
				if (specifier !== undefined)
					return {
						kind: "import",
						specifier,
						imported: "*",
						node,
					};
			}
			if (calleeKind === "member_expression") {
				const propertyNode = fieldNode(calleeNode, "property");
				const propertyName = propertyNode
					? cookedIdentifier(propertyNode.text())
					: undefined;
				if (propertyName === "join") {
					const receiver = resolveNode(fieldNode(calleeNode, "object") ?? node);
					if (receiver.kind === "array") {
						const separator = args[0]
							? (literalSpecifierAtSite(args[0]) ??
								constantStringValue(args[0]))
							: ",";
						if (separator !== undefined) {
							const items: string[] = [];
							let allLiteral = true;
							for (const item of receiver.items) {
								if (item.kind === "literal" && typeof item.value === "string")
									items.push(item.value);
								else {
									allLiteral = false;
									break;
								}
							}
							if (allLiteral)
								return {
									kind: "literal",
									value: items.join(separator),
									node,
								};
						}
					}
				}
			}
			const callee = resolveNode(calleeNode);
			if (callee.kind === "function") {
				const returned = resolveFunctionReturn(callee.node);
				if (returned) return returned;
			}
			return {
				kind: "call",
				callee,
				calleeNode,
				calleeName: calleeNameOf(calleeNode, callee),
				args,
				resolvedArgs,
				node,
			};
		}
		return {
			kind: "call",
			args,
			resolvedArgs,
			node,
		};
	};

	const resolveFunctionReturn = (fnNode: SgNode): Resolved | undefined => {
		const body = fieldNode(fnNode, "body");
		if (!body) return undefined;
		if (
			fnNode.kind() === "arrow_function" &&
			body.kind() !== "statement_block"
		) {
			const result = resolveNode(body);
			return result.kind === "unresolved" ? undefined : result;
		}
		const returns: SgNode[] = [];
		const collectReturns = (current: SgNode): void => {
			if (current.kind() === "return_statement") {
				const value = firstNamedKid(current);
				if (value) returns.push(value);
				return;
			}
			if (
				current.kind() === "function_declaration" ||
				current.kind() === "function_expression" ||
				current.kind() === "arrow_function" ||
				current.kind() === "method_definition"
			)
				return;
			for (const part of namedKidsOf(current)) collectReturns(part);
		};
		collectReturns(body);
		if (returns.length !== 1) return undefined;
		const result = resolveNode(returns[0] as SgNode);
		return result.kind === "unresolved" ? undefined : result;
	};

	const calleeNameOf = (
		calleeNode: SgNode | undefined,
		callee: Resolved,
	): string | undefined => {
		if (!calleeNode) return undefined;
		if (calleeNode.kind() === "identifier")
			return cookedIdentifier(calleeNode.text());
		if (calleeNode.kind() === "member_expression") {
			const property = fieldNode(calleeNode, "property");
			if (property) return cookedIdentifier(property.text());
		}
		if (callee.kind === "import")
			return callee.imported === "*" ? undefined : callee.imported;
		return undefined;
	};

	const resolveUncached = (node: SgNode): Resolved => {
		const kind = String(node.kind());
		if (kind === "identifier") return resolveIdentifier(node);
		if (isTransparentWrapper(kind)) {
			const inner = firstNamedKid(node);
			return inner
				? resolveNode(inner)
				: { kind: "unresolved", reason: "empty wrapper", node };
		}
		if (isOpaqueWrapper(kind)) {
			const inner =
				kind === "type_assertion" ? lastNamedKid(node) : firstNamedKid(node);
			return {
				kind: "opaque",
				wrapper: kind,
				inner: inner
					? resolveNode(inner)
					: { kind: "unresolved", reason: "empty opaque wrapper", node },
				node,
			};
		}
		if (kind === "string") {
			const value = cookedString(node.text());
			if (value === undefined)
				return { kind: "unresolved", reason: "undecodable string", node };
			return { kind: "literal", value, node };
		}
		if (kind === "template_string") {
			const parts = namedKidsOf(node);
			if (parts.some((part) => part.kind() === "template_substitution"))
				return { kind: "unresolved", reason: "template substitution", node };
			const value = cookedString(node.text());
			if (value === undefined)
				return { kind: "unresolved", reason: "undecodable template", node };
			return { kind: "literal", value, node };
		}
		if (kind === "number") {
			const value = Number(node.text().replace(/_/g, ""));
			if (Number.isNaN(value))
				return { kind: "unresolved", reason: "unreadable number", node };
			return { kind: "literal", value, node };
		}
		if (kind === "true") return { kind: "literal", value: true, node };
		if (kind === "false") return { kind: "literal", value: false, node };
		if (kind === "null") return { kind: "literal", value: null, node };
		if (kind === "undefined") return { kind: "literal", value: null, node };
		if (kind === "member_expression") {
			const objectNode = fieldNode(node, "object");
			const propertyNode = fieldNode(node, "property");
			const object = objectNode
				? resolveNode(objectNode)
				: ({
						kind: "unresolved",
						reason: "member without object",
						node,
					} as Resolved);
			const property = propertyNode
				? cookedIdentifier(propertyNode.text())
				: undefined;
			if (property !== undefined) {
				if (object.kind === "object") {
					const found = object.properties.get(property);
					if (found) return found;
				}
				if (object.kind === "array" && /^\d+$/.test(property)) {
					const item = object.items[Number(property)];
					if (item) return item;
				}
			}
			return {
				kind: "member",
				object,
				property,
				computed: false,
				keyNode: propertyNode ?? undefined,
				node,
			};
		}
		if (kind === "subscript_expression") {
			const objectNode = fieldNode(node, "object");
			const indexNode = fieldNode(node, "index");
			const object = objectNode
				? resolveNode(objectNode)
				: ({
						kind: "unresolved",
						reason: "subscript without object",
						node,
					} as Resolved);
			let property: string | undefined;
			let indexValue: Resolved | undefined;
			if (indexNode) {
				const atSite = siteString(indexNode);
				if (atSite !== undefined) {
					property = atSite;
				} else {
					indexValue = resolveNode(indexNode);
					if (indexValue.kind === "literal") {
						if (typeof indexValue.value === "string")
							property = indexValue.value;
						else if (typeof indexValue.value === "number")
							property = String(indexValue.value);
					}
				}
			}
			if (
				object.kind === "array" &&
				property !== undefined &&
				/^\d+$/.test(property)
			) {
				const item = object.items[Number(property)];
				if (item) return item;
			}
			if (object.kind === "object" && property !== undefined) {
				const found = object.properties.get(property);
				if (found) return found;
			}
			return {
				kind: "member",
				object,
				property,
				computed: true,
				keyNode: indexNode ?? undefined,
				node,
			};
		}
		if (kind === "binary_expression") {
			const operator = fieldNode(node, "operator")?.text() ?? "";
			const left = fieldNode(node, "left");
			const right = fieldNode(node, "right");
			if (operator === "+" && left && right) {
				const leftValue = resolveNode(left);
				const rightValue = resolveNode(right);
				if (leftValue.kind === "literal" && rightValue.kind === "literal") {
					if (
						typeof leftValue.value === "string" ||
						typeof rightValue.value === "string"
					)
						return {
							kind: "literal",
							value: `${String(leftValue.value)}${String(rightValue.value)}`,
							node,
						};
					if (
						typeof leftValue.value === "number" &&
						typeof rightValue.value === "number"
					)
						return {
							kind: "literal",
							value: leftValue.value + rightValue.value,
							node,
						};
				}
				return {
					kind: "unresolved",
					reason: "non-constant concatenation",
					node,
				};
			}
			return { kind: "unresolved", reason: `binary ${operator}`, node };
		}
		if (kind === "call_expression") return resolveCall(node);
		if (kind === "array") {
			const items = namedKidsOf(node).map((item) =>
				item.kind() === "spread_element"
					? {
							kind: "spread" as const,
							inner: resolveNode(firstNamedKid(item) ?? item),
							node: item,
						}
					: resolveNode(item),
			);
			return { kind: "array", items, node };
		}
		if (kind === "object") {
			const properties = new Map<string, Resolved>();
			for (const part of namedKidsOf(node)) {
				if (part.kind() === "pair") {
					const names = namedKidsOf(part);
					const keyNode = names[0];
					const valueNode = fieldNode(part, "value") ?? names[names.length - 1];
					const key =
						keyNode?.kind() === "computed_property_name"
							? decodePatternKey(keyNode)
							: keyNode
								? cookedIdentifier(keyNode.text())
								: undefined;
					if (key !== undefined && valueNode)
						properties.set(key, resolveNode(valueNode));
				} else if (part.kind() === "shorthand_property_identifier") {
					const name = cookedIdentifier(part.text());
					properties.set(name, resolveIdentifier(part));
				} else if (part.kind() === "spread_element") {
					const inner = resolveNode(firstNamedKid(part) ?? part);
					if (inner.kind === "object")
						for (const [key, value] of inner.properties)
							properties.set(key, value);
				}
			}
			return { kind: "object", properties, node };
		}
		if (kind === "spread_element") {
			return {
				kind: "spread",
				inner: resolveNode(firstNamedKid(node) ?? node),
				node,
			};
		}
		if (kind === "arrow_function" || kind === "function_expression") {
			const fn = functionTerm(node);
			return { kind: "function", name: fn.name, node };
		}
		if (kind === "function_declaration") {
			const fn = functionTerm(node);
			return { kind: "function", name: fn.name, node };
		}
		if (kind === "assignment_expression") {
			const right = fieldNode(node, "right");
			return right
				? resolveNode(right)
				: { kind: "unresolved", reason: "assignment without value", node };
		}
		if (kind === "unary_expression") {
			const operator = fieldNode(node, "operator")?.text() ?? "";
			const argument = firstNamedKid(node);
			if (operator === "typeof" && argument)
				return {
					kind: "unresolved",
					reason: "typeof guard",
					node,
				};
			return { kind: "unresolved", reason: `unary ${operator}`, node };
		}
		if (kind === "conditional_expression") {
			return { kind: "unresolved", reason: "conditional", node };
		}
		if (kind === "optional_chain") {
			const inner = firstNamedKid(node);
			return inner
				? resolveNode(inner)
				: { kind: "unresolved", reason: "empty optional chain", node };
		}
		if (kind === "arguments" || kind === "formal_parameters") {
			return { kind: "unresolved", reason: kind, node };
		}
		if (kind === "property_identifier") {
			return {
				kind: "identifier",
				name: cookedIdentifier(node.text()),
				node,
			};
		}
		if (kind === "import") {
			return { kind: "identifier", name: "import", node };
		}
		if (kind === "statement_block") {
			const result = resolveNode(node);
			return result;
		}
		return { kind: "unresolved", reason: kind, node };
	};

	const propertyDescriptor = (node: SgNode): ResolvedProperty | undefined => {
		const kind = node.kind();
		if (kind === "member_expression") {
			const propertyNode = fieldNode(node, "property");
			const name = propertyNode
				? cookedIdentifier(propertyNode.text())
				: undefined;
			return {
				name,
				computed: false,
				keyNode: propertyNode ?? undefined,
				decodedAtSite: propertyNode?.kind() === "property_identifier",
			};
		}
		if (kind === "subscript_expression") {
			const indexNode = fieldNode(node, "index");
			if (!indexNode) return { computed: true, decodedAtSite: false };
			const atSite = siteString(indexNode);
			if (atSite !== undefined)
				return {
					name: atSite,
					computed: true,
					keyNode: indexNode,
					decodedAtSite: true,
				};
			const resolved = resolveNode(indexNode);
			let name: string | undefined;
			if (resolved.kind === "literal") {
				if (typeof resolved.value === "string") name = resolved.value;
				else if (typeof resolved.value === "number")
					name = String(resolved.value);
			}
			return {
				name,
				computed: true,
				keyNode: indexNode,
				decodedAtSite: false,
			};
		}
		return undefined;
	};

	const value = (node: SgNode): Resolved => resolveNode(node);
	const stringOf = (node: SgNode): string | undefined => {
		const resolved = resolveNode(node);
		return resolved.kind === "literal" && typeof resolved.value === "string"
			? resolved.value
			: undefined;
	};
	const property = (node: SgNode): ResolvedProperty | undefined =>
		propertyDescriptor(node);
	const argsOf = (node: SgNode): readonly SgNode[] => {
		if (node.kind() !== "call_expression") return [];
		return namedKidsOf(fieldNode(node, "arguments"));
	};
	const calleeOf = (node: SgNode): SgNode | undefined => {
		if (node.kind() !== "call_expression") return undefined;
		return fieldNode(node, "function");
	};
	const calleeName = (node: SgNode): string | undefined => {
		if (node.kind() !== "call_expression") return undefined;
		const calleeNode = fieldNode(node, "function");
		if (!calleeNode) return undefined;
		const resolved = resolveNode(calleeNode);
		if (calleeNode.kind() === "member_expression") {
			const names: string[] = [];
			let current: SgNode | undefined = calleeNode;
			while (current && current.kind() === "member_expression") {
				const propertyNode = fieldNode(current, "property");
				if (propertyNode) names.unshift(cookedIdentifier(propertyNode.text()));
				current = fieldNode(current, "object");
			}
			if (current?.kind() === "identifier")
				names.unshift(cookedIdentifier(current.text()));
			return names.join(".");
		}
		return calleeNameOf(calleeNode, resolved);
	};
	const bindingName = (node: SgNode): string | undefined => {
		if (node.kind() !== "identifier") return undefined;
		const name = cookedIdentifier(node.text());
		return lookupBinding(name, node).binding?.name;
	};

	void isBindingContext;
	void declarationKind;
	void lineFromIndex;
	void LITERAL_KINDS;
	void kidsOf;
	return {
		value,
		string: stringOf,
		property,
		arguments: argsOf,
		callee: calleeOf,
		calleeName,
		bindingName,
	};
}

function scanSource(
	source: string,
	file: string,
	strings: CensusStringPolicy,
	knownGood: (node: SgNode, resolve: CensusResolver) => CensusVerdict,
): Scanned {
	const blanked = stripSource(source, { strings });
	const originalLines = source.split("\n");
	const blankedLines = blanked.split("\n");
	const normalizedLines = new Set(
		blankedLines.map((line) => normalizeText(line)).filter(Boolean),
	);
	const nodes = parseNodes(source);
	const resolver = createResolver(nodes);
	const hits: CensusHit[] = [];
	for (const node of nodes) {
		const verdict = knownGood(node, resolver);
		if (verdict === "outside") continue;
		const candidate = verdict as unknown as Record<string, unknown>;
		if (
			candidate &&
			typeof candidate === "object" &&
			candidate.knownGood === true
		)
			continue;
		let name = "<unresolved>";
		if (
			candidate &&
			typeof candidate === "object" &&
			candidate.hit === true &&
			typeof candidate.name === "string" &&
			candidate.name.length > 0
		)
			name = candidate.name;
		const lineIndex = node.range().start.line;
		const line = lineIndex + 1;
		const normalizedLine = normalizeText(blankedLines[lineIndex] ?? "");
		const owner = enclosingDeclarationName(node);
		const anchor = owner ? `${owner} :: ${normalizedLine}` : normalizedLine;
		hits.push({
			file,
			line,
			name,
			anchor,
			text: (originalLines[lineIndex] ?? "").trim(),
		});
	}
	return { hits, normalizedLines };
}

function describeKey(row: CensusAdmission): string {
	return `${row.file} :: ${row.name} :: ${row.anchor}`;
}

function auditAdmissions(
	liveHits: readonly CensusHit[],
	rows: readonly CensusAdmission[],
	fileLines: ReadonlyMap<string, Set<string>>,
	base: string,
	strings: CensusStringPolicy,
): { hits: CensusHit[]; problems: string[] } {
	const problems: string[] = [];
	const rowByKey = new Map<string, CensusAdmission>();
	const uniqueRows: CensusAdmission[] = [];
	for (const row of rows) {
		const key = `${row.file}\u0000${row.name}\u0000${row.anchor}`;
		if (rowByKey.has(key)) {
			problems.push(`duplicate admission: ${describeKey(row)}`);
			continue;
		}
		rowByKey.set(key, row);
		uniqueRows.push(row);
		if (row.reason.trim().length < ADMISSION_REASON_FLOOR)
			problems.push(
				`short admission reason (${row.reason.trim().length} < ${ADMISSION_REASON_FLOOR}): ${describeKey(row)}`,
			);
		const count = row.count ?? 1;
		if (!Number.isInteger(count) || count < 1)
			problems.push(
				`invalid admission count ${String(row.count)}: ${describeKey(row)}`,
			);
	}

	const linesFor = (file: string): Set<string> => {
		const known = fileLines.get(file);
		if (known) return known;
		const source = readWalkedFile(path.join(base, file));
		if (source === undefined) return new Set();
		const blanked = stripSource(source, { strings });
		return new Set(
			blanked
				.split("\n")
				.map((line) => normalizeText(line))
				.filter(Boolean),
		);
	};

	const drifted = new Set<string>();
	for (const row of uniqueRows) {
		const key = `${row.file}\u0000${row.name}\u0000${row.anchor}`;
		const anchorLine = row.anchor.includes(" :: ")
			? row.anchor.slice(row.anchor.indexOf(" :: ") + 4)
			: row.anchor;
		const normalizedAnchor = normalizeText(anchorLine);
		if (!linesFor(row.file).has(normalizedAnchor)) {
			problems.push(`anchor drift: ${describeKey(row)}`);
			drifted.add(key);
		}
	}

	const liveByKey = new Map<string, CensusHit[]>();
	for (const hit of liveHits) {
		const key = `${hit.file}\u0000${hit.name}\u0000${hit.anchor}`;
		const group = liveByKey.get(key);
		if (group) group.push(hit);
		else liveByKey.set(key, [hit]);
	}

	const hits: CensusHit[] = [];
	const matchedRows = new Set<string>();
	for (const [key, group] of liveByKey) {
		const row = rowByKey.get(key);
		if (!row) {
			hits.push(...group);
			continue;
		}
		matchedRows.add(key);
		const count = row.count ?? 1;
		if (group.length > 1 && group.length !== count)
			problems.push(
				`ambiguous admission: ${describeKey(row)} (${group.length} live hits, row admits ${count})`,
			);
		if (group.length > count) hits.push(...group.slice(count));
		if (group.length < count)
			problems.push(
				`stale admission: ${describeKey(row)} (row admits ${count}, ${group.length} live)`,
			);
	}

	for (const row of uniqueRows) {
		const key = `${row.file}\u0000${row.name}\u0000${row.anchor}`;
		if (matchedRows.has(key) || drifted.has(key)) continue;
		if (!liveByKey.has(key))
			problems.push(`stale admission: ${describeKey(row)}`);
	}

	return { hits, problems };
}

function fileNormalizedLines(
	source: string,
	strings: CensusStringPolicy,
): Set<string> {
	return new Set(
		stripSource(source, { strings })
			.split("\n")
			.map((line) => normalizeText(line))
			.filter(Boolean),
	);
}

/** Run the seam over one source text through the same classifier as `censusHits`. */
export function censusHitsSource(
	source: string,
	file: string,
	options: CensusSourceOptions,
): CensusResult {
	const strings = options.strings ?? "blank";
	const rootClass = options.isGuardedRoot?.(file) ?? "population";
	if (rootClass !== "population") return { hits: [], problems: [] };
	const scanned = scanSource(source, file, strings, options.knownGood);
	const fileLines = new Map<string, Set<string>>([
		[file, scanned.normalizedLines],
	]);
	const audited = auditAdmissions(
		scanned.hits,
		options.admissions ?? [],
		fileLines,
		process.cwd(),
		strings,
	);
	return { hits: audited.hits, problems: audited.problems };
}

/** Run the seam over a rooted population. */
export function censusHits(options: CensusHitOptions): CensusResult {
	const strings = options.strings ?? "blank";
	const base = options.base ?? process.cwd();
	const extensions = options.extensions ?? [".ts"];
	const problems: string[] = [];
	const live: CensusHit[] = [];
	const fileLines = new Map<string, Set<string>>();
	let scannedFiles = 0;
	for (const root of options.roots)
		if (!fs.existsSync(root)) problems.push(`missing census root: ${root}`);
	const files = censusSourceFiles(options.roots, { extensions });
	for (const absolute of files) {
		const rel = relativePosix(base, absolute);
		const rootClass = options.isGuardedRoot(rel);
		if (rootClass !== "population") continue;
		const source = readWalkedFile(absolute);
		if (source === undefined) continue;
		const scanned = scanSource(source, rel, strings, options.knownGood);
		scannedFiles += 1;
		live.push(...scanned.hits);
		fileLines.set(rel, scanned.normalizedLines);
	}
	if (options.minPopulation !== undefined)
		assertNonEmptyScan("censusHits", scannedFiles, options.minPopulation);
	// Keep the helper referenced for admission rows whose file was not scanned.
	void fileNormalizedLines;
	const audited = auditAdmissions(
		live,
		options.admissions ?? [],
		fileLines,
		base,
		strings,
	);
	return { hits: audited.hits, problems: [...problems, ...audited.problems] };
}
