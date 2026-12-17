/**
 * #6234: an LSP client's diagnostic evidence (`LSPClientState.evidence`,
 * `DiagnosticEvidence` in clients/lsp/diagnostic-evidence.ts) is written only
 * inside that module, through its named operations.
 *
 * Recurrence guarded: before #6234 the evidence sat in 27 fields of
 * `LSPClientState`, raw-written from five responsibilities in client.ts.
 * Seven fields had three to six writer functions, and three hand-written
 * clears each dropped a different subset. Review rounds on #6076, #5940 and
 * #6174 each had to find where the N writers of one fact were. This census
 * refuses the next raw write outside the owner.
 *
 * The detector fails closed (AGENTS.md shape 69: known-good forms only). The
 * field list is read from the `DiagnosticEvidence` interface, so a new field
 * is covered the day it is declared. Scope: the TypeScript under clients/,
 * tools/ and mcp/, and index.ts; the owner module is exempt. It reads the
 * AST, so a comment names nothing; a string or template whose text is a
 * field name is a token like any other.
 *
 * Every token whose text is a field name is a hit unless it is one of these
 * read forms, where `A` is the access `<x>.<field>` stepped out through `!`:
 *
 * - a container field: A is the receiver of a called `get`, `has`, `keys`,
 *   `values` or `entries`, of a `.size` read, or the source of a `for`;
 * - a scalar field (a number or a string): A is an operand of a binary
 *   expression, a returned value, a declared variable's value, or a value in
 *   an object literal;
 * - a `readonly` property signature, or a `get` accessor, of that name (the
 *   client's public read surface).
 *
 * In a file that can hold a client state (one that names `LSPClientState` in
 * code or imports the evidence module; today client.ts alone), every
 * `evidence` token is a hit unless `<x>.evidence` is the receiver of a field
 * access, it is a `readonly` property signature, or the pair is
 * `evidence: createDiagnosticEvidence()` directly inside the literal that
 * initializes `const <name>: LSPClientState` (the same pair over a live state
 * resets the record). Elsewhere `evidence` names unrelated records (install
 * and probe evidence), so that rule does not run there.
 *
 * Does not prove: a write through a value read out of a container (get,
 * values, entries or for-of; an inner map or an `AnswerableSends` record,
 * which only the owner's operations mutate today), or any use of the evidence
 * record as a value (a computed key, Object.values, for-in, Object.assign,
 * spread) in a file that reaches a client state without naming
 * LSPClientState or importing the evidence module (no production file does:
 * client.ts's exported functions take the state from callers inside client.ts
 * and from tests).
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import {
	type EvidenceFields,
	evidenceFields,
} from "../support/diagnostic-evidence-fields.js";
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

const OWNER_FILE = "clients/lsp/diagnostic-evidence.ts";

/** Calls that read a Map or Set and hand back no handle to it. */
const READ_CALLS: ReadonlySet<string> = new Set([
	"get",
	"has",
	"keys",
	"values",
	"entries",
]);

/** Where a scalar field's value is only read. */
const SCALAR_READ_PARENTS: ReadonlySet<string> = new Set([
	"binary_expression",
	"return_statement",
]);

/** The tokens that can name a field. */
const NAME_KINDS = [
	"property_identifier",
	"identifier",
	"shorthand_property_identifier",
	"shorthand_property_identifier_pattern",
	"type_identifier",
	"string_fragment",
] as const;

function sameNode(a: SgNode | null | undefined, b: SgNode): boolean {
	if (!a) return false;
	const ra = a.range();
	const rb = b.range();
	return ra.start.index === rb.start.index && ra.end.index === rb.end.index;
}

function kindOf(node: SgNode | null | undefined): string {
	return node ? String(node.kind()) : "";
}

/** Step past a `!` around the access, as a reader of the value would. */
function outerOf(node: SgNode): SgNode {
	let current = node;
	let parent = current.parent();
	while (parent && kindOf(parent) === "non_null_expression") {
		current = parent;
		parent = current.parent();
	}
	return current;
}

/** Is this token the `property` of a non-computed `<x>.<name>` access? */
function memberOf(token: SgNode): SgNode | undefined {
	const parent = token.parent();
	return parent &&
		kindOf(parent) === "member_expression" &&
		sameNode(parent.field("property"), token)
		? parent
		: undefined;
}

/** A declaration that only reads the name: `readonly f: T`, `get f()`. */
function isReadDeclaration(token: SgNode): boolean {
	const parent = token.parent();
	if (!parent || !sameNode(parent.field("name"), token)) return false;
	const kind = kindOf(parent);
	const first = parent.children()[0];
	if (kind === "property_signature")
		return kindOf(first) === "readonly" || first?.text() === "readonly";
	return kind === "method_definition" && first?.text() === "get";
}

/** A container field access read in an admitted form. */
function isContainerRead(access: SgNode): boolean {
	const node = outerOf(access);
	const parent = node.parent();
	if (!parent) return false;
	const kind = kindOf(parent);
	if (kind === "for_in_statement") return sameNode(parent.field("right"), node);
	if (kind !== "member_expression" || !sameNode(parent.field("object"), node))
		return false;
	const member = parent.field("property")?.text() ?? "";
	const above = parent.parent();
	if (member === "size")
		return !(
			kindOf(above).includes("assignment") ||
			kindOf(above) === "update_expression"
		);
	return (
		READ_CALLS.has(member) &&
		kindOf(above) === "call_expression" &&
		sameNode(above?.field("function"), parent)
	);
}

/** A scalar field access whose value is only read. */
function isScalarRead(access: SgNode): boolean {
	const node = outerOf(access);
	const parent = node.parent();
	if (!parent) return false;
	const kind = kindOf(parent);
	if (SCALAR_READ_PARENTS.has(kind)) return true;
	if (kind === "variable_declarator" || kind === "pair")
		return sameNode(parent.field("value"), node);
	return false;
}

/** Is `<x>.evidence` the receiver of a field access? */
function reachesField(access: SgNode, fields: EvidenceFields): boolean {
	const node = outerOf(access);
	const parent = node.parent();
	return (
		kindOf(parent) === "member_expression" &&
		sameNode(parent?.field("object"), node) &&
		fields.all.has(parent?.field("property")?.text() ?? "")
	);
}

/**
 * Can this file hold a client state? It names the `LSPClientState` type in
 * code (client.ts declares it), or imports the evidence module. Other files
 * use `evidence` for unrelated records (install and probe evidence), so the
 * record rule below applies only here.
 */
export function canHoldClientState(source: string): boolean {
	const program = parse(Lang.TypeScript, source).root();
	if (
		program.find({
			rule: {
				any: [{ kind: "type_identifier" }, { kind: "identifier" }],
				regex: "^LSPClientState$",
			},
		})
	)
		return true;
	return program
		.findAll({ rule: { kind: "string" } })
		.some((literal) =>
			/(?:^|\/)diagnostic-evidence\.js$/.test(literal.text().slice(1, -1)),
		);
}

/**
 * The one legal `evidence` pair: `evidence: createDiagnosticEvidence()` as a
 * direct member of the object literal that initializes
 * `const <name>: LSPClientState`. The same pair anywhere else (an
 * Object.assign or spread over a live state, a `let`, an alias type, a
 * nested or unannotated literal) replaces a live record (#6259 r3, Zt).
 */
function isStateInitializerPair(token: SgNode): boolean {
	const pair = token.parent();
	const value = pair?.field("value")?.text().replace(/\s+/g, "");
	if (value !== "createDiagnosticEvidence()") return false;
	// pair -> object literal -> declarator -> declaration. Any other parent
	// chain (a call argument, an assignment, a cast, a nested pair) has no
	// `type` field, and `var` or `let` has no `const` kind.
	const declarator = pair?.parent()?.parent();
	const type = declarator?.field("type")?.text().replace(/\s+/g, "");
	return (
		type === ":LSPClientState" &&
		declarator?.parent()?.field("kind")?.text() === "const"
	);
}

/** Every refused token in one production source, as `<file>:<line> <what>`. */
export function evidenceWriteHits(
	rel: string,
	source: string,
	fields: EvidenceFields,
	holdsState = canHoldClientState(source),
): string[] {
	const hits: string[] = [];
	const program = parse(Lang.TypeScript, source).root();
	const at = (node: SgNode, what: string) =>
		hits.push(`${rel}:${node.range().start.line + 1} ${what}`);
	for (const token of program.findAll({
		rule: { any: NAME_KINDS.map((kind) => ({ kind })) },
	})) {
		const name = token.text();
		const isField = fields.all.has(name);
		if (!isField && (name !== "evidence" || !holdsState)) continue;
		if (isReadDeclaration(token)) continue;
		const access = memberOf(token);
		if (isField) {
			if (access) {
				const read = fields.scalars.has(name)
					? isScalarRead(access)
					: isContainerRead(access);
				if (read) continue;
			}
			const where = kindOf(outerOf(access ?? token).parent());
			at(token, `${name} outside a read form (${kindOf(token)} in ${where})`);
			continue;
		}
		if (access && reachesField(access, fields)) continue;
		if (isStateInitializerPair(token)) continue;
		const where = kindOf(outerOf(access ?? token).parent());
		at(token, `evidence record outside a field read (in ${where})`);
	}
	return hits;
}

const SCAN_ROOTS: ReadonlyArray<{ dir: string; floor: number }> = [
	{ dir: "clients", floor: 380 },
	{ dir: "tools", floor: 10 },
	{ dir: "mcp", floor: 3 },
];

function productionFiles(): string[] {
	const files: string[] = [path.join(root, "index.ts")];
	for (const { dir, floor } of SCAN_ROOTS) {
		const found = listSourceFiles(path.join(root, dir), {
			extensions: [".ts"],
			skipDeclarations: true,
			skipTests: true,
		});
		assertNonEmptyScan(`${dir}/ (.ts)`, found.length, floor);
		files.push(...found);
	}
	return files;
}

const ownerSource = readWalkedFile(path.join(root, OWNER_FILE)) ?? "";
const FIELDS = evidenceFields(ownerSource);

describe("the LSP diagnostic evidence has one write owner (#6234)", () => {
	it("reads the field list from DiagnosticEvidence", () => {
		// 27 fields moved in #6234; a parse that found none would pass every
		// file. The scalars are the global counter, the newest pull request
		// ticket and the last pull outcome.
		assertNonEmptyScan("DiagnosticEvidence fields", FIELDS.all.size, 27);
		expect([...FIELDS.scalars].sort()).toEqual([
			"diagnosticsVersion",
			"documentPullOutcome",
			"lastPullRequestSequence",
		]);
	});

	it(
		"writes no evidence field outside clients/lsp/diagnostic-evidence.ts",
		() => {
			const hits: string[] = [];
			let holders = 0;
			for (const file of productionFiles()) {
				const rel = relativePosix(root, file);
				if (rel === OWNER_FILE) continue;
				const source = readWalkedFile(file);
				if (source === undefined) continue;
				const holdsState = canHoldClientState(source);
				if (holdsState) holders += 1;
				hits.push(...evidenceWriteHits(rel, source, FIELDS, holdsState));
			}
			// client.ts declares the state; a walk that lost it is broken.
			assertNonEmptyScan("client-state holders", holders, 1);
			expect(hits, hits.join("\n")).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// The plants a reviewer would try (fixer contract: an alias, an indirect
	// call and a value reached through another binding), plus the write forms
	// the gate must not read as clean.
	it.each([
		[
			"direct set",
			"state.evidence.pushDiagnostics.set(p, []);",
			"pushDiagnostics outside a read form (property_identifier in member_expression)",
		],
		[
			"optional delete",
			"state.evidence.pendingDiagnostics?.delete(p);",
			"pendingDiagnostics outside a read form (property_identifier in member_expression)",
		],
		[
			"non-null clear",
			"state.evidence.pullResultIds!.clear();",
			"pullResultIds outside a read form (property_identifier in member_expression)",
		],
		[
			"alias of the container",
			"const m = state.evidence.diagnosticBindings;\nm.delete(p);",
			"diagnosticBindings outside a read form (property_identifier in variable_declarator)",
		],
		[
			"a record taken from another initializer",
			"const init: LSPClientState = { evidence: createDiagnosticEvidence() };\nstate.evidence = init.evidence;",
			"evidence record outside a field read (in assignment_expression)",
		],
		[
			"alias of the record",
			"const ev = state.evidence;\nev.pushDiagnostics.set(p, []);",
			"evidence record outside a field read (in variable_declarator)",
		],
		[
			"indirect call through a bound method",
			"const del = state.evidence.analyzedVersions.delete.bind(x);\ndel(p);",
			"analyzedVersions outside a read form (property_identifier in member_expression)",
		],
		[
			"container passed to a helper",
			"clearAll(state.evidence.workspacePullResultCache);",
			"workspacePullResultCache outside a read form (property_identifier in arguments)",
		],
		[
			"value through another binding",
			"const { pushDiagnostics } = state.evidence;\npushDiagnostics.clear();",
			"pushDiagnostics outside a read form (shorthand_property_identifier_pattern in object_pattern)",
		],
		[
			"string subscript",
			'state.evidence["diagnosticDocVersions"].set(p, 1);',
			"diagnosticDocVersions outside a read form (string_fragment in string)",
		],
		[
			"scalar assignment",
			"state.evidence.diagnosticsVersion = 0;",
			"diagnosticsVersion outside a read form (property_identifier in assignment_expression)",
		],
		[
			"scalar update",
			"state.evidence.lastPullRequestSequence++;",
			"lastPullRequestSequence outside a read form (property_identifier in update_expression)",
		],
		[
			"a second evidence literal",
			"const s = { evidence: { pushDiagnostics: new Map() } };",
			"evidence record outside a field read (in pair)",
		],
		[
			"spread copy",
			"const copy = [...state.evidence.pushDiagnostics];",
			"pushDiagnostics outside a read form (property_identifier in spread_element)",
		],
		[
			"a setter of a field's name",
			"const o = { set diagnosticsVersion(v: number) {} };",
			"diagnosticsVersion outside a read form (property_identifier in method_definition)",
		],
		[
			"a writable signature of a field's name",
			"interface C { diagnosticsVersion: number }",
			"diagnosticsVersion outside a read form (property_identifier in property_signature)",
		],
		[
			"a writable evidence signature",
			"interface S { evidence: DiagnosticEvidence }",
			"evidence record outside a field read (in property_signature)",
		],
	])("refuses %s", (_label, source, expected) => {
		const hits = evidenceWriteHits(
			"clients/lsp/client.ts",
			source,
			FIELDS,
			true,
		);
		expect(hits.join("\n")).toContain(expected);
	});

	// #6259 review r1 (F1, CodeRabbit CR3 and CR4): write forms the
	// round-1 census admitted because it listed write spellings. Each one
	// is a hit now because it is not an admitted read form; `holds` false is
	// a file that reaches the state without naming its type.
	it.each([
		[
			"forEach's map argument",
			"state.evidence.pushDiagnostics.forEach((v, k, m) => m.clear());",
			true,
			"pushDiagnostics",
		],
		[
			"an array-pattern scalar target",
			"[state.evidence.diagnosticsVersion] = [0];",
			true,
			"diagnosticsVersion",
		],
		[
			"an object-pattern scalar target",
			"({ v: state.evidence.diagnosticsVersion } = o);",
			true,
			"diagnosticsVersion",
		],
		[
			"a for-of scalar target",
			"for (state.evidence.documentPullOutcome of outcomes) {}",
			true,
			"documentPullOutcome",
		],
		[
			"a parenthesised update",
			"(state.evidence.diagnosticsVersion)++;",
			true,
			"diagnosticsVersion",
		],
		[
			"a parenthesised assignment",
			"(state.evidence.lastPullRequestSequence) = 0;",
			true,
			"lastPullRequestSequence",
		],
		[
			"a string subscript outside a holder",
			"s.evidence['pushDiagnostics'].clear();",
			false,
			"pushDiagnostics",
		],
		[
			"a template subscript outside a holder",
			"s.evidence[`pullResultIds`].clear();",
			false,
			"pullResultIds",
		],
		[
			"a destructure outside a holder",
			"const { pushDiagnostics } = s.evidence;\npushDiagnostics.clear();",
			false,
			"pushDiagnostics",
		],
		[
			"an Object.assign key outside a holder",
			"Object.assign(s.evidence, { diagnosticsVersion: 0 });",
			false,
			"diagnosticsVersion",
		],
		[
			"a Reflect.set key outside a holder",
			'Reflect.set(s.evidence, "documentPullOutcome", undefined);',
			false,
			"documentPullOutcome",
		],
		[
			"a call through Map.prototype",
			"Map.prototype.clear.call(state.evidence.pullResultIds);",
			true,
			"pullResultIds",
		],
	])("refuses %s", (_label, source, holds, field) => {
		const hits = evidenceWriteHits("clients/x.ts", source, FIELDS, holds);
		expect(hits.join("\n")).toContain(field);
	});

	// #6259 review r3 (CodeRabbit Zt): the factory pair is legal only in the
	// client-state initializer. The same pair replacing a live record resets
	// every evidence map and the global counter, so each other spelling is a
	// hit (alias type, indirect literal, re-assignable binding included).
	it.each([
		[
			"an Object.assign replacement",
			"Object.assign(state, { evidence: createDiagnosticEvidence() });",
		],
		[
			"a spread replacement",
			"state = { ...state, evidence: createDiagnosticEvidence() };",
		],
		[
			"an indirect literal",
			"const fresh = { evidence: createDiagnosticEvidence() };\nObject.assign(state, fresh);",
		],
		[
			"an alias-typed declarator",
			"const s: ClientState = { evidence: createDiagnosticEvidence() };",
		],
		[
			"a let initializer",
			"let s: LSPClientState = { evidence: createDiagnosticEvidence() };",
		],
		[
			"a satisfies literal",
			"const s = { evidence: createDiagnosticEvidence() } satisfies LSPClientState;",
		],
		[
			"another value in the initializer",
			"const s: LSPClientState = { evidence: { pushDiagnostics: new Map() } };",
		],
		[
			"a var initializer",
			"var s: LSPClientState = { evidence: createDiagnosticEvidence() };",
		],
		[
			"a nested literal",
			"const s: LSPClientState = { inner: { evidence: createDiagnosticEvidence() } };",
		],
	])("refuses the factory pair in %s", (_label, source) => {
		const hits = evidenceWriteHits(
			"clients/lsp/client.ts",
			source,
			FIELDS,
			true,
		);
		expect(hits.join("\n")).toContain(
			"evidence record outside a field read (in pair)",
		);
	});

	it("admits the read forms, the read declarations and the one state literal", () => {
		expect(
			evidenceWriteHits(
				"clients/lsp/client.ts",
				[
					"const a = state.evidence.pushDiagnostics.get(p);",
					"if (state.evidence.pendingDiagnostics?.has(p)) {}",
					"for (const [k] of state.evidence.pullResultIds) {}",
					"const n = state.evidence.diagnosticBindings.size;",
					"const v = state.evidence.diagnosticsVersion + 1;",
					"const w = { outcome: state.evidence.documentPullOutcome };",
					"const s: LSPClientState = { evidence: createDiagnosticEvidence() };",
					"interface C { readonly diagnosticsVersion: number }",
					"interface S { readonly evidence: DiagnosticEvidence }",
					"const o = { get diagnosticsVersion() { return state.evidence.diagnosticsVersion; } };",
				].join("\n"),
				FIELDS,
				true,
			),
		).toEqual([]);
	});
});

/**
 * #6230 I4: the evidence owner reads no server identity. A server's departure
 * from an LSP rule reaches the reading only as `LSPClientState.answerRules`,
 * resolved outside the owner from declared deviations (`answerRulesFor`).
 *
 * Recurrence guarded: before #6230 the owner called `getStrategy(serverId)`
 * (`expectSaveRescan`), and the readers beside it each picked a subset of the
 * per-server flags (AGENTS.md shapes 71 and 83). A `serverId === "x"` branch
 * in the owner is the next spelling of that.
 *
 * Fails closed (shape 69): the owner's imports are a fixed list, and every
 * token whose text is an `LSPClientState` field (read from its declaration in
 * client.ts, so a new field is covered the day it is declared) must be an
 * admitted non-identity field. `serverId` is admitted in one position: the
 * value of a `subject:` or `serverId:` pair, or a substitution in a template
 * argument, directly inside an `emitBounded`, `incrementDegradationCount` or
 * `logLatency` call, and the `serverId:` key of such a pair. A dynamic
 * `import()` or `require()` is refused outright.
 *
 * The state value itself stays inside the owner (#6230 slice 2; it replaces
 * #6283 F5's list of server-id spellings, which a regex literal or a
 * concatenated id walked past): a name the owner binds to an `LSPClientState`
 * (a parameter typed with it, or an alias of one) may appear only as the
 * object of a field read, the value of such an alias, or an argument to a
 * function the owner declares once, whose parameter in that position is typed
 * with `LSPClientState` too. Any other position (`JSON.stringify(state)`,
 * `Reflect.get(state, k)`, `state[k]`, a return, an object member) hands the
 * whole state, server id included, to code the field tokens cannot see, and
 * is refused. So is `arguments`, an unnamed way to the same value.
 *
 * Does not prove: a field read through a value another module hands the owner
 * (an argument computed from the server id by a caller), or a server id the
 * telemetry value is later parsed back out of.
 */
const OWNER_IMPORTS: ReadonlyArray<{ from: string; typeOnly: boolean }> = [
	{ from: "../bounded-telemetry.js", typeOnly: false },
	{ from: "../degradation-ledger.js", typeOnly: false },
	{ from: "../latency-logger.js", typeOnly: false },
	{ from: "./pending-aux-coverage.js", typeOnly: false },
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
	"documentContentHashes",
	"documentVersions",
	"dynamicRegistrations",
	"evidence",
	"heldEmptyPublishes",
	"openDocuments",
	"root",
	"serverStatus",
	"workspaceDiagnosticsSupport",
]);

const TELEMETRY_CALLS: ReadonlySet<string> = new Set([
	"emitBounded",
	"incrementDegradationCount",
	"logLatency",
]);

/** The fields `LSPClientState` declares, read from client.ts. */
function clientStateFields(clientSource: string): Set<string> {
	const iface = parse(Lang.TypeScript, clientSource)
		.root()
		.find({
			rule: {
				kind: "interface_declaration",
				has: { field: "name", regex: "^LSPClientState$" },
			},
		});
	const names = new Set<string>();
	for (const member of iface?.field("body")?.children() ?? []) {
		if (kindOf(member) === "property_signature")
			names.add(member.field("name")?.text() ?? "");
	}
	return names;
}

/** Does `node` sit, through object literals and pairs only, directly in the
 * argument list of a telemetry call? */
function inTelemetryArgument(node: SgNode): boolean {
	let parent = node.parent();
	while (parent && ["object", "pair"].includes(kindOf(parent)))
		parent = parent.parent();
	if (kindOf(parent) !== "arguments") return false;
	const call = parent?.parent();
	return (
		kindOf(call) === "call_expression" &&
		TELEMETRY_CALLS.has(call?.field("function")?.text() ?? "")
	);
}

/** Is this `serverId` token a telemetry label (see the block comment)? */
function isTelemetryServerId(token: SgNode): boolean {
	const parent = token.parent();
	if (kindOf(parent) === "pair" && sameNode(parent?.field("key"), token))
		return !!parent && inTelemetryArgument(parent);
	if (
		kindOf(parent) !== "member_expression" ||
		!sameNode(parent?.field("property"), token)
	)
		return false;
	const holder = parent?.parent();
	if (kindOf(holder) === "pair") {
		const key = holder?.field("key")?.text() ?? "";
		return (
			sameNode(holder?.field("value"), parent as SgNode) &&
			(key === "subject" || key === "serverId") &&
			!!holder &&
			inTelemetryArgument(holder)
		);
	}
	if (kindOf(holder) !== "template_substitution") return false;
	const template = holder?.parent();
	return (
		kindOf(template) === "template_string" &&
		kindOf(template?.parent()) === "arguments" &&
		!!template &&
		inTelemetryArgument(template)
	);
}

/** Expressions that pass their operand's value through unchanged. */
const STATE_WRAPPERS: ReadonlySet<string> = new Set([
	"as_expression",
	"non_null_expression",
	"parenthesized_expression",
	"satisfies_expression",
]);

const PARAMETER_KINDS = ["required_parameter", "optional_parameter"];

/** The nodes that open a scope for a parameter or a local. */
const FUNCTION_KINDS: ReadonlySet<string> = new Set([
	"arrow_function",
	"function_declaration",
	"function_expression",
	"generator_function_declaration",
	"method_definition",
]);

/** Is this a named parameter typed with `LSPClientState` (bare, or inside
 *  `Pick<>`, `Readonly<>` and the like)? */
function isStateParameter(parameter: SgNode | undefined): boolean {
	return (
		!!parameter &&
		PARAMETER_KINDS.includes(kindOf(parameter)) &&
		kindOf(parameter.field("pattern")) === "identifier" &&
		/\bLSPClientState\b/.test(parameter.field("type")?.text() ?? "")
	);
}

/** Strip the pass-through wrappers off an expression. */
function unwrapValue(
	node: SgNode | null | undefined,
): SgNode | null | undefined {
	return node && STATE_WRAPPERS.has(kindOf(node))
		? unwrapValue(node.children().find((child) => child.isNamed()))
		: node;
}

/** Every place the owner's state value leaves the owner (see the block
 *  comment). */
function stateEscapes(program: SgNode): { node: SgNode; what: string }[] {
	// The functions the owner declares. A name bound more than once (a
	// shadowing local or parameter) admits no call.
	const bindings = new Map<string, number>();
	const bind = (name: string) =>
		bindings.set(name, (bindings.get(name) ?? 0) + 1);
	const functions = new Map<string, SgNode>();
	for (const fn of program.findAll({
		rule: { kind: "function_declaration" },
	})) {
		const name = fn.field("name")?.text() ?? "";
		bind(name);
		functions.set(name, fn);
	}
	for (const node of program.findAll({
		rule: {
			any: [
				{ kind: "variable_declarator" },
				...PARAMETER_KINDS.map((kind) => ({ kind })),
			],
		},
	})) {
		const name = node.field(
			kindOf(node) === "variable_declarator" ? "name" : "pattern",
		);
		if (kindOf(name) === "identifier") bind(name?.text() ?? "");
	}
	// The state's names, per function that binds them: a reference is the
	// state when a function around it binds its name so. Another function's
	// local of the same name is not.
	const scopeKey = (node: SgNode): string => {
		for (let at: SgNode | null = node.parent(); at; at = at.parent())
			if (FUNCTION_KINDS.has(kindOf(at)))
				return `${at.range().start.index}:${at.range().end.index}`;
		return "program";
	};
	const names = new Set<string>();
	const add = (node: SgNode, name: string) =>
		names.add(`${scopeKey(node)} ${name}`);
	const isStateName = (node: SgNode, name: string): boolean => {
		for (let at: SgNode | null = node.parent(); at; at = at.parent())
			if (
				FUNCTION_KINDS.has(kindOf(at)) &&
				names.has(`${at.range().start.index}:${at.range().end.index} ${name}`)
			)
				return true;
		return names.has(`program ${name}`);
	};
	for (const parameter of program.findAll({
		rule: { any: PARAMETER_KINDS.map((kind) => ({ kind })) },
	}))
		if (isStateParameter(parameter))
			add(parameter, parameter.field("pattern")?.text() ?? "");
	// Aliases (`const legacy = state as unknown as {...}`), to a fixed point.
	for (let grew = true; grew;) {
		grew = false;
		for (const declarator of program.findAll({
			rule: { kind: "variable_declarator" },
		})) {
			const alias = declarator.field("name");
			const value = unwrapValue(declarator.field("value"));
			if (
				alias &&
				value &&
				kindOf(alias) === "identifier" &&
				kindOf(value) === "identifier" &&
				isStateName(value, value.text()) &&
				!isStateName(alias, alias.text())
			) {
				add(declarator, alias.text());
				grew = true;
			}
		}
	}
	const escapes: { node: SgNode; what: string }[] = [];
	for (const token of program.findAll({
		rule: {
			any: [{ kind: "identifier" }, { kind: "shorthand_property_identifier" }],
		},
	})) {
		const name = token.text();
		if (name === "arguments") {
			escapes.push({ node: token, what: "arguments (an unnamed state)" });
			continue;
		}
		if (!isStateName(token, name)) continue;
		const own = token.parent();
		// The binding itself.
		if (
			(PARAMETER_KINDS.includes(kindOf(own)) &&
				sameNode(own?.field("pattern"), token)) ||
			(kindOf(own) === "variable_declarator" &&
				sameNode(own?.field("name"), token))
		)
			continue;
		let value: SgNode = token;
		let holder = token.parent();
		while (holder && STATE_WRAPPERS.has(kindOf(holder))) {
			value = holder;
			holder = holder.parent();
		}
		if (
			kindOf(holder) === "member_expression" &&
			sameNode(holder?.field("object"), value)
		)
			continue;
		if (
			kindOf(holder) === "variable_declarator" &&
			sameNode(holder?.field("value"), value) &&
			isStateName(holder as SgNode, holder?.field("name")?.text() ?? "")
		)
			continue;
		if (kindOf(holder) === "arguments") {
			const call = holder?.parent();
			const callee = call?.field("function");
			const calleeName =
				kindOf(callee) === "identifier" ? (callee?.text() ?? "") : "";
			const fn =
				kindOf(call) === "call_expression" && bindings.get(calleeName) === 1
					? functions.get(calleeName)
					: undefined;
			const position = (holder?.children() ?? [])
				.filter((child) => child.isNamed())
				.findIndex((child) => sameNode(child, value));
			const parameters = (fn?.field("parameters")?.children() ?? []).filter(
				(child) => child.isNamed() && kindOf(child) !== "comment",
			);
			if (fn && isStateParameter(parameters[position])) continue;
		}
		escapes.push({
			node: token,
			what: `state value ${name} passed outside the owner (${kindOf(holder)})`,
		});
	}
	return escapes;
}

/** Every server-identity read in the owner's source, as `<line> <what>`. */
function ownerIdentityHits(
	source: string,
	stateFields: ReadonlySet<string>,
): string[] {
	const hits: string[] = [];
	const program = parse(Lang.TypeScript, source).root();
	const at = (node: SgNode, what: string) =>
		hits.push(`${node.range().start.line + 1} ${what}`);
	for (const statement of program.findAll({
		rule: {
			any: [
				{ kind: "import_statement" },
				{ kind: "export_statement", has: { field: "source", kind: "string" } },
			],
		},
	})) {
		const from = statement.field("source")?.text().slice(1, -1) ?? "";
		const typeOnly = /^import\s+type\s/.test(statement.text());
		const admitted =
			kindOf(statement) === "import_statement" &&
			OWNER_IMPORTS.some(
				(entry) => entry.from === from && (typeOnly || !entry.typeOnly),
			);
		if (!admitted) at(statement, `import from ${from} outside the list`);
	}
	for (const call of program.findAll({ rule: { kind: "call_expression" } })) {
		const callee = call.field("function");
		if (kindOf(callee) === "import" || callee?.text() === "require")
			at(call, "a dynamic import");
	}
	for (const escape of stateEscapes(program)) at(escape.node, escape.what);
	for (const token of program.findAll({
		rule: { any: NAME_KINDS.map((kind) => ({ kind })) },
	})) {
		const name = token.text();
		if (!stateFields.has(name) || OWNER_STATE_READS.has(name)) continue;
		if (name === "serverId" && isTelemetryServerId(token)) continue;
		at(token, `client-state field ${name} (${kindOf(token)})`);
	}
	return hits;
}

const STATE_FIELDS = clientStateFields(
	readWalkedFile(path.join(root, "clients/lsp/client.ts")) ?? "",
);

describe("the evidence owner reads no server identity (#6230 I4)", () => {
	it("reads the client-state fields from LSPClientState", () => {
		// A parse that found none would admit every token.
		assertNonEmptyScan("LSPClientState fields", STATE_FIELDS.size, 60);
		for (const name of ["serverId", "launchVariant", "serverRole"])
			expect(STATE_FIELDS.has(name)).toBe(true);
	});

	it("finds none in the owner", () => {
		expect(ownerIdentityHits(ownerSource, STATE_FIELDS)).toEqual([]);
	});

	// The plants a reviewer would try: an aliased or dynamic strategy import,
	// a destructure, a computed key, a comparison, a template comparison, an
	// alias, a label outside a telemetry call, the launch variant, a role read.
	it.each([
		[
			"an aliased strategy import",
			'import { getStrategy as rulesOf } from "./wait-policy/index.js";',
			"import from ./wait-policy/index.js",
		],
		[
			"a value import of the client",
			'import { getStrategy } from "./client.js";',
			"import from ./client.js",
		],
		[
			"a re-export",
			'export { getStrategy } from "./wait-policy/index.js";',
			"import from ./wait-policy/index.js",
		],
		[
			"a dynamic import",
			'const m = await import("./wait-policy/index.js");',
			"a dynamic import",
		],
		[
			"a destructure",
			'const { serverId } = state;\nif (serverId === "opengrep") {}',
			"client-state field serverId",
		],
		[
			"a string subscript",
			'function f(state: LSPClientState) { if (state["serverId"] === "opengrep") {} }',
			"state value state passed outside the owner (subscript_expression)",
		],
		[
			"a concatenated subscript",
			'function f(state: LSPClientState) { if (state["server" + "Id"] === "opengrep") {} }',
			"state value state passed outside the owner (subscript_expression)",
		],
		[
			"a Reflect read",
			'function f(state: LSPClientState) { Reflect.get(state, "server" + "Id"); }',
			"state value state passed outside the owner (arguments)",
		],
		[
			"a comparison",
			'if (state.serverId === "opengrep") {}',
			"client-state field serverId",
		],
		[
			"a template comparison",
			'if (`${state.serverId}` === "opengrep") {}',
			"client-state field serverId",
		],
		["an alias", "const id = state.serverId;", "client-state field serverId"],
		[
			"a label outside a telemetry call",
			"record({ subject: state.serverId });",
			"client-state field serverId",
		],
		[
			"a computed label inside a telemetry call",
			'emitBounded("k", "x", { metadata: { serverId: state.serverId === "a" } });',
			"client-state field serverId",
		],
		[
			"a template inside a telemetry call's expression",
			'emitBounded("k", `${state.serverId}` + "x");',
			"client-state field serverId",
		],
		[
			"the launch variant",
			"const v = state.launchVariant;",
			"client-state field launchVariant",
		],
		[
			"the declared role",
			'if (state.serverRole === "auxiliary") {}',
			"client-state field serverRole",
		],
		// #6283 F5 / #6230 slice 2: identity reached through the whole state
		// value, which no field token names. The two spellings that walked past
		// F5's server-id literal list: a regex literal and a concatenated id.
		[
			"a regex literal over the serialized state",
			"function f(state: LSPClientState) { if (/opengrep/.test(JSON.stringify(state))) return 1; }",
			"state value state passed outside the owner (arguments)",
		],
		[
			"a concatenated id over the serialized state",
			'function f(state: LSPClientState) { if (JSON.stringify(state).includes("open" + "grep")) return 1; }',
			"state value state passed outside the owner (arguments)",
		],
		[
			"an alias handed out",
			"function f(state: LSPClientState) { const s = state as unknown as object; return String(s); }",
			"state value s passed outside the owner (arguments)",
		],
		[
			"an alias handed out beside a same-named local elsewhere",
			"function g(x: number[]) { const s = x; return String(s); }\nfunction f(state: LSPClientState) { const s = state; return String(s); }",
			"state value s passed outside the owner (arguments)",
		],
		[
			"a state returned",
			"function f(state: LSPClientState) { return state; }",
			"state value state passed outside the owner (return_statement)",
		],
		[
			"a state in an object member",
			"function f(state: LSPClientState) { record({ state }); }",
			"state value state passed outside the owner (object)",
		],
		[
			"an owner function whose parameter is not the state",
			"function g(x: unknown) { return JSON.stringify(x); }\nfunction f(state: LSPClientState) { g(state); }",
			"state value state passed outside the owner (arguments)",
		],
		[
			"an owner function shadowed by a local",
			"function g(s: LSPClientState) {}\nfunction f(state: LSPClientState) { const g = JSON.stringify; g(state); }",
			"state value state passed outside the owner (arguments)",
		],
		[
			"the arguments object",
			"function f(state: LSPClientState) { JSON.stringify(arguments); }",
			"arguments (an unnamed state)",
		],
	])("refuses %s", (_label, source, what) => {
		expect(ownerIdentityHits(source, STATE_FIELDS).join("\n")).toContain(what);
	});

	it("admits the telemetry labels and the listed reads", () => {
		expect(
			ownerIdentityHits(
				[
					'import { emitBounded } from "../bounded-telemetry.js";',
					'import type { LSPClientState } from "./client.js";',
					'incrementDegradationCount({ kind: "k", subject: state.serverId, reason: "r" });',
					'logLatency({ type: "phase", metadata: { serverId: state.serverId } });',
					'emitBounded("k", `${state.serverId}:dropped:${p}`, { metadata: { serverId: state.serverId } });',
					"const first = changes[0];",
					"function g(state: LSPClientState, p: string) { return state.documentVersions.get(p); }",
					"function f(state: LSPClientState) {",
					"	const rules = state.answerRules;",
					"	const legacy = state as unknown as { diagnostics?: Map<string, unknown> };",
					"	legacy.diagnostics?.clear();",
					"	(state as unknown as { x?: number }).x;",
					"	return g(state, rules.publishOrder);",
					"}",
				].join("\n"),
				STATE_FIELDS,
			),
		).toEqual([]);
	});
});
