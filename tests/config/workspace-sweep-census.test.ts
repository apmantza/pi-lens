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

const WRAPPER_KINDS = new Set([
	"parenthesized_expression",
	"as_expression",
	"satisfies_expression",
	"non_null_expression",
]);

/** Named narrow receivers table B admits; direct declaring modules only. */
const NAMED_RECEIVER_CALLS = new Map([
	[
		"classifyCascadeWaitTier",
		{
			modules: new Set([
				"clients/lsp/cascade-tier",
				"clients/lsp/wait-policy/classification",
			]),
			argumentIndex: 0,
		},
	],
]);
const NAMED_RECEIVER_PROPERTIES = new Set(["watchedFileSink"]);
const ADMITTED_HOST_CONSTRUCTION_SITES = new Set(["clients/lsp/index.ts:1072"]);
type ImportBinding = { moduleStem: string; importedName: string };

function collectImportBindings(program: SgNode): Map<string, ImportBinding> {
	const bindings = new Map<string, ImportBinding>();
	for (const stmt of program.findAll({ rule: { kind: "import_statement" } })) {
		if (/^import\s+type\b/.test(stmt.text())) continue;
		const src = stmt.field("source");
		const decoded = src ? decodeStringLiteral(src.text()) : null;
		if (!decoded?.startsWith(".")) continue;
		const stem = path.posix
			.normalize(path.posix.join(SWEEP_DIR, decoded.replace(/[?#].*$/, "")))
			.replace(/\.[cm]?[jt]sx?$/, "");
		for (const spec of stmt.findAll({ rule: { kind: "import_specifier" } })) {
			const imported = spec.field("name")?.text();
			if (!imported) continue;
			bindings.set(spec.field("alias")?.text() ?? imported, {
				moduleStem: stem,
				importedName: imported,
			});
		}
	}
	return bindings;
}

function collectServiceLocals(program: SgNode): Set<string> {
	const names = new Set<string>();
	for (const kind of [
		"variable_declarator",
		"required_parameter",
		"optional_parameter",
	] as const)
		for (const node of program.findAll({ rule: { kind } })) {
			if (!/\bLSPService\b/.test(node.field("type")?.text() ?? "")) continue;
			const id =
				kind === "variable_declarator"
					? node.field("name")
					: node.children().find((c) => kindOf(c) === "identifier");
			if (id && kindOf(id) === "identifier") names.add(id.text());
		}
	return names;
}

function collectServiceOccurrences(
	program: SgNode,
	names: ReadonlySet<string>,
): SgNode[] {
	const seen = new Set<string>();
	const out: SgNode[] = [];
	const add = (n: SgNode): void => {
		const r = n.range();
		const key = `${r.start.index}-${r.end.index}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push(n);
	};
	for (const n of program.findAll({ rule: { kind: "this" } })) add(n);
	for (const n of program.findAll({ rule: { kind: "identifier" } })) {
		if (!names.has(n.text())) continue;
		const p = n.parent();
		const pk = kindOf(p);
		if (!p) continue;
		if (pk === "variable_declarator" && sameNode(p.field("name"), n)) continue;
		if (
			(pk === "required_parameter" || pk === "optional_parameter") &&
			p.children().some((c) => sameNode(c, n))
		)
			continue;
		add(n);
	}
	for (const kind of ["call_expression", "new_expression"] as const) {
		for (const n of program.findAll({ rule: { kind } })) {
			const fn =
				kind === "call_expression"
					? n.field("function")
					: n.field("constructor");
			if (
				fn &&
				["getLSPService", "peekLSPService", "LSPService"].includes(fn.text()) &&
				(kind === "call_expression" ||
					!["arrow_function", "return_statement"].includes(kindOf(n.parent())))
			)
				add(n);
		}
	}
	return out;
}

function classifyServiceOccurrence(
	node: SgNode,
	source: string,
	imports: ReadonlyMap<string, ImportBinding>,
	file: string,
): string | null {
	let wrapped: SgNode = node;
	while (WRAPPER_KINDS.has(kindOf(wrapped.parent())))
		wrapped = wrapped.parent()!;
	const parent = wrapped.parent();
	const pk = kindOf(parent);
	const line = node.range().start.line + 1;
	if (!parent) return `${line}: LSPService instance used as root`;
	if (pk === "member_expression" && sameNode(parent.field("object"), wrapped)) {
		const prop = parent.field("property");
		if (
			["property_identifier", "private_property_identifier"].includes(
				kindOf(prop),
			)
		)
			return null;
		return `${line}: non-identifier member access ${parent.text().slice(0, 60)}`;
	}
	if (
		pk === "subscript_expression" &&
		sameNode(parent.field("object"), wrapped)
	) {
		const index = parent.field("index");
		const key =
			index && kindOf(index) === "string"
				? decodeStringLiteral(index.text())
				: null;
		if (key === null)
			return `${line}: non-literal computed access ${parent.text().slice(0, 80)}`;
		if (key === SWEEP_FIELD)
			return `${line}: computed access to \`${SWEEP_FIELD}\``;
		if (FORMER_SWEEP_MEMBERS.has(key))
			return `${line}: computed access to former sweep member \`${key}\``;
		return null;
	}
	if (pk === "arguments") {
		const call = parent.parent();
		const ck = kindOf(call);
		const idx = parent
			.children()
			.filter((c) => c.isNamed())
			.findIndex((c) => sameNode(c, wrapped));
		if (idx < 0) return `${line}: LSPService instance in unparsed argument`;
		if (ck === "call_expression") {
			const callee = call?.field("function");
			const binding =
				callee && kindOf(callee) === "identifier"
					? imports.get(callee.text())
					: undefined;
			const receiver =
				binding && NAMED_RECEIVER_CALLS.get(binding.importedName);
			if (
				receiver &&
				binding &&
				receiver.modules.has(binding.moduleStem) &&
				receiver.argumentIndex === idx
			)
				return null;
			return `${line}: LSPService instance passed as call argument`;
		}
		if (ck === "new_expression") {
			const ctor = call?.field("constructor");
			const binding =
				ctor && kindOf(ctor) === "identifier"
					? imports.get(ctor.text())
					: undefined;
			const callLine = call ? call.range().start.line + 1 : -1;
			if (
				idx === 0 &&
				binding?.moduleStem === "clients/lsp/workspace-sweep" &&
				binding.importedName === "WorkspaceSweep" &&
				ADMITTED_HOST_CONSTRUCTION_SITES.has(`${file}:${callLine}`)
			)
				return null;
			return `${line}: LSPService instance passed to new`;
		}
		return `${line}: LSPService instance passed as argument`;
	}
	if (pk === "pair" && sameNode(parent.field("value"), wrapped)) {
		const key = parent.field("key");
		const keyName = !key
			? null
			: kindOf(key) === "string"
				? decodeStringLiteral(key.text())
				: ["property_identifier", "identifier"].includes(kindOf(key))
					? decodeIdentifierName(key.text())
					: null;
		if (keyName !== null && NAMED_RECEIVER_PROPERTIES.has(keyName)) return null;
		return `${line}: LSPService instance as object property ${keyName ?? key?.text() ?? ""}`;
	}
	if (pk === "ERROR") {
		const after = source.slice(wrapped.range().end.index);
		const m = /^\s*\??\.\s*([A-Za-z_$][\w$]*)/.exec(after);
		if (!m) return `${line}: LSPService instance in unparsed syntax`;
		const name = decodeIdentifierName(m[1]!);
		if (FORMER_SWEEP_MEMBERS.has(name))
			return `${line}: former sweep member \`${name}\``;
		if (name !== SWEEP_FIELD) return null;
		const deleg = /^\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(
			after.slice(m[0].length),
		);
		return deleg && SWEEP_ENTRIES.has(deleg[1]!)
			? null
			: `${line}: unrecognized \`${SWEEP_FIELD}\` use`;
	}
	return `${line}: LSPService instance used as ${pk || "root"}`;
}

function isThisSweep(
	access: SgNode | null | undefined,
	source: string,
): boolean {
	if (
		kindOf(access) !== "member_expression" ||
		access?.field("property")?.text() !== SWEEP_FIELD
	)
		return false;
	if (kindOf(access?.field("object")) === "this") return true;
	const prop = access?.field("property");
	if (!prop) return false;
	// Error recovery after an inline `import()` type can wrap `return this` in ERROR.
	const before = source.slice(
		Math.max(0, prop.range().start.index - 16),
		prop.range().start.index,
	);
	return /(?:^|[^\w$])this\s*\.\s*$/.test(before);
}

function isAdmittedSweepUse(token: SgNode, source: string): boolean {
	const parent = token.parent();
	if (kindOf(parent) === "public_field_definition")
		return sameNode(parent?.field("name"), token);
	if (kindOf(token) !== "property_identifier" || !isThisSweep(parent, source))
		return false;
	const above = parent?.parent();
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
	if (!above || kindOf(above) !== "member_expression") return false;
	const obj = above?.field("object");
	const member = above?.field("property");
	const call = above?.parent();
	const callee = call?.field("function");
	return (
		!!obj &&
		obj.range().end.index === (parent as SgNode).range().end.index &&
		kindOf(member) === "property_identifier" &&
		SWEEP_ENTRIES.has(member?.text() ?? "") &&
		kindOf(call) === "call_expression" &&
		!!callee &&
		callee.range().end.index === above.range().end.index
	);
}

export function serviceSweepCensusHits(
	source: string,
	file = SERVICE_FILE,
): string[] {
	const program = parse(Lang.TypeScript, source).root();
	const hits: string[] = [];
	for (const kind of NAME_KINDS)
		for (const token of program.findAll({ rule: { kind } })) {
			const text =
				kind === "string_fragment"
					? token.text()
					: decodeIdentifierName(token.text());
			const line = token.range().start.line + 1;
			if (FORMER_SWEEP_MEMBERS.has(text))
				hits.push(`${line}: former sweep member \`${text}\``);
			else if (text === SWEEP_FIELD && !isAdmittedSweepUse(token, source))
				hits.push(`${line}: unrecognized \`${SWEEP_FIELD}\` use`);
		}
	const imports = collectImportBindings(program);
	for (const occ of collectServiceOccurrences(
		program,
		collectServiceLocals(program),
	)) {
		const hit = classifyServiceOccurrence(occ, source, imports, file);
		if (hit) hits.push(hit);
	}
	return hits.sort();
}

export function watchedFileSinkTypeHits(source: string): string[] {
	const program = parse(Lang.TypeScript, source).root();
	const decl = program
		.findAll({ rule: { kind: "interface_declaration" } })
		.find((n) => n.field("name")?.text() === "WatchedFileSink");
	if (!decl) return ["WatchedFileSink declaration missing"];
	const hits: string[] = [];
	if (
		decl
			.children()
			.some((c) => kindOf(c).includes("extends") || c.text() === "extends")
	)
		hits.push("WatchedFileSink extends another type");
	const members =
		decl
			.field("body")
			?.children()
			.filter((c) => c.isNamed() && c.kind() !== "comment") ?? [];
	if (
		members.length !== 1 ||
		kindOf(members[0]) !== "method_signature" ||
		members[0]?.field("name")?.text() !== "notifyExternalFileChange"
	)
		hits.push("WatchedFileSink must expose only notifyExternalFileChange");
	for (const token of decl.findAll({ rule: { kind: "property_identifier" } })) {
		const name = decodeIdentifierName(token.text());
		if (name === SWEEP_FIELD || FORMER_SWEEP_MEMBERS.has(name))
			hits.push(`WatchedFileSink exposes \`${name}\``);
	}
	return hits;
}

export function cascadeReceiverTypeHits(source: string): string[] {
	const program = parse(Lang.TypeScript, source).root();
	const hits: string[] = [];
	let found = false;
	for (const fn of program.findAll({
		rule: { kind: "function_declaration" },
	})) {
		if (fn.field("name")?.text() !== "classifyCascadeWaitTier") continue;
		found = true;
		const first = fn
			.field("parameters")
			?.children()
			.find(
				(c) =>
					kindOf(c) === "required_parameter" ||
					kindOf(c) === "optional_parameter",
			);
		const typeText = (first?.field("type")?.text() ?? "")
			.replace(/^:\s*/, "")
			.trim();
		if (
			!/^Pick<\s*LSPService\s*,\s*["']getCapabilitySnapshots["']\s*>$/.test(
				typeText,
			)
		)
			hits.push(
				`classifyCascadeWaitTier receiver type is not the narrow Pick: ${typeText}`,
			);
	}
	if (!found) hits.push("classifyCascadeWaitTier declaration missing");
	return hits;
}

const rows = (items: string[]): Array<[string, string]> =>
	items.map((row) => [
		row.slice(0, row.indexOf("|")),
		row.slice(row.indexOf("|") + 1),
	]);

describe("#6236 workspace-sweep boundary census", () => {
	const sweepSource = fs.readFileSync(path.join(root, SWEEP_FILE), "utf8");
	const serviceSource = fs.readFileSync(path.join(root, SERVICE_FILE), "utf8");
	const editsSource = fs.readFileSync(
		path.join(root, "clients/lsp/edits.ts"),
		"utf8",
	);
	const cascadeSource = fs.readFileSync(
		path.join(root, "clients/lsp/cascade-tier.ts"),
		"utf8",
	);
	const classificationSource = fs.readFileSync(
		path.join(root, "clients/lsp/wait-policy/classification.ts"),
		"utf8",
	);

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

	it("named receiver types stay narrow and expose no sweep member", () => {
		for (const [fn, src] of [
			[watchedFileSinkTypeHits, editsSource],
			[cascadeReceiverTypeHits, cascadeSource],
			[cascadeReceiverTypeHits, classificationSource],
		] as const)
			expect(fn(src)).toEqual([]);
		expect(
			watchedFileSinkTypeHits(
				"interface WatchedFileSink { notifyExternalFileChange(p: string, t: number): Promise<void>; workspaceSweep: WorkspaceSweep; }",
			),
		).not.toEqual([]);
		expect(
			cascadeReceiverTypeHits(
				"function classifyCascadeWaitTier(lspService: LSPService, filePath: string) { return lspService; }",
			),
		).not.toEqual([]);
	});
});

describe("#6236 census detectors (shape 69 fail-closed)", () => {
	it.each(
		rows([
			'static value import|import { LSPService } from "./index.js";',
			'static type import|import type { LSPTouchFileOptions } from "./index.js";',
			're-export from index|export { LSPService } from "./index.js";',
			'dynamic import literal|async function f() { return import("./index.js"); }',
			'dynamic import via alias/variable|const mod = "./index.js"; async function f() { return import(mod); }',
			'dynamic import via concat|async function f() { return import("./in" + "dex.js"); }',
			'require literal|const m = require("./index.js");',
			'require via binding|const p = "./index.js"; const m = require(p);',
			'import() type|type T = import("./index.js").LSPService;',
			'import-equals require literal|import x = require("./index.js");',
			'import-equals via binding|const p = "./index.js"; import x = require(p);',
			'side-effect import|import "./index.js";',
			'escaped static import specifier|import { X } from "./\\u0069ndex.js";',
			'escaped re-export specifier|export { X } from "./\\u0069ndex.js";',
			'escaped dynamic import specifier|async function f() { return import("./\\u0069ndex.js"); }',
			'escaped require specifier|const m = require("./\\u0069ndex.js");',
			"template-literal dynamic import|async function f() { return import(`./index.js`); }",
			"template-literal require|const m = require(`./index.js`);",
			'normalized import path|import { X } from "./sub/../index.js";',
			'parent-relative index import|import { X } from "../lsp/index.js";',
			"template-literal import-equals require|import x = require(`./index.js`);",
			"non-literal dynamic import of a sibling|async function f() { return import(`./client.js`); }",
			"non-literal require of a sibling|const m = require(`./client.js`);",
			'parenthesized require|(require)("./index.js");',
			'module.require call|module.require("./index.js");',
			'require.resolve call|require.resolve("./index.js");',
			'module subscript require|module["require"]("./index.js");',
			'aliased require|const load = require; load("./index.js");',
			'destructured require|const { require: load } = module; load("./index.js");',
			'createRequire|const load = createRequire(import.meta.url); load("./index.js");',
			'globalThis subscript require|globalThis["require"]("./index.js");',
			'escaped require identifier|const r = \\u0072equire("./index.js");',
			"exports binding|exports.load = require;",
			'webpack require identifier|const load = __non_webpack_require__("./index.js");',
			"import.meta|const here = import.meta.url;",
			'import-equals require of a sibling|import y = require("./server-traits.js");',
		]),
	)("refuses %s in workspace-sweep.ts", (_label, src) => {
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

	it.each(
		rows([
			"a former sweep helper|private async tryWorkspacePull() {}",
			"a former sweep constant|const WORKSPACE_DIAGNOSTICS_CONCURRENCY = 8;",
			"an aliased workspaceSweep|f() { const s = this.workspaceSweep; s.runWorkspaceDiagnostics(x); }",
			"a computed member access|f() { this.workspaceSweep[name](x); }",
			"an unlisted member call|f() { this.workspaceSweep.tryWorkspacePull(x); }",
			"workspaceSweep passed as a value|f() { use(this.workspaceSweep); }",
			"an entry read without calling|f() { const fn = this.workspaceSweep.runWorkspaceDiagnostics; }",
			'a string naming a former sweep member|f() { (this as any)["tryWorkspacePull"](); }',
			'a concatenated workspaceSweep key|f() { use(this["work" + "spaceSweep"]); }',
			'a concatenated sweep field and admitted entry|f() { this["workspace" + "Sweep"]["runWorkspaceDiagnostics"](x); }',
			'a concatenated sweep field and former member|f() { this["workspace" + "Sweep"]["try" + "WorkspacePull"](x); }',
			"a template-literal workspaceSweep key|f() { use(this[`workspaceSweep`]); }",
			'a template-literal key with a substitution|f() { const part = "Sweep"; use(this[`workspace${part}`]); }',
			"a template-literal former member key|f() { (this as any)[`tryWorkspacePull`](); }",
			'a dynamic identifier key|f() { const key = "workspaceSweep"; use(this[key]); }',
			'a parenthesized as-any concatenated key|f() { use((this as any)["work" + "spaceSweep"]); }',
			'a concatenated former member on an LSPService-typed local|f() { const s: LSPService = this; s["try" + "WorkspacePull"](); }',
			'a concatenated key on getLSPService()|f() { use(getLSPService()["work" + "spaceSweep"]); }',
			"a dynamic identifier key with no literal name|f() { use(this[key]); }",
			"a template-literal key for an unrelated member|f() { use(this[`notSweep`]); }",
			'a parenthesized constant key naming a former member|f() { use(this[("try" + "WorkspacePull")]); }',
			'a concatenated former member on an alias of this|f() { const s = this; s["try" + "WorkspacePull"](); }',
			'a non-null assertion key with a substitution|f() { const part = "Sweep"; use((this!)[`workspace${part}`]); }',
			'a Reflect.get with a concatenated sweep key|f() { Reflect.get(this, "workspace" + "Sweep"); }',
			'an Object.assign with a computed concatenated sweep key|f() { Object.assign(this, { ["workspace" + "Sweep"]: new WorkspaceSweep(host) }); }',
			"an unlisted receiver call|f() { unlisted(this); }",
			"an unlisted object property|f() { accept({ otherSink: this }); }",
		]),
	)("refuses %s in clients/lsp/index.ts", (_label, body) => {
		expect(serviceSweepCensusHits(wrap(body))).not.toEqual([]);
	});

	it("admits a plain string-literal subscript outside the sweep members", () => {
		expect(
			serviceSweepCensusHits(wrap('f() { use(this["notSweep"]); }')),
		).toEqual([]);
		expect(
			serviceSweepCensusHits(wrap('f() { use(this["not" + "Sweep"]); }')),
		).not.toEqual([]);
	});

	it("admits the named receivers, resolving an import alias by declaration", () => {
		const withImport = (imports: string, body: string): string =>
			`${imports}\n${wrap(body)}`;
		const admitted = [
			'import { classifyCascadeWaitTier as z } from "./cascade-tier.js";|f() { z(this, filePath, snapshots); }',
			'import { classifyCascadeWaitTier } from "./cascade-tier.js";|f() { classifyCascadeWaitTier(this, filePath, snapshots); }',
		];
		for (const [imp, body] of rows(admitted))
			expect(serviceSweepCensusHits(withImport(imp, body))).toEqual([]);
		const refused = [
			'import { classifyCascadeWaitTier } from "./server-traits.js";|f() { classifyCascadeWaitTier(this, filePath, snapshots); }',
			'import { classifyCascadeWaitTier } from "./cascade-tier.js";|f() { other(this, filePath, snapshots); }',
		];
		for (const [imp, body] of rows(refused))
			expect(serviceSweepCensusHits(withImport(imp, body))).not.toEqual([]);
		expect(
			serviceSweepCensusHits(
				wrap(
					"f() { applyWorkspaceEdit(edit, cwd, { watchedFileSink: this }); }",
				),
			),
		).toEqual([]);
	});

	it("refuses a widened barrel wrapper imported under a listed receiver name", () => {
		const widenedBarrel = [
			'import type { LSPService } from "../index.js";',
			"export function classifyCascadeWaitTier(lspService: LSPService, filePath: string, snapshots: unknown): string { return filePath; }",
		].join("\n");
		expect(cascadeReceiverTypeHits(widenedBarrel)).not.toEqual([]);
		const throughBarrel =
			'import { classifyCascadeWaitTier } from "./wait-policy/index.js";\n' +
			wrap("f() { classifyCascadeWaitTier(this, filePath, snapshots); }");
		expect(serviceSweepCensusHits(throughBarrel)).not.toEqual([]);
		const direct =
			'import { classifyCascadeWaitTier } from "./wait-policy/classification.js";\n' +
			wrap("f() { classifyCascadeWaitTier(this, filePath, snapshots); }");
		expect(serviceSweepCensusHits(direct)).toEqual([]);
	});
});
