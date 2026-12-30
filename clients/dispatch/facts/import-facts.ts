import { logLatency } from "../../latency-logger.js";
import { isJstsFactFile } from "../../file-kinds.js";
import type { FactProvider } from "../fact-provider-types.js";
import {
	childrenOfType,
	firstChildOfType,
	withFactTree,
	type TsNode,
	walk,
} from "./tree-sitter-facts.js";

/** Whether the import-facts provider applies to a source path. */
export function importFactsApplyTo(filePath: string): boolean {
	return isJstsFactFile(filePath);
}

export interface ImportEntry {
	/** Module specifier, e.g. "node:fs", "./utils.js", "react" */
	source: string;
	/** Named imports: ["readFile", "writeFile"] */
	names: string[];
	/** The names asked of the module (`a` for `a as b`, "default" for a default
	 *  import). Absent when the file takes the whole module or names nothing. */
	importedNames?: string[];
	/** Default import name, if any */
	defaultName?: string;
	/** Namespace import alias, if any (import * as X) */
	namespace?: string;
	/** True when this is a dynamic import() call rather than a static import declaration. */
	isDynamic?: boolean;
	/** ESM (import/export), CJS (require/module.exports), or unknown. */
	moduleType?: "esm" | "cjs" | "unknown";
}

/** Re-export edge: this file re-exports names from another module. */
export interface ReExportEntry {
	/** Source module being re-exported from. */
	source: string;
	/** Names re-exported. Empty array means `export * from '...'`. */
	names: string[];
	/** `[name in the source, exported name]`; "*" is the whole source module.
	 *  Absent for `export * from`, which passes every name through. */
	bindings?: Array<[string, string]>;
}

function stripQuotes(raw: string): string {
	return raw.replace(/^["'`]+|["'`]+$/g, ""); // NOSONAR S8786: one import specifier, bounded only by the file size; quadratic on a long quote run after a non-quote (#6253)
}

/** The name a specifier takes from its module, then the name it binds or
 *  exports (`a as b` → ["a", "b"]). */
function specifierNames(spec: TsNode): [string, string] | undefined {
	const ids = (spec.children ?? []).filter(
		(c: TsNode | null): c is TsNode =>
			c?.type === "identifier" || c?.type === "string",
	);
	if (!ids.length) return undefined;
	return [stripQuotes(ids[0].text), stripQuotes(ids[ids.length - 1].text)];
}

/** Parse a top-level `import_statement` node into an ImportEntry. `locals`
 *  collects what each local binding names, for a later `export { x }`. */
function parseStaticImport(
	node: TsNode,
	moduleType: "esm" | "cjs" | "unknown",
	locals: Map<string, { source: string; name: string }>,
): ImportEntry | null {
	const sourceNode = firstChildOfType(node, "string");
	if (!sourceNode) return null;
	const source = stripQuotes(sourceNode.text);

	const clause = firstChildOfType(node, "import_clause");
	if (!clause) {
		// `import "reflect-metadata";` — side-effect only, no bindings.
		return { source, names: [], moduleType };
	}

	const entry: ImportEntry = { source, names: [], moduleType };
	const imported: string[] = [];
	let wholeModule = false;
	for (const child of clause.children ?? []) {
		if (!child) continue;
		if (child.type === "identifier") {
			// `import React from ...` — default binding is a bare identifier.
			entry.defaultName = child.text;
			imported.push("default");
			locals.set(child.text, { source, name: "default" });
		} else if (child.type === "namespace_import") {
			// `import * as fs from ...`
			const id = firstChildOfType(child, "identifier");
			if (id) {
				entry.namespace = id.text;
				locals.set(id.text, { source, name: "*" });
			}
			wholeModule = true;
		} else if (child.type === "named_imports") {
			// `import { a, b as c } from ...` — the local binding is the alias when
			// present (last identifier of the specifier), else the imported name.
			for (const spec of childrenOfType(child, "import_specifier")) {
				const names = specifierNames(spec);
				if (!names) {
					wholeModule = true;
					continue;
				}
				entry.names.push(names[1]);
				imported.push(names[0]);
				locals.set(names[1], { source, name: names[0] });
			}
		}
	}
	if (!wholeModule && imported.length > 0) entry.importedNames = imported;
	return entry;
}

/** Parse a top-level `export_statement` into a ReExportEntry, or null if it isn't a
 *  re-export (a plain `export const x` has no `from` source). */
function parseReExport(node: TsNode): ReExportEntry | null {
	const sourceNode = firstChildOfType(node, "string");
	if (!sourceNode) return null; // not `export ... from '...'`
	const source = stripQuotes(sourceNode.text);

	const clause = firstChildOfType(node, "export_clause");
	if (!clause) {
		// `export * as ns from '...'`, else `export * from '...'`.
		const namespace = firstChildOfType(node, "namespace_export");
		const id = namespace && firstChildOfType(namespace, "identifier");
		return id
			? { source, names: [id.text], bindings: [["*", id.text]] }
			: { source, names: [] };
	}
	const bindings = childrenOfType(clause, "export_specifier").flatMap(
		(spec) => {
			const names = specifierNames(spec);
			return names ? [names] : [];
		},
	);
	return { source, names: bindings.map(([, exported]) => exported), bindings };
}

/** `export { x }` and `export default x` of an imported `x` re-export it, as
 *  `export { x } from` does. */
function parseLocalReExports(
	node: TsNode,
	locals: ReadonlyMap<string, { source: string; name: string }>,
): ReExportEntry[] {
	const clause = firstChildOfType(node, "export_clause");
	const value = firstChildOfType(node, "default")
		? firstChildOfType(node, "identifier")
		: undefined;
	const exported: Array<[string, string]> = clause
		? childrenOfType(clause, "export_specifier").flatMap((spec) => {
				const names = specifierNames(spec);
				return names ? [names] : [];
			})
		: value
			? [[value.text, "default"]]
			: [];
	return exported.flatMap(([local, name]) => {
		const from = locals.get(local);
		return from
			? [{ source: from.source, names: [name], bindings: [[from.name, name]] }]
			: [];
	}) as ReExportEntry[];
}

export const importFactProvider: FactProvider = {
	id: "fact.file.imports",
	provides: ["file.imports", "file.reexports", "file.importFactsCoverage"],
	requires: ["file.content"],
	coverage: "file.importFactsCoverage",
	appliesTo(ctx) {
		return importFactsApplyTo(ctx.filePath);
	},
	async run(ctx, store) {
		const content = store.getFileFact<string>(ctx.filePath, "file.content");
		const setEmpty = (complete = false) => {
			store.setFileFact(ctx.filePath, "file.imports", []);
			store.setFileFact(ctx.filePath, "file.reexports", []);
			store.setFileFact(
				ctx.filePath,
				"file.importFactsCoverage",
				complete ? "complete" : "unavailable",
			);
		};
		if (content == null) {
			setEmpty();
			return;
		}

		// Grammar unavailable / parse failed / wasm aborted — degrade to empty
		// (there is no typescript-compiler fallback by design, #402).
		const parsed = await withFactTree(
			ctx.filePath,
			content,
			(root) => {
				// --- module-type detection + static import/re-export node collection ---
				let hasEsm = false;
				let hasCjs = false;
				const importNodes: TsNode[] = [];
				const reExportNodes: TsNode[] = [];
				const localExportNodes: TsNode[] = [];

				for (const child of root.children ?? []) {
					if (!child) continue;
					if (child.type === "import_statement") {
						hasEsm = true;
						importNodes.push(child);
					} else if (child.type === "export_statement") {
						// The `from` keyword separates a re-export's source string from
						// `export default "x"` / `export = "x"`, whose string is a value.
						const isReExport = Boolean(firstChildOfType(child, "from"));
						// `export { x }` / `export * from` / `export { x } from` are ESM
						// declarations (like TS's isExportDeclaration); `export const x` /
						// `export default` (a wrapped declaration) is NOT counted here.
						if (isReExport || firstChildOfType(child, "export_clause")) {
							hasEsm = true;
						}
						if (isReExport) reExportNodes.push(child);
						else localExportNodes.push(child);
					}
				}

				// --- dynamic import() / require() / module.exports (anywhere in the tree) ---
				const dynamicRaw: Array<{
					source: string;
					kind: "import" | "require";
				}> = [];
				walk(root, (node) => {
					if (node.type === "call_expression") {
						const callee = node.children?.[0];
						const args = firstChildOfType(node, "arguments");
						const strArg = args ? firstChildOfType(args, "string") : undefined;
						if (!strArg) return; // non-string arg (e.g. template literal) — skip
						const source = stripQuotes(strArg.text);
						if (callee?.type === "import") {
							dynamicRaw.push({ source, kind: "import" });
						} else if (
							callee?.type === "identifier" &&
							callee.text === "require"
						) {
							dynamicRaw.push({ source, kind: "require" });
							hasCjs = true;
						}
					} else if (node.type === "member_expression") {
						// module.exports = ...
						const obj = node.children?.[0];
						if (obj?.type === "identifier" && obj.text === "module") {
							const prop = firstChildOfType(node, "property_identifier");
							if (prop?.text === "exports") hasCjs = true;
						}
					}
				});

				const moduleType: "esm" | "cjs" | "unknown" =
					hasEsm && !hasCjs
						? "esm"
						: hasCjs && !hasEsm
							? "cjs"
							: hasEsm || hasCjs
								? "esm" // mixed — static imports present, treat as ESM
								: "unknown";

				// --- build entries ---
				const imports: ImportEntry[] = [];
				const locals = new Map<string, { source: string; name: string }>();
				for (const node of importNodes) {
					const entry = parseStaticImport(node, moduleType, locals);
					if (entry) imports.push(entry);
				}
				let dynamicCount = 0;
				for (const d of dynamicRaw) {
					if (d.kind === "import") {
						imports.push({
							source: d.source,
							names: [],
							isDynamic: true,
							moduleType,
						});
					} else {
						imports.push({ source: d.source, names: [], moduleType: "cjs" });
					}
					dynamicCount++;
				}
				store.setFileFact(ctx.filePath, "file.imports", imports);

				const reexports: ReExportEntry[] = [];
				for (const node of reExportNodes) {
					const r = parseReExport(node);
					if (r) reexports.push(r);
				}
				for (const node of localExportNodes) {
					reexports.push(...parseLocalReExports(node, locals));
				}
				store.setFileFact(ctx.filePath, "file.reexports", reexports);

				// Telemetry: log when a file has dynamic imports or re-exports so we can
				// measure coverage and validate the implementation across real projects.
				if (dynamicCount > 0 || reexports.length > 0) {
					logLatency({
						type: "call_graph_facts" as any,
						filePath: ctx.filePath,
						durationMs: 0,
						metadata: {
							moduleType,
							staticImports: imports.length - dynamicCount,
							dynamicImports: dynamicCount,
							reexports: reexports.length,
							starReexports: reexports.filter((r) => r.names.length === 0)
								.length,
						},
					});
				}
			},
			importFactProvider.id,
		);
		if (!parsed.parsed) setEmpty();
		else
			store.setFileFact(ctx.filePath, "file.importFactsCoverage", "complete");
	},
};
