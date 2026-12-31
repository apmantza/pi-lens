/**
 * #6376 — file-kind extension classification is owned by `clients/file-kinds.ts`
 * (`KIND_EXTENSIONS`, `isFileKind`, `isCodeKindFile`, `isJstsFactFile`).
 *
 * The five migrated call sites (`workspace-modules.ts`, `dead-code-client.ts`,
 * `rust-client.ts`, `implicit-scope.ts`, `import-resolvers.ts`) delegate to
 * that owner, and the AST census below refuses any new private extension set,
 * extension array, extension regex, `endsWith(".<ext>")` check, or `extname`
 * call/alias/import anywhere in `clients/` outside reviewed baseline entries.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { afterEach, describe, expect, it } from "vitest";
import { KIND_EXTENSIONS } from "../../clients/file-kinds.js";
import { jsTsCandidatePaths } from "../../clients/review-graph/import-resolvers.js";
import { getModuleSourceFiles } from "../../clients/review-graph/workspace-modules.js";
import { censusSourceFiles, parseNodes } from "../support/ast-census.js";
import { assertNonEmptyScan, relativePosix } from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const OWNER_FILE = "clients/file-kinds.ts";

const ALL_REGISTERED_EXTS = new Set(
	Object.values(KIND_EXTENSIONS)
		.flat()
		.map((ext) => ext.toLowerCase()),
);

const EXT_REGEX_MATCHERS = [
	...[...ALL_REGISTERED_EXTS].map((ext) => {
		const raw = ext.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(`\\\\\\.(?:\\([^)]*\\b${raw}\\b|${raw}(?:\\$|\\b))`);
	}),
	/\\\.(?:\[cm\]\?)?(?:\[jt\]sx?|tsx?|jsx?)\??/,
];

interface Hit {
	file: string;
	line: number;
	token: string;
	text: string;
}

interface Admission {
	count: number;
	reason: string;
}

const PRE_EXISTING_EXTNAME =
	"pre-existing non-migrated extname usage outside #6376's five rows";
const PRE_EXISTING_EXT_ARRAY =
	"pre-existing tool/formatter/resolver extension table outside #6376's five rows";
const PRE_EXISTING_EXT_REGEX =
	"pre-existing regex matching specific extensions outside #6376's five rows";
const PRE_EXISTING_ENDSWITH =
	"pre-existing suffix check outside #6376's five rows";

/** Reviewed baseline sites outside `clients/file-kinds.ts`, with live counts. */
const ADMISSIONS: Readonly<Record<string, Admission>> = {
	"clients/cache-manager.ts|ext-regex": {
		count: 1,
		reason: "JSCPD_RESCAN_OTHER_EXTENSIONS paired with isJstsFactFile (#5446)",
	},
	"clients/dependency-checker.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/dispatch/dispatcher.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/cache/rule-cache.ts|ext-regex": {
		count: 1,
		reason: "rule-cache filename pattern (<lang>-rules-v<n>.json)",
	},
	"clients/diagnostic-logger.ts|ext-regex": {
		count: 1,
		reason: "JSONL diagnostic log filename pattern (/\\.jsonl$/)",
	},
	"clients/dispatch/integration.ts|ext-set": {
		count: 1,
		reason: "Set<FileKind>(getLspCapableKinds()) over semantic FileKind ids",
	},
	"clients/dispatch/rules/cors-wildcard.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/dispatch/rules/high-import-coupling.ts|ext-regex": {
		count: 1,
		reason: "pre-existing JS/TS entrypoint regex outside #6376's five rows",
	},
	"clients/dispatch/rules/no-commented-credentials.ts|ext-regex": {
		count: 2,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/dispatch/runners/ast-grep-napi.ts|ext-array": {
		count: 4,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/dispatch/runners/ast-grep-napi.ts|extname": {
		count: 3,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/dispatch/runners/cpp-check.ts|ext-set": {
		count: 4,
		reason: "C vs C++ source/header sub-classification within cxx",
	},
	"clients/dispatch/runners/cpp-check.ts|extname": {
		count: 1,
		reason: "C vs C++ source/header sub-classification within cxx",
	},
	"clients/dispatch/runners/elixir-check.ts|endsWith-ext": {
		count: 1,
		reason: PRE_EXISTING_ENDSWITH,
	},
	"clients/dispatch/runners/helm-lint.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/dispatch/runners/helm-render.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/dispatch/runners/javac.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/dispatch/runners/tree-sitter.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/dispatch/suppress-writer.ts|ext-set": {
		count: 1,
		reason: "hash-comment syntax selection across file types",
	},
	"clients/dispatch/suppress-writer.ts|extname": {
		count: 1,
		reason: "hash-comment syntax selection across file types",
	},
	"clients/file-role.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/finding-identity.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/formatters.ts|ext-array": {
		count: 18,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/formatters.ts|extname": {
		count: 3,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/formatters.ts|extname-import": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/generated-artifacts.ts|ext-regex": {
		count: 12,
		reason: "generated artifact filename patterns",
	},
	"clients/go-client.ts|extname": {
		count: 1,
		reason: "pre-existing Go check outside #6376's five migrated rows",
	},
	"clients/gone-importers.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/installer/index.ts|ext-regex": {
		count: 2,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/jscpd-client.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/language-key.ts|ext-array": {
		count: 1,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/language-key.ts|extname": {
		count: 2,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/language-key.ts|extname-import": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/language-profile.ts|ext-set": {
		count: 2,
		reason:
			"WARMUP_SOURCE_EXTS and WARMUP_CODE_EXTS derived directly from KIND_EXTENSIONS",
	},
	"clients/language-profile.ts|extname": {
		count: 1,
		reason: "WARMUP_SOURCE_EXTS lookup derived from KIND_EXTENSIONS",
	},
	"clients/language-registry.ts|ext-array": {
		count: 23,
		reason: "per-language tool capability registry entries",
	},
	"clients/language-registry.ts|ext-set": {
		count: 2,
		reason: "per-language tool capability registry derived sets",
	},
	"clients/line-alignment.ts|ext-set": {
		count: 1,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/log-cleanup.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/log-cleanup.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/lsp-status.ts|ext-set": {
		count: 1,
		reason: "Set(sessionKinds) over semantic FileKind ids",
	},
	"clients/lsp/client.ts|ext-set": {
		count: 1,
		reason: "LSP dynamic registration method Set (matched 'text' in args)",
	},
	"clients/lsp/file-changes.ts|extname": {
		count: 2,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/lsp/file-server-match.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/lsp/implicit-scope.ts|extname": {
		count: 2,
		reason: "remaining JS/TS helpers in implicit-scope outside #6376 Go row",
	},
	"clients/lsp/language.ts|ext-set": {
		count: 1,
		reason: "Set(getLspCapableKinds()) over semantic FileKind ids",
	},
	"clients/lsp/language.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/lsp/launch.ts|ext-regex": {
		count: 4,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/lsp/missing-modules.ts|endsWith-ext": {
		count: 1,
		reason: PRE_EXISTING_ENDSWITH,
	},
	"clients/lsp/server.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/lsp/servers/auxiliary.ts|ext-set": {
		count: 2,
		reason:
			"OPENGREP_KINDS and AST_GREP_KINDS sets derived from KIND_EXTENSIONS",
	},
	"clients/lsp/servers/jvm.ts|ext-array": {
		count: 1,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/lsp/servers/simple.ts|ext-array": {
		count: 1,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/lsp/servers/typescript.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/lsp/swallowed-creation.ts|ext-regex": {
		count: 1,
		reason: "pre-existing JS/TS declaration suffix regex outside #6376",
	},
	"clients/lsp/tsserver-sync.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/out-of-band-changes.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/package-manager.ts|ext-set": {
		count: 1,
		reason: "Windows PATHEXT candidate extension lookup set",
	},
	"clients/pipeline.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/project-diagnostics/scanner.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/read-expansion.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/read-expansion.ts|extname-import": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/review-graph/import-resolvers.ts|ext-array": {
		count: 3,
		reason:
			"ordered JS/TS candidate lists filtered by isJstsFactFile (2) plus shell resolver ladder ['.sh', '.bash'] (1)",
	},
	"clients/review-graph/import-resolvers.ts|extname": {
		count: 6,
		reason: "extension slicing and twin-preference key lookup after #6376",
	},
	"clients/review-graph/tsconfig-paths.ts|endsWith-ext": {
		count: 1,
		reason: PRE_EXISTING_ENDSWITH,
	},
	"clients/review-graph/tsconfig-paths.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/rules-scanner.ts|endsWith-ext": {
		count: 1,
		reason: PRE_EXISTING_ENDSWITH,
	},
	"clients/safe-spawn.ts|extname": {
		count: 1,
		reason: "command executable extension lookup on win32",
	},
	"clients/sfc-script.ts|extname": {
		count: 1,
		reason: "pre-existing SFC check (.vue/.svelte) outside #6376's five rows",
	},
	"clients/sgconfig.ts|ext-regex": {
		count: 2,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/shell-dialect.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/source-filter.ts|ext-array": {
		count: 10,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/source-filter.ts|ext-set": {
		count: 1,
		reason:
			"options.extensions override falling back to ALL_SCANNABLE_EXTENSIONS",
	},
	"clients/source-filter.ts|extname": {
		count: 5,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/spawn-timeout-cooldown.ts|extname": {
		count: 1,
		reason: "command executable extension lookup",
	},
	"clients/staged-delta.ts|ext-set": {
		count: 1,
		reason: "staged diff gap text Set (matched 'text' in args)",
	},
	"clients/startup-scan.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/startup-timing.ts|endsWith-ext": {
		count: 1,
		reason: PRE_EXISTING_ENDSWITH,
	},
	"clients/test-runner-client.ts|endsWith-ext": {
		count: 3,
		reason: PRE_EXISTING_ENDSWITH,
	},
	"clients/test-runner-client.ts|ext-array": {
		count: 1,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/test-runner-client.ts|ext-regex": {
		count: 4,
		reason: PRE_EXISTING_EXT_REGEX,
	},
	"clients/test-runner-client.ts|extname": {
		count: 2,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/todo-scanner.ts|ext-regex": {
		count: 2,
		reason:
			"pre-existing markdown and test/spec filename regexes outside #6376",
	},
	"clients/tool-config-presence.ts|ext-array": {
		count: 1,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/tool-config-presence.ts|extname": {
		count: 2,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/tool-policy.ts|ext-array": {
		count: 19,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/tool-policy.ts|ext-set": {
		count: 1,
		reason: "formatter-supported file extension set",
	},
	"clients/tool-policy.ts|extname": {
		count: 4,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/tool-policy.ts|extname-import": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/transcript-delivery.ts|ext-set": {
		count: 2,
		reason: "transcript block identifier sets (matched 'text' in args)",
	},
	"clients/tree-sitter-client.ts|ext-array": {
		count: 7,
		reason: PRE_EXISTING_EXT_ARRAY,
	},
	"clients/tree-sitter-query-loader.ts|endsWith-ext": {
		count: 3,
		reason: PRE_EXISTING_ENDSWITH,
	},
	"clients/tree-sitter-shared.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/tree-sitter-symbol-extractor.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/widget-state.ts|extname": {
		count: 1,
		reason: PRE_EXISTING_EXTNAME,
	},
	"clients/word-index.ts|ext-regex": {
		count: 1,
		reason: PRE_EXISTING_EXT_REGEX,
	},
};

function extractRegisteredExts(text: string): string[] {
	return [...text.matchAll(/["'`](\.[a-z0-9+]+)["'`]/gi)]
		.map((match) => match[1].toLowerCase())
		.filter((ext) => ALL_REGISTERED_EXTS.has(ext));
}

function classifyNode(rel: string, node: SgNode): Hit | undefined {
	const kind = node.kind();
	const line = node.range().start.line + 1;
	const text = node.text().slice(0, 80).replace(/\s+/g, " ");

	if (kind === "call_expression") {
		const fn = node.field("function")?.text() ?? "";
		if (/(?:^|\.)extname$/.test(fn)) {
			return { file: rel, line, token: "extname", text };
		}
		if (fn.endsWith(".endsWith") || fn.endsWith(".add")) {
			const arg = node.field("arguments")?.namedChildren()?.[0]?.text() ?? "";
			const unquoted = arg.replace(/^["'`]|["'`]$/g, "").toLowerCase();
			if (ALL_REGISTERED_EXTS.has(unquoted)) {
				return {
					file: rel,
					line,
					token: fn.endsWith(".add") ? "ext-set-add" : "endsWith-ext",
					text,
				};
			}
		}
		return undefined;
	}

	if (kind === "import_specifier" || kind === "export_specifier") {
		if (node.field("name")?.text() === "extname") {
			return { file: rel, line, token: "extname-import", text };
		}
		return undefined;
	}

	if (kind === "object_pattern") {
		const hasExtname = node
			.children()
			.some(
				(child) =>
					(child.kind() === "pair_pattern" &&
						child.field("key")?.text() === "extname") ||
					(child.kind() === "shorthand_property_identifier_pattern" &&
						child.text() === "extname"),
			);
		if (hasExtname) {
			return { file: rel, line, token: "extname-ref", text };
		}
		return undefined;
	}

	if (kind === "member_expression") {
		if (
			node.field("property")?.text() === "extname" &&
			node.parent()?.kind() !== "call_expression"
		) {
			return { file: rel, line, token: "extname-ref", text };
		}
		return undefined;
	}

	if (kind === "new_expression") {
		const ctor = node.field("constructor")?.text() ?? "";
		if (ctor === "Set" || ctor.startsWith("Set<")) {
			const args = node.field("arguments");
			const argText = args?.text() ?? "";
			const firstArg = args?.namedChildren()?.[0];
			const parentName = node.parent()?.field?.("name")?.text() ?? "";
			const unresolvableExtSet =
				firstArg !== undefined &&
				firstArg.kind() !== "array" &&
				(/(?:EXT|EXTENSION|SUFFIX|KIND)/i.test(parentName) ||
					/(?:ext|extension|suffix)/i.test(argText));
			if (extractRegisteredExts(argText).length > 0 || unresolvableExtSet) {
				return { file: rel, line, token: "ext-set", text };
			}
		}
		if (ctor === "RegExp") {
			const args = node.field("arguments");
			const argText = (args?.text() ?? "").toLowerCase();
			const parentName = node.parent()?.field?.("name")?.text() ?? "";
			if (
				EXT_REGEX_MATCHERS.some((re) => re.test(argText)) ||
				/(?:EXT|EXTENSION|SUFFIX)/i.test(parentName)
			) {
				return { file: rel, line, token: "ext-regex", text };
			}
		}
		return undefined;
	}

	if (kind === "array") {
		const parent = node.parent();
		const inSetCtor =
			parent?.kind() === "arguments" &&
			parent.parent()?.kind() === "new_expression" &&
			/^Set(?:<|$)/.test(parent.parent()?.field("constructor")?.text() ?? "");
		if (!inSetCtor && extractRegisteredExts(node.text()).length >= 2) {
			return { file: rel, line, token: "ext-array", text };
		}
		return undefined;
	}

	if (kind === "regex") {
		const body = node.text().toLowerCase();
		if (EXT_REGEX_MATCHERS.some((re) => re.test(body))) {
			return { file: rel, line, token: "ext-regex", text };
		}
	}

	return undefined;
}

function scanSource(rel: string, source: string): Hit[] {
	if (rel === OWNER_FILE) return [];
	const hits: Hit[] = [];
	for (const node of parseNodes(source)) {
		const hit = classifyNode(rel, node);
		if (hit) hits.push(hit);
	}
	return hits;
}

function scanClients(): { scanned: number; hits: Hit[] } {
	const files = censusSourceFiles([path.join(REPO_ROOT, "clients")], {
		extensions: [".ts", ".js"],
		skipTests: true,
	});
	const hits: Hit[] = [];
	for (const file of files) {
		const rel = relativePosix(REPO_ROOT, file);
		if (rel === OWNER_FILE) continue;
		hits.push(...scanSource(rel, fs.readFileSync(file, "utf8")));
	}
	return { scanned: files.length - 1, hits };
}

describe("shared file-kinds routing (#6376)", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("discovers Java, C#, Kotlin, PHP, Swift, SFC, and Helm template sources in module walks", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6376-"));
		tempDirs.push(root);
		const expected = [
			"Main.java",
			"Program.cs",
			"App.kt",
			"index.php",
			"App.swift",
			"main.py",
			"main.ts",
			"App.vue",
			"App.svelte",
			"chart/templates/deployment.yaml",
		];
		fs.mkdirSync(path.join(root, "chart", "templates"), { recursive: true });
		fs.writeFileSync(path.join(root, "chart", "Chart.yaml"), "name: demo\n");
		for (const rel of [...expected, "notes.txt"]) {
			fs.writeFileSync(path.join(root, rel), "");
		}

		const found = getModuleSourceFiles(root, 100).map((file) =>
			path.relative(root, file).replace(/\\/g, "/"),
		);
		for (const rel of expected) {
			expect(found).toContain(rel);
		}
		expect(found).not.toContain("notes.txt");
		expect(found).not.toContain("chart/Chart.yaml");
	});

	it.each([
		{ specifier: "./foo.TS", stem: "foo.ts" },
		{ specifier: "./foo.MJS", stem: "foo.mts" },
		{ specifier: "./types.d.ts", stem: "types.d.ts" },
		// Intentional change from JS_TS_EXT_RE: `path.extname(".ts") === ""`, so a
		// dotfile literally named `.ts` stays intact instead of stripping to `""`.
		{ specifier: ".ts", stem: ".ts" },
		{ specifier: "./foo.ts?raw", stem: "foo.ts?raw" },
		{ specifier: "./foo.ts#hash", stem: "foo.ts#hash" },
	])(
		"pins jsTsCandidatePaths stripping behavior for $specifier",
		({ specifier, stem }) => {
			const importer = "/repo/src/index.ts";
			const candidates = jsTsCandidatePaths(importer, specifier).map((c) =>
				c.replace(/\\/g, "/"),
			);
			expect(candidates.some((c) => c.endsWith(`/${stem}`))).toBe(true);
			if (specifier === "./foo.TS" || specifier === "./foo.MJS") {
				expect(candidates.some((c) => c.endsWith("/foo.ts"))).toBe(true);
			}
			if (specifier === ".ts") {
				expect(candidates.some((c) => c.endsWith("/repo/src/index.ts"))).toBe(
					false,
				);
				expect(candidates.some((c) => c.endsWith("/repo/src/.ts"))).toBe(true);
				// Because `path.extname(".ts") === ""`, stripping leaves `.ts` intact,
				// so candidate generation appends `.ts` onto the unstripped dotfile name.
				expect(candidates.some((c) => c.endsWith("/repo/src/.ts.ts"))).toBe(
					true,
				);
			}
		},
	);

	it(
		"refuses unadmitted private extension sets, regexes, suffix checks, and extname uses across clients/",
		() => {
			const { scanned, hits } = scanClients();
			assertNonEmptyScan("file-kind bypass census files", scanned, 200);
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
						`unadmitted file-kind bypass ${key} (${count}): ${hits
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
			for (const [key, admission] of Object.entries(ADMISSIONS)) {
				if (!byKey.has(key)) {
					failures.push(`stale admission ${key}: no live site`);
				}
				if (admission.reason.length < 12) {
					failures.push(`admission ${key} needs a descriptive reason`);
				}
			}
			expect(failures).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it.each([
		["typed Set", 'const S = new Set<string>([".java"]);'],
		["renamed extension Set", 'const EXT = new Set([".rb", ".lua"]);'],
		["unresolvable extension Set", "const EXTS = new Set(loadExts());"],
		["unresolvable returned Set", "const kinds = new Set(loadExts());"],
		["incremental Set.add", 'const s = new Set<string>(); s.add(".java");'],
		["optional-chained extname", 'path.extname(p)?.toLowerCase() === ".go";'],
		["endsWith registered extension", 'p.toLowerCase().endsWith(".go");'],
		[
			"switch over extname variable",
			'const ext = path.extname(p).toLowerCase(); switch (ext) { case ".java": break; }',
		],
		["extension regex literal", "const RE = /\\.(py|rb)$/i;"],
		["generic JS/TS regex literal", "const RE = /\\.[cm]?[jt]sx?$/i;"],
		["nested test/spec JS/TS regex", "const RE = /\\.(test|spec)\\.[jt]sx?$/;"],
		[
			"constructed extension RegExp",
			'const FILE_RE = new RegExp("\\\\.(java|kt)$");',
		],
		["aliased extname reference", "const getExt = path.extname; getExt(p);"],
		[
			"destructured extname alias",
			"const { extname: getExt } = path; getExt(p);",
		],
		["re-exported extname", 'export { extname } from "node:path";'],
		[
			"renamed extname import",
			'import { extname as getExt } from "node:path"; getExt(p);',
		],
		["plain extension array", 'const LIST = [".java", ".kt"];'],
	])("catches synthetic bypass plant: %s", (_name, source) => {
		expect(scanSource("clients/plant.ts", source).length).toBeGreaterThan(0);
	});

	it("ignores owner calls and commented-out extension checks", () => {
		const safe = [
			'// const S = new Set([".java"]); path.extname(p) === ".go";',
			'import { isCodeKindFile, isFileKind, isJstsFactFile } from "./file-kinds.js";',
			'export const ok = (p: string) => isCodeKindFile(p) || isFileKind(p, "go") || isJstsFactFile(p);',
		].join("\n");
		expect(scanSource("clients/safe.ts", safe)).toEqual([]);
	});
});
