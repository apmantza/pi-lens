/**
 * The finding key detector (#6085): finds a function that turns a finding into
 * a string outside `clients/finding-identity.ts`. It is the matcher of the
 * `finding-key` row of the kernel registry (`tests/support/kernel-registry.ts`,
 * #6001); its state table is `tests/support/finding-key-scan.test.ts`.
 *
 * Question: which production functions decide "is this the same finding" with
 * a key of their own? Five of them did on 2026-12-09 (`findingKey`,
 * `diagnosticDedupKey`, `laneKey`, `cascadeErrorKey`, and two more that wrap
 * the kernel), and 15 fix PRs on the mechanism followed in three months.
 *
 * The rule is derived from the shape of a key, not from a list of names
 * (AGENTS.md shape 69): a gate that lists `*Key` and `*Identity` passes the
 * next spelling. A function is a site when BOTH hold:
 *
 * - it takes a finding: its signature (the parameters, and a variable's type
 *   annotation) names a type ending in `Diagnostic` or `Finding` (plural
 *   too), or spells at least two of the fields a finding is told apart by
 *   (`rule`, `message`, `tool`, `line`, `column`, `col`, `filePath`, `id`,
 *   `code`) in one inline `{ ... }` type, as the kernel's own
 *   `findingIdentity` does;
 * - it returns a string: its return type is declared `string` (alone, or with
 *   `undefined` or `null`), or it declares none and its body builds one (a
 *   template literal, `.join(`, or `JSON.stringify(`) from at least two of
 *   those fields.
 *
 * A renderer that prints a finding as a line also fits and is pinned with its
 * reason in the registry row: telling a key from a line is the one human
 * judgement, made once per site. Parsing is on comment-and-string-blanked
 * source (`stripSource`), so a comment quoting a key is not one.
 *
 * Named misses, accepted floor: an anonymous callback that builds a key
 * inline (a `.map` arrow returning a template of two fields), and a function
 * whose parameter has no type at all (an untyped one is read from a context
 * the matcher does not have). An inline key is one set or map's own, not a
 * named seam a second caller can reuse, which is the drift the row exists to
 * stop. Generic bounds (`T extends { rule?: string; message: string }`) are in
 * the signature and are read.
 */

import { stripSource } from "./sweep-kit.js";

export interface FindingKeySite {
	/** 1-based line of the function's name. */
	readonly line: number;
	/** What matched, for a legible failure. */
	readonly form: string;
}

/** A type ending in `Diagnostic` or `Finding`, singular or plural. */
const FINDING_TYPE = /\b\w*(?:Diagnostic|Finding)s?\b/;
/** The fields a finding is told apart by, spelled as members of a type. */
const FIELD_DECLARED =
	/\b(rule|message|tool|line|column|col|filePath|id|code)\s*\??\s*:/g;
/** The same fields, read off a value. */
const FIELD_READ =
	/\.\s*(rule|message|tool|line|column|col|filePath|id|code)\b/g;
const STRING_RETURN = /^string(?:\s*\|\s*(?:undefined|null))?$/;
/** Statement keywords that open a parenthesis and are never a method name. */
const NOT_A_METHOD = new Set([
	"if",
	"for",
	"while",
	"switch",
	"catch",
	"with",
	"return",
	"typeof",
	"await",
	"new",
	"super",
	"import",
	"function",
	"case",
	"throw",
	"void",
	"delete",
	"yield",
	"else",
	"do",
	"in",
	"of",
]);

const FUNCTION_DECLARATION =
	/\bfunction\b\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^()]*>)?\s*\(/g;
const VARIABLE_FUNCTION =
	/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(:(?:[^=;]|=>)*)?=\s*(?:async\s+)?(?:function\b\s*\*?\s*[\w$]*\s*)?(?:<[^()]*>)?\s*\(/g;
const METHOD =
	/^[ \t]*(?:(?:public|private|protected|static|readonly|async|override|abstract|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^()]*>)?\s*\(/gm;

/** The index of the bracket that closes the one at `open`, or -1. */
function closing(code: string, open: number): number {
	const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
	const opener = code[open] as string;
	const closer = pairs[opener] as string;
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		const ch = code[i];
		if (ch === opener) depth += 1;
		else if (ch === closer && --depth === 0) return i;
	}
	return -1;
}

/** The end of an arrow's expression body that starts at `from`. */
function expressionEnd(code: string, from: number): number {
	let depth = 0;
	for (let i = from; i < code.length; i++) {
		const ch = code[i];
		if (ch === "(" || ch === "[" || ch === "{") depth += 1;
		else if (ch === ")" || ch === "]" || ch === "}") {
			if (--depth < 0) return i;
		} else if ((ch === ";" || ch === ",") && depth === 0) return i;
	}
	return code.length;
}

function distinct(re: RegExp, text: string): number {
	return new Set([...text.matchAll(re)].map((m) => m[1])).size;
}

/**
 * The most finding fields one inline type spells: a `{ ... }` group in the
 * signature, so a parameter that merely shares a field's name (`line`, `rule`)
 * is not a finding.
 */
function fieldsOfInlineTypes(signature: string): number {
	let most = 0;
	for (
		let i = signature.indexOf("{");
		i >= 0;
		i = signature.indexOf("{", i + 1)
	) {
		const end = closing(signature, i);
		if (end < 0) break;
		most = Math.max(most, distinct(FIELD_DECLARED, signature.slice(i, end)));
	}
	return most;
}

const takesAFinding = (signature: string): boolean =>
	FINDING_TYPE.test(signature) || fieldsOfInlineTypes(signature) >= 2;

/** Every function in one TypeScript source that takes a finding and returns a string. */
export function scanFindingKeySites(source: string): FindingKeySite[] {
	const code = stripSource(source, { strings: "blank" });
	const lineAt = (index: number) => code.slice(0, index).split("\n").length;
	const sites = new Map<number, FindingKeySite>();

	const consider = (
		name: string,
		nameIndex: number,
		open: number,
		annotation: string,
		kind: string,
	): void => {
		if (code[open] !== "(") return;
		const close = closing(code, open);
		if (close < 0) return;
		// From the name through the parameters: a generic bound and a variable's
		// own type annotation are part of what the function takes.
		const signature = code.slice(nameIndex, close + 1);
		if (!takesAFinding(signature)) return;
		let at = close + 1;
		const skip = () => {
			while (at < code.length && /\s/.test(code[at] as string)) at += 1;
		};
		skip();
		let declared: string | undefined;
		if (code[at] === ":") {
			const stop = /=>|\{/.exec(code.slice(at + 1));
			if (stop === null) return;
			declared = code.slice(at + 1, at + 1 + stop.index).trim();
			at += 1 + stop.index;
		}
		// A variable annotated `(d: Diagnostic) => string` declares its return there.
		declared ??= /=>\s*([^=]+?)\s*$/.exec(annotation)?.[1];
		let bodyStart: number;
		let bodyEnd: number;
		if (code.startsWith("=>", at)) {
			at += 2;
			skip();
			bodyStart = at;
			bodyEnd =
				code[at] === "{" ? closing(code, at) + 1 : expressionEnd(code, at);
		} else if (code[at] === "{") {
			bodyStart = at;
			bodyEnd = closing(code, at) + 1;
		} else return;
		const body = code.slice(bodyStart, Math.max(bodyEnd, bodyStart));
		const buildsAString =
			body.includes("`") ||
			body.includes(".join(") ||
			body.includes("JSON.stringify(");
		const returnsString =
			declared === undefined
				? buildsAString && distinct(FIELD_READ, body) >= 2
				: STRING_RETURN.test(declared);
		if (!returnsString) return;
		const line = lineAt(nameIndex);
		if (!sites.has(line))
			sites.set(line, {
				line,
				form: `${kind} ${name}${declared === undefined ? " (inferred string)" : ""}`,
			});
	};

	for (const m of code.matchAll(FUNCTION_DECLARATION)) {
		const open = (m.index ?? 0) + m[0].length - 1;
		consider(m[1] as string, m.index ?? 0, open, "", "function");
	}
	for (const m of code.matchAll(VARIABLE_FUNCTION)) {
		const open = (m.index ?? 0) + m[0].length - 1;
		consider(m[1] as string, m.index ?? 0, open, m[2] ?? "", "const");
	}
	for (const m of code.matchAll(METHOD)) {
		const name = m[1] as string;
		if (NOT_A_METHOD.has(name)) continue;
		const open = (m.index ?? 0) + m[0].length - 1;
		const close = closing(code, open);
		const after = close < 0 ? "" : code.slice(close + 1).trimStart();
		// A call ends in `;`, `,` or the next token; a method is followed by its
		// body or its return type.
		if (!after.startsWith("{") && !after.startsWith(":")) continue;
		consider(name, m.index ?? 0, open, "", "method");
	}
	return [...sites.values()].sort((a, b) => a.line - b.line);
}
