/**
 * Symbol types for pi-lens
 * Shared between SymbolService and runners
 */

export type SymbolKind =
	| "function"
	| "class"
	| "variable"
	| "interface"
	| "type"
	| "method"
	| "property";

export interface Symbol {
	id: string; // filePath:name:kind (unique identifier)
	name: string;
	kind: SymbolKind;
	filePath: string;
	line: number;
	/** 1-based last line of the definition (inclusive). Drives module-report
	 * read ranges and the read-guard's `enclosingSymbol` coverage. */
	endLine?: number;
	column: number;
	/**
	 * 1-based position of the symbol's identifier, when the extractor captured
	 * it. `line`/`column` are the declaration start (`pub`, `async`, a leading
	 * annotation), where an LSP `references` request can answer empty (#5559);
	 * use `nameLine ?? line` / `nameColumn ?? column` for an LSP position.
	 */
	nameLine?: number;
	nameColumn?: number;
	signature?: string; // For functions: "(a: T, b: U) => R"
	/**
	 * true: exported; false: the language's export rule decided it is not;
	 * undefined: no rule for this language can decide (#5599), which a reader
	 * must not take for false. Mirrors `ReviewGraphNode.exported`, already
	 * optional.
	 */
	isExported?: boolean;
	/**
	 * Access visibility when the language exposes a REAL, detectable modifier
	 * (TS/JS `private`/`protected`/`#`). Undefined = public or not applicable —
	 * never faked for convention-only languages (Python `_name`, Go casing).
	 * module-report routes private/protected members of an exported class to
	 * `internal` rather than the public `api` (#258).
	 */
	visibility?: "private" | "protected";
	/**
	 * True when the symbol is declared inside a function/block body (a
	 * function-local), as opposed to a module-level declaration or a class
	 * member. module-report drops locals from its outline (#259); the review
	 * graph keeps the full symbol set regardless, so its edges are unaffected.
	 */
	local?: boolean;
	/** #6867: a Rust function written directly in its file, not in a block. */
	fileLevel?: true;
	/** #6867: see `markSoleBindings`. */
	soleBinding?: true;
	/**
	 * First-sentence summary of the symbol's documentation: an attached doc
	 * comment (JSDoc, `///`, `#`), or for a Python def/class its docstring
	 * (#4948). A docstring lives inside the body, so it sets `doc` WITHOUT
	 * `docStartLine`.
	 */
	doc?: string;
	/**
	 * 1-based start line of the attached doc-comment block that `doc` was
	 * summarized from (same attachment computation — position-based, blank-line-
	 * gap aware). Undefined when no doc comment is attached, and ALSO undefined
	 * when `doc` came from a Python docstring: a start line inside the body would
	 * cut the signature off a body read, so a reader must use
	 * `docStartLine ?? line`. Lets a body reader (readSymbol) extend its returned
	 * range to include the comment (#523) without re-deriving attachment.
	 */
	docStartLine?: number;
	/**
	 * Decorators / attributes / annotations attached to the declaration, in source
	 * order (e.g. `@app.get("/x")`, `#[tokio::main]`, `@Override`). Tells an agent
	 * a symbol's ROLE (route/test/fixture/entrypoint) without reading its body.
	 * Language-uniform over the tree-sitter declaration node; omitted when none.
	 */
	decorators?: string[];
	/**
	 * True when the declaration is an async/suspend function or method — a
	 * concurrency boundary where await points and lifecycle bugs live. Detected
	 * structurally (an `async` keyword node, or `async`/`suspend` in a modifiers
	 * container); conservative, so it's false-negative-safe for grammars that
	 * spell it differently. Omitted when false.
	 */
	isAsync?: boolean;
}

type CallGraphEvidenceKind = "calls" | "references";
type SymbolReferenceKind = "call" | "type" | "unknown";
export type SymbolResolution =
	| "exact"
	| "import"
	| "receiver-type"
	| "name-only"
	| "unresolved";

export interface SymbolRef {
	/** Legacy name-based reference id; normalized graph refs also carry targetId. */
	symbolId: string;
	/** Reference name as extracted, avoiding delimiter-based id parsing. */
	symbolName?: string;
	filePath: string;
	line: number;
	column: number;
	context?: string; // Surrounding line for context
	/**
	 * Python, Rust and C# member calls (#6814, #6867): the name before `.name`
	 * that may bind it, or `""` for any other expression. Absent for a bare name.
	 */
	receiver?: string;
	/** Rust only (#6867): the path a `use` binds this bare call to. */
	boundPath?: string;
	/** Evidence source in the review graph. Undefined means legacy call-graph input. */
	evidenceKind?: CallGraphEvidenceKind;
	/** Whether a references edge is call-like, type-only, or unsupported. */
	referenceKind?: SymbolReferenceKind;
	/** Canonical review-graph target node id, when the graph supplied one. */
	targetId?: string;
	/** Canonical caller symbol node id for a symbol-originated calls edge. */
	callerSymbolId?: string;
	resolution?: SymbolResolution;
	/** Target metadata copied from the graph node; never inferred from targetId text. */
	targetName?: string;
	targetKind?: string;
	targetFilePath?: string;
	targetLine?: number;
	targetColumn?: number;
}
