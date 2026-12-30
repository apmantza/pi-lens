/**
 * #6706: the script of a single-file component (`.vue`) as JS/TS.
 *
 * The one reader: every `<script>` body stays where it is and every other
 * character becomes a space, so lines and columns match the file on disk and
 * the JS/TS fact extractors read it like a `.ts` file. Two script blocks land
 * in one module. The tree-sitter HTML grammar finds the blocks; it skips a
 * script written inside a comment, and reads `.svelte` the same way.
 */
import * as path from "node:path";
import {
	childrenOfType,
	firstChildOfType,
	getSharedTreeSitterClient,
	type TsNode,
	walk,
} from "./tree-sitter-shared.js";

export interface SfcScript {
	/** The file with everything but the script bodies blanked. */
	text: string;
	/** A path whose extension names the grammar `text` is written in. */
	parsePath: string;
}

/**
 * Whether the graph reads this file's scripts. `.svelte` stays out although the
 * reader handles it: svelte-language-server learns of a changed `.ts` file only
 * from `workspace/didChangeWatchedFiles`, which pi-lens sends to the servers of
 * the changed file's own extension, so an importer edge would make the cascade
 * read a broken importer as clean.
 */
export function isSfcFile(filePath: string): boolean {
	return path.extname(filePath).toLowerCase() === ".vue";
}

/** The `lang` attribute of a script start tag, unquoted. */
function scriptLang(element: TsNode): string | undefined {
	const tag = firstChildOfType(element, "start_tag");
	for (const attribute of tag ? childrenOfType(tag, "attribute") : []) {
		if (firstChildOfType(attribute, "attribute_name")?.text !== "lang")
			continue;
		let value: string | undefined;
		walk(attribute, (node) => {
			if (node.type === "attribute_value") value = node.text;
		});
		return value;
	}
	return undefined;
}

/** `undefined` when the file could not be parsed: not the same as no script. */
export async function readSfcScript(
	filePath: string,
	content: string,
): Promise<SfcScript | undefined> {
	const client = getSharedTreeSitterClient();
	if (!client || !(await client.init())) return undefined;
	const parsed = await client.withParsedTree(
		filePath,
		"html",
		content,
		(tree) => {
			const blank = content.replace(/[^\n]/g, " ");
			let text = "";
			let copied = 0;
			let jsx = false;
			walk(tree.rootNode as TsNode, (node) => {
				if (node.type !== "script_element") return;
				const body = firstChildOfType(node, "raw_text");
				if (!body) return;
				const lang = scriptLang(node);
				jsx ||= lang === "tsx" || lang === "jsx";
				// `;` in place of the closing tag's `<` keeps two blocks apart.
				const end = body.startIndex + body.text.length;
				text += blank.slice(copied, body.startIndex) + body.text;
				copied = end;
				if (content[end] === "<") {
					text += ";";
					copied++;
				}
			});
			return { text: text + blank.slice(copied), jsx };
		},
		"sfc-script",
	);
	if (!parsed.parsed) return undefined;
	return {
		text: parsed.value.text,
		parsePath: `${filePath}${parsed.value.jsx ? ".tsx" : ".ts"}`,
	};
}
