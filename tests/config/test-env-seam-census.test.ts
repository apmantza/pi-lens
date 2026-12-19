/**
 * #6008 census: every test-only environment read lives in the seam
 * (`clients/env-utils.ts`) or is a named production exception there.
 *
 * Scans shipped runtime sources (tsconfig.dist.json include) after blanking
 * comments, so a comment or string cannot satisfy or trip the census.
 *
 * ## Fail closed: allowlist the read forms, not the bad spellings
 *
 * The first classifier enumerated bad spellings (templates, aliases,
 * destructuring) and missed a new one two rounds running. This one allows
 * only a direct read off `process.env` with a literal name:
 * `process.env.<LITERAL>` or `process.env["<LITERAL>"]` (single quotes, the
 * literal `process["env"]` spelling and `globalThis.process.env` included).
 * Every other occurrence of the environment object — cast, `as`/`satisfies`,
 * parenthesized, non-null, argument, assigned alias, spread, destructuring,
 * template or computed key — is a hit, and a bare `process` escaping into a
 * binding is a hit too because it aliases the same object. A hit passes only
 * through a named admission in ADMITTED_ENV_ESCAPES (file + hit name + exact
 * line anchor, with a reason); a raw test-only literal read is never admitted.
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

const ADMITTED_ENV_ESCAPES: ReadonlyArray<{
	file: string;
	name: string;
	anchor: string;
	reason: string;
}> = [
	{
		file: "clients/debug-handles.ts",
		name: "<escape-process:as_expression>",
		anchor:
			"safeGetActiveResourcesInfo :: process as unknown as { getActiveResourcesInfo?: () => string[] }",
		reason:
			"widens the process object type to reach Node's getActiveResourcesInfo; never reads the env map",
	},
	{
		file: "clients/debug-handles.ts",
		name: "<escape-process:arguments>",
		anchor:
			'safeGetActiveResourcesInfo :: return typeof fn === "function" ? fn.call(process) : [];',
		reason:
			"passes the process object as this to fn.call for getActiveResourcesInfo; no env read",
	},
	{
		file: "clients/dispatch/runners/pyright.ts",
		name: "<escape:arguments>",
		anchor:
			"run :: const env = augmentPythonEnvironment(process.env, pythonEnvironment);",
		reason:
			"merges the ambient environment with the project Python environment for the spawn",
	},
	{
		file: "clients/dispatch/runners/utils/runner-helpers.ts",
		name: "<escape:arguments>",
		anchor: "resolveAdoptedRootCommand :: process.env,",
		reason:
			"passes ambient env to resolveWindowsCommandForEnvironment for a command lookup",
	},
	{
		file: "clients/dispatch/runners/utils/runner-helpers.ts",
		name: "<escape:spread_element>",
		anchor: "getManagedToolEnvironment :: env = { ...process.env };",
		reason: "fallback ambient env copy when the installer module cannot load",
	},
	{
		file: "clients/dispatch/runners/utils/runner-helpers.ts",
		name: "<escape:arguments>",
		anchor:
			"findBoundPathCommand :: const env = trustScopedEnvironment(process.env, cwd);",
		reason: "scopes the ambient env under project trust before searching PATH",
	},
	{
		file: "clients/git-guard.ts",
		name: "<computed:name>",
		anchor:
			"resolveCommitScope :: if (GIT_RETARGETING_ENV.some((name) => process.env[name])) return undefined;",
		reason: "reads GIT_RETARGETING_ENV, a static list of git env names",
	},
	{
		file: "clients/installer/index.ts",
		name: "<computed:home.env>",
		anchor:
			"runtimeHomeVerdict :: const root = home ? process.env[home.env] : undefined;",
		reason:
			"reads ARCHIVE_RUNTIME_HOMES (JAVA_HOME etc.), a static map of runtime homes",
	},
	{
		file: "clients/installer/index.ts",
		name: "<escape:binary_expression>",
		anchor:
			"installPipTool :: ? { ...(env ?? process.env), ...pipConstraintEnv }",
		reason:
			"falls back to ambient env when no caller env is supplied, before merging pip constraints",
	},
	{
		file: "clients/installer/index.ts",
		name: "<escape:spread_element>",
		anchor:
			"installPipTool :: const privateEnv = { ...process.env, PYTHONUSERBASE: privateBase };",
		reason: "builds the private install env from ambient env overrides",
	},
	{
		file: "clients/installer/index.ts",
		name: "<escape:spread_element>",
		anchor: "getToolEnvironment :: ...process.env,",
		reason: "augments the tool PATH over a copy of ambient env",
	},
	{
		file: "clients/instance-reaper.ts",
		name: "<escape:required_parameter>",
		anchor:
			"orphanBackstopSchedulingDisabled :: env: NodeJS.ProcessEnv = process.env,",
		reason: "default ambient env parameter for the orphan backstop user knob",
	},
	{
		file: "clients/lens-config.ts",
		name: "<computed:spec.env>",
		anchor:
			'resolvePiLensFlagWithSource :: if (spec?.env && process.env[spec.env] === "1") {',
		reason: "reads the env name on a registered lens flag spec",
	},
	{
		file: "clients/log-rotation-limits.ts",
		name: "<computed:name>",
		anchor: "readLimitFromEnv :: const raw = process.env[name];",
		reason: "reads a LOG_LIMIT_ENVS name supplied by the log-limit owner",
	},
	{
		file: "clients/lsp/config.ts",
		name: "<escape:spread_element>",
		anchor:
			"spawn :: env: config.env ? { ...process.env, ...config.env } : process.env,",
		reason: "builds the spawn env from ambient env plus the server config env",
	},
	{
		file: "clients/lsp/config.ts",
		name: "<escape:ternary_expression>",
		anchor:
			"spawn :: env: config.env ? { ...process.env, ...config.env } : process.env,",
		reason: "passes the ambient env when no server config env overrides it",
	},
	{
		file: "clients/lsp/config.ts",
		name: "<escape:spread_element>",
		anchor:
			"spawn :: env: override.env ? { ...process.env, ...override.env } : process.env,",
		reason: "builds the spawn env from ambient env plus the override env",
	},
	{
		file: "clients/lsp/config.ts",
		name: "<escape:ternary_expression>",
		anchor:
			"spawn :: env: override.env ? { ...process.env, ...override.env } : process.env,",
		reason: "passes the ambient env when no override env overrides it",
	},
	{
		file: "clients/lsp/launch.ts",
		name: "<escape:arguments>",
		anchor:
			'sessionRepositoryHoldsCompiler :: const found = findBinaryOnPath("tsc", process.env, cwd);',
		reason:
			"passes the ambient env to the tsc PATH lookup before trust scoping",
	},
	{
		file: "clients/lsp/launch.ts",
		name: "<escape:spread_element>",
		anchor:
			"launchLSP :: const mergedEnv = { ...process.env, ...options.env };",
		reason: "merges ambient env with explicit LSP launch options",
	},
	{
		file: "clients/lsp/lombok.ts",
		name: "<escape:required_parameter>",
		anchor: "resolveLombokJar :: env: NodeJS.ProcessEnv = process.env,",
		reason:
			"default ambient env for resolveLombokJar (user knobs LOMBOK_JAR and PI_LENS_JAVA_LOMBOK)",
	},
	{
		file: "clients/lsp/lombok.ts",
		name: "<escape:required_parameter>",
		anchor:
			"resolveLombokJavaAgentArg :: baseEnv: NodeJS.ProcessEnv = process.env,",
		reason:
			"default ambient env for resolveLombokJavaAgentArg, same user knobs",
	},
	{
		file: "clients/lsp/lombok.ts",
		name: "<escape:required_parameter>",
		anchor:
			"createLombokJdtlsArgs :: baseEnv: NodeJS.ProcessEnv = process.env,",
		reason: "default ambient env for createLombokJdtlsArgs, same user knobs",
	},
	{
		file: "clients/lsp/servers/jvm.ts",
		name: "<computed:GROOVY_LANGUAGE_SERVER_JAR_ENV>",
		anchor: "spawn :: const jar = process.env[GROOVY_LANGUAGE_SERVER_JAR_ENV];",
		reason: "reads GROOVY_LANGUAGE_SERVER_JAR_ENV, a single user override knob",
	},
	{
		file: "clients/package-manager.ts",
		name: "<escape:arguments>",
		anchor:
			"isAvailable :: env: NodeJS.ProcessEnv = trustScopedEnvironment(process.env),",
		reason:
			"default env for the package-manager probe, trust-scoped ambient env",
	},
	{
		file: "clients/package-manager.ts",
		name: "<escape:arguments>",
		anchor: "allAvailableGlobalBinDirs :: process.env,",
		reason:
			"scopes the ambient env under project trust before searching global bin dirs",
	},
	{
		file: "clients/package-manager.ts",
		name: "<escape:arguments>",
		anchor:
			"allAvailableGlobalBinDirs :: Object.keys(process.env).map((key) => [key, scopedEnv[key]]),",
		reason:
			"copies the ambient env key list and replaces keys with trust-scoped values",
	},
	{
		file: "clients/python-ambient-environment.ts",
		name: "<escape:required_parameter>",
		anchor:
			"hasAmbientPythonEnvironment :: env: NodeJS.ProcessEnv = process.env,",
		reason: "default ambient env for the ambient Python environment detector",
	},
	{
		file: "clients/runtime-session.ts",
		name: "<escape:pair>",
		anchor: "handleSessionStart :: env: process.env,",
		reason:
			"passes the ambient env object to shouldForceFirstSessionQuick, which reads two named knobs",
	},
	{
		file: "clients/safe-spawn.ts",
		name: "<escape:spread_element>",
		anchor:
			'getSpawnEnvironment :: const ambient = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };',
		reason: "copies ambient env for the spawn seam and pins GIT_OPTIONAL_LOCKS",
	},
	{
		file: "clients/safe-spawn.ts",
		name: "<escape:required_parameter>",
		anchor: "trustScopedSearchPath :: env: NodeJS.ProcessEnv = process.env,",
		reason: "default ambient env for trustScopedSearchPath, a PATH lookup",
	},
	{
		file: "clients/sg-runner.ts",
		name: "<escape-process:variable_declarator>",
		anchor: "probePlatformPackageBinary :: const { platform, arch } = process;",
		reason:
			"destructures platform and arch from the process object for the CLI package suffix; no env read",
	},
	{
		file: "clients/test-runner-client.ts",
		name: "<escape:arguments>",
		anchor:
			"resolveExec :: env: augmentPythonEnvironment(process.env, pythonEnvironment),",
		reason:
			"merges ambient env with the detected Python environment for pytest",
	},
	{
		file: "clients/test-runner-client.ts",
		name: "<escape:spread_element>",
		anchor: "resolveExec :: ...process.env,",
		reason: "copies ambient env and sets PYTHONPATH for the pytest spawn",
	},
	{
		file: "clients/zizmor-config.ts",
		name: "<computed:key>",
		anchor:
			"resolveGitHubToken :: const fromEnv = envKeys.map((key) => process.env[key]).find(Boolean);",
		reason:
			"reads the fixed GitHub token env names passed by the token resolver",
	},
	{
		file: "mcp/build-staleness.ts",
		name: "<escape:required_parameter>",
		anchor:
			"stalenessCheckEnabled :: env: Record<string, string | undefined> = process.env,",
		reason: "default ambient env for the warm staleness user knob",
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

/** A quote-delimited string literal's value; templates and expressions are undefined. */
function stringLiteralValue(
	node: SgNode | null | undefined,
): string | undefined {
	if (!node) return undefined;
	if (String(node.kind()) !== "string") return undefined;
	const text = node.text();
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

/** The `process` object, directly or through its global spellings. */
function isProcessObject(node: SgNode | null | undefined): boolean {
	if (!node) return false;
	const kind = String(node.kind());
	if (kind === "identifier") return node.text() === "process";
	if (kind !== "member_expression") return false;
	const object = node.field("object");
	const property = node.field("property");
	return (
		Boolean(object) &&
		String(object?.kind()) === "identifier" &&
		["globalThis", "global", "self"].includes(object?.text() ?? "") &&
		Boolean(property) &&
		String(property?.kind()) === "property_identifier" &&
		property?.text() === "process"
	);
}

/** `process.env` or the literal `process["env"]` spelling. */
function isEnvObject(node: SgNode): boolean {
	const kind = String(node.kind());
	if (kind === "member_expression") {
		const property = node.field("property");
		return (
			Boolean(property) &&
			String(property?.kind()) === "property_identifier" &&
			property?.text() === "env" &&
			isProcessObject(node.field("object"))
		);
	}
	if (kind === "subscript_expression") {
		return (
			isProcessObject(node.field("object")) &&
			stringLiteralValue(node.field("index")) === "env"
		);
	}
	return false;
}

function normalizeText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Nearest enclosing named declaration, so two same-text lines stay distinct sites. */
function enclosingDeclarationName(node: SgNode): string {
	let parent = node.parent();
	while (parent) {
		const kind = String(parent.kind());
		if (
			kind === "function_declaration" ||
			kind === "method_definition" ||
			kind === "class_declaration"
		) {
			const name = parent.field("name");
			if (name) return name.text();
		}
		parent = parent.parent();
	}
	return "";
}

export interface TestEnvReadHit {
	line: number;
	/** Test-only variable name, or `<computed:…>` / `<escape:…>`. */
	name: string;
	/** Normalized site line, prefixed by the enclosing declaration name. */
	anchor: string;
}

export function scanTestEnvReads(source: string): TestEnvReadHit[] {
	const code = stripSource(source, { strings: "keep" });
	const codeLines = code.split("\n");
	const nodes = parseNodes(code);
	const hits: TestEnvReadHit[] = [];
	const push = (node: SgNode, name: string): void => {
		const line = node.range().start.line + 1;
		const lineText = normalizeText(codeLines[line - 1] ?? "");
		const owner = enclosingDeclarationName(node);
		hits.push({
			line,
			name,
			anchor: owner ? `${owner} :: ${lineText}` : lineText,
		});
	};
	for (const node of nodes) {
		const kind = String(node.kind());
		if (isEnvObject(node)) {
			const parent = node.parent();
			const parentKind = parent ? String(parent.kind()) : "";
			if (
				parent &&
				parentKind === "member_expression" &&
				parent.field("object")?.id() === node.id()
			) {
				const property = parent.field("property");
				if (property && String(property.kind()) === "property_identifier") {
					const name = property.text();
					if (isTestName(name)) push(node, name);
					continue;
				}
				push(node, `<escape:${parentKind}>`);
				continue;
			}
			if (
				parent &&
				parentKind === "subscript_expression" &&
				parent.field("object")?.id() === node.id()
			) {
				const index = parent.field("index");
				const literal = stringLiteralValue(index);
				if (literal !== undefined) {
					if (isTestName(literal)) push(node, literal);
					continue;
				}
				const indexText = index ? index.text().trim() : "";
				if (
					index &&
					String(index.kind()) === "template_string" &&
					!indexText.includes("${")
				) {
					const name = indexText.slice(1, -1);
					push(node, isTestName(name) ? name : `<computed:${indexText}>`);
					continue;
				}
				push(node, `<computed:${indexText}>`);
				continue;
			}
			push(node, `<escape:${parentKind || "expression"}>`);
			continue;
		}
		if (kind !== "identifier" || node.text() !== "process") continue;
		const parent = node.parent();
		if (!parent) continue;
		const parentKind = String(parent.kind());
		if (
			(parentKind === "member_expression" ||
				parentKind === "subscript_expression") &&
			parent.field("object")?.id() === node.id()
		) {
			if (parentKind === "subscript_expression") {
				const index = parent.field("index");
				if (stringLiteralValue(index) !== "env") {
					push(node, `<computed-process:${index ? index.text().trim() : ""}>`);
				}
			}
			continue;
		}
		if (
			parentKind === "unary_expression" &&
			parent.field("operator")?.text() === "typeof"
		)
			continue;
		push(node, `<escape-process:${parentKind}>`);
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
			const admittedKeys = new Set<string>();
			for (const row of ADMITTED_ENV_ESCAPES) {
				const key = `${row.file}|${row.name}|${row.anchor}`;
				if (admittedKeys.has(key)) problems.push(`duplicate admission: ${key}`);
				admittedKeys.add(key);
				if (row.reason.trim().length < 12)
					problems.push(`admission without a reason: ${key}`);
			}
			const usedAdmissions = new Set<string>();
			const seenHits = new Set<string>();
			for (const abs of files) {
				const rel = relativePosix(ROOT, abs);
				if (rel === OWNER) continue;
				const src = fs.readFileSync(abs, "utf8");
				for (const hit of scanTestEnvReads(src)) {
					if (!hit.name.startsWith("<")) {
						problems.push(`${rel}:${hit.line} raw test-only read ${hit.name}`);
						continue;
					}
					const key = `${rel}|${hit.name}|${hit.anchor}`;
					if (seenHits.has(key)) {
						problems.push(
							`ambiguous env occurrence (same anchor twice): ${key}`,
						);
						continue;
					}
					seenHits.add(key);
					if (!admittedKeys.has(key)) {
						problems.push(`${rel}:${hit.line} ${hit.name} (${hit.anchor})`);
						continue;
					}
					usedAdmissions.add(key);
				}
			}
			for (const key of admittedKeys) {
				if (!usedAdmissions.has(key))
					problems.push(`stale env admission: ${key}`);
			}
			expect(
				problems,
				`Read test-only env vars through clients/env-utils.ts testOnly* helpers, or admit a non-test escape with a reason:\n${problems.join("\n")}`,
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it.each([
		[
			"nested object destructure",
			"const { a: { PI_LENS_TEST_X } } = process.env;",
		],
		[
			"as-typed alias",
			"const env = process.env as NodeJS.ProcessEnv; const a = env.PI_LENS_TEST_X;",
		],
		[
			"double as alias",
			"const env = process.env as unknown as NodeJS.ProcessEnv; const a = env.PI_LENS_TEST_X;",
		],
		[
			"satisfies alias",
			"const env = process.env satisfies NodeJS.ProcessEnv; const a = env.PI_LENS_TEST_X;",
		],
		[
			"parenthesized alias",
			"const env = (process.env); const a = env.PI_LENS_TEST_X;",
		],
		[
			"non-null alias",
			"const env = process.env!; const a = env.PI_LENS_TEST_X;",
		],
		[
			"array destructure alias",
			"const [env] = [process.env]; const a = env.PI_LENS_TEST_X;",
		],
		[
			"helper parameter read",
			"function read(env) { return env.PI_LENS_TEST_X; } const a = read(process.env);",
		],
		[
			"destructure default alias",
			"const { env = process.env } = {}; const a = env.PI_LENS_TEST_X;",
		],
		[
			"template interpolation prefix",
			"const suffix = read(); const a = process.env[`PI_LENS_${suffix}`];",
		],
		[
			"template interpolation suffix",
			"const pre = read(); const a = process.env[`${pre}_TEST_X`];",
		],
		[
			"template interpolation TEST_ prefix",
			"const s = read(); const a = process.env[`PI_LENS_TEST_${s}`];",
		],
		[
			"concatenated literal key",
			'const a = process.env["PI_LENS_" + "TEST_X"];',
		],
		[
			"concatenated variable key",
			'const s = read(); const a = process.env["PI_LENS_TEST_" + s];',
		],
		[
			"const-bound bracket key",
			'const KEY = "HOME"; const a = process.env[KEY];',
		],
		["unbound bracket key", "const key = pick(); const a = process.env[key];"],
		["top-level destructure", "const { PI_LENS_TEST_X } = process.env;"],
		[
			"destructure inside function",
			"function f() { const { PI_LENS_TEST_X } = process.env; return PI_LENS_TEST_X; }",
		],
		[
			"destructure inside if block",
			"if (x) { const { PI_LENS_TEST_X } = process.env; }",
		],
		[
			"destructure inside nested blocks",
			"function f() { if (x) { { const { PI_LENS_TEST_X } = process.env; } } }",
		],
		[
			"aliased declaration",
			"const env = process.env; const a = env.PI_LENS_TEST_X;",
		],
		[
			"alias assigned after declaration",
			"let env; env = process.env; const a = env.PI_LENS_TEST_X;",
		],
		[
			"destructure from process alias",
			"const env = process.env; const { PI_LENS_TEST_X } = env;",
		],
		[
			"alias as function parameter default",
			"function f(env = process.env) { return env.PI_LENS_TEST_X; }",
		],
		[
			"alias with computed key",
			"const env = process.env; const k = pick(); const a = env[k];",
		],
		[
			"indirect helper parameter shadowing a literal",
			'const name = "OTHER_KEY"; function readEnv(name) { return process.env[name]; } const a = readEnv("PI_LENS_TEST_X");',
		],
		[
			"indirect helper over an alias",
			'const env = process.env; function readEnv(n) { return env[n]; } const a = readEnv("PI_LENS_TEST_X");',
		],
		[
			"template key without substitution for a non-test name",
			"const a = process.env[`HOME`];",
		],
	] as ReadonlyArray<readonly [string, string]>)(
		"fails closed on the %s form",
		(_label, source) => {
			expect(scanTestEnvReads(source).length).toBeGreaterThan(0);
		},
	);

	it.each([
		["literal member read", "const a = process.env.HOME;"],
		["double-quoted bracket read", 'const a = process.env["HOME"];'],
		["single-quoted bracket read", "const a = process.env['HOME'];"],
		["optional literal member read", "const a = process.env?.HOME;"],
		["globalThis literal read", "const a = globalThis.process.env.HOME;"],
		["bracket env literal read", 'const a = process["env"].HOME;'],
		["typeof process guard", 'const has = typeof process !== "undefined";'],
		["comment mention", "// process.env.PI_LENS_TEST_X"],
		["string mention", 'const s = "process.env.PI_LENS_TEST_X";'],
	] as ReadonlyArray<readonly [string, string]>)(
		"admits the %s",
		(_label, source) => {
			expect(scanTestEnvReads(source)).toEqual([]);
		},
	);

	it("flags a raw test-only read through an allowed literal form, never admits it", () => {
		expect(
			scanTestEnvReads(
				'const a = process.env.PI_LENS_TEST_X; const b = process.env["PI_LENS_TEST_X"]; const c = process.env?.PI_LENS_TEST_X;',
			).map((h) => h.name),
		).toEqual(["PI_LENS_TEST_X", "PI_LENS_TEST_X", "PI_LENS_TEST_X"]);
	});

	it("treats any non-adjacent or computed form as a hit, allowlist not spelling list", () => {
		for (const source of [
			"const env = process.env; const a = env.PI_LENS_TEST_X;",
			'const env = process["env"]; const a = env.PI_LENS_TEST_X;',
			"const env = process.env as NodeJS.ProcessEnv; const a = env.PI_LENS_TEST_X;",
			"const { env } = process; const a = env.PI_LENS_TEST_X;",
			"const p = process; const a = p.env.PI_LENS_TEST_X;",
			"const e = { ...process.env };",
			"f(process.env);",
			"const o = { env: process.env };",
			'const KEY = "HOME"; const a = process.env[KEY];',
			"const a = process.env[`PI_LENS_${suffix}`];",
			'const a = process.env["PI_LENS_" + "TEST_X"];',
		]) {
			expect(scanTestEnvReads(source).length, source).toBeGreaterThan(0);
		}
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
		).toEqual(["<escape:variable_declarator>"]);
		expect(
			scanTestEnvReads(
				'const KEY = "PI_LENS_TEST_X"; const a = process.env[KEY];',
			).map((h) => h.name),
		).toEqual(["<computed:KEY>"]);
		expect(
			scanTestEnvReads('const KEY = "HOME"; const a = process.env[KEY];').map(
				(h) => h.name,
			),
		).toEqual(["<computed:KEY>"]);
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
			scanTestEnvReads("const a = process.env[`PI_LENS_TEST_X`];").map(
				(h) => h.name,
			),
		).toEqual(["PI_LENS_TEST_X"]);
		expect(
			scanTestEnvReads("const a = process.env[`HOME`];").map((h) => h.name),
		).toEqual(["<computed:`HOME`>"]);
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
