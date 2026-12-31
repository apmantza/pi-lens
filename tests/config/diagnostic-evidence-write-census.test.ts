// flake-shape: real-process-spawn — the #6230 I4 owner census asks the TypeScript checker for the owner state's flows, which runs only as the typescript 7 native process; the AST spelling census before it failed three rounds (#6291)
/**
 * #6230 I4: the evidence owner reads no server identity. A server's departure
 * from an LSP rule reaches the reading only as `LSPClientState.answerRules`,
 * resolved outside the owner from declared deviations (`answerRulesFor`).
 *
 * The #6234 write census that lived here was removed by the scope update
 * (defect shape 33): the evidence fields are private behind named operations,
 * so `tsc` holds the write boundary. The one boundary `tsc` cannot hold is the
 * test-only writer export `_evidenceStateForTests`, so a static guard below
 * refuses every production import, re-export and dynamic import of it.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { parseSync } from "oxc-parser";
import { beforeAll, describe, expect, it } from "vitest";
import { LSP_SERVERS } from "../../clients/lsp/server.js";
import {
	type OwnerCensus,
	type OwnerHit,
	type OwnerPolicy,
	runOwnerCensus,
} from "../support/evidence-owner-census.js";
import {
	assertNonEmptyScan,
	lineOf,
	listSourceFiles,
	readWalkedFile,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

const OWNER_FILE = "clients/lsp/diagnostic-evidence.ts";
const ownerSource = readWalkedFile(path.join(root, OWNER_FILE)) ?? "";

const EVIDENCE_MODULE = "diagnostic-evidence";
const EVIDENCE_MODULE_SPECIFIER =
	/(?:^|\/)diagnostic-evidence(?:\.[cm]?[jt]s)?$/;
const TEST_ONLY_EXPORT = /^_[A-Za-z0-9]*ForTests$/;

/** Do two module specifiers name the diagnostics evidence owner module? */
function namesEvidenceModule(specifier: string): boolean {
	return EVIDENCE_MODULE_SPECIFIER.test(specifier);
}

/** Every test-only writer the evidence owner exports, read from its source. */
function evidenceWriterExports(source: string): Set<string> {
	const code = stripSource(source, { strings: "blank" });
	const names = new Set<string>();
	for (const match of code.matchAll(
		/\bexport\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+(_[A-Za-z0-9]*ForTests)\b/g,
	)) {
		const name = match[1];
		if (name && TEST_ONLY_EXPORT.test(name)) names.add(name);
	}
	for (const match of code.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
		const body = match[1] ?? "";
		for (const raw of body.split(",")) {
			const part = raw.trim().replace(/^type\s+/, "");
			if (!part) continue;
			const [imported = "", local] = part
				.split(/\s+as\s+/)
				.map((name) => name.trim());
			for (const name of [imported, local]) {
				if (name && TEST_ONLY_EXPORT.test(name)) names.add(name);
			}
		}
	}
	return names;
}

interface AstNode {
	readonly type: string;
	readonly start: number;
	readonly [key: string]: unknown;
}

function astNode(value: unknown): value is AstNode {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { type?: unknown }).type === "string"
	);
}

/** A string literal's parser-decoded value, or undefined for any other node. */
function literalString(node: unknown): string | undefined {
	if (!astNode(node) || node.type !== "Literal") return undefined;
	return typeof node.value === "string" ? node.value : undefined;
}

/** An identifier or quoted literal's parser-decoded name. */
function nodeName(node: unknown): string | undefined {
	if (!astNode(node)) return undefined;
	if (node.type === "Identifier" && typeof node.name === "string")
		return node.name;
	return literalString(node);
}

/** Do any of the tree's string literals or template quasis name the module? */
function astNamesEvidenceModule(program: AstNode): boolean {
	let names = false;
	const visit = (node: AstNode): void => {
		if (names) return;
		if (node.type === "Literal" && typeof node.value === "string") {
			if (node.value.includes(EVIDENCE_MODULE)) {
				names = true;
				return;
			}
		} else if (node.type === "TemplateElement") {
			const value = node.value as { raw?: unknown; cooked?: unknown };
			for (const part of [value?.raw, value?.cooked]) {
				if (typeof part === "string" && part.includes(EVIDENCE_MODULE)) {
					names = true;
					return;
				}
			}
		}
		for (const [key, child] of Object.entries(node)) {
			if (key === "parent") continue;
			if (Array.isArray(child)) {
				for (const item of child) if (astNode(item)) visit(item);
			} else if (astNode(child)) {
				visit(child);
			}
		}
	};
	visit(program);
	return names;
}

/**
 * Every form in one production source that reaches the test-only evidence
 * writer, read from the parsed syntax tree (escapes, quoted names and
 * multiline declarations are the parser's to decode): a static import or
 * export-from of a writer export by its original name, a namespace import or
 * wildcard re-export, a dynamic `import()` whose first argument is a literal
 * naming the evidence module, and any form the walk cannot classify in a file
 * whose string literals or template quasis name the module (fail closed).
 */
function evidenceWriterImportHits(
	rel: string,
	source: string,
	writers: ReadonlySet<string>,
): string[] {
	const hits: string[] = [];
	const at = (index: number, what: string) =>
		hits.push(`${rel}:${lineOf(source, index)} ${what}`);

	let parsed: ReturnType<typeof parseSync>;
	try {
		parsed = parseSync(rel, source);
	} catch {
		at(0, "unparseable source");
		return hits;
	}
	if (parsed.errors.length > 0) {
		at(0, "unparseable source");
		return hits;
	}
	const namesModulePath = astNamesEvidenceModule(
		parsed.program as unknown as AstNode,
	);

	const visit = (node: AstNode): void => {
		switch (node.type) {
			case "TSImportType":
				return;
			case "ImportDeclaration": {
				if (node.importKind === "type") return;
				const specifier = literalString(node.source);
				if (specifier === undefined) {
					if (namesModulePath)
						at(
							node.start,
							"unclassified static import in a file naming the evidence module",
						);
					return;
				}
				if (!namesEvidenceModule(specifier)) return;
				const specifiers = Array.isArray(node.specifiers)
					? node.specifiers
					: [];
				for (const raw of specifiers) {
					if (!astNode(raw)) {
						at(
							node.start,
							"imports an unclassified specifier from the evidence module",
						);
						return;
					}
					if (raw.type === "ImportNamespaceSpecifier") {
						at(node.start, "imports the test-only evidence writer");
						return;
					}
					if (raw.type === "ImportSpecifier") {
						if (raw.importKind === "type") continue;
						const original = nodeName(raw.imported);
						if (original === undefined) {
							at(
								node.start,
								"imports an unclassified name from the evidence module",
							);
							return;
						}
						if (writers.has(original)) {
							at(node.start, "imports the test-only evidence writer");
							return;
						}
						continue;
					}
					if (raw.type !== "ImportDefaultSpecifier") {
						at(
							node.start,
							"imports an unclassified specifier from the evidence module",
						);
						return;
					}
				}
				return;
			}
			case "ExportAllDeclaration": {
				if (node.exportKind === "type") return;
				const specifier = literalString(node.source);
				if (specifier === undefined) {
					if (namesModulePath)
						at(
							node.start,
							"unclassified wildcard export in a file naming the evidence module",
						);
					return;
				}
				if (namesEvidenceModule(specifier))
					at(node.start, "re-exports the test-only evidence writer");
				return;
			}
			case "ExportNamedDeclaration": {
				if (node.source === null || node.source === undefined) break;
				if (node.exportKind === "type") return;
				const specifier = literalString(node.source);
				if (specifier === undefined) {
					if (namesModulePath)
						at(
							node.start,
							"unclassified re-export in a file naming the evidence module",
						);
					return;
				}
				if (!namesEvidenceModule(specifier)) return;
				const specifiers = Array.isArray(node.specifiers)
					? node.specifiers
					: [];
				for (const raw of specifiers) {
					if (!astNode(raw) || raw.type !== "ExportSpecifier") {
						at(
							node.start,
							"re-exports an unclassified specifier from the evidence module",
						);
						return;
					}
					if (raw.exportKind === "type") continue;
					const original = nodeName(raw.local);
					if (original === undefined) {
						at(
							node.start,
							"re-exports an unclassified name from the evidence module",
						);
						return;
					}
					if (writers.has(original)) {
						at(node.start, "re-exports the test-only evidence writer");
						return;
					}
				}
				return;
			}
			case "ImportExpression": {
				const specifier = literalString(node.source);
				if (specifier !== undefined) {
					if (namesEvidenceModule(specifier))
						at(node.start, "dynamically imports the evidence module");
				} else if (namesModulePath) {
					at(
						node.start,
						"dynamic import with a non-literal argument in a file naming the evidence module",
					);
				}
				break;
			}
			case "TSImportEqualsDeclaration": {
				if (node.importKind === "type") return;
				const reference = node.moduleReference;
				if (
					!astNode(reference) ||
					reference.type !== "TSExternalModuleReference"
				) {
					if (namesModulePath)
						at(
							node.start,
							"unclassified import-equals in a file naming the evidence module",
						);
					return;
				}
				const specifier = literalString(reference.expression);
				if (specifier === undefined) {
					if (namesModulePath)
						at(
							node.start,
							"unclassified import-equals in a file naming the evidence module",
						);
					return;
				}
				if (namesEvidenceModule(specifier))
					at(node.start, "imports the test-only evidence writer");
				return;
			}
			default:
				break;
		}

		if (
			/Import|Export/.test(node.type) &&
			node.type !== "ImportExpression" &&
			node.type !== "ImportSpecifier" &&
			node.type !== "ImportDefaultSpecifier" &&
			node.type !== "ImportNamespaceSpecifier" &&
			node.type !== "ExportSpecifier" &&
			node.type !== "ExportDefaultDeclaration" &&
			node.type !== "TSExportAssignment" &&
			node.type !== "TSNamespaceExportDeclaration"
		) {
			const specifier = literalString(node.source);
			if (specifier !== undefined && namesEvidenceModule(specifier))
				at(node.start, "unclassified import or export of the evidence module");
			else if (
				specifier === undefined &&
				node.source != null &&
				namesModulePath
			)
				at(
					node.start,
					"unclassified import or export in a file naming the evidence module",
				);
		}

		for (const [key, value] of Object.entries(node)) {
			if (key === "parent") continue;
			if (Array.isArray(value)) {
				for (const child of value) if (astNode(child)) visit(child);
			} else if (astNode(value)) {
				visit(value);
			}
		}
	};

	visit(parsed.program as unknown as AstNode);
	return hits;
}

const PRODUCTION_SCAN_ROOTS: ReadonlyArray<{
	readonly dir: string;
	readonly floor: number;
}> = [
	{ dir: "clients", floor: 500 },
	{ dir: "tools", floor: 10 },
	{ dir: "mcp", floor: 5 },
	{ dir: "scripts", floor: 150 },
];

const PRODUCTION_SOURCE_EXTENSIONS = [
	".ts",
	".mts",
	".cts",
	".js",
	".mjs",
	".cjs",
] as const;

const PRODUCTION_ROOT_FILES = [
	"index.ts",
	"extension-build-guard.mjs",
	"i18n.ts",
] as const;

function productionSourceFiles(): string[] {
	const files: string[] = [];
	for (const file of PRODUCTION_ROOT_FILES) {
		const absolute = path.join(root, file);
		const source = readWalkedFile(absolute);
		if (source === undefined || source.trim().length === 0)
			throw new Error(`missing or blank production file: ${file}`);
		assertNonEmptyScan(file, source.length, 1);
		files.push(absolute);
	}
	for (const { dir, floor } of PRODUCTION_SCAN_ROOTS) {
		const found = listSourceFiles(path.join(root, dir), {
			extensions: PRODUCTION_SOURCE_EXTENSIONS,
			skipDeclarations: true,
			skipTests: true,
		});
		assertNonEmptyScan(`${dir}/`, found.length, floor);
		files.push(...found);
	}
	return files;
}

function kindOf(node: SgNode | null | undefined): string {
	return node ? String(node.kind()) : "";
}

const OWNER_IMPORTS: ReadonlyArray<{ from: string; typeOnly: boolean }> = [
	{ from: "../bounded-telemetry.js", typeOnly: false },
	{ from: "../degradation-ledger.js", typeOnly: false },
	{ from: "../latency-logger.js", typeOnly: false },
	{ from: "../process-singletons.js", typeOnly: false },
	{ from: "./pending-aux-coverage.js", typeOnly: false },
	// #6758: the pull owner, for source keys and the answer serial.
	{ from: "./pull.js", typeOnly: false },
	{ from: "./client.js", typeOnly: true },
	{ from: "./diagnostic-binding.js", typeOnly: true },
	{ from: "./spec-contract.js", typeOnly: true },
];

/** The client-state fields the owner may read: document state, readiness,
 * registrations, the resolved rules and its own record. None names the server. */
const OWNER_STATE_READS: ReadonlySet<string> = new Set([
	"answerRules",
	"configLoadFailure",
	"diagnosticEmitter",
	"documents",
	"dynamicRegistrations",
	"evidence",
	"heldEmptyPublishes",
	"pulls",
	"root",
	"serverStatus",
	"workspaceDiagnosticsSupport",
]);

/** The registry's server ids: a string in the owner that holds one as a word
 * is a decision on server identity, whatever produced the value it meets. */
const SERVER_IDS: ReadonlySet<string> = new Set(
	LSP_SERVERS.map((server) => server.id),
);

const OWNER_POLICY: OwnerPolicy = {
	stateFile: "clients/lsp/client.ts",
	stateType: "LSPClientState",
	stateReads: OWNER_STATE_READS,
	labelField: "serverId",
	labelKeys: new Set(["subject", "serverId"]),
	telemetry: [
		{ file: "clients/bounded-telemetry.ts", name: "emitBounded" },
		{
			file: "clients/degradation-ledger.ts",
			name: "incrementDegradationCount",
		},
		{ file: "clients/latency-logger.ts", name: "logLatency" },
	],
	imports: OWNER_IMPORTS,
	serverIds: SERVER_IDS,
};

/** The production program the checker builds: the owner's callers live here. */
const PRODUCTION = [
	"clients/**/*.ts",
	"tools/**/*.ts",
	"mcp/**/*.ts",
	"index.ts",
];

const OWNER = "clients/lsp/diagnostic-evidence.ts";
const PLANTS_DIR = path.join(root, "tests/fixtures/owner-census-plants");

/** Where a plant's copy of the owner sits: beside it, so its imports resolve. */
const plantPath = (name: string): string =>
	`clients/lsp/.owner-plant-${name}.ts`;

/** A copy of the owner with a block comment before every argument and
 * parameter, placed from ast-grep's tree (not the census's). */
function commentEveryArgument(source: string): string {
	const starts = new Set<number>();
	for (const list of parse(Lang.TypeScript, source)
		.root()
		.findAll({
			rule: { any: [{ kind: "arguments" }, { kind: "formal_parameters" }] },
		}))
		for (const child of list.children())
			if (child.isNamed() && kindOf(child) !== "comment")
				starts.add(child.range().start.index);
	let out = source;
	for (const at of [...starts].sort((a, b) => b - a))
		out = `${out.slice(0, at)}/* c */ ${out.slice(at)}`;
	return out;
}

function readPlantFile(file: string): string {
	const text = readWalkedFile(file);
	if (!text || text.trim().length === 0)
		throw new Error(`blank or missing plant fixture: ${file}`);
	return text;
}

const readPlant = (kind: "refused" | "admitted", name: string): string =>
	readPlantFile(path.join(PLANTS_DIR, kind, `${name}.plant`));

const listPlants = (kind: "refused" | "admitted"): string[] =>
	listSourceFiles(path.join(PLANTS_DIR, kind), { extensions: [".plant"] })
		.map((file) => path.basename(file, ".plant"))
		.sort();

const show = (hits: readonly OwnerHit[]): string[] =>
	hits.map((hit) => `${hit.file}:${hit.line} ${hit.form} ${hit.what}`);

/**
 * Each refused plant and the hit it must produce. The sources: #6283 round 1
 * and verify F5b, #6290 review r1 F3 and CR6 to CR10, the cells of the
 * spelling census, and the fixer contract's alias, indirect call and value
 * through another binding.
 */
const REFUSED: ReadonlyArray<readonly [string, string]> = [
	["value-of", "member valueOf, not a declared client-state field"],
	["type-alias-parameter", "escape s passed to JSON.stringify"],
	["any-parameter", "any-parameter parameter s typed any"],
	["destructured-parameter", "pattern a state parameter bound by a pattern"],
	["import-alias", "escape state passed to Reflect.get"],
	["pattern-shadow", "escape state passed to p22g"],
	["spread-before-argument", "escape state passed to p11g"],
	["comment-before-argument", "escape state passed to p12g"],
	["regex-over-serialized", "escape state passed to JSON.stringify"],
	["concatenated-id", "escape state passed to JSON.stringify"],
	["quoted-id", "escape state passed to JSON.stringify"],
	["spread-copy", "escape state in SpreadAssignment"],
	["object-entries", "escape state passed to Object.entries"],
	["closure", "escape get() passed to JSON.stringify"],
	["callback-this-argument", "escape state passed to [1].map"],
	["for-in", "escape state in ForInStatement"],
	["destructure", "escape state in VariableDeclaration"],
	["string-subscript", "escape state in ElementAccessExpression"],
	["concatenated-subscript", "escape state in ElementAccessExpression"],
	["reflect-read", "escape state passed to Reflect.get"],
	["comparison", "field client-state field serverId"],
	["template-comparison", "field client-state field serverId"],
	["identity-alias", "field client-state field serverId"],
	["label-outside-telemetry", "field client-state field serverId"],
	["computed-label-in-telemetry", "field client-state field serverId"],
	["template-in-telemetry-expression", "field client-state field serverId"],
	["launch-variant", "field client-state field launchVariant"],
	["server-role", "field client-state field serverRole"],
	["aliased-strategy-import", "import import from ./wait-policy/index.js"],
	["value-import-of-client", "import import from ./client.js"],
	["re-export", "import re-export from ./wait-policy/index.js"],
	["dynamic-import", "dynamic-import a dynamic import"],
	["require-reference", "dynamic-import a reference to require"],
	["id-from-elsewhere", "server-id server id typescript"],
	["id-in-template", "server-id server id yaml"],
	["call-indirection", "escape state passed to answerRulesOf.call"],
	["telemetry-shadow", "field client-state field serverId"],
	["module-stash", "escape state in BinaryExpression"],
	["pick-view", "field client-state field serverId"],
	["arguments-object", "arguments the arguments object"],
	["generic-parameter", "escape state passed to q6g"],
	["overload", "escape state passed to q7g"],
	["open-parameter-from-client", "open-parameter q8(s) handed the state"],
	["holder-object", "escape state in PropertyAssignment"],
	[
		"cast-then-serialize",
		"escape state as unknown as object passed to JSON.stringify",
	],
	["cast-alias-called", "cast-read valueOf read through a cast of the state"],
	["cast-alias-passed", "escape view passed to String"],
	[
		"cast-alias-identity-read",
		"cast-read serverId read through a cast of the state",
	],
	["returned-state", "escape state in ReturnStatement"],
	["holder-parameter", "escape holder passed to JSON.stringify"],
	["shorthand-member", "escape state in ShorthandPropertyAssignment"],
	["union-callee", "escape state passed to run"],
	["typeof-alias-callee", "escape state passed to rules"],
	[
		"parenthesized-cast-call",
		"cast-read valueOf read through a cast of the state",
	],
	["tagged-cast-call", "cast-read valueOf read through a cast of the state"],
	["eval-reference", "dynamic-import a reference to eval"],
	["emitter-listener", "in a function no call names"],
	["this-parameter", "escape this passed to JSON.stringify"],
	["this-any", "escape this passed to JSON.stringify"],
	["never-guard", "escape state passed to JSON.stringify"],
	["any-cast-read", "cast-read serverName read through a cast of the state"],
	[
		"cast-through-operand",
		"escape (state as unknown as object) ?? {} passed to JSON.stringify",
	],
	["array-of-state", "escape states passed to JSON.stringify"],
	["constrained-generic", "escape s passed to JSON.stringify"],
	["any-rest", "escape args passed to JSON.stringify"],
	["let-function-callee", "escape state passed to run"],
	["declared-function", "escape state passed to q33g"],
	["other-telemetry-export", "field client-state field serverId"],
	["implicit-this", "cast-read serverId read through a cast of the state"],
	["exported-open-slot", "cast-read serverId read through a cast of the state"],
	["rebound-owner-function", "rebound-function owner function q37g reassigned"],
	["deep-holder-cache", "escape v passed to JSON.stringify"],
	["cycle-holder-cache", "escape y passed to JSON.stringify"],
	["index-signature-holder", "escape states passed to Object.values"],
	["record-holder", "escape states passed to JSON.stringify"],
	["rest-state-parameter", "escape state passed to q42g"],
	["factory-open-slot", "cast-read serverId read through a cast of the state"],
	[
		"namespace-open-slot",
		"cast-read serverId read through a cast of the state",
	],
	["holder-of-open-slot", "escape box passed to JSON.stringify"],
	["spread-of-open-values", "escape ...q46.values() in ArrayLiteralExpression"],
	["generic-slot", "escape box.v passed to JSON.stringify"],
	["namespace-open-let", "escape held passed to JSON.stringify"],
	["for-of-open-element", "escape x passed to JSON.stringify"],
	["catch-variable", "escape thrown passed to JSON.stringify"],
	["compared-to-non-literal", 'escape q51.get("k") in BinaryExpression'],
	["record-of-open-values", "escape q52 passed to JSON.stringify"],
	["module-open-let", "cast-read serverId read through a cast of the state"],
	["yield-received-state", "field client-state field serverId"],
	[
		"yield-received-unknown",
		"cast-read serverId read through a cast of the state",
	],
	["yield-destructured", "escape yield in VariableDeclaration"],
	["yield-serialized", "escape yield passed to JSON.stringify"],
	["async-yield-received", "field client-state field serverId"],
	["generic-union-parameter", "open-parameter q59(x) handed the state"],
	["generic-optional-parameter", "open-parameter q60(x) handed the state"],
	["generic-nullable-parameter", "open-parameter q61(x) handed the state"],
	["generic-intersection-parameter", "open-parameter q62(x) handed the state"],
	["readonly-intersection-parameter", "open-parameter q64(x) handed the state"],
	["partial-intersection-parameter", "open-parameter q65(x) handed the state"],
	["omit-intersection-parameter", "open-parameter q66(x) handed the state"],
	["pick-intersection-parameter", "open-parameter q67(x) handed the state"],
	[
		"mapped-alias-intersection-parameter",
		"open-parameter q68(x) handed the state",
	],
	[
		"conditional-intersection-parameter",
		"open-parameter q69(x) handed the state",
	],
	["readonly-parameter", "open-parameter q70(x) handed the state"],
	["partial-parameter", "open-parameter q71(x) handed the state"],
	["omit-parameter", "open-parameter q72(x) handed the state"],
	["conditional-parameter", "open-parameter q73(x) handed the state"],
	["awaited-parameter", "open-parameter q74(x) handed the state"],
	["readonly-holder-parameter", "escape box.v passed to JSON.stringify"],
	["recursive-union-value", "escape v in ElementAccessExpression"],
	["inline-mapped-parameter", "open-parameter q80(x) handed the state"],
	["deferred-map-argument", "open-parameter q91(x) handed the state"],
	["optional-map-argument", "open-parameter q93(x) handed the state"],
	["f11-single-cond-json", "open-parameter q94(x) handed the state"],
	["f11-single-cond-read", "open-parameter q95(x) handed the state"],
	["f11-unconstrained-inter", "open-parameter q96(x) handed the state"],
	[
		"f11-template-literal",
		"member serverId, not a declared client-state field",
	],
	["f11-alias-template", "member serverId, not a declared client-state field"],
	["f11-return-alias", "open-parameter q99(x) handed the state"],
	["f11-array-of-bypass", "open-parameter ?(x) in a function no call names"],
	[
		"f11-thunk-of-bypass",
		"cast-read serverId read through a cast of the state",
	],
	["f11-string-mapping", "escape x passed to JSON.stringify"],
	["f11-call-sig-param", "open-parameter ?(x) in a function no call names"],
	["f11-construct-sig", "open-parameter ?(x) in a function no call names"],
	["f11-index-info", "open-parameter ?(x) in a function no call names"],
	[
		"f13-mapped-cond-read",
		"open-parameter inner(x) in a function no call names",
	],
	[
		"f13-mapped-cond-decide",
		"open-parameter inner(x) in a function no call names",
	],
	[
		"f13-mapped-unconstrained",
		"open-parameter inner(x) in a function no call names",
	],
	[
		"f13-mapped-inter-json",
		"open-parameter inner(x) in a function no call names",
	],
	["f13-mapped-array", "cast-read serverId read through a cast of the state"],
	[
		"f14-keyof-homomorphic-json",
		"open-parameter inner(x) in a function no call names",
	],
	[
		"f14-keyof-unknown-json",
		"open-parameter inner(x) in a function no call names",
	],
	[
		"f14-keyof-optional-read",
		"open-parameter inner(x) in a function no call names",
	],
	[
		"f14-keyof-template-unused-arg",
		"open-parameter inner(x) in a function no call names",
	],
	[
		"f14-keyof-decide-json",
		"open-parameter inner(x) in a function no call names",
	],
];

/** The file the caller plants are appended to. */
const CALLER_FILE = "clients/lsp/client.ts";

/** Plants with a caller outside the owner (`<name>.caller.plant`), which
 * hands the plant the state as production code would. */
const CALLER_PLANTS: readonly string[] = [
	"open-parameter-from-client",
	"factory-open-slot",
	"namespace-open-slot",
	"namespace-open-let",
	"generic-union-parameter",
	"generic-optional-parameter",
	"generic-nullable-parameter",
	"generic-intersection-parameter",
	"readonly-intersection-parameter",
	"partial-intersection-parameter",
	"omit-intersection-parameter",
	"pick-intersection-parameter",
	"mapped-alias-intersection-parameter",
	"conditional-intersection-parameter",
	"readonly-parameter",
	"partial-parameter",
	"omit-parameter",
	"conditional-parameter",
	"awaited-parameter",
	"inline-mapped-parameter",
	"deferred-map-argument",
	"optional-map-argument",
	"f11-single-cond-json",
	"f11-single-cond-read",
	"f11-unconstrained-inter",
	"f11-template-literal",
	"f11-alias-template",
	"f11-return-alias",
	"f11-array-of-bypass",
	"f11-thunk-of-bypass",
	"f11-string-mapping",
	"f13-mapped-cond-read",
	"f13-mapped-cond-decide",
	"f13-mapped-unconstrained",
	"f13-mapped-inter-json",
	"f13-mapped-array",
	"f14-keyof-homomorphic-json",
	"f14-keyof-unknown-json",
	"f14-keyof-optional-read",
	"f14-keyof-template-unused-arg",
	"f14-keyof-decide-json",
];

/** A plant's lines in a planted copy of the owner (1-based, inclusive). */
interface Section {
	readonly name: string;
	readonly from: number;
	readonly to: number;
}

/**
 * The real owner with each plant appended in turn, and where each landed.
 * Every plant names its own functions and types, so one copy holds them all
 * and one checker run judges them; a hit belongs to the plant whose lines it
 * stands on.
 */
function plantAll(
	ownerText: string,
	plants: ReadonlyArray<readonly [string, string]>,
): { text: string; sections: Section[] } {
	let text = ownerText;
	const sections: Section[] = [];
	for (const [name, plant] of plants) {
		const from = text.split("\n").length + 1;
		text = [text, plant].join("\n");
		sections.push({ name, from, to: text.split("\n").length });
	}
	return { text, sections };
}

describe("the evidence owner reads no server identity (#6230 I4, #6291)", () => {
	const REFUSED_COPY = plantPath("refused");
	const ADMITTED_COPY = plantPath("admitted");
	const refused = plantAll(
		ownerSource,
		REFUSED.map(([name]) => [name, readPlant("refused", name)]),
	);
	const admitted = plantAll(
		ownerSource,
		listPlants("admitted").map((name) => [name, readPlant("admitted", name)]),
	);
	const callers = plantAll(
		readWalkedFile(path.join(root, CALLER_FILE)) ?? "",
		CALLER_PLANTS.map((name) => [
			name,
			readPlantFile(path.join(PLANTS_DIR, `${name}.caller.plant`)),
		]),
	);
	let real: OwnerCensus;
	let planted: OwnerCensus;

	beforeAll(() => {
		real = runOwnerCensus({
			root,
			include: PRODUCTION,
			owners: [OWNER],
			policy: OWNER_POLICY,
		});
		// One more checker program for the planted copies and their
		// comment-laden twins, each beside the real owner.
		const copies: Record<string, string> = {
			[REFUSED_COPY]: refused.text,
			[ADMITTED_COPY]: admitted.text,
			[plantPath("refused.commented")]: commentEveryArgument(refused.text),
			[plantPath("admitted.commented")]: commentEveryArgument(admitted.text),
			[plantPath("owner.commented")]: commentEveryArgument(ownerSource),
		};
		planted = runOwnerCensus({
			root,
			include: PRODUCTION,
			owners: Object.keys(copies),
			policy: OWNER_POLICY,
			overlay: { ...copies, [CALLER_FILE]: callers.text },
		});
	}, TREE_WALK_TIMEOUT_MS);

	const hitsOf = (census: OwnerCensus, owner: string): OwnerHit[] =>
		census.hits.filter((hit) => hit.owner === owner);

	/** The hits standing on one plant's lines, or on its caller's. */
	const plantHits = (copy: string, section: Section): string[] => {
		const caller = callers.sections.find((s) => s.name === section.name);
		const on = (s: Section | undefined, line: number) =>
			!!s && line >= s.from && line <= s.to;
		return show(
			hitsOf(planted, copy).filter((hit) =>
				hit.file === copy
					? on(section, hit.line)
					: hit.file === CALLER_FILE && on(caller, hit.line),
			),
		);
	};

	it("reads the server ids from the registry", () => {
		// An empty registry read would admit every literal.
		assertNonEmptyScan("registered server ids", SERVER_IDS.size, 40);
		expect(SERVER_IDS.has("opengrep")).toBe(true);
	});

	it("reads the client-state fields from LSPClientState through the checker", () => {
		// A state type the checker could not resolve would bear nothing.
		assertNonEmptyScan("LSPClientState fields", real.stateFields.length, 55);
		for (const name of ["serverId", "launchVariant", "serverRole", "evidence"])
			expect(real.stateFields).toContain(name);
	});

	it("finds none in the owner", () => {
		expect(show(hitsOf(real, OWNER))).toEqual([]);
	});

	it("refuses a missing or blank plant fixture", () => {
		expect(() => readPlant("admitted", "does-not-exist")).toThrow(
			/blank or missing plant fixture/,
		);
	});

	it(
		"has a table row for every refused fixture and a fixture for every row",
		() => {
			expect(listPlants("refused")).toEqual(
				REFUSED.map(([name]) => name).sort(),
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"puts every planted copy's hit on a plant's lines",
		() => {
			// The real owner is clean, so a hit on the owner's own lines in a copy
			// would mean the plants changed how the owner reads.
			const placed = (copy: string, sections: readonly Section[]) =>
				show(
					hitsOf(planted, copy).filter(
						(hit) =>
							hit.file === copy &&
							!sections.some((s) => hit.line >= s.from && hit.line <= s.to),
					),
				);
			expect(placed(REFUSED_COPY, refused.sections)).toEqual([]);
			expect(placed(ADMITTED_COPY, admitted.sections)).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it.each(REFUSED)("refuses the %s plant", (name, expected) => {
		const section = refused.sections.find((s) => s.name === name);
		expect(section).toBeDefined();
		expect(plantHits(REFUSED_COPY, section as Section).join("\n")).toContain(
			expected,
		);
	});

	it.each(listPlants("admitted"))(
		"admits the %s form",
		(name) => {
			const section = admitted.sections.find((s) => s.name === name);
			expect(section).toBeDefined();
			expect(plantHits(ADMITTED_COPY, section as Section)).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("reads the same with a comment before every argument and parameter", () => {
		// #6290 CR10: a comment before the state argument shifted the spelling
		// census's argument index both ways. The checker's tree has no comment
		// nodes; this pins that no reading depends on one. A block comment
		// moves no line, so each twin's hits match its copy's line for line;
		// the overlaid caller calls the uncommented copy only.
		const read = (copy: string) =>
			hitsOf(planted, copy)
				.filter((hit) => hit.file === copy)
				.map(
					(hit) =>
						`${hit.line} ${hit.form} ${hit.what.replace(/\/\* c \*\/ /g, "")}`,
				);
		expect(read(plantPath("owner.commented"))).toEqual([]);
		expect(read(plantPath("refused.commented"))).toEqual(read(REFUSED_COPY));
		expect(read(plantPath("admitted.commented"))).toEqual(read(ADMITTED_COPY));
		expect(read(REFUSED_COPY).length).toBeGreaterThanOrEqual(REFUSED.length);
	});
});

describe("no production file imports the test-only evidence writer (#6234)", () => {
	const writers = evidenceWriterExports(
		readWalkedFile(path.join(root, OWNER_FILE)) ?? "",
	);

	it("reads the test-only writer exports to guard", () => {
		assertNonEmptyScan("test-only evidence writer exports", writers.size, 1);
		expect(writers.has("_evidenceStateForTests")).toBe(true);
	});

	it(
		"imports the test-only evidence writer nowhere outside tests/",
		() => {
			const files = productionSourceFiles();
			assertNonEmptyScan("production source files", files.length, 700);
			const hits: string[] = [];
			for (const file of files) {
				const rel = relativePosix(root, file);
				if (rel === OWNER_FILE) continue;
				const source = readWalkedFile(file);
				if (source === undefined) continue;
				hits.push(...evidenceWriterImportHits(rel, source, writers));
			}
			expect(hits, hits.join("\n")).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it.each([
		[
			"a named static import",
			'import { _evidenceStateForTests } from "./diagnostic-evidence.js";',
			"imports the test-only evidence writer",
		],
		[
			"an aliased static import",
			'import { _evidenceStateForTests as keep } from "./diagnostic-evidence.js";',
			"imports the test-only evidence writer",
		],
		[
			"a namespace static import",
			'import * as evidence from "./diagnostic-evidence.js";',
			"imports the test-only evidence writer",
		],
		[
			"a named export-from",
			'export { _evidenceStateForTests } from "./diagnostic-evidence.js";',
			"re-exports the test-only evidence writer",
		],
		[
			"a wildcard export-from",
			'export * from "./diagnostic-evidence.js";',
			"re-exports the test-only evidence writer",
		],
		[
			"a dynamic import with a literal specifier",
			'const evidence = await import("./diagnostic-evidence.js");',
			"dynamically imports the evidence module",
		],
		[
			"a computed dynamic import in a file naming the module path",
			'const specifier = "./diagnostic-evidence.js";\nconst evidence = await import(specifier);',
			"dynamic import with a non-literal argument",
		],
		[
			"a dynamic import through a bound value",
			'const specifier = "./lsp/" + "diagnostic-evidence.js";\nconst load = () => import(specifier);',
			"dynamic import with a non-literal argument",
		],
		[
			"an alias reached through a namespace binding",
			'import * as evidence from "./diagnostic-evidence.js";\nconst write = evidence._evidenceStateForTests;',
			"imports the test-only evidence writer",
		],
		[
			"an escaped static import specifier",
			'import { _evidenceStateForTests } from "./diagnostic-evidence\\u002ejs";',
			"imports the test-only evidence writer",
		],
		[
			"an escaped namespace import specifier",
			'import * as evidence from "./diagnostic-evidence.j\\u0073";',
			"imports the test-only evidence writer",
		],
		[
			"an escaped dynamic import specifier",
			'const a = await import("./diagnostic-evidence\\u002ejs");\nconst b = await import("./diagnostic-evidence.j\\u0073");',
			"dynamically imports the evidence module",
		],
		[
			"a quoted writer export name in an import",
			'import { "_evidenceStateForTests" as writer } from "./diagnostic-evidence.js";',
			"imports the test-only evidence writer",
		],
		[
			"a quoted writer export name in a re-export",
			'export { "_evidenceStateForTests" as writer } from "./diagnostic-evidence.js";',
			"re-exports the test-only evidence writer",
		],
		[
			"a multiline namespace import",
			'import *\nas evidence from "./diagnostic-evidence.js";',
			"imports the test-only evidence writer",
		],
		[
			"a multiline wildcard re-export",
			'export *\nas evidence from "./diagnostic-evidence.js";',
			"re-exports the test-only evidence writer",
		],
		[
			"a dynamic evidence-module import with options",
			'const evidence = await import("./diagnostic-evidence.js", {});',
			"dynamically imports the evidence module",
		],
		[
			"an import-equals require of the evidence module",
			'import evidence = require("./diagnostic-evidence.js");',
			"imports the test-only evidence writer",
		],
		[
			"a literal evidence import nested in another import's options",
			'export async function f() {\n  return import("node:fs", {\n    with: (await import("./lsp/diagnostic-evidence.js"), {}),\n  });\n}',
			"dynamically imports the evidence module",
		],
		[
			"a string literal naming the module beside a non-literal dynamic import",
			'const target = await import(specifier);\nconst name = "./lsp/diagnostic-evidence.js";',
			"dynamic import with a non-literal argument",
		],
		[
			"a template quasi naming the module beside a non-literal dynamic import",
			"const target = await import(specifier);\nconst name = `./lsp/diagnostic-evidence.js`;",
			"dynamic import with a non-literal argument",
		],
		[
			"an unparseable file naming the evidence module",
			'import { from "./diagnostic-evidence.js";',
			"unparseable source",
		],
	])("refuses %s", (_label, source, expected) => {
		const hits = evidenceWriterImportHits(
			"clients/lsp/probe.ts",
			source,
			writers,
		);
		expect(hits.join("\n")).toContain(expected);
	});

	it.each([
		[
			"a comment naming the writer and module",
			'// import { _evidenceStateForTests } from "./diagnostic-evidence.js";\nexport const x = 1;',
		],
		[
			"a string literal spelling an import",
			"export const text = 'import { _evidenceStateForTests } from \"./diagnostic-evidence.js\"';",
		],
		[
			"a read-only static import of another export",
			'import { createDiagnosticEvidence } from "./diagnostic-evidence.js";\nexport { createDiagnosticEvidence };',
		],
		[
			"a type-only static import of a public type",
			'import type { DiagnosticEvidence } from "./diagnostic-evidence.js";\nexport type E = DiagnosticEvidence;',
		],
		[
			"a side-effect import of the evidence module",
			'import "./diagnostic-evidence.js";\nexport const x = 1;',
		],
		[
			"a static import of another module",
			'import { _evidenceStateForTests } from "./other-module.js";\nexport { _evidenceStateForTests };',
		],
		[
			"a dynamic import of another module",
			'const other = await import("./other-module.js");\nexport { other };',
		],
		[
			"a computed dynamic import in a file that never names the module path",
			'const specifier = "./other-module.js";\nconst other = await import(specifier);\nexport { other };',
		],
		[
			"a comment naming the module beside an unrelated non-literal dynamic import",
			'// diagnostic-evidence is not imported here\n/* nor here: diagnostic-evidence */\nconst specifier = "./other-module.js";\nconst other = await import(specifier);\nexport { other };',
		],
		[
			"an import and re-export aliasing a public export to the writer name",
			'import { createDiagnosticEvidence as _evidenceStateForTests } from "./diagnostic-evidence.js";\nexport { createDiagnosticEvidence as _evidenceStateForTests } from "./diagnostic-evidence.js";',
		],
		[
			"type-only imports, re-exports and import() types",
			'import type * as evidence from "./diagnostic-evidence.js";\nimport { type _evidenceStateForTests } from "./diagnostic-evidence.js";\nexport type * as Evidence from "./diagnostic-evidence.js";\nexport type { _evidenceStateForTests } from "./diagnostic-evidence.js";\ntype View = import("./diagnostic-evidence.js").DiagnosticEvidence;\nexport type { View };',
		],
		[
			"a method named import while importing the public evidence module",
			'import { createDiagnosticEvidence } from "./diagnostic-evidence.js";\nconst loaders = { import(name: string) { return name; } };\nexport { createDiagnosticEvidence, loaders };',
		],
		[
			"a dynamic import of another module with options",
			'import { createDiagnosticEvidence } from "./diagnostic-evidence.js";\nconst fs = await import("node:fs", {});\nexport { createDiagnosticEvidence, fs };',
		],
	])("admits %s", (_label, source) => {
		expect(
			evidenceWriterImportHits("clients/lsp/probe.ts", source, writers),
		).toEqual([]);
	});
});
