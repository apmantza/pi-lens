// Coverage-map seam for #3802 rule 2.
//
// `scripts/check-pr-body.mjs` runs in the `PR body (advisory)` job, which
// checks out the repo and runs plain Node with NO `npm install`: the job
// installs `marked` (#4717) and `oxc-parser` (#3878) alone, each pinned by
// the lockfile's integrity. The markdown lexer `./defect-shapes.mjs` loads
// lazily through `./markdown-lexer.mjs`, and `oxc-parser` loads lazily on the
// first anchored row. Everything else this module imports must come from
// `node:` -- `minimatch` and the other glob packages are unavailable there.
//
// A PR that changes a file the checked-in `formal/coverage-map.json` maps to
// model families must also change a `.tla`/`.cfg` under ANY ONE of the row's
// families' `formal/<family>/`, or carry a `TLA+ unaffected: <family> —
// <reason>` line in the PR body for any one of them. A row written as
// `{ families, anchors }` gates only on the families of the anchors (symbols,
// class members, lifecycle hook sections) its changed lines land in, by AST;
// a line the gate cannot attribute gates on every family of the row (#3878).
// `unmodelled` entries are advisory and never fail. #3802.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { blankMarkdown } from "./defect-shapes.mjs";

/** Repo-relative location of the checked-in coverage map. */
const COVERAGE_MAP_PATH = "formal/coverage-map.json";

/** Map value for a lifecycle seam no family models yet. */
const UNMODELLED = "unmodelled";

/** A coverage file whose change proves the family's model moved with the code. */
const MODEL_FILE = /\.(?:tla|cfg)$/;

function compareStrings(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(value) {
	return String(value).replaceAll("\\", "/");
}

/**
 * Translate the glob forms the map actually uses -- `*` (one path segment),
 * `**` (any number of segments), `?` (one non-separator character) -- into an
 * anchored RegExp over a repo-relative posix path. Character classes and brace
 * alternation are intentionally NOT expanded: the map carries none, and a
 * hand-rolled brace parser is more likely to be wrong than a future map row is
 * to use one. A literal `[`/`{` still matches itself.
 */
export function globToRegExp(glob) {
	const source = String(glob);
	let pattern = "";
	for (let index = 0; index < source.length; index += 1) {
		const char = source[index];
		if (char === "*") {
			if (source[index + 1] === "*") {
				index += 1;
				if (source[index + 1] === "/") {
					index += 1;
					pattern += "(?:[^/]+/)*";
				} else {
					pattern += ".*";
				}
			} else {
				pattern += "[^/]*";
			}
		} else if (char === "?") {
			pattern += "[^/]";
		} else if (/[.+^$()|\\[\]{}]/.test(char)) {
			pattern += `\\${char}`;
		} else {
			pattern += char;
		}
	}
	return new RegExp(`^${pattern}$`);
}

/** True when `filePath` (repo-relative, posix or not) matches `glob`. */
export function matchGlob(glob, filePath) {
	return globToRegExp(glob).test(toPosix(filePath));
}

/** Read and parse the checked-in map. Throws when it is absent or malformed. */
export function loadCoverageMap(rootDir = process.cwd()) {
	const mapPath = path.join(rootDir, COVERAGE_MAP_PATH);
	let raw;
	try {
		raw = fs.readFileSync(mapPath, "utf8");
	} catch (error) {
		throw new Error(
			`cannot read ${COVERAGE_MAP_PATH}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	try {
		return JSON.parse(raw);
	} catch (error) {
		throw new Error(
			`cannot parse ${COVERAGE_MAP_PATH}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Every repo-relative path a unified diff touches, from each `diff --git`
 * header. Both the pre-image and post-image path are kept, so a rename away
 * from a mapped file still counts as touching it.
 */
export function parseChangedFiles(diff = "") {
	const paths = new Set();
	for (const [pre, post] of diffHeaderPaths(diff)) {
		paths.add(toPosix(pre));
		paths.add(toPosix(post));
	}
	return [...paths];
}

/**
 * Every repo-relative path that still exists after the diff: the post-image
 * (b/) side of each `diff --git` section, minus the sections whose file the
 * diff deletes (`deleted file mode`, `+++ /dev/null`). A rename counts as
 * its target, the file the rename creates. A rule that means "the change
 * edits this file in place" must not count what it removes (#5953 R2 F2).
 */
export function parsePostImageFiles(diff = "") {
	const paths = new Set();
	let pending = null;
	let deleted = false;
	const commit = () => {
		if (pending !== null && !deleted) paths.add(toPosix(pending));
		pending = null;
		deleted = false;
	};
	for (const line of String(diff).split(/\r?\n/)) {
		const header = /^diff --git (.+)$/.exec(line);
		if (header) {
			commit();
			const sides = splitHeaderSides(header[1]);
			pending = sides.length === 2 ? headerPath(sides[1], "b") : null;
			continue;
		}
		if (pending === null) continue;
		if (line.startsWith("deleted file mode ") || line === "+++ /dev/null")
			deleted = true;
	}
	commit();
	return [...paths];
}

// The [pre-image, post-image] path pair of each header, with the `a/` and
// `b/` prefixes and any quoting removed. Git quotes a header side that
// core.quotePath marks -- a non-ASCII path prints as `"a/caf\303\251.yml"`,
// which the previous header regex never matched, so the whole side
// disappeared (#5953 R2 CR2).
function diffHeaderPaths(diff = "") {
	const pairs = [];
	for (const line of String(diff).split(/\r?\n/)) {
		const header = /^diff --git (.+)$/.exec(line);
		if (!header) continue;
		const sides = splitHeaderSides(header[1]);
		if (sides.length !== 2) continue;
		const pre = headerPath(sides[0], "a");
		const post = headerPath(sides[1], "b");
		if (pre === null || post === null) continue;
		pairs.push([pre, post]);
	}
	return pairs;
}

// One header side: a quoted `"a/…"` token or a bare `a/…` token, reduced to
// the path without its `a/`/`b/` prefix. Null when the side does not name
// that prefix.
function headerPath(side, prefix) {
	const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(side);
	const raw = quoted ? quoted[1] : side;
	if (!raw.startsWith(`${prefix}/`)) return null;
	return unquoteGitBytes(raw.slice(prefix.length + 1));
}

// Git escapes the bytes core.quotePath marks as C-style escapes
// (`caf\303\251.yml` for café-smoke.yml). The octal escapes are raw BYTES,
// so consecutive ones form one UTF-8 sequence (\303\251 is é, not two code
// points): collect every byte, encode the literal characters as UTF-8 too,
// and decode the whole path once.
function unquoteGitBytes(path) {
	const bytes = [];
	for (let index = 0; index < path.length;) {
		const octal = /^\\([0-7]{3})/.exec(path.slice(index));
		if (octal) {
			bytes.push(parseInt(octal[1], 8));
			index += 4;
			continue;
		}
		const escaped = path[index] === "\\" && index + 1 < path.length;
		const char = escaped ? path[index + 1] : path[index];
		if (escaped && char === "n") bytes.push(0x0a);
		else if (escaped && char === "t") bytes.push(0x09);
		else if (escaped && char === "r") bytes.push(0x0d);
		else bytes.push(...new TextEncoder().encode(char));
		index += escaped ? 2 : 1;
	}
	return new TextDecoder().decode(new Uint8Array(bytes));
}

// The two sides of a `diff --git` header line: each is a quoted token or a
// bare token, separated by one space, and the pair is the whole remainder.
// A quoted first side spans to its closing quote. A quoted second side
// starts at its opening quote, which the regex anchors at the tail. An
// unquoted side may itself contain spaces (git quotes only the bytes
// core.quotePath marks), so both-unquoted keeps the greedy split at the
// last ` b/`, the same split the previous regex made.
function splitHeaderSides(rest) {
	if (rest.startsWith('"')) {
		const end = rest.indexOf('"', 1);
		return end === -1
			? []
			: [rest.slice(0, end + 1), rest.slice(end + 1).trimStart()];
	}
	const quotedPost = / "b\/(?:[^"\\]|\\.)*"$/.exec(rest);
	if (quotedPost)
		return [rest.slice(0, quotedPost.index), rest.slice(quotedPost.index + 1)];
	const split = rest.lastIndexOf(" b/");
	return split <= 0 ? [] : [rest.slice(0, split), rest.slice(split + 1)];
}

// The parser behind anchored rows. `oxc-parser` is a pinned devDependency;
// the `PR body (advisory)` job installs it beside `marked` by lockfile
// integrity. It is loaded on the first anchored row, so a caller that never
// places a hunk (`workflow-run-evidence.mjs`, the scaffold) never resolves it.
// A missing install is not a pass: the image counts as unplaceable.
const require = createRequire(import.meta.url);
let parseSyncImpl = null;

/** The oxc program of `source`, or `null` when it does not parse cleanly. */
function parseModule(source, file) {
	try {
		parseSyncImpl ??= require("oxc-parser").parseSync;
		const result = parseSyncImpl(file, source);
		return result.errors.length ? null : result;
	} catch {
		return null;
	}
}

// Top-level forms erased at runtime or that only wire modules together. A
// changed line inside one moves no modelled behaviour (STATE_TABLE residual
// R1: an import retarget with no symbol change passes).
const ADMITTED_STATEMENTS = new Set([
	"ImportDeclaration",
	"ExportAllDeclaration",
	"TSImportEqualsDeclaration",
	"TSExportAssignment",
	"TSNamespaceExportDeclaration",
]);
const TYPE_ONLY_DECLARATIONS = new Set([
	"TSInterfaceDeclaration",
	"TSTypeAliasDeclaration",
	"TSDeclareFunction",
]);

/** Every identifier a pattern binds (`const { a, b: [c] } = …`). */
function boundNames(pattern, names = []) {
	if (!pattern) return names;
	if (pattern.type === "Identifier") names.push(pattern.name);
	else if (pattern.type === "ObjectPattern")
		for (const property of pattern.properties)
			boundNames(
				property.type === "RestElement" ? property.argument : property.value,
				names,
			);
	else if (pattern.type === "ArrayPattern")
		for (const element of pattern.elements) boundNames(element, names);
	else if (pattern.type === "RestElement") boundNames(pattern.argument, names);
	else if (pattern.type === "AssignmentPattern")
		boundNames(pattern.left, names);
	return names;
}

/**
 * The bare identifiers a hook registration passes as its handler:
 * `pi.on("hook", onHook)` and `pi.on("hook", wrap("hook", onHook, { … }))`.
 * Call arguments are followed; a function or object literal is the inline
 * handler or its options, never a handler name.
 */
function handlerIdentifiers(node, names = []) {
	if (node?.type === "Identifier") names.push(node.name);
	else if (node?.type === "CallExpression")
		for (const argument of node.arguments) handlerIdentifiers(argument, names);
	else if (node && unwrapExpression(node) !== node)
		handlerIdentifiers(unwrapExpression(node), names);
	return names;
}

/** A class member's key as a name: `run`, `#slot`, `static`, or null. */
function memberName(member) {
	if (member.type === "StaticBlock") return "static";
	const key = member.key;
	if (!key) return null;
	if (key.type === "PrivateIdentifier") return `#${key.name}`;
	if (key.type === "Literal") return String(key.value);
	if (key.type === "Identifier" && !member.computed) return key.name;
	return null;
}

/** `pi` behind `(pi as any)`, `pi!` or parentheses. */
function unwrapExpression(node) {
	let current = node;
	while (
		current &&
		(current.type === "ParenthesizedExpression" ||
			current.type === "TSAsExpression" ||
			current.type === "TSNonNullExpression" ||
			current.type === "TSSatisfiesExpression")
	)
		current = current.expression;
	return current;
}

/** The hook name of a `pi.on("hook", …)` call, or null. */
function hookRegistration(node) {
	if (node?.type !== "CallExpression") return null;
	const callee = node.callee;
	if (
		callee?.type !== "MemberExpression" ||
		callee.computed ||
		callee.property?.name !== "on"
	)
		return null;
	const target = unwrapExpression(callee.object);
	if (target?.type !== "Identifier" || target.name !== "pi") return null;
	const first = node.arguments?.[0];
	return first?.type === "Literal" &&
		typeof first.value === "string" &&
		/^[a-z_]+$/.test(first.value)
		? first.value
		: null;
}

function visitNodes(node, visit) {
	if (!node || typeof node !== "object") return;
	if (Array.isArray(node)) {
		for (const child of node) visitNodes(child, visit);
		return;
	}
	if (typeof node.type === "string") visit(node);
	for (const key in node)
		if (key !== "type" && typeof node[key] === "object")
			visitNodes(node[key], visit);
}

/**
 * The anchor geometry of one TypeScript image, read from its AST
 * (`oxc-parser`), or `null` when it does not parse:
 *
 * - `ranges`: every named range (`name`, 1-based inclusive `lines`). A range
 *   is a top-level symbol (a function, class, enum, namespace, each name a
 *   variable statement binds, `default` for an unnamed default export), a
 *   class member (`Class.member`), or a lifecycle hook section, named by the
 *   hook: the `pi.on("hook", …)` call and the top-level declaration of each
 *   handler it passes by name.
 * - `admitted`: top-level import, re-export and type-only statements.
 * - `code`: per line, whether it carries a token outside every comment.
 *
 * #3878: the gate maps a changed line to the named ranges around it; a code
 * line no range or admitted form covers cannot be attributed.
 */
export function findAnchorRanges(source, file = "anchor.ts") {
	const text = String(source);
	const parsed = parseModule(text, file);
	if (!parsed) return null;
	const lineStarts = [0];
	for (let index = 0; index < text.length; index += 1)
		if (text[index] === "\n") lineStarts.push(index + 1);
	const lineOf = (offset) => {
		let low = 0;
		let high = lineStarts.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (lineStarts[mid] <= offset) low = mid;
			else high = mid - 1;
		}
		return low + 1;
	};
	// A node's last line is the line of its last character, not of `end`.
	const span = (node) => [
		lineOf(node.start),
		lineOf(Math.max(node.start, node.end - 1)),
	];
	const ranges = [];
	const admitted = [];
	// Top-level function and variable statements by name, for hook handlers.
	const declared = new Map();
	// Names a local `export { … }` list exports.
	const exportList = new Set();
	const add = (name, node, exported = false, kind = "symbol") =>
		ranges.push({ name, kind, lines: span(node), exported });
	for (const statement of parsed.program.body) {
		const exported =
			statement.type === "ExportNamedDeclaration" ||
			statement.type === "ExportDefaultDeclaration";
		const declaration = exported ? statement.declaration : statement;
		if (
			ADMITTED_STATEMENTS.has(statement.type) ||
			(statement.type === "ExportNamedDeclaration" && !declaration) ||
			TYPE_ONLY_DECLARATIONS.has(declaration?.type) ||
			declaration?.declare === true
		) {
			if (statement.type === "ExportNamedDeclaration" && !statement.source)
				for (const specifier of statement.specifiers ?? [])
					if (specifier.local?.type === "Identifier")
						exportList.add(specifier.local.name);
			admitted.push(span(statement));
			continue;
		}
		switch (declaration?.type) {
			case "FunctionDeclaration":
			case "TSEnumDeclaration":
			case "TSModuleDeclaration": {
				const name = declaration.id?.name ?? declaration.id?.value ?? "default";
				add(name, statement, exported);
				declared.set(name, statement);
				break;
			}
			case "ClassDeclaration": {
				const name = declaration.id?.name ?? "default";
				add(name, statement, exported);
				for (const member of declaration.body.body) {
					if (member.type === "TSIndexSignature") continue;
					const key = memberName(member);
					if (key === null) continue;
					const visible =
						member.accessibility !== "private" && !key.startsWith("#");
					add(`${name}.${key}`, member, exported && visible, "member");
				}
				break;
			}
			case "VariableDeclaration":
				for (const declarator of declaration.declarations)
					for (const name of boundNames(declarator.id)) {
						add(name, statement, exported);
						declared.set(name, statement);
					}
				break;
			default:
				// An unnamed default export (`export default x;`) is the module's
				// `default`; any other top-level statement has no name, so a line
				// in it cannot be attributed.
				if (statement.type === "ExportDefaultDeclaration")
					add("default", statement, true);
		}
	}
	for (const range of ranges)
		if (exportList.has(range.name)) range.exported = true;
	// A handler passed by name is declared at any depth (index.ts declares
	// `const onTurnEnd = …` inside its activation function).
	const hooks = [];
	visitNodes(parsed.program, (node) => {
		if (node.type === "FunctionDeclaration" && node.id?.name)
			if (!declared.has(node.id.name)) declared.set(node.id.name, node);
		if (node.type === "VariableDeclarator" && node.id?.type === "Identifier")
			if (!declared.has(node.id.name)) declared.set(node.id.name, node);
		const hook = hookRegistration(node);
		if (hook) hooks.push([hook, node]);
	});
	for (const [hook, node] of hooks) {
		add(hook, node, false, "hook");
		for (const name of handlerIdentifiers(node)) {
			const handler = declared.get(name);
			if (handler) add(hook, handler, false, "hook");
		}
	}
	const code = Array.from({ length: lineStarts.length + 1 }, () => false);
	const masked = text.split("");
	for (const comment of parsed.comments ?? [])
		for (let index = comment.start; index < comment.end; index += 1)
			if (masked[index] !== "\n") masked[index] = " ";
	for (let index = 0; index < masked.length; index += 1)
		if (!/\s/.test(masked[index])) code[lineOf(index)] = true;
	return { ranges, admitted, code };
}

/**
 * The anchors (from `anchorNames`) that the changed `lines` of one image
 * fire, or `["*"]` when a line cannot be attributed.
 *
 * A line fires anchor A when a range named A lies around it (a listed class
 * covers its members, a listed hook its handler). A blank or comment-only
 * line fires nothing, and so does a line whose ranges name no anchor and that
 * the map has judged: it lies outside every family symbol. Two kinds of line
 * cannot be attributed (fail closed, #3878): a code line with no named range
 * around it outside every admitted form, and a line in an exported symbol the
 * pre-image lacks (`knownSymbols`). A new in-file helper is reached only
 * through a call site, which is itself a changed line; a new export can be
 * called from any file, so the map must judge it first (#5568 added the
 * exported `flightTail` to the collect-later flight with no anchor to hit).
 */
function anchorsForLines(geometry, lines, anchorNames, knownSymbols) {
	const fired = new Set();
	const inside = ([start, end], line) => line >= start && line <= end;
	for (const line of lines) {
		if (!geometry.code[line]) continue;
		const around = geometry.ranges.filter((range) => inside(range.lines, line));
		if (!around.length) {
			if (geometry.admitted.some((span) => inside(span, line))) continue;
			return ["*"];
		}
		const hit = around.filter((range) => anchorNames.includes(range.name));
		for (const range of hit) fired.add(range.name);
		if (
			!hit.length &&
			around.some((range) => range.exported && !knownSymbols.has(range.name))
		)
			return ["*"];
	}
	return [...fired];
}

/**
 * The anchors one changed file of an anchored row fires (`["*"]` for a line
 * no symbol holds), or `null` when its images cannot place the change: an
 * image unreadable (`null`), unparseable, or not carrying the diff's own
 * lines (drifted or misnamed). The caller gates on every family of the row
 * for both. Added lines (`added`, post-image line to text, as
 * `git diff --unified=0` gives them) are placed in `post`; removed lines
 * (`removed`, with their pre-image lines in `removedLines`) in `pre`, which
 * is `""` for a file the diff creates. The pre-image's names are the symbols
 * the map has judged.
 */
export function anchorsForFileChange({
	path: file,
	anchorNames,
	pre,
	post,
	added,
	removed,
	removedLines,
}) {
	if (typeof pre !== "string") return null;
	const before = findAnchorRanges(pre, file);
	if (!before) return null;
	const known = new Set(before.ranges.map((range) => range.name));
	const fired = new Set();
	const place = (source, geometry, lines, expected) => {
		if (!lines.length) return true;
		if (typeof source !== "string" || !geometry) return false;
		const text = source.split(/\r?\n/);
		if (lines.some((line, index) => text[line - 1] !== expected[index]))
			return false;
		for (const anchor of anchorsForLines(geometry, lines, anchorNames, known))
			fired.add(anchor);
		return true;
	};
	const after =
		added.size && typeof post === "string"
			? findAnchorRanges(post, file)
			: null;
	if (!place(post, after, [...added.keys()], [...added.values()])) return null;
	if (!place(pre, before, removedLines, removed)) return null;
	return fired.has("*") ? ["*"] : [...fired].sort(compareStrings);
}

/** Directory a glob is rooted at, or `null` when it is a literal path. */
function globStaticDir(glob) {
	const parts = toPosix(glob).split("/");
	const staticParts = [];
	for (const part of parts) {
		if (/[*?]/.test(part)) return staticParts.join("/");
		staticParts.push(part);
	}
	return null;
}

function walkFiles(rootDir, relativeDir, found) {
	if (found.length > 50_000) return;
	const absolute = relativeDir ? path.join(rootDir, relativeDir) : rootDir;
	let entries;
	try {
		entries = fs.readdirSync(absolute, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
		if (entry.isDirectory()) walkFiles(rootDir, relative, found);
		else found.push(relative);
	}
}

/** Whether `glob` matches at least one file under `rootDir`. */
function globMatchesAnyFile(glob, rootDir = process.cwd()) {
	const staticDir = globStaticDir(glob);
	if (staticDir === null) {
		return fs.existsSync(path.join(rootDir, toPosix(glob)));
	}
	const found = [];
	walkFiles(rootDir, staticDir, found);
	return found.some((file) => matchGlob(glob, file));
}

/** The `{ families, anchors }` form of a map row, or `null` for a plain value. */
function anchoredRow(value) {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: null;
}

/**
 * An anchored row names a literal file whose AST (`findAnchorRanges`) carries
 * a range for every anchor key: a top-level symbol, a `Class.member`, or a
 * lifecycle hook section. Each anchor's families are a non-empty subset of the
 * row's, and every row family sits on at least one anchor. A key the file
 * never declares would never fire (#3878 F11), and a family on no anchor
 * could only fire through an unattributable line.
 */
function validateAnchors(glob, row, rootDir) {
	const errors = [];
	const anchors = row.anchors;
	if (!anchors || typeof anchors !== "object" || Array.isArray(anchors))
		return [`map.${glob} has no anchors object`];
	let names = null;
	try {
		const geometry = findAnchorRanges(
			fs.readFileSync(path.join(rootDir, toPosix(glob)), "utf8"),
			toPosix(glob),
		);
		if (geometry) names = new Set(geometry.ranges.map((range) => range.name));
		else errors.push(`map.${glob} anchors need a file that parses`);
	} catch {
		errors.push(`map.${glob} anchors need a readable literal file`);
	}
	const anchored = new Set();
	for (const [anchor, list] of Object.entries(anchors)) {
		if (names && !names.has(anchor))
			errors.push(
				`map.${glob} anchor ${anchor} is neither a symbol nor a hook section in ${glob}`,
			);
		if (!Array.isArray(list) || !list.length)
			errors.push(
				`map.${glob} anchor ${anchor} needs a non-empty family array`,
			);
		else
			for (const family of list) {
				anchored.add(family);
				if (!row.families.includes(family))
					errors.push(
						`map.${glob} anchor ${anchor} names ${family}, which is not in the row's families`,
					);
			}
	}
	for (const family of row.families)
		if (!anchored.has(family))
			errors.push(`map.${glob} family ${family} is on no anchor`);
	return errors;
}

/**
 * Structural validation of the map itself: every glob matches at least one
 * file, every named family exists under `formal/` with at least one
 * `.tla`/`.cfg`, every `formal/<dir>` is a listed family (a TLA lane that adds
 * a family adds it, and its map row, here), and every value is `unmodelled`
 * or a known-family array. Returns error strings (empty when the map is
 * sound).
 */
export function validateCoverageMap(map, rootDir = process.cwd()) {
	const errors = [];
	if (!map || typeof map !== "object") return ["coverage map is not an object"];
	const families = Array.isArray(map.families) ? map.families : [];
	if (!families.length) errors.push("coverage map has no families");
	for (const family of families) {
		let entries = [];
		try {
			entries = fs.readdirSync(path.join(rootDir, "formal", family));
		} catch {
			errors.push(`formal/${family}/ is missing`);
			continue;
		}
		if (!entries.some((entry) => MODEL_FILE.test(entry)))
			errors.push(`formal/${family}/ has no .tla/.cfg`);
	}
	const known = new Set(families);
	let formalEntries = [];
	try {
		formalEntries = fs.readdirSync(path.join(rootDir, "formal"), {
			withFileTypes: true,
		});
	} catch {
		// A root with no formal/ already reports every listed family missing.
	}
	for (const entry of formalEntries)
		if (entry.isDirectory() && !known.has(entry.name))
			errors.push(
				`formal/${entry.name}/ is not listed in ${COVERAGE_MAP_PATH} families; add it and a map row naming it`,
			);
	for (const [glob, value] of Object.entries(map.map ?? {})) {
		if (!globMatchesAnyFile(glob, rootDir))
			errors.push(`glob ${glob} matches no file`);
		if (value === UNMODELLED) continue;
		const row = anchoredRow(value);
		const list = row ? row.families : value;
		if (!Array.isArray(list) || !list.length) {
			errors.push(
				`map.${glob} must be "${UNMODELLED}" or a non-empty family array`,
			);
			continue;
		}
		for (const family of list)
			if (!known.has(family))
				errors.push(`map.${glob} names unknown family ${family}`);
		if (row) errors.push(...validateAnchors(glob, row, rootDir));
	}
	return errors;
}

// Everything of a declaration line that precedes the family token.
const DECLARATION_PREFIX = "^\\s*(?:[-*+]\\s+)?\\**TLA\\+ unaffected:\\s*";

function bodyNamesFamily(lines, family) {
	const escaped = family.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// `(?![\w-])` keeps `read-guard` from matching `read-guard-foo`: the family
	// must end at a word boundary before its separator dash.
	const pattern = new RegExp(
		`${DECLARATION_PREFIX}${escaped}(?![\\w-])\\s*[—–-]\\s*\\S`,
	);
	return lines.some((line) => pattern.test(line));
}

/**
 * The text with the family token of each `TLA+ unaffected:` declaration line
 * removed. A family name is a declared slot of that line, not an Observability
 * record mention (#3902); the reason after it stays. Only a token that names a
 * known family (`families`, the map's list) is removed, so a malformed
 * declaration keeps its token and the #4597 read-back still checks it.
 */
export function withoutDeclaredFamilies(text = "", families = []) {
	const known = new Set(families);
	const declared = new RegExp(`(${DECLARATION_PREFIX})([\\w-]+)`);
	return String(text)
		.split(/\r?\n/)
		.map((line) =>
			line.replace(declared, (whole, prefix, token) =>
				known.has(token) ? prefix : whole,
			),
		)
		.join("\n");
}

/**
 * The rule itself, as a structured verdict per map row the diff touches, in
 * map order. Shared by the lint's renderer (`evaluateTlaCoverage`) and the
 * body scaffold (`scripts/pr-body-sections.mjs`), so both derive their lines
 * from one reading of the map and cannot drift apart (#5861 remainder).
 *
 * A changed mapped file is satisfied when ANY family on its row moved (a
 * `.tla`/`.cfg` under `formal/<family>/`) or is declared unaffected in the
 * body; otherwise the verdict is `gate-unmet`, whatever the row's family count.
 * An anchored row (`{ families, anchors }`) is judged on the families of the
 * anchors in `changedAnchors` (`<file>#<anchor>`, from `anchorsForLines`);
 * `<file>#*` stands for a line the placement could not attribute and gates on
 * every family of the row. An anchored row whose changed lines fired nothing
 * yields no verdict. A caller that places no hunks (`changedAnchors`
 * undefined: the scaffold) gets `unplaced`, so it can say it cannot judge the
 * row instead of claiming a pass (#5861).
 * `unmodelled` seams carry their advisory; a row the map cannot classify is
 * `malformed` or `unknown-family` and carries no line to write.
 */
export function classifyTlaCoverage({
	map,
	changedFiles = [],
	changedAnchors,
	body = "",
}) {
	const changed = changedFiles.map(toPosix).sort(compareStrings);
	const formalChanged = changed.filter((file) => file.startsWith("formal/"));
	const lines = blankMarkdown(body, { indentedCode: false }).split(/\r?\n/);
	const families = new Set(Array.isArray(map?.families) ? map.families : []);
	const verdicts = [];
	for (const [glob, value] of Object.entries(map?.map ?? {})) {
		const matched = changed.filter((file) => matchGlob(glob, file));
		if (!matched.length) continue;
		if (value === UNMODELLED) {
			verdicts.push({
				glob,
				matched,
				kind: "unmodelled",
				families: [],
				advisories: matched.map(
					(file) =>
						`TLA+ unmodelled: ${file} has no formal family yet; leave the gap visible in ${COVERAGE_MAP_PATH}.`,
				),
			});
			continue;
		}
		const row = anchoredRow(value);
		const rowList = row ? row.families : value;
		let list = Array.isArray(rowList) ? rowList : [];
		const unplaced = Boolean(row) && changedAnchors === undefined;
		if (row && !unplaced && Array.isArray(rowList) && rowList.length) {
			// The families of the anchors the changed lines landed in gate; an
			// unattributable line (`#*`) gates the whole row.
			const anchors = row.anchors ?? {};
			const fired = new Set(
				matched.flatMap((file) =>
					changedAnchors
						.filter((entry) => entry.startsWith(`${file}#`))
						.map((entry) => entry.slice(file.length + 1)),
				),
			);
			if (!fired.size) continue;
			if (!fired.has("*"))
				list = [
					...new Set(
						[...fired].flatMap((anchor) =>
							Array.isArray(anchors[anchor]) ? anchors[anchor] : [],
						),
					),
				];
		}
		if (!list.length) {
			verdicts.push({ glob, matched, kind: "malformed", families: [] });
			continue;
		}
		const unknown = list.filter((family) => !families.has(family));
		if (unknown.length) {
			verdicts.push({
				glob,
				matched,
				kind: "unknown-family",
				families: [],
				unknown,
			});
			continue;
		}
		const satisfied = list.some(
			(family) =>
				formalChanged.some(
					(file) =>
						file.startsWith(`formal/${family}/`) && MODEL_FILE.test(file),
				) || bodyNamesFamily(lines, family),
		);
		verdicts.push({
			glob,
			matched,
			kind: satisfied ? "satisfied" : unplaced ? "unplaced" : "gate-unmet",
			families: list,
		});
	}
	return verdicts;
}

/**
 * The lint's rendering of `classifyTlaCoverage`: one error per unmet gate row
 * and per unclassifiable row, one advisory per unmodelled file. An anchored
 * row the caller did not place (`changedAnchors` undefined) is unmet on every
 * family of the row: the lint never reads an unplaced row as clean.
 */
export function evaluateTlaCoverage({
	map,
	changedFiles = [],
	changedAnchors,
	body = "",
}) {
	const errors = new Set();
	const advisories = new Set();
	for (const verdict of classifyTlaCoverage({
		map,
		changedFiles,
		changedAnchors,
		body,
	})) {
		for (const advisory of verdict.advisories ?? []) advisories.add(advisory);
		if (verdict.kind === "gate-unmet" || verdict.kind === "unplaced") {
			const target = verdict.families
				.map((family) => `formal/${family}/`)
				.join(", ");
			errors.add(
				`Changed file ${verdict.matched[0]} is modelled by ${target}: change a .tla/.cfg under any listed family, or add "TLA+ unaffected: ${verdict.families[0]} \u2014 <reason>" (naming any listed family) to the PR body.`,
			);
		} else if (verdict.kind === "malformed") {
			errors.add(
				`coverage map row ${verdict.glob} is neither "${UNMODELLED}" nor a family list`,
			);
		} else if (verdict.kind === "unknown-family") {
			for (const family of verdict.unknown)
				errors.add(
					`coverage map row ${verdict.glob} names unknown family ${family}`,
				);
		}
	}
	return {
		errors: [...errors].sort(compareStrings),
		advisories: [...advisories].sort(compareStrings),
	};
}
