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
// `{ families, anchors }` compares the two images' ASTs (#3878): a change
// inside an unanchored named function passes, one inside an anchored symbol,
// class member or lifecycle hook gates on that anchor's families, and every
// other change gates on every family of the row (`anchorsForFileChange`).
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
// A missing install is not a pass: the image counts as unplaceable, and
// `parserLoadError` names the load failure for the lint's note.
const require = createRequire(import.meta.url);
let parseSyncImpl = null;
let loadError = null;

/** Why `oxc-parser` did not load (its first message line), or null. */
export function parserLoadError() {
	return loadError;
}

/** The oxc program of `source`, or `null` when it does not parse cleanly. */
function parseModule(source, file) {
	try {
		parseSyncImpl ??= require("oxc-parser").parseSync;
	} catch (error) {
		loadError = String(error?.message ?? error).split("\n")[0];
		return null;
	}
	try {
		const result = parseSyncImpl(file, source);
		return result.errors.length ? null : result;
	} catch {
		return null;
	}
}

// Top-level statements the compiler erases. A change confined to one runs no
// code, so it never reaches the module skeleton the gate compares.
const TYPE_ONLY_DECLARATIONS = new Set([
	"TSInterfaceDeclaration",
	"TSTypeAliasDeclaration",
	"TSDeclareFunction",
]);

function typeOnlyStatement(statement) {
	if (statement.importKind === "type" || statement.exportKind === "type")
		return true;
	const declaration =
		statement.type === "ExportNamedDeclaration" ||
		statement.type === "ExportDefaultDeclaration"
			? statement.declaration
			: statement;
	return (
		TYPE_ONLY_DECLARATIONS.has(declaration?.type) ||
		declaration?.declare === true
	);
}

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

/** `x.on` or `x["on"]` on any receiver (`hostPi.on`, `(pi as any).on`). */
function isOnMember(node) {
	if (node?.type !== "MemberExpression") return false;
	const property = node.property;
	return node.computed
		? property?.type === "Literal" && property.value === "on"
		: property?.type === "Identifier" && property.name === "on";
}

/**
 * The hook of a `<receiver>.on(<hook>, …)` call: its string literal, `?` for
 * any other first argument, or null when the call is no registration.
 */
function registrationHook(node) {
	if (
		node?.type !== "CallExpression" ||
		!isOnMember(unwrapExpression(node.callee))
	)
		return null;
	const first = node.arguments?.[0];
	return first?.type === "Literal" && typeof first.value === "string"
		? first.value
		: "?";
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

const FUNCTION_TYPES = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
]);
// Offsets differ between any two images; the AST without them is the program.
const POSITION_KEYS = new Set(["start", "end", "range", "loc"]);

/**
 * The shape of one parsed image, as the gate compares it (#3878):
 *
 * - `root`: the module skeleton, every top-level statement except the
 *   type-only ones, with each named function's parameters and body cut out
 *   and replaced by its unit name. Comments are not in the AST.
 * - `units`: each named function by unit name (`/outer/inner#2`): its own
 *   code with the units inside it cut out (`text`), the anchor keys it
 *   carries (`keys`: the top-level symbol, `Class` and `Class.member` it sits
 *   in, and the hook of each registration that passes it inline or by name),
 *   and whether its own code holds a `.on` member (`registers`).
 *
 * A named function is a function declaration, a function or arrow a variable
 * declarator binds, a class method or function-valued property, and a
 * function passed inline to a registration (`hook:<name>`). Any other
 * function stays in the code of the unit around it.
 */
function moduleShape(program) {
	// Every handler name a registration passes, to its hooks. A name matches
	// each function so named, so a shadowing declaration fires more, not less.
	const handlerHooks = new Map();
	visitNodes(program, (node) => {
		const hook = registrationHook(node);
		if (hook)
			for (const name of handlerIdentifiers(node)) {
				const hooks = handlerHooks.get(name) ?? new Set();
				hooks.add(hook);
				handlerHooks.set(name, hooks);
			}
	});
	const units = new Map();
	const scope = (prefix, keys) => ({
		prefix,
		keys,
		registers: false,
		seen: new Map(),
	});
	const root = scope("", new Set());
	// Cut `fn` (its parameters and body) out of `parent` as a unit named
	// `base`, numbered when `parent` already holds one of that name.
	const carve = (fn, base, ownKeys, leaf, parent) => {
		const count = (parent.seen.get(base) ?? 0) + 1;
		parent.seen.set(base, count);
		const name = `${parent.prefix}/${count === 1 ? base : `${base}#${count}`}`;
		const unit = scope(
			name,
			new Set([...parent.keys, ...ownKeys, ...(handlerHooks.get(leaf) ?? [])]),
		);
		const text = JSON.stringify(copy(fn, unit));
		units.set(name, { text, keys: unit.keys, registers: unit.registers });
		return { unit: name };
	};
	const named = (fn, base, unit) =>
		carve(fn, base, unit === root ? [base] : [], base, unit);
	const classShape = (node, unit, hint) => {
		const name = node.id?.name ?? hint ?? "default";
		const members = node.body.body.map((member) => {
			const key = memberName(member);
			if (key === null || !FUNCTION_TYPES.has(member.value?.type))
				return strip(member, unit, null);
			const qualified = `${name}.${key}`;
			return {
				...copy({ ...member, value: null }, unit),
				value: carve(
					member.value,
					qualified,
					unit === root ? [name, qualified] : [],
					key,
					unit,
				),
			};
		});
		return {
			...copy({ ...node, body: null }, unit),
			body: { type: "ClassBody", body: members },
		};
	};
	// `hook` is the hook of the registration whose arguments `node` sits in.
	function strip(node, unit, hook) {
		if (Array.isArray(node))
			return node.map((child) => strip(child, unit, hook));
		if (typeof node === "bigint") return `${node}n`;
		if (!node || typeof node !== "object") return node;
		if (isOnMember(node)) unit.registers = true;
		switch (node.type) {
			case "CallExpression": {
				const argumentsHook = registrationHook(node) ?? hook;
				return {
					...copy({ ...node, arguments: null }, unit),
					arguments: node.arguments.map((argument) =>
						strip(argument, unit, argumentsHook),
					),
				};
			}
			case "FunctionDeclaration":
				return named(node, node.id?.name ?? "default", unit);
			case "FunctionExpression":
			case "ArrowFunctionExpression":
				return hook
					? carve(node, `hook:${hook}`, [hook], "", unit)
					: copy(node, unit);
			case "VariableDeclarator":
				if (node.id?.type !== "Identifier") return copy(node, unit);
				if (FUNCTION_TYPES.has(node.init?.type))
					return {
						...copy({ ...node, init: null }, unit),
						init: named(node.init, node.id.name, unit),
					};
				if (node.init?.type === "ClassExpression")
					return {
						...copy({ ...node, init: null }, unit),
						init: classShape(node.init, unit, node.id.name),
					};
				return copy(node, unit);
			case "ExportDefaultDeclaration":
				return FUNCTION_TYPES.has(node.declaration?.type)
					? {
							type: node.type,
							declaration: named(node.declaration, "default", unit),
						}
					: copy(node, unit);
			case "ClassDeclaration":
			case "ClassExpression":
				return classShape(node, unit, null);
			default:
				return copy(node, unit);
		}
	}
	function copy(node, unit) {
		const out = {};
		for (const key in node)
			if (!POSITION_KEYS.has(key)) out[key] = strip(node[key], unit, null);
		return out;
	}
	const body = program.body.filter(
		(statement) => !typeOnlyStatement(statement),
	);
	return { root: JSON.stringify(strip(body, root, null)), units };
}

/**
 * The names an anchor may use in one TypeScript image, or `null` when it does
 * not parse: every top-level binding (`default` for an unnamed default
 * export), every `Class.member` of a top-level class, and every hook a
 * `<receiver>.on("<hook>", …)` call registers (also listed in `hooks`).
 */
export function findAnchorNames(source, file = "anchor.ts") {
	const parsed = parseModule(String(source), file);
	if (!parsed) return null;
	const names = new Set();
	const hooks = new Set();
	for (const statement of parsed.program.body) {
		const declaration =
			statement.type === "ExportNamedDeclaration" ||
			statement.type === "ExportDefaultDeclaration"
				? statement.declaration
				: statement;
		if (!declaration) continue;
		if (statement.type === "ExportDefaultDeclaration" && !declaration.id)
			names.add("default");
		if (declaration.type === "VariableDeclaration")
			for (const declarator of declaration.declarations)
				for (const name of boundNames(declarator.id)) names.add(name);
		else if (declaration.id?.name) names.add(declaration.id.name);
		if (declaration.type === "ClassDeclaration") {
			const owner = declaration.id?.name ?? "default";
			for (const member of declaration.body.body) {
				const key = memberName(member);
				if (key !== null) names.add(`${owner}.${key}`);
			}
		}
	}
	visitNodes(parsed.program, (node) => {
		const hook = registrationHook(node);
		if (hook && hook !== "?") hooks.add(hook);
	});
	return {
		names: [...new Set([...names, ...hooks])].sort(compareStrings),
		hooks: [...hooks].sort(compareStrings),
	};
}

/**
 * The anchors (from `anchorNames`) one changed file of an anchored row fires,
 * `["*"]` when the change gates the whole row, or `null` when its images
 * cannot place it: an image unreadable (`null`), unparseable, or not carrying
 * the diff's own lines (drifted or misnamed). The caller gates on every family
 * of the row for `null` too. `added` (post-image line to text, as
 * `git diff --unified=0` gives them) must match `post`, and `removed` (at
 * `removedLines`) must match `pre`, which is `""` for a file the diff creates.
 *
 * The gate compares the shapes of the two images (`moduleShape`), never
 * lines, and admits a short list of known-good changes (#3878; the
 * principles' "Gates fail closed"). A difference only in comments, whitespace
 * or a type-only statement fires nothing. So does a difference inside the
 * function of a named function both images hold, that no anchor names, and
 * whose own code holds no `.on` member in either image. A difference inside
 * an anchored function fires that function's anchors. Every other difference
 * gates the whole row: a change to the module skeleton (an import, an export,
 * a binding or its initializer, a class body, a new, moved or renamed
 * top-level function or method), or one in an unanchored function that
 * registers.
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
	if (typeof pre !== "string" || typeof post !== "string") return null;
	const carries = (source, lines, expected) => {
		const text = source.split(/\r?\n/);
		return lines.every((line, index) => text[line - 1] === expected[index]);
	};
	if (!carries(post, [...added.keys()], [...added.values()])) return null;
	if (!carries(pre, removedLines, removed)) return null;
	const before = parseModule(pre, file);
	const after = before && parseModule(post, file);
	if (!after) return null;
	const was = moduleShape(before.program);
	const now = moduleShape(after.program);
	if (was.root !== now.root) return ["*"];
	const anchors = new Set(anchorNames);
	const fired = new Set();
	for (const name of new Set([...was.units.keys(), ...now.units.keys()])) {
		const old = was.units.get(name);
		const current = now.units.get(name);
		if (old?.text === current?.text) continue;
		const hit = [...(old?.keys ?? []), ...(current?.keys ?? [])].filter((key) =>
			anchors.has(key),
		);
		for (const key of hit) fired.add(key);
		if (!hit.length && (old?.registers || current?.registers)) return ["*"];
	}
	return [...fired].sort(compareStrings);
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
 * An anchored row names a literal file whose AST (`findAnchorNames`) holds
 * every anchor key: a top-level symbol, a `Class.member`, or a lifecycle hook
 * a registration names. Each anchor's families are a non-empty subset of the
 * row's, and every row family sits on at least one anchor. A key the file
 * never declares would never fire (#3878 F11), and a family on no anchor
 * could only fire through a whole-row change.
 */
function validateAnchors(glob, row, rootDir) {
	const errors = [];
	const anchors = row.anchors;
	if (!anchors || typeof anchors !== "object" || Array.isArray(anchors))
		return [`map.${glob} has no anchors object`];
	let names = null;
	try {
		const found = findAnchorNames(
			fs.readFileSync(path.join(rootDir, toPosix(glob)), "utf8"),
			toPosix(glob),
		);
		if (found) names = new Set(found.names);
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
 * anchors in `changedAnchors` (`<file>#<anchor>`, from `anchorsForFileChange`);
 * `<file>#*` stands for a change that gates on every family of the row. An
 * anchored row whose change fired nothing yields no verdict. A caller that
 * places no change (`changedAnchors` undefined: the scaffold) gets
 * `unplaced` even when a row family's model moved, because the moved family
 * may not be the one the change fires; it can then say it cannot judge the
 * row instead of claiming a pass (#5861, #3878 B9).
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
			kind: unplaced ? "unplaced" : satisfied ? "satisfied" : "gate-unmet",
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
