/**
 * #6236: the workspace diagnostics sweep lives in `WorkspaceSweep`
 * (`clients/lsp/workspace-sweep.ts`) behind `WorkspaceSweepHost`.
 *
 * Invariants enforced (fail-closed, AGENTS.md shape 69):
 * 1. `clients/lsp/workspace-sweep.ts` imports nothing from `index.ts` /
 *    `./index.js` — no static import, type import, export-from, dynamic
 *    `import(...)`, `import("...").T` type reference, or `require(...)`
 *    whose specifier resolves to `index` (or is non-literal).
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

/** The entries `LSPService` may call on its `WorkspaceSweep`. */
const SWEEP_ENTRIES: ReadonlySet<string> = new Set([
	"ensureWarmForSweep",
	"runWorkspaceDiagnostics",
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

function isIndexSpecifier(specifier: string): boolean {
	const cleaned = specifier.replace(/^["'`]|["'`]$/g, "");
	return /(?:^|\/)index(?:\.[cm]?[jt]s)?$/.test(cleaned);
}

/**
 * Scan a TypeScript module for any import, export-from, dynamic import,
 * `import("...").T` type reference, or `require(...)` targeting `index`
 * (failing closed on non-literal specifiers per shape 69).
 */
export function indexImportHits(source: string): string[] {
	const program = parse(Lang.TypeScript, source).root();
	const hits: string[] = [];

	for (const node of program.findAll({ rule: { kind: "import_statement" } })) {
		const src = node.field("source")?.text() ?? "";
		if (isIndexSpecifier(src)) {
			hits.push(`${node.range().start.line + 1}: static import ${src}`);
		}
	}

	for (const node of program.findAll({ rule: { kind: "export_statement" } })) {
		const src = node.field("source")?.text();
		if (src && isIndexSpecifier(src)) {
			hits.push(`${node.range().start.line + 1}: re-export ${src}`);
		}
	}

	for (const node of program.findAll({ rule: { kind: "call_expression" } })) {
		const fn = node.field("function");
		const fnKind = kindOf(fn);
		const fnText = fn?.text() ?? "";
		if (fnKind !== "import" && fnText !== "require") continue;
		const args = node.field("arguments");
		const firstArg = args?.children().find((c) => c.isNamed());
		if (!firstArg) {
			hits.push(
				`${node.range().start.line + 1}: ${fnText}() without specifier`,
			);
			continue;
		}
		if (kindOf(firstArg) !== "string") {
			hits.push(
				`${node.range().start.line + 1}: non-literal ${fnText}(${firstArg.text()})`,
			);
			continue;
		}
		if (isIndexSpecifier(firstArg.text())) {
			hits.push(
				`${node.range().start.line + 1}: dynamic ${fnText}(${firstArg.text()})`,
			);
		}
	}

	return hits.sort();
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
	])("refuses %s in workspace-sweep.ts", (_label, src) => {
		expect(indexImportHits(src)).not.toEqual([]);
	});

	it("admits non-index sibling imports", () => {
		const src = [
			'import type { LSPClientInfo } from "./client.js";',
			'import { isAuxiliary } from "./server-traits.js";',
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
	])("refuses %s in clients/lsp/index.ts", (_label, body) => {
		expect(serviceSweepCensusHits(wrap(body))).not.toEqual([]);
	});
});
