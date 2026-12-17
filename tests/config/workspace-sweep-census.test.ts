/**
 * #6236: the workspace diagnostics sweep lives in `WorkspaceSweep`
 * (`clients/lsp/workspace-sweep.ts`) behind `WorkspaceSweepHost`.
 *
 * Invariants enforced (fail-closed allow-list, AGENTS.md shape 69):
 * A. `clients/lsp/workspace-sweep.ts` admits only top-level `import`,
 *    `import type`, and `export ... from` whose plain string-literal specifier
 *    is in the explicit import list below (every current import, with its
 *    reason) or is a `node:` builtin. Every other specifier, non-literal or
 *    escaped specifier, dynamic import, require, `import.meta`, or parser
 *    ERROR is a hit. There is no filesystem path resolution.
 * S. Every expression node in `workspace-sweep.ts` must have a checker type
 *    with no `any` at any depth of a union or intersection (or type-parameter
 *    constraint, index signature, type argument); every `as`/`<T>` assertion
 *    other than `as const` and every `@ts-` directive comment is a hit. Type
 *    positions are not expressions.
 * M. `LSPService` and `WorkspaceSweepHost`, on both instance and constructor
 *    (static) sides and through declaration merging, declare no former sweep
 *    member; a computed member name that is not one string literal is a hit.
 *
 * Does not prove: that another file outside the sweep boundary does not import
 * `index.ts`; the compiler's `WorkspaceSweepHost` type holds that side.
 */
import * as fs from "node:fs";
import { isBuiltin } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWorkspaceSweepChecker } from "../support/workspace-sweep-checker.js";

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

/** Every specifier `workspace-sweep.ts` imports at this head, with its reason. */
const ADMITTED_IMPORTS: ReadonlyMap<string, string> = new Map([
	["node:fs", "node builtin: sync file stats/reads"],
	["node:fs/promises", "node builtin: async file stats/reads"],
	["node:os", "node builtin: platform and tmp facts"],
	["node:path", "node builtin: path joins and normalisation"],
	["../deadline-utils.js", "withDeadline and untilAborted budgets"],
	["../degradation-ledger.js", "recordDegradationOnce"],
	["../dispatch/auxiliary-lsp.js", "auxiliary server suppression"],
	["../env-utils.js", "timer ceiling and env numeric settings"],
	["../file-role.js", "detectFileRole"],
	["../file-utils.js", "ignore matchers and excluded dir names"],
	["../latency-logger.js", "latency and phase records"],
	["../path-utils.js", "path identity helpers"],
	["../safe-spawn.js", "getAmbientAbortSignal"],
	["../warm-attach.js", "warm attach diagnostics helpers"],
	["./client.js", "type-only LSP client info and diagnostic types"],
	["./client-registry.js", "type-only spawned server handle"],
	["./config.js", "getServersForFileWithConfig"],
	["./created-import-targets.js", "created import target announcement"],
	["./diagnostic-binding.js", "diagnostic content and touch binding"],
	["./grouping.js", "primary server grouping"],
	["./inferred-project.js", "demoteInferredProjectDiagnostics"],
	["./language-id.js", "lspLanguageIdForFile"],
	["./server.js", "type-only server info"],
	["./server-traits.js", "isAuxiliary"],
	["./session-roots.js", "disabledPrimaries"],
	["./workspace-diagnostics-cache.js", "workspace diagnostics cache context"],
	["./workspace-sweep-hold.js", "acquireWorkspaceSweepHold"],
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

function kindOf(node: SgNode | null | undefined): string {
	return node ? String(node.kind()) : "";
}

function decodeIdentifierName(text: string): string {
	return text.replace(
		/\\u(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/g,
		(whole: string, braced?: string, plain?: string) => {
			const cp = parseInt(braced ?? plain ?? "", 16);
			return cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
		},
	);
}

function plainSpecifier(specNode: SgNode): string | null {
	const text = specNode.text();
	if (text.length < 2) return null;
	const quote = text[0];
	if ((quote !== '"' && quote !== "'") || text[text.length - 1] !== quote)
		return null;
	const body = text.slice(1, -1);
	if (body.includes("\\") || body.includes(quote)) return null;
	return body;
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
	const spec = plainSpecifier(specNode);
	if (spec === null) {
		hits.push(`${line}: escaped or undecodable ${form} ${specNode.text()}`);
		return;
	}
	if (
		ADMITTED_IMPORTS.has(spec) ||
		(spec.startsWith("node:") && isBuiltin(spec))
	)
		return;
	hits.push(
		`${line}: ${form} specifier not in the import allow list ${specNode.text()}`,
	);
}

export function indexImportHits(source: string): string[] {
	const program = parse(Lang.TypeScript, source).root();
	const hits: string[] = [];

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

const rows = (items: string[]): Array<[string, string]> =>
	items.map((row) => [
		row.slice(0, row.indexOf("|")),
		row.slice(row.indexOf("|") + 1),
	]);

const sweepSource = fs.readFileSync(path.join(root, SWEEP_FILE), "utf8");
const serviceSource = fs.readFileSync(path.join(root, SERVICE_FILE), "utf8");

const PLANT_S = "clients/lsp/__ws_plant_s__.ts";
const PLANT_S_CLEAN = "clients/lsp/__ws_plant_s_clean__.ts";
const PLANT_M_SERVICE = "clients/lsp/__ws_plant_m_service__.ts";
const PLANT_M_AUGMENT = "clients/lsp/__ws_plant_m_augment__.ts";
const PLANT_M_HOST = "clients/lsp/__ws_plant_m_host__.ts";

const S_PLANT_LINES = [
	"void JSON.parse(JSON.stringify(this.host)).getCapabilitySnapshots();",
	"void Object.getPrototypeOf(this.host).getCapabilitySnapshots();",
	'void Object["getPrototypeOf"](this.host).getCapabilitySnapshots();',
	'void global.Reflect.get(this.host, "getCapabilitySnapshots");',
	"function looseHelper(value: unknown) { return JSON.parse(JSON.stringify(value)); }",
	"void looseHelper(this.host).getCapabilitySnapshots();",
	"type Loose = ReturnType<typeof JSON.parse>;",
	"void (this.host as { [key: string]: Loose }).getCapabilitySnapshots();",
	"function leakT<T>(v: WorkspaceSweepHost): T { return v as T; }",
	"void leakT<{ getCapabilitySnapshots(): void }>(this.host).getCapabilitySnapshots();",
	'void Reflect["get"](this.host, "x");',
	"void (this.host as any).someLspServiceMember;",
	"void (this.host as unknown);",
	"void (this.host as never);",
	"void (this.host as { checkDestroyed(): boolean } as WorkspaceSweepHost);",
	"void (this.host as { getCapabilitySnapshots(): void });",
	"void (this.host as WorkspaceSweepHost);",
	'void Reflect.get(this.host, "x");',
	"void escapedAny;",
	"void looseMap;",
	"void loosePromise;",
	"void looseUnion;",
	"void looseIntersection;",
	"function anyBound<T extends any>(value: T) { void value; }",
] as const;
const S_PLANT_EXTRAS = [
	"declare const escapedAny: any;",
	"declare const looseMap: { [key: string]: any };",
	"declare const loosePromise: Promise<any>;",
	"declare const looseUnion: Promise<any> | undefined;",
	"declare const looseIntersection: { [key: string]: any } & { tag: string };",
	"type Leaked = any;",
	"export const keepAny = (value: Leaked) => value;",
].join("\n");
const S_PLANT_SOURCE =
	`${sweepSource}\nexport class SweepEscapePlant {\n\tconstructor(private readonly host: WorkspaceSweepHost) {}\n\tprobe(): void {\n` +
	`${S_PLANT_LINES.map((line) => `\t\t${line}`).join("\n")}\n\t}\n}\n${S_PLANT_EXTRAS}\n` +
	"// @ts-ignore\n// @ts-expect-error\n// @ts-nocheck\n// @ts-check\n";
const S_PLANT_CLEAN =
	`${sweepSource}\nexport const frozen = [1, 2] as const;\n` +
	'export class SafeHostUse {\n\tconstructor(private readonly host: WorkspaceSweepHost) {}\n\tprobe(): void {\n\t\tconst host = this.host;\n\t\tvoid Object.assign({}, host);\n\t\tvoid Object["assign"]({}, this.host);\n\t}\n}\n';

const M_SERVICE_SOURCE = [
	"export class LSPService {",
	"\tprivate tryWorkspacePull(): void {}",
	"\tstatic WORKSPACE_DIAGNOSTICS_CONCURRENCY = 8;",
	'\tpublic ["try" + "WorkspacePull"](): void {}',
	'\tpublic ["warmupRetryBackoffMs"](): void {}',
	"}",
	"export interface LSPService {",
	"\trunWorkspaceDiagnosticsSwept(): void;",
	"}",
	"",
].join("\n");
const M_AUGMENT_SOURCE = [
	'import "./__ws_plant_m_service__.js";',
	'declare module "./__ws_plant_m_service__.js" {',
	"\tinterface LSPService {",
	"\t\tworkspacePullBudgetMs(): number;",
	"\t}",
	"}",
	"",
].join("\n");
const M_HOST_SOURCE = [
	"export interface WorkspaceSweepHost {",
	"\twarmupTimeoutMs(): number;",
	"}",
	"",
].join("\n");

function lineOf(source: string, marker: string): number {
	const index = source.indexOf(marker);
	if (index < 0) throw new Error(`plant marker missing: ${marker}`);
	return source.slice(0, index).split("\n").length;
}

type PlantRow = readonly [label: string, marker: string, expected: string];
const S_PLANTS: readonly PlantRow[] = [
	["S1 JSON.parse escape", "JSON.parse(JSON.stringify(this.host))", "any type"],
	["S1 getPrototypeOf escape", "Object.getPrototypeOf(this.host)", "any type"],
	[
		"S1 computed getPrototypeOf",
		'Object["getPrototypeOf"](this.host)',
		"any type",
	],
	["S1 global Reflect escape", "global.Reflect.get(this.host", "any type"],
	["S1 helper returning any", "void looseHelper(this.host)", "any type"],
	["S1 any-typed expression", "void escapedAny;", "any type"],
	["S1 any through index signature depth", "void looseMap;", "any type"],
	["S1 any through type argument depth", "void loosePromise;", "any type"],
	["S1 any through union depth", "void looseUnion;", "any type"],
	["S1 any through intersection depth", "void looseIntersection;", "any type"],
	[
		"S1 any-constrained type parameter",
		"function anyBound<T extends any>",
		"any type",
	],
	[
		"S2 aliased-any index assertion",
		"(this.host as { [key: string]: Loose })",
		"assertion to",
	],
	["S2 generic type-parameter assertion", "return v as T", "assertion to"],
	["T1 computed Reflect.get", 'Reflect["get"](this.host, "x")', "any type"],
	["as any assertion", "(this.host as any)", "assertion to"],
	["as unknown assertion", "(this.host as unknown)", "assertion to"],
	["as never assertion", "(this.host as never)", "assertion to"],
	[
		"double assertion",
		"(this.host as { checkDestroyed(): boolean } as WorkspaceSweepHost)",
		"assertion to",
	],
	[
		"LSPService-only assertion",
		"(this.host as { getCapabilitySnapshots(): void })",
		"assertion to",
	],
	[
		"non-as-const assertion",
		"(this.host as WorkspaceSweepHost)",
		"assertion to",
	],
	["direct Reflect.get", 'Reflect.get(this.host, "x")', "any type"],
	["@ts-ignore directive", "// @ts-ignore", "@ts-"],
	["@ts-expect-error directive", "// @ts-expect-error", "@ts-"],
	["T4 @ts-nocheck directive", "// @ts-nocheck", "@ts-"],
	["@ts-check directive prefix", "// @ts-check", "@ts-"],
];

const M_PLANTS: readonly (readonly [
	label: string,
	source: string,
	marker: string,
	expected: string,
])[] = [
	[
		"former LSPService member",
		M_SERVICE_SOURCE,
		"private tryWorkspacePull",
		"LSPService declares former sweep member `tryWorkspacePull`",
	],
	[
		"T3 static former LSPService member",
		M_SERVICE_SOURCE,
		"static WORKSPACE_DIAGNOSTICS_CONCURRENCY",
		"LSPService declares former sweep member `WORKSPACE_DIAGNOSTICS_CONCURRENCY`",
	],
	[
		"M1 computed LSPService key",
		M_SERVICE_SOURCE,
		'["try" + "WorkspacePull"]',
		"computed member name does not resolve to one string literal",
	],
	[
		"computed literal former LSPService member",
		M_SERVICE_SOURCE,
		'["warmupRetryBackoffMs"]',
		"LSPService declares former sweep member `warmupRetryBackoffMs`",
	],
	[
		"merged LSPService interface member",
		M_SERVICE_SOURCE,
		"runWorkspaceDiagnosticsSwept",
		"LSPService declares former sweep member `runWorkspaceDiagnosticsSwept`",
	],
	[
		"augmented LSPService member",
		M_AUGMENT_SOURCE,
		"workspacePullBudgetMs",
		"LSPService declares former sweep member `workspacePullBudgetMs`",
	],
	[
		"merged WorkspaceSweepHost member",
		M_HOST_SOURCE,
		"warmupTimeoutMs",
		"WorkspaceSweepHost declares former sweep member `warmupTimeoutMs`",
	],
];

let realTypeHits: readonly string[];
let realMemberHits: readonly string[];
let plantTypeHits: readonly string[];
let cleanPlantTypeHits: readonly string[];
let plantMemberHits: readonly string[];
let checker: ReturnType<typeof startWorkspaceSweepChecker> | undefined;

beforeAll(() => {
	checker = startWorkspaceSweepChecker({
		[SWEEP_FILE]: sweepSource,
		[SERVICE_FILE]: serviceSource,
		[PLANT_S]: S_PLANT_SOURCE,
		[PLANT_S_CLEAN]: S_PLANT_CLEAN,
		[PLANT_M_SERVICE]: M_SERVICE_SOURCE,
		[PLANT_M_AUGMENT]: M_AUGMENT_SOURCE,
		[PLANT_M_HOST]: M_HOST_SOURCE,
	});
	realTypeHits = checker.typeEscapes(SWEEP_FILE);
	realMemberHits = checker.formerMembers(SERVICE_FILE, SWEEP_FILE);
	plantTypeHits = checker.typeEscapes(PLANT_S);
	cleanPlantTypeHits = checker.typeEscapes(PLANT_S_CLEAN);
	plantMemberHits = checker.formerMembers(PLANT_M_SERVICE, PLANT_M_HOST);
});
afterAll(() => {
	checker?.close();
});

describe("#6236 workspace-sweep boundary census", () => {
	it("workspace-sweep.ts imports only admitted specifiers", () => {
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
		expect(realTypeHits).toEqual([]);
	});
	it("neither LSPService nor WorkspaceSweepHost declares a former sweep member", () => {
		expect(realMemberHits).toEqual([]);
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
			'A1 capabilities chain|import { getLSPService } from "./capabilities.js";',
			'A1 barrel re-export|export { X } from "./barrel.js";',
			'A2 symlink specifier|import { X } from "./link.js";',
			'escaped admitted specifier|import { X } from "./\\u0063lient.js";',
		]),
	)("refuses %s in workspace-sweep.ts", (_label, src) => {
		expect(indexImportHits(src)).not.toEqual([]);
	});

	it("admits an admitted specifier and a node builtin", () => {
		expect(
			indexImportHits(
				'import { isAuxiliary } from "./server-traits.js";\nimport os from "node:os";\nimport path from "node:path";',
			),
		).toEqual([]);
	});

	it("refuses the pi-lens checkout index path (C1)", () => {
		expect(
			indexImportHits(
				'import { X } from "../../../pi-lens/clients/lsp/index.js";',
			),
		).toEqual([
			'1: static import specifier not in the import allow list "../../../pi-lens/clients/lsp/index.js"',
		]);
	});

	it("admits as const and type-safe Object.assign of the host", () => {
		expect(cleanPlantTypeHits).toEqual([]);
	});

	it.each(S_PLANTS)(
		"refuses %s in workspace-sweep.ts",
		(_label, marker, expected) => {
			const line = lineOf(S_PLANT_SOURCE, marker);
			expect(
				plantTypeHits.some(
					(hit) => hit.startsWith(`${line}:`) && hit.includes(expected),
				),
			).toBe(true);
		},
	);

	it.each(M_PLANTS)("refuses %s", (_label, source, marker, expected) => {
		const line = lineOf(source, marker);
		expect(
			plantMemberHits.some(
				(hit) => hit.startsWith(`${line}:`) && hit.includes(expected),
			),
		).toBe(true);
	});
});
