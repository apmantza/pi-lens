/**
 * #6208: every write of the `test-runner-findings` record goes through
 * `commitTestRunRecord` (clients/test-run-record.ts, the owner).
 *
 * Recurrence guarded: the record had four writers in three files, each
 * spreading the whole record and restating which fields survive. Two copies
 * of the retire rule had already drifted (#2522 R3 F2: one kept
 * `deferredTargets`, the live Stop-hook copy dropped them). A fifth writer
 * now reds here until it goes through the owner.
 *
 * What the detector admits (AGENTS.md shape 69: known-good forms only). It
 * reads the parsed program of the TypeScript under clients/, tools/, mcp/ and
 * index.ts, so a comment makes nothing; tests are out of scope because their
 * fixtures seed the record on purpose.
 *
 * - The owner file: its key literals, and exactly one `.writeCache(` call.
 * - A string literal whose cooked value is the key, only as the first
 *   argument of a `.readCache(` call (a read).
 * - A `.writeCache(` or `.clearCache(` call whose first argument is a string
 *   literal other than the key.
 * - A `.writeCache(` or `.clearCache(` call with a computed first argument,
 *   only under an ADMITTED row `<file> <argument> x<count>` with its reason.
 *
 * Every other form is a hit: the key in any other position (a constant, an
 * object value, a template, a path spelling), a string the cooker cannot
 * decode, a `writeCache`/`clearCache` member that is not called in place (a
 * `.bind`, a destructure, a value passed on, a computed member), and a
 * computed key with no row or with a changed count. `clients/cache-manager.ts`
 * defines the methods and is not scanned.
 *
 * Does not prove: a write that bypasses CacheManager through a path the
 * program computes at runtime (`tests/clients/writers-census-5551.test.ts`
 * owns raw fs writes), and a template built from parts none of which spells
 * the key, reaching anything but a cache call.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { cookedString, lenient } from "../support/cooked-literal.js";
import {
	assertNonEmptyScan,
	listSourceFiles,
	readWalkedFile,
	relativePosix,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

const KEY = "test-runner-findings";
const OWNER_FILE = "clients/test-run-record.ts";
const STORAGE_FILE = "clients/cache-manager.ts";
const WRITE_METHODS = new Set(["writeCache", "clearCache"]);

/**
 * Computed keys at a cache write, each with why it can never be the record's
 * key. One row per file and argument text; the count pins the population, so
 * a new computed write beside a registered one reds.
 */
const DEAD_CODE =
	"the dead-code lane's scanner cache, keyed `dead-code-<client id>`";
const JSCPD =
	"the duplicate-code scanner cache, keyed `jscpd` or `jscpd-ts` by a ternary of two literals";
const ADMITTED: Readonly<Record<string, string>> = {
	"clients/project-diagnostics/fresh-fetch.ts cacheKey x1": DEAD_CODE,
	"clients/project-diagnostics/fresh-fetch.ts scannerKey x1": JSCPD,
	"clients/runtime-session.ts cacheKey x1": DEAD_CODE,
	"clients/runtime-session.ts scannerKey x1": JSCPD,
	"clients/test-run-record.ts RECORD x1":
		"the owner's one write, `commitTestRunRecord`",
	"clients/turn-end/project-scan.ts cacheKey x1":
		"the turn-end knip and dead-code lanes' scanner cache, keyed `knip` or `dead-code-<client id>` by its two callers",
};

/**
 * The cooked value of a literal's text, or `undefined` if opaque. A literal
 * the strict cooker refuses (a legacy octal, or an unknown escape such as
 * `\.`) is read the way sloppy-mode JavaScript holds it; one still
 * undecodable is opaque, and a hit.
 */
function cooked(text: string): string | undefined {
	return cookedString(text) ?? cookedString(lenient(text));
}

/** The value a string or template node holds; see {@link cooked}. */
function literalValue(node: SgNode): string | undefined {
	const kind = String(node.kind());
	if (kind === "string") return cooked(node.text());
	const hasSubstitution = node
		.children()
		.some((child) => String(child.kind()) === "template_substitution");
	if (!hasSubstitution) return cooked(node.text());
	// A template with substitutions: read its fixed text alone. The parts it
	// interpolates are values the scan does not resolve; at a cache call they
	// are a computed key and meet the ADMITTED rows.
	return node
		.children()
		.filter((child) => String(child.kind()) === "string_fragment")
		.map((child) => child.text())
		.join("");
}

/** The call whose argument list holds `node` as its first argument. */
function firstArgumentCall(node: SgNode): SgNode | undefined {
	const args = node.parent();
	if (!args || String(args.kind()) !== "arguments") return undefined;
	const first = args.children().find((child) => child.isNamed());
	if (!first || first.id() !== node.id()) return undefined;
	const call = args.parent();
	return call && String(call.kind()) === "call_expression" ? call : undefined;
}

/** The member name a call invokes in place (`x.name(...)`), if any. */
function calledMember(call: SgNode): string | undefined {
	const callee = call.field("function");
	if (!callee || String(callee.kind()) !== "member_expression")
		return undefined;
	return callee.field("property")?.text();
}

export interface CensusResult {
	/** Forms the detector refuses, as `<file>:<line> <why>`. */
	hits: string[];
	/** Computed-key writes, as `<file> <argument>`, one entry per site. */
	computed: string[];
	/** `.writeCache(` calls in the owner. */
	ownerWrites: number;
}

export function scanSource(rel: string, source: string): CensusResult {
	const result: CensusResult = { hits: [], computed: [], ownerWrites: 0 };
	const found: Array<{ line: number; why: string }> = [];
	const hit = (node: SgNode, why: string): void => {
		found.push({ line: node.range().start.line + 1, why });
	};
	const program = parse(Lang.TypeScript, source).root();
	for (const node of program.findAll({
		rule: { any: [{ kind: "string" }, { kind: "template_string" }] },
	})) {
		const value = literalValue(node);
		if (value === undefined) {
			hit(node, "string literal the cooker cannot decode");
			continue;
		}
		if (WRITE_METHODS.has(value)) {
			hit(node, `"${value}" named by a string (computed member)`);
			continue;
		}
		if (!value.includes(KEY) || rel === OWNER_FILE) continue;
		const call = firstArgumentCall(node);
		const readsKey =
			value === KEY &&
			String(node.kind()) === "string" &&
			call !== undefined &&
			calledMember(call) === "readCache";
		if (readsKey) continue;
		const writesKey =
			call !== undefined && WRITE_METHODS.has(calledMember(call) ?? "");
		hit(
			node,
			writesKey
				? "writes the record outside its owner"
				: "spells the record key outside a readCache argument",
		);
	}
	for (const node of program.findAll({
		rule: {
			any: [
				{ kind: "property_identifier" },
				{ kind: "shorthand_property_identifier" },
				{ kind: "shorthand_property_identifier_pattern" },
			],
		},
	})) {
		const name = node.text();
		if (!WRITE_METHODS.has(name)) continue;
		const member = node.parent();
		// Another class declaring a method of that name reaches nothing.
		if (member !== null && String(member.kind()) === "method_definition")
			continue;
		const call = member?.parent();
		const calledInPlace =
			String(node.kind()) === "property_identifier" &&
			member !== null &&
			String(member.kind()) === "member_expression" &&
			call !== null &&
			call !== undefined &&
			String(call.kind()) === "call_expression" &&
			call.field("function")?.id() === member.id();
		if (!calledInPlace) {
			hit(node, `${name} reached without calling it in place`);
			continue;
		}
		if (rel === OWNER_FILE && name === "writeCache") result.ownerWrites++;
		const first = call
			.field("arguments")
			?.children()
			.find((child) => child.isNamed());
		if (first && String(first.kind()) === "string") {
			// A literal key: the literal pass above already judged it.
			continue;
		}
		result.computed.push(`${rel} ${first?.text() ?? "<no argument>"}`);
	}
	result.hits = found
		.sort((a, b) => a.line - b.line)
		.map(({ line, why }) => `${rel}:${line} ${why}`);
	return result;
}

function scanTree(): CensusResult & { scanned: number } {
	const files = [path.join(root, "index.ts")];
	for (const [dir, floor] of [
		["clients", 380],
		["tools", 10],
		["mcp", 3],
	] as const) {
		const found = listSourceFiles(path.join(root, dir), {
			extensions: [".ts"],
			skipTests: true,
		});
		assertNonEmptyScan(`${dir}/ (.ts)`, found.length, floor);
		files.push(...found);
	}
	const total: CensusResult & { scanned: number } = {
		hits: [],
		computed: [],
		ownerWrites: 0,
		scanned: 0,
	};
	for (const file of files) {
		const rel = relativePosix(root, file);
		if (rel === STORAGE_FILE) continue;
		const source = readWalkedFile(file);
		if (source === undefined) continue;
		total.scanned++;
		const one = scanSource(rel, source);
		total.hits.push(...one.hits);
		total.computed.push(...one.computed);
		total.ownerWrites += one.ownerWrites;
	}
	return total;
}

function rowKeys(computed: readonly string[]): string[] {
	const counts = new Map<string, number>();
	for (const site of computed) counts.set(site, (counts.get(site) ?? 0) + 1);
	return [...counts].map(([site, count]) => `${site} x${count}`).sort();
}

describe("#6208 test-run record census", () => {
	it(
		"writes the record only through its owner",
		() => {
			const tree = scanTree();
			assertNonEmptyScan("test-run record census files", tree.scanned, 400);
			expect(tree.hits).toEqual([]);
			expect(tree.ownerWrites).toBe(1);
			expect(rowKeys(tree.computed)).toEqual(Object.keys(ADMITTED).sort());
			for (const [row, reason] of Object.entries(ADMITTED))
				expect(reason.trim(), row).not.toBe("");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("refuses a writer that spells the key outside the owner", () => {
		const { hits } = scanSource(
			"clients/plant.ts",
			'cm.writeCache("test-runner-findings", {}, cwd);',
		);
		expect(hits).toEqual([
			"clients/plant.ts:1 writes the record outside its owner",
		]);
	});

	it("admits a read of the key and nothing else around it", () => {
		const read = scanSource(
			"clients/plant.ts",
			'cm.readCache<T>("test-runner-findings", cwd);',
		);
		expect(read).toEqual({ hits: [], computed: [], ownerWrites: 0 });
		// A comment naming the key and the write proves nothing either way.
		const comment = scanSource(
			"clients/plant.ts",
			'// cm.writeCache("test-runner-findings", {}, cwd);\nconst x = 1;',
		);
		expect(comment).toEqual({ hits: [], computed: [], ownerWrites: 0 });
	});

	it("refuses the spellings it was not designed around", () => {
		// The three plants of docs/pi-lens-fixer.md "Evidence" (an alias, an
		// indirect call, a value reached through another binding), plus a
		// template and a path spelling of the key.
		const plants: Record<string, string> = {
			alias: 'const k = "test-runner-findings";\ncm.writeCache(k, {}, cwd);',
			indirect:
				'const w = cm.writeCache.bind(cm);\nw("test-runner-findings", {}, cwd);',
			binding:
				'const keys = { t: "test-runner-findings" };\ncm.writeCache(keys.t, {}, cwd);',
			destructure: 'const { writeCache } = cm;\nwriteCache("x", {}, cwd);',
			computedMember: 'cm["writeCache"]("x", {}, cwd);',
			template: "const k = `test-runner-findings`;\ncm.clearCache(k, cwd);",
			path: 'fs.writeFileSync(path.join(dir, "test-runner-findings.json"), "{}");',
		};
		const verdicts = Object.fromEntries(
			Object.entries(plants).map(([name, source]) => {
				const { hits, computed } = scanSource("clients/plant.ts", source);
				return [name, { hits, computed }];
			}),
		);
		expect(verdicts).toEqual({
			alias: {
				hits: [
					"clients/plant.ts:1 spells the record key outside a readCache argument",
				],
				computed: ["clients/plant.ts k"],
			},
			indirect: {
				hits: [
					"clients/plant.ts:1 writeCache reached without calling it in place",
					"clients/plant.ts:2 spells the record key outside a readCache argument",
				],
				computed: [],
			},
			binding: {
				hits: [
					"clients/plant.ts:1 spells the record key outside a readCache argument",
				],
				computed: ["clients/plant.ts keys.t"],
			},
			destructure: {
				hits: [
					"clients/plant.ts:1 writeCache reached without calling it in place",
				],
				computed: [],
			},
			computedMember: {
				hits: [
					'clients/plant.ts:1 "writeCache" named by a string (computed member)',
				],
				computed: [],
			},
			template: {
				hits: [
					"clients/plant.ts:1 spells the record key outside a readCache argument",
				],
				computed: ["clients/plant.ts k"],
			},
			path: {
				hits: [
					"clients/plant.ts:1 spells the record key outside a readCache argument",
				],
				computed: [],
			},
		});
	});

	it("counts a second write in the owner", () => {
		const { ownerWrites } = scanSource(
			OWNER_FILE,
			'cm.writeCache(RECORD, next, cwd);\ncm.writeCache("test-runner-findings", {}, cwd);',
		);
		expect(ownerWrites).toBe(2);
	});
});
