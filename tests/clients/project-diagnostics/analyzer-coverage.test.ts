import * as fs from "node:fs";
import * as path from "node:path";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { ANALYZER_IDS } from "../../../clients/project-diagnostics/fresh-fetch.js";
import { cookedString } from "../../support/cooked-literal.js";
import { turnEndModules } from "../../support/turn-end-modules.js";

/**
 * #585 / #1004-class guardrail.
 *
 * Both #585 (opengrep) and #1004 (test-runner) were the SAME bug shape: an
 * analyzer had a real cache writer (session-start's `runHeavyweightTask`
 * wrapper in `runtime-session.ts`, or turn_end's dedicated test-fire in
 * `runtime-turn.ts`) that scanned and cached findings, while
 * `fetchFreshProjectDiagnostics`'s `ANALYZER_IDS` (the single source of truth
 * for `lens_diagnostics mode=full`, #883) silently omitted the id — so the
 * findings were real, cached, and never read back.
 *
 * Rather than hand-maintain a second list of "ids that should be in
 * ANALYZER_IDS" (the exact parallel-list anti-pattern that caused #585 in the
 * first place), this test reads the actual writer call sites in production
 * source and asserts every id found there is a member of `ANALYZER_IDS`. A
 * future analyzer wired into either writer without an `ANALYZER_IDS` entry
 * fails this test instead of silently shipping an orphaned scan-and-cache
 * path.
 */

const repoRoot = path.resolve(__dirname, "../../..");

function readSource(relPath: string): string {
	return fs.readFileSync(path.join(repoRoot, relPath), "utf8");
}

describe("mode=full analyzer coverage guardrail (#585, #1004)", () => {
	it("every session-start runHeavyweightTask id is a member of ANALYZER_IDS", () => {
		const source = readSource("clients/runtime-session.ts");
		const ids = [...source.matchAll(/runHeavyweightTask\(\s*"([^"]+)"/g)].map(
			(m) => m[1],
		);

		// Sanity check the regex itself still finds something — an empty match
		// list would make the assertion below vacuously true if `runtime-session.ts`
		// ever gets refactored to call the wrapper differently.
		expect(ids.length).toBeGreaterThan(0);

		for (const id of ids) {
			expect(ANALYZER_IDS as readonly string[]).toContain(id);
		}
	});

	// #1004 review follow-up: every turn_end cache writer, not one id spelled
	// here. The files come from disk (#6758): the guard read `runtime-turn.ts`
	// alone and lost both the test-runner record and the scanners as their code
	// moved out of it.
	//
	// Not every write is an analyzer result: these three are turn-end and
	// session bookkeeping with no runner adapter. A new bookkeeping key is added
	// here on purpose; any other key must be an `ANALYZER_IDS` member.
	const BOOKKEEPING_KEYS = new Set([
		"errorDebt",
		"session-start-guidance",
		"turn-end-findings",
	]);

	// The one cache KEY that differs from the `ANALYZER_IDS` id that reads it
	// back (`runner-adapters/runner-findings.ts`).
	const CACHE_KEY_TO_ANALYZER_ID: Record<string, string> = {
		"test-runner-findings": "test-runner",
	};

	// The one write whose key is not a literal: its parameter is typed
	// `ScanCacheKey`, which the compiler checks against `ANALYZER_IDS`.
	const TYPED_SEAM = "clients/turn-end/project-scan.ts";

	it("every turn_end analyzer-shaped cache writer id is a member of ANALYZER_IDS", () => {
		const files = [
			"clients/runtime-turn.ts",
			"clients/runtime-context.ts",
			"clients/test-run-record.ts",
			...turnEndModules(repoRoot),
		];
		const keys: string[] = [];
		const problems: string[] = [];
		let typedWrites = 0;
		for (const file of files) {
			const found = cacheWrites(file, readSource(file));
			keys.push(...found.keys);
			problems.push(...found.problems);
			typedWrites += found.typedWrites;
		}

		expect(problems).toEqual([]);
		expect(typedWrites).toBe(1);
		// A walk that stopped seeing the writers would pass the loop below.
		expect(keys).toContain("knip");
		expect(keys).toContain("test-runner-findings");

		for (const key of keys.filter((k) => !BOOKKEEPING_KEYS.has(k))) {
			expect(ANALYZER_IDS as readonly string[]).toContain(
				CACHE_KEY_TO_ANALYZER_ID[key] ?? key,
			);
		}
	});

	it.each([
		["a variable key", "cm.writeCache(key, data, cwd);"],
		["a built key", 'cm.writeCache("kn" + "ip", data, cwd);'],
		["an aliased method", "const write = cm.writeCache; write(KEY, data);"],
		["a destructured method", "const { writeCache } = cm;"],
		["a computed member", 'cm["writeCache"]("zz", data, cwd);'],
		[
			"a parameter named like a file-level constant",
			'const key = "knip"; function save(key: string) { cm.writeCache(key, data, cwd); }',
		],
		[
			"a name another function's constant holds",
			'function a() { const key = "knip"; } function save(key: string) { cm.writeCache(key, data, cwd); }',
		],
		[
			"a destructured name like a file-level constant",
			'const key = "knip"; function save(o: Row) { const { key } = o; cm.writeCache(key, data, cwd); }',
		],
		[
			"the typed name outside the seam file",
			"function f(cacheKey: ScanCacheKey) { cm.writeCache(cacheKey, data, cwd); }",
		],
	])("refuses %s", (_label, source) => {
		const found = cacheWrites("clients/turn-end/lanes/zz.ts", source);
		expect(found.problems).toHaveLength(1);
	});

	it("refuses a seam whose key is typed as any string", () => {
		const found = cacheWrites(
			TYPED_SEAM,
			"function f(cacheKey: string) { cm.writeCache(cacheKey, data, cwd); }",
		);
		expect(found.problems).toHaveLength(1);
	});

	/** A literal's runtime value; undefined for anything computed. */
	function literal(node: SgNode | null | undefined): string | undefined {
		return node && String(node.kind()) === "string"
			? cookedString(node.text())
			: undefined;
	}

	/** True for the one parameter the compiler checks the scan keys through. */
	function isTypedScanKey(argument: SgNode): boolean {
		const fn = argument
			.ancestors()
			.find((node) => String(node.kind()) === "function_declaration");
		return !!fn
			?.field("parameters")
			?.children()
			.some(
				(parameter) =>
					parameter.field("pattern")?.text() === argument.text() &&
					parameter.field("type")?.text() === ": ScanCacheKey",
			);
	}

	/**
	 * Whether every mention of `name` but its declaration is a call argument.
	 * Anything else, such as a parameter or a local, may bind another key to it.
	 */
	function isOnlyPassedOn(tree: SgNode, name: string): boolean {
		const mentions = tree
			.findAll({ rule: { regex: "^[A-Za-z_$][A-Za-z0-9_$]*$" } })
			.filter((node) => node.text() === name && node.children().length === 0);
		const passed = mentions.filter(
			(node) => String(node.parent()?.kind()) === "arguments",
		);
		return mentions.length - passed.length === 1;
	}

	/**
	 * The keys one file writes. A `writeCache` is admitted only as a direct call
	 * whose key is a literal, a same-file `const` holding one, or the typed
	 * parameter of the seam; every other form is a problem.
	 */
	function cacheWrites(file: string, source: string) {
		const tree = parse(Lang.TypeScript, source).root();
		const constants = new Map<string, string>();
		for (const node of tree.findAll({
			rule: { kind: "variable_declarator" },
		})) {
			const name = node.field("name")!.text();
			const value = literal(node.field("value"));
			if (
				value !== undefined &&
				node.parent()?.child(0)?.text() === "const" &&
				isOnlyPassedOn(tree, name)
			)
				constants.set(name, value);
		}
		const argumentsOf = (call: SgNode) =>
			call
				.field("arguments")
				?.children()
				.filter((child) => child.isNamed() && child.kind() !== "comment") ?? [];
		const keys: string[] = [];
		const problems: string[] = [];
		let typedWrites = 0;
		const mentions = tree.findAll({
			rule: {
				any: [
					{ kind: "property_identifier", regex: "^writeCache$" },
					{
						kind: "shorthand_property_identifier_pattern",
						regex: "^writeCache$",
					},
					{ kind: "string", regex: "^.writeCache.$" },
				],
			},
		});
		for (const mention of mentions) {
			const at = `${file}:${mention.range().start.line + 1}`;
			const member = mention.parent();
			const call = member?.parent();
			if (
				String(member?.kind()) !== "member_expression" ||
				String(call?.kind()) !== "call_expression" ||
				call?.field("function")?.id() !== member?.id()
			) {
				problems.push(`${at}: writeCache is not called in place`);
				continue;
			}
			const [first] = argumentsOf(call!);
			const key = literal(first) ?? constants.get(first?.text() ?? "");
			if (key !== undefined) keys.push(key);
			else if (file === TYPED_SEAM && first && isTypedScanKey(first))
				typedWrites += 1;
			else problems.push(`${at}: the key ${first?.text()} is not a literal`);
		}
		// The keys handed to the typed seam; a non-literal one is the compiler's.
		for (const call of tree.findAll("storeScanUnlessWorse($$$)")) {
			const key = literal(argumentsOf(call)[1]);
			if (key !== undefined) keys.push(key);
		}
		return { keys, problems, typedWrites };
	}
});
