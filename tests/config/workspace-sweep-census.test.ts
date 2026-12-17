/**
 * #6236: the workspace diagnostics sweep lives in `WorkspaceSweep`
 * (`clients/lsp/workspace-sweep.ts`) behind `WorkspaceSweepHost`.
 *
 * Invariants enforced (fail-closed allow-list, AGENTS.md shape 69):
 * A. `clients/lsp/workspace-sweep.ts` admits only top-level `import`,
 *    `import type`, and `export ... from` with one plain decoded string
 *    literal that resolves from the file's directory to an existing checkout
 *    file other than `clients/lsp/index.ts`, or a bare package name; every
 *    other import/export form, module-loader identifier reference,
 *    `import(...)`, `import.meta`, or parser ERROR is a hit.
 * S. `clients/lsp/workspace-sweep.ts` has no type escape: no `any` type or
 *    any-typed declaration/parameter, no `as any`/`unknown`/`never`, no
 *    double assertion, no `@ts-ignore`/`@ts-expect-error`, and no `Function`,
 *    `Reflect`, or `Object.assign` applied to `this.host`; an assertion to a
 *    type exposing an LSPService-only member is also a hit.
 * M. Neither `LSPService` nor `WorkspaceSweepHost` declares (directly or via
 *    declaration merging) any former sweep member name.
 *
 * Does not prove: that another file does not import `index.ts` indirectly.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { beforeAll, describe, expect, it } from "vitest";
import { isUnderDir } from "../../clients/path-utils.js";
import { runWorkspaceSweepChecker } from "../support/workspace-sweep-checker.js";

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

/** Any reference to these identifiers is a module-loader position. */
const FORBIDDEN_MODULE_IDENTIFIERS: ReadonlySet<string> = new Set([
	"require",
	"module",
	"exports",
	"createRequire",
	"globalThis",
	"__non_webpack_require__",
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

const BARE_PACKAGE =
	/^(?:node:[\w./-]+|(?:@[\w.-]+\/)?[A-Za-z0-9][\w.-]*(?:\/[\w./-]+)?)$/;

function kindOf(node: SgNode | null | undefined): string {
	return node ? String(node.kind()) : "";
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

function samePath(a: string, b: string): boolean {
	return process.platform === "win32"
		? a.toLowerCase() === b.toLowerCase()
		: a === b;
}

function admitOrHitSpecifier(
	hits: string[],
	specNode: SgNode | null | undefined,
	form: string,
	line: number,
	file: string,
	repoRoot: string,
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
	const pathShaped =
		decoded.startsWith(".") ||
		decoded.startsWith("/") ||
		decoded.startsWith("\\") ||
		/^[A-Za-z]:[\\/]/.test(decoded);
	if (!pathShaped) {
		if (BARE_PACKAGE.test(decoded)) return;
		hits.push(
			`${line}: ${form} unrecognized module specifier ${specNode.text()}`,
		);
		return;
	}
	let spec = decoded.replace(/[?#].*$/, "");
	if (spec.includes("%")) {
		try {
			spec = decodeURIComponent(spec);
		} catch {
			hits.push(`${line}: undecodable ${form} ${specNode.text()}`);
			return;
		}
	}
	const rootAbs = path.resolve(repoRoot);
	const fileAbs = path.resolve(rootAbs, file);
	const raw = path.resolve(path.dirname(fileAbs), spec);
	const candidates = [raw];
	if (raw.endsWith(".js")) candidates.push(`${raw.slice(0, -3)}.ts`);
	const indexTarget = path.resolve(rootAbs, SERVICE_FILE);
	if (candidates.some((candidate) => samePath(candidate, indexTarget))) {
		hits.push(`${line}: ${form} resolves to clients/lsp/index.ts`);
		return;
	}
	if (candidates.some((candidate) => !isUnderDir(candidate, rootAbs))) {
		hits.push(`${line}: ${form} resolves outside the checkout`);
		return;
	}
	const exists = candidates.some((candidate) =>
		fs.statSync(candidate, { throwIfNoEntry: false })?.isFile(),
	);
	if (!exists) {
		hits.push(`${line}: ${form} cannot resolve ${specNode.text()}`);
		return;
	}
}

/**
 * Allow-list scan of a TypeScript module: only top-level `import`,
 * `import type`, and `export ... from` with one plain decoded string literal
 * resolving (from the file's directory, with `.js`→`.ts` mapping) to an
 * existing checkout file other than `clients/lsp/index.ts`, or a bare package
 * name, are admitted. Every other module loader position is a hit.
 */
export function indexImportHits(
	source: string,
	file = SWEEP_FILE,
	repoRoot = root,
): string[] {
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
		admitOrHitSpecifier(hits, src, "static import", line, file, repoRoot);
	}

	for (const node of program.findAll({ rule: { kind: "export_statement" } })) {
		const src = node.field("source");
		if (src) {
			admitOrHitSpecifier(
				hits,
				src,
				"re-export",
				node.range().start.line + 1,
				file,
				repoRoot,
			);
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

const rows = (items: string[]): Array<[string, string]> =>
	items.map((row) => [
		row.slice(0, row.indexOf("|")),
		row.slice(row.indexOf("|") + 1),
	]);

const sweepSource = fs.readFileSync(path.join(root, SWEEP_FILE), "utf8");
const serviceSource = fs.readFileSync(path.join(root, SERVICE_FILE), "utf8");

describe("#6236 workspace-sweep boundary census", () => {
	let real: ReturnType<typeof runWorkspaceSweepChecker>;
	beforeAll(() => {
		real = runWorkspaceSweepChecker();
	});

	it("workspace-sweep.ts imports nothing from index.ts", () => {
		expect(indexImportHits(sweepSource)).toEqual([]);
	});

	it("LSPService constructs WorkspaceSweep exactly once and calls both entries", () => {
		const program = parse(Lang.TypeScript, serviceSource).root();
		const news = program
			.findAll({ rule: { kind: "new_expression" } })
			.filter((n) => n.field("constructor")?.text() === SWEEP_CLASS);
		expect(news).toHaveLength(1);
		const called = new Set<string>();
		for (const token of program.findAll({
			rule: { kind: "property_identifier", regex: `^${SWEEP_FIELD}$` },
		})) {
			const start = token.range().start.index;
			const before = serviceSource.slice(Math.max(0, start - 24), start);
			const after = serviceSource.slice(token.range().end.index);
			const call = /^\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(after);
			if (/(?:^|[^\w$])this\s*\.\s*$/.test(before) && call)
				called.add(call[1]!);
		}
		expect([...called].sort()).toEqual([...SWEEP_ENTRIES].sort());
	});

	it("workspace-sweep.ts has no type escapes", () => {
		expect(real.typeHits).toEqual([]);
	});

	it("neither LSPService nor WorkspaceSweepHost declares a former sweep member", () => {
		expect(real.memberHits).toEqual([]);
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
			'import os from "node:os";',
			'import path from "node:path";',
		].join("\n");
		expect(indexImportHits(src)).toEqual([]);
	});

	it("resolves the pi-lens checkout plant to clients/lsp/index.ts", () => {
		const hits = indexImportHits(
			'import { X } from "../../../pi-lens/clients/lsp/index.js";',
			"/checkout/pi-lens/clients/lsp/workspace-sweep.ts",
			"/checkout/pi-lens",
		);
		expect(hits).toEqual(["1: static import resolves to clients/lsp/index.ts"]);
		expect(
			indexImportHits(
				'import { X } from "../../../pi-lens/clients/lsp/index.js";',
			),
		).not.toEqual([]);
	});

	it("refuses an outside or missing module specifier", () => {
		expect(
			indexImportHits('import { X } from "../../../../outside.js";'),
		).not.toEqual([]);
		expect(
			indexImportHits('import { X } from "./missing-module.js";'),
		).not.toEqual([]);
	});

	const appendSweep = (body: string, extra = ""): string =>
		`${sweepSource}\nexport class SweepEscapePlant {\n\tconstructor(private readonly host: WorkspaceSweepHost) {}\n\tprobe(): void {\n${body}\n\t}\n}\n${extra}`;
	const typeHitsFor = (body: string, extra = ""): readonly string[] =>
		runWorkspaceSweepChecker({ [SWEEP_FILE]: appendSweep(body, extra) })
			.typeHits;
	const memberHitsFor = (
		overlay: Readonly<Record<string, string>>,
	): readonly string[] => runWorkspaceSweepChecker(overlay).memberHits;

	it("refuses any type or any-typed declaration in workspace-sweep.ts", () => {
		const hits = typeHitsFor(
			"",
			"type Leaked = any;\nexport const keep = (value: Leaked) => value;\n",
		);
		expect(hits.some((hit) => hit.includes("any type or declaration"))).toBe(
			true,
		);
	});

	it("refuses as any, as unknown, and as never casts of the host", () => {
		const hits = typeHitsFor(
			"void (this.host as any).someLspServiceMember;\nvoid (this.host as unknown);\nvoid (this.host as never);",
		);
		expect(
			hits.filter((hit) => hit.includes("assertion to ")).length,
		).toBeGreaterThanOrEqual(3);
	});

	it("refuses a double assertion in workspace-sweep.ts", () => {
		const hits = typeHitsFor(
			"void (this.host as { checkDestroyed(): boolean } as WorkspaceSweepHost);",
		);
		expect(hits.some((hit) => hit.includes("double assertion"))).toBe(true);
	});

	it("refuses an assertion to a type exposing an LSPService-only member", () => {
		const hits = typeHitsFor(
			"void (this.host as { getCapabilitySnapshots(): void });",
		);
		expect(hits.some((hit) => hit.includes("LSPService-only member"))).toBe(
			true,
		);
	});

	it("refuses @ts-ignore and @ts-expect-error directives in workspace-sweep.ts", () => {
		const hits = typeHitsFor(
			"",
			"// @ts-ignore\nexport const ignored = 1;\n/* @ts-expect-error */\nexport const expected = 2;\n",
		);
		expect(hits.filter((hit) => hit.includes("@ts-")).length).toBe(2);
	});

	it("refuses Function, Reflect, and Object.assign applied to this.host", () => {
		const hits = typeHitsFor(
			'void Reflect.get(this.host, "x");\nvoid Object.assign({}, this.host);\nFunction.prototype.call.call(() => {}, this.host);',
		);
		expect(hits.some((hit) => hit.includes("Reflect.get"))).toBe(true);
		expect(hits.some((hit) => hit.includes("Object.assign"))).toBe(true);
		expect(
			hits.some((hit) => hit.includes("Function.prototype.call.call")),
		).toBe(true);
	});

	it("admits as const and a non-escaping assertion", () => {
		expect(
			typeHitsFor(
				"void (this.host as WorkspaceSweepHost);",
				"export const frozen = [1, 2] as const;\n",
			),
		).toEqual([]);
	});

	it("refuses a former sweep member added directly to LSPService", () => {
		const planted = serviceSource.replace(
			"export class LSPService {\n",
			"export class LSPService {\n\tprivate tryWorkspacePull(): void {}\n",
		);
		expect(planted).not.toBe(serviceSource);
		expect(
			memberHitsFor({ [SERVICE_FILE]: planted }).some((hit) =>
				hit.includes(
					"LSPService declares former sweep member `tryWorkspacePull`",
				),
			),
		).toBe(true);
	});

	it("refuses a former sweep member merged into LSPService", () => {
		const planted = `${serviceSource}\nexport interface LSPService {\n\trunWorkspaceDiagnosticsSwept(): void;\n}\n`;
		expect(
			memberHitsFor({ [SERVICE_FILE]: planted }).some((hit) =>
				hit.includes(
					"LSPService declares former sweep member `runWorkspaceDiagnosticsSwept`",
				),
			),
		).toBe(true);
	});

	it("refuses a module augmentation of LSPService through declaration merging", () => {
		const planted = `${sweepSource}\ndeclare module "./index.js" {\n\tinterface LSPService {\n\t\tworkspacePullBudgetMs(): number;\n\t}\n}\n`;
		expect(
			memberHitsFor({ [SWEEP_FILE]: planted }).some((hit) =>
				hit.includes(
					"LSPService declares former sweep member `workspacePullBudgetMs`",
				),
			),
		).toBe(true);
	});

	it("refuses a former sweep member merged into WorkspaceSweepHost", () => {
		const planted = `${sweepSource}\nexport interface WorkspaceSweepHost {\n\twarmupTimeoutMs(): number;\n}\n`;
		expect(
			memberHitsFor({ [SWEEP_FILE]: planted }).some((hit) =>
				hit.includes(
					"WorkspaceSweepHost declares former sweep member `warmupTimeoutMs`",
				),
			),
		).toBe(true);
	});
});
