/**
 * #6541: a deleted Rust module that the crate still declares.
 *
 * Measured with rust-analyzer 1.99.1 and `cargo check`: with `live.rs` gone,
 * both report E0583 in the file that holds `mod live;`, right after the
 * watched-files event. Neither says anything in a file that has
 * `use crate::live::go`, on no event: not a `didChange`, not a `didSave` of
 * that file or of another one. rustc leaves out every error that follows from
 * the missing module, so an empty answer for any other file of the crate does
 * not say that the file compiles.
 *
 * The state ends when the module is back or nothing declares it: from then on
 * rustc reports a leftover `use` as any other error.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeMapKey } from "../path-utils.js";
import type { TreeSitterNode } from "../tree-sitter-post-filters.js";
import { withTreeSitterRoot } from "../tree-sitter-shared.js";

/** Files that may declare one module; past it the answer stays unconfirmed. */
const MAX_DECLARING_FILES = 64;

/** Whether a deleted path can be a Rust module: its file, or a folder. */
export function mayBeRustModule(filePath: string): boolean {
	const extension = path.extname(filePath).toLowerCase();
	return extension === ".rs" || extension === "";
}

/** The module a gone path held, and the folder its `mod` line sits beside. */
function moduleOf(gone: string): { name: string; dir: string } {
	const stem = path.basename(gone, path.extname(gone));
	const dir = path.dirname(gone);
	return stem === "mod"
		? { name: path.basename(dir), dir: path.dirname(dir) }
		: { name: stem, dir };
}

function isFile(filePath: string): boolean {
	return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * Whether an item of `scope` is `mod name;`, also inside an inline module. A
 * macro at item level that spells the name counts: `cfg_if!` can hold the
 * line, and its body is only tokens to the parser.
 */
function holdsModDeclaration(scope: TreeSitterNode, name: string): boolean {
	return (scope.children ?? []).some((node) => {
		if (node.type === "macro_invocation" || node.type === "ERROR")
			return node.text.includes(name);
		if (node.type === "expression_statement")
			return holdsModDeclaration(node, name);
		if (node.type !== "mod_item") return false;
		const body = node.childForFieldName?.("body");
		return body
			? holdsModDeclaration(body, name)
			: node.childForFieldName?.("name")?.text === name;
	});
}

/** Whether `file` declares `name` in another file; a doubt reads as yes. */
async function declaresModule(file: string, name: string): Promise<boolean> {
	let content: string;
	try {
		content = fs.readFileSync(file, "utf-8");
	} catch {
		return isFile(file);
	}
	if (!content.includes(name)) return false;
	const outcome = await withTreeSitterRoot(
		file,
		content,
		(root) => holdsModDeclaration(root, name),
		"missing-modules",
	);
	return outcome.parsed ? outcome.value : true;
}

/**
 * The first of `gone` that some file of its crate still declares and that no
 * file on disk provides, or `undefined`. `gone` is what the servers were told
 * was deleted. Reads only the files that can hold the `mod` line: the Rust
 * files beside the module, and the one that owns the folder.
 */
export async function findMissingRustModule(
	gone: Iterable<string>,
): Promise<string | undefined> {
	for (const filePath of gone) {
		const { name, dir } = moduleOf(filePath);
		if (
			isFile(path.join(dir, `${name}.rs`)) ||
			isFile(path.join(dir, name, "mod.rs"))
		)
			continue;
		let beside: string[];
		try {
			beside = fs.readdirSync(dir).filter((entry) => entry.endsWith(".rs"));
		} catch {
			// The folder is gone too: its own module is what is missing then.
			beside = [];
		}
		if (beside.length > MAX_DECLARING_FILES) return filePath;
		const files = [
			...beside.map((entry) => path.join(dir, entry)),
			`${dir}.rs`,
		].filter(isFile);
		for (const file of files)
			if (await declaresModule(file, name)) return filePath;
	}
	return undefined;
}

/** Whether `gone` is under `root`, both as `normalizeMapKey` spells them. */
export function goneUnder(gone: Iterable<string>, root: string): string[] {
	const prefix = `${normalizeMapKey(root)}/`;
	return [...gone].filter((key) => key.startsWith(prefix));
}
