/**
 * #6236 checker rules S and M for the workspace-sweep boundary census.
 *
 * S reads `clients/lsp/workspace-sweep.ts` through the TypeScript 7 checker:
 * type escapes (any type/declaration, `as any|unknown|never`, double
 * assertions, `@ts-ignore`/`@ts-expect-error`, `Function`/`Reflect`/
 * `Object.assign` applied to `this.host`, or an assertion to a type exposing
 * an LSPService-only member) are hits.
 * M reads the `LSPService` and `WorkspaceSweepHost` types: any former sweep
 * member name on either type, including through declaration merging, is a hit.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse } from "@ast-grep/napi";
import {
	SyntaxKind,
	type Node as TsNodeBase,
	type SourceFile,
} from "typescript/unstable/ast";
import type { FileSystem } from "typescript/unstable/fs";
import {
	API,
	type Checker,
	type Project,
	type Symbol as TsSymbol,
	TypeFlags,
	type Type,
} from "typescript/unstable/sync";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const SWEEP_FILE = "clients/lsp/workspace-sweep.ts";
const SERVICE_FILE = "clients/lsp/index.ts";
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

type TsNode = TsNodeBase & {
	readonly name?: TsNode;
	readonly type?: TsNode;
	readonly expression?: TsNode;
	readonly arguments?: readonly TsNode[];
	readonly argumentExpression?: TsNode;
	readonly text?: string;
};

type SweepCheckerResult = {
	readonly typeHits: readonly string[];
	readonly memberHits: readonly string[];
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

function unwrapParens(node: TsNode | undefined): TsNode | undefined {
	let current = node;
	while (
		current?.kind === SyntaxKind.ParenthesizedExpression &&
		current.expression
	)
		current = current.expression;
	return current;
}

function findNamedType(sourceFile: TsNode, name: string): TsNode | undefined {
	let found: TsNode | undefined;
	walkTs(sourceFile, (node) => {
		if (
			!found &&
			(node.kind === SyntaxKind.ClassDeclaration ||
				node.kind === SyntaxKind.InterfaceDeclaration) &&
			node.name?.text === name
		)
			found = node;
	});
	return found;
}

const ANY_DECLARATION_KINDS = new Set<number>([
	SyntaxKind.VariableDeclaration,
	SyntaxKind.Parameter,
	SyntaxKind.PropertyDeclaration,
	SyntaxKind.PropertySignature,
]);

function anyTypeEscape(node: TsNode, checker: Checker): boolean {
	if (node.kind === SyntaxKind.AnyKeyword) return true;
	if (!ANY_DECLARATION_KINDS.has(node.kind) || !node.name) return false;
	const type = checker.getTypeAtLocation(node.name);
	return type !== undefined && (type.flags & TypeFlags.Any) !== 0;
}

function hasSweepOnlyMember(
	type: Type,
	lspOnly: ReadonlySet<string>,
	checker: Checker,
	seen = new Set<number>(),
): boolean {
	if (seen.has(type.id)) return false;
	seen.add(type.id);
	if (type.isUnionType() || type.isIntersectionType()) {
		return (type as Type & { getTypes(): readonly Type[] })
			.getTypes()
			.some((member) => hasSweepOnlyMember(member, lspOnly, checker, seen));
	}
	return checker
		.getPropertiesOfType(type)
		.some((property) => lspOnly.has(property.name));
}

function rootIsEscapeBuiltin(expr: TsNode, sourceFile: SourceFile): boolean {
	const node = unwrapParens(expr);
	if (!node) return false;
	if (node.kind === SyntaxKind.Identifier) {
		const name = node.getText(sourceFile);
		return name === "Function" || name === "Reflect";
	}
	if (node.kind === SyntaxKind.PropertyAccessExpression) {
		const object = unwrapParens(node.expression);
		const property = node.name?.getText(sourceFile);
		if (
			object?.kind === SyntaxKind.Identifier &&
			object.getText(sourceFile) === "Object" &&
			property === "assign"
		)
			return true;
		return object ? rootIsEscapeBuiltin(object, sourceFile) : false;
	}
	return false;
}

function isHostReference(node: TsNode, sourceFile: SourceFile): boolean {
	if (
		node.kind === SyntaxKind.PropertyAccessExpression &&
		node.expression?.kind === SyntaxKind.ThisKeyword &&
		node.name?.getText(sourceFile) === "host"
	)
		return true;
	if (
		node.kind === SyntaxKind.ElementAccessExpression &&
		node.expression?.kind === SyntaxKind.ThisKeyword
	)
		return node.argumentExpression?.text === "host";
	return false;
}

function containsHostReference(node: TsNode, sourceFile: SourceFile): boolean {
	let found = false;
	walkTs(node, (child) => {
		if (!found && isHostReference(child, sourceFile)) found = true;
	});
	return found;
}

function formerMemberHits(
	checker: Checker,
	project: Project,
	typeName: string,
	type: Type | undefined,
): string[] {
	if (!type || type.isErrorType())
		return [`${typeName} type could not be resolved`];
	const hits = new Set<string>();
	for (const property of checker.getPropertiesOfType(type)) {
		if (!FORMER_SWEEP_MEMBERS.has(property.name)) continue;
		let declared = false;
		for (const handle of property.declarations) {
			const declaration = handle.resolve(project) as TsNode | undefined;
			if (!declaration) continue;
			declared = true;
			hits.add(
				`${lineOf(declaration.getSourceFile(), declaration as TsNode)}: ${typeName} declares former sweep member \`${property.name}\``,
			);
		}
		if (!declared)
			hits.add(`${typeName} declares former sweep member \`${property.name}\``);
	}
	return [...hits];
}

export function runWorkspaceSweepChecker(
	overlayInput: Readonly<Record<string, string>> = {},
): SweepCheckerResult {
	const overlay = new Map(
		Object.entries(overlayInput).map(([file, source]) => [
			normalPath(path.resolve(root, file)),
			source,
		]),
	);
	const api = new API({
		cwd: root,
		...(overlay.size > 0 ? { fs: overlayFs(overlay) } : {}),
	});
	try {
		const snapshot = api.updateSnapshot({
			openProjects: [path.join(root, "tsconfig.json")],
		});
		const project = snapshot.getProjects()[0];
		if (!project) return { typeHits: ["no tsconfig program"], memberHits: [] };
		const checker = project.checker;
		const sweepSf = project.program.getSourceFile(
			path.resolve(root, SWEEP_FILE),
		) as (SourceFile & TsNode) | undefined;
		const serviceSf = project.program.getSourceFile(
			path.resolve(root, SERVICE_FILE),
		) as (SourceFile & TsNode) | undefined;
		const memberHits: string[] = [];
		if (!sweepSf) memberHits.push(`${SWEEP_FILE} not in program`);
		if (!serviceSf) memberHits.push(`${SERVICE_FILE} not in program`);

		const lspDecl = serviceSf
			? findNamedType(serviceSf, "LSPService")
			: undefined;
		const hostDecl = sweepSf
			? findNamedType(sweepSf, "WorkspaceSweepHost")
			: undefined;
		if (!lspDecl) memberHits.push("LSPService declaration missing");
		if (!hostDecl) memberHits.push("WorkspaceSweepHost declaration missing");
		const typeOf = (decl: TsNode | undefined): Type | undefined => {
			const name = decl?.name;
			const symbol: TsSymbol | undefined = name
				? checker.getSymbolAtLocation(name)
				: undefined;
			return symbol ? checker.getDeclaredTypeOfSymbol(symbol) : undefined;
		};
		const lspType = typeOf(lspDecl);
		const hostType = typeOf(hostDecl);
		memberHits.push(
			...formerMemberHits(checker, project, "LSPService", lspType),
			...formerMemberHits(checker, project, "WorkspaceSweepHost", hostType),
		);
		const lspProps = new Set(
			lspType ? checker.getPropertiesOfType(lspType).map((p) => p.name) : [],
		);
		const hostProps = new Set(
			hostType ? checker.getPropertiesOfType(hostType).map((p) => p.name) : [],
		);
		const lspOnly = new Set(
			[...lspProps].filter((name) => !hostProps.has(name)),
		);

		const typeHits = new Set<string>();
		if (!sweepSf) {
			typeHits.add(`${SWEEP_FILE} not in program`);
			return {
				typeHits: [...typeHits].sort(),
				memberHits: [...new Set(memberHits)].sort(),
			};
		}
		const nodes: TsNode[] = [];
		walkTs(sweepSf, (node) => nodes.push(node));
		const addHit = (node: TsNode, label: string): void => {
			typeHits.add(`${lineOf(sweepSf, node)}: ${label}`);
		};
		for (const comment of parse(Lang.TypeScript, sweepSf.text)
			.root()
			.findAll({ rule: { kind: "comment" } })) {
			const directive = /@ts-(?:ignore|expect-error)\b/.exec(comment.text());
			if (directive)
				typeHits.add(
					`${comment.range().start.line + 1}: ${directive[0]} directive`,
				);
		}
		for (const node of nodes) {
			if (anyTypeEscape(node, checker))
				addHit(
					node,
					`any type or declaration ${node.getText(sweepSf).slice(0, 50)}`,
				);
			if (
				node.kind === SyntaxKind.AsExpression ||
				node.kind === SyntaxKind.TypeAssertionExpression
			) {
				const inner = unwrapParens(node.expression);
				if (
					inner?.kind === SyntaxKind.AsExpression ||
					inner?.kind === SyntaxKind.TypeAssertionExpression
				)
					addHit(node, "double assertion");
				const typeNode = node.type;
				if (!typeNode) {
					addHit(node, "assertion without a type");
					continue;
				}
				if (typeNode.getText(sweepSf).trim() === "const") continue;
				const target = checker.getTypeFromTypeNode(
					typeNode as unknown as Parameters<Checker["getTypeFromTypeNode"]>[0],
				);
				if (!target || target.isErrorType()) {
					addHit(node, "assertion target type could not be resolved");
					continue;
				}
				if (
					(target.flags &
						(TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) !==
					0
				) {
					addHit(node, `assertion to ${typeNode.getText(sweepSf).trim()}`);
					continue;
				}
				if (hasSweepOnlyMember(target, lspOnly, checker))
					addHit(
						node,
						`assertion to a type exposing an LSPService-only member (${typeNode.getText(sweepSf).trim().slice(0, 50)})`,
					);
			}
			if (
				(node.kind === SyntaxKind.CallExpression ||
					node.kind === SyntaxKind.NewExpression) &&
				node.expression &&
				rootIsEscapeBuiltin(node.expression, sweepSf) &&
				(node.arguments ?? []).some((argument) =>
					containsHostReference(argument, sweepSf),
				)
			)
				addHit(
					node,
					`${node.expression.getText(sweepSf).slice(0, 60)} applied to this.host`,
				);
		}
		return {
			typeHits: [...typeHits].sort(),
			memberHits: [...new Set(memberHits)].sort(),
		};
	} finally {
		api.close();
	}
}
