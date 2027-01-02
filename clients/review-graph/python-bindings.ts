/**
 * #6814: whether a Python file can reach the one definition that shares a
 * referenced name. Reads only the graph's `imports` edges and what each binds;
 * every import statement in the file counts, conditional and local ones too.
 */
import type { PythonBinding } from "../tree-sitter-symbol-extractor.js";
import { pythonSysPathImports } from "./import-resolvers.js";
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
export function pythonBindingCheck(
	graph: Pick<ReviewGraph, "nodes" | "edges" | "fileNodes">,
) {
	let index: Map<string, Import[]> | undefined;
	const sysPathFile = pythonSysPathImports(graph.fileNodes);
	const importsOf = (file: string): Import[] => {
		if (!index) {
			index = new Map();
			for (const edge of graph.edges) {
				if (edge.kind !== "imports") continue;
				const list = index.get(edge.from) ?? [];
				index.set(edge.from, list);
				const node = graph.nodes.get(edge.to);
				const named = edge.metadata?.source;
				const source = typeof named === "string" ? named : "";
				const unresolved = !node?.filePath && edge.metadata?.binds;
				const to = (unresolved ? sysPathFile(source) : undefined) ?? edge.to;
				for (const bind of (edge.metadata?.binds as PythonBinding[]) ?? []) {
					const submodule =
						unresolved && bind.name
							? sysPathFile(`${source}.${bind.name}`)
							: undefined;
					if (submodule) {
						list.push({ to: submodule, bind: { local: bind.local } });
						list.push({ to, bind: { ...bind, hasModule: true } });
					} else list.push({ to, bind });
				}
				// An edge that binds nothing (`pkg` beside its only submodule)
				// is still an import path.
				list.push({ to, bind: { local: "" } });
			}
		}
		return index.get(file) ?? [];
	};
	// The import graph in numbers, and what each asked file reaches. One pass
	// of the graph only: an incremental update asks a new check.
	let numbers: Map<string, number> | undefined;
	const imported: number[][] = [];
	const reached = new Map<number, Uint8Array>();
	const reaches = (from: string, target: string): boolean => {
		if (!numbers) {
			numbers = new Map();
			const numberOf = (file: string): number => {
				let number = numbers!.get(file);
				if (number === undefined) {
					number = imported.push([]) - 1;
					numbers!.set(file, number);
				}
				return number;
			};
			importsOf(from);
			for (const [file, list] of index!) {
				const own = numberOf(file);
				imported[own] = [...new Set(list.map(({ to }) => numberOf(to)))];
			}
		}
		const start = numbers.get(from);
		const end = numbers.get(target);
		if (start === undefined || end === undefined) return from === target;
		let seen = reached.get(start);
		if (!seen) {
			seen = new Uint8Array(imported.length);
			seen[start] = 1;
			const queue = [start];
			for (const file of queue) {
				for (const to of imported[file] ?? []) {
					if (seen[to]) continue;
					seen[to] = 1;
					queue.push(to);
				}
			}
			reached.set(start, seen);
		}
		return seen[end] === 1;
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
			({ bind }) => !bind.hasModule && bind.local.split(".")[0] === root,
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
