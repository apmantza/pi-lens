/**
 * #6167: every place production code states a carriage return is either
 * `normalizeToLF` (clients/host-edit-normalize.ts, the owner) or a registered
 * site with the reason it needs a different answer.
 *
 * Recurrence guarded: eighteen hand-written `.replace(/\r\n/g, "\n")` copies
 * kept a lone CR where the owner folds it, so one file reached the read
 * guard's preflight, the autopatches, the fix-run restore and the Cargo
 * reader as different text (tests/clients/line-ending-owner-consumers.test.ts
 * drives the cells). The fold had been "fixed" before (#1193, #257) and grew
 * back, because nothing refused the next copy.
 *
 * What the detector admits and what it refuses (AGENTS.md shape 69: a gate
 * admits a short list of known-good forms and refuses the rest):
 *
 * - Scope: the TypeScript under clients/, tools/, mcp/ and index.ts. The
 *   owner file is admitted whole. scripts/ is out of scope on purpose: its
 *   `.mjs` modules run before a build and cannot import the TS owner (the
 *   #2558 precedent in tests/config/escape-regexp-fold-sweep.test.ts).
 * - A site is a literal the parsed program holds, so a comment or a name in a
 *   title makes nothing. Four kinds, found on the AST and not by text:
 *   `regex`    a regex literal whose pattern states a CR (`\r`, `\x0d`,
 *              `\u000d`, `\u{d}`, `\cM`, the legacy octal `\015` or `\15`, or
 *              a raw CR);
 *   `string`   a string or template literal whose COOKED value holds a CR or
 *              states one to a RegExp (so `"\r\n"`, `'\x0d'`, `"\u000d"`
 *              and the RegExp-constructor spelling `new RegExp("\\r?\\n")`
 *              all read the same, and so do `replaceAll("\r\n", ...)`
 *              arguments and a constant that a later binding reads);
 *   `opaque`   a string literal the cooker cannot decode with certainty, which
 *              counts as a hit, never a pass;
 *   `number`   a numeric literal equal to 13, in any base (`13`, `0x0d`,
 *              `0o15`), for the `charCodeAt(i) === 13` and
 *              `String.fromCharCode(13)` spellings.
 * - Every other form refuses: a site that is neither in the owner nor in
 *   EXEMPT fails, an EXEMPT row whose count no longer matches fails (a new
 *   site beside a registered one, or a fixed one still registered), and a row
 *   without a reason fails.
 *
 * Does not prove: a CR reached through a value no literal spells (a CR read
 * from a file or the environment, or `10 + 3`), and the whitespace classes
 * (`\s`), which fold a CR without stating one. Those are not line-ending
 * decisions anyone writes down.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { cookedString } from "../support/cooked-literal.js";
import {
	assertNonEmptyScan,
	auditRegistry,
	listSourceFiles,
	readWalkedFile,
	relativePosix,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/** The one file that may state a CR for the fold: `normalizeToLF` lives here. */
const OWNER_FILE = "clients/host-edit-normalize.ts";

type SiteKind = "regex" | "string" | "opaque" | "number";

/** A CR stated at regex level: a raw CR or one of the escapes that spell it. */
function statesCarriageReturn(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char === "\r") return true;
		if (char !== "\\") continue;
		const next = text[i + 1];
		if (next === "r") return true;
		if (next === "c" && /[mM]/.test(text[i + 2] ?? "")) return true;
		// Legacy octal (`\015`, `\15`): up to three digits, the first 0-3. A bare
		// `\15` also reads as a group-15 backreference, which counts as a hit:
		// the gate refuses what it cannot rule out.
		const octal = /^(?:[0-3][0-7]{0,2}|[4-7][0-7]?)/.exec(text.slice(i + 1));
		if (octal && Number.parseInt(octal[0], 8) === 13) return true;
		if (next === "x" && /^0[dD]/.test(text.slice(i + 2, i + 4))) return true;
		if (
			next === "u" &&
			(/^000[dD]/.test(text.slice(i + 2, i + 6)) ||
				/^\{0*[dD]\}/.test(text.slice(i + 2)))
		)
			return true;
		i += 1;
	}
	return false;
}

/** The literal's text as the cooker reads it: fragments and escapes, no `${...}`. */
function literalSource(node: SgNode, quote: string): string {
	const parts = node
		.children()
		.filter((child) => {
			const kind = String(child.kind());
			return kind === "string_fragment" || kind === "escape_sequence";
		})
		.map((child) => child.text());
	return `${quote}${parts.join("")}${quote}`;
}

/** A template literal tagged `String.raw`. */
function isStringRaw(node: SgNode): boolean {
	if (String(node.kind()) !== "template_string") return false;
	const parent = node.parent();
	return (
		parent !== null &&
		String(parent.kind()) === "call_expression" &&
		parent.field("function")?.text() === "String.raw"
	);
}

/** Every carriage-return site in one TypeScript source, as `[kind, line]`. */
export function carriageReturnSites(source: string): Array<[SiteKind, number]> {
	const sites: Array<[SiteKind, number]> = [];
	const rootNode = parse(Lang.TypeScript, source).root();
	for (const node of rootNode.findAll({
		rule: {
			any: [
				{ kind: "regex" },
				{ kind: "string" },
				{ kind: "template_string" },
				{ kind: "number" },
			],
		},
	})) {
		const kind = String(node.kind());
		const line = node.range().start.line + 1;
		if (kind === "regex") {
			const pattern = node
				.children()
				.find((child) => String(child.kind()) === "regex_pattern");
			if (pattern && statesCarriageReturn(pattern.text()))
				sites.push(["regex", line]);
		} else if (kind === "number") {
			const value = Number(node.text().replace(/_/g, ""));
			if (value === 13) sites.push(["number", line]);
		} else if (isStringRaw(node)) {
			// `String.raw` keeps its escapes as written: `\r` is already the
			// regex-level spelling, and `\s` is no decoding error.
			if (statesCarriageReturn(literalSource(node, "")))
				sites.push(["string", line]);
		} else {
			const quote = kind === "string" ? node.text()[0] : "`";
			const cooked = cookedString(literalSource(node, quote ?? '"'));
			if (cooked === undefined) sites.push(["opaque", line]);
			else if (statesCarriageReturn(cooked)) sites.push(["string", line]);
		}
	}
	return sites;
}

const SCAN_ROOTS: ReadonlyArray<{ dir: string; floor: number }> = [
	{ dir: "clients", floor: 380 },
	{ dir: "tools", floor: 10 },
	{ dir: "mcp", floor: 3 },
];

/** `<file> <kind> x<count>`, one row per file and kind. */
function populationKeys(): { keys: string[]; scanned: number } {
	const files: string[] = [path.join(root, "index.ts")];
	for (const { dir, floor } of SCAN_ROOTS) {
		const found = listSourceFiles(path.join(root, dir), {
			extensions: [".ts"],
			skipDeclarations: true,
		});
		assertNonEmptyScan(`${dir}/ (.ts)`, found.length, floor);
		files.push(...found);
	}
	const keys: string[] = [];
	for (const file of files) {
		const rel = relativePosix(root, file);
		if (rel === OWNER_FILE) continue;
		const source = readWalkedFile(file);
		if (source === undefined) continue;
		const counts = new Map<SiteKind, number>();
		for (const [kind] of carriageReturnSites(source))
			counts.set(kind, (counts.get(kind) ?? 0) + 1);
		for (const [kind, count] of counts) keys.push(`${rel} ${kind} x${count}`);
	}
	return { keys: keys.sort(), scanned: files.length };
}

/**
 * Sites that keep their own answer, each with the reason it is not a fold of
 * line endings. One row per file and kind, keyed `<file> <kind> x<count>`: a new
 * site beside a registered one changes the count and reds, and a fixed site
 * still registered reds as stale. A reason that says "a lone CR is not a break"
 * names a deliberate difference from `normalizeToLF`, never an unexamined copy.
 */
const OUTPUT =
	"splits a tool, git or server output stream into lines: CRLF ends a line there and a lone CR does not";
const CONFIG =
	"reads a line-oriented config, manifest, log or marker file in its own format, where a lone CR is not a terminator";
const HOST_LINES =
	"indexes file text in the host read's line space (a line ends at LF and a CR before it is dropped), so numbers match what the agent read; a lone CR is deliberately not a break here";
const ANALYSIS =
	"reads file text for a count, a fingerprint or a first line and returns no position into it; a lone CR stays inside its line";
const SYMBOL_KIND =
	"13 is the LSP SymbolKind Variable (or a list member), not a carriage return";
const CHAR_CLASS =
	"a character class or character test that stops a capture or a scan at CR or LF (a refusal or a clip), not a line-ending fold";

const EXEMPT: Readonly<Record<string, string>> = {
	"clients/ast-grep-client.ts regex x5": OUTPUT,
	"clients/ast-grep-rule-manager.ts regex x2": CONFIG,
	"clients/bash-file-access.ts number x1":
		"0x0d is the `\r` entry of the shell's ANSI-C escape table, a value the shell spells, not a line-ending fold",
	"clients/bash-file-access.ts regex x1": OUTPUT,
	"clients/cache-observability.ts regex x1":
		"splits rendered finding text to read identities from it: display text, not file text, and no offset leaves it",
	"clients/cargo-manifest.ts string x1":
		"reads a raw TOML scalar the caller may not have folded (a pyproject section); TOML ends a line at LF or CRLF, so the triple-quote arm takes `\r?\n` and a lone CR is not TOML",
	"clients/complexity-client.ts regex x3": ANALYSIS,
	"clients/dead-code-client.ts regex x1": OUTPUT,
	"clients/diagnostic-dispositions.ts regex x3": HOST_LINES,
	"clients/dispatch/indent-detect.ts regex x1": ANALYSIS,
	"clients/dispatch/integration.ts regex x1": CONFIG,
	"clients/dispatch/pre-edit-seed.ts regex x1": HOST_LINES,
	"clients/dispatch/runners/actionlint.ts regex x1": OUTPUT,
	"clients/dispatch/runners/cpp-check.ts regex x2": OUTPUT,
	"clients/dispatch/runners/credo.ts number x1":
		"13 is a member of an ascending list of Credo priority numbers, not a carriage return",
	"clients/dispatch/runners/cue-vet.ts regex x2": OUTPUT,
	"clients/dispatch/runners/dart-analyze.ts regex x1": OUTPUT,
	"clients/dispatch/runners/dotnet-build.ts regex x1": OUTPUT,
	"clients/dispatch/runners/elixir-check.ts regex x1": OUTPUT,
	"clients/dispatch/runners/gleam-check.ts regex x2": OUTPUT,
	"clients/dispatch/runners/helm-lint.ts regex x2": OUTPUT,
	"clients/dispatch/runners/helm-render.ts regex x2": OUTPUT,
	"clients/dispatch/runners/javac.ts regex x1": OUTPUT,
	"clients/dispatch/runners/ktlint.ts regex x1": OUTPUT,
	"clients/dispatch/runners/taplo.ts regex x1": OUTPUT,
	"clients/dispatch/runners/utils/spawn-outcome.ts regex x1": OUTPUT,
	"clients/dispatch/runners/utils/tool-failure.ts regex x1": OUTPUT,
	"clients/dispatch/runners/zig-check.ts regex x1": OUTPUT,
	"clients/dispatch/suppress-writer.ts regex x1":
		"writes a suppression comment in the target line's own ending: it reads the line's trailing CR, which `lineEndingAtLine` ties to CRLF (a lone-CR file is LF there by design)",
	"clients/dispatch/suppress-writer.ts string x4":
		"writes a suppression comment in the target line's own ending: it reads the line's trailing CR, which `lineEndingAtLine` ties to CRLF (a lone-CR file is LF there by design)",
	"clients/file-role.ts regex x2": ANALYSIS,
	"clients/file-utils.ts regex x1": CONFIG,
	"clients/fix-worklog.ts regex x1": CONFIG,
	"clients/generated-artifacts.ts number x1":
		"measures mean line length in one pass: a CR adds no length and no position leaves the pass, so a lone CR is not a break there",
	"clients/git-tracked-ignore.ts regex x2": OUTPUT,
	"clients/govulncheck-client.ts regex x1": OUTPUT,
	"clients/hashline-anchor.ts number x2":
		"a rotate and a shift of 13 in the xxHash32 port, not a carriage return",
	"clients/hashline-anchor.ts regex x1":
		"ports upstream `canon`, which deletes every CR from a line before hashing: a key rule that drops a CR, not a fold; the anchor index itself is folded with normalizeToLF",
	"clients/import-specifiers.ts regex x2": CHAR_CLASS,
	"clients/indent-retarget.ts string x2":
		"picks the ending the replacement text already uses (CRLF when newText holds one) to join the retargeted lines: an output-ending choice, not a fold",
	"clients/installer/index.ts regex x2": CHAR_CLASS,
	"clients/installer/index.ts string x3":
		"writes a Windows `.cmd` shim, whose lines must end CRLF",
	"clients/line-alignment.ts regex x2": HOST_LINES,
	"clients/lsp/client.ts regex x1":
		"splits a language-server message into lines: CRLF ends a line there and a lone CR does not",
	"clients/lsp/content-scan.ts number x2":
		"counts the LSP terminator set (CRLF, lone CR, LF) for an LSP position: the LSP set on purpose, not the host's fold",
	"clients/lsp/content-scan.ts string x1":
		"counts the LSP terminator set (CRLF, lone CR, LF) for an LSP position: the LSP set on purpose, not the host's fold",
	"clients/lsp-document-symbols.ts number x1": SYMBOL_KIND,
	"clients/lsp/edits.ts regex x1":
		"LSP wire detail: an edit's inserted-line count uses the full LSP terminator set (CRLF, CR, LF), not the host's fold",
	"clients/lsp/edits.ts string x1":
		"LSP wire detail: a trailing CR is clamped out of a position, and an inserted-line count uses the full LSP terminator set, not the host's fold",
	"clients/lsp/launch.ts regex x1":
		"parses an npm `.cmd` shim, a Windows file whose lines end CRLF; a lone CR is not a terminator there",
	"clients/lsp/servers/dotnet.ts regex x1": CONFIG,
	"clients/middle-man-analysis.ts regex x1": ANALYSIS,
	"clients/module-report.ts regex x4": HOST_LINES,
	"clients/opengrep-client.ts regex x1": CHAR_CLASS,
	"clients/path-utils.ts regex x1": CONFIG,
	"clients/path-utils.ts string x1": CHAR_CLASS,
	"clients/prior-analysis-anchor.ts regex x2": HOST_LINES,
	"clients/project-changes.ts regex x1": CONFIG,
	"clients/project-conventions.ts regex x1": ANALYSIS,
	"clients/python-environment.ts regex x1": CONFIG,
	"clients/read-expansion.ts regex x1": HOST_LINES,
	"clients/read-guard.ts number x1":
		'the byte value the streaming line scan breaks at beside LF: the same terminator set as normalizeToLF (CRLF, lone CR, LF) over bytes, because the scan never builds the whole-file string; tests/clients/read-accounting-scan.test.ts holds it equal to `normalizeToLF(text).split("\\n")`',
	"clients/review-graph/builder.ts regex x1": ANALYSIS,
	"clients/review-graph/import-resolvers.ts regex x1": CHAR_CLASS,
	"clients/review-graph/workspace-modules.ts regex x1": CONFIG,
	"clients/runtime-turn.ts number x1":
		"13 bounds the English ordinal-suffix rule (11, 12, 13), not a carriage return",
	"clients/safe-spawn.ts regex x1":
		"refuses CR and LF in a `cmd.exe` argument (#817): a character class for a security refusal, not a fold",
	"clients/session-repository.ts regex x1": OUTPUT,
	// #6253: the two `[^\S\r\n\u2028\u2029]` line-start classes of the FAILED and
	// Failure: scans (SonarCloud S8786) read runner output, like the two before.
	"clients/test-runner-client.ts regex x4": OUTPUT,
	"clients/tool-config-presence.ts regex x2": CONFIG,
	"clients/tool-policy.ts string x3":
		"a shell lexer's line-comment end test (LF or CR): a character test over command text, not a fold",
	"clients/tree-sitter-symbol-extractor.ts regex x3":
		"reads a node's own text (a doc comment, a first line, an import specifier capture) the grammar produced; no offset into the file leaves it",
	"clients/word-index.ts regex x4": HOST_LINES,
	"tools/lens-diagnostic-mark.ts regex x1": HOST_LINES,
	"tools/lsp-navigation.ts number x1": SYMBOL_KIND,
	"tools/lsp-navigation.ts regex x2": HOST_LINES,
	"tools/lsp-structured-output.ts regex x2": OUTPUT,
};

describe("line-ending decisions have one owner (#6167)", () => {
	it(
		"states a CR only through normalizeToLF or a registered site",
		() => {
			const { keys, scanned } = populationKeys();
			const audit = auditRegistry({
				sweepName: "line-ending-owner census",
				flagged: keys,
				registered: [],
				exemptions: EXEMPT,
				minFlagged: 1,
				scannedCount: scanned,
				minScanned: 400,
				remediation:
					'Call normalizeToLF (clients/host-edit-normalize.ts) instead of a new `.replace(/\\r\\n/g, "\\n")`, a lone-CR-blind split or a CR literal. If this site needs a different answer (a byte-exact offset, an LSP terminator set, a subprocess stream), add its row to EXEMPT with the reason.',
			});
			expect(audit.problems, audit.problems.join("\n\n")).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// The detector's own positive controls: every spelling a copy of the fold
	// has used, or could use without a `.replace(/\r\n/g` token, must read as a
	// site. A plant that stays green here is a spelling the gate walks around
	// (shape 69).
	it.each([
		["a replace with a regex literal", 'x.replace(/\\r\\n/g, "\\n");', "regex"],
		["a lone-CR-blind split", "x.split(/\\r?\\n/);", "regex"],
		[
			"an aliased regex, used elsewhere",
			'const CRLF = /\\r\\n/g;\nx.replace(CRLF, "\\n");',
			"regex",
		],
		["a replaceAll with a string", 'x.replaceAll("\\r\\n", "\\n");', "string"],
		["a replaceAll with a hex escape", "x.replaceAll('\\x0d', '');", "string"],
		["a unicode escape", 'const a = "\\u000d";', "string"],
		["a braced unicode escape", 'const a = "\\u{d}";', "string"],
		[
			"the RegExp constructor, doubly escaped",
			'new RegExp("\\\\r?\\\\n", "g");',
			"string",
		],
		["RegExp called without new", 'RegExp("\\\\x0d");', "string"],
		["a template literal", "const a = `a${b}\\r`;", "string"],
		["String.raw", "const a = String.raw`\\r\\n`;", "string"],
		[
			"a constant a later binding reads",
			'const nl = "\\r";\nconst re = new RegExp(nl + "?\\\\n");',
			"string",
		],
		[
			"a fold behind an arrow function",
			'const fold = (s: string) => s.replaceAll("\\r\\n", "\\n");',
			"string",
		],
		[
			"a control-letter escape the cooker cannot read",
			'const a = "\\cM";',
			"opaque",
		],
		["a regex unicode escape", "x.split(/\\u000d/);", "regex"],
		["a regex hex escape", "x.split(/\\x0d/);", "regex"],
		["a regex control-letter escape", "x.split(/\\cM/);", "regex"],
		["a regex braced unicode escape", "x.split(/\\u{d}/u);", "regex"],
		["a regex legacy octal escape", "x.split(/\\015\\n/);", "regex"],
		["a regex short legacy octal escape", "x.split(/\\15/);", "regex"],
		[
			"the RegExp constructor with a legacy octal escape",
			'new RegExp("\\\\015", "g");',
			"string",
		],
		[
			"String.raw with a short legacy octal escape",
			"String.raw`\\15`;",
			"string",
		],
		[
			"a doubly escaped unicode escape",
			'new RegExp("\\\\u000d", "g");',
			"string",
		],
		["a separated numeric literal", "if (code === 1_3) skip();", "number"],
		["a character code", "const cr = String.fromCharCode(13);", "number"],
		["a hex character code", "if (code === 0x0d) skip();", "number"],
		["an octal character code", "if (code === 0o15) skip();", "number"],
	] as const)("sees %s", (_name, source, kind) => {
		expect(carriageReturnSites(source).map(([found]) => found)).toContain(kind);
	});

	// Recurrence guarded: the first cut listed the escapes its author knew and
	// missed the legacy octal `\015` and `\15` (#6204 review F1). The regex
	// engine is the oracle here, not a second list: every numeric spelling of a
	// character the engine reads as CR must read as a site, and no other must.
	it("agrees with the regex engine on every numeric escape of a CR", () => {
		const disagreements: string[] = [];
		let checked = 0;
		const check = (token: string, flags = "") => {
			checked += 1;
			const engine = new RegExp(`^${token}$`, flags).test("\r");
			if (engine !== statesCarriageReturn(token)) disagreements.push(token);
		};
		for (const one of "01234567") check(`\\${one}`);
		for (const first of "01234567")
			for (const second of "01234567") {
				check(`\\${first}${second}`);
				for (const third of "01234567") check(`\\${first}${second}${third}`);
			}
		for (let code = 0; code < 256; code++) {
			const hex = code.toString(16).padStart(2, "0");
			check(`\\x${hex}`);
			check(`\\x${hex.toUpperCase()}`);
		}
		for (let code = 0; code < 0x10000; code++)
			check(`\\u${code.toString(16).padStart(4, "0")}`);
		for (const upper of ["000D", "000d", "000D"]) check(`\\u${upper}`);
		for (const letter of "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
			check(`\\c${letter}`);
		for (const body of ["d", "D", "0d", "00000d", "00000D", "a", "0", "10ffff"])
			check(`\\u{${body}}`, "u");
		check("\\r");
		expect(disagreements).toEqual([]);
		// 584 octal, 512 hex, 65536 unicode, 52 control and 8 braced spellings.
		expect(checked).toBeGreaterThan(66000);
	});

	// What must stay quiet, so the gate does not red on prose or on text that
	// merely resembles a CR.
	it.each([
		[
			"a comment that quotes the fold",
			'// x.replace(/\\r\\n/g, "\\n")\nconst a = 1;',
		],
		["a block comment", '/* "\\r\\n" */ const a = 1;'],
		["a whitespace class", "x.replace(/\\s+/g, ' ');"],
		["an escaped backslash then r", "const a = /\\\\r/;"],
		["a path with a backslash", 'const a = "C:\\\\\\\\src";'],
		["a number that is not 13", "const a = 12 + 31;"],
		["a backreference", "x.replace(/(['\"])a\\1/g, '');"],
		["a legacy octal that is not a CR", "x.split(/\\012|\\0/);"],
	])("stays quiet on %s", (_name, source) => {
		expect(carriageReturnSites(source)).toEqual([]);
	});

	// The registry half: a new site in a registered file, and a row whose site
	// is gone, are both refused (the counts are in the key).
	it("refuses a new site beside a registered one and a stale row", () => {
		const registered = Object.keys(EXEMPT)[0] as string;
		const grown = registered.replace(/x(\d+)$/, (_m, n) => `x${Number(n) + 1}`);
		const audit = auditRegistry({
			sweepName: "line-ending-owner census",
			flagged: [grown],
			registered: [],
			exemptions: { [registered]: "a reason long enough to count" },
			minFlagged: 1,
		});
		expect(audit.unaccounted).toEqual([grown]);
		expect(audit.staleExemptions).toEqual([registered]);
	});

	it("keeps the owner as the one place the fold is written", () => {
		const owner = readWalkedFile(path.join(root, OWNER_FILE)) ?? "";
		expect(carriageReturnSites(owner).map(([kind]) => kind)).toContain("regex");
		expect(owner).toContain("export function normalizeToLF");
	});
});
