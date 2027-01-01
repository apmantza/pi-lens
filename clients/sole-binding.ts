/**
 * #6867: the one owner of "this file has one binding for this name", for every
 * language whose bare name means the file's own top-level definition.
 *
 * It lists reads, never rebindings: an occurrence in any position not listed
 * here counts as a binding, so an unknown form keeps the file unproven.
 * Parameters, locals and methods of that name do so too.
 */
import type { Symbol } from "./symbol-types.js";
import type { TsNode } from "./tree-sitter-shared.js";

const words = (list: string) => new Set(list.trim().split(/\s+/));

/** Per language, each `parent` or `parent:field` that only reads a name. */
const READS: Record<string, Set<string>> = {
	jsts: words(`program call_expression:function new_expression:constructor
		required_parameter:value arguments return_statement variable_declarator:value array object
		assignment_expression:right assignment_pattern:right pair:value
		object_assignment_pattern:right binary_expression ternary_expression
		member_expression:object arrow_function:body export_specifier
		import_specifier:name type_query decorator jsx_expression
		jsx_self_closing_element`),
	python: words(`call:function argument_list keyword_argument attribute
		decorator return_statement assignment:right assignment:type pair
		binary_operator boolean_operator comparison_operator generic_type
		conditional_expression except_clause default_parameter:value
		typed_parameter:type function_definition:return_type`),
	go: words(`call_expression:function argument_list
		return_statement assignment_statement:right short_var_declaration:right
		var_spec:value binary_expression literal_element package_clause`),
	bash: words(`command_name command declaration_command simple_expansion
		variable_assignment case_item`),
};

/**
 * Judged by their own position: `(f) = x` binds, `(f)()` reads, and an
 * exported or decorated definition is still at the top of the file.
 */
const WRAPPERS = words(`parenthesized_expression as_expression expression_list
	list tuple type type_parameter lexical_declaration variable_declaration
	export_statement decorated_definition`);

/** Leaves that hold text or a member name. */
const NOT_A_NAME =
	words(`comment string_fragment string_content regex_pattern jsx_text
	property_identifier private_property_identifier field_identifier
	interpreted_string_literal raw_string_literal raw_string heredoc_body`);

function outOfWrappers(node: TsNode): TsNode {
	let at = node;
	while (WRAPPERS.has(at.parent?.type)) at = at.parent;
	return at;
}

function isRead(leaf: TsNode, name: string, reads: Set<string>): boolean {
	// `__all__ = ["f"]` and `run "f"` read; `globals()["f"] = g` binds.
	if (leaf.type === "string_content" && leaf.text === name)
		return /^(list|command)$/.test(leaf.parent.parent.type);
	if (NOT_A_NAME.has(leaf.type)) return true;
	const node = outOfWrappers(leaf);
	const { parent } = node;
	if (leaf.text !== name || !parent) return false;
	// Before the scan of the siblings, which a long list would repeat per entry.
	if (reads.has(parent.type)) return true;
	const at = parent.children.findIndex((c: TsNode) => c.id === node.id);
	const position = `${parent.type}:${parent.fieldNameForChild(at)}`;
	// `import { f }` binds `f`; `import { f as g }` binds only `g`.
	if (
		position === "import_specifier:name" &&
		!parent.childForFieldName("alias")
	)
		return false;
	return reads.has(position);
}

/**
 * Marks each top-level definition that is the only binding of its name in the
 * file. One pass over the words of `content`; only a word that names a
 * definition costs a tree lookup. A tree with a syntax error proves nothing.
 */
export function markSoleBindings(
	root: TsNode,
	content: string,
	languageId: string,
	definitions: Pick<Symbol, "name" | "line" | "soleBinding">[],
): void {
	const reads = READS[languageId];
	if (!reads || definitions.length === 0 || root.hasError) return;
	const bound = new Map(definitions.map((def) => [def.name, [] as TsNode[]]));
	// A shell word also holds `-`, `.`, `/` and `:`.
	const word =
		languageId === "bash"
			? /[^\s;&|()<>"'`$={}#\\[\]]+/g
			: /[\p{ID_Continue}$]+/gu;
	for (const { 0: name, index } of content.matchAll(word)) {
		const found = bound.get(name);
		if (!found || found.length > 1) continue;
		const leaf = root.descendantForIndex(index, index + name.length);
		if (!isRead(leaf, name, reads)) found.push(leaf);
	}
	// These bind names they do not spell. A shell function may source its file
	// at any later call, so there the order proves nothing.
	const unspelled = root
		.descendantsOfType(["wildcard_import", "command_name"])
		.filter((node: TsNode) => /^(\*|source|\.)$/.test(node.text))
		.at(-1);
	const lastRow =
		languageId === "bash" && unspelled
			? Infinity
			: unspelled?.startPosition.row;
	for (const def of definitions) {
		const [only, other] = bound.get(def.name) ?? [];
		const declared = only?.parent;
		if (!declared || other || lastRow >= def.line) continue;
		if (outOfWrappers(declared).parent?.id !== root.id) continue;
		// `const f = () => {}` is defined where its value starts.
		const at = declared.childForFieldName("value") ?? declared;
		if (at.startPosition.row + 1 === def.line) def.soleBinding = true;
	}
}
