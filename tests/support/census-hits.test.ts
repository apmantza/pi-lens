/**
 * The census seam's own plants (slice 0, refs #6372): one plant per row of
 * the design's State table, one mutation-readable plant per admission
 * meta-guard, and one plant per resolver branch.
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
	type CensusResolver,
	type CensusVerdict,
	type Resolved,
} from "./census-hits.js";

const hit = (name: string): CensusVerdict => ({ hit: true, name });
const good = (why = "owner form"): CensusVerdict => ({ knownGood: true, why });
const PROCESS_MODULES = new Set(["process", "node:process"]);
const TEST_NAMES = new Set(["PI_LENS_TEST_X"]);
const OWNER_HELPERS = new Set([
	"classifyRunOutcome",
	"finishParsedRun",
	"finishLaneRun",
	"skipUnlessToolRan",
	"formatToolFailure",
	"processCutShort",
]);

function isTestName(name: string): boolean {
	return name.startsWith("PI_LENS_TEST_") || TEST_NAMES.has(name);
}

function isProcessResolved(res: Resolved): boolean {
	if (res.kind === "identifier") return res.name === "process";
	if (res.kind === "import")
		return PROCESS_MODULES.has(res.specifier) && res.imported !== "env";
	if (res.kind === "member" && res.property === "process") {
		const base = res.object;
		return (
			base.kind === "identifier" &&
			["globalThis", "global", "self"].includes(base.name)
		);
	}
	return false;
}

function isEnvResolved(res: Resolved): boolean {
	if (res.kind === "import")
		return PROCESS_MODULES.has(res.specifier) && res.imported === "env";
	return (
		res.kind === "member" &&
		res.property === "env" &&
		isProcessResolved(res.object)
	);
}

function isGlobalResolved(res: Resolved): boolean {
	return (
		res.kind === "identifier" &&
		["globalThis", "global", "self"].includes(res.name)
	);
}

function fieldOf(node: SgNode, name: string): SgNode | undefined {
	return (node.field(name as never) as unknown as SgNode | null) ?? undefined;
}

function isBindingName(node: SgNode): boolean {
	const nodeKind = node.kind();
	if (
		nodeKind !== "identifier" &&
		nodeKind !== "shorthand_property_identifier_pattern"
	)
		return false;
	let parent = node.parent();
	while (parent) {
		const kind = parent.kind();
		if (
			kind === "import_specifier" ||
			kind === "import_clause" ||
			kind === "named_imports" ||
			kind === "namespace_import" ||
			kind === "import_statement" ||
			kind === "object_pattern" ||
			kind === "array_pattern" ||
			kind === "pair_pattern" ||
			kind === "rest_pattern" ||
			kind === "shorthand_property_identifier_pattern"
		)
			return true;
		if (
			(kind === "variable_declarator" ||
				kind === "required_parameter" ||
				kind === "optional_parameter") &&
			fieldOf(parent, "name")?.id() === node.id()
		)
			return true;
		if (
			(kind === "variable_declarator" ||
				kind === "required_parameter" ||
				kind === "optional_parameter") &&
			fieldOf(parent, "pattern")?.id() === node.id()
		)
			return true;
		parent = parent.parent();
	}
	return false;
}

function wrapperInner(res: Resolved): Resolved | undefined {
	if (res.kind === "opaque") return res.inner;
	return undefined;
}

function envVerdict(node: SgNode, resolve: CensusResolver): CensusVerdict {
	const kind = node.kind();
	if (kind === "comment" || kind === "property_identifier") return "outside";
	if (kind === "call_expression") {
		const name = resolve.calleeName(node);
		if (name === "eval" || name === "Function") {
			const text = node.text();
			return /process\.env|process\[|globalThis|env/.test(text)
				? hit(`<metaprogramming:${name}>`)
				: "outside";
		}
		return "outside";
	}
	const resolved = resolve.value(node);
	if (
		kind === "as_expression" ||
		kind === "satisfies_expression" ||
		kind === "type_assertion"
	) {
		if (
			resolved.kind === "opaque" &&
			(isEnvResolved(wrapperInner(resolved) ?? resolved) ||
				isProcessResolved(wrapperInner(resolved) ?? resolved))
		)
			return hit(`<escape:${kind}>`);
		return "outside";
	}
	if (kind === "parenthesized_expression" || kind === "non_null_expression") {
		if (isEnvResolved(resolved) || isProcessResolved(resolved))
			return hit(`<escape:${kind}>`);
		return "outside";
	}
	if (isBindingName(node)) return "outside";
	const parent = node.parent();
	if (
		parent &&
		(parent.kind() === "parenthesized_expression" ||
			parent.kind() === "non_null_expression" ||
			parent.kind() === "as_expression" ||
			parent.kind() === "satisfies_expression" ||
			parent.kind() === "type_assertion") &&
		(isEnvResolved(resolve.value(parent)) ||
			isProcessResolved(resolve.value(parent)) ||
			resolve.value(parent).kind === "opaque")
	)
		return "outside";

	if (isEnvResolved(resolved)) {
		if (!parent) return hit("<escape:expression_statement>");
		const parentKind = parent.kind();
		if (
			(parentKind === "member_expression" ||
				parentKind === "subscript_expression") &&
			fieldOf(parent, "object")?.id() === node.id()
		) {
			const property = resolve.property(parent);
			const indexNode = fieldOf(parent, "index");
			if (property?.computed && !property.decodedAtSite)
				return hit(`<computed:${indexNode?.text() ?? property.name ?? ""}>`);
			if (property?.name === undefined) return hit("<computed:unresolved>");
			if (isTestName(property.name)) return hit(property.name);
			return good();
		}
		if (parentKind === "variable_declarator") {
			const pattern = fieldOf(parent, "name");
			if (pattern && pattern.kind() !== "identifier") {
				const names = pattern.text().match(/PI_LENS_TEST_[A-Z0-9_]+/g);
				if (names && names.length > 0) return hit(names[0] as string);
			}
			return hit("<escape:variable_declarator>");
		}
		if (parentKind === "object_assignment_pattern")
			return hit("<escape:object_assignment_pattern>");
		if (parentKind === "spread_element") return hit("<escape:spread_element>");
		if (parentKind === "arguments") return hit("<escape:arguments>");
		if (parentKind === "return_statement")
			return hit("<escape:return_statement>");
		if (
			parentKind === "required_parameter" ||
			parentKind === "optional_parameter"
		)
			return hit(`<escape:${parentKind}>`);
		return hit(`<escape:${parentKind}>`);
	}
	if (isProcessResolved(resolved)) {
		if (!parent) return hit("<escape:expression_statement>");
		const parentKind = parent.kind();
		if (
			parentKind === "member_expression" &&
			fieldOf(parent, "object")?.id() === node.id()
		) {
			const property = resolve.property(parent);
			if (property?.name === "env") return "outside";
			return "outside";
		}
		if (
			parentKind === "subscript_expression" &&
			fieldOf(parent, "object")?.id() === node.id()
		) {
			const property = resolve.property(parent);
			return property?.name === "env"
				? "outside"
				: hit("<escape-process:subscript_expression>");
		}
		if (
			parentKind === "unary_expression" &&
			fieldOf(parent, "operator")?.text() === "typeof"
		)
			return good();
		if (parentKind === "arguments") return hit("<escape-process:arguments>");
		if (parentKind === "variable_declarator")
			return hit("<escape-process:variable_declarator>");
		return hit(`<escape-process:${parentKind}>`);
	}
	if (isGlobalResolved(resolved)) {
		if (!parent) return "outside";
		const parentKind = parent.kind();
		if (
			(parentKind === "member_expression" ||
				parentKind === "subscript_expression") &&
			fieldOf(parent, "object")?.id() === node.id()
		) {
			const property = resolve.property(parent);
			if (property?.name === "process") return "outside";
			return "outside";
		}
		if (parentKind === "variable_declarator")
			return hit("<escape-global:variable_declarator>");
		if (parentKind === "arguments") return hit("<escape-global:arguments>");
		return "outside";
	}
	return "outside";
}

function isSpawnResult(res: Resolved): boolean {
	if (
		res.kind === "call" &&
		res.calleeName &&
		res.calleeName.startsWith("spawn")
	)
		return true;
	if (res.kind === "member") return isSpawnResult(res.object);
	return false;
}

function isOwnerProduct(res: Resolved): boolean {
	return (
		res.kind === "call" &&
		res.calleeName !== undefined &&
		OWNER_HELPERS.has(res.calleeName)
	);
}

function enclosingCallName(node: SgNode): string | undefined {
	let current = node.parent();
	while (current) {
		if (current.kind() === "call_expression") {
			const callee = fieldOf(current, "function");
			return callee?.kind() === "identifier" ? callee.text() : undefined;
		}
		if (current.kind() === "statement_block") return undefined;
		current = current.parent();
	}
	return undefined;
}

function enclosingTextHasError(node: SgNode): boolean {
	let current = node.parent();
	for (
		let depth = 0;
		current && depth < 5;
		depth += 1, current = current.parent()
	)
		if (/\berror\b/.test(current.text())) return true;
	return false;
}

const STATUS_NAMES = new Set(["status", "exitCode"]);

function outcomeVerdict(node: SgNode, resolve: CensusResolver): CensusVerdict {
	const kind = node.kind();
	if (kind === "comment" || kind === "property_identifier") return "outside";
	if (kind === "spread_element") {
		const inner = node.text().slice(3).trim();
		const value = resolve.value(node);
		const target =
			value.kind === "spread"
				? value.inner
				: resolve.value(
						(node.parent()?.kind() === "arguments" ? node : node) as SgNode,
					);
		if (
			isSpawnResult(target) ||
			(inner.length > 0 && /\bspawn/.test(node.text()))
		)
			return hit("<handoff:spread_element>");
		return "outside";
	}
	if (kind === "call_expression") {
		const callee = resolve.callee(node);
		if (callee && callee.kind() === "subscript_expression") {
			const receiver = fieldOf(callee, "object");
			const receiverRes = receiver ? resolve.value(receiver) : undefined;
			if (
				receiverRes &&
				(isSpawnResult(receiverRes) || receiverRes.kind === "unresolved")
			)
				return hit("<computed-callee>");
		}
		return "outside";
	}
	if (kind === "member_expression" || kind === "subscript_expression") {
		const property = resolve.property(node);
		const receiverNode = fieldOf(node, "object");
		const receiver = receiverNode ? resolve.value(receiverNode) : undefined;
		if (property?.name === undefined) {
			if (
				receiver &&
				(isSpawnResult(receiver) || receiver.kind === "unresolved")
			)
				return hit("<computed-status>");
			return "outside";
		}
		if (!STATUS_NAMES.has(property.name)) return "outside";
		if (receiver && isOwnerProduct(receiver)) return good();
		if (enclosingTextHasError(node)) return good();
		const callName = enclosingCallName(node);
		if (callName && OWNER_HELPERS.has(callName)) return good();
		const parent = node.parent();
		if (parent?.kind() === "arguments") return hit("<handoff:arguments>");
		if (parent?.kind() === "return_statement")
			return hit("<handoff:return_statement>");
		if (
			parent?.kind() === "as_expression" ||
			parent?.kind() === "type_assertion"
		)
			return hit(`<escape:${parent.kind()}>`);
		return hit("status-branch");
	}
	if (kind === "identifier") {
		if (isBindingName(node)) return "outside";
		const resolved = resolve.value(node);
		if (resolved.kind !== "member" || resolved.property === undefined)
			return "outside";
		if (!STATUS_NAMES.has(resolved.property)) return "outside";
		if (isOwnerProduct(resolved.object)) return good();
		if (enclosingTextHasError(node)) return good();
		const callName = enclosingCallName(node);
		if (callName && OWNER_HELPERS.has(callName)) return good();
		return hit("status-branch");
	}
	if (kind === "return_statement") {
		const expression = (node.children?.() ?? []).find((child) =>
			child.isNamed(),
		);
		if (!expression) return "outside";
		const value = resolve.value(expression);
		if (isOwnerProduct(value)) return good();
		if (
			isSpawnResult(value) ||
			value.kind === "unresolved" ||
			value.kind === "identifier" ||
			value.kind === "call"
		)
			return hit("<handoff:return_statement>");
	}
	return "outside";
}

function hasLayoutToken(value: string): boolean {
	return (
		value === "ast-grep-rules" ||
		value === "rules" ||
		value.includes("ast-grep-")
	);
}

function layoutVerdict(node: SgNode, resolve: CensusResolver): CensusVerdict {
	const kind = node.kind();
	if (kind === "comment" || kind === "property_identifier") return "outside";
	const parent = node.parent();
	if (
		(kind === "as_expression" ||
			kind === "satisfies_expression" ||
			kind === "type_assertion") &&
		resolve.value(node).kind === "opaque"
	) {
		const inner = resolve.value(node);
		const hasToken = (value: Resolved): boolean => {
			if (value.kind === "literal" && typeof value.value === "string")
				return hasLayoutToken(value.value);
			if (value.kind === "opaque") return hasToken(value.inner);
			return false;
		};
		if (inner.kind === "opaque" && hasToken(inner))
			return hit(`<escape:${kind}>`);
		return "outside";
	}
	if (
		parent &&
		(parent.kind() === "as_expression" ||
			parent.kind() === "satisfies_expression" ||
			parent.kind() === "type_assertion")
	)
		return "outside";
	if (kind === "string" || kind === "template_string") {
		const value = resolve.string(node);
		if (value !== undefined && value.includes("ast-grep-rules"))
			return hit("layout-literal");
		if (kind === "template_string" && node.text().includes("${")) {
			const text = node.text();
			if (text.startsWith("`ast-grep-") || text.includes("ast-grep-"))
				return hit("layout-literal");
		}
		return "outside";
	}
	if (
		kind === "identifier" ||
		kind === "shorthand_property_identifier_pattern"
	) {
		if (isBindingName(node) && kind === "identifier") {
			// A binding name itself is not a reach; its pattern read is.
		}
		if (node.text() === "ruleDirs") {
			const resolved = resolve.value(node);
			if (
				resolved.kind === "member" &&
				resolved.object.kind === "call" &&
				resolved.object.calleeName === "getAstGrepRuleSources"
			)
				return good();
			return hit("layout-list");
		}
		return "outside";
	}
	if (
		(kind === "member_expression" || kind === "subscript_expression") &&
		resolve.property(node)?.name === "ruleDirs"
	) {
		const resolved = resolve.value(node);
		if (
			resolved.kind === "member" &&
			resolved.object.kind === "call" &&
			resolved.object.calleeName === "getAstGrepRuleSources"
		)
			return good();
		return hit("layout-list");
	}
	if (kind === "call_expression") {
		const name = resolve.calleeName(node);
		if (name === "getAstGrepRuleSources" || name === "resolveBaselineSgconfig")
			return good();
		const calleeNode = resolve.callee(node);
		if (calleeNode?.kind() === "import") return hit("layout-import");
		const folded = resolve.string(node);
		if (folded !== undefined && folded.includes("ast-grep-rules"))
			return hit("layout-literal");
		if (
			(name === "join" || name?.endsWith(".join")) &&
			resolve.string(node) === undefined &&
			node.text().includes("ast") &&
			node.text().includes("grep")
		)
			return hit("layout-fold-unresolved");
		for (const argument of resolve.arguments(node)) {
			const value = resolve.string(argument);
			if (value === "rules" || value === "ast-grep-rules")
				return hit("layout-path");
		}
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
	predicate: (node: SgNode, resolve: CensusResolver) => boolean,
): CensusHit[] {
	return censusHitsSource(source, PLANT, {
		strings: "keep",
		knownGood: (node, resolve) =>
			predicate(node, resolve) ? hit("probe") : "outside",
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
				"const r = spawnSync('x'); const o = classifyRunOutcome(r); if (o.status) {}",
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

	it("computed key with a resolvable binding", () => {
		expect(
			scanEnv('const K = "PI_LENS_TEST_X"; const a = process.env[K];')[0]?.name,
		).toBe("<computed:K>");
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
			scanLayout("const sources = getAstGrepRuleSources(root);").length,
		).toBe(0);
		expect(
			scanLayout('const dirs = ["ast-grep-rules"]; path.join(root, dirs[0]);')
				.length,
		).toBeGreaterThan(0);
	});

	it("destructure nested renamed default", () => {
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
				'const r = spawnSync("x"); const { status } = r; if (status !== 1) {}',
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
		expect(scanEnv('import { env } from "node:process";')).toEqual([]);
		expect(
			scanLayout(
				'import { getAstGrepRuleSources } from "./sgconfig.js"; getAstGrepRuleSources(root);',
			),
		).toEqual([]);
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
			).length,
		).toBeGreaterThan(0);
		expect(
			scanLayout('const x = "ast-grep-rules" as string;').some(
				(h) => h.name === "<escape:as_expression>",
			),
		).toBe(true);
	});

	it("parenthesized and non-null wrappers", () => {
		expect(
			scanEnv("function f(x = 1) { return (process.env); }").some(
				(h) => h.name === "<escape:parenthesized_expression>",
			),
		).toBe(true);
		expect(
			scanOutcome('const r = spawnSync("x"); if ((r.status) !== 0) {}').length,
		).toBeGreaterThan(0);
		expect(
			scanOutcome('const r = spawnSync("x"); if (r.status! !== 0) {}').length,
		).toBeGreaterThan(0);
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
		expect(scanOutline('Function("return process.env");')).toBeGreaterThan(0);
		expect(
			scanOutcome('const r = spawnSync("x"); r[k]();').length,
		).toBeGreaterThan(0);
		expect(scanLayout('path[key](cwd, "rules");').length).toBeGreaterThan(0);
	});
});

function scanOutline(source: string): number {
	return scanEnv(source).length;
}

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
		file = PLANT,
	): { hits: CensusHit[]; problems: string[] } {
		return censusHitsSource(plants, file, {
			strings: "keep",
			knownGood: guardVerdict,
			admissions,
		});
	}

	it("admits a live anchored hit with a real reason", () => {
		const result = run(source, [
			{ file: PLANT, name: "guard", anchor: lineHitAnchor, reason: longReason },
		]);
		expect(result).toEqual({ hits: [], problems: [] });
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

	it("fails closed on an unrecognized classifier verdict", () => {
		const result = censusHitsSource("GUARD;", PLANT, {
			strings: "keep",
			knownGood: (node) =>
				node.kind() === "identifier" && node.text() === "GUARD"
					? (undefined as unknown as CensusVerdict)
					: "outside",
		});
		expect(result.hits.map((h) => h.name)).toEqual(["<unresolved>"]);
	});

	it("passes the chosen string policy to the anchor text", () => {
		const source = 'const token = "GUARD";';
		const knownGood = (node: SgNode, resolve: CensusResolver): CensusVerdict =>
			node.kind() === "string" && resolve.string(node) === "GUARD"
				? hit("literal")
				: "outside";
		const kept = censusHitsSource(source, PLANT, {
			strings: "keep",
			knownGood,
		});
		const blanked = censusHitsSource(source, PLANT, {
			strings: "blank",
			knownGood,
		});
		expect(kept.hits[0]?.anchor).toContain('"GUARD"');
		expect(blanked.hits[0]?.anchor).not.toContain('"GUARD"');
	});
});

describe("census-hits resolver branches", () => {
	it("resolves a single-writer local binding", () => {
		expect(
			probe(
				'const x = "target"; use(x);',
				(node, resolve) =>
					node.kind() === "identifier" &&
					node.text() === "x" &&
					resolve.string(node) === "target",
			).length,
		).toBeGreaterThan(0);
	});

	it("refuses a multi-writer let binding", () => {
		expect(
			probe('let x = "target"; x = "other"; use(x);', (node, resolve) => {
				if (node.kind() !== "identifier" || node.text() !== "x") return false;
				const value = resolve.value(node);
				return (
					value.kind === "unresolved" &&
					value.reason.includes("multiple writers")
				);
			}).length,
		).toBeGreaterThan(0);
	});

	it("resolves destructuring nested renamed and default projections", () => {
		expect(
			probe(
				'const { a: { b } } = { a: { b: "target" } }; use(b);',
				(node, resolve) =>
					node.kind() === "identifier" &&
					node.text() === "b" &&
					resolve.string(node) === "target",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				'const { x: y } = { x: "target" }; use(y);',
				(node, resolve) =>
					node.kind() === "identifier" &&
					node.text() === "y" &&
					resolve.string(node) === "target",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				'const { z = "target" } = {}; use(z);',
				(node, resolve) =>
					node.kind() === "identifier" &&
					node.text() === "z" &&
					resolve.string(node) === "target",
			).length,
		).toBeGreaterThan(0);
	});

	it("resolves imports through default named renamed namespace require and dynamic import", () => {
		const target = (
			node: SgNode,
			resolve: CensusResolver,
			local: string,
			imported: string,
		) => {
			if (node.kind() !== "identifier" || node.text() !== local) return false;
			const value = resolve.value(node);
			return (
				value.kind === "import" &&
				value.specifier === "node:process" &&
				value.imported === imported
			);
		};
		expect(
			probe('import p from "node:process"; use(p);', (n, r) =>
				target(n, r, "p", "*"),
			).length,
		).toBeGreaterThan(0);
		expect(
			probe('import { env as e } from "node:process"; use(e);', (n, r) =>
				target(n, r, "e", "env"),
			).length,
		).toBeGreaterThan(0);
		expect(
			probe('import * as ns from "node:process"; use(ns);', (n, r) =>
				target(n, r, "ns", "*"),
			).length,
		).toBeGreaterThan(0);
		expect(
			probe('const p = require("node:process"); use(p);', (n, r) =>
				target(n, r, "p", "*"),
			).length,
		).toBeGreaterThan(0);
		expect(
			probe('const p = module.require("node:process"); use(p);', (n, r) =>
				target(n, r, "p", "*"),
			).length,
		).toBeGreaterThan(0);
		expect(
			probe('const p = await import("node:process"); use(p);', (n, r) =>
				target(n, r, "p", "*"),
			).length,
		).toBeGreaterThan(0);
	});

	it("resolves member and subscript chains and optional chaining", () => {
		expect(
			probe(
				'const o = { a: { b: "target" } }; use(o["a"].b);',
				(node, resolve) =>
					node.kind() === "member_expression" &&
					resolve.string(node) === "target",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				'const o = { a: "target" }; use(o?.a);',
				(node, resolve) =>
					node.kind() === "member_expression" &&
					resolve.string(node) === "target",
			).length,
		).toBeGreaterThan(0);
	});

	it("treats parenthesized and non-null as transparent", () => {
		expect(
			probe(
				'const o = { a: "target" }; use(((o)).a!);',
				(node, resolve) =>
					node.kind() === "member_expression" &&
					resolve.string(node) === "target",
			).length,
		).toBeGreaterThan(0);
	});

	it("treats as satisfies and type assertion as opaque", () => {
		expect(
			probe(
				'const x = "target" as string;',
				(node, resolve) =>
					node.kind() === "as_expression" &&
					resolve.value(node).kind === "opaque",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				'const x = "target" satisfies string;',
				(node, resolve) =>
					node.kind() === "satisfies_expression" &&
					resolve.value(node).kind === "opaque",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				'const x = <string>"target";',
				(node, resolve) =>
					node.kind() === "type_assertion" &&
					resolve.value(node).kind === "opaque",
			).length,
		).toBeGreaterThan(0);
	});

	it("decodes cooked string and identifier property spellings", () => {
		expect(
			probe(
				'const x = process.env["\\x50"];',
				(node, resolve) =>
					node.kind() === "subscript_expression" &&
					resolve.property(node)?.name === "P" &&
					resolve.property(node)?.decodedAtSite === true,
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				'const K = "HOME"; process.env[K];',
				(node, resolve) =>
					node.kind() === "subscript_expression" &&
					resolve.property(node)?.name === "HOME" &&
					resolve.property(node)?.decodedAtSite === false,
			).length,
		).toBeGreaterThan(0);
	});

	it("constant-folds concatenation join and substitution-free templates", () => {
		expect(
			probe(
				'const x = "ast" + "grep";',
				(node, resolve) =>
					node.kind() === "binary_expression" &&
					resolve.string(node) === "astgrep",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				'const x = ["ast","grep"].join("-");',
				(node, resolve) =>
					node.kind() === "call_expression" &&
					resolve.string(node) === "ast-grep",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				"const x = `ast-grep`;",
				(node, resolve) =>
					node.kind() === "template_string" &&
					resolve.string(node) === "ast-grep",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				"const x = `ast-${grep}`;",
				(node, resolve) =>
					node.kind() === "template_string" &&
					resolve.value(node).kind === "unresolved",
			).length,
		).toBeGreaterThan(0);
	});

	it("resolves function declarations and variable callables plus parameter defaults", () => {
		expect(
			probe(
				'function f() { return "target"; } use(f());',
				(node, resolve) =>
					node.kind() === "call_expression" &&
					resolve.string(node) === "target",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				'const f = () => "target"; use(f());',
				(node, resolve) =>
					node.kind() === "call_expression" &&
					resolve.string(node) === "target",
			).length,
		).toBeGreaterThan(0);
		expect(
			probe(
				"function f(env = process.env) { return env; }",
				(node, resolve) => {
					if (node.kind() !== "identifier" || node.text() !== "env")
						return false;
					const value = resolve.value(node);
					return (
						value.kind === "parameter" && value.defaultValue?.kind === "member"
					);
				},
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
				const result = censusHits({
					roots: [path.join(base, "src")],
					base,
					strings: "keep",
					isGuardedRoot: (rel) => {
						seen.push(rel);
						return rel === "src/plant.ts" ? "population" : "outside";
					},
					knownGood: (node) =>
						node.kind() === "string" && node.text().includes("GUARD")
							? hit("literal")
							: "outside",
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
			} finally {
				fixture.cleanup();
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
});
