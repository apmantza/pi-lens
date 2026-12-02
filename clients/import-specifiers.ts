/**
 * The module specifiers a TS/JS source text names, in source order: the one
 * scanner for "what does this file import" where the answer must come from a
 * string in hand, without a parse or a file read.
 *
 * Callers: `DependencyChecker.extractImports` (the cycle recheck's relative
 * edges) and `importedModuleNames` (the LSP first-open reload, #5835). The
 * review graph's tree-sitter extraction (`extractForwardImports`) stays apart:
 * it resolves specifiers to files and needs a grammar and a read.
 *
 * Forms: `from "x"` (static import, re-export), `import "x"`, `import("x")`,
 * `require("x")`, JSDoc `@import { T } from "x"` (its `from`), and
 * `/// <reference path="x" />`. Linear time: no nested quantifiers. A
 * specifier hidden behind a comment between its keyword and its quote, or
 * built from a template literal, is not seen (the LSP caller falls back to the
 * publication reload).
 */
const IMPORT_SPECIFIER =
	/\b(?:from|import|require)\s*(?:\(\s*)?['"]([^'"\r\n]+)['"]|\/\/\/\s*<reference\s+path\s*=\s*['"]([^'"\r\n]+)['"]/g;

/** The distinct specifiers `content` names, in source order. */
export function importSpecifiers(content: string): string[] {
	const found = new Set<string>();
	for (const match of content.matchAll(IMPORT_SPECIFIER)) {
		const specifier = match[1] ?? match[2];
		if (specifier) found.add(specifier);
	}
	return [...found];
}
