import * as fs from "node:fs";
import Module, { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	anchorsForFileChange,
	classifyTlaCoverage,
	evaluateTlaCoverage,
	findAnchorNames,
	loadCoverageMap,
	matchGlob,
	parseChangedFiles,
	parsePostImageFiles,
	validateCoverageMap,
	withoutDeclaredFamilies,
} from "../../scripts/lib/tla-coverage.mjs";
import {
	lintLocalPrBody,
	lintTlaCoverage,
} from "../../scripts/check-pr-body.mjs";
import {
	loadAstGrepNapi,
	type SgNode,
} from "../../clients/deps/ast-grep-napi.js";
import {
	assertNonEmptyScan,
	escapeRegExp,
	listSourceFiles,
	readWalkedFiles,
	relativePosix,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";
import { expectPlantedStaleRow } from "../support/baseline-staleness.js";

// #3902: the PR-body lint cases inject a fake git, so none may spawn a real
// one. The child-process boundary records every `execFileSync` spawn and
// refuses it; a case asserts the record stayed empty. It does not see the
// `execSync` form, which `check-pr-body.mjs` does not import today (a p3
// residual in the PR body). A real spawn plus a lex of every matching runtime
// file took 235 ms solo and over 5 s on a loaded Windows runner.
const realGit = vi.hoisted(() => ({ calls: [] as string[][] }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execFileSync: (_file: string, args: string[]) => {
		realGit.calls.push(args);
		throw new Error("a real git spawn in a fake-git lint case (#3902)");
	},
}));

// #3802 rule 2: a PR that changes a mapped runtime file must move its model
// (a .tla/.cfg under the family) or say "TLA+ unaffected: <family> — <reason>".
// The recurrence this prevents is #3524/#3525's class: a lifecycle seam changed
// while its TLA+ model kept describing the old behaviour, so TLC stayed green
// and proved nothing about the new code. A row is ANY-OF (one listed family's
// model move or declaration satisfies it): PR #3864 r1 demanded every family,
// which reddened 81 of the last 200 merged PRs (40.5%), 17 of the 22 that did
// move a model. The map-drift half (#3864 F4) is the same #3279/#3283 class as
// an exact-count pin: a tree that grows a family the map never learns.
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const map = loadCoverageMap(REPO_ROOT);

// #5330: the 2026-11-04 marker audit missed three large state machines because
// it ranked prose markers instead of the helpers that actually retain state.
// Rounds 2 and 3 scanned blanked text and kept missing spellings (an object
// literal after any arrow, a field placed after a method, `import.meta`
// followed by `Array.from`), so the census parses each file instead.
//
// Module scope is decided on the syntax tree: a reference is per call when it
// sits in the body or parameters of a function, arrow or method, and per
// instance when it is the value of a non-static class field. Everything else
// runs once at module load, and a helper reference there is a hit. Static
// fields, static blocks, decorators, computed keys and module-level blocks
// all count. The census admits five forms, each a node kind or a binding
// form and never a spelling: a type position (`type_identifier`, `typeof` in
// a type), an import, a function declaration's name, and the source of a
// derivation (`class C extends H`, `const A = H`, an export specifier,
// `export * as N`). A derivation's product is tracked in every file, so the
// chain is followed instead of admitted; a derivation inside a function is
// tracked too, which can only add hits. Every other reference is a hit. A
// boundary that holds an ERROR or a zero-width MISSING node is not trusted,
// because a misread brace can fold a module statement into a function: 9 of
// 544 runtime files parse with an ERROR today (`import("…").T` types).
//
// Not followed (#5330 F2, accepted p3): a helper built inside a function and
// handed to a module-scope caller, as getProcessSingleton and sessionCell do.
const STATE_HELPERS = [
	"BoundedFifoMap",
	"PathKeyedMap",
	"createSingleFlight",
	"createAvailabilityLatch",
] as const;
const ALL_STATE_HELPERS = [
	"BoundedFifoMap",
	"PathKeyedMap",
	"createSingleFlight",
	"createAvailabilityLatch",
] as const;

const napi = await loadAstGrepNapi();

type StateHelperHit = { file: string; helper: string; line: number };
type CensusSource = { file: string; source: string };

const FUNCTION_KINDS = new Set([
	"function_declaration",
	"generator_function_declaration",
	"function_expression",
	"generator_function",
	"arrow_function",
	"method_definition",
]);
const PER_CALL_FIELDS = ["body", "parameters", "parameter"];

const isFieldOf = (parent: SgNode, child: SgNode, field: string) =>
	parent.field(field)?.id() === child.id();

/** Byte offsets of the ERROR and zero-width MISSING nodes in a tree. */
function damageOffsets(root: SgNode): number[] {
	return root
		.findAll({ rule: { any: [{ kind: "ERROR" }, { regex: "^$" }] } })
		.filter((node) => node.kind() === "ERROR" || node.isLeaf())
		.map((node) => node.range().start.index);
}

/**
 * True unless a function boundary or an instance field encloses the node. A
 * boundary with damage inside its range is skipped, as if it were not there.
 */
function atModuleScope(node: SgNode, damage: readonly number[]): boolean {
	let child = node;
	for (let parent = node.parent(); parent; parent = parent.parent()) {
		const kind = String(parent.kind());
		const { start, end } = parent.range();
		const damaged = damage.some(
			(offset) => offset >= start.index && offset <= end.index,
		);
		if (!damaged) {
			if (
				FUNCTION_KINDS.has(kind) &&
				PER_CALL_FIELDS.some((field) => isFieldOf(parent, child, field))
			)
				return false;
			if (
				kind === "public_field_definition" &&
				isFieldOf(parent, child, "value") &&
				!parent.children().some((part) => part.kind() === "static")
			)
				return false;
		}
		child = parent;
	}
	return true;
}

/** The repo-relative `.ts` file a relative specifier names, if any. */
function resolveModule(file: string, specifier: string): string | undefined {
	if (!specifier.startsWith(".")) return undefined;
	const joined = path.posix.join(path.posix.dirname(file), specifier);
	return `${joined.replace(/\.[cm]?[jt]s$/, "")}.ts`;
}

const unquote = (node: SgNode | null) => node?.text().slice(1, -1) ?? "";

const decodeEscapes = (text: string) =>
	text.replace(
		/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g,
		(_, braced, plain) =>
			String.fromCodePoint(Number.parseInt(braced ?? plain, 16)),
	);

type ModuleFacts = {
	derived: string[];
	helperModule: boolean;
	hits: StateHelperHit[];
};

function analyzeModule(
	root: SgNode,
	file: string,
	tracked: ReadonlySet<string>,
	helperModules: ReadonlySet<string>,
): ModuleFacts {
	const fromHelperModule = (specifier: string) => {
		const target = resolveModule(file, specifier);
		return target !== undefined && helperModules.has(target);
	};
	const damage = damageOffsets(root);
	const moduleScope = (node: SgNode) => atModuleScope(node, damage);
	const local = new Set(tracked);
	const admitted = new Set<number>();
	const derived: string[] = [];
	let helperModule = false;
	const derive = (product: SgNode | null, source: SgNode) => {
		admitted.add(source.id());
		if (!product) return;
		admitted.add(product.id());
		derived.push(product.text());
	};
	for (const statement of root.findAll({
		rule: { kind: "import_statement" },
	})) {
		const source = statement.field("source");
		for (const fragment of source?.findAll({
			rule: { kind: "string_fragment" },
		}) ?? [])
			admitted.add(fragment.id());
		const fromHelper = fromHelperModule(unquote(source));
		for (const binding of statement.findAll({
			rule: {
				any: [
					{ kind: "import_specifier" },
					{ kind: "namespace_import" },
					{ kind: "identifier", inside: { kind: "import_clause" } },
				],
			},
		})) {
			const kind = String(binding.kind());
			if (kind === "import_specifier") {
				const name = binding.field("name")?.text() ?? "";
				if (tracked.has(name))
					local.add(binding.field("alias")?.text() ?? name);
			} else if (fromHelper && kind === "namespace_import") {
				const name = binding.find({ rule: { kind: "identifier" } });
				if (name) local.add(name.text());
			} else if (fromHelper && kind === "identifier") {
				local.add(binding.text());
			}
		}
	}
	for (const node of root.findAll({
		rule: {
			any: [
				{ kind: "class_declaration" },
				{ kind: "abstract_class_declaration" },
				{ kind: "function_declaration" },
				{ kind: "generator_function_declaration" },
				{
					kind: "variable_declarator",
					has: { field: "value", kind: "identifier" },
				},
				{ kind: "export_statement" },
			],
		},
	})) {
		const kind = String(node.kind());
		const name = node.field("name");
		if (kind.endsWith("class_declaration")) {
			if (name && tracked.has(name.text())) helperModule = true;
			const heritage = node
				.children()
				.find((part) => part.kind() === "class_heritage")
				?.children()
				.find((part) => part.kind() === "extends_clause")
				?.field("value");
			if (heritage?.kind() === "identifier" && local.has(heritage.text()))
				derive(name, heritage);
		} else if (kind.endsWith("function_declaration")) {
			if (!name) continue;
			admitted.add(name.id());
			if (tracked.has(name.text())) helperModule = true;
		} else if (kind === "variable_declarator") {
			const value = node.field("value");
			if (
				value?.kind() === "identifier" &&
				local.has(value.text()) &&
				name?.kind() === "identifier"
			)
				derive(name, value);
		} else {
			const source = node.field("source");
			for (const fragment of source?.findAll({
				rule: { kind: "string_fragment" },
			}) ?? [])
				admitted.add(fragment.id());
			const fromHelper = source !== null && fromHelperModule(unquote(source));
			for (const specifier of node.findAll({
				rule: { kind: "export_specifier" },
			})) {
				const exported = specifier.field("name");
				const alias = specifier.field("alias");
				if (!exported || !local.has(exported.text())) continue;
				helperModule = true;
				if (alias?.text() === "default") continue;
				derive(alias, exported);
			}
			const namespace = node
				.children()
				.find((part) => part.kind() === "namespace_export");
			if (namespace && fromHelper)
				derive(namespace.find({ rule: { kind: "identifier" } }), namespace);
			else if (
				fromHelper &&
				node.children().some((part) => part.kind() === "*")
			)
				helperModule = true;
		}
	}
	const hits: StateHelperHit[] = [];
	const hit = (node: SgNode, helper: string) =>
		hits.push({ file, helper, line: node.range().start.line + 1 });
	const names = [...local].map(escapeRegExp).join("|");
	for (const leaf of root.findAll({
		rule: { regex: `^(?:${names})$|\\\\u` },
	})) {
		const text = decodeEscapes(leaf.text());
		if (!leaf.isLeaf() || !local.has(text) || admitted.has(leaf.id())) continue;
		if (leaf.kind() === "type_identifier" || !moduleScope(leaf)) continue;
		const ancestors = leaf.ancestors().map((node) => String(node.kind()));
		if (
			ancestors.includes("type_query") ||
			ancestors.includes("import_statement")
		)
			continue;
		hit(leaf, text);
	}
	for (const fragment of root.findAll({
		rule: { kind: "string_fragment", regex: "^\\." },
	})) {
		if (admitted.has(fragment.id()) || !fromHelperModule(fragment.text()))
			continue;
		if (moduleScope(fragment)) hit(fragment, fragment.text());
	}
	for (const call of root.findAll({
		rule: {
			kind: "call_expression",
			has: { field: "function", kind: "import" },
		},
	})) {
		if (!moduleScope(call)) continue;
		const args = call.field("arguments")?.namedChildren() ?? [];
		const literal = args.length === 1 && args[0].kind() === "string";
		if (!literal) hit(call, call.text());
	}
	return { derived, helperModule, hits };
}

/**
 * Hits over a set of sources. Tracked names and helper modules grow to a fixed
 * point, so the final pass reads every file with the final sets.
 */
async function stateHelperCensus(
	sources: readonly CensusSource[],
): Promise<StateHelperHit[]> {
	const tracked = new Set<string>(STATE_HELPERS);
	const helperModules = new Set<string>();
	for (;;) {
		const before = tracked.size + helperModules.size;
		const hits: StateHelperHit[] = [];
		for (const { file, source } of sources) {
			const root = napi.parse(napi.Lang.TypeScript, source).root();
			const facts = analyzeModule(root, file, tracked, helperModules);
			for (const name of facts.derived) tracked.add(name);
			if (facts.helperModule) helperModules.add(file);
			hits.push(...facts.hits);
			// #4736: a dropped tree's native arena is freed only once the loop
			// turns, so the walk yields between files.
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		if (tracked.size + helperModules.size === before) return hits;
	}
}

function unmappedStateHelperHits(
	hits: StateHelperHit[],
	coverageMap: { map?: Record<string, unknown> },
) {
	return hits.filter((hit) => !Object.hasOwn(coverageMap.map ?? {}, hit.file));
}

/** Every non-test runtime source the census reads. */
function censusSources(): CensusSource[] {
	const files = ["clients", "mcp", "tools"].flatMap((entry) =>
		listSourceFiles(path.join(REPO_ROOT, entry), {
			extensions: [".ts"],
			skipTests: true,
		}),
	);
	files.push(path.join(REPO_ROOT, "index.ts"));
	assertNonEmptyScan("module state-helper source files", files.length, 100);
	return readWalkedFiles(files).map(({ file, source }) => ({
		file: relativePosix(REPO_ROOT, file),
		source,
	}));
}

/** The hits as sorted `file:line helper` rows, so a case reads as one list. */
async function censusRows(sources: Record<string, string>): Promise<string[]> {
	const hits = await stateHelperCensus(
		Object.entries(sources).map(([file, source]) => ({ file, source })),
	);
	return hits.map((hit) => `${hit.file}:${hit.line} ${hit.helper}`).sort();
}

/** A one-file fixture's hit rows. */
const fixtureRows = (source: string) =>
	censusRows({ "clients/fixture.ts": source });

/** BoundedFifoMap's definition module, reduced to its declaration. */
const DEFINITION_STUBS = {
	"clients/bounded-cache.ts": "export class BoundedFifoMap {}",
};

describe("module-level state-helper coverage census (#5330)", () => {
	// The tree walk is the census itself: real files through the real parse,
	// checked against the checked-in map.
	it(
		"requires every module-level helper hit to have a map row",
		async () => {
			const hits = await stateHelperCensus(censusSources());
			expect(hits.length).toBeGreaterThan(0);
			const unmapped = unmappedStateHelperHits(hits, map);
			expect(
				unmapped,
				unmapped
					.map((hit) => `${hit.file}:${hit.line} ${hit.helper}`)
					.join("\n"),
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("reds a new helper file until its row is admitted", async () => {
		const hits = await stateHelperCensus([
			{
				file: "clients/fixture.ts",
				source: "const f = new BoundedFifoMap(1);",
			},
		]);
		const withoutRow = { map: {} };
		const withRow = { map: { "clients/fixture.ts": "unmodelled" } };
		expect(unmappedStateHelperHits(hits, withoutRow)).toHaveLength(1);
		expect(unmappedStateHelperHits(hits, withRow)).toEqual([]);
	});

	// #5330 F1: an independent list, so dropping a name from STATE_HELPERS
	// reds here instead of shrinking the loop with it.
	it("keeps every helper name live in the fixture arm", async () => {
		for (const helper of ALL_STATE_HELPERS) {
			expect(STATE_HELPERS, helper).toContain(helper);
			const expression =
				helper[0] === helper[0].toUpperCase()
					? `new ${helper}(1)`
					: `${helper}()`;
			expect(await fixtureRows(`const state = ${expression};`), helper).toEqual(
				[`clients/fixture.ts:1 ${helper}`],
			);
		}
	});

	// #5330 F3, F3c, F3d and the round-1 list: every one of these returned no
	// hit from a text scan in rounds 2 and 3. Each holds a helper reference
	// that runs once at module load.
	it.each([
		[
			"object literal after an arrow",
			"const f = () => 1;\nconst s = { cache: new BoundedFifoMap(1) };",
		],
		[
			"object literal after `classes`",
			"const classes = 1;\nconst s = { cache: new BoundedFifoMap(1) };",
		],
		[
			"object literal after `functionName`",
			"const functionName = 1;\nconst s = { c: new PathKeyedMap(n) };",
		],
		[
			"multi-line object after `subclassCount`",
			"const subclassCount = 3;\nconst s = {\n  cache: new BoundedFifoMap(1),\n};",
		],
		[
			"module `if` block after an arrow",
			"const f = () => 1;\nif (process.env.X) { var c = new BoundedFifoMap(1); }",
		],
		[
			"module `try` block after an arrow",
			"const f = () => 1; let c; try { c = new createSingleFlight(); } catch {}",
		],
		[
			"`import.meta` then `Array.from`",
			"const here = import.meta.dirname; const c = new BoundedFifoMap(1); Array.from(y);",
		],
		[
			"dynamic import then `Array.from`",
			"const m = import('./x.js'); const c = new BoundedFifoMap(1); Array.from(y);",
		],
		["ternary second branch", "const a = flag ? x : BoundedFifoMap;"],
		["ternary first branch", "const a = flag ? BoundedFifoMap : Other;"],
		["object value", "const o = { make: BoundedFifoMap };"],
		["object shorthand", "const o = { BoundedFifoMap };"],
		["object-literal field", "const a = { cache: new BoundedFifoMap(1) };"],
		["call argument", "register(BoundedFifoMap);"],
		["export default", "export default BoundedFifoMap;"],
		["array element", "const a = [BoundedFifoMap, PathKeyedMap];"],
		["comma expression", "const a = (0, createAvailabilityLatch)();"],
		["class expression heritage", "const K = class extends BoundedFifoMap {};"],
		["static field", "class A { static cache = new BoundedFifoMap(1); }"],
		[
			"static field after a method",
			"class A { m() {} static cache = new PathKeyedMap(1); }",
		],
		[
			"static block",
			"class A { static { register(createAvailabilityLatch()); } }",
		],
		["computed method key", "class A { [createSingleFlight.name]() {} }"],
		[
			"namespace body",
			"namespace N { export const c = new BoundedFifoMap(1); }",
		],
		["destructured key", "const { BoundedFifoMap: B } = ns;"],
		["string member key", "const c = new ns['BoundedFifoMap'](1);"],
		["escaped identifier", "const c = new Bounded\\u0046ifoMap(1);"],
		[
			"`import D, { X as A }` alias",
			"import D, { PathKeyedMap as A } from './map.js'; const a = new A(1);",
		],
		[
			"alias with an inline comment",
			"import { BoundedFifoMap /* cache */ as Cache } from './map.js'; const a = new Cache(1);",
		],
		[
			"use after a multi-line export list",
			"export {\n BoundedFifoMap,\n}; const a = new BoundedFifoMap(1);",
		],
		["default re-export", "export { BoundedFifoMap as default };"],
		["computed dynamic import", "const m = await import(`./${name}.js`);"],
	])("counts a module-scope reference: %s", async (_label, source) => {
		expect(await fixtureRows(source)).not.toEqual([]);
	});

	// A boundary the grammar misread may hold a module-scope statement, so it
	// excludes nothing. Both inputs are the tree's own damage shapes
	// (clients/dispatch/runners/lsp.ts:119, clients/test-runner-client.ts:1261).
	it.each([
		[
			"an ERROR node",
			"class A { m(a: import('./x.js').T[], b: number) { return new BoundedFifoMap(1); } }",
			"clients/fixture.ts:1 BoundedFifoMap",
		],
		[
			"a MISSING node",
			"function f() { let e: import('node:fs').Dirent[];\n return new BoundedFifoMap(1); }",
			"clients/fixture.ts:2 BoundedFifoMap",
		],
	])(
		"counts a function-body reference behind %s",
		async (_label, source, row) => {
			expect(await fixtureRows(source)).toEqual([row]);
		},
	);

	// #5330 F3b: a per-call or per-instance construction is not module state,
	// and the verdict does not depend on member order.
	it.each([
		["function body", "function f() { return new BoundedFifoMap(1); }"],
		["arrow body", "const f = () => new BoundedFifoMap(1);"],
		[
			"function expression body",
			"const f = function () { return createSingleFlight(); };",
		],
		[
			"default parameter",
			"function f(c = new BoundedFifoMap(1)) { return c; }",
		],
		[
			"object method body",
			"const o = { m() { return new PathKeyedMap(1); } };",
		],
		[
			"constructor body",
			"class A { constructor() { this.c = new BoundedFifoMap(1); } }",
		],
		[
			"instance field before a method",
			"class A { private readonly l = createAvailabilityLatch(); m() {} }",
		],
		[
			"instance field after a method",
			"class A { m() {} private readonly l = createAvailabilityLatch(); }",
		],
		[
			"comment and inexact string",
			"// new BoundedFifoMap(1)\nconst t = 'new BoundedFifoMap(2)';",
		],
	])(
		"does not count a per-call or per-instance reference: %s",
		async (_label, source) => {
			expect(await fixtureRows(source)).toEqual([]);
		},
	);

	// The admissions, one node kind or binding form each. A type position or an
	// import binds no value; a declaration or a derivation names a helper and
	// the derived name is tracked instead (the next case).
	it.each([
		["type annotation", "let c: BoundedFifoMap<string, number> | undefined;"],
		["`as` type", "const y = x as PathKeyedMap<number>;"],
		[
			"`typeof` in a type",
			"type Flight = ReturnType<typeof createSingleFlight>;",
		],
		[
			"import specifier",
			"import { BoundedFifoMap } from './bounded-cache.js';",
		],
		["function declaration name", "export function createSingleFlight() {}"],
		["subclass declaration", "class Sub extends BoundedFifoMap {}"],
		["identifier alias", "const Alias = BoundedFifoMap;"],
		[
			"re-export specifier",
			"export { BoundedFifoMap as Cache } from './bounded-cache.js';",
		],
	])("admits a non-use: %s", async (_label, source) => {
		expect(await fixtureRows(source)).toEqual([]);
	});

	// Alias resolution: every form that gives a helper a new name, in its own
	// file or across files, is followed to the module-scope use.
	it.each([
		[
			"a subclass",
			{
				"clients/lru.ts":
					"import { BoundedFifoMap } from './bounded-cache.js';\nexport class Lru extends BoundedFifoMap {}",
				"clients/user.ts":
					"import { Lru } from './lru.js';\nconst c = new Lru(1);",
			},
			["clients/user.ts:2 Lru"],
		],
		[
			// The tree has this order: clients/blocker-freshness.ts sorts before
			// clients/bounded-cache.ts, which declares BoundedLruCache.
			"a subclass declared in a later file",
			{
				"clients/a-user.ts":
					"import { Lru } from './lru.js';\nconst c = new Lru(1);",
				"clients/lru.ts":
					"import { BoundedFifoMap } from './bounded-cache.js';\nexport class Lru extends BoundedFifoMap {}",
			},
			["clients/a-user.ts:2 Lru"],
		],
		[
			"a re-export alias",
			{
				"clients/barrel.ts":
					"export { BoundedFifoMap as Cache } from './bounded-cache.js';",
				"clients/user.ts":
					"import { Cache } from './barrel.js';\nconst c = new Cache(1);",
			},
			["clients/user.ts:2 Cache"],
		],
		[
			"an exported identifier alias",
			{
				"clients/alias.ts":
					"import { PathKeyedMap } from './path-keyed-map.js';\nexport const Keyed = PathKeyedMap;",
				"clients/user.ts":
					"import { Keyed as K } from './alias.js';\nconst c = new K(1);",
			},
			["clients/user.ts:2 K"],
		],
		[
			"a namespace import with a computed member",
			{
				...DEFINITION_STUBS,
				"clients/user.ts":
					"import * as bc from './bounded-cache.js';\nconst c = new bc[name](1);",
			},
			["clients/user.ts:2 bc"],
		],
		[
			"a default import of a helper module",
			{
				...DEFINITION_STUBS,
				"clients/user.ts":
					"import Cache from './bounded-cache.js';\nconst c = new Cache(1);",
			},
			["clients/user.ts:2 Cache"],
		],
		[
			"a namespace import of a star re-export",
			{
				...DEFINITION_STUBS,
				"clients/barrel.ts": "export * from './bounded-cache.js';",
				"clients/user.ts":
					"import * as barrel from './barrel.js';\nconst c = new barrel[name](1);",
			},
			["clients/user.ts:2 barrel"],
		],
		[
			"a namespace re-export",
			{
				...DEFINITION_STUBS,
				"clients/barrel.ts": "export * as caches from './bounded-cache.js';",
				"clients/user.ts":
					"import { caches } from './barrel.js';\nconst c = new caches[name](1);",
			},
			["clients/user.ts:2 caches"],
		],
		[
			"a dynamic import of a helper module",
			{
				...DEFINITION_STUBS,
				"clients/user.ts": "const m = await import('./bounded-cache.js');",
			},
			["clients/user.ts:1 ./bounded-cache.js"],
		],
	])("follows %s to its module-scope use", async (_label, sources, rows) => {
		expect(await censusRows(sources)).toEqual(rows);
	});
});

const READ_GUARD_MAP = {
	families: ["read-guard"],
	map: { "clients/read-guard.ts": ["read-guard"] },
};

const TWO_FAMILY_MAP = {
	families: ["read-guard", "session-lifecycle", "file-locks"],
	map: { "clients/read-guard.ts": ["read-guard", "session-lifecycle"] },
};

const hubMap = (count: number) => {
	const families = ["alpha", "beta", "gamma", "delta", "epsilon"].slice(
		0,
		count,
	);
	return { families, map: { "clients/hub.ts": families } };
};

// A structurally valid PR body with no code citations and no test references,
// so the only error under test is the coverage rule.
const BASE_BODY = [
	"## Why",
	"The coverage rule keeps a model tied to the code it models.",
	"",
	"## Notes for the reviewer",
	"- None.",
	"",
	"## Change outline",
	"- clients/read-guard.ts",
	"",
	"## Summary",
	"Extend the read guard.",
	"",
	"## Proof and checks",
	"The proof sections follow.",
	"",
	"## Tests",
	"Targeted tests pass.",
	"",
	"## Blast radius",
	"clients/read-guard.ts.",
	"",
	"## Class sweep",
	"Defect shape: a mapped runtime file changed without its model. Search: `rg -n read-guard formal`. Verdict: none outside this fixture.",
	"Alignment: none: this fixture touches no family.",
	"",
	"## Fold check",
	"#4711 folded: the same body-lint seam, so the section lands here. Closes #4711.",
	"",
	"## Observability",
	"No new failure path; no record added.",
].join("\n");

const READ_GUARD_DIFF = [
	"diff --git a/clients/read-guard.ts b/clients/read-guard.ts",
	"@@ -1,0 +1,1 @@",
	"+// touched",
].join("\n");

// The runtime post-image must match the diff's added lines (#3906 r3), so a
// synthetic diff supplies its own post-image instead of the real file.
const READ_GUARD_HEAD_FILES = new Map([
	["clients/read-guard.ts", "// touched"],
]);

function compareStrings(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

describe("TLA+ coverage map (#3802)", () => {
	it("names every listed family in at least one map row", () => {
		// Derived from the map, never pinned: a count pin reds every legitimate
		// map edit. The tree-to-map half (every formal/<dir> is listed) is the
		// validateCoverageMap case below, run against the real tree.
		const named = new Set(
			Object.values(map.map ?? {}).flatMap((value) =>
				Array.isArray(value)
					? value
					: typeof value === "object"
						? value.families
						: [],
			),
		);
		// A TLA lane that adds a family adds its map row in the same PR.
		expect((map.families ?? []).filter((family) => !named.has(family))).toEqual(
			[],
		);
	});

	it("matches every glob to a file and every family to a model", () => {
		expect(validateCoverageMap(map, REPO_ROOT)).toEqual([]);
	});

	it("reds a planted map row whose glob matches no file (#5072)", () => {
		// The map's row-without-producer direction, through the validator the
		// case above runs, over the real tree.
		const planted = "clients/5072-gone-module.ts";
		expectPlantedStaleRow({
			baseline: "formal/coverage-map.json",
			rowKey: planted,
			verdict: validateCoverageMap(
				{ ...map, map: { [planted]: "unmodelled" } },
				REPO_ROOT,
			),
		});
	});

	describe("tree-to-map validation", () => {
		let root: string | undefined;
		afterEach(() => {
			if (root) fs.rmSync(root, { recursive: true, force: true });
			root = undefined;
		});

		function fixtureTree() {
			root = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-tla-coverage-tree-"),
			);
			fs.mkdirSync(path.join(root, "clients"));
			fs.writeFileSync(path.join(root, "clients", "a.ts"), "");
			fs.mkdirSync(path.join(root, "formal"));
			// A non-directory entry under formal/ is never a family.
			fs.writeFileSync(path.join(root, "formal", "coverage-map.json"), "{}");
			return root;
		}

		it("errors on a formal/<dir> the map does not list", () => {
			const tree = fixtureTree();
			for (const dir of ["fam-a", "fam-b"]) {
				fs.mkdirSync(path.join(tree, "formal", dir), { recursive: true });
				fs.writeFileSync(path.join(tree, "formal", dir, "Model.cfg"), "");
			}
			const errors = validateCoverageMap(
				{ families: ["fam-a"], map: { "clients/a.ts": ["fam-a"] } },
				tree,
			);
			expect(errors).toEqual([expect.stringContaining("formal/fam-b/")]);
		});

		it("accepts a tree whose every formal/<dir> is listed", () => {
			const tree = fixtureTree();
			fs.mkdirSync(path.join(tree, "formal", "fam-a"), { recursive: true });
			fs.writeFileSync(path.join(tree, "formal", "fam-a", "Model.cfg"), "");
			expect(
				validateCoverageMap(
					{ families: ["fam-a"], map: { "clients/a.ts": ["fam-a"] } },
					tree,
				),
			).toEqual([]);
		});
	});

	it("matches a nested ** glob to files under its directory", () => {
		expect(
			matchGlob(
				"clients/dispatch/runners/**",
				"clients/dispatch/runners/biome-check.ts",
			),
		).toBe(true);
		expect(
			matchGlob("clients/dispatch/runners/**", "clients/dispatch/runners"),
		).toBe(false);
	});

	it("keeps both sides of a rename as changed paths", () => {
		const diff =
			"diff --git a/clients/read-guard.ts b/clients/read-guard-branch.ts";
		expect(parseChangedFiles(diff).sort(compareStrings)).toEqual([
			"clients/read-guard-branch.ts",
			"clients/read-guard.ts",
		]);
	});

	// #5953 R2 (CR2): git quotes a header side that core.quotePath marks — a
	// non-ASCII path prints as "a/caf\303\251.yml" — and the quoted form must
	// decode to the real path, not disappear.
	it("decodes a quoted non-ASCII header side to its path", () => {
		const diff =
			'diff --git "a/.github/workflows/caf\\303\\251-smoke.yml" "b/.github/workflows/caf\\303\\251-smoke.yml"';
		const expected = ".github/workflows/caf\u00e9-smoke.yml";
		expect(parseChangedFiles(diff)).toEqual([expected]);
		expect(parsePostImageFiles(diff)).toEqual([expected]);
	});

	it("decodes a quoted side in a rename and keeps the pre-image side", () => {
		const diff =
			'diff --git a/foo bar.yml "b/.github/workflows/caf\\303\\251-smoke.yml"';
		expect(parseChangedFiles(diff).sort(compareStrings)).toEqual([
			".github/workflows/caf\u00e9-smoke.yml",
			"foo bar.yml",
		]);
		expect(parsePostImageFiles(diff)).toEqual([
			".github/workflows/caf\u00e9-smoke.yml",
		]);
	});

	// #5953 R2 (F2): the post-image parser keeps a modified file and a rename
	// target, and never a deleted file, which has no post-image side.
	it("keeps no post-image for a deleted file", () => {
		const diff =
			"diff --git a/scripts/smoke-tools.mjs b/scripts/smoke-tools.mjs\n" +
			"deleted file mode 100644\n" +
			"--- a/scripts/smoke-tools.mjs\n" +
			"+++ /dev/null";
		expect(parsePostImageFiles(diff)).toEqual([]);
		expect(parseChangedFiles(diff)).toEqual(["scripts/smoke-tools.mjs"]);
	});

	it("keeps only the post-image side of a rename away", () => {
		const diff = "diff --git a/tool-smoke.yml b/tool.yml";
		expect(parsePostImageFiles(diff)).toEqual(["tool.yml"]);
	});
});

describe("TLA+ coverage rule", () => {
	it("errors on a mapped change with no model change and no body line", () => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/read-guard.ts"],
			body: "",
		});
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain("formal/read-guard/");
		expect(result.errors[0]).toContain("TLA+ unaffected: read-guard");
	});

	it("passes when a .cfg under the family changes", () => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/read-guard.ts", "formal/read-guard/Guarded.cfg"],
			body: "",
		});
		expect(result).toEqual({ errors: [], advisories: [] });
	});

	it("passes when the PR body carries the unaffected line", () => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/read-guard.ts"],
			body: "TLA+ unaffected: read-guard — only a local helper moved.",
		});
		expect(result).toEqual({ errors: [], advisories: [] });
	});

	it("does not accept an unaffected line with no reason", () => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/read-guard.ts"],
			body: "TLA+ unaffected: read-guard — ",
		});
		expect(result.errors).toHaveLength(1);
	});

	it("passes a multi-family row when any one family's model moved", () => {
		const result = evaluateTlaCoverage({
			map: TWO_FAMILY_MAP,
			changedFiles: ["clients/read-guard.ts", "formal/read-guard/Guarded.cfg"],
			body: "",
		});
		expect(result).toEqual({ errors: [], advisories: [] });
	});

	it("passes a multi-family row when any one family is declared unaffected", () => {
		const result = evaluateTlaCoverage({
			map: TWO_FAMILY_MAP,
			changedFiles: ["clients/read-guard.ts"],
			body: "TLA+ unaffected: session-lifecycle — only a local helper moved.",
		});
		expect(result).toEqual({ errors: [], advisories: [] });
	});

	it("names every family on an unmet multi-family row in one error", () => {
		const result = evaluateTlaCoverage({
			map: TWO_FAMILY_MAP,
			changedFiles: ["clients/read-guard.ts"],
			body: "",
		});
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain("formal/read-guard/");
		expect(result.errors[0]).toContain("formal/session-lifecycle/");
	});

	it("does not let a model move or declaration for a family off the row satisfy it", () => {
		const result = evaluateTlaCoverage({
			map: TWO_FAMILY_MAP,
			changedFiles: ["clients/read-guard.ts", "formal/file-locks/Locks.cfg"],
			body: "TLA+ unaffected: file-locks — unrelated.",
		});
		expect(result.errors).toHaveLength(1);
	});

	// Recurrence: 4a8f94835 changed clients/instance-reaper.ts (a 4-family row)
	// with no model move and passed, because a row of 4+ families only printed
	// a note (`HUB_FAMILY_THRESHOLD`, deleted by #3878).
	it.each([3, 4, 7])(
		"gates an unmet plain row of %i families as an error, never a note",
		(count) => {
			const result = evaluateTlaCoverage({
				map: hubMap(count),
				changedFiles: ["clients/hub.ts"],
				body: "",
			});
			expect(result.errors).toHaveLength(1);
			expect(result.advisories).toEqual([]);
		},
	);

	it("passes a 5-family row whose model moved or is declared", () => {
		const moved = evaluateTlaCoverage({
			map: hubMap(5),
			changedFiles: ["clients/hub.ts", "formal/gamma/Model.tla"],
			body: "",
		});
		const declared = evaluateTlaCoverage({
			map: hubMap(5),
			changedFiles: ["clients/hub.ts"],
			body: "TLA+ unaffected: delta — a comment moved.",
		});
		expect(moved).toEqual({ errors: [], advisories: [] });
		expect(declared).toEqual({ errors: [], advisories: [] });
	});

	it("reports only the unknown family, not an unmet-row error, for a corrupt row", () => {
		const hub = evaluateTlaCoverage({
			map: {
				families: ["alpha"],
				map: { "clients/hub.ts": hubMap(4).families },
			},
			changedFiles: ["clients/hub.ts"],
			body: "",
		});
		expect(hub.errors).toHaveLength(3);
		expect(hub.errors.join(" ")).toContain("unknown family beta");
		expect(hub.advisories).toEqual([]);
		const pair = evaluateTlaCoverage({
			map: {
				families: ["alpha"],
				map: { "clients/hub.ts": ["alpha", "ghost"] },
			},
			changedFiles: ["clients/hub.ts"],
			body: "",
		});
		expect(pair.errors).toEqual([
			"coverage map row clients/hub.ts names unknown family ghost",
		]);
	});

	it("does not count a non-model file under the family directory", () => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/read-guard.ts", "formal/read-guard/README.md"],
			body: "",
		});
		expect(result.errors).toHaveLength(1);
	});

	it("does not let a family name match another family it prefixes", () => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/read-guard.ts"],
			body: "TLA+ unaffected: read-guard-foo — not this family.",
		});
		expect(result.errors).toHaveLength(1);
	});

	it.each([
		["a backtick fence", "```\nTLA+ unaffected: read-guard — hidden.\n```"],
		["a tilde fence", "~~~\nTLA+ unaffected: read-guard — hidden.\n~~~"],
		[
			"a fence the inner shorter marker does not close",
			"````\n```\nTLA+ unaffected: read-guard — hidden.\n```\n````",
		],
		["an HTML comment", "<!-- TLA+ unaffected: read-guard — hidden. -->"],
		[
			"a multi-line HTML comment",
			"<!--\nTLA+ unaffected: read-guard — hidden.\n-->",
		],
		["an unterminated HTML comment", "<!--\nTLA+ unaffected: read-guard — x"],
	])("does not accept a declaration inside %s", (_label, hidden) => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/read-guard.ts"],
			body: hidden,
		});
		expect(result.errors).toHaveLength(1);
	});

	// Recurrence (#4448 round 3): folding this blanker onto the shared one made
	// the 4-space code-block rule hide a declaration written as a list
	// continuation, which GitHub renders as list text. The fold keeps the rule
	// off here (`indentedCode: false`).
	it("accepts a declaration written as an indented list continuation", () => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/read-guard.ts"],
			body: "- Notes\n\n    TLA+ unaffected: read-guard — only a local helper moved.",
		});
		expect(result).toEqual({ errors: [], advisories: [] });
	});

	it("accepts a declaration that follows a closed fence and comment", () => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/read-guard.ts"],
			body: "```\ncode\n```\n<!-- note -->\n- TLA+ unaffected: read-guard — real reason.",
		});
		expect(result).toEqual({ errors: [], advisories: [] });
	});

	it("reports unmodelled seams as advisories, never errors", () => {
		const result = evaluateTlaCoverage({
			map: { families: [], map: { "clients/lsp-mutation.ts": "unmodelled" } },
			changedFiles: ["clients/lsp-mutation.ts"],
			body: "",
		});
		expect(result.errors).toEqual([]);
		expect(result.advisories).toHaveLength(1);
		expect(result.advisories[0]).toContain("lsp-mutation.ts");
	});

	it("ignores an unmapped changed file", () => {
		const result = evaluateTlaCoverage({
			map: READ_GUARD_MAP,
			changedFiles: ["clients/other.ts"],
			body: "",
		});
		expect(result).toEqual({ errors: [], advisories: [] });
	});
});

beforeEach(() => {
	realGit.calls.length = 0;
});

describe("TLA+ coverage in the PR-body lint (#3802)", () => {
	it("fails a mapped runtime change with no model change and no body line", () => {
		const git = (args: string[]) =>
			args.includes("--name-only")
				? "clients/read-guard.ts\n"
				: READ_GUARD_DIFF;
		const result = lintLocalPrBody(BASE_BODY, REPO_ROOT, git as never, {
			headFiles: READ_GUARD_HEAD_FILES,
		});
		expect(result.valid).toBe(false);
		expect(result.errors.join(" ")).toContain("formal/read-guard/");
		expect(realGit.calls).toEqual([]);
	});

	// #3902: the declarations end the body, under "## Observability". Their
	// family names are not record mentions, so no runtime-tree `git grep` and
	// lex runs for them.
	const DECLARATIONS =
		"TLA+ unaffected: read-guard — only a local helper moved.\nTLA+ unaffected: session-lifecycle — the change does not touch session state.";

	const spyGit = (calls: string[][]) => (args: string[]) => {
		calls.push(args);
		return args.includes("--name-only")
			? "clients/read-guard.ts\n"
			: READ_GUARD_DIFF;
	};

	it("passes the same diff when the body carries the unaffected line", () => {
		const calls: string[][] = [];
		const body = `${BASE_BODY}\n\n${DECLARATIONS}`;
		const result = lintLocalPrBody(body, REPO_ROOT, spyGit(calls) as never, {
			headFiles: READ_GUARD_HEAD_FILES,
		});
		expect(result.valid).toBe(true);
		expect(calls.filter((args) => args[0] === "grep")).toEqual([]);
		expect(realGit.calls).toEqual([]);
	});

	it("still harvests a real record named in the same section", () => {
		const calls: string[][] = [];
		const body = `${BASE_BODY}\n\nSee \`tool-cwd-resolution\`.\n${DECLARATIONS}`;
		lintLocalPrBody(body, REPO_ROOT, spyGit(calls) as never, {
			headFiles: READ_GUARD_HEAD_FILES,
		});
		const grep = calls.find((args) => args[0] === "grep") ?? [];
		expect(grep).toContain("tool-cwd-resolution");
		expect(grep).not.toContain("read-guard");
		expect(grep).not.toContain("session-lifecycle");
		expect(realGit.calls).toEqual([]);
	});
});

describe("withoutDeclaredFamilies (#3902)", () => {
	const FAMILIES = ["read-guard", "session-lifecycle"];

	it("drops the family token of a declaration and keeps its reason", () => {
		expect(
			withoutDeclaredFamilies(
				"- **TLA+ unaffected: read-guard — emits `tool-cwd-resolution`.",
				FAMILIES,
			),
		).toBe("- **TLA+ unaffected:  — emits `tool-cwd-resolution`.");
		expect(
			withoutDeclaredFamilies(
				"TLA+ unaffected: read-guard — a.\nSee read-guard and `kind-one`.",
				FAMILIES,
			),
		).toBe("TLA+ unaffected:  — a.\nSee read-guard and `kind-one`.");
	});

	// F1 (#3902 review, round 1): only a known family is a declared slot. A
	// malformed declaration, or a token that merely starts with a family name,
	// keeps its token so the #4597 read-back still sees it.
	it("keeps the token of a declaration that names no known family", () => {
		expect(
			withoutDeclaredFamilies("TLA+ unaffected: probe-kind-3902", FAMILIES),
		).toBe("TLA+ unaffected: probe-kind-3902");
		expect(
			withoutDeclaredFamilies("TLA+ unaffected: read-guard-foo — a.", FAMILIES),
		).toBe("TLA+ unaffected: read-guard-foo — a.");
	});
});

describe("lintTlaCoverage seam (#3802)", () => {
	// Recurrence: the Mutation diff of #3864 showed the empty-diff guard, the
	// map-unavailable error and the local advisory print survived neutering --
	// no test reached them, so a missing map or a dropped note passed silently.
	const missingRoot = path.join(os.tmpdir(), "pi-lens-tla-no-map-root");

	it("returns nothing for an empty diff, even with an unreadable map", () => {
		expect(lintTlaCoverage("", { diff: "", cwd: missingRoot })).toEqual({
			errors: [],
			advisories: [],
		});
		expect(lintTlaCoverage()).toEqual({ errors: [], advisories: [] });
	});

	it("reports an unreadable map as one lint error, never a pass", () => {
		expect(
			lintTlaCoverage("", { diff: READ_GUARD_DIFF, cwd: missingRoot }),
		).toEqual({
			errors: [
				expect.stringMatching(
					/^TLA\+ coverage map unavailable: cannot read formal\/coverage-map\.json: /,
				),
			],
			advisories: [],
		});
	});

	it("prints an unplaceable anchored file's note through the local lint", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const git = (args: string[]) =>
				args.includes("--name-only")
					? "clients/lsp/client.ts\n"
					: [
							"diff --git a/clients/lsp/client.ts b/clients/lsp/client.ts",
							"@@ -1,0 +1,1 @@",
							"+// touched",
						].join("\n");
			lintLocalPrBody(BASE_BODY, REPO_ROOT, git as never);
			expect(warn.mock.calls.flat().join("\n")).toContain(
				"TLA+ note: clients/lsp/client.ts could not be placed",
			);
			expect(realGit.calls).toEqual([]);
		} finally {
			warn.mockRestore();
		}
	});
});

// #3906 AC2: the #3799 delivery decision in clients/dispatch/dispatcher.ts is a
// lifecycle/delivery seam the seam record rule gates. #4484 modelled the
// file's delta split (formal/blocker-pending), so the row now names that
// family and gates on the TLA axis; the coverage notice stays unmodelled and
// its note says so. The #3799 corpus that exercises the refusal is in
// tests/scripts/check-pr-body.test.ts.
describe("dispatcher seam row (#3906 AC2, #4484)", () => {
	it("maps clients/dispatch/dispatcher.ts to blocker-pending and names the unmodelled coverage notice", () => {
		expect(map.map?.["clients/dispatch/dispatcher.ts"]).toEqual([
			"blocker-pending",
		]);
		const reason = map.notes?.["clients/dispatch/dispatcher.ts"];
		expect(typeof reason).toBe("string");
		expect(reason).toContain("filterDelta");
		expect(reason).toContain("buildCoverageNotice");
		expect(reason).toMatch(/no formal family|unmodelled/i);
	});

	it("removes dispatch/dispatcher from the unlisted note but keeps its siblings", () => {
		const unlisted = String(map.notes?.unlisted ?? "");
		expect(unlisted).not.toContain("dispatch/dispatcher");
		expect(unlisted).toContain("dispatch/types");
		expect(unlisted).toContain("dispatch/utils/format-utils");
	});

	// Recurrence: #4484. The delta split decided what a blocker record keeps,
	// and no model saw it; a dispatcher change that moves the split must now
	// touch the family or say why it is unaffected.
	it("gates a dispatcher change on the blocker-pending family", () => {
		const bare = evaluateTlaCoverage({
			map,
			changedFiles: ["clients/dispatch/dispatcher.ts"],
			body: "",
		});
		expect(bare.errors).toHaveLength(1);
		expect(bare.errors[0]).toContain("TLA+ unaffected: blocker-pending");
		const withModel = evaluateTlaCoverage({
			map,
			changedFiles: [
				"clients/dispatch/dispatcher.ts",
				"formal/blocker-pending/ClearOnCurrent.cfg",
			],
			body: "",
		});
		expect(withModel.errors).toEqual([]);
	});
});

// #3803 F4 / #3878: an anchored row is judged by comparing the pre- and
// post-image ASTs the diff names (oxc-parser), never by line placement. A
// short list of shapes passes; every other change gates (the principles'
// "Gates fail closed").
const INDEX_SOURCE = fs.readFileSync(path.join(REPO_ROOT, "index.ts"), "utf8");
type AnchoredRow = { families: string[]; anchors: Record<string, string[]> };
const anchoredRow = (glob: string) => map.map?.[glob] as AnchoredRow;
const INDEX_ROW = anchoredRow("index.ts");
const INDEX_HOOKS = findAnchorNames(INDEX_SOURCE, "index.ts")?.hooks ?? [];
const HOOKS = Object.keys(INDEX_ROW.anchors).filter((name) =>
	INDEX_HOOKS.includes(name),
);

// The families one lint error names, sorted.
const familiesOf = (error: string) =>
	[...error.matchAll(/formal\/([a-z0-9-]+)\//g)]
		.map((match) => match[1])
		.sort();

// A U0 diff that inserts `statement` after the first line at or after each
// marker line that closes a parameter list and opens a body (`) {`, `) => {`,
// `): T {`), with the images the lint reads in place of the
// blobs. The markers are source text, never the reader under test (#3878
// B10: a plant placed by the gate's own ranges hides a swapped label).
function plantAfter(
	file: string,
	source: string,
	markers: Array<string | RegExp>,
	statement = "void 0;",
) {
	const lines = source.split("\n");
	const opens = markers
		.map((marker) => {
			const at = lines.findIndex((text) =>
				typeof marker === "string" ? text.includes(marker) : marker.test(text),
			);
			if (at < 0) throw new Error(`no line matches ${String(marker)}`);
			let open = at;
			while (
				open < lines.length &&
				!/\)(\s*:.*)?\s*(=>)?\s*\{\s*$/.test(lines[open])
			)
				open += 1;
			return open;
		})
		.sort((a, b) => a - b);
	const post = [...lines];
	const hunks: string[] = [];
	opens.forEach((open, index) => {
		post.splice(open + 1 + index, 0, statement);
		hunks.push(`@@ -${open + 1},0 +${open + 2 + index} @@`, `+${statement}`);
	});
	return {
		diff: [
			`diff --git a/${file} b/${file}`,
			"index 1111111..2222222 100644",
			...hunks,
		].join("\n"),
		headFiles: new Map([[file, post.join("\n")]]),
		baseFiles: new Map([[file, source]]),
	};
}

function lintAt(
	file: string,
	source: string,
	markers: Array<string | RegExp>,
	body = "",
) {
	return lintTlaCoverage(body, plantAfter(file, source, markers));
}

// The source marker of a hook's handler: the declaration of the handler its
// registration passes by name (`onTurnEnd`), else the registration itself.
function hookMarker(hook: string) {
	const lines = INDEX_SOURCE.split("\n");
	const at = lines.findIndex(
		(text, index) =>
			!/^\s*(\/\/|\*)/.test(text) &&
			(text.includes(`.on("${hook}"`) ||
				text.includes(`.on?.("${hook}"`) ||
				(text.trim() === `"${hook}",` &&
					/\.on\??\.?\($/.test(lines[index - 1]))),
	);
	if (at < 0) throw new Error(`no registration of ${hook}`);
	const named = /\b(on[A-Z]\w*)\b/.exec(lines.slice(at, at + 3).join("\n"));
	return named ? `const ${named[1]} = ` : lines[at];
}

// The lint over a one-line rewrite of the only line holding `from`.
function lintRewrite(file: string, source: string, from: string, to: string) {
	const lines = source.split("\n");
	expect(lines.filter((text) => text.includes(from))).toHaveLength(1);
	const at = lines.findIndex((text) => text.includes(from));
	const post = [...lines];
	post[at] = lines[at].replace(from, to);
	return lintTlaCoverage("", {
		diff: [
			`diff --git a/${file} b/${file}`,
			"index 1111111..2222222 100644",
			`@@ -${at + 1} +${at + 1} @@`,
			`-${lines[at]}`,
			`+${post[at]}`,
		].join("\n"),
		headFiles: new Map([[file, post.join("\n")]]),
		baseFiles: new Map([[file, source]]),
	});
}

// A handler with an expression body has no statement slot; its plant
// rewrites the expression instead.
const EXPRESSION_HANDLERS: Record<string, [string, string]> = {
	context_with_system: [
		'injectIntoRequest(event, ctx, "context_with_system")',
		'injectIntoRequest(event, ctx as never, "context_with_system")',
	],
};

describe("symbol anchors on index.ts (#3878)", () => {
	// Recurrence: a hook list kept both in the map keys and in a regex drifted
	// (agent_end was in neither), and an anchor key the file never registers
	// would never fire. The registered hooks are read from the file's AST.
	it("finds every anchored hook among the registered hooks", () => {
		// `message_end` (an optional call, `(pi as any).on?.(…)`) and
		// `resources_discover` are registered and no family models them.
		expect([...INDEX_HOOKS].sort()).toEqual(
			[...HOOKS, "message_end", "resources_discover"].sort(),
		);
		expect(HOOKS).toHaveLength(13);
	});

	// A registration that passes its handler by name (`wrapSessionEventHandler(
	// "turn_end", onTurnEnd, …)`) owns that handler's declaration too; the first
	// AST version saw only the call and passed an edit inside `onTurnEnd`.
	it("places the named handler of a registration inside its hook", () => {
		const result = lintAt("index.ts", INDEX_SOURCE, ["const onTurnEnd = "]);
		expect(result.errors).toHaveLength(1);
		expect(familiesOf(result.errors[0])).toEqual(
			[...INDEX_ROW.anchors.turn_end].sort(),
		);
	});

	it.each(HOOKS)("gates an edit inside %s on that hook's families", (hook) => {
		const rewrite = EXPRESSION_HANDLERS[hook];
		const result = rewrite
			? lintRewrite("index.ts", INDEX_SOURCE, ...rewrite)
			: lintAt("index.ts", INDEX_SOURCE, [hookMarker(hook)]);
		expect(result.errors).toHaveLength(1);
		expect(familiesOf(result.errors[0])).toEqual(
			[...INDEX_ROW.anchors[hook]].sort(),
		);
		expect(result.advisories).toEqual([]);
	});

	it("restores format-drain on index.ts through the agent_end anchor", () => {
		// Recurrence: the first anchor table dropped format-drain's index.ts link
		// (the old 7-family row named it) and had no agent_end anchor.
		expect(INDEX_ROW.anchors.agent_end).toContain("format-drain");
		const result = lintAt(
			"index.ts",
			INDEX_SOURCE,
			[hookMarker("agent_end")],
			"TLA+ unaffected: format-drain — the drain order is unchanged.",
		);
		expect(result).toEqual({ errors: [], advisories: [] });
	});

	it("passes an edit to a helper no anchor names, with no note", () => {
		expect(
			lintAt("index.ts", INDEX_SOURCE, ["function cleanStaleTsBuildInfo("]),
		).toEqual({ errors: [], advisories: [] });
	});

	// Recurrence (#3878 review A14, F2): activation setup registers the hooks,
	// so a statement added there, or a registration on another receiver
	// (`hostPi.on`), gates the whole row instead of passing as a helper edit.
	it("gates the whole row for an edit to activation setup or an import", () => {
		const activation = lintAt("index.ts", INDEX_SOURCE, [
			"function activateExtension(",
		]);
		const hostPi = lintTlaCoverage(
			"",
			plantAfter(
				"index.ts",
				INDEX_SOURCE,
				["function activateExtension("],
				'hostPi.on("turn_end", async () => {});',
			),
		);
		expect(familiesOf(activation.errors[0])).toEqual(
			[...INDEX_ROW.families].sort(),
		);
		expect(hostPi.errors).toEqual(activation.errors);
		const lines = INDEX_SOURCE.split("\n");
		const importLine =
			lines.findIndex((line) => line.startsWith("import ")) + 1;
		const post = [...lines];
		post.splice(importLine, 0, 'import "./index-side-effect.js";');
		const result = lintTlaCoverage("", {
			diff: [
				"diff --git a/index.ts b/index.ts",
				"index 1111111..2222222 100644",
				`@@ -${importLine},0 +${importLine + 1} @@`,
				'+import "./index-side-effect.js";',
			].join("\n"),
			headFiles: new Map([["index.ts", post.join("\n")]]),
			baseFiles: new Map([["index.ts", INDEX_SOURCE]]),
		});
		expect(familiesOf(result.errors[0])).toEqual(
			[...INDEX_ROW.families].sort(),
		);
	});

	it("gates a diff that fires two hooks on the union of their families", () => {
		// Recurrence: a fired anchored row must never fall into the 4+ family hub
		// note; session_start + turn_end reach 5 families and still gate.
		const result = lintAt("index.ts", INDEX_SOURCE, [
			hookMarker("session_start"),
			hookMarker("turn_end"),
		]);
		expect(result.advisories).toEqual([]);
		expect(result.errors).toHaveLength(1);
		expect(familiesOf(result.errors[0])).toEqual(
			[
				...new Set([
					...INDEX_ROW.anchors.session_start,
					...INDEX_ROW.anchors.turn_end,
				]),
			].sort(),
		);
	});

	it("gates a real turn_end handler diff end to end, and a declaration clears it", () => {
		const fixture = (name: string) =>
			fs.readFileSync(
				path.join(REPO_ROOT, "tests/fixtures/tla-hook-anchors", name),
				"utf8",
			);
		const diff = fixture("index-ts-2e4848dd5.diff");
		const images = {
			headFiles: new Map([["index.ts", fixture("index-ts-2e4848dd5.txt")]]),
			baseFiles: new Map([
				["index.ts", fixture("index-ts-2e4848dd5-base.txt")],
			]),
		};
		const result = lintTlaCoverage("", { diff, ...images });
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain("formal/late-aux-drain/");
		expect(result.errors[0]).not.toContain("formal/session-registry/");
		expect(
			lintTlaCoverage(
				"TLA+ unaffected: late-aux-drain — the cadence is paced per session turn.",
				{ diff, ...images },
			).errors,
		).toEqual([]);
	});
});

describe("symbol anchors on hub rows (#3878)", () => {
	// Recurrence: 4a8f94835 changed clients/instance-reaper.ts (4 families) with
	// no model move and passed, and #5570/#5568 changed rows of 4+ families
	// while only a note printed. A hub row now gates on the symbol a change
	// lands in; a change inside an unanchored function passes without a note.
	const reaper = fs.readFileSync(
		path.join(REPO_ROOT, "clients/instance-reaper.ts"),
		"utf8",
	);
	const REAPER = "clients/instance-reaper.ts";

	it("gates an edit inside an instance-reaper family symbol as an error", () => {
		expect(anchoredRow(REAPER).anchors.sweepOrphans).toEqual([
			"instance-reaper",
		]);
		const result = lintAt(REAPER, reaper, [/function sweepOrphans\(/]);
		expect(result.errors).toEqual([
			expect.stringContaining("formal/instance-reaper/"),
		]);
		expect(familiesOf(result.errors[0])).toEqual(["instance-reaper"]);
		expect(result.advisories).toEqual([]);
	});

	it("gates the real 4a8f94835 diff as an error, and a declaration clears it", () => {
		const fixture = (name: string) =>
			fs.readFileSync(
				path.join(REPO_ROOT, "tests/fixtures/tla-hook-anchors", name),
				"utf8",
			);
		const options = {
			diff: fixture("instance-reaper-4a8f94835.diff"),
			headFiles: new Map([[REAPER, fixture("instance-reaper-4a8f94835.txt")]]),
			baseFiles: new Map([
				[REAPER, fixture("instance-reaper-4a8f94835-base.txt")],
			]),
		};
		expect(lintTlaCoverage("", options)).toEqual({
			errors: [expect.stringContaining("formal/instance-reaper/")],
			advisories: [],
		});
		expect(
			lintTlaCoverage(
				"TLA+ unaffected: instance-reaper — the lock release order only moves the completion callback.",
				options,
			),
		).toEqual({ errors: [], advisories: [] });
	});

	it("passes an edit to an instance-reaper symbol no family anchors", () => {
		expect(anchoredRow(REAPER).anchors.logBackstopOutcome).toBeUndefined();
		expect(lintAt(REAPER, reaper, [/^function logBackstopOutcome\(/])).toEqual({
			errors: [],
			advisories: [],
		});
	});

	// Recurrence (#3878 B1, B2): exporting an existing local passed, because
	// the old placement compared symbol names, not what the module exports.
	it("gates the whole row for exporting an existing local", () => {
		const families = [...anchoredRow(REAPER).families].sort();
		const exported = reaper.replace(
			"\nfunction logBackstopOutcome(",
			"\nexport function logBackstopOutcome(",
		);
		const listed = `${reaper}export { logBackstopOutcome };\n`;
		for (const post of [exported, listed]) {
			expect(post).not.toBe(reaper);
			const pre = reaper.split("\n");
			const now = post.split("\n");
			const line = now.findIndex((text, index) => text !== pre[index]);
			const diff = [
				`diff --git a/${REAPER} b/${REAPER}`,
				"index 1111111..2222222 100644",
				post === exported
					? `@@ -${line + 1} +${line + 1} @@`
					: `@@ -${line},0 +${line + 1} @@`,
				...(post === exported ? [`-${pre[line]}`] : []),
				`+${now[line]}`,
			].join("\n");
			const result = lintTlaCoverage("", {
				diff,
				headFiles: new Map([[REAPER, post]]),
				baseFiles: new Map([[REAPER, reaper]]),
			});
			expect(familiesOf(result.errors[0] ?? "")).toEqual(families);
		}
	});

	// Recurrence (#3878 B4): turn-end-late-scan models `joinedEarlierScan`
	// (`JoinedScanStale`) and the park, and the runtime-turn row named neither.
	it("gates a late-scan edit in runtime-turn on turn-end-late-scan", () => {
		const file = "clients/runtime-turn.ts";
		const source = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
		for (const marker of [
			/^function joinedEarlierScan\(/,
			/^function parkLateDeadCodeScan\(/,
		]) {
			const result = lintAt(file, source, [marker]);
			expect(familiesOf(result.errors[0] ?? "")).toEqual([
				"turn-end-late-scan",
			]);
		}
	});

	it("anchors every row of 4 or more families", () => {
		const plain = Object.entries(map.map ?? {})
			.filter(([, value]) => Array.isArray(value) && value.length >= 4)
			.map(([glob]) => glob);
		expect(plain).toEqual([]);
	});
});

// The admission rule of `anchorsForFileChange`, one row per shape. Every row
// names the shape it admits or the escape it closes (#3878 round 2: F1 a new
// local with load-time code or a static block, F2 another receiver or a new
// hook, B3 comment delimiters around code, B1/B2 exporting an existing
// local).
describe("anchorsForFileChange admission (#3878)", () => {
	const ANCHORS = [
		"modelled",
		"Owner.step",
		"Holder",
		"turn_end",
		"session_start",
		"Boxed",
	];
	const BASE = [
		'import { x } from "./x";',
		'import type { T } from "./t";',
		"const LIMIT = 1;",
		"export function modelled() {",
		"\tconst step = () => LIMIT;",
		"\treturn step();",
		"}",
		"function helper() {",
		"\treturn 2;",
		"}",
		"export class Owner {",
		"\tstep() {",
		"\t\treturn 3;",
		"\t}",
		"\tother() {",
		"\t\treturn 4;",
		"\t}",
		"}",
		"class Holder {",
		"\tinner() {",
		"\t\treturn 5;",
		"\t}",
		"}",
		"export type Shape = { a: number };",
		"function activate(pi: any) {",
		"\tconst onTurnEnd = async () => {",
		"\t\treturn 6;",
		"\t};",
		'\tpi.on("turn_end", onTurnEnd);',
		'\tpi.on("session_start", async () => {',
		"\t\treturn 7;",
		"\t});",
		"\treturn 8;",
		"}",
		"export default function (pi: any) {",
		"\treturn activate(pi);",
		"}",
		"const Boxed = class {",
		"\trun() {",
		"\t\treturn 10;",
		"\t}",
		"};",
		"",
	].join("\n");

	// The `--unified=0` view of `pre` to `post`: a longest-common-subsequence
	// line diff, so the images carry the lines the gate checks.
	function judge(post: string, pre = BASE) {
		const a = pre.split("\n");
		const b = post.split("\n");
		const lcs = Array.from({ length: a.length + 1 }, () =>
			new Array<number>(b.length + 1).fill(0),
		);
		for (let i = a.length - 1; i >= 0; i -= 1)
			for (let j = b.length - 1; j >= 0; j -= 1)
				lcs[i][j] =
					a[i] === b[j]
						? lcs[i + 1][j + 1] + 1
						: Math.max(lcs[i + 1][j], lcs[i][j + 1]);
		const added = new Map<number, string>();
		const removed: string[] = [];
		const removedLines: number[] = [];
		let i = 0;
		let j = 0;
		while (i < a.length || j < b.length) {
			if (i < a.length && j < b.length && a[i] === b[j]) {
				i += 1;
				j += 1;
			} else if (
				j < b.length &&
				(i >= a.length || lcs[i][j + 1] >= lcs[i + 1][j])
			) {
				added.set(j + 1, b[j]);
				j += 1;
			} else {
				removed.push(a[i]);
				removedLines.push(i + 1);
				i += 1;
			}
		}
		return anchorsForFileChange({
			path: "fixture.ts",
			anchorNames: ANCHORS,
			pre,
			post,
			added,
			removed,
			removedLines,
		});
	}
	const swap = (from: string, to: string) => {
		expect(BASE).toContain(from);
		return BASE.replace(from, to);
	};

	it.each([
		// Admitted: the program is unchanged.
		[
			"a comment line in a family symbol",
			swap("\treturn step();", "\t// note\n\treturn step();"),
		],
		[
			"whitespace in a family symbol",
			swap("\treturn step();", "\treturn  step();"),
		],
		["a type alias", swap("{ a: number }", "{ b: number }")],
		[
			"a local interface",
			swap(
				"const LIMIT = 1;",
				"interface Local {\n\ta: number;\n}\nconst LIMIT = 1;",
			),
		],
		["a type-only import", swap("import type { T }", "import type { T, U }")],
		[
			"a declare statement",
			swap("const LIMIT = 1;", "declare const G: number;\nconst LIMIT = 1;"),
		],
		// Admitted: inside an existing unanchored function that registers nothing.
		["an unanchored helper's body", swap("\treturn 2;", "\treturn 9;")],
		[
			"an unanchored helper's parameters",
			swap("function helper() {", "function helper(n = 1) {"),
		],
		["a member of an unanchored class", swap("\t\treturn 4;", "\t\treturn 9;")],
		[
			"a new function nested in an unanchored helper",
			swap("\treturn 2;", "\tconst inner = () => 2;\n\treturn inner();"),
		],
		[
			"the unanchored default export",
			swap("\treturn activate(pi);", "\treturn activate(pi as any);"),
		],
	])("fires nothing for %s", (_label, post) => {
		expect(judge(post)).toEqual([]);
	});

	it.each([
		[
			"a top-level family function",
			swap("\treturn step();", "\treturn step() + 1;"),
			["modelled"],
		],
		[
			"a function nested in a family function",
			swap("() => LIMIT", "() => LIMIT + 1"),
			["modelled"],
		],
		[
			"a listed class member",
			swap("\t\treturn 3;", "\t\treturn 9;"),
			["Owner.step"],
		],
		[
			"a member of a listed class",
			swap("\t\treturn 5;", "\t\treturn 9;"),
			["Holder"],
		],
		[
			"a handler passed by name",
			swap("\t\treturn 6;", "\t\treturn 9;"),
			["turn_end"],
		],
		[
			"an inline handler",
			swap("\t\treturn 7;", "\t\treturn 9;"),
			["session_start"],
		],
		[
			"a method of a listed class expression",
			swap("\t\treturn 10;", "\t\treturn 9;"),
			["Boxed"],
		],
		// B3: comment delimiters on their own lines disable the code between.
		[
			"code wrapped in added block-comment lines",
			swap("\treturn step();", "\t/*\n\treturn step();\n\t*/"),
			["modelled"],
		],
	])("fires the anchor of %s", (_label, post, expected) => {
		expect(judge(post as string)).toEqual(expected);
	});

	// B6: a declaration that shadows a handler's name took the handler's range
	// in the line placement and the real handler's edit fired nothing.
	it("fires a handler's hook beside a declaration that shadows its name", () => {
		const shadowed = swap(
			"\treturn 2;",
			"\tconst onTurnEnd = 0;\n\treturn onTurnEnd;",
		);
		expect(
			judge(shadowed.replace("\t\treturn 6;", "\t\treturn 9;"), shadowed),
		).toEqual(["turn_end"]);
	});

	it.each([
		// F1: load-time code in a new local, or a static block.
		[
			"a new local bound to a call",
			swap(
				"const LIMIT = 1;",
				"const LIMIT = 1;\nconst tick = setInterval(() => modelled(), 1000);",
			),
		],
		[
			"a new class with a static block",
			swap(
				"const LIMIT = 1;",
				"const LIMIT = 1;\nclass Boot { static { modelled(); } }",
			),
		],
		[
			"an existing binding's initializer",
			swap("const LIMIT = 1;", "const LIMIT = 2;"),
		],
		[
			"a bare top-level statement",
			swap("const LIMIT = 1;", 'const LIMIT = 1;\nconsole.log("side effect");'),
		],
		// F2: a new hook, another receiver, and setup outside every handler.
		[
			"a new hook registration",
			swap("\treturn 8;", '\tpi.on("session_compact", () => {});\n\treturn 8;'),
		],
		// A helper that registered nothing before: the registration itself is
		// the change, whatever the receiver or spelling.
		[
			"a registration on another receiver",
			swap(
				"\treturn 2;",
				'\thost.on("turn_end", async () => {});\n\treturn 2;',
			),
		],
		[
			"a computed registration",
			swap("\treturn 2;", '\thost["on"]("turn_end", () => {});\n\treturn 2;'),
		],
		[
			"an aliased registration",
			swap(
				"\treturn 2;",
				'\tconst on = host.on.bind(host);\n\ton("turn_end", () => {});\n\treturn 2;',
			),
		],
		[
			"setup code in the registering function",
			swap("\treturn 8;", "\treturn 9;"),
		],
		// B1, B2: exporting an existing local.
		[
			"an export added to a local function",
			swap("function helper() {", "export function helper() {"),
		],
		["a local export list", `${BASE}export { helper };\n`],
		[
			"a value import",
			swap('import { x } from "./x";', 'import { x, y } from "./x";'),
		],
		[
			"a new local function",
			swap(
				"const LIMIT = 1;",
				"const LIMIT = 1;\nfunction added() {\n\treturn 8;\n}",
			),
		],
		[
			"a new method on an unanchored class",
			swap("\tother() {", "\tadded() {}\n\tother() {"),
		],
		[
			"a renamed local function",
			swap("function helper() {", "function helper2() {"),
		],
	])("gates the whole row for %s", (_label, post) => {
		expect(judge(post)).toEqual(["*"]);
	});

	it("cannot place a change whose image is unreadable, drifted or unparseable", () => {
		const base = {
			path: "fixture.ts",
			anchorNames: ANCHORS,
			added: new Map([[6, "\treturn 7;"]]),
			removed: ["\treturn step();"],
			removedLines: [6],
		};
		const post = BASE.replace("\treturn step();", "\treturn 7;");
		expect(anchorsForFileChange({ ...base, pre: null, post })).toBeNull();
		expect(anchorsForFileChange({ ...base, pre: BASE, post: null })).toBeNull();
		expect(anchorsForFileChange({ ...base, pre: BASE, post: BASE })).toBeNull();
		expect(
			anchorsForFileChange({
				...base,
				pre: BASE.replace("\treturn step();", "\treturn 0;"),
				post,
			}),
		).toBeNull();
		expect(
			anchorsForFileChange({ ...base, pre: "function (", post }),
		).toBeNull();
		expect(anchorsForFileChange({ ...base, pre: BASE, post })).toEqual([
			"modelled",
		]);
	});
});

describe("anchored rows through the PR-body lint (#3878)", () => {
	it("notes and gates an anchored file the lint cannot place", () => {
		// No `index` line: the diff names no pre-image blob to read.
		const diff = [
			"diff --git a/index.ts b/index.ts",
			"@@ -1 +1 @@",
			"-// old",
			"+// new",
		].join("\n");
		const result = lintTlaCoverage("", {
			diff,
			headFiles: new Map([["index.ts", INDEX_SOURCE]]),
		});
		expect(result.advisories).toEqual([
			expect.stringContaining("TLA+ note: index.ts could not be placed"),
		]);
		expect(result.errors).toHaveLength(1);
		for (const family of INDEX_ROW.families)
			expect(result.errors[0]).toContain(`formal/${family}/`);
	});

	it("gates the whole row for a rename or a deletion of an anchored file", () => {
		const renamed = [
			"diff --git a/index.ts b/entry.ts",
			"similarity index 100%",
			"rename from index.ts",
			"rename to entry.ts",
		].join("\n");
		const deleted = [
			"diff --git a/index.ts b/index.ts",
			"deleted file mode 100644",
			"index 1111111..0000000",
			"--- a/index.ts",
			"+++ /dev/null",
		].join("\n");
		for (const diff of [renamed, deleted]) {
			const result = lintTlaCoverage("", { diff });
			expect(result.errors, diff).toHaveLength(1);
			expect(result.errors[0]).toContain("formal/session-registry/");
		}
	});

	// Recurrence (#3878 B8): an executable-bit change has no `index` line and
	// no hunk, so no image was read and the whole row gated with a misleading
	// note. The content is unchanged; a content change beside it still gates.
	it("passes a mode-only change of an anchored file", () => {
		const modeOnly = [
			"diff --git a/index.ts b/index.ts",
			"old mode 100644",
			"new mode 100755",
		].join("\n");
		expect(lintTlaCoverage("", { diff: modeOnly })).toEqual({
			errors: [],
			advisories: [],
		});
		const noGit = (() => {
			throw new Error("git is not available in this test");
		}) as never;
		const withContent = [
			modeOnly,
			"index 1111111..2222222",
			"@@ -1 +1 @@",
			"-const a = 1;",
			"+const a = 2;",
		].join("\n");
		expect(
			lintTlaCoverage("", {
				diff: withContent,
				headFiles: new Map([["index.ts", "const a = 2;\n"]]),
				baseFiles: new Map([["index.ts", "const a = 1;\n"]]),
			}).errors,
		).toHaveLength(1);
		// No hunk is not enough: a binary change names new blobs, and a bare
		// header names no mode change.
		for (const diff of [
			`${modeOnly}\nindex 1111111..2222222\nBinary files a/index.ts and b/index.ts differ`,
			"diff --git a/index.ts b/index.ts",
		])
			expect(
				lintTlaCoverage("", { diff, git: noGit }).errors,
				diff,
			).toHaveLength(1);
	});

	// Recurrence (#3878 F4): with oxc-parser missing, the note blamed the
	// images, so a reader chased a drifted diff instead of the install.
	it("names a parser that did not load in the note", async () => {
		const resolve = createRequire(
			path.join(REPO_ROOT, "scripts/lib/tla-coverage.mjs"),
		).resolve("oxc-parser");
		const loader = Module as unknown as {
			_cache: Record<string, unknown>;
			_resolveFilename: (request: string, ...rest: unknown[]) => string;
		};
		const cached = loader._cache[resolve];
		const original = loader._resolveFilename;
		delete loader._cache[resolve];
		loader._resolveFilename = function (request, ...rest) {
			if (request === "oxc-parser")
				throw new Error("Cannot find module 'oxc-parser'\nRequire stack: -");
			return original.call(this, request, ...rest);
		};
		try {
			vi.resetModules();
			const fresh = await import("../../scripts/check-pr-body.mjs");
			const result = fresh.lintTlaCoverage(
				"",
				plantAfter("index.ts", INDEX_SOURCE, [
					"function cleanStaleTsBuildInfo(",
				]),
			);
			expect(result.advisories).toEqual([
				"TLA+ note: index.ts could not be placed: oxc-parser did not load (Cannot find module 'oxc-parser'), so every family on its row counts as changed.",
			]);
			expect(familiesOf(result.errors[0] ?? "")).toEqual(
				[...INDEX_ROW.families].sort(),
			);
		} finally {
			loader._resolveFilename = original;
			loader._cache[resolve] = cached;
			vi.resetModules();
		}
	});

	// Recurrence (#3878 B9): the scaffold places no change, yet it credited a
	// model move in any row family, while the lint gates the family the change
	// fires (an idle-reset edit with a cascade-delivery .cfg moved).
	it("never reads an unplaced anchored row as satisfied", () => {
		const verdicts = classifyTlaCoverage({
			map,
			changedFiles: [
				"clients/runtime-turn.ts",
				"formal/cascade-delivery/AsBuilt.cfg",
			],
		});
		expect(verdicts.map((verdict) => verdict.kind)).toEqual(["unplaced"]);
	});

	it("still parses and classifies every row of the pre-#3878 map", () => {
		const old = JSON.parse(
			fs.readFileSync(
				path.join(
					REPO_ROOT,
					"tests/fixtures/tla-hook-anchors/coverage-map-pre-3878.json",
				),
				"utf8",
			),
		) as typeof map;
		const verdicts = classifyTlaCoverage({
			map: old,
			changedFiles: Object.keys(old.map ?? {}),
			changedAnchors: ["index.ts#turn_end"],
		});
		expect(verdicts.length).toBe(Object.keys(old.map ?? {}).length);
		expect(
			verdicts.filter(
				(verdict) =>
					verdict.kind === "malformed" || verdict.kind === "unknown-family",
			),
		).toEqual([]);
		expect(
			verdicts.find((verdict) => verdict.glob === "index.ts")?.families,
		).toEqual(["session-lifecycle", "late-aux-drain", "dispatch-pipeline"]);
	});
});

describe("validateCoverageMap anchors (#3878 F11)", () => {
	let root: string | undefined;
	afterEach(() => {
		if (root) fs.rmSync(root, { recursive: true, force: true });
		root = undefined;
	});

	function anchoredTree(
		source = 'pi.on("turn_end", wrap(handler));\nexport class Box {\n\trun() {}\n}\nfunction helper() {}\n',
	) {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-tla-anchors-"));
		fs.writeFileSync(path.join(root, "host.ts"), source);
		for (const dir of ["fam-a", "fam-b"]) {
			fs.mkdirSync(path.join(root, "formal", dir), { recursive: true });
			fs.writeFileSync(path.join(root, "formal", dir, "M.cfg"), "");
		}
		return root;
	}

	const row = (anchors: Record<string, string[]>, families = ["fam-a"]) => ({
		families: ["fam-a", "fam-b"],
		map: { "host.ts": { families, anchors } },
	});

	it("accepts anchors that name a hook, a symbol and a member", () => {
		expect(
			validateCoverageMap(
				row({ turn_end: ["fam-a"], helper: ["fam-a"], "Box.run": ["fam-a"] }),
				anchoredTree(),
			),
		).toEqual([]);
	});

	it.each([
		[
			"a name the file never declares",
			{ session_start: ["fam-a"] },
			"is neither a symbol nor a hook section",
		],
		[
			"a family outside the row",
			{ turn_end: ["fam-a", "fam-b"] },
			"not in the row's families",
		],
		[
			"an empty family list",
			{ turn_end: [] },
			"needs a non-empty family array",
		],
	])("rejects %s", (_label, anchors, message) => {
		const errors = validateCoverageMap(
			{ ...row({ helper: ["fam-a"], ...anchors }) },
			anchoredTree(),
		);
		expect(errors).toEqual([expect.stringContaining(message)]);
	});

	it("rejects a row family that sits on no anchor", () => {
		expect(
			validateCoverageMap(
				row({ helper: ["fam-a"] }, ["fam-a", "fam-b"]),
				anchoredTree(),
			),
		).toEqual([expect.stringContaining("family fam-b is on no anchor")]);
	});

	it("rejects anchors on a file that does not parse", () => {
		expect(
			validateCoverageMap(
				row({ helper: ["fam-a"] }),
				anchoredTree("function ("),
			),
		).toEqual([expect.stringContaining("anchors need a file that parses")]);
	});
});

describe("map file hygiene (#3803 F4 F7)", () => {
	// Recurrence: JSON.parse keeps the last of two equal keys, so `notes."index.ts"`
	// was written twice and the first note was dead text no test could see.
	it("has no duplicate key in the map or notes objects", () => {
		const raw = fs.readFileSync(
			path.join(REPO_ROOT, "formal/coverage-map.json"),
			"utf8",
		);
		const [head, notes] = raw.split(/^ {2}"notes": \{/m);
		const keys = (text: string) =>
			[...text.matchAll(/^ {4},?"([^"]+)": /gm)].map((match) => match[1]);
		for (const section of [head, notes]) {
			const found = keys(section);
			expect(found.length).toBeGreaterThan(10);
			expect(found.filter((key, at) => found.indexOf(key) !== at)).toEqual([]);
		}
	});
});
