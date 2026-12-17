/**
 * #6236 checker rules S and M for the workspace-sweep boundary census.
 *
 * S reads every expression node of a sweep module through the TypeScript
 * checker: an expression whose type contains `any` at any depth of a union or
 * intersection (or through a type parameter constraint, index signature, or
 * type argument), any `as`/`<T>` assertion other than `as const`, and any
 * `@ts-` directive comment is a hit. Type positions are not expressions.
 * M reads `LSPService` and `WorkspaceSweepHost` on both the instance and the
 * constructor (static) side: a former sweep member name, or a computed member
 * name that does not resolve to one string literal, is a hit.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse } from "@ast-grep/napi";
import {
	isExpression,
	isTypeNode,
	SyntaxKind,
	type Node as TsNodeBase,
	type SourceFile,
} from "typescript/unstable/ast";
import type { FileSystem } from "typescript/unstable/fs";
import {
	API,
	type Checker,
	type Project,
	SymbolFlags,
	type Symbol as TsSymbol,
	TypeFlags,
	type Type,
	type TypeParameter,
	type TypeReference,
} from "typescript/unstable/sync";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const PLANT_CONFIG = "tsconfig.__workspace_sweep_plants__.json";
const FORMER_SWEEP_MEMBERS: ReadonlySet<string> = new Set([
	"runWorkspaceDiagnosticsSwept",
	"tryWorkspacePull",
	"WORKSPACE_DIAGNOSTICS_CONCURRENCY",
	"WORKSPACE_SWEEP_PREOPEN_CHUNK_SIZE",
	"WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS",
	"SCOPED_DEPENDENCY_TOUCH_MAX",
	"SWEEP_REASON_FOR_CAUSE",
	"warmupTimeoutMs",
	"warmupRetryBackoffMs",
	"workspacePullBudgetMs",
	"DEFAULT_MAX_WORKSPACE_DIAGNOSTIC_FILES",
]);
const PLANT_COMPILER_OPTIONS = {
	target: "ES2022",
	module: "nodenext",
	moduleResolution: "nodenext",
	strict: true,
	esModuleInterop: true,
	skipLibCheck: true,
	allowImportingTsExtensions: true,
	noEmit: true,
	noUnusedLocals: true,
	noUnusedParameters: true,
	lib: ["ES2022"],
	types: ["node"],
};

type TsNode = TsNodeBase & {
	readonly name?: TsNode;
	readonly type?: TsNode;
	readonly expression?: TsNode;
	readonly arguments?: readonly TsNode[];
	readonly members?: readonly TsNode[];
	readonly constraint?: TsNode;
	readonly text?: string;
};

export type SweepChecker = {
	readonly typeEscapes: (sweepFile: string) => readonly string[];
	readonly formerMembers: (
		serviceFile: string,
		hostFile: string,
	) => readonly string[];
	readonly close: () => void;
};

const normalPath = (file: string): string => {
	const posix = file.replace(/\\/g, "/");
	return process.platform === "win32" ? posix.toLowerCase() : posix;
};

function overlayFs(overlay: ReadonlyMap<string, string>): FileSystem {
	return {
		readFile: (file: string) => overlay.get(normalPath(file)),
		fileExists: (file: string) =>
			overlay.has(normalPath(file)) ? true : undefined,
	};
}

function walkTs(node: TsNode, visit: (node: TsNode) => void): void {
	visit(node);
	node.forEachChild((child) => {
		walkTs(child as TsNode, visit);
	});
}

function lineOf(sourceFile: SourceFile, node: TsNode): number {
	return (
		sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
	);
}

function collectExpressionNodes(sourceFile: TsNode): TsNode[] {
	const nodes: TsNode[] = [];
	const visit = (node: TsNode): void => {
		if (isTypeNode(node)) return;
		if (
			node.kind === SyntaxKind.ImportDeclaration ||
			node.kind === SyntaxKind.ExportDeclaration ||
			node.kind === SyntaxKind.ImportEqualsDeclaration
		)
			return;
		if (isExpression(node) && isExpressionPosition(node)) nodes.push(node);
		node.forEachChild((child) => visit(child as TsNode));
	};
	visit(sourceFile);
	return nodes;
}

function isExpressionPosition(node: TsNode): boolean {
	const parent = node.parent as TsNode | undefined;
	if (!parent) return true;
	switch (parent.kind) {
		case SyntaxKind.ImportDeclaration:
		case SyntaxKind.ExportDeclaration:
		case SyntaxKind.ImportEqualsDeclaration:
		case SyntaxKind.ImportSpecifier:
		case SyntaxKind.ExportSpecifier:
		case SyntaxKind.ImportClause:
		case SyntaxKind.NamespaceImport:
		case SyntaxKind.NamespaceExport:
		case SyntaxKind.ExternalModuleReference:
			return false;
	}
	if (parent.kind === SyntaxKind.ShorthandPropertyAssignment) return true;
	if (parent.name === node) return false;
	return true;
}

function typeContainsAny(
	type: Type,
	checker: Checker,
	cache: Map<number, boolean>,
	anyConstrained: ReadonlySet<number>,
	visiting = new Set<number>(),
): boolean {
	const cached = cache.get(type.id);
	if (cached !== undefined) return cached;
	if (visiting.has(type.id)) return false;
	visiting.add(type.id);
	let result = (type.flags & TypeFlags.Any) !== 0;
	if (!result && (type.isUnionType() || type.isIntersectionType())) {
		result = type
			.getTypes()
			.some((member) =>
				typeContainsAny(member, checker, cache, anyConstrained, visiting),
			);
	}
	if (!result && type.isTypeParameter()) {
		const parameter = type as TypeParameter;
		const symbol = type.getSymbol();
		if (symbol && anyConstrained.has(symbol.id)) {
			result = true;
		} else {
			const constraint =
				checker.getConstraintOfTypeParameter(parameter) ??
				checker.getBaseConstraintOfType(parameter);
			result =
				constraint !== undefined &&
				typeContainsAny(constraint, checker, cache, anyConstrained, visiting);
		}
	}
	if (!result) {
		let indexInfos: ReturnType<Checker["getIndexInfosOfType"]> = [];
		try {
			indexInfos = checker.getIndexInfosOfType(type);
		} catch {
			indexInfos = [];
		}
		result = indexInfos.some((info) =>
			typeContainsAny(info.valueType, checker, cache, anyConstrained, visiting),
		);
	}
	if (!result && type.isTypeReference()) {
		for (const argument of checker.getTypeArguments(type as TypeReference)) {
			if (typeContainsAny(argument, checker, cache, anyConstrained, visiting)) {
				result = true;
				break;
			}
		}
	}
	visiting.delete(type.id);
	cache.set(type.id, result);
	return result;
}

function directiveHits(sourceFile: SourceFile): string[] {
	const hits: string[] = [];
	for (const comment of parse(Lang.TypeScript, sourceFile.text)
		.root()
		.findAll({ rule: { kind: "comment" } })) {
		if (!comment.text().includes("@ts-")) continue;
		hits.push(
			`${comment.range().start.line + 1}: @ts- directive ${comment.text().slice(0, 50)}`,
		);
	}
	return hits;
}

function anyConstrainedSymbols(
	sourceFile: SourceFile & TsNode,
	checker: Checker,
): Set<number> {
	const constrained = new Set<number>();
	walkTs(sourceFile, (node) => {
		if (node.kind !== SyntaxKind.TypeParameter || !node.constraint) return;
		const constraintType = checker.getTypeFromTypeNode(
			node.constraint as unknown as Parameters<
				Checker["getTypeFromTypeNode"]
			>[0],
		);
		if (!constraintType || (constraintType.flags & TypeFlags.Any) === 0) return;
		const symbol = node.name
			? checker.getSymbolAtLocation(node.name)
			: undefined;
		if (symbol) constrained.add(symbol.id);
	});
	return constrained;
}

function typeEscapeHits(
	sourceFile: SourceFile & TsNode,
	checker: Checker,
): string[] {
	const hits = new Set(directiveHits(sourceFile));
	const nodes = collectExpressionNodes(sourceFile);
	if (nodes.length === 0) return [...hits].sort();
	const types = checker.getTypeAtLocation(nodes);
	const cache = new Map<number, boolean>();
	const anyConstrained = anyConstrainedSymbols(sourceFile, checker);
	nodes.forEach((node, index) => {
		const line = lineOf(sourceFile, node);
		const type = types[index];
		if (type && typeContainsAny(type, checker, cache, anyConstrained)) {
			hits.add(
				`${line}: any type on expression ${node.getText(sourceFile).replace(/\s+/g, " ").slice(0, 50)}`,
			);
		}
		if (
			node.kind === SyntaxKind.AsExpression ||
			node.kind === SyntaxKind.TypeAssertionExpression
		) {
			const typeText = node.type?.getText(sourceFile).trim() ?? "";
			if (typeText !== "const") {
				hits.add(`${line}: assertion to ${typeText || "<missing>"}`);
			}
		}
	});
	return [...hits].sort();
}

function findNamedType(
	sourceFile: SourceFile & TsNode,
	name: string,
): TsNode | undefined {
	let found: TsNode | undefined;
	walkTs(sourceFile, (node) => {
		if (
			!found &&
			(node.kind === SyntaxKind.ClassDeclaration ||
				node.kind === SyntaxKind.InterfaceDeclaration) &&
			node.name?.getText(sourceFile) === name
		)
			found = node;
	});
	return found;
}

function resolveDeclarations(
	symbol: TsSymbol | undefined,
	project: Project,
): TsNode[] {
	const declarations: TsNode[] = [];
	for (const handle of symbol?.declarations ?? []) {
		const declaration = handle.resolve(project) as TsNode | undefined;
		if (declaration) declarations.push(declaration);
	}
	return declarations;
}

function addFormerPropertyHits(
	checker: Checker,
	project: Project,
	type: Type,
	typeName: string,
	hits: Set<string>,
): void {
	for (const property of checker.getPropertiesOfType(type)) {
		if (!FORMER_SWEEP_MEMBERS.has(property.name)) continue;
		let declared = false;
		for (const handle of property.declarations) {
			const declaration = handle.resolve(project) as TsNode | undefined;
			if (!declaration) continue;
			declared = true;
			hits.add(
				`${lineOf(declaration.getSourceFile(), declaration)}: ${typeName} declares former sweep member \`${property.name}\``,
			);
		}
		if (!declared)
			hits.add(`${typeName} declares former sweep member \`${property.name}\``);
	}
}

function computedNameHits(
	checker: Checker,
	typeName: string,
	declarations: readonly TsNode[],
	hits: Set<string>,
): void {
	for (const declaration of declarations) {
		for (const member of declaration.members ?? []) {
			const nameNode = member.name;
			if (nameNode?.kind !== SyntaxKind.ComputedPropertyName) continue;
			const expression = nameNode.expression;
			const nameType = expression
				? checker.getTypeAtLocation(expression)
				: undefined;
			if (nameType?.isStringLiteralType()) {
				const value = nameType.value;
				if (FORMER_SWEEP_MEMBERS.has(value)) {
					hits.add(
						`${lineOf(declaration.getSourceFile(), member)}: ${typeName} declares former sweep member \`${value}\``,
					);
				}
				continue;
			}
			hits.add(
				`${lineOf(declaration.getSourceFile(), member)}: ${typeName} computed member name does not resolve to one string literal (${nameNode.getText(declaration.getSourceFile())})`,
			);
		}
	}
}

function formerMemberHits(
	checker: Checker,
	project: Project,
	typeName: string,
	symbol: TsSymbol | undefined,
): string[] {
	if (!symbol) return [`${typeName} type could not be resolved`];
	const hits = new Set<string>();
	const declarations = resolveDeclarations(symbol, project);
	const instanceType = checker.getDeclaredTypeOfSymbol(symbol);
	if (!instanceType || instanceType.isErrorType()) {
		hits.add(`${typeName} type could not be resolved`);
	} else {
		addFormerPropertyHits(checker, project, instanceType, typeName, hits);
	}
	const hasStaticSide =
		(symbol.flags &
			(SymbolFlags.Class |
				SymbolFlags.ValueModule |
				SymbolFlags.NamespaceModule)) !==
			0 ||
		declarations.some(
			(node) =>
				node.kind === SyntaxKind.ClassDeclaration ||
				node.kind === SyntaxKind.ClassExpression,
		);
	if (hasStaticSide) {
		const location = declarations.find((node) => node.name) ?? declarations[0];
		const constructorType = location
			? checker.getTypeOfSymbolAtLocation(symbol, location)
			: undefined;
		if (!constructorType || constructorType.isErrorType()) {
			hits.add(`${typeName} constructor type could not be resolved`);
		} else {
			addFormerPropertyHits(checker, project, constructorType, typeName, hits);
		}
	}
	computedNameHits(checker, typeName, declarations, hits);
	return [...hits];
}

export function startWorkspaceSweepChecker(
	virtualInput: Readonly<Record<string, string>> = {},
): SweepChecker {
	const virtual = new Map<string, string>();
	for (const [file, source] of Object.entries(virtualInput)) {
		virtual.set(normalPath(path.resolve(root, file)), source);
	}
	let configFile = path.resolve(root, "tsconfig.json");
	if (virtual.size > 0) {
		configFile = path.resolve(root, PLANT_CONFIG);
		virtual.set(
			normalPath(configFile),
			JSON.stringify({
				compilerOptions: PLANT_COMPILER_OPTIONS,
				files: Object.keys(virtualInput),
			}),
		);
	}
	const api = new API({
		cwd: root,
		...(virtual.size > 0 ? { fs: overlayFs(virtual) } : {}),
	});
	let project: Project | undefined;
	try {
		const snapshot = api.updateSnapshot({
			openProjects: [configFile],
		});
		project =
			snapshot.getProject(configFile) ?? snapshot.getProjects()[0] ?? undefined;
		if (!project)
			throw new Error("workspace sweep checker: no tsconfig program");
	} catch (error) {
		api.close();
		throw error;
	}
	const checker = project.checker;
	const program = project.program;
	const sourceFile = (file: string): (SourceFile & TsNode) | undefined =>
		program.getSourceFile(path.resolve(root, file)) as
			| (SourceFile & TsNode)
			| undefined;
	return {
		typeEscapes: (sweepFile: string): readonly string[] => {
			const sweepSf = sourceFile(sweepFile);
			if (!sweepSf) return [`${sweepFile} not in program`];
			return typeEscapeHits(sweepSf, checker);
		},
		formerMembers: (
			serviceFile: string,
			hostFile: string,
		): readonly string[] => {
			const serviceSf = sourceFile(serviceFile);
			const hostSf = sourceFile(hostFile);
			const hits: string[] = [];
			if (!serviceSf) hits.push(`${serviceFile} not in program`);
			if (!hostSf) hits.push(`${hostFile} not in program`);
			const lspDecl = serviceSf
				? findNamedType(serviceSf, "LSPService")
				: undefined;
			const hostDecl = hostSf
				? findNamedType(hostSf, "WorkspaceSweepHost")
				: undefined;
			if (serviceSf && !lspDecl) hits.push("LSPService declaration missing");
			if (hostSf && !hostDecl)
				hits.push("WorkspaceSweepHost declaration missing");
			const symbolOf = (decl: TsNode | undefined): TsSymbol | undefined =>
				decl?.name ? checker.getSymbolAtLocation(decl.name) : undefined;
			hits.push(
				...formerMemberHits(
					checker,
					project as Project,
					"LSPService",
					symbolOf(lspDecl),
				),
				...formerMemberHits(
					checker,
					project as Project,
					"WorkspaceSweepHost",
					symbolOf(hostDecl),
				),
			);
			return [...new Set(hits)].sort();
		},
		close: (): void => {
			api.close();
		},
	};
}
