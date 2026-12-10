/**
 * scripts/lib/platform-touch.mjs (#5981)
 *
 * Which test files can behave differently on another operating system. The
 * weekly Windows full-suite run (`.github/workflows/unit-windows-nightly.yml`)
 * skips a test file only when this module proves it platform-free; every other
 * file runs.
 *
 * A test file is platform-free when its whole import closure is resolved and
 * reaches none of: `node:fs`, `node:path`, `node:os`, `node:child_process`,
 * `process.platform` (or any other use of `process` than `process.env`), a
 * spawn helper. The module is computed from source at run time, never from a
 * list, so a file that gains a platform-touching import runs again by itself.
 *
 * The gate is fail-closed. It admits a short list of known-safe forms and
 * refuses everything else:
 *
 * - an import specifier is admitted when it is a relative path to a file this
 *   module can read (then that file is part of the closure), a `.json` file, or
 *   one of {@link SAFE_SPECIFIERS}. Any other package, builtin, alias or absolute
 *   path is unrecognized and the test file runs;
 * - `process` is admitted only as `process.env`;
 * - a dynamic `import()`, a `require`, `eval`, `Function`, `globalThis`, `global`, a
 *   `vi.importActual` and a computed `vi.mock` specifier are unresolvable, so
 *   the test file runs; so does a file the parser cannot read whole.
 *
 * A type-only `import type` / `export type ... from` is erased before the file
 * runs and is the one form of import the closure does not follow.
 *
 * The shared setup files (`setupFiles`, `globalSetup`) run for every test and
 * are not part of a test file's own closure; they are why a skipped file is
 * still collected by a run that does not skip it.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { Lang, parse } from "@ast-grep/napi";

/** Imports a closure may carry without touching the host: nothing else is recognized. */
export const SAFE_SPECIFIERS = Object.freeze([
	"vitest",
	"fast-check",
	"node:assert",
	"node:assert/strict",
	"node:util",
	"node:events",
	"node:crypto",
	"node:buffer",
]);

/** The host surfaces: a module that names one of these can differ by platform. */
const TOUCH_MODULE = /^(?:node:)?(?:fs|path|os|child_process)(?:\/.*)?$/;

/** Identifiers whose use makes the file unresolvable (computed access to anything). */
const UNRESOLVABLE_IDENTIFIERS = new Set([
	"require",
	"eval",
	"Function",
	"globalThis",
	"global",
	"createRequire",
	"__dirname",
	"__filename",
]);

/** Spawn helpers by spelling: `spawn*`, `exec*`, `fork*` (`safeSpawnAsync`, `execFileSync`). */
const SPAWN_IDENTIFIER = /^(?:\w*[Ss]pawn\w*|exec\w*|fork\w*)$/;

const MOCK_METHODS = new Set(["mock", "doMock", "unmock", "doUnmock"]);
/** A vitest load by name, anywhere in the text, in any spelling of the call. */
const LOAD_BY_NAME = /importActual|importMock|requireActual/;

/**
 * The node kinds worth materializing for one source. Every kind past the
 * first four is asked for only when the text holds a superset of what the
 * node-level check could flag, so a file that cannot contain one never pays
 * the native handle for each of its calls, strings and identifiers (the
 * whole tree of ~2,000 files peaked a Vitest worker at 2.3 GB without this).
 * A hint that fails to match is a kind no node of that file could carry.
 */
function nodeKinds(source) {
	const kinds = [
		"ERROR",
		"import_statement",
		"export_statement",
		"meta_property",
	];
	// `import(`, `import /* c */ (` and `import // c`: the next character after
	// `import` is not a name, a brace, a star or a quote; or a vi mock call.
	if (/\bimport\b\s*[(/]|\b(?:mock|doMock|unmock|doUnmock)\b/.test(source))
		kinds.push("call_expression");
	if (/["'`](?:node:)?(?:fs|path|os|child_process)\b|\\[ux0-7]/.test(source))
		kinds.push("string", "template_string");
	if (
		/\b(?:process|require|eval|Function|globalThis|global|createRequire|__dirname|__filename)\b|[Ss]pawn|\bexec|\bfork/.test(
			source,
		)
	)
		kinds.push(
			"identifier",
			"shorthand_property_identifier",
			"shorthand_property_identifier_pattern",
		);
	return kinds.map((kind) => ({ kind }));
}

/** A string node's value, or undefined when an escape could spell something else. */
function stringValue(node) {
	const text = node.text();
	if (/\\[ux0-7]/.test(text)) return undefined;
	return text.slice(1, -1);
}

function literalSpecifier(node) {
	if (node === null || node === undefined) return undefined;
	const kind = String(node.kind());
	if (kind === "string") return stringValue(node);
	if (kind === "template_string" && !node.text().includes("${"))
		return stringValue(node);
	return undefined;
}

/** `import type ...` and `export type ... from`: erased before the file runs. */
function isTypeOnly(statement) {
	const kinds = statement
		.children()
		.slice(0, 3)
		.map((child) => String(child.kind()));
	return kinds.includes("type");
}

/** One identifier's verdict: undefined when it is admitted. */
function identifierProblem(node) {
	const name = node.text();
	if (name === "process") {
		const parent = node.parent();
		const admitted =
			parent !== null &&
			String(parent.kind()) === "member_expression" &&
			parent.field("object")?.range().start.index ===
				node.range().start.index &&
			parent.field("property")?.text() === "env";
		return admitted ? undefined : { touch: "process (other than process.env)" };
	}
	if (UNRESOLVABLE_IDENTIFIERS.has(name))
		return { unknown: `${name} resolves a module or global by name` };
	if (SPAWN_IDENTIFIER.test(name)) return { touch: `spawn helper ${name}` };
	return undefined;
}

/**
 * What one source says: the relative or bare specifiers it loads (`edges`),
 * the host surfaces it names (`touches`) and what it hides from a reader
 * (`unknown`).
 */
function scanSource(source, lang = Lang.TypeScript) {
	const facts = { edges: [], touches: [], unknown: [] };
	let root;
	try {
		root = parse(lang, source).root();
	} catch (error) {
		facts.unknown.push(`unparsable: ${error?.message ?? error}`);
		return facts;
	}
	if (LOAD_BY_NAME.test(source))
		facts.unknown.push("a vitest import-by-name call loads a module by name");
	const addEdge = (specifier, where) => {
		if (specifier === undefined) facts.unknown.push(`computed ${where}`);
		else facts.edges.push(specifier);
	};
	for (const node of root.findAll({ rule: { any: nodeKinds(source) } })) {
		const kind = String(node.kind());
		if (kind === "ERROR") facts.unknown.push("parse error");
		else if (kind === "import_statement" || kind === "export_statement") {
			const sourceNode = node.field("source");
			if (kind === "import_statement" && !sourceNode)
				facts.unknown.push("import without a literal source");
			else if (sourceNode && !isTypeOnly(node))
				addEdge(literalSpecifier(sourceNode), "import specifier");
		} else if (kind === "call_expression") {
			const fn = node.field("function");
			const fnKind = String(fn?.kind());
			if (fnKind === "import") facts.unknown.push("dynamic import()");
			else if (fnKind === "member_expression") {
				const object = fn.field("object")?.text();
				const method = fn.field("property")?.text();
				if (object !== "vi" && object !== "vitest") continue;
				if (MOCK_METHODS.has(method)) {
					const first = node
						.field("arguments")
						?.children()
						.find((child) => child.isNamed());
					addEdge(literalSpecifier(first), `vi.${method} specifier`);
				}
			}
		} else if (kind === "string" || kind === "template_string") {
			if (kind === "template_string" && node.text().includes("${")) continue;
			const value = stringValue(node);
			if (value === undefined)
				facts.unknown.push("a string with a \\x, \\u or octal escape");
			else if (TOUCH_MODULE.test(value)) facts.touches.push(`names ${value}`);
		} else if (kind === "meta_property") facts.touches.push("import.meta");
		else {
			const problem = identifierProblem(node);
			if (problem?.touch) facts.touches.push(problem.touch);
			else if (problem?.unknown) facts.unknown.push(problem.unknown);
		}
	}
	return facts;
}

const yieldTurn = () => new Promise((resolve) => setImmediate(resolve));

const SOURCE_EXTENSIONS = [
	".ts",
	".tsx",
	".mts",
	".cts",
	".mjs",
	".cjs",
	".js",
];

function isFile(file) {
	try {
		return existsSync(file) && statSync(file).isFile();
	} catch {
		return false;
	}
}

/**
 * The source file a relative specifier loads: the spelled path, its TypeScript
 * twin for a `.js`/`.mjs` spelling (a built `.js` sits beside its `.ts`), then
 * the spelling with each source extension, then a directory index.
 */
function resolveRelative(fromFile, specifier) {
	const base = path.resolve(path.dirname(fromFile), specifier);
	const candidates = [];
	const swap = { ".js": ".ts", ".mjs": ".mts", ".cjs": ".cts", ".jsx": ".tsx" };
	const extension = path.extname(base);
	if (swap[extension])
		candidates.push(base.slice(0, -extension.length) + swap[extension]);
	candidates.push(base);
	for (const ext of SOURCE_EXTENSIONS) candidates.push(base + ext);
	for (const ext of SOURCE_EXTENSIONS)
		candidates.push(path.join(base, `index${ext}`));
	return candidates.find(isFile);
}

/** `{ file }` for a closure member, `{ safe }` for an admitted leaf, else `{ touch }` or `{ unknown }`. */
function resolveSpecifier(fromFile, specifier) {
	if (specifier.startsWith("./") || specifier.startsWith("../")) {
		if (specifier.endsWith(".json")) {
			return isFile(path.resolve(path.dirname(fromFile), specifier))
				? { safe: true }
				: { unknown: `missing data file ${specifier}` };
		}
		const file = resolveRelative(fromFile, specifier);
		return file ? { file } : { unknown: `unresolved import ${specifier}` };
	}
	if (TOUCH_MODULE.test(specifier)) return { touch: `imports ${specifier}` };
	if (SAFE_SPECIFIERS.includes(specifier)) return { safe: true };
	return { unknown: `unrecognized module ${specifier}` };
}

/**
 * Classify every file in `testFiles` (absolute paths). Resolves to
 * `Map<absolutePath, { verdict, reason }>` where `verdict` is `"touch"` (the
 * closure reaches a host surface), `"unknown"` (something in it cannot be
 * resolved: the file runs) or `"free"` (the whole closure was read and none
 * of it touches the host). `reason` is the first finding and the chain that
 * reached it; it is empty for `"free"`.
 */
export async function classifyPlatformTouch(
	testFiles,
	{ readFile = readFileSync } = {},
) {
	const facts = new Map();
	const factsOf = async (file) => {
		let known = facts.get(file);
		if (known === undefined) {
			try {
				known = scanSource(
					readFile(file, "utf8").replace(/\r\n/g, "\n"),
					path.extname(file) === ".tsx" ? Lang.Tsx : Lang.TypeScript,
				);
			} catch (error) {
				known = {
					edges: [],
					touches: [],
					unknown: [`unreadable: ${error?.code ?? error}`],
				};
			}
			facts.set(file, known);
			// A native tree is released when the garbage collector runs, and V8 does
			// not count it: without a turn of the loop between files the whole tree
			// of ~2,000 files held 2.1 GB of them at once (defect shape 81).
			await yieldTurn();
		}
		return known;
	};
	const result = new Map();
	for (const testFile of testFiles) {
		const seen = new Set([testFile]);
		const queue = [{ file: testFile, chain: [testFile] }];
		let verdict = { verdict: "free", reason: "" };
		const hit = (kind, reason, chain) => {
			if (verdict.verdict === "touch") return;
			if (kind === "touch" || verdict.verdict === "free")
				verdict = {
					verdict: kind,
					reason: `${reason} (${chain.map((f) => path.basename(f)).join(" > ")})`,
				};
		};
		for (let at = 0; at < queue.length; at += 1) {
			const { file, chain } = queue[at];
			const own = await factsOf(file);
			for (const reason of own.touches) hit("touch", reason, chain);
			for (const reason of own.unknown) hit("unknown", reason, chain);
			for (const specifier of own.edges) {
				const target = resolveSpecifier(file, specifier);
				if (target.touch) hit("touch", target.touch, chain);
				else if (target.unknown) hit("unknown", target.unknown, chain);
				else if (target.file && !seen.has(target.file)) {
					seen.add(target.file);
					queue.push({ file: target.file, chain: [...chain, target.file] });
				}
			}
			if (verdict.verdict === "touch") break;
		}
		result.set(testFile, verdict);
	}
	return result;
}
