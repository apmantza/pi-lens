/**
 * The module specifiers a JS/TS source text names, in source order, read from
 * an `@ast-grep/napi` parse: the one reader for "what does this file import"
 * where the text is already in hand.
 *
 * Callers: `DependencyChecker.extractImports` (the cycle recheck's relative
 * edges) and `importedModuleNames` (the LSP first-open reload, #5835). The
 * review graph's tree-sitter extraction (`extractForwardImports`) stays apart:
 * it resolves specifiers to files and needs a read.
 *
 * Read: the string source of an `import` or `export … from` statement and of
 * TypeScript's `import x = require("x")`; the string arguments of a call whose
 * callee is the `import` keyword (`import("x")`, also as a type) or the bare
 * identifier `require`, never a member such as `Array.from` or `obj.require`;
 * `/// <reference path="x" />` at the start of a comment; JSDoc
 * `@import … from "x"` in a `///` or `/**` comment. Text in a string,
 * template, regex, comment or JSX is never code, so it never hides or forges
 * an import.
 *
 * `undefined` means "could not tell", never "imports nothing": the language
 * registry names no JS/TS grammar for the path, the addon does not load or the
 * parse throws (recorded once per session), or the parse could not place an
 * `import`, `export` or `from` keyword (a half-typed import, or an unclosed
 * string, regex or call around one), read one as an identifier (a keyword
 * such as `const` or `class` left dangling before it) or split TypeScript's
 * `export import X = require("x")`. On the tracked tree that mark is never
 * set. One shape stays unmarked: a dangling `foo.` before an import reads it
 * as a member name, so the import hides until the line is repaired.
 */
import { recordDegradationOnce } from "./degradation-ledger.js";
import {
	loadAstGrepNapiSync,
	type NapiConfig,
	type SgNode,
} from "./deps/ast-grep-napi.js";
import { resolveLanguage } from "./language-registry.js";

type Grammar = "TypeScript" | "Tsx" | "JavaScript";

/**
 * The napi grammar for each registry grammar the reader parses; any other
 * (`vue`, `html`, `json`, ...) is `undefined`, so a path of another language
 * is "could not tell". The registry owns which extension is which language.
 */
const NAPI_GRAMMAR: Readonly<Record<string, Grammar>> = {
	typescript: "TypeScript",
	tsx: "Tsx",
	javascript: "JavaScript",
};

/** The two rule sets, by whether the grammar has TypeScript's node kinds. */
function rules(typescript: boolean): {
	specifiers: NapiConfig;
	unplaced: NapiConfig;
} {
	const sourceParents = typescript
		? ["import_statement", "export_statement", "import_require_clause"]
		: ["import_statement", "export_statement"];
	return {
		specifiers: {
			rule: {
				any: [
					{
						kind: "string",
						any: sourceParents.map((kind) => ({
							inside: { kind, field: "source" },
						})),
					},
					{
						kind: "string",
						inside: {
							kind: "arguments",
							inside: {
								kind: "call_expression",
								has: {
									field: "function",
									any: [
										{ kind: "import" },
										{ kind: "identifier", regex: "^require$" },
									],
								},
							},
						},
					},
					{ kind: "comment", regex: "^(?:///|/\\*\\*)" },
				],
			},
		},
		unplaced: {
			rule: {
				any: [
					{ kind: "ERROR", has: { regex: "^(?:import|export|from)$" } },
					// A keyword left dangling before an import (`const \nimport ...`)
					// recovers the import as an identifier outside any ERROR (#5898 r6).
					// `type_identifier` is not a JavaScript node kind.
					...["identifier", ...(typescript ? ["type_identifier"] : [])].map(
						(kind) => ({ kind, regex: "^(?:import|export)$" }),
					),
					...(typescript
						? [
								{
									kind: "import_alias",
									has: { kind: "identifier", regex: "^require$" },
								},
							]
						: []),
				],
			},
		},
	};
}

const TYPESCRIPT_RULES = rules(true);
const JAVASCRIPT_RULES = rules(false);

const REFERENCE_PATH = /^\/\/\/\s*<reference\s+path\s*=\s*["']([^"'\r\n]+)["']/;
const JSDOC_IMPORT = /@import\b[^"'@]*?\bfrom\s*["']([^"'\r\n]+)["']/g;

function grammarFor(filePath: string): Grammar | undefined {
	return NAPI_GRAMMAR[resolveLanguage(filePath)?.grammar ?? ""];
}

function recordParserUnavailable(): void {
	recordDegradationOnce({
		kind: "ast-grep-napi-unavailable",
		subject: "import-specifiers",
		reason:
			"native addon failed to load or its parse threw; every edited JS/TS file reports changed imports (madge rechecks) and no importer gets the first-open project reload",
	});
}

function addFromComment(found: Set<string>, text: string): void {
	const reference = REFERENCE_PATH.exec(text);
	if (reference?.[1]) found.add(reference[1]);
	for (const match of text.matchAll(JSDOC_IMPORT)) {
		if (match[1]) found.add(match[1]);
	}
}

/**
 * The distinct specifiers `content` names, in source order, parsed with the
 * grammar the language registry names for `filePath`; `undefined` when it
 * cannot tell.
 */
export function importSpecifiers(
	content: string,
	filePath: string,
): string[] | undefined {
	const grammar = grammarFor(filePath);
	if (!grammar) return undefined;
	const napi = loadAstGrepNapiSync();
	if (!napi) {
		recordParserUnavailable();
		return undefined;
	}
	const { specifiers, unplaced } =
		grammar === "JavaScript" ? JAVASCRIPT_RULES : TYPESCRIPT_RULES;
	let nodes: SgNode[];
	try {
		const root = napi.parse(napi.Lang[grammar], content).root();
		if (root.find(unplaced)) return undefined;
		nodes = root.findAll(specifiers);
	} catch {
		recordParserUnavailable();
		return undefined;
	}
	const found = new Set<string>();
	for (const node of nodes) {
		const text = node.text();
		if (node.kind() === "comment") addFromComment(found, text);
		else found.add(text.slice(1, -1));
	}
	return [...found];
}
