/**
 * #6206: the pending late-primary and auxiliary pair store
 * (clients/lsp/pending-aux-coverage.ts) is written only through its named
 * operations, each from the one file admitted for it.
 *
 * Recurrence guarded: #6174 needed rounds r2, r4, r7 and r8 on this store
 * because nine write paths in four files decided its writes, and the
 * turn-end drain re-derived the same "foreign, then budget, then live
 * entry" order in five branches; one copy (the r7 ETUrf catch branch)
 * skipped its foreign step and spent another session's retry budget. The
 * order now lives in `settleDrainedPendingPair`; this census refuses the
 * next caller that writes around it.
 *
 * What the detector admits (AGENTS.md shape 69: known-good forms only):
 *
 * - Scope: the TypeScript under clients/, tools/ and mcp/, and index.ts.
 *   The store module is the owner and is exempt. Found on the AST, so a
 *   comment naming the module makes nothing.
 * - A static `import { ... } from ".../pending-aux-coverage.js"` whose
 *   names are READ or TYPE names, in any file.
 * - The same form naming a WRITE name, only in the file WRITE admits for
 *   it, and only as the callee of a call there: the op passed, assigned,
 *   returned or exported as a value is a hit.
 *
 * Every other form refuses: a namespace or default import, a re-export, an
 * `import x = require()`, a dynamic `import()` or `require()`, any other
 * string literal that names the module, a name no list classifies, and a
 * WRITE name outside its file. A store export that no list classifies
 * fails, and so does a row whose export is gone.
 *
 * Does not prove: a write reached through a READ op's return value (the
 * entries are frozen at store time, which the store's own tests pin), or a
 * module that loads the store through a computed specifier no literal
 * names.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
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

const OWNER_FILE = "clients/lsp/pending-aux-coverage.ts";
const MODULE_NAME = "pending-aux-coverage";

/**
 * Each write operation, with the one production file that may call it and
 * why. `null`: a test seam no production file may call.
 */
const WRITE: Readonly<Record<string, { file: string | null; why: string }>> = {
	markPendingAuxiliaryCoverage: {
		file: "clients/lsp/touch-wait.ts",
		why: "the aux-grace wait's producer mark (a fresh object per mark)",
	},
	markUnpublishedScan: {
		file: "clients/lsp/touch-wait.ts",
		why: "the aux-grace wait's mark for a scan that ended unpublished (#6512 V5)",
	},
	markPendingLatePrimaryCoverage: {
		file: "clients/lsp/owed-answer-opens.ts",
		why: "the touch's primary producer mark (#6094)",
	},
	dependentAnswered: {
		file: "clients/dispatch/integration.ts",
		why: "the cascade's own answer in time, which moves the question of a pair an earlier edit left (#6745); it adds no pair",
	},
	oweDependentAnswer: {
		file: "clients/dispatch/integration.ts",
		why: "the cascade's mark for a neighbour no current answer confirmed (#6745), synchronous after its re-read",
	},
	clearPendingAuxiliaryCoverage: {
		file: "clients/dispatch/runners/ast-grep-napi.ts",
		why: "napi's fresh evaluation supersedes a leftover ast-grep pair, synchronously",
	},
	recordNapiFallbackCoverage: {
		file: "clients/dispatch/runners/ast-grep-napi.ts",
		why: "napi records that it evaluated rules (the second, napi-coverage map)",
	},
	carryUntoldFindings: {
		file: "clients/lsp/client.ts",
		why: "the client's clear for new text keeps the untold findings, synchronously (#6094)",
	},
	drainPendingAuxiliaryCoverage: {
		file: "clients/turn-end/late-answers.ts",
		why: "the turn-end drain takes the whole store before its probe awaits",
	},
	withPendingPairClaimsAtSettle: {
		file: "clients/late-answer-drain.ts",
		why: "settlement claims its in-place pairs and owns one finally that releases this call's claims on every exit",
	},
	consumeSettledPendingPair: {
		file: "clients/late-answer-drain.ts",
		why: "settlement hand-off consumes the settled pair object it delivered or settled clean",
	},
	giveUpPendingLatePrimaryPair: {
		file: "clients/lsp/owed-answer-opens.ts",
		why: "the late open marks an owed primary pair given up for turn end or settle to record its gap",
	},
	markPendingLatePrimaryServed: {
		file: "clients/lsp/owed-answer-opens.ts",
		why: "the late open marks the pairs it sent as served on the held pair record so a later touch starts its own intent without replacing a settle claim",
	},
	keepSettledPrimaryPair: {
		file: "clients/late-answer-drain.ts",
		why: "settle and the commit gate keep a primary pair watermarked with the answer they read, without spending the re-arm budget",
	},
	releaseClaimedSettledPairs: {
		file: "clients/late-answer-drain.ts",
		why: "settle bound/abort/switch-off exits restore primary pairs verbatim and auxiliary pairs through the shared order",
	},
	setLateRequestsSent: {
		file: "clients/late-answer-drain.ts",
		why: "#6162: the one late-request sender counts its own asks per file and server",
	},
	drainPendingAuxCapEvictedCount: {
		file: "clients/turn-end/late-answers.ts",
		why: "the turn-end drain folds cap evictions into its reconciliation sum",
	},
	settleDrainedPendingPair: {
		file: "clients/turn-end/late-answers.ts",
		why: "the one post-await write for a drained pair (restore, re-arm, keep)",
	},
	keepCutPair: {
		file: "clients/turn-end/late-answers.ts",
		why: "the hold of a part the size cap cut puts its own pair back with the rows it printed (#6623)",
	},
	resetPendingAuxiliaryCoverage: {
		file: "clients/runtime-session.ts",
		why: "the session-boundary clear",
	},
	rearmPendingAuxiliaryCoverage: {
		file: null,
		why: "test seam; production re-arms through settleDrainedPendingPair",
	},
	resetNapiFallbackCoverageForTests: {
		file: null,
		why: "test seam",
	},
	// 6249 F6: a read, but no production caller is left; the absorb reads
	// peekLatePrimaryPairsToSettle, which includes the kept pairs.
	peekPendingLatePrimaryCoverage: {
		file: null,
		why: "test seam; production reads peekLatePrimaryPairsToSettle",
	},
};

/** Pure reads and constants: any file may import them. */
const READ: ReadonlySet<string> = new Set([
	"DEFAULT_LATE_AUX_REARM_TTL_MS",
	"MAX_LATE_AUX_REARMS",
	"MAX_NAPI_COVERAGE_ENTRIES",
	"MAX_PENDING_AUX_ENTRIES",
	"lateRequestKey",
	"lateRequestsSent",
	"canRearmPendingAuxiliary",
	"captureAuxPublicationBacklog",
	"hasDeliveredAnswer",
	"hasNewerLatePublication",
	"hasPendingAuxiliaryCoverage",
	"isAuxBacklogPublished",
	"owesAnswer",
	"primaryFindingKeys",
	"questionAskedAt",
	"isStoredPendingAuxiliaryPair",
	"isForeignDrainedPair",
	"isPendingAuxiliaryPastRearmTtl",
	"napiFallbackCoveredSince",
	"owedOpenIntent",
	"peekLatePrimaryPairsToSettle",
	"pendingAuxiliaryCoverageClaimCountForTests",
	"pendingAuxiliaryCoverageSize",
	"pendingPairGivenUpReason",
	"pendingPairServed",
	"readLateAuxRearmTtlMs",
]);

const TYPE: ReadonlySet<string> = new Set([
	"AuxPublicationBacklog",
	"DeliveredLateAnswer",
	"DrainedPairSettlement",
	"PendingAuxCoverageEntry",
	"PendingLateRole",
	"PendingOpenIntent",
]);

function namesModule(text: string): boolean {
	return text.includes(MODULE_NAME);
}

function sameNode(a: SgNode | null | undefined, b: SgNode): boolean {
	if (!a) return false;
	const ra = a.range();
	const rb = b.range();
	return ra.start.index === rb.start.index && ra.end.index === rb.end.index;
}

/** Every refused form in one source, as `<file>:<line> <what>`. */
export function storeWriteHits(rel: string, source: string): string[] {
	const hits: string[] = [];
	const program = parse(Lang.TypeScript, source).root();
	const at = (node: SgNode, what: string) =>
		hits.push(`${rel}:${node.range().start.line + 1} ${what}`);
	for (const literal of program.findAll({
		rule: { any: [{ kind: "string" }, { kind: "template_string" }] },
	})) {
		if (!namesModule(literal.text())) continue;
		const statement = literal.parent();
		if (
			!statement ||
			String(statement.kind()) !== "import_statement" ||
			!sameNode(statement.field("source"), literal)
		) {
			at(literal, "names the store outside a static import");
			continue;
		}
		const typeOnly = /^import\s+type\b/.test(statement.text());
		const clause = statement
			.children()
			.find((child) => String(child.kind()) === "import_clause");
		if (!clause) {
			at(statement, "side-effect import of the store");
			continue;
		}
		for (const part of clause.children()) {
			const kind = String(part.kind());
			if (kind === "named_imports") continue;
			if (kind === "," || kind === "type") continue;
			at(part, `${kind} import of the store`);
		}
		for (const specifier of clause.findAll({
			rule: { kind: "import_specifier" },
		})) {
			const name = specifier.field("name")?.text() ?? "";
			const local = specifier.field("alias")?.text() ?? name;
			const inlineType = /^type\s/.test(specifier.text());
			if (TYPE.has(name)) continue;
			if (READ.has(name)) continue;
			const write = WRITE[name];
			if (!write) {
				at(specifier, `imports ${name}, which no list classifies`);
				continue;
			}
			if (typeOnly || inlineType) continue;
			if (write.file !== rel) {
				at(
					specifier,
					`imports write op ${name} outside ${write.file ?? "any file"}`,
				);
				continue;
			}
			// 6249 F2: every leaf spelling the binding, whatever its kind (an
			// identifier, a shorthand property), so a form nobody planned for
			// is a hit, not a pass. Leaves only: an `import_specifier` spells
			// the name too, and its leaf is the one the next line admits.
			for (const use of program.findAll({
				rule: { regex: `^${local}$` },
			})) {
				if (use.children().length > 0) continue;
				const parent = use.parent();
				if (parent && String(parent.kind()) === "import_specifier") continue;
				if (
					parent &&
					String(parent.kind()) === "call_expression" &&
					sameNode(parent.field("function"), use)
				)
					continue;
				at(use, `uses write op ${name} as a value, not a call`);
			}
		}
	}
	return hits;
}

/** The names the store module exports. */
function ownerExports(source: string): string[] {
	const names: string[] = [];
	const program = parse(Lang.TypeScript, source).root();
	for (const statement of program.findAll({
		rule: { kind: "export_statement" },
	})) {
		const declaration = statement.field("declaration");
		if (!declaration) {
			names.push(
				`<unparsed export at line ${statement.range().start.line + 1}>`,
			);
			continue;
		}
		if (String(declaration.kind()) === "lexical_declaration") {
			for (const declarator of declaration.findAll({
				rule: { kind: "variable_declarator" },
			})) {
				names.push(declarator.field("name")?.text() ?? "<unnamed>");
			}
			continue;
		}
		names.push(declaration.field("name")?.text() ?? "<unnamed>");
	}
	return names.sort();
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

describe("the pending pair store has one write owner (#6206)", () => {
	it(
		"writes the store only through its named operations, from their admitted files",
		() => {
			const hits: string[] = [];
			const importers = new Set<string>();
			for (const file of productionFiles()) {
				const rel = relativePosix(root, file);
				if (rel === OWNER_FILE) continue;
				const source = readWalkedFile(file);
				if (source === undefined || !namesModule(source)) continue;
				importers.add(rel);
				hits.push(...storeWriteHits(rel, source));
			}
			// The six known importers; a walk that lost them is broken.
			assertNonEmptyScan("store importers", importers.size, 6);
			expect(hits, hits.join("\n")).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("classifies every store export, and no row outlives its export", () => {
		const source = readWalkedFile(path.join(root, OWNER_FILE));
		expect(source).toBeDefined();
		const exported = ownerExports(source ?? "");
		const classified = [...Object.keys(WRITE), ...READ, ...TYPE].sort();
		expect(exported).toEqual(classified);
		for (const [name, row] of Object.entries(WRITE))
			expect(row.why.length, name).toBeGreaterThan(5);
	});

	// The plants a reviewer would try (fixer contract: alias, indirect call,
	// a value through another binding), plus the import forms the gate must
	// not read as clean.
	it.each([
		[
			"alias in another file",
			"clients/lsp/aggregation.ts",
			'import { settleDrainedPendingPair as settle } from "./pending-aux-coverage.js";\nsettle(p, v, s);',
			"outside",
		],
		[
			"indirect call in the admitted file",
			"clients/late-answer-drain.ts",
			'import { keepSettledPrimaryPair } from "./lsp/pending-aux-coverage.js";\nconst f = keepSettledPrimaryPair;\nf(p);',
			"as a value",
		],
		[
			"re-export through another module",
			"clients/lsp/index.ts",
			'export { markPendingAuxiliaryCoverage } from "./pending-aux-coverage.js";',
			"outside a static import",
		],
		[
			"namespace import",
			"clients/runtime-turn.ts",
			'import * as store from "./lsp/pending-aux-coverage.js";',
			"namespace_import",
		],
		[
			"default import",
			"clients/runtime-turn.ts",
			'import store from "./lsp/pending-aux-coverage.js";',
			"identifier import",
		],
		[
			"dynamic import",
			"clients/runtime-turn.ts",
			'const m = await import("./lsp/pending-aux-coverage.js");',
			"outside a static import",
		],
		[
			"shorthand property in the admitted file",
			"clients/turn-end/late-answers.ts",
			'import { settleDrainedPendingPair } from "../lsp/pending-aux-coverage.js";\nconst ops = { settleDrainedPendingPair };\nops.settleDrainedPendingPair(p, s);',
			"as a value",
		],
		[
			"unclassified name",
			"clients/runtime-turn.ts",
			'import { pending } from "./lsp/pending-aux-coverage.js";',
			"no list classifies",
		],
	])("refuses a %s", (_label, rel, source, expected) => {
		const hits = storeWriteHits(rel, source);
		expect(hits.join("\n")).toContain(expected);
	});

	it("admits a read import anywhere and a write call in its file", () => {
		expect(
			storeWriteHits(
				"clients/lsp/aggregation.ts",
				'import { type PendingAuxCoverageEntry, canRearmPendingAuxiliary } from "./pending-aux-coverage.js";\ncanRearmPendingAuxiliary(p);',
			),
		).toEqual([]);
		expect(
			storeWriteHits(
				"clients/turn-end/late-answers.ts",
				'import { settleDrainedPendingPair as settle } from "../lsp/pending-aux-coverage.js";\nsettle(p, v, s);',
			),
		).toEqual([]);
	});
});
