/**
 * The census seam's own plants (slice 0, refs #6372): one plant per row of
 * STATE_6399_R3.md (S01-S50), including the five verify r3 probes, verify
 * r4's label, missing-token and decoded-local probes, and verify r5's
 * template-fragment and TypeScript-syntax probes. Every plant drives the real
 * seam through `censusHitsSource` (or `censusHits` for the population rows);
 * no resolver, import or scope API exists.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { cookedIdentifier } from "./cooked-literal.js";
import { TREE_WALK_TIMEOUT_MS } from "./test-timeout-scale.js";
import {
	censusHits,
	censusHitsSource,
	type CensusAdmission,
	type CensusDomain,
	type CensusHitOptions,
	type CensusHit,
	type CensusResult,
	type CensusSourceOptions,
	type CensusVerdict,
	type CensusView,
} from "./census-hits.js";

const PLANT = "clients/plant.ts";
const TEST_NAMES = new Set(["PI_LENS_TEST_X"]);
const ENV_RESERVED = new Set([
	"process",
	"env",
	"globalThis",
	"global",
	"self",
	"eval",
	"Function",
	"constructor",
	"require",
	"node:process",
]);
const OWNER_HELPERS = new Set([
	"classifyRunOutcome",
	"finishParsedRun",
	"finishLaneRun",
	"skipUnlessToolRan",
	"formatToolFailure",
	"processCutShort",
]);
const STATUS_NAMES = new Set(["status", "exitCode"]);
const LAYOUT_HELPERS = new Set([
	"getAstGrepRuleSources",
	"resolveBaselineSgconfig",
]);
const REASON =
	"planted admission reason that is comfortably over the forty character floor";

const isTestName = (name: string): boolean =>
	name.startsWith("PI_LENS_TEST_") || TEST_NAMES.has(name);
const envGuarded = (value: string): boolean =>
	ENV_RESERVED.has(value) || isTestName(value);
const outcomeGuarded = (value: string): boolean =>
	STATUS_NAMES.has(value) || OWNER_HELPERS.has(value);
const layoutGuarded = (value: string): boolean =>
	value === "ruleDirs" ||
	LAYOUT_HELPERS.has(value) ||
	value === "ast-grep-rules" ||
	value === "rules" ||
	value.includes("ast-grep");

const good = (why = "owner form"): CensusVerdict => ({ knownGood: true, why });
const fieldOf = (node: SgNode, name: string): SgNode | undefined =>
	(node.field(name as never) as unknown as SgNode | null) ?? undefined;
const same = (a: SgNode | undefined, b: SgNode): boolean =>
	a !== undefined && a.id() === b.id();

function access(
	node: SgNode | undefined,
	view: CensusView,
): { token: string; key: SgNode; object: SgNode | undefined } | undefined {
	if (
		!node ||
		(node.kind() !== "member_expression" &&
			node.kind() !== "subscript_expression")
	)
		return undefined;
	const property = view.property(node);
	if (
		!property?.decodedAtSite ||
		property.name === undefined ||
		!property.keyNode
	)
		return undefined;
	return {
		token: property.name,
		key: property.keyNode,
		object: fieldOf(node, "object"),
	};
}

function terminalEnvParent(root: SgNode): boolean {
	const parent = root.parent();
	if (!parent) return false;
	switch (parent.kind()) {
		case "variable_declarator":
			return same(fieldOf(parent, "value"), root);
		case "expression_statement":
		case "return_statement":
			return same(parent.namedChildren()[0], root);
		case "arguments":
			return parent.namedChildren().some((child) => same(child, root));
		case "assignment_expression":
			return same(fieldOf(parent, "right"), root);
		case "binary_expression":
			return (
				same(fieldOf(parent, "left"), root) ||
				same(fieldOf(parent, "right"), root)
			);
		case "ternary_expression":
			return ["condition", "consequence", "alternative"].some((name) =>
				same(fieldOf(parent, name), root),
			);
		case "unary_expression":
			return same(fieldOf(parent, "argument"), root);
		default:
			return false;
	}
}

function envReadAtoms(root: SgNode, view: CensusView): SgNode[] | undefined {
	const final = access(root, view);
	if (!final || isTestName(final.token)) return undefined;
	const mid = access(final.object, view);
	if (!mid || mid.token !== "env") return undefined;
	const base = access(mid.object, view);
	let atoms: SgNode[];
	if (base) {
		if (base.token !== "process" || base.object?.kind() !== "identifier")
			return undefined;
		const globalName = cookedIdentifier(base.object.text());
		if (!["globalThis", "global", "self"].includes(globalName))
			return undefined;
		atoms = [base.object, base.key, mid.key, final.key];
	} else {
		if (
			mid.object?.kind() !== "identifier" ||
			cookedIdentifier(mid.object.text()) !== "process"
		)
			return undefined;
		atoms = [mid.object, mid.key, final.key];
	}
	return terminalEnvParent(root) ? atoms : undefined;
}

function envKnownGood(node: SgNode, view: CensusView): CensusVerdict {
	if (node.kind() === "identifier") {
		const token = cookedIdentifier(node.text());
		if (
			["process", "globalThis", "global", "self"].includes(token) &&
			terminalEnvTypeof(node)
		)
			return good("typeof bare global");
	}
	let root = node;
	for (let parent = root.parent(); parent; parent = root.parent()) {
		if (
			parent.kind() !== "member_expression" &&
			parent.kind() !== "subscript_expression"
		)
			break;
		root = parent;
	}
	const atoms = envReadAtoms(root, view);
	return atoms?.some((atom) => same(atom, node))
		? good("bounded env read")
		: "outside";
}

function terminalEnvTypeof(node: SgNode): boolean {
	const parent = node.parent();
	return (
		parent?.kind() === "unary_expression" &&
		fieldOf(parent, "operator")?.text() === "typeof" &&
		same(fieldOf(parent, "argument"), node)
	);
}

const envDomain: CensusDomain = {
	guarded: envGuarded,
	forbidden: isTestName,
	knownGood: envKnownGood,
	computedKeys: "guarded",
	dynamicImport: true,
};
const outcomeDomain: CensusDomain = {
	guarded: outcomeGuarded,
	knownGood: () => "outside",
	computedKeys: "always",
	computedCallee: true,
};
const layoutDomain: CensusDomain = {
	guarded: layoutGuarded,
	knownGood: () => "outside",
	computedKeys: "always",
	computedCallee: true,
	construction: true,
};

const scanWith = (
	source: string,
	domain: CensusDomain,
	file = PLANT,
	extra: Partial<CensusSourceOptions> = {},
): CensusResult =>
	censusHitsSource(source, file, { strings: "keep", domain, ...extra });
const scanEnv = (
	source: string,
	file = PLANT,
	extra: Partial<CensusSourceOptions> = {},
): CensusResult => scanWith(source, envDomain, file, extra);
const scanOutcome = (
	source: string,
	file = PLANT,
	extra: Partial<CensusSourceOptions> = {},
): CensusResult =>
	scanWith(source, outcomeDomain, file, { strings: "blank", ...extra });
const scanLayout = (
	source: string,
	file = PLANT,
	extra: Partial<CensusSourceOptions> = {},
): CensusResult => scanWith(source, layoutDomain, file, extra);
const names = (result: CensusResult): string[] =>
	result.hits.map((h) => h.name);
const expectHit = (result: CensusResult | string, source?: string): void => {
	const actual =
		typeof result === "string" ? { hits: [] as CensusHit[] } : result;
	if (typeof result === "string") expect.fail(`expected hit for: ${result}`);
	expect(actual.hits.length, source).toBeGreaterThan(0);
};
const expectClean = (result: CensusResult, source?: string): void => {
	expect(result, source).toEqual({ hits: [], problems: [] });
};
const admit = (
	file: string,
	name: string,
	anchor: string,
	count = 1,
): CensusAdmission => ({ file, name, anchor, count, reason: REASON });
const envHit = (s: string): void => expectHit(scanEnv(s), s);
const outHit = (s: string): void => expectHit(scanOutcome(s), s);
const layoutHit = (s: string): void => expectHit(scanLayout(s), s);
const envClean = (s: string): void => expectClean(scanEnv(s), s);
const outClean = (s: string): void => expectClean(scanOutcome(s), s);
const layoutClean = (s: string): void => expectClean(scanLayout(s), s);
const rooted = (
	base: string,
	roots: string[],
	domain: CensusDomain,
	extra: Partial<CensusHitOptions> = {},
): CensusResult =>
	censusHits({
		roots,
		base,
		strings: "keep",
		domain,
		isGuardedRoot: () => "population",
		...extra,
	});
const hasProblem = (result: CensusResult, text: string): boolean =>
	result.problems.some((p) => p.includes(text));
const withFixture = (name: string, run: (dir: string) => void): void => {
	const fixture = setupTestEnvironment(`pi-lens-census-hits-${name}-`);
	try {
		run(fixture.tmpDir);
	} finally {
		fixture.cleanup();
	}
};
const expectHits = (
	sources: readonly string[],
	scan: (source: string) => CensusResult,
): void => {
	for (const source of sources) expectHit(scan(source), source);
};

describe("STATE_6399_R3 rows S01-S20", () => {
	it("S01 direct member, bracket, template key", () => {
		expectClean(
			scanEnv(
				'const a = process.env.HOME; const b = process.env["HOME"]; const c = process.env[`HOME`];',
			),
		);
		envHit("const a = process.env.PI_LENS_TEST_X;");
		envHit("const a = other.env.HOME;");
		outHit('const r = spawnSync("x"); if (r.status !== 0) {}');
		outHit('const r = spawnSync("x"); if (r.exitCode) {}');
		layoutHit('const x = "ast-grep-rules";');
		layoutHit("const x = cfg.ruleDirs;");
	});
	it("S02 escaped member, key and literal decode", () => {
		expectHits(
			[
				'const a = process.env["\\x50I_LENS_TEST_X"];',
				'const a = process.env["\\u0050I_LENS_TEST_X"];',
				'const a = process.env["PI_LENS_TEST_\\x58"];',
				"const a = process.env.\\u0050I_LENS_TEST_X;",
				'import { "PI_LENS_TEST_\\x58" as x } from "x";',
			],
			scanEnv,
		);
		envClean('const a = process.env["\\u0048OME"];');
		const outcome = scanOutcome('const { "\\x73tatus": s } = r;');
		expect(names(outcome)).toEqual(["status"]);
		layoutHit('const x = "\\x61st-grep-rules";');
	});
	it("S02 statement labels and escaped labels hit in all three domains (V4F1)", () => {
		envHit("process: while (true) { break process; }");
		envHit("\\u0070rocess: while (true) { break \\u0070rocess; }");
		outHit("status: for (;;) { continue status; }");
		outHit("\\u0073tatus: for (;;) { continue \\u0073tatus; }");
		layoutHit("ruleDirs: { break ruleDirs; }");
		layoutHit("\\u0072uleDirs: { break \\u0072uleDirs; }");
	});
	it("S03 bound key is a hit, never resolved", () => {
		envHit('const K = "HOME"; const a = process.env[K];');
		envHit('const K = { env: "env" }; process[K.env].HOME;');
		envHit("const K = 1; process.env[K];");
		outHit('const s = "status"; const r = {}; r[s];');
		expectHit(
			scanLayout(
				'const rulesDir = "ast-grep-rules"; path.join(root, rulesDir);',
			),
		);
	});
	it("S04 unknown key and substituted template key fail closed", () => {
		envHit("const a = process.env[name];");
		envHit("const a = process.env[`PI_LENS_${s}`];");
		expectHit(
			scanEnv("const a = process.env[name];", PLANT, { strings: "keep" }),
		);
		outHit('const r = spawnSync("x"); if (r[k]) {}');
		layoutHit("const x = `ast-grep-${s}`;");
		layoutHit('const x = "ast" + "grep";');
		layoutHit('const x = ["ast","grep","rules"].join("-");');
		envClean("const a = other[name];");
		outHit("const r = {}; const x = r[k];");
		layoutHit("const x = cfg[k];");
	});
	it("S05 env aliases, Object.assign and spreads", () => {
		envHit("const env = process.env; const a = env.HOME;");
		envHit("const env = process.env; env.PI_LENS_TEST_X;");
		envHit("const x = {}; Object.assign(x, process.env);");
		outHit('const r = spawnSync("x"); if (r.status) {}');
		layoutHit('const ruleDirs = ["ast-grep-rules"]; use(ruleDirs);');
		const originAdmitted = scanEnv(
			"const e = process.env; e.PI_LENS_TEST_X;",
			PLANT,
			{
				admissions: [
					admit(PLANT, "process", "const e = process.env; e.PI_LENS_TEST_X;"),
					admit(PLANT, "env", "const e = process.env; e.PI_LENS_TEST_X;"),
				],
			},
		);
		expect(names(originAdmitted)).toEqual(["PI_LENS_TEST_X"]);
	});
	it("S06 second writers never weaken the origin hit", () => {
		envHit("let env; (() => { env = process.env; })(); env.HOME;");
		envHit("const env = process.env; for (const x of [1]) { env = x; }");
		expectHit(
			scanOutcome(
				'const r = spawnSync("x"); let { status } = r; status = 0; if (status !== 0) {}',
			),
		);
		expectHit(
			scanLayout(
				'const x = { ruleDirs: ["ast-grep-rules"] }; const y = { ...x };',
			),
		);
	});
	it("S07 shorthand pattern alone is a hit", () => {
		outHit("const { status } = r;");
		outHit("const { exitCode } = r;");
		layoutHit("const { ruleDirs } = cfg;");
		outHit("const o = { status };");
	});
	it("S08 renamed and nested pattern keys hit without a later use", () => {
		outHit("const { status: s } = r;");
		outHit("const { a: { status: s } } = r;");
		layoutHit("const { ruleDirs: dirs } = privateConfig;");
		layoutHit("const { cfg: { ruleDirs: dirs } } = privateConfig;");
		envHit("const { env: e } = process;");
		envHit("const { a: { PI_LENS_TEST_X: t } } = process.env;");
	});
	it("S09 quoted and computed literal pattern keys (V3F1/V3F2)", () => {
		expect(names(scanOutcome('const { "status": s } = r;'))).toEqual([
			"status",
		]);
		expect(names(scanOutcome('const { ["status"]: s = 0 } = r;'))).toEqual([
			"status",
		]);
		outHit("const { [`exitCode`]: s } = r;");
		layoutHit('const { "ruleDirs": dirs } = privateConfig;');
		layoutHit('const { ["ruleDirs"]: dirs } = privateConfig;');
		envHit('const { "PI_LENS_TEST_X": x } = process.env;');
		envHit('const { ["env"]: e } = process;');
	});
	it("S10 defaults and array defaults keep the guarded key", () => {
		outHit("const { status: s = 0 } = r;");
		outHit("const { a: { status: s = 0 } } = r;");
		outHit("const [status = 0] = r;");
		envHit("const { env = process.env } = {};");
		envHit('const { a: { PI_LENS_TEST_X = "x" } } = process.env;');
		layoutHit('const { ruleDirs = ["ast-grep-rules"] } = cfg;');
		outClean("const [a = 0] = r;");
	});
	it("S11 rest, shorthand expression and parameter names", () => {
		outHit("const { status, ...rest } = r;");
		outHit("const { ...status } = r;");
		layoutHit("const o = { ruleDirs };");
		layoutHit("function f(ruleDirs) {}");
		outClean("const { ...rest } = r;");
		layoutClean("const o = { dirs };");
	});
	it("S12 literal process imports, require and dynamic import (I)", () => {
		expectHits(
			[
				'import { env } from "node:process";',
				'import { env as e } from "node:process";',
				'import p from "process";',
				'import * as p from "node:process";',
				'const p = require("node:process");',
				'const p = module.require("process");',
				'module["require"]("node:process");',
				'const r = require; r("node:process");',
				"const p = require(modName);",
				"const p = await import(spec);",
				"import(spec);",
			],
			scanEnv,
		);
		layoutClean('import { x } from "./other.js";');
		outClean('import { x } from "./other.js";');
	});
	it("S13 named barrels and re-exports hit only the spelled token", () => {
		expectHits(
			[
				'import { env } from "./barrel.js"; env.PI_LENS_TEST_X;',
				'import { env as e } from "./barrel.js"; const a = e.PI_LENS_TEST_X;',
				'export { env as E } from "./barrel.js";',
				'import { proc } from "./barrel.js"; const { env } = proc; env.PI_LENS_TEST_X;',
			],
			scanEnv,
		);
		layoutHit('import { getAstGrepRuleSources as g } from "./barrel.js";');
		layoutHit('export { ruleDirs as r } from "./barrel.js";');
		outHit('import { status as s } from "./barrel.js";');
	});
	it(
		"S14 opaque barrel chain is origin coverage with residual R1",
		() => {
			for (const source of [
				'import { E as e } from "./barrel.js"; const a = e.HOME;',
				'import e from "./barrel.js"; const a = e.HOME;',
				'import * as b from "./barrel.js"; b.E.HOME;',
				'export { E as e } from "./barrel.js";',
			])
				expectClean(scanEnv(source), source);
			expectHit(
				scanEnv(
					'import { proc } from "./barrel.js"; const { env } = proc; env.HOME;',
				),
			);
			const fixture = setupTestEnvironment("pi-lens-census-hits-s14-");
			try {
				const root = path.join(fixture.tmpDir, "src");
				fs.mkdirSync(root, { recursive: true });
				fs.writeFileSync(
					path.join(root, "first.ts"),
					'export { env as E } from "node:process";\n',
				);
				fs.writeFileSync(
					path.join(root, "second.ts"),
					'export { E as Q } from "./first.js";\n',
				);
				fs.writeFileSync(
					path.join(root, "caller.ts"),
					'import { Q as e } from "./second.js";\nconst a = e.HOME;\n',
				);
				const result = rooted(fixture.tmpDir, [root], envDomain, {
					minPopulation: 3,
				});
				expect(result.problems).toEqual([]);
				const origin = result.hits.filter((h) => h.file === "src/first.ts");
				expect(origin.map((h) => h.name).sort()).toEqual([
					"env",
					"node:process",
				]);
				expect(result.hits.some((h) => h.file !== "src/first.ts")).toBe(false);
				expect(
					censusHitsSource(
						'import { Q as e } from "./second.js";\nconst a = e.HOME;\n',
						"src/caller.ts",
						{ strings: "keep", domain: envDomain },
					),
				).toEqual({ hits: [], problems: [] });
			} finally {
				fixture.cleanup();
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it("S15 export from first origin counts each atom independently", () => {
		const source = 'export { env as E } from "node:process";\n';
		const result = scanEnv(source);
		expect(result.hits.map((h) => h.name).sort()).toEqual([
			"env",
			"node:process",
		]);
		const admitted = scanEnv(source, PLANT, {
			admissions: [admit(PLANT, "env", source.trim())],
		});
		expect(admitted.hits.map((h) => h.name)).toEqual(["node:process"]);
	});
	it("S16 global literal chains are known-good around a non-test key", () => {
		for (const source of [
			"const a = globalThis.process.env.HOME;",
			'const a = globalThis["process"].env.HOME;',
			'const a = globalThis["process"]["env"]["HOME"];',
			"const a = global.process.env.HOME;",
			'const a = self?.["process"]?.env?.HOME;',
			"const a = globalThis?.process?.env?.HOME;",
		])
			expectClean(scanEnv(source), source);
		envHit("const a = globalThis.process.env.PI_LENS_TEST_X;");
		envHit("const a = globalThis.process.env[name];");
	});
	it("S17 global binding, Reflect, descriptor, picker and admitted origin", () => {
		expectHits(
			[
				"const g = globalThis; const a = g.process.env.HOME;",
				"const p = globalThis.process; const a = p.env.HOME;",
				"const a = other.process.env.HOME;",
				'Reflect.get(globalThis, "process");',
				'Reflect.get(process, "env");',
				'Object.getOwnPropertyDescriptor(globalThis, "process");',
				'const p = globalThis["process"]; use(p);',
				"const g = () => globalThis.process.env.PI_LENS_TEST_X;",
			],
			scanEnv,
		);
		const admitted = scanEnv(
			"const e = process.env; e.PI_LENS_TEST_X;",
			PLANT,
			{
				admissions: [
					admit(PLANT, "process", "const e = process.env; e.PI_LENS_TEST_X;"),
					admit(PLANT, "env", "const e = process.env; e.PI_LENS_TEST_X;"),
				],
			},
		);
		expect(names(admitted)).toEqual(["PI_LENS_TEST_X"]);
	});
	it("S18 helper arguments, returns, defaults and scalar reads", () => {
		expectHits(
			[
				"f(process.env);",
				"function f(env = process.env) { return env; }",
				"function f() { return process.env; }",
			],
			scanEnv,
		);
		envClean("f(process.env.HOME);");
		envClean("function read(q) { return q.HOME; }");
		outHit('const r = spawnSync("x"); check(r.status);');
		outHit("function f() { return status; }");
		outClean("function f() { return outcome; }");
		layoutHit('build(cwd, "rules");');
		layoutHit('function f(x = "ast-grep-rules") {}');
		layoutClean("function f() { return dirs; }");
	});
	it("S19 helper parameters hit at the reserved declaration", () => {
		expectHits(
			[
				"function f(env) {}",
				"const f = (env) => env;",
				"class C { m(env) {} }",
			],
			scanEnv,
		);
		outHit("function f(status) {}");
		expectHits(
			["function f(ruleDirs) {}", "function f(getAstGrepRuleSources) {}"],
			scanLayout,
		);
	});
	it("S20 spread keeps guarded origins and leaves token-free spreads N", () => {
		expectHits(
			["const x = { ...process.env };", "const env = process.env; f(...env);"],
			scanEnv,
		);
		outClean('const r = spawnSync("x"); f(...r);');
		outHit("const status = 1; f(...status);");
		expectHit(
			scanLayout(
				'const ruleDirs = ["ast-grep-rules"]; const x = [...ruleDirs];',
			),
		);
		layoutClean('const dirs = ["x"]; const x = [...dirs];');
	});
});

describe("STATE_6399_R3 rows S21-S40", () => {
	it("S21 as, satisfies, type assertion and unfamiliar wrappers hit (V3F4)", () => {
		expectHits(
			[
				"const x = (process.env.HOME);",
				"const x = process.env.HOME as string;",
				"const x = process.env.HOME satisfies string;",
				"const x = <string>process.env.HOME;",
				"const x = process.env.HOME!;",
				'const x = process.env["HOME"] as string;',
				"const x = globalThis.process.env.HOME as string;",
				"const x = process?.env?.HOME as string;",
				"const x = process.env as NodeJS.ProcessEnv;",
				"const x = await process.env.HOME;",
			],
			scanEnv,
		);
		expectHit(
			scanOutcome(
				'const r = spawnSync("x"); if ((r.status as number) !== 0) {}',
			),
		);
		layoutHit('const x = "ast-grep-rules" as string;');
	});
	it("S22 parentheses and non-null wrappers hit", () => {
		expectHits(
			[
				"function f(){ return (process.env.HOME); }",
				"const x = ((process.env.HOME)!);",
			],
			scanEnv,
		);
		outHit('const r = spawnSync("x"); if ((r.status) !== 0) {}');
		outHit('const r = spawnSync("x"); if (r.status! !== 0) {}');
		expectHits(
			['const x = ("ast-grep-rules");', 'const x = "ast-grep-rules"!;'],
			scanLayout,
		);
	});
	it("S23 optional reads keep only the direct literal form", () => {
		envClean('const a = process?.env?.HOME; const b = process?.["env"].HOME;');
		expectHits(
			[
				"const a = process?.env?.PI_LENS_TEST_X;",
				"const a = process?.env?.[key];",
				"const a = process?.env;",
			],
			scanEnv,
		);
		outHit('const r = spawnSync("x"); if (r?.status) {}');
		outHit('const r = spawnSync("x"); if (0 !== r?.status) {}');
		layoutHit("const x = privateConfig?.ruleDirs;");
	});
	it("S24 typeof and void admit only the bare ET production", () => {
		for (const source of [
			'const a = typeof process !== "undefined";',
			'const a = typeof globalThis !== "undefined";',
			"const a = typeof global;",
			"const a = typeof self;",
		])
			expectClean(scanEnv(source), source);
		expectHits(
			[
				"const a = typeof process.env;",
				"const a = typeof globalThis.process;",
				"const a = void process;",
			],
			scanEnv,
		);
		outHit("const a = typeof status;");
		layoutHit("const a = typeof ruleDirs;");
	});
	it("S25 every branch shape stays a hit on outcome and E+EP on env", () => {
		expectHits(
			[
				'const r = spawnSync("x"); if (r.status !== 1) {}',
				'const r = spawnSync("x"); if (r.status >= 2) {}',
				'const r = spawnSync("x"); switch (r.status) { case 0: break; }',
				'const r = spawnSync("x"); const x = r.status ?? 0;',
				'const r = spawnSync("x"); const x = r.status ? 1 : 2;',
				'const r = spawnSync("x"); while (r.status) {}',
			],
			scanOutcome,
		);
		for (const source of [
			'const x = process.env.HOME !== "x";',
			"const x = process.env.HOME ? 1 : 2;",
			"const x = !process.env.HOME;",
		])
			expectClean(scanEnv(source), source);
		envHit("const x = process.env.PI_LENS_TEST_X ? 1 : 2;");
		layoutHit("const x = ruleDirs ? 1 : 2;");
	});
	it("S26 owner helper imports and calls need exact line admissions", () => {
		const outcomeSource =
			'import { classifyRunOutcome } from "./spawn-outcome.js";\nconst outcome = classifyRunOutcome(r);\nif (outcome.status !== 0) {}\n';
		expect(
			names(scanOutcome(outcomeSource, PLANT, { strings: "keep" })).sort(),
		).toEqual(["classifyRunOutcome", "classifyRunOutcome", "status"]);
		expectClean(
			scanOutcome(outcomeSource, PLANT, {
				strings: "keep",
				admissions: [
					admit(
						PLANT,
						"classifyRunOutcome",
						'import { classifyRunOutcome } from "./spawn-outcome.js";',
					),
					admit(
						PLANT,
						"classifyRunOutcome",
						"const outcome = classifyRunOutcome(r);",
					),
					admit(PLANT, "status", "if (outcome.status !== 0) {}"),
				],
			}),
		);
		const layoutSource =
			'import { getAstGrepRuleSources } from "./sgconfig.js";\nconst sources = getAstGrepRuleSources(root);\n';
		expect(names(scanLayout(layoutSource)).sort()).toEqual([
			"getAstGrepRuleSources",
			"getAstGrepRuleSources",
		]);
		expectClean(
			scanLayout(layoutSource, PLANT, {
				admissions: [
					admit(
						PLANT,
						"getAstGrepRuleSources",
						'import { getAstGrepRuleSources } from "./sgconfig.js";',
					),
					admit(
						PLANT,
						"getAstGrepRuleSources",
						"const sources = getAstGrepRuleSources(root);",
					),
				],
			}),
		);
	});
	it("S27 aliased, wrong-module, namespace and member helper names hit", () => {
		expectHits(
			[
				'import { classifyRunOutcome as classify } from "./spawn-outcome.js";\nclassify(r).status;',
				'import { classifyRunOutcome } from "./other.js";\nclassifyRunOutcome(r).status;',
				'import * as m from "./spawn-outcome.js";\nm.classifyRunOutcome(r).status;',
				"const sg = get();\nsg.classifyRunOutcome(r);",
			],
			(source) => scanOutcome(source, PLANT, { strings: "keep" }),
		);
		expectHits(
			[
				'import { getAstGrepRuleSources as g } from "./sgconfig.js";\ng(root);',
				'import * as sg from "./other.js";\nsg.getAstGrepRuleSources(root);',
				"const sg = get();\nsg.getAstGrepRuleSources(root);",
			],
			scanLayout,
		);
	});
	it("S28 destructured local, parameter and catch shadows hit (V3F5)", () => {
		const outcomeSource =
			'import { classifyRunOutcome } from "./spawn-outcome.js";\nfunction f() {\n  const { classifyRunOutcome } = fake;\n  const x = classifyRunOutcome(r).status;\n  use(x);\n}\n';
		expect(
			scanOutcome(outcomeSource, PLANT, { strings: "keep" }).hits.map(
				(h) => h.line,
			),
		).toEqual([1, 3, 4, 4]);
		expect(
			scanOutcome(
				"function f({ classifyRunOutcome }) {\n  const x = classifyRunOutcome(r).status;\n  use(x);\n}\n",
				PLANT,
				{ strings: "keep" },
			).hits.map((h) => h.line),
		).toEqual([1, 2, 2]);
		expect(
			scanOutcome(
				"try {} catch (classifyRunOutcome) {\n  const x = classifyRunOutcome(r).status;\n  use(x);\n}\n",
				PLANT,
				{ strings: "keep" },
			).hits.map((h) => h.line),
		).toEqual([1, 2, 2]);
		const layoutParam =
			'import { getAstGrepRuleSources } from "./sgconfig.js";\nfunction f({ getAstGrepRuleSources }) {\n  const x = getAstGrepRuleSources(root);\n  use(x);\n}\n';
		expect(scanLayout(layoutParam).hits.map((h) => h.line)).toEqual([1, 2, 3]);
		const layoutLocal =
			"function f() {\n  const { getAstGrepRuleSources } = fake;\n  const x = getAstGrepRuleSources(root);\n  use(x);\n}\n";
		expect(scanLayout(layoutLocal).hits.map((h) => h.line)).toEqual([2, 3]);
	});
	it("S29 computed callees hit in outcome and layout (C)", () => {
		expectHits(
			['const r = spawnSync("x"); r[k]();', "const o = { m(){} }; o[k]();"],
			scanOutcome,
		);
		expectHits(
			[
				"path[key](cwd, dirVar);",
				'path["join"](cwd, dirVar);',
				'const rulesDir = "ast-grep-rules"; path.join(root, rulesDir);',
			],
			scanLayout,
		);
		envClean("path[key](cwd, dirVar);");
		envHit('process["env"](x);');
	});
	it("S30 layout aliases hit at the origin only", () => {
		const origin =
			"const sources = getAstGrepRuleSources(root);\nuse(sources);\n";
		expect(scanLayout(origin).hits.map((h) => h.line)).toEqual([1]);
		expectClean(
			scanLayout(origin, PLANT, {
				admissions: [
					admit(
						PLANT,
						"getAstGrepRuleSources",
						"const sources = getAstGrepRuleSources(root);",
					),
				],
			}),
		);
		expect(
			scanLayout(
				'const dirs = ["ast-grep-rules"];\nconst alias = dirs;\nuse(alias);\n',
			).hits.map((h) => h.line),
		).toEqual([1]);
		expectHit(
			scanLayout(
				'const cfg = { ruleDirs: ["ast-grep-rules"] };\nconst y = { ...cfg };',
			),
		);
	});
	it("S31 layout construction is a hit independent of fragment spelling (L)", () => {
		expect(names(scanLayout('const x = "ast" + "grep";'))).toEqual([
			"<construction>",
		]);
		expect(
			scanLayout('const x = "a" + "s" + "t";').hits.every(
				(h) => h.name === "<construction>",
			),
		).toBe(true);
		expect(names(scanLayout("const x = `hello-${s}`;"))).toEqual([
			"<construction>",
		]);
		layoutClean("const x = 1 + 2;");
		layoutHit('const x = ["ast","grep","rules"].join("-");');
		layoutClean('const x = ["a","b"].join("-");');
		envHit("const x = process.env + s;");
		outHit("const x = r.status + s;");
	});
	it("S32 eval, Function, indirect and constructor origins hit", () => {
		expectHits(
			[
				'eval("process.env.PI_LENS_TEST_X");',
				'new Function("return process.env");',
				'(0, eval)("process.env.PI_LENS_TEST_X");',
				'globalThis["eval"]("process.env.PI_LENS_TEST_X");',
				'const e = eval; e("process.env.PI_LENS_TEST_X");',
				'const F = Function; F("return process.env");',
				'Function.prototype.constructor("return process.env");',
			],
			scanEnv,
		);
		envClean('const e = external; e("return process.env");');
		outClean('eval("x");');
		layoutClean('eval("x");');
		outHit('eval("status");');
		layoutHit('eval("ast-grep-rules");');
	});
	it("S33 split eval source, Reflect.apply and Function call hit", () => {
		expectHits(
			[
				'eval("pro" + "cess.env");',
				'Reflect.apply(eval, null, ["x"]);',
				'Function.prototype.call(null, "x");',
				'globalThis["Function"]("x");',
				'(0, eval)("pr" + "ocess");',
			],
			scanEnv,
		);
		envClean('const e = external; e("return process.env");');
		layoutHit('const x = "a" + "b";');
	});
	it("S34 with statement keeps guarded atoms visible", () => {
		envHit("with (process.env) { use(PI_LENS_TEST_X); }");
		outHit("with (r) { status; }");
		layoutHit("with (cfg) { ruleDirs; }");
	});
	it("S35 outcome status is receiver-independent", () => {
		expectHits(
			[
				"const o = { status: 1 };",
				"function getStatus(o) { return o.status; }",
				"const { status } = anything;",
				"f(result.status);",
				"const o = { get status() { return 1; } };",
			],
			scanOutcome,
		);
		outClean("const o = { name: 1 }; const x = o.name;");
		envClean("const o = { name: 1 }; const x = o.name;");
		layoutClean("const o = { name: 1 }; const x = o.name;");
	});
	it("S36 neutral closures, assignments and conditional returns are N", () => {
		const neutral = "function f(x) { let y = x; if (y) return z; return y; }";
		expectClean(scanEnv(neutral));
		expectClean(scanOutcome(neutral));
		expectClean(scanLayout(neutral));
	});
	it("S37 neutral object, spread, hole, default and index forms are N", () => {
		const neutral = [
			"const o = { a: 1 }; const x = o.a;",
			"const x = { ...a };",
			"const [a, , b = 2] = arr;",
			'const x = a["01"];',
			'const o = { ["x"]: 1 };',
		];
		for (const source of neutral) {
			expectClean(scanEnv(source), source);
			expectClean(scanOutcome(source), source);
			expectClean(scanLayout(source), source);
		}
	});
	it("S38 undefined concatenation: env/outcome N, layout L", () => {
		envClean('const x = "PI_LENS_" + undefined;');
		outClean('const x = "PI_LENS_" + undefined;');
		layoutHit('const x = "PI_LENS_" + undefined;');
		layoutClean("const x = 1 + 2;");
		layoutHit("const x = undefined + 1;");
	});
	it("S39 shadowed require still hits the env atom", () => {
		expectHits(
			[
				'function require(x) { return x; }\nrequire("node:process");',
				'const { require } = fake;\nrequire("node:process");',
			],
			scanEnv,
		);
		layoutClean('function require(x) { return x; }\nrequire("x");');
		outClean('function require(x) { return x; }\nrequire("x");');
	});
	it("S40 owner scope is exact and never propagates to a barrel", () => {
		expectClean(
			scanLayout('const x = "ast-grep-rules";', "clients/sgconfig.ts", {
				isGuardedRoot: () => "owner",
			}),
		);
		expectHit(
			scanLayout('const x = "ast-grep-rules";', "clients/sgconfig-helper.ts"),
		);
		expectHit(
			scanLayout(
				'import { getAstGrepRuleSources } from "./sgconfig.js";\nconst x = "ast-grep-rules";',
				"clients/barrel.ts",
			),
		);
	});
});

describe("STATE_6399_R3 rows S41-S50", () => {
	const guardDomain: CensusDomain = {
		guarded: (value) => value === "GUARD",
		knownGood: () => "outside",
	};
	const guardSource = "function f() {\n\tGUARD;\n\tconst ok = 1;\n}\n";
	const guardAnchor = "f :: GUARD;";
	const runGuard = (
		plants: string,
		admissions: CensusAdmission[],
		strings: "keep" | "blank" = "keep",
	): CensusResult =>
		censusHitsSource(plants, PLANT, {
			strings,
			domain: guardDomain,
			admissions,
		});
	it("S41 valid admission and unadmittable test-only name", () => {
		expect(runGuard(guardSource, [admit(PLANT, "GUARD", guardAnchor)])).toEqual(
			{ hits: [], problems: [] },
		);
		const source = "const a = process.env.PI_LENS_TEST_X;";
		const forbidden = scanEnv(source, PLANT, {
			admissions: [
				admit(PLANT, "process", source),
				admit(PLANT, "env", source),
				admit(PLANT, "PI_LENS_TEST_X", source),
			],
		});
		expect(names(forbidden)).toContain("PI_LENS_TEST_X");
		expect(hasProblem(forbidden, "cannot admit test-only name")).toBe(true);
	});
	it("S42 stale, drift, duplicate, ambiguous, invalid count and short reason", () => {
		const stale = runGuard(guardSource, [
			admit(PLANT, "GUARD", "f :: const ok = 1;"),
		]);
		expect(stale.problems.some((p) => p.includes("stale admission"))).toBe(
			true,
		);
		const drift = runGuard(guardSource, [
			admit(PLANT, "GUARD", "f :: const removed = 1;"),
		]);
		expect(hasProblem(drift, "anchor drift")).toBe(true);
		const row = admit(PLANT, "GUARD", guardAnchor);
		const duplicate = runGuard(guardSource, [row, { ...row }]);
		expect(hasProblem(duplicate, "duplicate admission")).toBe(true);
		const twin = "function f() {\n\tGUARD;\n\tGUARD;\n}\n";
		const ambiguous = runGuard(twin, [row]);
		expect(hasProblem(ambiguous, "ambiguous admission")).toBe(true);
		expect(ambiguous.hits.length).toBe(1);
		expect(
			runGuard(guardSource, [{ ...row, count: 0 }]).problems.some((p) =>
				p.includes("invalid admission count"),
			),
		).toBe(true);
		expect(
			runGuard(guardSource, [
				{ ...row, count: "2" as unknown as number },
			]).problems.some((p) => p.includes("invalid admission count")),
		).toBe(true);
		expect(
			runGuard(guardSource, [{ ...row, reason: "too short" }]).problems.some(
				(p) => p.includes("short admission reason"),
			),
		).toBe(true);
		expect(
			runGuard(guardSource, [{ ...row, reason: "          " }]).problems.some(
				(p) => p.includes("short admission reason"),
			),
		).toBe(true);
	});
	it("S43 comment, string, block and template anchors drift under both policies", () => {
		const plants = [
			"function f() {\n\tconst t = `\nGUARD;\n`;\n}\n",
			"function f() {\n\t// GUARD;\n\tconst ok = 1;\n}\n",
			'function f() {\n\tconst t = "GUARD";\n}\n',
			"function f() {\n\t/* GUARD; */\n}\n",
		];
		for (const source of plants)
			for (const strings of ["keep", "blank"] as const) {
				const result = runGuard(
					source,
					[admit(PLANT, "GUARD", guardAnchor)],
					strings,
				);
				expect(
					hasProblem(result, "anchor drift"),
					`${strings}: ${source}`,
				).toBe(true);
			}
	});
	it("S44 method anchor and code line carrying the owner separator", () => {
		const methodSource = "class C {\n\tm() {\n\t\tGUARD;\n\t}\n}\n";
		expect(runGuard(methodSource, []).hits[0]?.anchor).toBe("m :: GUARD;");
		expect(
			runGuard(methodSource, [admit(PLANT, "GUARD", "m :: GUARD;")]),
		).toEqual({ hits: [], problems: [] });
		const topLevel = 'GUARD(" :: ");\n';
		expect(
			runGuard(topLevel, [admit(PLANT, "GUARD", 'GUARD(" :: ");')]),
		).toEqual({ hits: [], problems: [] });
	});
	it("S45 fake owner prefix is stale and never admits the hit", () => {
		const result = runGuard(guardSource, [
			admit(PLANT, "GUARD", "invented :: GUARD;"),
		]);
		expect(
			result.problems.some(
				(p) => p.includes("stale admission") || p.includes("anchor drift"),
			),
		).toBe(true);
		expect(result.hits.length).toBeGreaterThan(0);
	});
	it("S46 malformed, empty and missing proofs hit unresolved", () => {
		const malformed: unknown[] = [
			undefined,
			null,
			"known-good",
			{ knownGood: true },
			{ hit: true, name: "" },
			{ knownGood: true, hit: true, name: "x", why: "y" },
		];
		for (const proof of malformed) {
			const result = censusHitsSource("GUARD;", PLANT, {
				strings: "keep",
				domain: {
					guarded: (value) => value === "GUARD",
					knownGood: () => proof as CensusVerdict,
				},
			});
			expect(result.hits.map((h) => h.name)).toEqual(["<unresolved>"]);
		}
		const outside = censusHitsSource("GUARD;", PLANT, {
			strings: "keep",
			domain: guardDomain,
		});
		expect(outside.hits.map((h) => h.name)).toEqual(["GUARD"]);
	});
	it(
		"S47 overlapping roots deduplicate one candidate occurrence",
		() =>
			withFixture("s47", (dir) => {
				const root = path.join(dir, "src");
				fs.mkdirSync(root, { recursive: true });
				fs.writeFileSync(path.join(root, "plant.ts"), 'const a = "GUARD";\n');
				const result = rooted(dir, [root, dir], guardDomain, {
					minPopulation: 1,
				});
				expect(result.hits).toHaveLength(1);
				expect(result.problems).toEqual([]);
			}),
		TREE_WALK_TIMEOUT_MS,
	);
	it(
		"S48 vanished member, missing root and floor are observable problems",
		() =>
			withFixture("s48", (dir) => {
				const root = path.join(dir, "src");
				fs.mkdirSync(root, { recursive: true });
				fs.writeFileSync(path.join(root, "plant.ts"), 'const a = "GUARD";\n');
				fs.symlinkSync(
					path.join(root, "vanished.ts"),
					path.join(root, "ghost.ts"),
				);
				const vanished = rooted(dir, [root], guardDomain, { minPopulation: 1 });
				expect(
					hasProblem(vanished, "vanished population member: src/ghost.ts"),
				).toBe(true);
				const missing = rooted(dir, [path.join(dir, "missing")], guardDomain);
				expect(hasProblem(missing, "missing census root")).toBe(true);
				const empty = path.join(dir, "empty");
				fs.mkdirSync(empty, { recursive: true });
				expect(() =>
					rooted(dir, [empty], guardDomain, { minPopulation: 1 }),
				).toThrow(/below the declared floor/);
			}),
		TREE_WALK_TIMEOUT_MS,
	);
	it(
		"S49 owner and outside roots are skipped while a peer population hits",
		() =>
			withFixture("s49", (dir) => {
				const root = path.join(dir, "src");
				fs.mkdirSync(root, { recursive: true });
				for (const name of ["owner", "outside", "peer"])
					fs.writeFileSync(
						path.join(root, `${name}.ts`),
						'const a = "GUARD";\n',
					);
				const result = censusHits({
					roots: [root],
					base: dir,
					strings: "keep",
					domain: guardDomain,
					isGuardedRoot: (rel) =>
						rel.endsWith("owner.ts")
							? "owner"
							: rel.endsWith("outside.ts")
								? "outside"
								: "population",
					minPopulation: 1,
				});
				expect(result.hits.map((h) => h.file)).toEqual(["src/peer.ts"]);
				expect(result.problems).toEqual([]);
			}),
		TREE_WALK_TIMEOUT_MS,
	);
	it("S50 parse error, undecodable literal and unfamiliar parent fail closed", () => {
		const parse = scanEnv("const = process.env;");
		expect(hasProblem(parse, "parse error")).toBe(true);
		const undecodable = scanEnv('const x = "\\8";');
		expect(undecodable.hits.some((h) => h.name === "<unresolved>")).toBe(true);
		const wrapper = scanEnv("const x = await process.env.HOME;");
		expectHit(wrapper);
	});
	it("S50 missing-token parse failures are problems with and without a known-good read (B19)", () => {
		const missingToken = scanEnv("function f() {\n\tconst ok = 1;\n");
		expect(hasProblem(missingToken, "parse error in clients/plant.ts")).toBe(
			true,
		);
		expect(missingToken.hits).toEqual([]);
		const missingTokenKnownGood = scanEnv(
			"function f() {\n\treturn process.env.HOME;\n",
		);
		expect(
			hasProblem(missingTokenKnownGood, "parse error in clients/plant.ts"),
		).toBe(true);
		expect(missingTokenKnownGood.hits).toEqual([]);
		expect(hasProblem(scanEnv("class C {\n\tm() {}\n"), "parse error")).toBe(
			true,
		);
	});
	it("S50 guarded local uses decoded atoms, not raw text (B20)", () => {
		const commentSubscript = scanEnv("const x = other/* process */[k];");
		expect(commentSubscript).toEqual({ hits: [], problems: [] });
		const commentKey = scanEnv("const o = { /* process */ [k]: 1 };");
		expect(commentKey).toEqual({ hits: [], problems: [] });
		expect(names(scanEnv('const x = other["process"][k];'))).toEqual([
			"<computed:k>",
			"process",
		]);
		const escapedSubscript = scanEnv("const x = other[\\u0070rocess][k];");
		expect(names(escapedSubscript)).toContain("<computed:k>");
		expect(names(escapedSubscript)).toContain("process");
		const escapedKey = scanEnv("const o = { [\\u0070rocess + k]: 1 };");
		expect(names(escapedKey)).toContain("<computed:\\u0070rocess + k>");
		expect(names(escapedKey)).toContain("process");
	});
	it("S50 interpolated template fragments hit in all three domains (V5F1)", () => {
		const envSubscript = scanEnv("const x = other[`${s}process`];");
		expect(names(envSubscript)).toContain("process");
		expect(names(envSubscript)).toContain("<computed:`${s}process`>");
		const envEscaped = scanEnv("const x = other[`${s}\\u0070rocess`];");
		expect(names(envEscaped)).toContain("process");
		expect(names(envEscaped)).toContain("<computed:`${s}\\u0070rocess`>");
		const envKey = scanEnv("const o = { [`${s}process`]: 1 };");
		expect(names(envKey)).toContain("process");
		expect(names(envKey)).toContain("<computed:`${s}process`>");
		const envContained = scanEnv("const x = other[`${s}process.env`];");
		expect(names(envContained)).toContain("process");
		expect(names(envContained)).toContain("env");
		const envUndecodable = scanEnv("const x = other[`${s}\\qprocess`];");
		expect(names(envUndecodable)).toContain("<unresolved>");
		const outcomeSubscript = scanOutcome("const x = other[`${s}status`];");
		expect(names(outcomeSubscript)).toContain("status");
		const outcomeContained = scanOutcome("const x = other[`${s}r.status`];");
		expect(names(outcomeContained)).toContain("status");
		const outcomeKey = scanOutcome("const o = { [`${s}exitCode`]: 1 };");
		expect(names(outcomeKey)).toContain("exitCode");
		expect(names(outcomeKey)).toContain("<computed:`${s}exitCode`>");
		const layoutSubscript = scanLayout("const x = other[`${s}ruleDirs`];");
		expect(names(layoutSubscript)).toContain("ruleDirs");
		const layoutKey = scanLayout("const o = { [`${s}ruleDirs`]: 1 };");
		expect(names(layoutKey)).toContain("ruleDirs");
		expect(names(layoutKey)).toContain("<computed:`${s}ruleDirs`>");
		const layoutContained = scanLayout("const x = other[`${s}path/ruleDirs`];");
		expect(names(layoutContained)).toContain("ruleDirs");
	});
	it("S50 TypeScript-valid grammar gaps are not parse problems (V5F2)", () => {
		const syntaxDomain: CensusDomain = {
			guarded: (value) => value === "GUARD",
			knownGood: () => "outside",
		};
		const syntaxScan = (source: string): CensusResult =>
			censusHitsSource(source, PLANT, {
				strings: "keep",
				domain: syntaxDomain,
			});
		expect(syntaxScan('let x: import("node:fs").Dirent[];')).toEqual({
			hits: [],
			problems: [],
		});
		expect(
			syntaxScan('const x = importOriginal<typeof import("node:fs")>();'),
		).toEqual({ hits: [], problems: [] });
		const region = syntaxScan(
			'const x = importOriginal<typeof import("node:fs")>() ? GUARD : 0;',
		);
		expect(region.problems).toEqual([]);
		expect(names(region)).toContain("GUARD");
		expect(
			syntaxScan(
				'const x = importOriginal<typeof import("node:fs")>() ? "GUARD" : 0;',
			),
		).toEqual({ hits: [], problems: [] });
	});
});

describe("census-hits retained mechanics", () => {
	it("hands the chosen string policy to the anchor text", () => {
		const literalSource = 'const token = "GUARD";';
		const domain: CensusDomain = { guarded: (value) => value === "GUARD" };
		const kept = censusHitsSource(literalSource, PLANT, {
			strings: "keep",
			domain,
		});
		const blanked = censusHitsSource(literalSource, PLANT, {
			strings: "blank",
			domain,
		});
		expect(kept.hits[0]?.anchor).toContain('"GUARD"');
		expect(blanked.hits[0]?.anchor).not.toContain('"GUARD"');
	});
});
