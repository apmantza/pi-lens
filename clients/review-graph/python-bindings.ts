/**
 * #6814: whether a Python file can reach the one definition that shares a
 * referenced name. Reads only the graph's `imports` edges and what each binds;
 * every import statement in the file counts, conditional and local ones too.
 */
import type { PythonBinding } from "../tree-sitter-symbol-extractor.js";
import type { ReviewGraph } from "./types.js";

interface Import {
	/** The imported file's node id, or the placeholder of an unresolved one. */
	to: string;
	bind: PythonBinding;
}

/**
 * The check over one pass of the graph. `receiver` is absent for a bare name,
 * the dotted name before `.name`, or `""` for any other expression.
 */
export function pythonBindingCheck(graph: ReviewGraph) {
	let index: Map<string, Import[]> | undefined;
	let modules: [module: string, fileNodeId: string][] | undefined;
	/**
	 * The one project file whose path ends in the dotted `source`: a project
	 * that puts a subfolder on `sys.path` imports from it, which the resolver
	 * does not follow. Two such files, or none, leave the import unresolved.
	 */
	const fileNamed = (source: string): string | undefined => {
		modules ??= [...graph.fileNodes]
			.filter(([file]) => file.endsWith(".py"))
			.map(([file, id]) => {
				const stem = file.slice(0, -".py".length);
				const module = stem.endsWith("/__init__")
					? stem.slice(0, -"/__init__".length)
					: stem;
				return [`/${module}`, id] as [string, string];
			});
		const tail = `/${source.split(".").join("/")}`;
		const found = modules.filter(([module]) => module.endsWith(tail));
		return found.length === 1 && !source.startsWith(".")
			? found[0]?.[1]
			: undefined;
	};
	const importsOf = (file: string): Import[] => {
		if (!index) {
			index = new Map();
			for (const edge of graph.edges) {
				if (edge.kind !== "imports") continue;
				const list = index.get(edge.from) ?? [];
				index.set(edge.from, list);
				const node = graph.nodes.get(edge.to);
				const source = String(edge.metadata?.source ?? "");
				const unresolved = !node?.filePath && edge.metadata?.binds;
				const to = (unresolved ? fileNamed(source) : undefined) ?? edge.to;
				for (const bind of (edge.metadata?.binds as PythonBinding[]) ?? []) {
					const submodule =
						unresolved && bind.name
							? fileNamed(`${source}.${bind.name}`)
							: undefined;
					list.push(
						submodule
							? { to: submodule, bind: { local: bind.local } }
							: { to, bind },
					);
				}
				// An edge that binds nothing (`pkg` beside its only submodule)
				// is still an import path.
				list.push({ to, bind: { local: "" } });
			}
		}
		return index.get(file) ?? [];
	};
	const reaches = (from: string, target: string): boolean => {
		const seen = new Set([from]);
		for (const file of seen) {
			for (const { to } of importsOf(file)) seen.add(to);
		}
		return seen.has(target);
	};
	/** `name`, as `file` spells it, is defined in or passed on from `target`. */
	const names = (
		file: string,
		name: string,
		target: string,
		seen = new Set<string>(),
	): boolean => {
		if (file === target) return true;
		const key = `${file}\0${name}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return importsOf(file).some(({ to, bind }) => {
			if (bind.local === "*") return names(to, name, target, seen);
			return (
				bind.name !== undefined &&
				bind.local === name &&
				names(to, bind.name, target, seen)
			);
		});
	};
	return (
		from: string,
		name: string,
		receiver: string | undefined,
		target: string,
	): boolean => {
		if (receiver === undefined) return names(from, name, target);
		const root = receiver.split(".")[0];
		const bound = importsOf(from).filter(
			({ bind }) => bind.local.split(".")[0] === root,
		);
		// A receiver no import binds: an object of unknown class (`self.x`
		// too), so only an import path to the definition can carry it.
		if (!root || bound.length === 0) return reaches(from, target);
		return bound.some(({ to, bind }) => {
			if (receiver !== bind.local && !receiver.startsWith(`${bind.local}.`)) {
				return false;
			}
			// An imported module answers for its own names; a deeper attribute
			// or an imported value can be of a class its module imports.
			return bind.name === undefined && receiver === bind.local
				? names(to, name, target)
				: reaches(to, target);
		});
	};
}
