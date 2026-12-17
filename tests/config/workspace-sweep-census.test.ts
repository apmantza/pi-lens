/**
 * #6236: the workspace diagnostics sweep lives in `WorkspaceSweep`
 * (`clients/lsp/workspace-sweep.ts`) behind `WorkspaceSweepHost`.
 *
 * Invariants enforced (fail-closed allow-list, AGENTS.md shape 69):
 * 1. `clients/lsp/workspace-sweep.ts` admits only top-level `import`,
 *    `import type`, and `export ... from` with one plain decoded string
 *    literal resolving outside `clients/lsp/index.(ts|js)`; every other
 *    import/export form, module-loader identifier reference, `import(...)`,
 *    `import.meta`, or parser ERROR is a hit.
 * 2. `clients/lsp/index.ts` has exactly one `new WorkspaceSweep(...)` host
 *    implementation, holds none of the sweep's former helpers/constants, and
 *    reaches `this.workspaceSweep` only through its admitted public entries.
 *
 * Does not prove: that `clients/lsp/index.ts` cannot grow a second sweep
 * implementation under unrelated names, or that another file does not import
 * `index.ts` indirectly.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

const SWEEP_FILE = "clients/lsp/workspace-sweep.ts";
const SERVICE_FILE = "clients/lsp/index.ts";
const SWEEP_CLASS = "WorkspaceSweep";
const SWEEP_FIELD = "workspaceSweep";
const SWEEP_DIR = path.posix.dirname(SWEEP_FILE);
const INDEX_BASENAME = /^index(?:\.[cm]?[jt]s)?$/;

/** The entries `LSPService` may call on its `WorkspaceSweep`. */
const SWEEP_ENTRIES: ReadonlySet<string> = new Set([
	"ensureWarmForSweep",
	"runWorkspaceDiagnostics",
]);

/** Any reference to these identifiers is a module-loader position. */
const FORBIDDEN_MODULE_IDENTIFIERS: ReadonlySet<string> = new Set([
	"require",
	"module",
	"exports",
	"createRequire",
	"globalThis",
	"__non_webpack_require__",
]);

/** Former sweep internals that moved out of `clients/lsp/index.ts`. */
const FORMER_SWEEP_MEMBERS: ReadonlySet<string> = new Set([
	"runWorkspaceDiagnosticsSwept",
	"tryWorkspacePull",
	"WORKSPACE_DIAGNOSTICS_CONCURRENCY",
	"WORKSPACE_SWEEP_PREOPEN_CHUNK_SIZE",
	"WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS",
	"SCOPED_DEPENDENCY_TOUCH_MAX",
	"SWEEP_REASON_FOR_CAUSE",
	"warmupTimeoutMs",
	"warmupRetryBackoffMs",
	"workspacePullBudgetMs",
	"DEFAULT_MAX_WORKSPACE_DIAGNOSTIC_FILES",
]);

const NAME_KINDS = [
	"identifier",
	"property_identifier",
	"private_property_identifier",
	"shorthand_property_identifier",
	"shorthand_property_identifier_pattern",
	"type_identifier",
	"string_fragment",
] as const;

function kindOf(node: SgNode | null | undefined): string {
	return node ? String(node.kind()) : "";
}

function sameNode(a: SgNode | null | undefined, b: SgNode): boolean {
	if (!a) return false;
	const ra = a.range();
	const rb = b.range();
	return ra.start.index === rb.start.index && ra.end.index === rb.end.index;
}

function decodeStringLiteral(text: string): string | null {
	if (text.length < 2) return null;
	const quote = text[0];
	if ((quote !== '"' && quote !== "'") || text[text.length - 1] !== quote)
		return null;
	const body = text.slice(1, -1);
	let out = "";
	for (let i = 0; i < body.length; i += 1) {
		const ch = body[i]!;
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		i += 1;
		if (i >= body.length) return null;
		const esc = body[i]!;
		switch (esc) {
			case "n":
				out += "\n";
				break;
			case "r":
				out += "\r";
				break;
			case "t":
				out += "\t";
				break;
			case "b":
				out += "\b";
				break;
			case "f":
				out += "\f";
				break;
			case "v":
				out += "\v";
				break;
			case "0":
				if (/\d/.test(body[i + 1] ?? "")) return null;
				out += "\0";
				break;
			case "'":
				out += "'";
				break;
			case '"':
				out += '"';
				break;
			case "`":
				out += "`";
				break;
			case "\\":
				out += "\\";
				break;
			case "\n":
				break;
			case "\r":
				if (body[i + 1] === "\n") i += 1;
				break;
			case "x": {
				const hex = body.slice(i + 1, i + 3);
				if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
				out += String.fromCharCode(parseInt(hex, 16));
				i += 2;
				break;
			}
			case "u": {
				if (body[i + 1] === "{") {
					const close = body.indexOf("}", i + 2);
					if (close < 0) return null;
					const hex = body.slice(i + 2, close);
					if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return null;
					const cp = parseInt(hex, 16);
					if (cp > 0x10ffff) return null;
					out += String.fromCodePoint(cp);
					i = close;
				} else {
					const hex = body.slice(i + 1, i + 5);
					if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
					out += String.fromCharCode(parseInt(hex, 16));
					i += 4;
				}
				break;
			}
			default:
				return null;
		}
	}
	return out;
}

/** Decode JavaScript unicode escapes in an identifier spelling. */
function decodeIdentifierName(text: string): string {
	return text.replace(
		/\\u(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/g,
		(whole: string, braced?: string, plain?: string) => {
			const cp = parseInt(braced ?? plain ?? "", 16);
			return cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
		},
	);
}

function resolvesToIndexModule(specifier: string): boolean {
	if (!specifier.startsWith(".") && !specifier.startsWith("/")) return false;
	let bare = specifier.replace(/[?#].*$/, "");
	if (bare.includes("%")) {
		try {
			bare = decodeURIComponent(bare);
		} catch {
			return true;
		}
	}
	bare = bare.replace(/\\/g, "/");
	const normalized = path.posix.normalize(
		bare.startsWith("/") ? bare : path.posix.join(SWEEP_DIR, bare),
	);
	const dir = path.posix.dirname(normalized);
	const base = path.posix.basename(normalized);
	if (!INDEX_BASENAME.test(base)) return false;
	if (bare.startsWith("/")) return dir.endsWith(`/${SWEEP_DIR}`);
	return dir === SWEEP_DIR;
}

function admitOrHitSpecifier(
	hits: string[],
	specNode: SgNode | null | undefined,
	form: string,
	line: number,
): void {
	if (!specNode) {
		hits.push(`${line}: ${form} without a plain string literal`);
		return;
	}
	if (kindOf(specNode) !== "string") {
		hits.push(`${line}: non-literal ${form} ${specNode.text()}`);
		return;
	}
	const decoded = decodeStringLiteral(specNode.text());
	if (decoded === null) {
		hits.push(`${line}: undecodable ${form} ${specNode.text()}`);
		return;
	}
	if (resolvesToIndexModule(decoded)) {
		hits.push(`${line}: ${form} resolves to index (${specNode.text()})`);
	}
}

/**
 * Allow-list scan of a TypeScript module: only top-level `import`,
 * `import type`, and `export ... from` with one plain decoded string literal
 * resolving outside `clients/lsp/index` are admitted. Every other module
 * loader position is a hit.
 */
export function indexImportHits(source: string): string[] {
	const program = parse(Lang.TypeScript, source).root();
	const hits: string[] = [];

	// Parser ERROR is not admitted: a malformed import form must not slip
	// through as an unclassified node.
	for (const node of program.findAll({ rule: { kind: "ERROR" } })) {
		hits.push(`${node.range().start.line + 1}: unparsed syntax ${node.text()}`);
	}

	for (const node of program.findAll({ rule: { kind: "import_statement" } })) {
		const line = node.range().start.line + 1;
		const src = node.field("source");
		if (!src) {
			hits.push(
				`${line}: import without a plain string literal ${node.text()}`,
			);
			continue;
		}
		admitOrHitSpecifier(hits, src, "static import", line);
	}

	for (const node of program.findAll({ rule: { kind: "export_statement" } })) {
		const src = node.field("source");
		if (src) {
			admitOrHitSpecifier(hits, src, "re-export", node.range().start.line + 1);
		} else if (node.children().some((child) => kindOf(child) === "from")) {
			hits.push(
				`${node.range().start.line + 1}: re-export without a plain string literal ${node.text()}`,
			);
		}
	}

	for (const node of program.findAll({ rule: { kind: "call_expression" } })) {
		if (kindOf(node.field("function")) === "import") {
			hits.push(
				`${node.range().start.line + 1}: dynamic import ${node.text()}`,
			);
		}
	}

	for (const node of program.findAll({ rule: { kind: "meta_property" } })) {
		hits.push(`${node.range().start.line + 1}: ${node.text()}`);
	}

	for (const kind of NAME_KINDS) {
		if (kind === "string_fragment") continue;
		for (const token of program.findAll({ rule: { kind } })) {
			const name = decodeIdentifierName(token.text());
			if (FORBIDDEN_MODULE_IDENTIFIERS.has(name)) {
				hits.push(
					`${token.range().start.line + 1}: forbidden module identifier \`${token.text()}\``,
				);
			}
		}
	}

	return hits.sort();
}

function resolveConstantString(node: SgNode | null | undefined): string | null {
	if (!node) return null;
	const kind = kindOf(node);
	if (kind === "string") return decodeStringLiteral(node.text());
	if (
		kind === "parenthesized_expression" ||
		kind === "as_expression" ||
		kind === "satisfies_expression" ||
		kind === "non_null_expression"
	) {
		const named = node.children().filter((child) => child.isNamed());
		return named.length >= 1 ? resolveConstantString(named[0]) : null;
	}
	if (kind === "binary_expression") {
		const named = node.children().filter((child) => child.isNamed());
		if (named.length !== 2) return null;
		if (!node.children().some((child) => child.text() === "+")) return null;
		const left = resolveConstantString(named[0]);
		if (left === null) return null;
		const right = resolveConstantString(named[1]);
		if (right === null) return null;
		return left + right;
	}
	return null;
}

function collectServiceTypedNames(program: SgNode): Set<string> {
	const names = new Set<string>();
	const candidates: Array<{
		name: string;
		typeText: string;
		value: SgNode | null | undefined;
	}> = [];
	for (const decl of program.findAll({
		rule: { kind: "variable_declarator" },
	})) {
		const name = decl.field("name");
		if (!name || kindOf(name) !== "identifier") continue;
		candidates.push({
			name: name.text(),
			typeText: decl.field("type")?.text() ?? "",
			value: decl.field("value"),
		});
	}
	for (const kind of ["required_parameter", "optional_parameter"] as const) {
		for (const param of program.findAll({ rule: { kind } })) {
			const typeText = param.field("type")?.text() ?? "";
			if (!/\bLSPService\b/.test(typeText)) continue;
			const id = param
				.children()
				.find((child) => kindOf(child) === "identifier");
			if (id) names.add(id.text());
		}
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const candidate of candidates) {
			if (names.has(candidate.name)) continue;
			if (
				/\bLSPService\b/.test(candidate.typeText) ||
				isThisOrServiceExpression(candidate.value, names)
			) {
				names.add(candidate.name);
				changed = true;
			}
		}
	}
	return names;
}

function isThisOrServiceExpression(
	node: SgNode | null | undefined,
	serviceNames: ReadonlySet<string>,
): boolean {
	if (!node) return false;
	const kind = kindOf(node);
	if (kind === "this") return true;
	if (kind === "identifier") {
		return serviceNames.has(node.text()) || node.text() === "LSPService";
	}
	if (
		kind === "parenthesized_expression" ||
		kind === "as_expression" ||
		kind === "satisfies_expression" ||
		kind === "non_null_expression"
	) {
		const named = node.children().filter((child) => child.isNamed());
		return named.length >= 1
			? isThisOrServiceExpression(named[0], serviceNames)
			: false;
	}
	if (kind === "call_expression") {
		const fn = node.field("function")?.text() ?? "";
		return fn === "getLSPService" || fn === "peekLSPService";
	}
	if (kind === "new_expression") {
		return node.field("constructor")?.text() === "LSPService";
	}
	if (kind === "member_expression" || kind === "subscript_expression") {
		return isThisOrServiceExpression(node.field("object"), serviceNames);
	}
	return false;
}

function serviceComputedAccessHits(
	program: SgNode,
	serviceNames: ReadonlySet<string>,
): string[] {
	const hits: string[] = [];
	for (const node of program.findAll({
		rule: { kind: "subscript_expression" },
	})) {
		const object = node.field("object");
		if (!isThisOrServiceExpression(object, serviceNames)) continue;
		const line = node.range().start.line + 1;
		const index = node.field("index");
		if (!index) {
			hits.push(`${line}: computed access without an index`);
			continue;
		}
		if (kindOf(index) === "template_string") {
			hits.push(`${line}: template-literal computed access ${node.text()}`);
			continue;
		}
		const key = resolveConstantString(index);
		if (key === null) {
			hits.push(`${line}: unresolvable computed access ${node.text()}`);
		} else if (key === SWEEP_FIELD) {
			hits.push(`${line}: computed access to \`${SWEEP_FIELD}\``);
		} else if (FORMER_SWEEP_MEMBERS.has(key)) {
			hits.push(`${line}: computed access to former sweep member \`${key}\``);
		}
	}
	return hits;
}

function isThisSweep(
	access: SgNode | null | undefined,
	source: string,
): boolean {
	if (
		kindOf(access) !== "member_expression" ||
		access?.field("property")?.text() !== SWEEP_FIELD
	) {
		return false;
	}
	if (kindOf(access?.field("object")) === "this") return true;
	// Tree-sitter-typescript error recovery after an earlier inline `import()`
	// type can wrap `return this` in an ERROR sibling; verify the source text
	// immediately preceding `.workspaceSweep` is literally `this`.
	const prop = access?.field("property");
	if (!prop) return false;
	const beforeProp = source.slice(
		Math.max(0, prop.range().start.index - 16),
		prop.range().start.index,
	);
	return /(?:^|[^\w$])this\s*\.\s*$/.test(beforeProp);
}

function isAdmittedSweepUse(token: SgNode, source: string): boolean {
	const parent = token.parent();
	// `private readonly workspaceSweep: WorkspaceSweep;`
	if (kindOf(parent) === "public_field_definition") {
		return sameNode(parent?.field("name"), token);
	}
	if (kindOf(token) !== "property_identifier" || !isThisSweep(parent, source)) {
		return false;
	}
	const above = parent?.parent();
	// `this.workspaceSweep = new WorkspaceSweep(...)`
	if (
		kindOf(above) === "assignment_expression" &&
		sameNode(above?.field("left"), parent as SgNode)
	) {
		const right = above?.field("right");
		return (
			kindOf(right) === "new_expression" &&
			right?.field("constructor")?.text() === SWEEP_CLASS
		);
	}
	// `this.workspaceSweep.<entry>(...)`
	if (!above || kindOf(above) !== "member_expression") {
		return false;
	}
	const obj = above?.field("object");
	if (!obj || obj.range().end.index !== (parent as SgNode).range().end.index) {
		return false;
	}
	const member = above?.field("property");
	const call = above?.parent();
	const callee = call?.field("function");
	return (
		kindOf(member) === "property_identifier" &&
		SWEEP_ENTRIES.has(member?.text() ?? "") &&
		kindOf(call) === "call_expression" &&
		callee !== null &&
		callee !== undefined &&
		callee.range().end.index === above.range().end.index
	);
}

export function serviceSweepCensusHits(source: string): string[] {
	const program = parse(Lang.TypeScript, source).root();
	const hits: string[] = [];
	for (const kind of NAME_KINDS) {
		for (const token of program.findAll({ rule: { kind } })) {
			const text = token.text();
			const line = token.range().start.line + 1;
			if (FORMER_SWEEP_MEMBERS.has(text)) {
				hits.push(`${line}: former sweep member \`${text}\``);
			} else if (text === SWEEP_FIELD && !isAdmittedSweepUse(token, source)) {
				hits.push(`${line}: unrecognized \`${SWEEP_FIELD}\` use`);
			}
		}
	}
	hits.push(
		...serviceComputedAccessHits(program, collectServiceTypedNames(program)),
	);
	return hits.sort();
}

describe("#6236 workspace-sweep boundary census", () => {
	const sweepSource = fs.readFileSync(path.join(root, SWEEP_FILE), "utf8");
	const serviceSource = fs.readFileSync(path.join(root, SERVICE_FILE), "utf8");

	it("workspace-sweep.ts imports nothing from index.ts", () => {
		expect(indexImportHits(sweepSource)).toEqual([]);
	});

	it("LSPService constructs WorkspaceSweep exactly once and holds no former sweep internals", () => {
		expect(serviceSweepCensusHits(serviceSource)).toEqual([]);
		const program = parse(Lang.TypeScript, serviceSource).root();
		const news = program
			.findAll({ rule: { kind: "new_expression" } })
			.filter((n) => n.field("constructor")?.text() === SWEEP_CLASS);
		expect(news).toHaveLength(1);
	});

	it("LSPService calls every admitted WorkspaceSweep entry", () => {
		const program = parse(Lang.TypeScript, serviceSource).root();
		const called = new Set(
			program
				.findAll({
					rule: { kind: "property_identifier", regex: `^${SWEEP_FIELD}$` },
				})
				.filter((token) => isAdmittedSweepUse(token, serviceSource))
				.map((token) => token.parent()?.parent()?.field("property")?.text())
				.filter((name): name is string => name !== undefined),
		);
		expect([...called].sort()).toEqual([...SWEEP_ENTRIES].sort());
	});
});

describe("#6236 census detectors (shape 69 fail-closed)", () => {
	it.each([
		["static value import", 'import { LSPService } from "./index.js";'],
		[
			"static type import",
			'import type { LSPTouchFileOptions } from "./index.js";',
		],
		["re-export from index", 'export { LSPService } from "./index.js";'],
		[
			"dynamic import literal",
			'async function f() { return import("./index.js"); }',
		],
		[
			"dynamic import via alias/variable",
			'const mod = "./index.js"; async function f() { return import(mod); }',
		],
		[
			"dynamic import via concat",
			'async function f() { return import("./in" + "dex.js"); }',
		],
		["require literal", 'const m = require("./index.js");'],
		["require via binding", 'const p = "./index.js"; const m = require(p);'],
		["import() type", 'type T = import("./index.js").LSPService;'],
		["import-equals require literal", 'import x = require("./index.js");'],
		[
			"import-equals via binding",
			'const p = "./index.js"; import x = require(p);',
		],
		["side-effect import", 'import "./index.js";'],
		[
			"escaped static import specifier",
			'import { X } from "./\\u0069ndex.js";',
		],
		["escaped re-export specifier", 'export { X } from "./\\u0069ndex.js";'],
		[
			"escaped dynamic import specifier",
			'async function f() { return import("./\\u0069ndex.js"); }',
		],
		["escaped require specifier", 'const m = require("./\\u0069ndex.js");'],
		[
			"template-literal dynamic import",
			"async function f() { return import(`./index.js`); }",
		],
		["template-literal require", "const m = require(`./index.js`);"],
		["normalized import path", 'import { X } from "./sub/../index.js";'],
		["parent-relative index import", 'import { X } from "../lsp/index.js";'],
		[
			"template-literal import-equals require",
			"import x = require(`./index.js`);",
		],
		[
			"non-literal dynamic import of a sibling",
			"async function f() { return import(`./client.js`); }",
		],
		["non-literal require of a sibling", "const m = require(`./client.js`);"],
		["parenthesized require", '(require)("./index.js");'],
		["module.require call", 'module.require("./index.js");'],
		["require.resolve call", 'require.resolve("./index.js");'],
		["module subscript require", 'module["require"]("./index.js");'],
		["aliased require", 'const load = require; load("./index.js");'],
		[
			"destructured require",
			'const { require: load } = module; load("./index.js");',
		],
		[
			"createRequire",
			'const load = createRequire(import.meta.url); load("./index.js");',
		],
		["globalThis subscript require", 'globalThis["require"]("./index.js");'],
		["escaped require identifier", 'const r = \\u0072equire("./index.js");'],
		["exports binding", "exports.load = require;"],
		[
			"webpack require identifier",
			'const load = __non_webpack_require__("./index.js");',
		],
		["import.meta", "const here = import.meta.url;"],
		[
			"import-equals require of a sibling",
			'import y = require("./server-traits.js");',
		],
	])("refuses %s in workspace-sweep.ts", (_label, src) => {
		expect(indexImportHits(src)).not.toEqual([]);
	});

	it("admits non-index sibling imports", () => {
		const src = [
			'import type { LSPClientInfo } from "./client.js";',
			'import { isAuxiliary } from "./server-traits.js";',
			'import { X } from "./\\u0063lient.js";',
			'export { Y } from "./client.js";',
		].join("\n");
		expect(indexImportHits(src)).toEqual([]);
	});

	const wrap = (body: string): string =>
		`class LSPService {\n\tprivate readonly workspaceSweep: WorkspaceSweep;\n${body}\n}`;

	it.each([
		["a former sweep helper", "private async tryWorkspacePull() {}"],
		["a former sweep constant", "const WORKSPACE_DIAGNOSTICS_CONCURRENCY = 8;"],
		[
			"an aliased workspaceSweep",
			"f() { const s = this.workspaceSweep; s.runWorkspaceDiagnostics(x); }",
		],
		["a computed member access", "f() { this.workspaceSweep[name](x); }"],
		[
			"an unlisted member call",
			"f() { this.workspaceSweep.tryWorkspacePull(x); }",
		],
		["workspaceSweep passed as a value", "f() { use(this.workspaceSweep); }"],
		[
			"an entry read without calling",
			"f() { const fn = this.workspaceSweep.runWorkspaceDiagnostics; }",
		],
		[
			"a string naming a former sweep member",
			'f() { (this as any)["tryWorkspacePull"](); }',
		],
		[
			"a concatenated workspaceSweep key",
			'f() { use(this["work" + "spaceSweep"]); }',
		],
		[
			"a concatenated sweep field and admitted entry",
			'f() { this["workspace" + "Sweep"]["runWorkspaceDiagnostics"](x); }',
		],
		[
			"a concatenated sweep field and former member",
			'f() { this["workspace" + "Sweep"]["try" + "WorkspacePull"](x); }',
		],
		[
			"a template-literal workspaceSweep key",
			"f() { use(this[`workspaceSweep`]); }",
		],
		[
			"a template-literal key with a substitution",
			'f() { const part = "Sweep"; use(this[`workspace${part}`]); }',
		],
		[
			"a template-literal former member key",
			"f() { (this as any)[`tryWorkspacePull`](); }",
		],
		[
			"a dynamic identifier key",
			'f() { const key = "workspaceSweep"; use(this[key]); }',
		],
		[
			"a parenthesized as-any concatenated key",
			'f() { use((this as any)["work" + "spaceSweep"]); }',
		],
		[
			"a concatenated former member on an LSPService-typed local",
			'f() { const s: LSPService = this; s["try" + "WorkspacePull"](); }',
		],
		[
			"a concatenated key on getLSPService()",
			'f() { use(getLSPService()["work" + "spaceSweep"]); }',
		],
		[
			"a dynamic identifier key with no literal name",
			"f() { use(this[key]); }",
		],
		[
			"a template-literal key for an unrelated member",
			"f() { use(this[`notSweep`]); }",
		],
		[
			"a parenthesized constant key naming a former member",
			'f() { use(this[("try" + "WorkspacePull")]); }',
		],
		[
			"a concatenated former member on an alias of this",
			'f() { const s = this; s["try" + "WorkspacePull"](); }',
		],
		[
			"a non-null assertion key with a substitution",
			'f() { const part = "Sweep"; use((this!)[`workspace${part}`]); }',
		],
	])("refuses %s in clients/lsp/index.ts", (_label, body) => {
		expect(serviceSweepCensusHits(wrap(body))).not.toEqual([]);
	});

	it("admits plain constant computed accesses outside the sweep members", () => {
		expect(
			serviceSweepCensusHits(wrap('f() { use(this["notSweep"]); }')),
		).toEqual([]);
		expect(
			serviceSweepCensusHits(wrap('f() { use(this["not" + "Sweep"]); }')),
		).toEqual([]);
	});
});
