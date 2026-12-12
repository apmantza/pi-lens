// mutation-lane: exclude
/**
 * #5667: the census of every generated measured column in the LSP docs.
 *
 * ## The recurrence this guards
 *
 * Three generated columns reached the committed docs from one night's
 * measurement with no agreement hold, each found only after a refresh PR had
 * carried a wrong cell: the capability matrix's `save` column (#3405, the
 * powershell flip of 2026-11-15) and the idle-eviction doc's `result`,
 * `respawn` and `coverage` columns (49ed14a6a flipped opengrep to
 * `unavailable`; a751c7a65 flipped csharp, dart and elixir). Each was caught in
 * review, one column at a time. This census names every column of every
 * generated table and, for each, either the hold that protects it or the
 * reason it has none, so the next generated column, or the next column that
 * loses its hold, fails here instead of in a review.
 *
 * The population is derived from the committed docs (every table in the three
 * generated docs), never from a list this file keeps of the tables it already
 * knows: a table nobody classified is a failure.
 *
 * `mode`, `save as declared` and the capability inventory's columns are
 * handshake facts: what the server advertises on `initialize`, a function of
 * the server build rather than a behavioural measurement a flaky night can
 * flip. They stay unheld, and the census records that they do.
 */
import * as fs from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	GENERATED_LSP_DOCS,
	IDLE_EVICTION_DOC_KEY,
	SAVE_VERDICT_KEY,
} from "../../scripts/lib/md-matrix.mjs";
import { stripCommentsAndStrings } from "../support/session-state-scan.js";
import { matchingCloseIndex, stripSource } from "../support/sweep-kit.js";

const ROOT = resolve(import.meta.dirname, "../..");
const read = (rel: string) => fs.readFileSync(resolve(ROOT, rel), "utf8");

type Held = {
	/** The refresh-state key that carries the pending night. */
	state: string;
	/** The module that holds the column, and the seam call it must make. */
	via: string;
	seam: "holdSettledCell" | "advancePendingClass";
	/**
	 * The column's own path through that seam (#5960 r4 C): text that must sit in
	 * the same block as a call to the seam. A hold proved by "the module calls the
	 * seam somewhere" stayed green when only one column's loop stopped using it,
	 * because another column's call still satisfied the match.
	 */
	commits?: string;
	/** Text the module must also carry, outside that block (the column's declaration). */
	declared?: string;
};
type Unheld = {
	kind: "handshake" | "registry" | "provenance" | "key" | "derived";
	why: string;
};
type Column = Held | Unheld;

const MATRIX = "docs/lsp-capability-matrix.md";
const CAPS = "docs/servercapabilities.md";
const IDLE = "docs/lsp-idle-eviction.md";

const heldByMatrix = (
	state: string,
	commits: string,
	declared?: string,
): Held => ({
	state,
	via: "scripts/lib/md-matrix.mjs",
	seam: "advancePendingClass",
	commits,
	declared,
});
// The two silence columns share one loop over SILENCE_AXES, so the loop's
// persisted pending (`nextState[axis.column]`) is the path and the axis table
// names which columns it serves.
const heldBySilenceAxis = (column: string): Held =>
	heldByMatrix(column, "nextState[axis.column]", 'column: "' + column + '"');
const saveHeld: Held = {
	state: SAVE_VERDICT_KEY,
	via: "scripts/lib/save-verdict.mjs",
	seam: "holdSettledCell",
};
const idleHeld: Held = {
	state: IDLE_EVICTION_DOC_KEY,
	via: "scripts/lib/lsp-idle-eviction-doc.mjs",
	seam: "holdSettledCell",
};
const key: Unheld = {
	kind: "key",
	why: "the row's identity, not a measurement",
};
const handshake = (why: string): Unheld => ({ kind: "handshake", why });
const provenance: Unheld = {
	kind: "provenance",
	why: "what the nightly ran (source, tool version, install route), recorded not measured",
};

/** Every generated table, by its exact header cells. */
const TABLES: Array<{
	doc: string;
	header: string[];
	columns: Record<string, Column>;
}> = [
	{
		doc: MATRIX,
		header: [
			"lang",
			"server",
			"mode",
			"clean-behavior",
			"first-publish",
			"tier",
			"src",
			"version",
			"install",
			"stale",
			"withdrawal",
			"open-clean",
		],
		columns: {
			lang: key,
			server: key,
			mode: handshake(
				"the advertised diagnostic mode (pull or push) read from the initialize reply, and `pull` only after a document pull answered (#6014): a server whose pulls only time out reads push-only and its row moves to the held table",
			),
			"clean-behavior": heldByMatrix(
				"clean-behavior",
				'nextState["clean-behavior"]',
			),
			"first-publish": heldByMatrix(
				"first-publish",
				'nextState["first-publish"]',
			),
			// Tier rides the clean-behavior pending record (`pendingTier`).
			tier: heldByMatrix("clean-behavior", "pendingTier"),
			src: provenance,
			version: provenance,
			install: provenance,
			stale: {
				kind: "derived",
				why: "the consecutive-night miss streak itself (`missed-probe`), a counter not a cell",
			},
			// #5960: held like first-publish, two agreeing nights for the first
			// measurement and for every change.
			withdrawal: heldBySilenceAxis("withdrawal"),
			"open-clean": heldBySilenceAxis("open-clean"),
		},
	},
	{
		doc: MATRIX,
		header: ["lang", "mode", "server", "src", "version", "install", "stale"],
		columns: {
			lang: key,
			mode: handshake(
				"the advertised diagnostic mode read from the initialize reply; a pull server reads here as push-only once its pulls only time out (#6014)",
			),
			server: key,
			src: provenance,
			version: provenance,
			install: provenance,
			stale: {
				kind: "derived",
				why: "the first night characterize-lsp did not measure the server, a stamp not a cell",
			},
		},
	},
	{
		doc: MATRIX,
		header: [
			"server",
			"save as declared",
			"publishes after save only",
			"verdict",
			"evidence",
		],
		columns: {
			server: key,
			"save as declared": handshake(
				"textDocumentSync.save as the server declares it on initialize",
			),
			"publishes after save only": saveHeld,
			verdict: saveHeld,
			evidence: saveHeld,
		},
	},
	{
		doc: CAPS,
		header: [
			"server",
			"mode",
			"ws-pull",
			"save",
			"def",
			"tDef",
			"decl",
			"ref",
			"hov",
			"sig",
			"dSym",
			"wSym",
			"cAct",
			"rnm",
			"impl",
			"cHir",
			"dCre",
			"cmds",
		],
		columns: Object.fromEntries(
			[
				"server",
				"mode",
				"ws-pull",
				"save",
				"def",
				"tDef",
				"decl",
				"ref",
				"hov",
				"sig",
				"dSym",
				"wSym",
				"cAct",
				"rnm",
				"impl",
				"cHir",
				"dCre",
				"cmds",
			].map((c) => [
				c,
				c === "server"
					? key
					: handshake("a capability the server advertises on initialize"),
			]),
		),
	},
	{
		doc: IDLE,
		header: [
			"server",
			"role",
			"declared",
			"result",
			"reason",
			"respawn",
			"coverage",
		],
		columns: {
			server: key,
			role: {
				kind: "registry",
				why: "the registry's primary or auxiliary role, read from clients/lsp/server.ts",
			},
			declared: {
				kind: "registry",
				why: "the registry's idleEviction declaration, read from clients/lsp/server.ts",
			},
			result: idleHeld,
			reason: idleHeld,
			respawn: idleHeld,
			coverage: idleHeld,
		},
	},
];

/**
 * The hand-written vocabulary tables of the generated docs: prose a person
 * edits, never written by a nightly step.
 */
const PROSE_TABLES = [
	["value", "meaning", "wait policy"],
	["Tier", "Signal", "Affirmative clean?", "Example"],
	["value", "meaning"],
];

/** Header cells of every table in `text` (a pipe line not preceded by one). */
function tableHeaders(text: string): string[][] {
	const lines = text.split("\n");
	const out: string[][] = [];
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].startsWith("|") || (i > 0 && lines[i - 1].startsWith("|")))
			continue;
		out.push(
			lines[i]
				.replace(/^\|/, "")
				.replace(/\|$/, "")
				.split("|")
				.map((c) => c.trim()),
		);
	}
	return out;
}

/** A call, not the definition (`function advancePendingClass(`) md-matrix owns. */
const seamCall = (seam: string) =>
	new RegExp("(?<!function\\s)\\b" + seam + "\\(");

/** One source text twice, offset-aligned: comments and strings blanked, and comments blanked with strings kept. */
type Texts = { code: string; kept: string };

/**
 * Whether `needle` is written as code in `texts` (#5960 r5, PRRT_kwDORt8rec7CvzMj).
 * A needle with no quote is read in the blanked text alone, so a comment or a
 * string holding it counts for nothing. A needle that carries a string key
 * (`nextState["clean-behavior"]`) is read in the strings-kept text, and only a
 * match whose first character is code counts: the same text inside a string
 * literal or a comment starts in a blanked position.
 */
function holdsAsCode(texts: Texts, needle: string): boolean {
	if (!/["'`]/.test(needle)) return texts.code.includes(needle);
	for (
		let at = texts.kept.indexOf(needle);
		at >= 0;
		at = texts.kept.indexOf(needle, at + 1)
	)
		if (texts.code[at] === needle[0]) return true;
	return false;
}

const textsOf = (source: string): Texts => ({
	code: stripCommentsAndStrings(source),
	kept: stripSource(source, { strings: "keep" }),
});

/**
 * The innermost `{ }` block around each call to `seam`, as both texts. The
 * brace walk runs over the strings-blanked text, so a brace in a literal cannot
 * move it; both texts keep every offset.
 */
function seamBlocks(source: string, seam: string): Texts[] {
	const { code, kept } = textsOf(source);
	const blocks: Texts[] = [];
	for (const call of code.matchAll(new RegExp(seamCall(seam), "g"))) {
		let depth = 0;
		let open = -1;
		for (let i = call.index - 1; i >= 0 && open < 0; i--) {
			if (code[i] === "}") depth++;
			else if (code[i] === "{" && depth-- === 0) open = i;
		}
		const close = open < 0 ? -1 : matchingCloseIndex(code, open, "{", "}");
		if (close >= 0)
			blocks.push({
				code: code.slice(open, close + 1),
				kept: kept.slice(open, close + 1),
			});
	}
	return blocks;
}

const same = (a: string[], b: string[]) =>
	a.length === b.length && a.every((c, i) => c === b[i]);

describe("every generated measured column is held or says why not (#5667)", () => {
	it("derives the table population from the generated docs and classifies each one", () => {
		expect([...GENERATED_LSP_DOCS].sort()).toEqual([CAPS, IDLE, MATRIX].sort());
		const unclassified: string[] = [];
		let seen = 0;
		for (const doc of GENERATED_LSP_DOCS) {
			for (const header of tableHeaders(read(doc))) {
				seen += 1;
				const registered = TABLES.some(
					(t) => t.doc === doc && same(t.header, header),
				);
				const prose = PROSE_TABLES.some((p) => same(p, header));
				if (!registered && !prose)
					unclassified.push(`${doc}: | ${header.join(" | ")} |`);
			}
		}
		expect(seen).toBeGreaterThanOrEqual(TABLES.length);
		expect(unclassified).toEqual([]);
		// The other direction: a registered table the docs no longer carry is a
		// stale census row, not a pass.
		for (const t of TABLES)
			expect(
				tableHeaders(read(t.doc)).some((h) => same(h, t.header)),
				`${t.doc} no longer has | ${t.header.join(" | ")} |`,
			).toBe(true);
	});

	it("names a hold or a reason for every column of every generated table", () => {
		for (const t of TABLES) {
			expect(Object.keys(t.columns).sort(), t.header.join("|")).toEqual(
				[...t.header].sort(),
			);
			for (const [name, column] of Object.entries(t.columns)) {
				if ("state" in column) continue;
				expect(column.why.length, `${t.doc} ${name}`).toBeGreaterThan(20);
			}
		}
	});

	it("keeps the handshake facts unheld: mode and save as declared", () => {
		const kindOf = (doc: string, name: string) =>
			TABLES.filter((t) => t.doc === doc).flatMap((t) =>
				name in t.columns ? [(t.columns[name] as Unheld).kind] : [],
			);
		expect(kindOf(MATRIX, "mode")).toEqual(["handshake", "handshake"]);
		expect(kindOf(MATRIX, "save as declared")).toEqual(["handshake"]);
	});

	it("proves every hold by the seam its module calls", () => {
		const held = TABLES.flatMap((t) =>
			Object.entries(t.columns).flatMap(([name, c]) =>
				"state" in c ? [{ doc: t.doc, name, ...c }] : [],
			),
		);
		// result, reason, respawn, coverage; the save column, verdict and
		// evidence; clean-behavior, first-publish and tier; withdrawal and
		// open-clean (#5960).
		expect(held.map((h) => `${h.doc}:${h.name}`).sort()).toEqual(
			[
				`${IDLE}:result`,
				`${IDLE}:reason`,
				`${IDLE}:respawn`,
				`${IDLE}:coverage`,
				`${MATRIX}:publishes after save only`,
				`${MATRIX}:verdict`,
				`${MATRIX}:evidence`,
				`${MATRIX}:clean-behavior`,
				`${MATRIX}:first-publish`,
				`${MATRIX}:tier`,
				`${MATRIX}:withdrawal`,
				`${MATRIX}:open-clean`,
			].sort(),
		);
		for (const h of held) {
			const source = stripCommentsAndStrings(read(h.via));
			expect(source, `${h.name} is held through ${h.seam} in ${h.via}`).toMatch(
				// A call, not the definition (`function advancePendingClass(`) md-matrix owns.
				seamCall(h.seam),
			);
			if (h.commits === undefined) continue;
			// #5960 r4 C: the column's own path, not any call in the module.
			expect(
				seamBlocks(read(h.via), h.seam).some((block) =>
					holdsAsCode(block, h.commits as string),
				),
				`${h.name} persists its pending (${h.commits}) in a block that calls ${h.seam} in ${h.via}`,
			).toBe(true);
			if (h.declared !== undefined)
				expect(
					holdsAsCode(textsOf(read(h.via)), h.declared),
					`${h.name} is declared (${h.declared}) in ${h.via}`,
				).toBe(true);
		}
	});
});

// #5960 r5 F18 (verify of round 5): holdsAsCode is the census's only reader of
// the source for a hold's own path, and nothing committed pinned it. Reverting it
// to read the strings-kept text (the r4 defect), or neutering its first-character
// test, left the census green on the real source; only hand plants proved the
// fix. Recurrence: a refactor that counts a needle inside a string, a template or
// a comment passes the census, so a comment that quotes a hold's commit satisfies
// it. The needles are the two hold paths the census names today.
describe("holdsAsCode counts a needle only where it is code (F18)", () => {
	const needles = ['nextState["clean-behavior"]', "nextState[axis.column]"];
	it.each(needles)(
		"refuses %s planted in a string, a template literal or a comment",
		(needle) => {
			const planted = {
				string: "const note = '" + needle + "';",
				template: "const note = `" + needle + "`;",
				comment: "// " + needle,
			};
			for (const [where, source] of Object.entries(planted))
				expect(holdsAsCode(textsOf(source), needle), where).toBe(false);
		},
	);
	it.each(needles)("counts %s written as code", (needle) => {
		expect(holdsAsCode(textsOf("const value = " + needle + ";"), needle)).toBe(
			true,
		);
	});
});
