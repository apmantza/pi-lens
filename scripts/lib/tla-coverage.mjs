// Dependency-free coverage-map seam for #3802 rule 2.
//
// `scripts/check-pr-body.mjs` runs in the `PR body (advisory)` job, which
// checks out the repo and runs plain Node with NO `npm install`: the job
// installs `marked` alone (#4717), the markdown lexer `./defect-shapes.mjs`
// loads lazily through `./markdown-lexer.mjs`. Everything this module imports
// must therefore come from `node:` or those two repository modules --
// `minimatch` and the other glob packages are unavailable on that lane.
//
// A PR that changes a file the checked-in `formal/coverage-map.json` maps to
// model families must also change a `.tla`/`.cfg` under ANY ONE of the row's
// families' `formal/<family>/`, or carry a `TLA+ unaffected: <family> —
// <reason>` line in the PR body for any one of them. A row listing
// `HUB_FAMILY_THRESHOLD` or more families is too coarse for a file-level rule
// to call, so it only prints a note, unless the row carries `anchors`: then a
// hunk that lands inside a lifecycle hook handler gates on that hook's
// families alone (#3878). `unmodelled` entries are advisory and never fail.
// #3802.
import fs from "node:fs";
import path from "node:path";
import { blankMarkdown } from "./defect-shapes.mjs";

/** Repo-relative location of the checked-in coverage map. */
const COVERAGE_MAP_PATH = "formal/coverage-map.json";

/** Map value for a lifecycle seam no family models yet. */
const UNMODELLED = "unmodelled";

/** A coverage file whose change proves the family's model moved with the code. */
const MODEL_FILE = /\.(?:tla|cfg)$/;

/**
 * A row listing this many families or more is a hub file (`index.ts`, the LSP
 * client): file-level matching cannot tell which family a change moves, so an
 * unmet hub row is a note, not an error, until hunk-level matching exists.
 */
const HUB_FAMILY_THRESHOLD = 4;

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

const CLOSER_START = /^[)}\]]/;

/** Indentation of `line` (leading tabs and spaces). */
function indentOf(line) {
	return /^[ \t]*/.exec(line)[0];
}

/**
 * 1-based inclusive `[start, end]` of the statement that begins at index
 * `from`: the same-indent closing line (`);`, `};`, `}`) that does not itself
 * open a block, or `from` when its first line is a complete `...;` statement.
 * The checked-in tree is oxfmt-formatted (`fmt:check` gates it), so a handler's
 * statement boundary is its indentation, and no lexer is needed (this module
 * imports `node:` only).
 */
function statementEnd(lines, from) {
	const first = lines[from];
	if (/;\s*$/.test(first) && !/[({[]\s*$/.test(first)) return from;
	const indent = indentOf(first);
	for (let index = from + 1; index < lines.length; index += 1) {
		const line = lines[index];
		if (indentOf(line) !== indent || !CLOSER_START.test(line.trim())) continue;
		if (/[({[]\s*$/.test(line)) continue;
		return index;
	}
	return from;
}

/**
 * Bare identifiers a registration statement passes as call arguments outside
 * any `{ }` (`on("hook", NAME)` and `wrapSessionEventHandler("hook", NAME,
 * { ... })`). An inline handler's body and options sit inside braces, and its
 * parameters (`event`, `ctx`) name no function declaration, so none is read as
 * a handler. Strings and `//` comments are blanked first.
 */
function handlerArguments(text) {
	const code = text
		.replace(/\/\/[^\n]*/g, " ")
		.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`]*`/g, '""');
	const names = [];
	let braces = 0;
	for (let at = 0; at < code.length; at += 1) {
		const char = code[at];
		if (char === "{") braces += 1;
		else if (char === "}") braces -= 1;
		else if (
			braces === 0 &&
			/[\w$]/.test(char) &&
			!/[\w$]/.test(code[at - 1] ?? " ")
		) {
			const name = /^[A-Za-z_$][\w$]*(?=\s*[,)])/.exec(code.slice(at))?.[0];
			const before = code.slice(0, at).trimEnd().slice(-1);
			if (name && (before === "(" || before === ",")) names.push(name);
		}
	}
	return names;
}

const FUNCTION_DECLARATION = (name) =>
	new RegExp(
		`^\\s*(?:const\\s+${name}\\s*=\\s*(?:async\\s*)?(?:\\(|function\\b)|(?:async\\s+)?function\\s+${name}\\b)`,
	);

/**
 * Where each lifecycle hook handler lives in `source` (index.ts): hook name to
 * 1-based inclusive `[start, end]` line ranges. A handler is the registration
 * statement (`pi.on("hook", ...)` or `(pi as any).on("hook", ...)`, with the
 * name on the same or the next line) plus, for each bare identifier it passes
 * as an argument that the file declares as a function (`wrapSessionEventHandler(
 * "turn_end", onTurnEnd, ...)`), that function's declaration. Registrations in
 * comment lines never start a statement because the line must open with the
 * call. The key set is the hook list: callers filter it, nothing else names
 * hooks.
 */
export function findHookRanges(source) {
	const lines = String(source).split(/\r?\n/);
	const ranges = new Map();
	const add = (hook, from, to) => {
		const list = ranges.get(hook) ?? [];
		list.push([from + 1, to + 1]);
		ranges.set(hook, list);
	};
	for (let index = 0; index < lines.length; index += 1) {
		const open =
			/^\s*(?:\(\s*pi\s+as\s+any\s*\)|pi)\.on\(\s*(?:"([a-z_]+)")?/.exec(
				lines[index],
			);
		if (!open) continue;
		let hook = open[1];
		if (!hook) {
			const next = /^\s*"([a-z_]+)",?\s*$/.exec(lines[index + 1] ?? "");
			if (!next) continue;
			hook = next[1];
		}
		const end = statementEnd(lines, index);
		add(hook, index, end);
		for (const name of handlerArguments(
			lines.slice(index, end + 1).join("\n"),
		)) {
			// Escape every regex metacharacter, not only `$` (CodeQL js/incomplete-sanitization, alert #64).
			// Not imported from clients/string-utils: pr-metadata.yml runs this without a build.
			const declaration = FUNCTION_DECLARATION(
				name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
			);
			const at = lines.findIndex((line) => declaration.test(line));
			if (at >= 0) add(hook, at, statementEnd(lines, at));
		}
	}
	return ranges;
}

/**
 * The hook names, from `anchorNames`, that a changed file's hunks edit, given
 * the handler `ranges` of its post-image (`findHookRanges`). `hunk` carries
 * what `git diff --unified=0` gives per file: the post-image line numbers of
 * added lines (`added`, line to text), the post-image line each deletion
 * follows (`deletedAfter`), and the removed lines' text (`removed`). An added
 * line inside a handler's range fires it; a deletion fires it when it sits
 * strictly inside the range (after line `start` .. before `end`); a removed or
 * added registration line fires its hook, so deleting a whole handler is seen
 * too.
 */
export function hookAnchorsFromRanges(ranges, hunk, anchorNames) {
	const fired = [];
	for (const hook of anchorNames) {
		const registration = new RegExp(
			`\\.on\\(\\s*"${hook}"|^\\s*"${hook}",?\\s*$`,
		);
		const inside = (ranges.get(hook) ?? []).some(
			([start, end]) =>
				[...hunk.added.keys()].some((line) => line >= start && line <= end) ||
				[...hunk.deletedAfter].some((line) => line >= start && line < end),
		);
		if (
			inside ||
			[...hunk.removed, ...hunk.added.values()].some((text) =>
				registration.test(text),
			)
		)
			fired.push(hook);
	}
	return fired;
}

/**
 * `hookAnchorsFromRanges` over `source`, the post-image the diff names, or
 * `null` when that image does not carry the diff's own added text (a drifted
 * or renamed image): the caller decides what an unreadable file means.
 */
export function changedHookAnchors(source, hunk, anchorNames) {
	const lines = String(source).split(/\r?\n/);
	for (const [line, text] of hunk.added)
		if (lines[line - 1] !== text) return null;
	return hookAnchorsFromRanges(findHookRanges(source), hunk, anchorNames);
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
 * An anchored row names a literal file whose hook list (`findHookRanges`)
 * contains every anchor key; each anchor's families are a non-empty subset of
 * the row's. A key the file never registers would never fire, so the gate it
 * stands for would be silent (#3878 F11).
 */
function validateAnchors(glob, row, rootDir) {
	const errors = [];
	const anchors = row.anchors;
	if (!anchors || typeof anchors !== "object" || Array.isArray(anchors))
		return [`map.${glob} has no anchors object`];
	let hooks = new Set();
	try {
		hooks = new Set(
			findHookRanges(
				fs.readFileSync(path.join(rootDir, toPosix(glob)), "utf8"),
			).keys(),
		);
	} catch {
		errors.push(`map.${glob} anchors need a readable literal file`);
	}
	for (const [hook, list] of Object.entries(anchors)) {
		if (!/^[a-z_]+$/.test(hook))
			errors.push(`map.${glob} anchor ${hook} is not a hook name`);
		else if (hooks.size && !hooks.has(hook))
			errors.push(`map.${glob} anchor ${hook} is not registered in ${glob}`);
		if (!Array.isArray(list) || !list.length)
			errors.push(`map.${glob} anchor ${hook} needs a non-empty family array`);
		else
			for (const family of list)
				if (!row.families.includes(family))
					errors.push(
						`map.${glob} anchor ${hook} names ${family}, which is not in the row's families`,
					);
	}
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
 * body; an unmet row with fewer than `HUB_FAMILY_THRESHOLD` families is a
 * `gate-unmet` verdict, an unmet hub row a `hub-unmet` note. An anchored row
 * (`{ families, anchors }`) is judged on the families of the hooks in
 * `changedAnchors` (`<file>#<hook>`); when none fired the verdict is
 * `anchored-unfired` and carries the row's anchor names, so a caller that
 * cannot place hunks can tell that state apart from a computed no-fire and
 * say so instead of borrowing the lint's advisory (#5861).
 * `unmodelled` seams carry their advisory; a row the map cannot classify is
 * `malformed` or `unknown-family` and carries no line to write.
 */
export function classifyTlaCoverage({
	map,
	changedFiles = [],
	changedAnchors = [],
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
		// An anchored row is judged by the hooks a hunk landed in: the families
		// of the fired hooks gate; a file change that fired none is a note.
		const anchors = row?.anchors ?? {};
		const fired = Object.keys(anchors).filter((hook) =>
			matched.some((file) => changedAnchors.includes(`${file}#${hook}`)),
		);
		if (fired.length)
			list = [...new Set(fired.flatMap((hook) => anchors[hook] ?? []))];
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
		if (satisfied) {
			verdicts.push({ glob, matched, kind: "satisfied", families: list });
			continue;
		}
		if (row && !fired.length) {
			verdicts.push({
				glob,
				matched,
				kind: "anchored-unfired",
				families: list,
				anchors: Object.keys(anchors),
			});
			continue;
		}
		if (!row && list.length >= HUB_FAMILY_THRESHOLD) {
			verdicts.push({
				glob,
				matched,
				kind: "hub-unmet",
				families: list,
				advisories: [
					`TLA+ note: ${matched[0]} maps to ${list.length} families (${list.join(", ")}) and file-level matching cannot tell which your change moves; if it changes lifecycle, timing or identity behaviour, change a .tla/.cfg under one of them or add "TLA+ unaffected: <family> \u2014 <reason>" to the PR body (hunk-level matching is #3878).`,
				],
			});
			continue;
		}
		verdicts.push({ glob, matched, kind: "gate-unmet", families: list });
	}
	return verdicts;
}

/**
 * The lint's rendering of `classifyTlaCoverage`: one error per unmet gate row
 * and per unclassifiable row, one advisory per unmodelled file and per unmet
 * hub row. An anchored row that fired no hook prints the lint's note.
 */
export function evaluateTlaCoverage({
	map,
	changedFiles = [],
	changedAnchors = [],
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
		if (verdict.kind === "gate-unmet") {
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
		} else if (verdict.kind === "anchored-unfired") {
			advisories.add(
				`TLA+ note: ${verdict.matched[0]} changed outside its lifecycle hook handlers (${verdict.anchors.join(", ")}), so no hook gate applied; if the change moves lifecycle, timing or identity behaviour, change a .tla/.cfg under one of ${verdict.families.join(", ")} or add "TLA+ unaffected: <family> \u2014 <reason>" to the PR body (#3878).`,
			);
		}
	}
	return {
		errors: [...errors].sort(compareStrings),
		advisories: [...advisories].sort(compareStrings),
	};
}
