// flake-shape: real-process-spawn — AstGrepClient construction is the production entry under test; the fixture only loads rule descriptions and spawns no sg child.
/**
 * #6385 — the ast-grep rule-directory layout is owned by `clients/sgconfig.ts`
 * (`getAstGrepRuleSources`), and both consumers resolve through it.
 *
 * Premise fixture recurrence: `<root>/rules/ast-grep-rules/coderabbit/rules/x.yml`
 * was omitted by the private layouts in `AstGrepClient`'s constructor and
 * `AstGrepRuleManager`, so those rules never loaded. The census below refuses a
 * new private rule-directory list beside the owner; every unadmitted shape,
 * including an unresolvable call shape, is a hit.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AstGrepClient } from "../../clients/ast-grep-client.js";
import { AstGrepRuleManager } from "../../clients/ast-grep-rule-manager.js";
import {
	assertNonEmptyScan,
	listSourceFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";
import { removeTempDirSync } from "./test-utils.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const tmpDirs: string[] = [];
const savedEnv = { PI_LENS_HOME: process.env.PI_LENS_HOME };

function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

function writeCoderabbitFixture(root: string, id: string): void {
	// Mirror the vendored layout: coderabbit rules live in language subdirs.
	const dir = path.join(
		root,
		"rules",
		"ast-grep-rules",
		"coderabbit",
		"rules",
		"typescript",
	);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, `${id}.yml`),
		[
			`id: ${id}`,
			"language: TypeScript",
			"severity: warning",
			"message: coderabbit fixture message",
			"rule:",
			"  pattern: fixtureCall($A)",
			"",
		].join("\n"),
	);
}

afterEach(() => {
	if (savedEnv.PI_LENS_HOME === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = savedEnv.PI_LENS_HOME;
	for (const dir of tmpDirs.splice(0)) removeTempDirSync(dir);
});

describe("ast-grep rule sources resolve coderabbit/rules (#6385)", () => {
	it("loads a coderabbit/rules fixture through the real AstGrepClient", () => {
		const root = tempDir("pi-lens-coderabbit-client-");
		const home = tempDir("pi-lens-coderabbit-client-home-");
		process.env.PI_LENS_HOME = home;
		writeCoderabbitFixture(root, "coderabbit-client-fixture");
		const previousCwd = process.cwd();
		process.chdir(root);
		try {
			const client = new AstGrepClient();
			expect(client.getRuleDescription("coderabbit-client-fixture")).toEqual(
				expect.objectContaining({
					id: "coderabbit-client-fixture",
					message: "coderabbit fixture message",
				}),
			);
		} finally {
			process.chdir(previousCwd);
		}
	});

	it("loads a coderabbit/rules fixture through the real AstGrepRuleManager", () => {
		const root = tempDir("pi-lens-coderabbit-manager-");
		const home = tempDir("pi-lens-coderabbit-manager-home-");
		process.env.PI_LENS_HOME = home;
		writeCoderabbitFixture(root, "coderabbit-manager-fixture");
		const manager = new AstGrepRuleManager(root, () => {});
		expect(
			manager.loadRuleDescriptions().get("coderabbit-manager-fixture"),
		).toEqual(
			expect.objectContaining({
				id: "coderabbit-manager-fixture",
				message: "coderabbit fixture message",
			}),
		);
	});
});

interface Hit {
	file: string;
	line: number;
	token: string;
	text: string;
}

const TOKENS: ReadonlyArray<readonly [token: string, pattern: RegExp]> = [
	["ast-grep-rules", /ast-grep-rules(?!-)/g],
	["coderabbit", /\bcoderabbit\b/g],
	["ruleDirs", /\bruleDirs\b/g],
	["sgconfig", /sgconfig\.ya?ml\b/g],
	["computed-marker", /ast-grep-\s*["'`]\s*\+/g],
	[
		"computed-array-marker",
		/\[[^\]]*["'`]ast["'`][^\]]*["'`]grep["'`][^\]]*["'`]rules["'`][^\]]*\]/g,
	],
	// A call whose literal argument is the shared `rules` segment in an
	// ast-grep source is a private layout unless it is the owner or a stay.
	["rules-path", /\b(?:path\.)?(?:join|resolve)\s*\([^)]*["'`]rules["'`]/g],
];

const AST_GREP_CONTEXT =
	/\b(?:AstGrep\w*|getAstGrepRuleSources|resolveBaselineSgconfig|sgconfig)\b/;
// tree-sitter's loader owns its own rules layout; it is not an ast-grep
// source even when its comments or identifiers mention one.
const OTHER_RULE_FAMILY = /tree-sitter-queries/;

/** Sites explicitly admitted by #6385, with reasons and live counts. */
const ADMISSIONS: Readonly<Record<string, { count: number; reason: string }>> =
	{
		"clients/sg-runner.ts|sgconfig": {
			count: 3,
			reason:
				"synthetic temp .sgconfig.yml for one inline rule (the issue's named sg-runner stay)",
		},
		"clients/sg-runner.ts|ruleDirs": {
			count: 1,
			reason:
				"synthetic temp ruleDirs for the one inline rule (the issue's named sg-runner stay)",
		},
		"clients/sg-runner.ts|rules-path": {
			count: 1,
			reason:
				"synthetic temp rules/ dir beside that inline rule (the issue's named sg-runner stay)",
		},
		"clients/tool-cwd.ts|sgconfig": {
			count: 2,
			reason:
				"ROOT_RULES marker literals for lsp:ast-grep (the issue's named tool-cwd stay)",
		},
		"scripts/lib/astgrep-self-scan.mjs|ast-grep-rules": {
			count: 1,
			reason:
				"repo-only governance self-scan suite dir (the issue's named astgrep-self-scan stay)",
		},
		"scripts/lib/astgrep-self-scan.mjs|sgconfig": {
			count: 2,
			reason:
				"repo-only governance self-scan sgconfig filename (the issue's named astgrep-self-scan stay)",
		},
		"scripts/lib/astgrep-self-scan.mjs|rules-path": {
			count: 1,
			reason:
				"repo-only governance self-scan suite rule directory (the issue's named astgrep-self-scan stay)",
		},
	};

/** Scan one already comment-blanked source (strings kept: needles are literals). */
function scanSource(rel: string, blanked: string): Hit[] {
	const hits: Hit[] = [];
	const lines = blanked.split(/\r?\n/);
	const astGrepContext =
		AST_GREP_CONTEXT.test(blanked) && !OTHER_RULE_FAMILY.test(blanked);
	const add = (token: string, index: number): void => {
		hits.push({
			file: rel,
			line: index + 1,
			token,
			text: (lines[index] ?? "").trim(),
		});
	};
	if (rel === "clients/sgconfig.ts") return hits;
	TOKENS.forEach(([token, pattern]) => {
		if (token === "rules-path" && !astGrepContext) return;
		pattern.lastIndex = 0;
		for (const match of blanked.matchAll(pattern)) {
			const index = blanked.slice(0, match.index ?? 0).split("\n").length - 1;
			add(token, index);
		}
	});
	// `getUserRuleRoot()` is the user rules root owner; a list built from it is
	// a second layout. Only ast-grep-context files are in scope (the
	// tree-sitter loader owns its own family and never mentions AstGrep code).
	if (astGrepContext) {
		for (const match of blanked.matchAll(/\bgetUserRuleRoot\s*\(/g)) {
			const index = blanked.slice(0, match.index ?? 0).split("\n").length - 1;
			add("getUserRuleRoot", index);
		}
	}
	return hits;
}

function scanTree(): { scanned: number; hits: Hit[] } {
	const roots = [
		...listSourceFiles(path.join(REPO_ROOT, "clients"), { skipTests: true }),
		...listSourceFiles(path.join(REPO_ROOT, "tools"), { skipTests: true }),
		path.join(REPO_ROOT, "scripts/lib/astgrep-self-scan.mjs"),
	];
	let scanned = 0;
	const hits: Hit[] = [];
	for (const file of roots) {
		scanned += 1;
		const rel = relativePosix(REPO_ROOT, file);
		const raw = fs.readFileSync(file, "utf8");
		hits.push(...scanSource(rel, stripSource(raw, { strings: "keep" })));
	}
	return { scanned, hits };
}

describe("ast-grep rule-directory list census (#6385)", () => {
	it(
		"refuses every private layout beside the owner, with reasoned admissions",
		() => {
			const { scanned, hits } = scanTree();
			assertNonEmptyScan("ast-grep rule-directory census files", scanned, 200);
			const byKey = new Map<string, number>();
			for (const hit of hits) {
				const key = `${hit.file}|${hit.token}`;
				byKey.set(key, (byKey.get(key) ?? 0) + 1);
			}
			const failures: string[] = [];
			for (const [key, count] of byKey) {
				const admission = ADMISSIONS[key];
				if (!admission) {
					failures.push(
						`unadmitted private ast-grep rule layout ${key} (${count}): ${hits
							.filter((h) => `${h.file}|${h.token}` === key)
							.map((h) => `L${h.line}: ${h.text}`)
							.join(" | ")}`,
					);
				} else if (admission.count !== count) {
					failures.push(
						`stale admission ${key}: expected ${admission.count} got ${count}`,
					);
				}
			}
			for (const key of Object.keys(ADMISSIONS)) {
				if (!byKey.has(key))
					failures.push(`stale admission ${key}: no live site`);
				if ((ADMISSIONS[key]?.reason.length ?? 0) < 12)
					failures.push(`admission ${key} needs a reason`);
			}
			expect(failures).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	const plants: ReadonlyArray<readonly [string, string]> = [
		[
			"alias",
			'const rulesDir = "ast-grep-rules"; const joinPath = path.join; joinPath(root, rulesDir);',
		],
		[
			"indirect call",
			'const collect = () => ["rules", "coderabbit"]; const dirs = collect(); path.join(root, dirs[0]);',
		],
		[
			"value reached through another binding",
			'const segment = "ruleDirs"; const config = segment; fn(config);',
		],
		[
			"computed unresolvable list",
			'const dir = ["ast", "grep", "rules"].join("-"); path.join(root, dir);',
		],
		[
			"privately built path join over rules",
			'const AstGrepLayout = path.join(cwd, "rules");',
		],
	];
	for (const [name, source] of plants) {
		it(`counts a plant the author did not design around: ${name}`, () => {
			const hits = scanSource("clients/plant.ts", source);
			expect(hits.length, source).toBeGreaterThan(0);
		});
	}

	it("ignores a needle quoted only in a comment", () => {
		expect(
			scanSource(
				"clients/plant.ts",
				stripSource('// path.join(root, "ast-grep-rules")\n', {
					strings: "keep",
				}),
			),
		).toEqual([]);
	});
});
