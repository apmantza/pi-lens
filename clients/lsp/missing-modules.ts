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
import { normalizeEphemeralMapKey, normalizeMapKey } from "../path-utils.js";
import type { TreeSitterNode } from "../tree-sitter-post-filters.js";
import { withTreeSitterRoot } from "../tree-sitter-shared.js";

/** Files that may declare one module; past it the answer stays unconfirmed. */
const MAX_DECLARING_FILES = 64;

/** The module a gone path held, and the folder its `mod` line sits beside. */
function moduleOf(gone: string): { name: string; dir: string } {
	const stem = path.parse(gone).name;
	const dir = path.dirname(gone);
	// A deleted `Mod.rs` keeps its capital on Windows (#6629).
	return normalizeEphemeralMapKey(stem) === "mod"
		? { name: path.basename(dir), dir: path.dirname(dir) }
		: { name: stem, dir };
}

function isFile(filePath: string): boolean {
	return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
}

/** What one search looks for: the gone path, and the name its module has. */
interface GoneModule {
	key: string;
	name: string;
}

/**
 * Whether `text` may spell the module's name, compared as path keys fold it.
 * On Windows a file deleted before pi-lens resolved it has a lowercased key,
 * and `mod Live;` still declares it (#6629).
 */
function spells(text: string, name: string): boolean {
	return normalizeEphemeralMapKey(text).includes(
		normalizeEphemeralMapKey(name),
	);
}

/** The text of a `#[path = "..."]` value, or `undefined` for another one. */
function pathAttribute(item: TreeSitterNode): string | undefined {
	const attribute = item.children?.find((node) => node.type === "attribute");
	const parts = attribute?.children ?? [];
	if (parts[0]?.text !== "path") return undefined;
	const literal = parts.at(-1)?.text ?? "";
	return literal.slice(literal.indexOf('"') + 1, literal.lastIndexOf('"'));
}

/** Whether these files provide one module, and the gone path was one of them. */
function lostIts(targets: readonly string[], gone: GoneModule): boolean {
	return (
		targets.some((target) => {
			const key = normalizeMapKey(target);
			return key === gone.key || key.startsWith(`${gone.key}/`);
		}) && !targets.some(isFile)
	);
}

/**
 * Whether an item of `scope` is a `mod name;` whose file was the gone path. An
 * inline module moves the folder its items are looked up in (`dirs`), and a
 * `#[path]` names the file, beside the source file at the top level (`beside`).
 * What the parser sees as tokens only, a macro at item level (`cfg_if!`) or a
 * `cfg_attr`, counts when it spells the name.
 */
function holdsModDeclaration(
	scope: TreeSitterNode,
	gone: GoneModule,
	dirs: readonly string[],
	beside: readonly string[],
): boolean {
	let named: string | undefined;
	for (const node of scope.children ?? []) {
		if (node.type === "macro_invocation" || node.type === "ERROR") {
			if (spells(node.text, gone.name)) return true;
		} else if (node.type === "expression_statement") {
			if (holdsModDeclaration(node, gone, dirs, beside)) return true;
		} else if (node.type === "attribute_item") {
			named = pathAttribute(node) ?? named;
			if (node.text.includes("cfg_attr") && spells(node.text, gone.name))
				return true;
		} else if (node.type === "mod_item") {
			const file = named;
			named = undefined;
			const name = node.childForFieldName?.("name")?.text ?? "";
			const body = node.childForFieldName?.("body");
			const places =
				file === undefined
					? dirs.map((dir) => path.join(dir, name))
					: beside.map((dir) => path.resolve(dir, file));
			if (body) {
				if (holdsModDeclaration(body, gone, places, places)) return true;
			} else if (
				places.some((place) =>
					lostIts(
						file === undefined
							? [`${place}.rs`, path.join(place, "mod.rs")]
							: [place],
						gone,
					),
				)
			)
				return true;
		} else if (!node.type.endsWith("comment")) named = undefined;
	}
	return false;
}

/** Whether `file` declares the gone module; a doubt reads as yes. */
async function declaresModule(
	file: string,
	gone: GoneModule,
): Promise<boolean> {
	const content = fs.readFileSync(file, "utf-8");
	const { dir, name: stem } = path.parse(file);
	const folder = path.join(dir, stem);
	// The file that owns a gone folder need not spell the folder's name.
	if (!spells(content, gone.name) && normalizeMapKey(folder) !== gone.key)
		return false;
	// Any other file may be a crate root of its own (`src/bin/tool.rs`).
	const dirs = ["mod", "lib", "main"].includes(stem) ? [dir] : [dir, folder];
	const outcome = await withTreeSitterRoot(
		file,
		content,
		(root) => holdsModDeclaration(root, gone, dirs, [dir]),
		"missing-modules",
	);
	return outcome.parsed ? outcome.value : true;
}

/**
 * The first of `gone` that some file of its crate still declares and that no
 * file on disk provides, or `undefined`. `gone` is what the servers were told
 * was deleted. Reads only the files that can hold the `mod` line: the Rust
 * files beside the module, and those that own a folder it is in.
 */
export async function findMissingRustModule(
	gone: Iterable<string>,
): Promise<string | undefined> {
	for (const filePath of gone) {
		try {
			if (await stillDeclared(filePath)) return filePath;
		} catch {
			// A file that cannot be read may hold the line: a doubt, so declared.
			return filePath;
		}
	}
	return undefined;
}

async function stillDeclared(filePath: string): Promise<boolean> {
	if (isFile(filePath)) return false;
	const { name, dir } = moduleOf(filePath);
	const gone = { key: normalizeMapKey(filePath), name };
	// With the folder gone too, a file above it may still declare the module.
	const beside = fs.existsSync(dir)
		? fs.readdirSync(dir).filter((entry) => entry.endsWith(".rs"))
		: [];
	if (beside.length > MAX_DECLARING_FILES) return true;
	const files = beside.map((entry) => path.join(dir, entry));
	for (const folder of foldersOfCrate(dir)) {
		files.push(`${folder}.rs`);
		if (folder !== dir)
			for (const owner of ["mod.rs", "lib.rs", "main.rs"])
				files.push(path.join(folder, owner));
	}
	for (const file of files)
		if (isFile(file) && (await declaresModule(file, gone))) return true;
	return false;
}

/** `dir` and the folders above it, up to the one that holds the manifest. */
function foldersOfCrate(dir: string): string[] {
	const parent = path.dirname(dir);
	return parent === dir || isFile(path.join(dir, "Cargo.toml"))
		? [dir]
		: [dir, ...foldersOfCrate(parent)];
}

/** Whether `gone` is under `root`, both as `normalizeMapKey` spells them. */
export function goneUnder(gone: Iterable<string>, root: string): string[] {
	const prefix = `${normalizeMapKey(root)}/`;
	return [...gone].filter((key) => key.startsWith(prefix));
}
