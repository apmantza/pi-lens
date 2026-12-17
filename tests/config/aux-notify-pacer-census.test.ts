/**
 * #6235: the auxiliary notify pacer (the per-server backlog, slot, drain
 * latency, write-timeout streak and stall demotions) lives in
 * `AuxNotifyPacer` (clients/lsp/aux-notify-pacer.ts). `LSPService` holds one
 * instance and reaches it through a short list of entries; it owns none of
 * the pacer's state and runs none of its steps itself.
 *
 * Recurrence guarded: before #6235 the five maps sat on `LSPService`, and
 * `touchFile` ran a six-call protocol over them (pace, claim the slot, count
 * the issue, price the wedge window, retract a late strike, record a strike)
 * while the workspace sweep repeated part of it. Every caller had to know the
 * order, so each pacer change was an edit in several places. This census
 * refuses the state or the protocol steps coming back to the service.
 *
 * The detector reads the AST of clients/lsp/index.ts, the file that declares
 * `LSPService`, so a comment names nothing; a string whose text is a refused
 * name is a token like any other. It fails closed (AGENTS.md shape 69):
 *
 * - every name token matching /auxnotify/i is a hit, unless it is the class
 *   name `AuxNotifyPacer` in an import, a type position or a `new`;
 * - every token naming one of the pacer's former fields or methods is a hit;
 * - every `notifyPacer` token is a hit unless it is the field declaration,
 *   the constructor's `this.notifyPacer = new AuxNotifyPacer(...)`, or a call
 *   `this.notifyPacer.<entry>(...)` of an entry in PACER_ENTRIES. An alias, a
 *   computed access, a bare read or any other member is unrecognized.
 *
 * Does not prove: that LSPService keeps no pacer-like state under an
 * unrelated name, or that a file other than index.ts does not grow its own
 * pacer (no production file but the pacer module names these maps today).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

const SERVICE_FILE = "clients/lsp/index.ts";
const PACER_CLASS = "AuxNotifyPacer";
const PACER_FIELD = "notifyPacer";

/** The entries `LSPService` may call on its pacer. */
const PACER_ENTRIES: ReadonlySet<string> = new Set([
	"write",
	"preOpen",
	"releaseWrite",
	"releaseWrites",
	"forgetBacklog",
	"forgetStreak",
	"stallDemotedAt",
	"clearStallDemotion",
	"reset",
]);

/**
 * The pacer's state and steps as they sat on `LSPService` before #6235: the
 * five maps and the seventeen methods. The six caller-protocol steps are
 * `paceAuxNotify`, `claimAuxNotifySlot`, `noteAuxNotifyIssued`,
 * `auxNotifyWedgeBudgetMs`, `retractNotifyWriteBackpressure` and
 * `recordNotifyWriteBackpressure`.
 */
const FORMER_PACER_MEMBERS: ReadonlySet<string> = new Set([
	"auxNotifyDrainLatencyEwma",
	"auxNotifyInflight",
	"outstandingAuxNotifyWrites",
	"notifyWriteBackpressureStreak",
	"notifyStallDemotions",
	"releaseOutstandingAuxNotifyWrite",
	"recordNotifyWriteBackpressure",
	"demoteNotifyStallCpuGuarded",
	"notifyStallCpuVerdict",
	"logNotifyStallCpuBusy",
	"auxNotifyWedgeBudgetMs",
	"demoteForNotifyStall",
	"retractNotifyWriteBackpressure",
	"noteAuxNotifyIssued",
	"noteAuxNotifyDrainLatency",
	"decideNotifyStallTeardown",
	"auxNotifyBacklogAtCeiling",
	"paceAuxNotify",
	"openAuxNotifyGate",
	"noteDrainBarrierOutcome",
	"logDrainBarrier",
	"claimAuxNotifySlot",
]);

const NAME_KINDS = [
	"identifier",
	"property_identifier",
	"private_property_identifier",
	"shorthand_property_identifier",
	"shorthand_property_identifier_pattern",
	"type_identifier",
	"string_fragment",
] as const;

function kindOf(node: SgNode | null | undefined): string {
	return node ? String(node.kind()) : "";
}

function sameNode(a: SgNode | null | undefined, b: SgNode): boolean {
	if (!a) return false;
	const ra = a.range();
	const rb = b.range();
	return ra.start.index === rb.start.index && ra.end.index === rb.end.index;
}

/** `AuxNotifyPacer` as an import, a type, or the class of a `new`. */
function isPacerClassUse(token: SgNode): boolean {
	if (token.text() !== PACER_CLASS) return false;
	if (kindOf(token) === "type_identifier") return true;
	const parent = token.parent();
	if (kindOf(parent) === "import_specifier") return true;
	return (
		kindOf(token) === "identifier" &&
		kindOf(parent) === "new_expression" &&
		sameNode(parent?.field("constructor"), token)
	);
}

/** `this.notifyPacer` as the object of a member access. */
function isThisPacer(access: SgNode | null | undefined): boolean {
	return (
		kindOf(access) === "member_expression" &&
		kindOf(access?.field("object")) === "this" &&
		access?.field("property")?.text() === PACER_FIELD
	);
}

/** One of the three admitted `notifyPacer` forms. */
function isAdmittedPacerUse(token: SgNode): boolean {
	const parent = token.parent();
	// `private readonly notifyPacer: AuxNotifyPacer;`
	if (kindOf(parent) === "public_field_definition")
		return sameNode(parent?.field("name"), token);
	if (kindOf(token) !== "property_identifier" || !isThisPacer(parent))
		return false;
	const above = parent?.parent();
	// `this.notifyPacer = new AuxNotifyPacer(...)`
	if (
		kindOf(above) === "assignment_expression" &&
		sameNode(above?.field("left"), parent as SgNode)
	) {
		const right = above?.field("right");
		return (
			kindOf(right) === "new_expression" &&
			right?.field("constructor")?.text() === PACER_CLASS
		);
	}
	// `this.notifyPacer.<entry>(...)`
	if (
		kindOf(above) !== "member_expression" ||
		!sameNode(above?.field("object"), parent as SgNode)
	)
		return false;
	const member = above?.field("property");
	const call = above?.parent();
	return (
		kindOf(member) === "property_identifier" &&
		PACER_ENTRIES.has(member?.text() ?? "") &&
		kindOf(call) === "call_expression" &&
		sameNode(call?.field("function"), above as SgNode)
	);
}

export function pacerCensusHits(source: string): string[] {
	const program = parse(Lang.TypeScript, source).root();
	const hits: string[] = [];
	for (const kind of NAME_KINDS) {
		for (const token of program.findAll({ rule: { kind } })) {
			const text = token.text();
			const line = token.range().start.line + 1;
			if (FORMER_PACER_MEMBERS.has(text)) {
				hits.push(`${line}: former pacer member \`${text}\``);
			} else if (/auxnotify/i.test(text) && !isPacerClassUse(token)) {
				hits.push(`${line}: aux-notify name \`${text}\``);
			} else if (text === PACER_FIELD && !isAdmittedPacerUse(token)) {
				hits.push(`${line}: unrecognized \`${PACER_FIELD}\` use`);
			}
		}
	}
	return hits.sort();
}

describe("#6235 LSPService holds no aux-notify pacer state or steps", () => {
	const source = fs.readFileSync(path.join(root, SERVICE_FILE), "utf8");

	it("scans the file that declares LSPService", () => {
		expect(source).toMatch(/\bexport class LSPService\b/);
	});

	it("finds no pacer field, step or unrecognized pacer use in LSPService", () => {
		expect(pacerCensusHits(source)).toEqual([]);
	});

	it("calls every admitted entry, so the list cannot go stale", () => {
		// A census that admits nothing because it matches nothing is vacuous,
		// and an entry nothing calls is an admission nobody needs: the service
		// must call each listed entry through the admitted form.
		const program = parse(Lang.TypeScript, source).root();
		const called = new Set(
			program
				.findAll({
					rule: { kind: "property_identifier", regex: "^notifyPacer$" },
				})
				.filter((token) => isAdmittedPacerUse(token))
				.map((token) => token.parent()?.parent()?.field("property")?.text())
				.filter((name): name is string => name !== undefined),
		);
		expect([...called].sort()).toEqual([...PACER_ENTRIES].sort());
	});
});

describe("#6235 census detector", () => {
	const wrap = (body: string): string =>
		`class LSPService {\n\tprivate readonly notifyPacer: AuxNotifyPacer;\n${body}\n}`;

	it.each([
		["a former map", "private readonly auxNotifyInflight = new Map();"],
		[
			"a renamed aux-notify map",
			"private readonly auxNotifyBacklog = new Map();",
		],
		[
			"a protocol step on the service",
			"f() { this.recordNotifyWriteBackpressure(k, e, p); }",
		],
		[
			"a step called through the pacer",
			"f() { this.notifyPacer.claimAuxNotifySlot(k, e, p, 1); }",
		],
		["a computed pacer member", "f() { this.notifyPacer[name](k); }"],
		["an aliased pacer", "f() { const p = this.notifyPacer; p.write(r, s); }"],
		["a string naming a step", `f() { (this as any)["paceAuxNotify"](k); }`],
		["an unlisted pacer member", "f() { this.notifyPacer.unknownStep(k); }"],
		["the pacer passed as a value", "f() { use(this.notifyPacer); }"],
		[
			"an entry read but not called",
			"f() { const w = this.notifyPacer.write; }",
		],
	])("refuses %s", (_label, body) => {
		expect(pacerCensusHits(wrap(body))).not.toEqual([]);
	});

	it.each([
		[
			"the constructor assignment",
			"constructor(r) { this.notifyPacer = new AuxNotifyPacer(r); }",
		],
		["an entry call", "f() { return this.notifyPacer.write(r, s); }"],
		["a type import", "g(p: AuxNotifyPacer) { return p; }"],
	])("admits %s", (_label, body) => {
		expect(pacerCensusHits(wrap(body))).toEqual([]);
	});

	it("admits the class import", () => {
		const source = [
			'import { AuxNotifyPacer } from "./aux-notify-pacer.js";',
			wrap(""),
		].join("\n");
		expect(pacerCensusHits(source)).toEqual([]);
	});
});
