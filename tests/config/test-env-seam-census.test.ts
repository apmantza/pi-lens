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
				...listSourceFiles(path.join(ROOT, e.slice(0, i)), {
					extensions: [".ts"],
					skipTests: true,
				}),
			);
	}
	return out;
}

export function scanTestEnvReads(
	source: string,
): Array<{ line: number; name: string }> {
	const code = stripSource(source, { strings: "keep" });
	const nodes = parseNodes(code);
	const hits: Array<{ line: number; name: string }> = [];
	const boundTest: string[] = [];
	for (const n of nodes) {
		if (String(n.kind()) === "variable_declarator") {
			const val = n.field("value")?.text() ?? "";
			const name = n.field("name")?.text() ?? "";
			if (
				/PI_LENS_TEST_|PI_LENS_MCP_(STALENESS|REPO_ROOT)|PI_LENS_GRAPH_CHECKPOINT_TEST/.test(
					val,
				)
			)
				boundTest.push(name);
		}
	}
	for (const n of nodes) {
		if (
			String(n.kind()) !== "member_expression" &&
			String(n.kind()) !== "subscript_expression"
		)
			continue;
		const obj = n.field("object");
		const ob = String(obj?.kind());
		const isEnvBag =
			(ob === "member_expression" &&
				obj?.field("object")?.text() === "process" &&
				obj?.field("property")?.text() === "env") ||
			(ob === "member_expression" &&
				obj?.field("property")?.text() === "env" &&
				obj?.field("object")?.text() === "process") ||
			(ob === "subscript_expression" &&
				obj?.field("object")?.text() === "process");
		if (!isEnvBag) continue;
		const kind = String(n.kind());
		if (kind === "member_expression") {
			const name = n.field("property")?.text() ?? "";
			if (isTestName(name)) hits.push({ line: n.range().start.line + 1, name });
		} else {
			const key = n.field("index")?.text() ?? "";
			const lit = /^["']([^"']+)["']$/.exec(key)?.[1];
			if (lit && isTestName(lit))
				hits.push({ line: n.range().start.line + 1, name: lit });
			else if (
				!lit &&
				(/PI_LENS_TEST_|PI_LENS_MCP_(STALENESS|REPO_ROOT)|PI_LENS_GRAPH_CHECKPOINT_TEST/.test(
					key,
				) ||
					boundTest.includes(key.trim()))
			)
				hits.push({
					line: n.range().start.line + 1,
					name: `<computed:${key}>`,
				});
		}
	}
	// Alias bag: const env = process.env; env.PI_LENS_TEST_X
	if (/\b(?:const|let|var)\s+(\w+)\s*=\s*process\.env\b/.test(code)) {
		const aliases = [
			...code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*process\.env\b/g),
		].map((m) => m[1]);
		for (const a of aliases) {
			const re = new RegExp(
				`\\b${a}(?:\\.(PI_LENS_TEST_\\w+|PI_LENS_MCP_STALENESS_\\w+|PI_LENS_MCP_REPO_ROOT|PI_LENS_GRAPH_CHECKPOINT_TEST_STOP_AFTER)|\\[([^\\]]+)\\])`,
				"g",
			);
			for (const m of code.matchAll(re)) {
				const line = code.slice(0, m.index).split("\n").length;
				if (m[1]) hits.push({ line, name: m[1] });
				else if (boundTest.includes(m[2].trim()) || /PI_LENS_TEST_/.test(m[2]))
					hits.push({ line, name: `<computed:${m[2].trim()}>` });
			}
		}
	}
	// Destructuring from process.env
	for (const m of code.matchAll(/\{([^}]*)\}\s*=\s*process\.env\b/g)) {
		for (const part of m[1].split(",")) {
			const name = part.split(":")[0].trim();
			if (isTestName(name))
				hits.push({ line: code.slice(0, m.index).split("\n").length, name });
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
			for (const abs of files) {
				const rel = relativePosix(ROOT, abs);
				if (rel === OWNER) continue;
				const src = fs.readFileSync(abs, "utf8");
				for (const h of scanTestEnvReads(src))
					problems.push(`${rel}:${h.line} ${h.name}`);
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
	});
});
