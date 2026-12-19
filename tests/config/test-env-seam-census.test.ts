/**
 * #6008 census: every test-only environment read lives in the seam
 * (`clients/env-utils.ts`) or is a named production exception there.
 *
 * Scans shipped runtime sources (tsconfig.dist.json include) after blanking
 * comments and string contents, so a comment or string cannot satisfy or trip
 * the census. Any computed process.env key outside the seam that could name a
 * test variable fails closed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { parseNodes } from "../support/ast-census.js";
import {
	assertNonEmptyScan,
	listSourceFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const OWNER = "clients/env-utils.ts";
const NAMED = [
	"PI_LENS_GRAPH_CHECKPOINT_TEST_STOP_AFTER",
	"PI_LENS_MCP_STALENESS_STAT_PATH",
	"PI_LENS_MCP_STALENESS_INTERVAL_MS",
	"PI_LENS_MCP_REPO_ROOT",
];
const isTestName = (n: string) =>
	n.startsWith("PI_LENS_TEST_") || NAMED.includes(n);

/**
 * Computed env reads that are proven non-test by their key domain. A new
 * computed read anywhere else fails the census; a row whose site disappears
 * fails too so the list cannot rot.
 */
const ADMITTED_COMPUTED_ENV_READS: ReadonlyArray<{
	file: string;
	key: string;
	reason: string;
}> = [
	{
		file: "clients/git-guard.ts",
		key: "name",
		reason: "reads GIT_RETARGETING_ENV, a static list of git env names",
	},
	{
		file: "clients/installer/index.ts",
		key: "home.env",
		reason:
			"reads ARCHIVE_RUNTIME_HOMES (JAVA_HOME), a static map of runtime homes",
	},
	{
		file: "clients/lens-config.ts",
		key: "spec.env",
		reason: "reads the env name on a registered lens flag spec",
	},
	{
		file: "clients/log-rotation-limits.ts",
		key: "name",
		reason: "reads a LOG_LIMIT_ENVS name supplied by the log-limit owner",
	},
	{
		file: "clients/lsp/lombok.ts",
		key: "key",
		reason: "reads LOMBOK_ENV_KEYS, a static list of jar-path env names",
	},
	{
		file: "clients/python-ambient-environment.ts",
		key: "name",
		reason:
			"reads AMBIENT_PYTHON_ENVIRONMENT_VARIABLES, a static list of ambient interpreter env names",
	},
	{
		file: "clients/safe-spawn.ts",
		key: "key",
		reason:
			"reads one key from a caller-supplied env map name (PATH spellings)",
	},
	{
		file: "clients/safe-spawn.ts",
		key: "lastKey",
		reason: "reads the PATH spelling key from a caller-supplied env map",
	},
	{
		file: "clients/zizmor-config.ts",
		key: "key",
		reason: "reads the fixed token env names its callers pass",
	},
];

function runtimeFiles(): string[] {
	const include: string[] = JSON.parse(
		fs.readFileSync(path.join(ROOT, "tsconfig.dist.json"), "utf8"),
	).include;
	const out: string[] = [];
	for (const e of include.filter((x) => x.endsWith(".ts"))) {
		const i = e.indexOf("/**");
		if (i === -1) {
			if (fs.existsSync(path.join(ROOT, e))) out.push(path.join(ROOT, e));
		} else if (fs.existsSync(path.join(ROOT, e.slice(0, i))))
			out.push(
				...listSourceFiles(path.join(ROOT, e.slice(0, i) || "clients"), {
					extensions: [".ts"],
					skipTests: true,
				}),
			);
	}
	return out;
}

function stringLiteralValue(
	node: SgNode | null | undefined,
): string | undefined {
	if (!node) return undefined;
	const kind = String(node.kind());
	const text = node.text();
	if (kind === "string") {
		const quote = text[0];
		if (
			(quote === '"' || quote === "'") &&
			text.length >= 2 &&
			text.endsWith(quote)
		) {
			return text
				.slice(1, -1)
				.replace(/\\(.)/g, (_m, c: string) =>
					c === "n" ? "\n" : c === "t" ? "\t" : c,
				);
		}
		return undefined;
	}
	if (kind === "template_string") {
		// Any substitution makes the key unresolvable, even when a prefix looks literal.
		if (text.includes("${")) return undefined;
		if (text.startsWith("`") && text.endsWith("`")) return text.slice(1, -1);
	}
	return undefined;
}

function literalExpression(
	node: SgNode | null | undefined,
): string | undefined {
	if (!node) return undefined;
	const direct = stringLiteralValue(node);
	if (direct !== undefined) return direct;
	if (String(node.kind()) === "binary_expression") {
		if (node.field("operator")?.text() !== "+") return undefined;
		const left = literalExpression(node.field("left"));
		const right = literalExpression(node.field("right"));
		if (left !== undefined && right !== undefined) return left + right;
	}
	return undefined;
}

function isProcessEnvExpression(node: SgNode | null | undefined): boolean {
	if (!node) return false;
	const kind = String(node.kind());
	const object = node.field("object");
	if (
		!object ||
		String(object.kind()) !== "identifier" ||
		object.text() !== "process"
	)
		return false;
	if (kind === "member_expression") {
		const property = node.field("property");
		return Boolean(property) && property?.text() === "env";
	}
	if (kind === "subscript_expression") {
		return literalExpression(node.field("index")) === "env";
	}
	return false;
}

function isEnvExpression(
	node: SgNode | null | undefined,
	aliases: ReadonlySet<string>,
): boolean {
	if (!node) return false;
	if (String(node.kind()) === "identifier") return aliases.has(node.text());
	return isProcessEnvExpression(node);
}

function collectPatternBindings(
	node: SgNode,
	kidsOf: (node: SgNode) => SgNode[],
	out: string[],
): void {
	const kind = String(node.kind());
	if (
		kind === "identifier" ||
		kind === "shorthand_property_identifier_pattern"
	) {
		out.push(node.text());
		return;
	}
	if (kind === "object_pattern") {
		for (const child of kidsOf(node)) {
			const ck = String(child.kind());
			if (ck === "pair_pattern") {
				const value = child.field("value");
				if (value) collectPatternBindings(value, kidsOf, out);
			} else if (
				ck === "shorthand_property_identifier_pattern" ||
				ck === "rest_pattern" ||
				ck === "identifier"
			) {
				collectPatternBindings(child, kidsOf, out);
			}
		}
		return;
	}
	if (kind === "pair_pattern") {
		const value = node.field("value");
		if (value) collectPatternBindings(value, kidsOf, out);
		return;
	}
	if (kind === "rest_pattern" || kind === "assignment_pattern") {
		for (const child of kidsOf(node)) {
			const ck = String(child.kind());
			if (ck !== "..." && ck !== "=" && ck !== ",")
				collectPatternBindings(child, kidsOf, out);
		}
	}
}

function objectPatternEntries(
	pattern: SgNode,
	kidsOf: (node: SgNode) => SgNode[],
): Array<{ name: string; computed: boolean }> {
	const entries: Array<{ name: string; computed: boolean }> = [];
	for (const child of kidsOf(pattern)) {
		const kind = String(child.kind());
		if (kind === "shorthand_property_identifier_pattern") {
			entries.push({ name: child.text(), computed: false });
			continue;
		}
		if (kind === "rest_pattern") {
			entries.push({ name: child.text().trim(), computed: true });
			continue;
		}
		if (kind !== "pair_pattern") continue;
		const key = child.field("key");
		const keyKind = key ? String(key.kind()) : "";
		if (keyKind === "computed_property_name") {
			entries.push({ name: child.text().trim(), computed: true });
		} else if (keyKind === "property_identifier") {
			entries.push({ name: key?.text() ?? "", computed: false });
		} else {
			const literalKey = literalExpression(key);
			if (literalKey !== undefined) {
				entries.push({ name: literalKey, computed: false });
			} else {
				entries.push({ name: child.text().trim(), computed: true });
			}
		}
	}
	return entries;
}

export function scanTestEnvReads(
	source: string,
): Array<{ line: number; name: string }> {
	const code = stripSource(source, { strings: "keep" });
	const nodes = parseNodes(code);
	const hits: Array<{ line: number; name: string }> = [];
	const childrenByParent = new Map<number, SgNode[]>();
	for (const n of nodes) {
		const parent = n.parent();
		if (!parent) continue;
		const list = childrenByParent.get(parent.id());
		if (list) list.push(n);
		else childrenByParent.set(parent.id(), [n]);
	}
	const kidsOf = (node: SgNode): SgNode[] =>
		childrenByParent.get(node.id()) ?? [];

	const aliases = new Set<string>();
	let changed = true;
	while (changed) {
		changed = false;
		for (const n of nodes) {
			const kind = String(n.kind());
			let nameNode: SgNode | null | undefined;
			let valueNode: SgNode | null | undefined;
			if (kind === "variable_declarator") {
				nameNode = n.field("name");
				valueNode = n.field("value");
			} else if (kind === "assignment_expression") {
				nameNode = n.field("left");
				valueNode = n.field("right");
			} else if (
				kind === "required_parameter" ||
				kind === "optional_parameter"
			) {
				nameNode = n.field("pattern");
				valueNode = n.field("value");
			} else {
				continue;
			}
			if (!nameNode || !valueNode) continue;
			if (String(nameNode.kind()) !== "identifier") continue;
			if (!isEnvExpression(valueNode, aliases)) continue;
			const name = nameNode.text();
			if (!aliases.has(name)) {
				aliases.add(name);
				changed = true;
			}
		}
	}

	const bindingCounts = new Map<string, number>();
	const literalCandidates = new Map<string, string>();
	const parameterNames = new Set<string>();
	const addBinding = (name: string): void => {
		bindingCounts.set(name, (bindingCounts.get(name) ?? 0) + 1);
	};
	for (const n of nodes) {
		const kind = String(n.kind());
		if (kind === "variable_declarator") {
			const nameNode = n.field("name");
			if (!nameNode) continue;
			const nameKind = String(nameNode.kind());
			if (nameKind === "identifier") {
				const name = nameNode.text();
				addBinding(name);
				if (!literalCandidates.has(name)) {
					const literal = literalExpression(n.field("value"));
					if (literal !== undefined) literalCandidates.set(name, literal);
				}
			} else if (nameKind === "object_pattern") {
				const names: string[] = [];
				collectPatternBindings(nameNode, kidsOf, names);
				for (const name of names) addBinding(name);
			}
		} else if (kind === "required_parameter" || kind === "optional_parameter") {
			const pattern = n.field("pattern");
			if (!pattern) continue;
			const names: string[] = [];
			collectPatternBindings(pattern, kidsOf, names);
			for (const name of names) parameterNames.add(name);
		} else if (kind === "arrow_function") {
			const parameter = n.field("parameter");
			if (parameter && String(parameter.kind()) === "identifier") {
				parameterNames.add(parameter.text());
			}
		} else if (
			kind === "function_declaration" ||
			kind === "class_declaration"
		) {
			const nameNode = n.field("name");
			if (nameNode && String(nameNode.kind()) === "identifier")
				addBinding(nameNode.text());
		}
	}
	const stringLiterals = new Map<string, string>();
	for (const [name, literal] of literalCandidates) {
		if (bindingCounts.get(name) === 1 && !parameterNames.has(name))
			stringLiterals.set(name, literal);
	}

	for (const n of nodes) {
		const kind = String(n.kind());
		if (
			kind !== "variable_declarator" &&
			kind !== "assignment_expression" &&
			kind !== "required_parameter" &&
			kind !== "optional_parameter"
		)
			continue;
		let pattern: SgNode | null | undefined;
		let value: SgNode | null | undefined;
		if (kind === "variable_declarator") {
			pattern = n.field("name");
			value = n.field("value");
		} else if (kind === "assignment_expression") {
			pattern = n.field("left");
			value = n.field("right");
		} else {
			pattern = n.field("pattern");
			value = n.field("value");
		}
		if (!pattern || String(pattern.kind()) !== "object_pattern") continue;
		if (!value || !isEnvExpression(value, aliases)) continue;
		const line = pattern.range().start.line + 1;
		for (const entry of objectPatternEntries(pattern, kidsOf)) {
			if (entry.computed) {
				hits.push({ line, name: `<computed:${entry.name}>` });
			} else if (isTestName(entry.name)) {
				hits.push({ line, name: entry.name });
			}
		}
	}

	for (const n of nodes) {
		const kind = String(n.kind());
		if (kind !== "member_expression" && kind !== "subscript_expression")
			continue;
		const object = n.field("object");
		if (!isEnvExpression(object, aliases)) continue;
		if (kind === "member_expression") {
			const name = n.field("property")?.text() ?? "";
			if (isTestName(name)) hits.push({ line: n.range().start.line + 1, name });
			continue;
		}
		const index = n.field("index");
		const raw = index?.text().trim() ?? "";
		let resolved = literalExpression(index);
		if (
			resolved === undefined &&
			index &&
			String(index.kind()) === "identifier"
		) {
			resolved = stringLiterals.get(index.text());
		}
		if (resolved !== undefined) {
			if (isTestName(resolved))
				hits.push({ line: n.range().start.line + 1, name: resolved });
		} else {
			hits.push({
				line: n.range().start.line + 1,
				name: `<computed:${raw}>`,
			});
		}
	}

	return hits;
}

describe("#6008 test-only env census", () => {
	const files = runtimeFiles();
	it(
		"fails on a raw test-seam read outside the seam",
		() => {
			assertNonEmptyScan("runtime files", files.length, 200);
			const problems: string[] = [];
			const usedAdmissions = new Set<string>();
			for (const abs of files) {
				const rel = relativePosix(ROOT, abs);
				if (rel === OWNER) continue;
				const src = fs.readFileSync(abs, "utf8");
				for (const h of scanTestEnvReads(src)) {
					if (h.name.startsWith("<computed:")) {
						const key = h.name.slice("<computed:".length, -1);
						const row = ADMITTED_COMPUTED_ENV_READS.find(
							(a) => a.file === rel && a.key === key,
						);
						if (row) {
							usedAdmissions.add(`${rel}|${key}`);
							continue;
						}
					}
					problems.push(`${rel}:${h.line} ${h.name}`);
				}
			}
			for (const row of ADMITTED_COMPUTED_ENV_READS) {
				if (!usedAdmissions.has(`${row.file}|${row.key}`))
					problems.push(`stale computed-key admission: ${row.file} ${row.key}`);
			}
			expect(
				problems,
				`Read test-only env vars through clients/env-utils.ts testOnly* helpers:\n${problems.join("\n")}`,
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("detects direct, destructured, aliased and computed-key spellings in code, not comments/strings", () => {
		expect(
			scanTestEnvReads("const a = process.env.PI_LENS_TEST_X;").length,
		).toBe(1);
		expect(
			scanTestEnvReads("const { PI_LENS_TEST_X } = process.env;").length,
		).toBe(1);
		expect(
			scanTestEnvReads("const env = process.env; const a = env.PI_LENS_TEST_X;")
				.length,
		).toBe(1);
		expect(
			scanTestEnvReads('const k = "PI_LENS_TEST_X"; const a = process.env[k];')
				.length,
		).toBeGreaterThan(0);
		expect(
			scanTestEnvReads(
				'// process.env.PI_LENS_TEST_X\nconst s = "process.env.PI_LENS_TEST_X";',
			).length,
		).toBe(0);
		expect(
			scanTestEnvReads("let env; env = process.env; env.PI_LENS_TEST_X;").map(
				(h) => h.name,
			),
		).toEqual(["PI_LENS_TEST_X"]);
		expect(
			scanTestEnvReads(
				"function f(env = process.env) { return env.PI_LENS_TEST_X; }",
			).map((h) => h.name),
		).toEqual(["PI_LENS_TEST_X"]);
		expect(
			scanTestEnvReads(
				"function f(){ const { PI_LENS_TEST_X } = process.env; }",
			).map((h) => h.name),
		).toEqual(["PI_LENS_TEST_X"]);
		expect(
			scanTestEnvReads(
				"if (x) { const { PI_LENS_TEST_X } = process.env; }",
			).map((h) => h.name),
		).toEqual(["PI_LENS_TEST_X"]);
		expect(
			scanTestEnvReads(
				"function f(){ if (x) { { const { PI_LENS_TEST_X } = process.env; } } }",
			).map((h) => h.name),
		).toEqual(["PI_LENS_TEST_X"]);
		expect(
			scanTestEnvReads(
				"const env = process.env; const { PI_LENS_TEST_X } = env;",
			).map((h) => h.name),
		).toEqual(["PI_LENS_TEST_X"]);
		expect(
			scanTestEnvReads(
				"function f({ PI_LENS_TEST_X } = process.env) { return PI_LENS_TEST_X; }",
			).map((h) => h.name),
		).toEqual(["PI_LENS_TEST_X"]);
		expect(
			scanTestEnvReads('const a = process.env["PI_LENS_" + "TEST_X"];').map(
				(h) => h.name,
			),
		).toEqual(["PI_LENS_TEST_X"]);
	});

	it("fails closed on a computed env key it cannot resolve to a literal", () => {
		expect(
			scanTestEnvReads("const key = pick(); const a = process.env[key];").map(
				(h) => h.name,
			),
		).toEqual(["<computed:key>"]);
		expect(
			scanTestEnvReads(
				"const bag = process.env; const k = pick(); const a = bag[k];",
			).map((h) => h.name),
		).toEqual(["<computed:k>"]);
		expect(
			scanTestEnvReads(
				'const KEY = "PI_LENS_TEST_X"; const a = process.env[KEY];',
			).map((h) => h.name),
		).toEqual(["PI_LENS_TEST_X"]);
		expect(
			scanTestEnvReads('const KEY = "HOME"; const a = process.env[KEY];'),
		).toEqual([]);
		expect(
			scanTestEnvReads("const a = process.env[`PI_LENS_${suffix}`];").map(
				(h) => h.name,
			),
		).toEqual(["<computed:`PI_LENS_${suffix}`>"]);
		expect(
			scanTestEnvReads("const a = process.env[`${pre}_TEST_X`];").map(
				(h) => h.name,
			),
		).toEqual(["<computed:`${pre}_TEST_X`>"]);
		expect(
			scanTestEnvReads("const a = process.env[`PI_LENS_TEST_${s}`];").map(
				(h) => h.name,
			),
		).toEqual(["<computed:`PI_LENS_TEST_${s}`>"]);
		expect(
			scanTestEnvReads(
				'const KEY = "PI_LENS_TEST_X"; function f(KEY) { return process.env[KEY]; }',
			).map((h) => h.name),
		).toEqual(["<computed:KEY>"]);
		expect(
			scanTestEnvReads(
				'const KEY = "PI_LENS_TEST_X"; function f() { const KEY = "HOME"; return process.env[KEY]; }',
			).map((h) => h.name),
		).toEqual(["<computed:KEY>"]);
	});
});
