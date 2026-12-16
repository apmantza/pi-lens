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
 * What the detector admits (AGENTS.md shape 69: known-good forms only). The
 * field list is read from the `DiagnosticEvidence` interface, so a new field
 * is covered the day it is declared.
 *
 * - Scope: the TypeScript under clients/, tools/ and mcp/, and index.ts; the
 *   owner module is exempt. Found on the AST, so a comment or a string that
 *   names a field makes nothing.
 * - A member access `<x>.<field>` (`!` and `?.` included) is admitted only
 *   as a read: the receiver of a `get`, `has`, `keys`, `values`, `entries` or
 *   `forEach` call, a `.size` read, or the source of a `for ... of`. A scalar
 *   field (a number or a string) is admitted anywhere but a write target (an
 *   assignment, an update, a `delete`).
 * - In a file that can hold a client state (one that names the
 *   `LSPClientState` type in code or imports the evidence module; today
 *   client.ts alone), `<x>.evidence` is admitted only as the receiver of a
 *   field access, and `evidence:` only as `evidence: createDiagnosticEvidence()`.
 *
 * Every other form is a hit: a container passed, returned, stored in a
 * binding, spread or written (`set`, `delete`, `clear`, `add`, `push`), a
 * field named by a string subscript or a destructuring pattern, the bare
 * `evidence` record used as a value, and any other `evidence` key.
 *
 * Does not prove: a write through a value read out of a container (an entry
 * object such as an `AnswerableSends` record, which only the owner's
 * operations mutate today), or a file that reaches a client state without
 * naming its type or the evidence module (no production file outside
 * client.ts holds one: its exported functions take the state from callers
 * inside client.ts and from tests).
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

/** Calls that read a Map, Set or WeakMap and leave it as it was. */
const READ_CALLS: ReadonlySet<string> = new Set([
	"get",
	"has",
	"keys",
	"values",
	"entries",
	"forEach",
]);

function sameNode(a: SgNode | null | undefined, b: SgNode): boolean {
	if (!a) return false;
	const ra = a.range();
	const rb = b.range();
	return ra.start.index === rb.start.index && ra.end.index === rb.end.index;
}

/** Step past a `!` around the access, as a reader of the value would. */
function outerOf(node: SgNode): SgNode {
	const parent = node.parent();
	return parent && String(parent.kind()) === "non_null_expression"
		? parent
		: node;
}

function isWriteTarget(node: SgNode): boolean {
	const parent = node.parent();
	if (!parent) return false;
	const kind = String(parent.kind());
	if (
		(kind === "assignment_expression" ||
			kind === "augmented_assignment_expression") &&
		sameNode(parent.field("left"), node)
	)
		return true;
	if (kind === "update_expression") return true;
	return kind === "unary_expression" && /^delete\b/.test(parent.text());
}

/** A container field access read in an admitted form, or why not. */
function containerReadVerdict(access: SgNode): string | undefined {
	const node = outerOf(access);
	const parent = node.parent();
	if (!parent) return "has no parent";
	const kind = String(parent.kind());
	if (kind === "member_expression" && sameNode(parent.field("object"), node)) {
		const member = parent.field("property")?.text() ?? "";
		if (member === "size" && !isWriteTarget(parent)) return undefined;
		const call = parent.parent();
		if (
			READ_CALLS.has(member) &&
			call &&
			String(call.kind()) === "call_expression" &&
			sameNode(call.field("function"), parent)
		)
			return undefined;
		return `.${member}`;
	}
	if (kind === "for_in_statement" && sameNode(parent.field("right"), node))
		return undefined;
	return `used as a value (${kind})`;
}

/**
 * Can this file hold a client state? It names the `LSPClientState` type in
 * code (client.ts declares it), or imports the evidence module. Other files
 * use `evidence` for unrelated records (install and probe evidence), so the
 * record rules below apply only here.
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

/** Every refused form in one production source, as `<file>:<line> <what>`. */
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
	for (const access of program.findAll({
		rule: { kind: "member_expression" },
	})) {
		const name = access.field("property")?.text() ?? "";
		if (fields.all.has(name)) {
			if (fields.scalars.has(name)) {
				if (isWriteTarget(outerOf(access))) at(access, `writes ${name}`);
				continue;
			}
			const refused = containerReadVerdict(access);
			if (refused !== undefined) at(access, `${name} ${refused}`);
			continue;
		}
		if (name !== "evidence" || !holdsState) continue;
		const node = outerOf(access);
		const parent = node.parent();
		const reach = parent?.field("property")?.text() ?? "";
		if (
			parent &&
			String(parent.kind()) === "member_expression" &&
			sameNode(parent.field("object"), node) &&
			fields.all.has(reach)
		)
			continue;
		at(access, "uses the evidence record as a value");
	}
	if (!holdsState) return hits;
	for (const sub of program.findAll({
		rule: { kind: "subscript_expression" },
	})) {
		const index = sub.field("index");
		if (!index || String(index.kind()) !== "string") continue;
		const key = index.text().slice(1, -1);
		if (fields.all.has(key) || key === "evidence")
			at(sub, `names ${key} through a subscript`);
	}
	for (const node of program.findAll({
		rule: {
			any: [
				{ kind: "shorthand_property_identifier_pattern" },
				{ kind: "shorthand_property_identifier" },
			],
		},
	})) {
		const key = node.text();
		if (fields.all.has(key) || key === "evidence")
			at(node, `binds ${key} by shorthand`);
	}
	for (const pair of program.findAll({
		rule: { any: [{ kind: "pair" }, { kind: "pair_pattern" }] },
	})) {
		const key = pair.field("key")?.text() ?? "";
		if (fields.all.has(key)) {
			at(pair, `names ${key} as an object key`);
			continue;
		}
		if (key !== "evidence") continue;
		const value = pair.field("value");
		if (
			String(pair.kind()) === "pair" &&
			value &&
			value.text().replace(/\s+/g, "") === "createDiagnosticEvidence()"
		)
			continue;
		at(pair, "builds or binds an evidence key");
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
		["direct set", "state.evidence.pushDiagnostics.set(p, []);", ".set"],
		[
			"optional delete",
			"state.evidence.pendingDiagnostics?.delete(p);",
			".delete",
		],
		["non-null clear", "state.evidence.pullResultIds!.clear();", ".clear"],
		[
			"alias of the container",
			"const m = state.evidence.diagnosticBindings;\nm.delete(p);",
			"used as a value (variable_declarator)",
		],
		[
			"alias of the record",
			"const ev = state.evidence;\nev.pushDiagnostics.set(p, []);",
			"uses the evidence record as a value",
		],
		[
			"indirect call through a bound method",
			"const del = state.evidence.analyzedVersions.delete.bind(x);\ndel(p);",
			".delete",
		],
		[
			"container passed to a helper",
			"clearAll(state.evidence.workspacePullResultCache);",
			"used as a value (arguments)",
		],
		[
			"value through another binding",
			"const { pushDiagnostics } = state.evidence;\npushDiagnostics.clear();",
			"binds pushDiagnostics by shorthand",
		],
		[
			"string subscript",
			'state.evidence["diagnosticDocVersions"].set(p, 1);',
			"through a subscript",
		],
		[
			"scalar assignment",
			"state.evidence.diagnosticsVersion = 0;",
			"writes diagnosticsVersion",
		],
		[
			"scalar update",
			"state.evidence.lastPullRequestSequence++;",
			"writes lastPullRequestSequence",
		],
		[
			"a second evidence literal",
			"const s = { evidence: { pushDiagnostics: new Map() } };",
			"builds or binds an evidence key",
		],
		[
			"spread copy",
			"const copy = [...state.evidence.pushDiagnostics];",
			"used as a value (spread_element)",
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

	it("admits the read forms and the one state literal", () => {
		expect(
			evidenceWriteHits(
				"clients/lsp/client.ts",
				[
					"const a = state.evidence.pushDiagnostics.get(p);",
					"if (state.evidence.pendingDiagnostics?.has(p)) {}",
					"for (const [k] of state.evidence.pullResultIds) {}",
					"const n = state.evidence.diagnosticBindings.size;",
					"const v = state.evidence.diagnosticsVersion + 1;",
					"const s = { evidence: createDiagnosticEvidence() };",
				].join("\n"),
				FIELDS,
				true,
			),
		).toEqual([]);
	});
});
