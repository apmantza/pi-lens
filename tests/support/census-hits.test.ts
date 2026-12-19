/**
 * The census seam's own plants (slice 0, refs #6372): one plant per row of
 * STATE_TABLE.md, plus one plant per seam guard and admission meta-guard.
 * The classifiers below use only the seam's shallow site view: no binding,
 * member-chain, destructuring or constant-fold resolution exists to call.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { TREE_WALK_TIMEOUT_MS } from "./test-timeout-scale.js";
import {
	censusHits,
	censusHitsSource,
	type CensusAdmission,
	type CensusHit,
	type CensusView,
	type CensusVerdict,
} from "./census-hits.js";

const hit = (name: string): CensusVerdict => ({ hit: true, name });
const good = (why = "owner form"): CensusVerdict => ({ knownGood: true, why });
const TEST_NAMES = new Set(["PI_LENS_TEST_X"]);
const OWNER_HELPERS = new Set([
	"classifyRunOutcome",
	"finishParsedRun",
	"finishLaneRun",
	"skipUnlessToolRan",
	"formatToolFailure",
	"processCutShort",
]);
const STATUS_NAMES = new Set(["status", "exitCode"]);

function isTestName(name: string): boolean {
	return name.startsWith("PI_LENS_TEST_") || TEST_NAMES.has(name);
}

function fieldOf(node: SgNode, name: string): SgNode | undefined {
	return (node.field(name as never) as unknown as SgNode | null) ?? undefined;
}

function parentKind(parent: SgNode | null): string {
	if (!parent) return "expression_statement";
	const kind = String(parent.kind());
	return kind === "assignment_pattern" ? "object_assignment_pattern" : kind;
}

function isGlobalName(node: SgNode | undefined): boolean {
	return (
		node?.kind() === "identifier" &&
		["globalThis", "global", "self"].includes(node.text())
	);
}

function isDirectProcessObject(
	node: SgNode | undefined,
	view: CensusView,
): boolean {
	if (!node) return false;
	if (node.kind() === "identifier") return node.text() === "process";
	if (
		node.kind() !== "member_expression" &&
		node.kind() !== "subscript_expression"
	)
		return false;
	const property = view.property(node);
	return (
		property?.name === "process" &&
		property.decodedAtSite &&
		isGlobalName(fieldOf(node, "object"))
	);
}

function isDirectEnvObject(
	node: SgNode | undefined,
	view: CensusView,
): boolean {
	if (
		!node ||
		(node.kind() !== "member_expression" &&
			node.kind() !== "subscript_expression")
	)
		return false;
	const property = view.property(node);
	return (
		property?.name === "env" &&
		property.decodedAtSite &&
		isDirectProcessObject(fieldOf(node, "object"), view)
	);
}

function envVerdict(node: SgNode, view: CensusView): CensusVerdict {
	const kind = node.kind();
	if (kind === "comment" || kind === "property_identifier") return "outside";
	if (kind === "call_expression" || kind === "new_expression") {
		const text = node.text();
		if (/\beval\b|\bFunction\b|\bconstructor\b/.test(text))
			return hit("<metaprogramming>");
		if (/\brequire\b|\bimport\b/.test(text)) return hit("<escape:call>");
		if (/^Reflect\.get\b/.test(text)) return hit("<escape-global:arguments>");
		if (/process\.env|process\[|\bPI_LENS_TEST_|\bnode:process\b/.test(text))
			return hit("<escape:call>");
		return "outside";
	}
	if (kind === "import_statement" || kind === "export_statement") {
		const text = node.text();
		if (
			/(?:node:)?process|PI_LENS_TEST_|\benv\b|globalThis|\bglobal\b|\bself\b/.test(
				text,
			)
		)
			return hit(
				kind === "export_statement" ? "<escape:export>" : "<escape:import>",
			);
		return "outside";
	}
	if (kind === "string" || kind === "template_string") {
		const value = view.string(node);
		if (
			value !== undefined &&
			(isTestName(value) ||
				value.includes("PI_LENS_TEST_") ||
				value.includes("process.env"))
		)
			return hit("<escape:literal>");
		if (
			value === undefined &&
			kind === "template_string" &&
			/\$\{/.test(node.text()) &&
			/process|PI_LENS|env/.test(node.text())
		)
			return hit("<escape:literal>");
		return "outside";
	}
	if (kind === "spread_element") {
		if (/\benv\b|process|globalThis/.test(node.text()))
			return hit("<escape:spread_element>");
		return "outside";
	}
	if (kind === "member_expression" || kind === "subscript_expression") {
		const property = view.property(node);
		const objectNode = fieldOf(node, "object");
		if (isDirectEnvObject(node, view)) {
			const parent = node.parent();
			if (
				parent &&
				(parent.kind() === "member_expression" ||
					parent.kind() === "subscript_expression")
			)
				return "outside";
			return hit(`<escape:${parentKind(parent)}>`);
		}
		if (isDirectEnvObject(objectNode, view)) {
			if (!property || property.name === undefined)
				return hit(`<computed:${property?.keyNode?.text() ?? ""}>`);
			if (!property.decodedAtSite)
				return hit(`<computed:${property.keyNode?.text() ?? property.name}>`);
			if (isTestName(property.name)) return hit(property.name);
			return good();
		}
		if (isDirectProcessObject(node, view)) {
			const parent = node.parent();
			if (
				parent &&
				(parent.kind() === "member_expression" ||
					parent.kind() === "subscript_expression")
			)
				return "outside";
			return hit(`<escape-process:${parentKind(parent)}>`);
		}
		const parentObject = objectNode;
		if (
			isDirectProcessObject(parentObject, view) ||
			isGlobalName(parentObject)
		) {
			if (!property || property.name === undefined)
				return hit(`<computed:${property?.keyNode?.text() ?? ""}>`);
			if (!property.decodedAtSite)
				return hit(`<computed:${property.keyNode?.text() ?? property.name}>`);
			if (isTestName(property.name)) return hit(property.name);
			return hit(`<escape:${kind}>`);
		}
		if (
			property?.name !== undefined &&
			property.decodedAtSite &&
			isTestName(property.name)
		)
			return hit(property.name);
		if (property?.name === "env" && property.decodedAtSite)
			return hit("<escape:env>");
		return "outside";
	}
	if (kind === "identifier") {
		const name = node.text();
		if (name === "eval" || name === "Function") return hit("<metaprogramming>");
		if (name === "require") return hit("<escape:call>");
		if (name === "process") {
			const parent = node.parent();
			if (!parent) return hit("<escape-process:expression_statement>");
			const parentNodeKind = parent.kind();
			if (
				parentNodeKind === "member_expression" ||
				parentNodeKind === "subscript_expression"
			)
				return "outside";
			if (
				parentNodeKind === "unary_expression" &&
				fieldOf(parent, "operator")?.text() === "typeof"
			)
				return good();
			return hit(`<escape-process:${parentKind(parent)}>`);
		}
		if (["globalThis", "global", "self"].includes(name)) {
			const parent = node.parent();
			if (
				parent &&
				(parent.kind() === "member_expression" ||
					parent.kind() === "subscript_expression")
			)
				return "outside";
			if (!parent) return hit("<escape-global:expression_statement>");
			if (
				parent.kind() === "variable_declarator" ||
				parent.kind() === "arguments"
			)
				return hit(`<escape-global:${parent.kind()}>`);
			return "outside";
		}
		return "outside";
	}
	return "outside";
}

function outcomeVerdict(node: SgNode, view: CensusView): CensusVerdict {
	const kind = node.kind();
	if (kind === "comment") return "outside";
	if (kind === "property_identifier") {
		if (
			node.parent()?.kind() === "pair_pattern" &&
			STATUS_NAMES.has(node.text())
		)
			return hit("status-branch");
		return "outside";
	}
	if (kind === "import_statement" || kind === "export_statement") {
		return "outside";
	}
	if (kind === "call_expression") {
		const callee = view.callee(node);
		if (callee?.kind() === "identifier") {
			if (
				view.importsDirectly(callee, "classifyRunOutcome", "./spawn-outcome.js")
			)
				return good();
			for (const owner of OWNER_HELPERS)
				if (view.importsDirectly(callee, owner, "./spawn-outcome.js"))
					return good();
			if (OWNER_HELPERS.has(callee.text())) return hit("<escape:call>");
		}
		if (callee?.kind() === "subscript_expression")
			return hit("<computed-callee>");
		return "outside";
	}
	if (kind === "spread_element") return hit("<handoff:spread_element>");
	if (kind === "return_statement") {
		if (
			/return\b.*\b(?:status|exitCode|outcome|result|spawn\w*)\b/.test(
				node.text(),
			)
		)
			return hit("<handoff:return_statement>");
		return "outside";
	}
	if (kind === "member_expression" || kind === "subscript_expression") {
		const property = view.property(node);
		if (property?.name === undefined) {
			if (kind === "subscript_expression") return hit("<computed-status>");
			return "outside";
		}
		if (!STATUS_NAMES.has(property.name)) return "outside";
		const parent = node.parent();
		if (
			parent?.kind() === "as_expression" ||
			parent?.kind() === "satisfies_expression" ||
			parent?.kind() === "type_assertion"
		)
			return hit(`<escape:${parent.kind()}>`);
		if (
			parent?.kind() === "parenthesized_expression" ||
			parent?.kind() === "non_null_expression"
		)
			return hit(`<escape:${parent.kind()}>`);
		const objectNode = fieldOf(node, "object");
		if (objectNode?.kind() === "call_expression") {
			const callee = view.callee(objectNode);
			for (const owner of OWNER_HELPERS)
				if (view.importsDirectly(callee, owner, "./spawn-outcome.js"))
					return good();
		}
		if (parent?.kind() === "arguments") return hit("<handoff:arguments>");
		if (parent?.kind() === "return_statement")
			return hit("<handoff:return_statement>");
		return hit("status-branch");
	}
	if (kind === "identifier") {
		if (STATUS_NAMES.has(node.text())) return hit("status-branch");
		return "outside";
	}
	return "outside";
}

function hasLayoutToken(value: string): boolean {
	return (
		value === "ast-grep-rules" ||
		value === "rules" ||
		value.includes("ast-grep")
	);
}

function layoutVerdict(node: SgNode, view: CensusView): CensusVerdict {
	const kind = node.kind();
	if (kind === "comment" || kind === "property_identifier") return "outside";
	if (kind === "import_statement" || kind === "export_statement") {
		const text = node.text();
		if (
			kind === "import_statement" &&
			/import\s*\{[^}]*\b(?:getAstGrepRuleSources|resolveBaselineSgconfig)(?:\s+as\s+\w+)?\b[^}]*\}\s*from\s*["']\.\/sgconfig\.js["']/.test(
				text,
			)
		)
			return "outside";
		if (
			/ast-grep|sgconfig|\brules\b|RuleSources|BaselineSgconfig|export\b.*from/.test(
				text,
			)
		)
			return hit("<escape:import>");
		if (/\b(?:require|import)\s*\(/.test(text)) return hit("<escape:import>");
		return "outside";
	}
	if (kind === "string" || kind === "template_string") {
		const value = view.string(node);
		if (value !== undefined) {
			if (hasLayoutToken(value)) return hit("layout-literal");
			return "outside";
		}
		if (kind === "string" || !node.text().includes("${"))
			return hit("layout-literal");
		if (/ast-grep|rules/.test(node.text())) return hit("layout-literal");
		return "outside";
	}
	if (kind === "binary_expression") {
		if (/["'`][^"'`]*(?:ast|grep|rules)[^"'`]*["'`]/.test(node.text()))
			return hit("layout-fold");
		return "outside";
	}
	if (kind === "call_expression") {
		const callee = view.callee(node);
		if (
			callee &&
			(view.importsDirectly(callee, "getAstGrepRuleSources", "./sgconfig.js") ||
				view.importsDirectly(
					callee,
					"resolveBaselineSgconfig",
					"./sgconfig.js",
				))
		)
			return good();
		if (callee?.kind() === "subscript_expression")
			return hit("layout-computed-callee");
		if (callee?.kind() === "identifier") {
			if (
				callee.text() === "getAstGrepRuleSources" ||
				callee.text() === "resolveBaselineSgconfig"
			)
				return hit("<escape:import>");
			if (callee.text() === "require") return hit("<escape:import>");
		}
		if (callee?.kind() === "import" || /\bimport\s*\(/.test(node.text()))
			return hit("<escape:import>");
		if (
			/\bjoin\s*\(/.test(node.text()) &&
			/\bast\b|\bgrep\b|\brules\b|ast-grep/.test(node.text())
		)
			return hit("layout-literal");
		return "outside";
	}
	if (kind === "member_expression" || kind === "subscript_expression") {
		const property = view.property(node);
		if (property?.name === "ruleDirs") return hit("layout-list");
		if (kind === "subscript_expression" && property?.name === undefined)
			return hit("layout-computed-key");
		return "outside";
	}
	if (kind === "identifier") {
		if (node.text() === "ruleDirs") return hit("layout-list");
		if (
			node.text() === "getAstGrepRuleSources" ||
			node.text() === "resolveBaselineSgconfig" ||
			node.text() === "require"
		) {
			let parent = node.parent();
			while (parent) {
				const parentKind = parent.kind();
				if (
					parentKind === "import_specifier" ||
					parentKind === "import_clause" ||
					parentKind === "named_imports" ||
					parentKind === "namespace_import" ||
					parentKind === "import_statement"
				)
					return "outside";
				if (parentKind === "call_expression") return "outside";
				parent = parent.parent();
			}
			return hit("<escape:import>");
		}
		return "outside";
	}
	if (
		kind === "as_expression" ||
		kind === "satisfies_expression" ||
		kind === "type_assertion"
	) {
		if (/ast-grep|rules/.test(node.text())) return hit(`<escape:${kind}>`);
		return "outside";
	}
	if (kind === "parenthesized_expression") {
		if (/ast-grep|rules/.test(node.text()))
			return hit("<escape:parenthesized_expression>");
		return "outside";
	}
	return "outside";
}

const PLANT = "clients/plant.ts";
const scanEnv = (source: string, file = PLANT): CensusHit[] =>
	censusHitsSource(source, file, {
		strings: "keep",
		knownGood: envVerdict,
	}).hits;
const scanOutcome = (source: string, file = PLANT): CensusHit[] =>
	censusHitsSource(source, file, {
		strings: "blank",
		knownGood: outcomeVerdict,
	}).hits;
const scanLayout = (source: string, file = PLANT): CensusHit[] =>
	censusHitsSource(source, file, {
		strings: "keep",
		knownGood: layoutVerdict,
	}).hits;

function probe(
	source: string,
	predicate: (node: SgNode, view: CensusView) => boolean,
): CensusHit[] {
	return censusHitsSource(source, PLANT, {
		strings: "keep",
		knownGood: (node, view) =>
			predicate(node, view) ? hit("probe") : "outside",
	}).hits;
}

describe("census-hits state table reach forms", () => {
	it("direct member", () => {
		expect(
			scanEnv("const a = process.env.PI_LENS_TEST_X;").length,
		).toBeGreaterThan(0);
		expect(scanEnv("const a = process.env.HOME;")).toEqual([]);
		expect(
			scanOutcome('const r = spawnSync("x"); if (r.status !== 0) return r;')
				.length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome("const o = { run: spawnSync('x') }; if (o.run.status) {}")
				.length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome(
				'import { classifyRunOutcome } from "./spawn-outcome.js"; classifyRunOutcome(spawnSync("x")).status;',
			),
		).toEqual([]);
		expect(scanLayout('const x = "ast-grep-rules";').length).toBeGreaterThan(0);
		expect(
			censusHitsSource('const x = "ast-grep-rules";', "clients/sgconfig.ts", {
				strings: "keep",
				isGuardedRoot: () => "owner",
				knownGood: layoutVerdict,
			}).hits,
		).toEqual([]);
	});

	it("bracket with literal", () => {
		expect(
			scanEnv('const a = process.env["HOME"]; const b = process["env"].HOME;'),
		).toEqual([]);
		expect(
			scanEnv('const a = process.env["PI_LENS_TEST_X"];').length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome('const r = spawnSync("x"); if (r["status"] === null) {}')
				.length,
		).toBeGreaterThan(0);
		expect(scanLayout('path["join"](cwd, "rules");').length).toBeGreaterThan(0);
	});

	it("bracket with escaped literal", () => {
		expect(
			scanEnv('const a = process.env["\\x50I_LENS_TEST_X"];').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('const a = process.env["\\u0050I_LENS_TEST_X"];').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('const a = process.env["PI_LENS_TEST_\\x58"];').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv("const a = process.env.\\u0050I_LENS_TEST_X;").length,
		).toBeGreaterThan(0);
		expect(
			scanLayout('const x = "\\x61st-grep-rules";').length,
		).toBeGreaterThan(0);
	});

	it("computed key with a resolvable binding is a hit", () => {
		expect(
			scanEnv('const K = "PI_LENS_TEST_X"; const a = process.env[K];').some(
				(h) => h.name === "<computed:K>",
			),
		).toBe(true);
		expect(
			scanEnv('const K = { env: "env" }; process[K.env].HOME;').length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome(
				'const r = spawnSync("x"); const s = r.status; if (s !== 0) {}',
			).length,
		).toBeGreaterThan(0);
		expect(
			scanLayout(
				'const rulesDir = "ast-grep-rules"; path.join(root, rulesDir);',
			).length,
		).toBeGreaterThan(0);
	});

	it("computed key with an unresolvable expression fails closed", () => {
		expect(scanEnv("const a = process.env[name];").length).toBeGreaterThan(0);
		expect(
			scanEnv("const a = process.env[`PI_LENS_${s}`];").length,
		).toBeGreaterThan(0);
		expect(scanEnv("const a = process.env[`HOME`];")).toEqual([]);
		expect(
			scanEnv('const a = process.env["PI_LENS_" + "TEST_X"];').length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome('const r = spawnSync("x"); if (r[k]) {}').length,
		).toBeGreaterThan(0);
		expect(scanLayout("const x = `ast-grep-${s}`;").length).toBeGreaterThan(0);
		expect(scanLayout('const x = "ast" + "grep";').length).toBeGreaterThan(0);
		expect(
			scanLayout('const x = ["ast","grep","rules"].join("-");').length,
		).toBeGreaterThan(0);
		expect(
			scanLayout('const x = ["ast","grep",s].join("-");').length,
		).toBeGreaterThan(0);
	});

	it("alias binding", () => {
		expect(
			scanEnv("const env = process.env; const a = env.HOME;").some(
				(h) => h.name === "<escape:variable_declarator>",
			),
		).toBe(true);
		expect(
			scanEnv("const p = process; const a = p.env.HOME;").some((h) =>
				h.name.includes("escape-process"),
			),
		).toBe(true);
		expect(
			scanEnv(
				"let env = process.env; env = other; const a = env.PI_LENS_TEST_X;",
			).length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome('const r = spawnSync("x"); if (r.status) {}').length,
		).toBeGreaterThan(0);
		expect(
			scanLayout(
				'import { getAstGrepRuleSources } from "./sgconfig.js"; const sources = getAstGrepRuleSources(root);',
			),
		).toEqual([]);
		expect(
			scanLayout('const dirs = ["ast-grep-rules"]; path.join(root, dirs[0]);')
				.length,
		).toBeGreaterThan(0);
	});

	it("destructure nested renamed default is a hit", () => {
		expect(
			scanEnv("const { PI_LENS_TEST_X } = process.env;").length,
		).toBeGreaterThan(0);
		expect(
			scanEnv("const { a: { PI_LENS_TEST_X } } = process.env;").length,
		).toBeGreaterThan(0);
		expect(
			scanEnv("const { env: e } = process; const a = e.PI_LENS_TEST_X;").length,
		).toBeGreaterThan(0);
		expect(
			scanEnv("const { env = process.env } = {};").some(
				(h) => h.name === "<escape:object_assignment_pattern>",
			),
		).toBe(true);
		expect(
			scanEnv("const { platform, arch } = process;").some((h) =>
				h.name.includes("escape-process"),
			),
		).toBe(true);
		expect(
			scanOutcome(
				'const r = spawnSync("x"); const { status: s = 0 } = r; if (s !== 0) {}',
			).length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome(
				'const r = spawnSync("x"); const [status = 0] = r; if (status !== 0) {}',
			).length,
		).toBeGreaterThan(0);
		expect(
			scanLayout("const { ruleDirs } = privateConfig; use(ruleDirs);").length,
		).toBeGreaterThan(0);
	});

	it("import require and dynamic import of the guarded module", () => {
		expect(
			scanEnv(
				'import { env } from "node:process"; const a = env.PI_LENS_TEST_X;',
			).length,
		).toBeGreaterThan(0);
		expect(
			scanEnv(
				'import { env as e } from "node:process"; const a = e.PI_LENS_TEST_X;',
			).length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('import p from "process"; const a = p.env.PI_LENS_TEST_X;')
				.length,
		).toBeGreaterThan(0);
		expect(
			scanEnv(
				'const p = require("node:process"); const a = p.env.PI_LENS_TEST_X;',
			).length,
		).toBeGreaterThan(0);
		expect(
			scanEnv(
				'const p = module.require("process"); const a = p.env.PI_LENS_TEST_X;',
			).length,
		).toBeGreaterThan(0);
		expect(
			scanEnv(
				'const p = await import("node:process"); const a = p.env.PI_LENS_TEST_X;',
			).length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('import { env } from "./barrel.js"; env.PI_LENS_TEST_X;').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('import { proc } from "./local.js"; proc.env.PI_LENS_TEST_X;')
				.length,
		).toBeGreaterThan(0);
		expect(
			scanEnv(
				'import * as barrel from "./barrel.js"; barrel.env.PI_LENS_TEST_X;',
			).length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('export { env } from "node:process";').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('import { env } from "node:process";').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv("const p = require(modName); p.env.PI_LENS_TEST_X;").length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('module["require"]("node:process");').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('const r = require; r("node:process");').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv("const p = await import(spec); p.env.PI_LENS_TEST_X;").length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('import("node:process").then(p => p.env.PI_LENS_TEST_X);').length,
		).toBeGreaterThan(0);
		expect(
			scanLayout(
				'import { getAstGrepRuleSources } from "./sgconfig.js"; getAstGrepRuleSources(root);',
			),
		).toEqual([]);
		expect(scanLayout("getAstGrepRuleSources(root);").length).toBeGreaterThan(
			0,
		);
		expect(scanLayout("import(spec);").length).toBeGreaterThan(0);
	});

	it("global object aliases", () => {
		expect(scanEnv("const a = globalThis.process.env.HOME;")).toEqual([]);
		expect(scanEnv('const a = globalThis["process"].env.HOME;')).toEqual([]);
		expect(
			scanEnv("const a = globalThis.process.env.PI_LENS_TEST_X;").length,
		).toBeGreaterThan(0);
		expect(
			scanEnv("const g = globalThis; const a = g.process.env.HOME;").length,
		).toBeGreaterThan(0);
		expect(
			scanEnv("const p = globalThis.process; const a = p.env.HOME;").length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('Reflect.get(globalThis, "process");').length,
		).toBeGreaterThan(0);
		expect(scanEnv("Reflect.get(globalThis, key);").length).toBeGreaterThan(0);
	});

	it("helper parameter and return handoff", () => {
		expect(
			scanEnv("f(process.env);").some((h) => h.name === "<escape:arguments>"),
		).toBe(true);
		expect(
			scanEnv("function f(env = process.env) { return env; }").some(
				(h) => h.name === "<escape:required_parameter>",
			),
		).toBe(true);
		expect(
			scanEnv("function f() { return process.env; }").some(
				(h) => h.name === "<escape:return_statement>",
			),
		).toBe(true);
		expect(scanEnv("function read(env) { return env.HOME; }")).toEqual([]);
		expect(
			scanOutcome('const r = spawnSync("x"); check(r.status);').some(
				(h) => h.name === "<handoff:arguments>",
			),
		).toBe(true);
		expect(
			scanOutcome("function f() { return outcome; }").length,
		).toBeGreaterThan(0);
		expect(
			scanLayout('const b = path.join; b(cwd, "rules");').length,
		).toBeGreaterThan(0);
	});

	it("spread", () => {
		expect(
			scanEnv("const x = { ...process.env };").some(
				(h) => h.name === "<escape:spread_element>",
			),
		).toBe(true);
		expect(
			scanEnv("const env = process.env; f(...env);").some(
				(h) => h.name === "<escape:spread_element>",
			),
		).toBe(true);
		expect(
			scanOutcome('const r = spawnSync("x"); f(...r);').some(
				(h) => h.name === "<handoff:spread_element>",
			),
		).toBe(true);
		expect(
			scanLayout(
				'const ruleDirs = ["ast-grep-rules"]; const x = [...ruleDirs];',
			).length,
		).toBeGreaterThan(0);
	});

	it("as satisfies and type assertion wrappers stay opaque", () => {
		expect(
			scanEnv("const x = process.env as NodeJS.ProcessEnv;").some(
				(h) => h.name === "<escape:as_expression>",
			),
		).toBe(true);
		expect(
			scanEnv("const x = process.env satisfies NodeJS.ProcessEnv;").some(
				(h) => h.name === "<escape:satisfies_expression>",
			),
		).toBe(true);
		expect(
			scanEnv("const x = <NodeJS.ProcessEnv>process.env;").some(
				(h) => h.name === "<escape:type_assertion>",
			),
		).toBe(true);
		expect(
			scanOutcome(
				'const r = spawnSync("x"); if ((r.status as number) !== 0) {}',
			)
				.map((h) => h.name)
				.includes("<escape:as_expression>"),
		).toBe(true);
		expect(
			scanLayout('const x = "ast-grep-rules" as string;').some(
				(h) => h.name === "<escape:as_expression>",
			),
		).toBe(true);
	});

	it("parenthesized and non-null wrappers are hits", () => {
		expect(
			scanEnv("function f(x = 1) { return (process.env); }").some(
				(h) => h.name === "<escape:parenthesized_expression>",
			),
		).toBe(true);
		expect(
			scanOutcome('const r = spawnSync("x"); if ((r.status) !== 0) {}').map(
				(h) => h.name,
			),
		).toContain("<escape:parenthesized_expression>");
		expect(
			scanOutcome('const r = spawnSync("x"); if (r.status! !== 0) {}').map(
				(h) => h.name,
			),
		).toContain("<escape:non_null_expression>");
		expect(scanLayout('const x = ("ast-grep-rules");').length).toBeGreaterThan(
			0,
		);
	});

	it("optional chaining", () => {
		expect(
			scanEnv("const a = process?.env?.HOME; const b = process?.['env'].HOME;"),
		).toEqual([]);
		expect(
			scanEnv("const a = process?.env?.PI_LENS_TEST_X;").length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome('const r = spawnSync("x"); if (r?.status) {}').length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome('const r = spawnSync("x"); if (0 !== r?.status) {}').length,
		).toBeGreaterThan(0);
		expect(
			scanLayout("const x = privateConfig?.ruleDirs;").length,
		).toBeGreaterThan(0);
	});

	it("typeof guard", () => {
		expect(scanEnv('const has = typeof process !== "undefined";')).toEqual([]);
	});

	it("branch shapes beyond a single equality", () => {
		for (const source of [
			'const r = spawnSync("x"); if (r.status !== 1) {}',
			'const r = spawnSync("x"); if (r.status >= 2) {}',
			'const r = spawnSync("x"); switch (r.status) { case 0: break; }',
			'const r = spawnSync("x"); const x = r.status ?? 0;',
			'const r = spawnSync("x"); const x = r.status ? 1 : 2;',
			'const r = spawnSync("x"); while (r.status) {}',
		])
			expect(scanOutcome(source).length, source).toBeGreaterThan(0);
	});

	it("metaprogramming fails closed", () => {
		expect(scanEnv('Reflect.get(process, "env");').length).toBeGreaterThan(0);
		expect(
			scanEnv('Reflect.get(globalThis, "process");').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('eval("process.env.PI_LENS_TEST_X");').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('new Function("return process.env");').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('(0, eval)("process.env.PI_LENS_TEST_X");').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('globalThis["eval"]("process.env.PI_LENS_TEST_X");').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('const e = eval; e("process.env.PI_LENS_TEST_X");').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('const F = Function; F("return process.env");').length,
		).toBeGreaterThan(0);
		expect(
			scanEnv('Function.prototype.constructor("return process.env");').length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome('const r = spawnSync("x"); r[k]();').length,
		).toBeGreaterThan(0);
		expect(scanLayout('path[key](cwd, "rules");').length).toBeGreaterThan(0);
		expect(scanLayout('path["join"](cwd, dirVar);').length).toBeGreaterThan(0);
	});
});

describe("census-hits admission meta-guards", () => {
	const guardVerdict = (node: SgNode): CensusVerdict =>
		node.kind() === "identifier" && node.text() === "GUARD"
			? hit("guard")
			: "outside";
	const longReason =
		"planted admission reason that is comfortably over the forty character floor";
	const source = "function f() {\n\tGUARD;\n\tconst ok = 1;\n}\n";
	const lineHitAnchor = "f :: GUARD;";

	function run(
		plants: string,
		admissions: CensusAdmission[],
		strings: "keep" | "blank" = "keep",
	): { hits: CensusHit[]; problems: string[] } {
		return censusHitsSource(plants, PLANT, {
			strings,
			knownGood: guardVerdict,
			admissions,
		});
	}

	it("admits a live anchored hit with a real reason", () => {
		expect(
			run(source, [
				{
					file: PLANT,
					name: "guard",
					anchor: lineHitAnchor,
					reason: longReason,
				},
			]),
		).toEqual({ hits: [], problems: [] });
	});

	it("reds a stale admission row", () => {
		const result = run(source, [
			{
				file: PLANT,
				name: "guard",
				anchor: "f :: const ok = 1;",
				reason: longReason,
			},
		]);
		expect(result.problems.some((p) => p.includes("stale admission"))).toBe(
			true,
		);
	});

	it("reds an anchor drift row", () => {
		const result = run(source, [
			{
				file: PLANT,
				name: "guard",
				anchor: "f :: const removed = 1;",
				reason: longReason,
			},
		]);
		expect(result.problems.some((p) => p.includes("anchor drift"))).toBe(true);
	});

	it("reds duplicate admission rows", () => {
		const row = {
			file: PLANT,
			name: "guard",
			anchor: lineHitAnchor,
			reason: longReason,
		};
		const result = run(source, [row, { ...row }]);
		expect(result.problems.some((p) => p.includes("duplicate admission"))).toBe(
			true,
		);
	});

	it("reds an ambiguous twin-anchor hit", () => {
		const twin = "function f() {\n\tGUARD;\n\tGUARD;\n}\n";
		const result = run(twin, [
			{ file: PLANT, name: "guard", anchor: lineHitAnchor, reason: longReason },
		]);
		expect(result.problems.some((p) => p.includes("ambiguous admission"))).toBe(
			true,
		);
		expect(result.hits.length).toBe(1);
	});

	it("reds a short admission reason", () => {
		const result = run(source, [
			{
				file: PLANT,
				name: "guard",
				anchor: lineHitAnchor,
				reason: "too short",
			},
		]);
		expect(
			result.problems.some((p) => p.includes("short admission reason")),
		).toBe(true);
	});

	it("count semantics admit copies only when the row names the count", () => {
		const twin = "function f() {\n\tGUARD;\n\tGUARD;\n}\n";
		const copied = run(twin, [
			{ file: PLANT, name: "guard", anchor: lineHitAnchor, reason: longReason },
		]);
		expect(copied.hits.length).toBe(1);
		expect(copied.hits[0]?.line).toBe(3);
		const counted = run(twin, [
			{
				file: PLANT,
				name: "guard",
				anchor: lineHitAnchor,
				count: 2,
				reason: longReason,
			},
		]);
		expect(counted).toEqual({ hits: [], problems: [] });
	});

	it("reds a multi-line template or comment that tries to satisfy an anchor", () => {
		const template = "function f() {\n\tconst t = `\nGUARD;\n`;\n}\n";
		const templateResult = run(
			template,
			[
				{
					file: PLANT,
					name: "guard",
					anchor: lineHitAnchor,
					reason: longReason,
				},
			],
			"keep",
		);
		expect(
			templateResult.problems.some((p) => p.includes("anchor drift")),
		).toBe(true);
		const comment = "function f() {\n\t// GUARD;\n\tconst ok = 1;\n}\n";
		const commentResult = run(
			comment,
			[
				{
					file: PLANT,
					name: "guard",
					anchor: lineHitAnchor,
					reason: longReason,
				},
			],
			"keep",
		);
		expect(commentResult.problems.some((p) => p.includes("anchor drift"))).toBe(
			true,
		);
	});

	it("keeps an anchor whose code line itself contains the owner separator", () => {
		const topLevel = 'GUARD(" :: ");\n';
		const result = run(topLevel, [
			{
				file: PLANT,
				name: "guard",
				anchor: 'GUARD(" :: ");',
				reason: longReason,
			},
		]);
		expect(result).toEqual({ hits: [], problems: [] });
	});

	it("hands the chosen string policy to the anchor text", () => {
		const literalSource = 'const token = "GUARD";';
		const knownGood = (node: SgNode, view: CensusView): CensusVerdict =>
			node.kind() === "string" && view.string(node) === "GUARD"
				? hit("literal")
				: "outside";
		const kept = censusHitsSource(literalSource, PLANT, {
			strings: "keep",
			knownGood,
		});
		const blanked = censusHitsSource(literalSource, PLANT, {
			strings: "blank",
			knownGood,
		});
		expect(kept.hits[0]?.anchor).toContain('"GUARD"');
		expect(blanked.hits[0]?.anchor).not.toContain('"GUARD"');
	});
});

describe("census-hits seam mechanics", () => {
	it("fails closed on an unrecognized or malformed classifier verdict", () => {
		const malformedVerdicts: unknown[] = [
			undefined,
			null,
			"known-good",
			{ knownGood: true },
			{ hit: true, name: "" },
			{ knownGood: true, hit: true, name: "x", why: "y" },
		];
		for (const malformed of malformedVerdicts) {
			const result = censusHitsSource("GUARD;", PLANT, {
				strings: "keep",
				knownGood: (node) =>
					node.kind() === "identifier" && node.text() === "GUARD"
						? (malformed as CensusVerdict)
						: "outside",
			});
			expect(result.hits.map((h) => h.name)).toEqual(["<unresolved>"]);
		}
	});

	it("decodes cooked string and identifier property spellings at the site", () => {
		expect(
			probe(
				'const x = process.env["\\x50"];',
				(node, view) =>
					node.kind() === "subscript_expression" &&
					view.property(node)?.name === "P" &&
					view.property(node)?.decodedAtSite === true,
			).length,
		).toBeGreaterThan(0);
		expect(
			probe('const K = "HOME"; process.env[K];', (node, view) => {
				if (node.kind() !== "subscript_expression") return false;
				const property = view.property(node);
				return (
					property?.name === undefined && property?.decodedAtSite === false
				);
			}).length,
		).toBeGreaterThan(0);
	});

	it("accepts only a canonical direct import binding for owner calls", () => {
		expect(
			scanLayout(
				'import { getAstGrepRuleSources } from "./sgconfig.js"; getAstGrepRuleSources(root);',
			),
		).toEqual([]);
		expect(
			scanLayout(
				'import { getAstGrepRuleSources } from "./other.js"; getAstGrepRuleSources(root);',
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				'import { getAstGrepRuleSources } from "./sgconfig.js"; function f(getAstGrepRuleSources: any) { getAstGrepRuleSources(root); }',
				(node, view) =>
					node.kind() === "call_expression" &&
					view.callee(node)?.text() === "getAstGrepRuleSources" &&
					!view.importsDirectly(
						view.callee(node),
						"getAstGrepRuleSources",
						"./sgconfig.js",
					),
			).length,
		).toBeGreaterThan(0);
	});

	it(
		"walks a rooted population and enforces the floor",
		() => {
			const fixture = setupTestEnvironment("pi-lens-census-hits-");
			try {
				fs.mkdirSync(path.join(fixture.tmpDir, "src"), { recursive: true });
				fs.writeFileSync(
					path.join(fixture.tmpDir, "src/plant.ts"),
					'const a = "GUARD";\n',
				);
				const base = fixture.tmpDir;
				const seen: string[] = [];
				const literalGuard = (node: SgNode, view: CensusView): CensusVerdict =>
					node.kind() === "string" && view.string(node) === "GUARD"
						? hit("literal")
						: "outside";
				const result = censusHits({
					roots: [path.join(base, "src")],
					base,
					strings: "keep",
					isGuardedRoot: (rel) => {
						seen.push(rel);
						return rel === "src/plant.ts" ? "population" : "outside";
					},
					knownGood: literalGuard,
					minPopulation: 1,
				});
				expect(seen).toEqual(["src/plant.ts"]);
				expect(result.hits.map((h) => h.file)).toEqual(["src/plant.ts"]);
				expect(result.problems).toEqual([]);
				expect(() =>
					censusHits({
						roots: [path.join(base, "missing")],
						base,
						isGuardedRoot: () => "population",
						knownGood: () => "outside",
						minPopulation: 1,
					}),
				).toThrow(/below the declared floor/);
				const missing = censusHits({
					roots: [path.join(base, "missing")],
					base,
					isGuardedRoot: () => "population",
					knownGood: () => "outside",
				});
				expect(
					missing.problems.some((p) => p.includes("missing census root")),
				).toBe(true);

				const overlapping = censusHits({
					roots: [path.join(base, "src"), base],
					base,
					strings: "keep",
					isGuardedRoot: () => "population",
					knownGood: literalGuard,
					minPopulation: 1,
				});
				expect(overlapping.hits).toHaveLength(1);
				expect(overlapping.problems).toEqual([]);

				fs.symlinkSync(
					path.join(base, "src/vanished.ts"),
					path.join(base, "src/ghost.ts"),
				);
				const vanished = censusHits({
					roots: [path.join(base, "src")],
					base,
					strings: "keep",
					isGuardedRoot: () => "population",
					knownGood: literalGuard,
					minPopulation: 1,
				});
				expect(
					vanished.problems.some((p) =>
						p.includes("vanished population member: src/ghost.ts"),
					),
				).toBe(true);
			} finally {
				fixture.cleanup();
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
});
