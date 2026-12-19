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

export function scanTestEnvReads(
	source: string,
): Array<{ line: number; name: string }> {
	const code = stripSource(source, { strings: "keep" });
	const nodes = parseNodes(code);
	const hits: Array<{ line: number; name: string }> = [];
	const stringLiterals = new Map<string, string>();
	for (const n of nodes) {
		if (String(n.kind()) !== "variable_declarator") continue;
		const name = n.field("name")?.text() ?? "";
		const val = n.field("value")?.text() ?? "";
		const lit = /^["'`]([^"'`]*)["'`]$/.exec(val)?.[1];
		if (/^\w+$/.test(name) && lit !== undefined) stringLiterals.set(name, lit);
	}
	const resolveKey = (key: string): string | undefined => {
		const lit = /^["'`]([^"'`]*)["'`]$/.exec(key)?.[1];
		if (lit !== undefined) return lit;
		const bound = stringLiterals.get(key.trim());
		return bound;
	};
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
			const resolved = resolveKey(key);
			if (resolved !== undefined) {
				if (isTestName(resolved))
					hits.push({ line: n.range().start.line + 1, name: resolved });
			} else {
				// Fail closed: a computed key that does not resolve to a literal
				// could name any test-only variable.
				hits.push({
					line: n.range().start.line + 1,
					name: `<computed:${key.trim()}>`,
				});
			}
		}
	}
	// Alias bag: const env = process.env; env.PI_LENS_TEST_X / env[key]
	const aliasRe =
		/\b(?:const|let|var)\s+(\w+)\s*=\s*process\.env\b(?!\s*[.\[])/g;
	for (const aliasMatch of code.matchAll(aliasRe)) {
		const alias = aliasMatch[1];
		const re = new RegExp(`\\b${alias}(?:\\.(\\w+)|\\[([^\\]]+)\\])`, "g");
		for (const m of code.matchAll(re)) {
			const line = code.slice(0, m.index).split("\n").length;
			if (m[1]) {
				if (isTestName(m[1])) hits.push({ line, name: m[1] });
			} else {
				const key = m[2].trim();
				const resolved = resolveKey(key);
				if (resolved !== undefined) {
					if (isTestName(resolved)) hits.push({ line, name: resolved });
				} else {
					hits.push({ line, name: `<computed:${key}>` });
				}
			}
		}
	}
	// Destructuring from process.env
	for (const m of code.matchAll(/\{([^}]*)\}\s*=\s*process\.env\b/g)) {
		const line = code.slice(0, m.index).split("\n").length;
		for (const part of m[1].split(",")) {
			const raw = part.trim();
			if (!raw) continue;
			if (raw.startsWith("...") || raw.startsWith("[")) {
				hits.push({ line, name: `<computed:${raw}>` });
				continue;
			}
			const name = raw.split(":")[0].trim();
			if (isTestName(name)) hits.push({ line, name });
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
	});
});
