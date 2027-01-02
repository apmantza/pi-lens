/**
 * #6867: the one owner of "which definition does this referring file mean by
 * this name". What a file's text says comes from `sole-binding.ts` and the
 * extractor; here it is matched against the project's definitions.
 */
import { pythonBindingCheck } from "./python-bindings.js";
import type { ReviewGraph, ReviewGraphEdge, ReviewGraphNode } from "./types.js";

/** The one definition an unplaced reference means, or nothing. */
export type NameBinding = (
	edge: ReviewGraphEdge,
	name: string,
	candidates: string[],
) => { to: string; resolution: "import" | "exact" } | undefined;

export function nameBinding(
	graph: Pick<ReviewGraph, "nodes" | "edges" | "fileNodes">,
): NameBinding {
	const pythonReaches = pythonBindingCheck(graph);
	const node = (id: string): ReviewGraphNode => graph.nodes.get(id)!;
	let classes: Map<string, number> | undefined;
	const oneClass = (name: string): boolean => {
		if (!classes) {
			classes = new Map();
			for (const { symbolKind, symbolName = "" } of graph.nodes.values()) {
				if (symbolKind !== "class") continue;
				classes.set(symbolName, (classes.get(symbolName) ?? 0) + 1);
			}
		}
		return classes.get(name) === 1;
	};
	// `crate::a::b::name` is a top-level item of `src/a/b.rs` or `a/b/mod.rs`,
	// in the crate whose root holds the referring file.
	const rustFiles = (from: string, path: string, name: string): string[] => {
		const [head, ...modules] = path.split("::");
		if (head !== "crate" || modules.pop() !== name) return [];
		// `lastIndexOf` reads a negative start as 0, so a hit at 0 is the last.
		for (
			let at = from.lastIndexOf("/src/");
			at >= 0;
			at = at > 0 ? from.lastIndexOf("/src/", at - 1) : -1
		) {
			const src = `${from.slice(0, at)}/src`;
			const roots = [`${src}/lib.rs`, `${src}/main.rs`];
			if (roots.some((root) => graph.fileNodes.has(root))) {
				if (from.startsWith(`${src}/bin/`)) return [];
				const base = [src, ...modules].join("/");
				return modules.length ? [`${base}.rs`, `${base}/mod.rs`] : roots;
			}
		}
		return [];
	};
	/** The candidates the referring file's own words leave. */
	const meant = (
		edge: ReviewGraphEdge,
		name: string,
		candidates: string[],
	): string[] => {
		const from = node(edge.from).filePath;
		const path = edge.metadata?.boundPath as string | undefined;
		if (path && from) {
			const files = rustFiles(from, path, name);
			return candidates.filter((id) => {
				const { filePath, metadata } = node(id);
				return metadata?.fileLevel && files.includes(filePath!);
			});
		}
		const receiver = edge.metadata?.receiver as string | undefined;
		if (node(edge.from).language === "csharp" && receiver) {
			if (!oneClass(receiver)) return [];
			return candidates.filter(
				(id) => node(id).qualifiedName === `${receiver}.${name}`,
			);
		}
		// A bare call is answered by its own file's definition. No listed
		// language emits a type reference, so no receiver means bare.
		if (receiver !== undefined) return [];
		return candidates.filter(
			(id) => node(id).filePath === from && node(id).metadata?.soleBinding,
		);
	};
	return (edge, name, candidates) => {
		// A member of a module loaded by a computed name: nothing says which.
		if (edge.metadata?.computedImport) return undefined;
		// refs #655 phase 2 ("import" tier): the calling file's own imports named
		// exactly which in-project file this bare callee comes from (see
		// `addJsTsFile`'s `importHintFile`). Narrow to that file BEFORE the
		// graph-wide uniqueness check.
		const hint = edge.metadata?.importHintFile as string | undefined;
		if (hint) {
			const scoped = candidates.filter((id) => node(id).filePath === hint);
			if (scoped.length === 1) {
				return { to: scoped[0]!, resolution: "import" };
			}
		}
		let answers = candidates;
		if (candidates.length > 1) {
			const own = meant(edge, name, candidates);
			if (own.length === 1) answers = own;
		}
		const [only, other] = answers;
		if (!only || other) return undefined;
		// #6814: in Python a lone same-named definition proves nothing by itself;
		// the file must be able to reach it. Other languages keep name uniqueness.
		const file = node(only).filePath;
		const unproven =
			node(edge.from).language === "python" &&
			file &&
			!pythonReaches(
				edge.from,
				name,
				edge.metadata?.receiver as string | undefined,
				`file:${file}`,
			);
		return unproven ? undefined : { to: only, resolution: "exact" };
	};
}
