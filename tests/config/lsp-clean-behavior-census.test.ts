/**
 * #3347 — the expiry check on the clean-signal marker class.
 *
 * ## The recurrence each assertion prevents
 *
 * The repaired `probe-clean-signal.mjs` rewrites the matrix's `clean-behavior`
 * column from a measurement (through the nightly `bot/lsp-docs-refresh` auto-PR),
 * while `silentOnClean` in clients/lsp/wait-policy/strategies.ts is
 * hand-maintained. The two sources drift in five distinct ways, and each one is a
 * live wait-policy defect rather than a docs nit:
 *
 *  1. a row measured `silent` with no marker — the cascade burns the whole
 *     in-lane wait it could skip (the pre-#458 situation);
 *  2. a marker on a row measured `publishes-*` — the cascade skips a wait the
 *     server would have resolved with a real publish (#3347's cue case);
 *  3. a marker whose server has NO measured push row at all — nothing can ever
 *     expire it, so it outlives the measurement that justified it (the escape
 *     that shipped in round 2: a marker added to `typos` passed the census);
 *  4. a push row whose cell goes blank or back to `TBD`/`unknown` — the row drops
 *     out of a matrix-driven comparison silently, taking its marker coverage
 *     with it;
 *  5. a row whose `mode` flips to `pull` while keeping a `silent` cell —
 *     `clean-behavior` is a push-wait measurement, so that combination is not
 *     evidence for the marker it still appears to support.
 *
 * So the census walks BOTH populations: every matrix row (1, 2, 4, 5) and every
 * registry entry (3). Deliberately a two-source governance test — it parses the
 * checked-in matrix with the same parser the nightly generator uses and reads the
 * real registry the LSP client imports; it recreates neither.
 *
 * ## The pull-strategy census (#5464), same file on purpose
 *
 * A third matrix reader would join the two that already exist; the pull census
 * reads the same `matrixRows()` and judges the same strategy table, so it lives
 * beside the push census rather than as a fourth parser (rival interface
 * considered: a standalone `lsp-pull-strategy-census.test.ts`; it lost because
 * it would re-parse the matrix a third time).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	MEASURED_CLEAN_BEHAVIORS,
	strategyKeyForLang,
} from "../../scripts/lib/clean-signal.mjs";
import {
	HELD_ROWS_MARKER,
	MEASURED_OPEN_CLEANS,
	MEASURED_WITHDRAWALS,
	mergeCharacterization,
	parseTable,
} from "../../scripts/lib/md-matrix.mjs";
import { LSP_SERVERS } from "../../clients/lsp/server.js";
import { isAuxiliary } from "../../clients/lsp/server-traits.js";
import { SERVER_DIAGNOSTIC_STRATEGIES } from "../../clients/lsp/wait-policy/strategies.js";
import { assertNonEmptyScan, auditRegistry } from "../support/sweep-kit.js";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const MATRIX_PATH = path.join(repoRoot, "docs", "lsp-capability-matrix.md");

/**
 * Named admissions for a push-only row the clean-signal probe has not yet
 * classified: `lang` → why. `unknown`/`TBD` is evidence in neither direction
 * (the #240 doctrine), but it has to be admitted BY NAME rather than filtered
 * out, or a measured row escapes the census simply by losing its cell.
 * Shrink-only: `staleAdmissions` reds when an admitted row becomes measured,
 * so a landed measurement cannot leave a stale exemption behind.
 *
 * The reason string is documentation for a human reader ONLY. Nothing reads it:
 * #3390 round 2 shipped a stale filter that skipped any admission whose reason
 * contained `docs-refresh bot`, so an admission survived the exact transition
 * the shrink-only claim is about — prose satisfying a guard, the self-excuse
 * direction AGENTS.md's detector rule forbids.
 */
const UNMEASURED_PUSH_ADMISSIONS = new Map<string, string>([
	[
		"groovy",
		"groovy-language-server publishes no release, so no nightly fixture can install it (#5123); the row is hand-added and its `unknown` cell stays until a run observes the server itself",
	],
	[
		"vue",
		"@vue/language-server: the `publishes-unversioned` cell was an artifact of #3390 (58/45 publishes attributed to vue were tinymist's); nightly 36046209160 re-measured 0/0 with the sink scoped, so the cell is `unknown` until a run observes vue itself publish",
	],
]);

interface MatrixRow {
	lang: string;
	server: string;
	mode: string;
	cleanBehavior: string;
	/** #5960: absent on a row built before the silence columns existed (`—`). */
	withdrawal?: string;
	openClean?: string;
}

const liveMatrixText = () => fs.readFileSync(MATRIX_PATH, "utf8");

/** The langs of the generated held table (a measured server with no curated row). */
function heldLangs(text: string = liveMatrixText()): string[] {
	const table = parseTable(text, HELD_ROWS_MARKER);
	if (!table) return [];
	const lang = table.header.indexOf("lang");
	return table.rows.map((cells) => cells[lang] ?? "");
}

function matrixRows(text: string = liveMatrixText()): MatrixRow[] {
	const table = parseTable(text, "| lang | server |");
	expect(table, "capability matrix table is parseable").not.toBeNull();
	const header = table!.header;
	const index = (name: string) => {
		const result = header.indexOf(name);
		expect(result, `the matrix carries a ${name} column`).toBeGreaterThan(-1);
		return result;
	};
	const lang = index("lang");
	const server = index("server");
	const mode = index("mode");
	const cleanBehavior = index("clean-behavior");
	const withdrawal = index("withdrawal");
	const openClean = index("open-clean");
	return table!.rows.map((cells) => ({
		lang: cells[lang] ?? "",
		server: cells[server] ?? "",
		mode: cells[mode] ?? "",
		cleanBehavior: cells[cleanBehavior] ?? "",
		withdrawal: cells[withdrawal] ?? "",
		openClean: cells[openClean] ?? "",
	}));
}

/**
 * Named admissions for a `mode=pull` matrix row whose strategy key has NO row in
 * SERVER_DIAGNOSTIC_STRATEGIES, so it waits on DEFAULT_STRATEGY (1500 ms): key →
 * why. A pull server answers authoritatively, so a cold answer slower than the
 * budget is abandoned as `touched=0` (#5464: deno, 4.15 s and 4.60 s on the
 * nightly runner against 1500 ms). The matrix says WHICH servers pull; only a
 * measured cold touch says what budget they need, so an unmeasured pull server
 * is admitted here BY NAME until a run records one, and an unlisted pull row
 * fails closed. Shrink-only: `stalePullAdmissions` reds when the key gains a
 * strategy row or leaves the pull population. The reason string is documentation
 * ONLY and is never read (see UNMEASURED_PUSH_ADMISSIONS).
 */
const UNMEASURED_PULL_ADMISSIONS = new Map<string, string>([
	[
		"json",
		"vscode-json-language-server: nightly handshake touch 1.04-1.17 s in 7 runs (2026-11-06..10), spawn and initialize included, all answered on the default; no cold-pull budget measured",
	],
	[
		"css",
		"vscode-css-language-server: nightly handshake touch 1.08-1.31 s in 7 runs (2026-11-06..10), spawn and initialize included, all answered on the default; no cold-pull budget measured",
	],
	[
		"html",
		"vscode-html-language-server: nightly handshake touch 1.21-1.53 s in 7 runs (2026-11-06..10), spawn and initialize included, all answered on the default; no cold-pull budget measured",
	],
	[
		"ruby",
		"ruby-lsp: the nightly handshake log reads ensureTool(ruby-lsp) UNAVAILABLE, so no cold pull was ever measured",
	],
	[
		"shuck",
		"shuck 0.2.13: nightly 50816810048 measured mode=pull with pull=answered and the gate's warm-clean touch in 363 ms of 1500 ms; no cold-pull budget measured",
	],
]);

/** Pull rows whose strategy key has no row and no named admission. */
function unaccountedPullRows(
	pullRows: MatrixRow[],
	strategyKeys: ReadonlySet<string>,
	admissions: Map<string, string>,
): string[] {
	return pullRows
		.filter((row) => {
			const key = strategyKeyForLang(row.lang);
			return !strategyKeys.has(key) && !admissions.has(key);
		})
		.map(
			(row) =>
				`${row.lang} (${row.server}): mode=pull with no SERVER_DIAGNOSTIC_STRATEGIES row for ${strategyKeyForLang(row.lang)} and no named admission — it waits on the 1500 ms default, which abandons a cold pull slower than that as touched=0 (#5464)`,
		);
}

/**
 * Rows whose `mode` is neither `pull` nor `push-only`. The census filters on
 * those two spellings, so a third spelling ("Pull", "pull+push", an
 * `error: …` cell) would drop its row out of both censuses silently: it is
 * unrecognized, so it is reported.
 */
function unrecognizedModeRows(rows: MatrixRow[]): string[] {
	return rows
		.filter((row) => row.mode !== "pull" && row.mode !== "push-only")
		.map(
			(row) =>
				`${row.lang} (${row.server}): mode=${JSON.stringify(row.mode)} is neither pull nor push-only, so no census judges its wait budget`,
		);
}

/**
 * Admissions whose justification is gone: TOTAL over the reason text. A
 * language in the held table (#6014: a curated pull row whose pulls only timed
 * out waits there) is still present, so its admission outlives the night.
 */
function stalePullAdmissions(
	pullRows: MatrixRow[],
	strategyKeys: ReadonlySet<string>,
	admissions: Map<string, string>,
	heldLangs: readonly string[] = [],
): string[] {
	return [...admissions.keys()]
		.filter(
			(key) =>
				strategyKeys.has(key) ||
				!(
					pullRows.some((row) => strategyKeyForLang(row.lang) === key) ||
					heldLangs.some((lang) => strategyKeyForLang(lang) === key)
				),
		)
		.map(
			(key) =>
				`${key}: stale unmeasured-pull admission — the key has a strategy row or no pull matrix row, so the admission must be deleted`,
		);
}

function markedServers(): string[] {
	return Object.entries(SERVER_DIAGNOSTIC_STRATEGIES)
		.filter(([, strategy]) => strategy.silentOnClean === true)
		.map(([serverId]) => serverId);
}

/**
 * Push rows that are neither measured nor admitted by name. Pure so the live
 * matrix and the state-table fixture below run the SAME predicate.
 */
function unaccountedPushRows(
	pushRows: MatrixRow[],
	admissions: Map<string, string>,
): string[] {
	return pushRows
		.filter(
			(row) =>
				!MEASURED_CLEAN_BEHAVIORS.has(row.cleanBehavior) &&
				!admissions.has(row.lang),
		)
		.map(
			(row) =>
				`${row.lang} (${row.server}): clean-behavior=${JSON.stringify(row.cleanBehavior)} is neither measured nor admitted — a push row that leaves the measured population takes its silentOnClean coverage with it`,
		);
}

/**
 * Admissions whose justification is gone: TOTAL over the reason text. An
 * admission is stale the moment no unmeasured push row for that lang exists —
 * the row became measured, changed mode, or left the matrix. The reason string
 * is never consulted (see UNMEASURED_PUSH_ADMISSIONS).
 */
function staleAdmissions(
	pushRows: MatrixRow[],
	admissions: Map<string, string>,
): string[] {
	return [...admissions.keys()]
		.filter(
			(lang) =>
				!pushRows.some(
					(row) =>
						row.lang === lang &&
						!MEASURED_CLEAN_BEHAVIORS.has(row.cleanBehavior),
				),
		)
		.map(
			(lang) =>
				`${lang}: stale unmeasured-push admission — the row is now measured (or gone), so the admission must be deleted`,
		);
}

/**
 * Measured push rows whose marker disagrees with their clean-behavior. A
 * `silent` row owes `silentOnClean`, except one measured `withdrawal=no`
 * (#6468): silence after a fix is a missed withdrawal there, so the marker
 * would let a lapsed wait read a still-broken file as clean (#5961, and the
 * #5960 census refuses it). Only the exact value `no` exempts: unmeasured or
 * unrecognized cells still owe the marker.
 */
function cleanMarkerMismatches(
	rows: MatrixRow[],
	marked: readonly string[],
): string[] {
	const mismatches: string[] = [];
	for (const row of rows) {
		if (
			row.mode !== "push-only" ||
			!MEASURED_CLEAN_BEHAVIORS.has(row.cleanBehavior)
		)
			continue;
		const key = strategyKeyForLang(row.lang);
		const isMarked = marked.includes(key);
		const shouldBeSilent =
			row.cleanBehavior === "silent" && row.withdrawal !== "no";
		if (isMarked !== shouldBeSilent) {
			mismatches.push(
				`${row.lang} (${row.server}) → ${key}: matrix clean-behavior=${row.cleanBehavior}, withdrawal=${JSON.stringify(row.withdrawal)}, registry silentOnClean=${isMarked}`,
			);
		}
	}
	return mismatches;
}

describe("#3347 clean-behavior marker census", () => {
	it("measures or admits by name every push row", () => {
		const pushRows = matrixRows().filter((row) => row.mode === "push-only");
		expect(unaccountedPushRows(pushRows, UNMEASURED_PUSH_ADMISSIONS)).toEqual(
			[],
		);
		expect(staleAdmissions(pushRows, UNMEASURED_PUSH_ADMISSIONS)).toEqual([]);

		// A floor, not a ratchet: the census must never pass by comparing nothing
		// (defect shape 10 — an empty census fails loud).
		const comparable = pushRows.filter((row) =>
			MEASURED_CLEAN_BEHAVIORS.has(row.cleanBehavior),
		);
		expect(comparable.length).toBeGreaterThanOrEqual(3);
	});

	it("expires an admission on measurement whatever its reason says", () => {
		// #3390 round 2 recurrence: the stale filter skipped any admission whose
		// reason contained "docs-refresh bot", so an admission outlived the very
		// transition the shrink-only claim covers (rows 3 and 9 below). The state
		// table is row state × admission present/absent × reason wording; the two
		// wordings must be indistinguishable in every arm.
		const row = (cleanBehavior: string): MatrixRow => ({
			lang: "fixturelang",
			server: "fixture-language-server",
			mode: "push-only",
			cleanBehavior,
		});
		const measured = [row("publishes-unversioned")];
		const unmeasured = [row("unknown")];
		const gone: MatrixRow[] = [];
		const none = new Map<string, string>();
		for (const reason of [
			"plain reason with no special wording",
			"awaits the docs-refresh bot after nightly 36046209160",
		]) {
			const admitted = new Map<string, string>([["fixturelang", reason]]);
			// 1: measured, no admission → nothing to report.
			expect(unaccountedPushRows(measured, none), reason).toEqual([]);
			expect(staleAdmissions(measured, none), reason).toEqual([]);
			// 2 and 3: measured row keeps an admission → stale, both wordings.
			expect(staleAdmissions(measured, admitted), reason).toHaveLength(1);
			// 4: unmeasured row with no admission → unaccounted.
			expect(unaccountedPushRows(unmeasured, none), reason).toHaveLength(1);
			// 5 and 6: unmeasured row with an admission → the admission's purpose.
			expect(unaccountedPushRows(unmeasured, admitted), reason).toEqual([]);
			expect(staleAdmissions(unmeasured, admitted), reason).toEqual([]);
			// 7: no push row, no admission → nothing to account for.
			expect(unaccountedPushRows(gone, none), reason).toEqual([]);
			expect(staleAdmissions(gone, none), reason).toEqual([]);
			// 8 and 9: the row left the push population → stale, both wordings.
			expect(staleAdmissions(gone, admitted), reason).toHaveLength(1);
		}
	});

	it("matches every measured push server in both directions", () => {
		expect(cleanMarkerMismatches(matrixRows(), markedServers())).toEqual([]);
	});

	// Recurrence it prevents (#6468): this rule demanded a marker that the #5960
	// silence census refuses, so no edit could turn the nightly census green.
	it("owes no marker for a silent row only when it measured no withdrawal", () => {
		const row = (withdrawal: string | undefined): MatrixRow => ({
			lang: "fixturelang",
			server: "fixture-language-server",
			mode: "push-only",
			cleanBehavior: "silent",
			withdrawal,
		});
		expect(cleanMarkerMismatches([row("no")], [])).toEqual([]);
		// Marked anyway: still a mismatch.
		expect(cleanMarkerMismatches([row("no")], ["fixturelang"])).toHaveLength(1);
		for (const value of [
			"yes",
			"unknown",
			"—",
			"",
			undefined,
			"No",
			"no (held)",
		]) {
			expect(
				cleanMarkerMismatches([row(value)], []),
				JSON.stringify(value),
			).toHaveLength(1);
		}
	});

	it("backs every silentOnClean marker with a measured silent push row", () => {
		const rows = matrixRows();
		const unsupported = markedServers()
			.map((serverId) => {
				const owned = rows.filter(
					(row) => strategyKeyForLang(row.lang) === serverId,
				);
				if (
					owned.some(
						(row) => row.mode === "push-only" && row.cleanBehavior === "silent",
					)
				)
					return undefined;
				const detail = owned.length
					? owned
							.map(
								(row) =>
									`${row.lang}: mode=${row.mode}, clean-behavior=${JSON.stringify(row.cleanBehavior)}`,
							)
							.join("; ")
					: "no matrix row maps to this server id";
				return `${serverId}: silentOnClean:true with no push-only matrix row measured silent (${detail}) — nothing can expire this marker`;
			})
			.filter((entry): entry is string => entry !== undefined);
		expect(unsupported).toEqual([]);
		// No floor on the marker population: an empty one is a legitimate state
		// (every server re-measured as publishing), and it cannot be reached
		// silently anyway — dropping a marker while its row still reads `silent`
		// reds the both-directions test above, per server.
	});

	it("never reads a clean-behavior measurement off a non-push row", () => {
		const offenders = matrixRows()
			.filter(
				(row) =>
					row.mode !== "push-only" &&
					MEASURED_CLEAN_BEHAVIORS.has(row.cleanBehavior),
			)
			.map(
				(row) =>
					`${row.lang} (${row.server}): mode=${row.mode} carries clean-behavior=${row.cleanBehavior} — clean-behavior is a push-wait measurement, so this row is evidence for neither direction of its silentOnClean marker`,
			);
		expect(offenders).toEqual([]);
	});
});

describe("#5464 pull-strategy census", () => {
	const strategyKeys = new Set(Object.keys(SERVER_DIAGNOSTIC_STRATEGIES));
	const pullRows = () => matrixRows().filter((row) => row.mode === "pull");

	// Recurrence: deno was a measured pull server (matrix `mode=pull`) with no
	// strategy row; it took the 1500 ms default and the nightly flipped red when
	// the runner slowed (#5464). The matrix is the instrument that says a server
	// pulls, so every pull row is judged against the strategy table.
	it("gives every pull row a strategy row or a named admission", () => {
		expect(unrecognizedModeRows(matrixRows())).toEqual([]);
		const rows = pullRows();
		// A floor, not a ratchet: the census must never pass by comparing nothing.
		expect(rows.length).toBeGreaterThanOrEqual(6);
		expect(
			unaccountedPullRows(rows, strategyKeys, UNMEASURED_PULL_ADMISSIONS),
		).toEqual([]);
		expect(
			stalePullAdmissions(
				rows,
				strategyKeys,
				UNMEASURED_PULL_ADMISSIONS,
				heldLangs(),
			),
		).toEqual([]);
	});

	// Recurrence: #6014 review r1 F6 (Greptile P1). A curated pull row measured
	// push-only (its pulls only time out) moves to the held table, so the pull
	// population loses json, css, html, ruby or rust and `stalePullAdmissions`
	// read their admissions as stale: the nightly refresh PR reddened on the
	// first timeout night. A language waiting in the held table is still
	// present. Every admitted curated pull row is demoted through the real
	// merge and the SAME predicates run over the merged document.
	it("keeps an admission while its server waits in the held table", () => {
		const live = pullRows();
		const demotable = live.filter((row) =>
			UNMEASURED_PULL_ADMISSIONS.has(strategyKeyForLang(row.lang)),
		);
		// A floor: the census must never pass by demoting nothing.
		expect(demotable.length).toBeGreaterThan(0);
		for (const row of demotable) {
			const doc = mergeCharacterization(
				liveMatrixText(),
				[{ lang: row.lang, server: row.server, mode: "push-only" }],
				new Map(),
				"ci",
				undefined,
				{ serverLangs: [row.lang], now: "2026-12-10" },
			)!.text;
			expect(heldLangs(doc), row.lang).toContain(row.lang);
			expect(
				matrixRows(doc).some((r) => r.lang === row.lang),
				row.lang,
			).toBe(false);
			expect(
				stalePullAdmissions(
					matrixRows(doc).filter((r) => r.mode === "pull"),
					strategyKeys,
					UNMEASURED_PULL_ADMISSIONS,
					heldLangs(doc),
				),
				row.lang,
			).toEqual([]);
		}
	});

	// State table: row population × strategy row × admission. Every cell other
	// than "has a row" or "admitted" is a report, whatever the reason says.
	it("reports an unlisted pull row and expires an admission whatever its reason says", () => {
		const row = (lang: string): MatrixRow => ({
			lang,
			server: `${lang}-language-server`,
			mode: "pull",
			cleanBehavior: "—",
		});
		const withRow = new Set(["fixturelang"]);
		const noRow = new Set<string>();
		const none = new Map<string, string>();
		for (const reason of [
			"plain reason",
			"awaits the nightly measurement after run 1",
		]) {
			const admitted = new Map<string, string>([["fixturelang", reason]]);
			// has a row, no admission → clean.
			expect(unaccountedPullRows([row("fixturelang")], withRow, none)).toEqual(
				[],
			);
			// no row, no admission → reported (the deno-on-master state).
			expect(
				unaccountedPullRows([row("fixturelang")], noRow, none),
				reason,
			).toHaveLength(1);
			// no row, admitted → accepted, not stale.
			expect(
				unaccountedPullRows([row("fixturelang")], noRow, admitted),
				reason,
			).toEqual([]);
			expect(
				stalePullAdmissions([row("fixturelang")], noRow, admitted),
				reason,
			).toEqual([]);
			// the row was added but the admission stayed → stale.
			expect(
				stalePullAdmissions([row("fixturelang")], withRow, admitted),
				reason,
			).toHaveLength(1);
			// the server left the pull population → stale.
			expect(stalePullAdmissions([], noRow, admitted), reason).toHaveLength(1);
			// an alias key resolves through strategyKeyForLang like the live rows.
			expect(
				unaccountedPullRows([row("jedi")], new Set(["python-jedi"]), none),
			).toEqual([]);
			// planted spellings nobody designed for: a re-cased lang is a different
			// key (reported, not matched), and a re-cased or compound mode is
			// unrecognized (reported, not dropped from the population).
			expect(
				unaccountedPullRows([row("Fixturelang")], withRow, none),
				reason,
			).toHaveLength(1);
			expect(
				unrecognizedModeRows([
					{ ...row("fixturelang"), mode: "Pull" },
					{ ...row("fixturelang"), mode: "pull+push-only" },
					{ ...row("fixturelang"), mode: "error: spawn failed" },
					row("fixturelang"),
					{ ...row("fixturelang"), mode: "push-only" },
				]),
				reason,
			).toHaveLength(3);
		}
	});
});

/**
 * #5960 S1: the silence census. `silentOnClean` (S2 renames it
 * `silenceMeansUnchanged`) lets a lapsed wait read clean. That is sound only for
 * a server whose silence means "my set did not change", which needs two facts
 * the `clean-behavior` column cannot give: the server withdraws a finding when
 * the file is fixed (`withdrawal=yes`), and a never-dirty clean open is silent
 * (`open-clean=silent`), so silence on it is the clean answer. The census reds
 * in both directions and moves no marker (telemetry first):
 *
 *  1. a marker on a server whose matrix row measured `withdrawal=no`: silence
 *     after a fix is then a missed withdrawal, and a lapsed wait read as clean
 *     would certify a file that still has its finding (#5961's shape);
 *  2. a push row measured `withdrawal=yes` and `open-clean=silent` with no
 *     marker: the source does not reflect the measurement, so a never-dirty file
 *     on that server never reads clean (#5960's five rows).
 *
 * ## State table
 *
 * The detector admits a short list of known-good forms and reports every other
 * value, so a spelling nobody planned never passes:
 *
 *   cell `withdrawal`: `yes` or `no` = measured; `—` or `unknown` = unmeasured;
 *   cell `open-clean`: `publishes` or `silent` = measured; `—` or `unknown` =
 *   unmeasured; ANY other spelling ("Yes", "yes (held)", "") is reported.
 *   A measured cell on a non-push row is reported (a pull row measures neither).
 *
 *   marker  withdrawal measured  admitted   verdict
 *   ------  -------------------  --------   -------
 *   set     `no`                 any        reported (contradicted)
 *   set     `yes`                no         clean
 *   set     `yes`                yes        the admission is stale, reported
 *   set     unmeasured           no         reported (nothing backs the marker)
 *   set     unmeasured           yes        clean (named, shrink-only)
 *
 *   row (push, non-auxiliary)  marker  admitted  verdict
 *   -------------------------  ------  --------  -------
 *   `yes` + `silent`           unset   no        reported (not reflected)
 *   `yes` + `silent`           unset   yes       clean (named, shrink-only)
 *   `yes` + `silent`           set     any       clean; an admission is stale
 *   unmeasured cell(s)         unset   yes       clean (named ahead of its first
 *                                                measurement)
 *   both cells measured, not
 *   `yes` + `silent`           any     yes       the admission is stale
 *   no push row for the lang   any     yes       the admission is stale
 *
 * The reason strings are documentation only and never read (see
 * UNMEASURED_PUSH_ADMISSIONS).
 */
const UNMEASURED_SILENCE_CELLS = new Set(["—", "unknown"]);

/**
 * Marker keys whose server has no measured `withdrawal` cell yet: key → why.
 * S1 adds the column; the nightly writes a value after two agreeing nights.
 * Shrink-only: `staleSilenceMarkerAdmissions` reds once the cell is measured,
 * so a landed measurement cannot leave an exemption behind.
 */
const UNMEASURED_SILENCE_MARKERS = new Map<string, string>();

/**
 * Rows measured `withdrawal=yes` and `open-clean=silent` that the source does
 * not reflect yet: lang → why. S2 marks them after two agreeing nights; S1 may
 * not move a marker, and without these names the first refresh PR that carries
 * the measurement would red this census before S2 could read it. Shrink-only:
 * `staleSilenceRowAdmissions` reds once the row is marked or no longer reads
 * that pair.
 */
const UNREFLECTED_SILENCE_ROWS = new Map<string, string>([
	["cue", "#5960 S2 marks it"],
	["dart", "#5960 S2 marks it"],
	["expert", "#5960 S2 marks it"],
	["terraform", "#5955 open: never-dirty file; #5960 S2 marks it"],
	["typst", "#5960 S2 marks it"],
]);

/**
 * The identities the two silence admission maps may hold: name → why it is
 * named. The maps above expire a name on measurement, but nothing stopped a new
 * name being added to them: an unmeasured row keeps its name by design, so any
 * unmeasured row (groovy, planted in the #6079 review) could be admitted with
 * the suite green. These records are the ceiling, checked through the sweep
 * kit's registered-or-fail audit (`auditRegistry`): a name in a map but not
 * here is unaccounted, a name here but not in the map is a stale exemption, and
 * a reason under 15 characters is refused. Growing an admission therefore
 * needs a second, visible edit here, and S2 deleting one must delete it here
 * too.
 */
const UNMEASURED_SILENCE_MARKER_CEILING: Readonly<Record<string, string>> = {};
const UNREFLECTED_SILENCE_ROW_CEILING: Readonly<Record<string, string>> = {
	cue: "#5960 S2 marks it",
	dart: "#5960 S2 marks it",
	expert: "#5960 S2 marks it",
	terraform: "#5955 open: never-dirty file; #5960 S2 marks it",
	typst: "#5960 S2 marks it",
};

/** The audit's problems for one admission map against its ceiling; empty means the map did not grow. */
function admissionGrowth(
	sweepName: string,
	admissions: ReadonlyMap<string, string>,
	ceiling: Readonly<Record<string, string>>,
): string[] {
	return auditRegistry({
		sweepName,
		flagged: admissions.keys(),
		registered: [],
		exemptions: ceiling,
		// A map S2 has emptied is shrunk, not dead.
		minFlagged: 0,
		minReasonLength: 15,
		remediation:
			"A named admission is shrink-only: measure the row, or add its identity to the ceiling record in this file with its reason, where a reviewer reads it.",
	}).problems;
}

const withdrawalOf = (row: MatrixRow) => row.withdrawal ?? "—";
const openCleanOf = (row: MatrixRow) => row.openClean ?? "—";
const pushRowsOf = (rows: MatrixRow[], key: string) =>
	rows.filter(
		(row) => row.mode === "push-only" && strategyKeyForLang(row.lang) === key,
	);

/** Silence cells no gate can resolve to a known-good value, and measurements off a push row. */
function unrecognizedSilenceCells(rows: MatrixRow[]): string[] {
	const out: string[] = [];
	for (const row of rows) {
		for (const [column, value, measured] of [
			["withdrawal", withdrawalOf(row), MEASURED_WITHDRAWALS],
			["open-clean", openCleanOf(row), MEASURED_OPEN_CLEANS],
		] as const) {
			const known = measured.has(value) || UNMEASURED_SILENCE_CELLS.has(value);
			if (!known)
				out.push(
					`${row.lang}: ${column}=${JSON.stringify(value)} is neither a measured value nor an unmeasured one, so no census can judge it`,
				);
			else if (measured.has(value) && row.mode !== "push-only")
				out.push(
					`${row.lang}: mode=${row.mode} carries ${column}=${value} — a silence measurement is a push-wait measurement`,
				);
		}
	}
	return out;
}

/** Markers whose server the matrix contradicts, or that nothing measured backs. */
function unbackedSilenceMarkers(
	rows: MatrixRow[],
	marked: readonly string[],
	admissions: Map<string, string>,
): string[] {
	const out: string[] = [];
	for (const key of marked) {
		const owned = pushRowsOf(rows, key);
		// A marker with no push row at all is the marker census's case 3.
		if (owned.length === 0) continue;
		const values = owned.map(withdrawalOf);
		if (values.includes("no"))
			out.push(
				`${key}: silentOnClean:true but its matrix row measured withdrawal=no — silence after a fix is a missed withdrawal there, and a lapsed wait read as clean would certify a file that still holds its finding`,
			);
		else if (!values.includes("yes") && !admissions.has(key))
			out.push(
				`${key}: silentOnClean:true with no measured withdrawal=yes row and no named admission — nothing backs the marker`,
			);
	}
	return out;
}

/** Marker admissions whose justification is gone: the key is unmarked or its cell is measured. */
function staleSilenceMarkerAdmissions(
	rows: MatrixRow[],
	marked: readonly string[],
	admissions: Map<string, string>,
): string[] {
	return [...admissions.keys()]
		.filter(
			(key) =>
				!marked.includes(key) ||
				pushRowsOf(rows, key).some((row) =>
					MEASURED_WITHDRAWALS.has(withdrawalOf(row)),
				),
		)
		.map(
			(key) =>
				`${key}: stale unmeasured-marker admission — the key is unmarked or its withdrawal cell is measured, so the admission must be deleted`,
		);
}

const isSilentWithdrawing = (row: MatrixRow) =>
	row.mode === "push-only" &&
	withdrawalOf(row) === "yes" &&
	openCleanOf(row) === "silent";

/** Rows measured withdrawing and silent on a clean open that no marker reflects. */
function unreflectedSilenceRows(
	rows: MatrixRow[],
	marked: readonly string[],
	auxiliary: ReadonlySet<string>,
	admissions: Map<string, string>,
): string[] {
	return rows
		.filter((row) => {
			const key = strategyKeyForLang(row.lang);
			return (
				isSilentWithdrawing(row) &&
				!marked.includes(key) &&
				!auxiliary.has(key) &&
				!admissions.has(row.lang)
			);
		})
		.map(
			(row) =>
				`${row.lang} (${row.server}): withdrawal=yes and open-clean=silent but ${strategyKeyForLang(row.lang)} has no silentOnClean marker — a never-dirty file never reads clean there (#5960)`,
		);
}

/** Row admissions whose justification is gone. */
function staleSilenceRowAdmissions(
	rows: MatrixRow[],
	marked: readonly string[],
	admissions: Map<string, string>,
): string[] {
	const measuredPair = (row: MatrixRow) =>
		MEASURED_WITHDRAWALS.has(withdrawalOf(row)) &&
		MEASURED_OPEN_CLEANS.has(openCleanOf(row));
	return [...admissions.keys()]
		.filter((lang) => {
			if (marked.includes(strategyKeyForLang(lang))) return true;
			const owned = rows.filter(
				(row) => row.lang === lang && row.mode === "push-only",
			);
			// Gone from the push population, or measured as something other than
			// the pair: the name has nothing left to cover. An unmeasured row keeps
			// its name (it is registered ahead of its first measurement). An empty
			// `owned` is "gone from the push population": `every` is true on it.
			return owned.every(
				(row) => measuredPair(row) && !isSilentWithdrawing(row),
			);
		})
		.map(
			(lang) =>
				`${lang}: stale unreflected-row admission — the row is marked, left the push population, or measured something other than withdrawal=yes with open-clean=silent, so the admission must be deleted`,
		);
}

const AUXILIARY_SERVER_IDS: ReadonlySet<string> = new Set(
	LSP_SERVERS.filter((server) => isAuxiliary(server)).map(
		(server) => server.id,
	),
);

describe("#5960 silence census (withdrawal and open-clean)", () => {
	// Recurrence it prevents: the nightly measured `silent` from a same-dirty edit
	// only, so a marker that lets a lapsed wait read clean had no evidence about
	// withdrawal or a clean open behind it (#6055: marksman and lua stayed
	// silent on a dirty file, and the gates read that as clean), and five rows
	// (cue, dart, expert, gleam, typst) never read a never-dirty file clean with
	// nothing connecting that to a marker.
	it("matches every marker and every measured silent-withdrawing row of the live matrix", () => {
		const rows = matrixRows();
		const marked = markedServers();
		expect(unrecognizedSilenceCells(rows)).toEqual([]);
		expect(
			unbackedSilenceMarkers(rows, marked, UNMEASURED_SILENCE_MARKERS),
		).toEqual([]);
		expect(
			staleSilenceMarkerAdmissions(rows, marked, UNMEASURED_SILENCE_MARKERS),
		).toEqual([]);
		expect(
			unreflectedSilenceRows(
				rows,
				marked,
				AUXILIARY_SERVER_IDS,
				UNREFLECTED_SILENCE_ROWS,
			),
		).toEqual([]);
		expect(
			staleSilenceRowAdmissions(rows, marked, UNREFLECTED_SILENCE_ROWS),
		).toEqual([]);
		// The admissions are shrink-only: neither map holds a name its ceiling
		// does not, and neither ceiling holds a name its map has dropped.
		expect(
			admissionGrowth(
				"unmeasured-marker admissions",
				UNMEASURED_SILENCE_MARKERS,
				UNMEASURED_SILENCE_MARKER_CEILING,
			),
		).toEqual([]);
		expect(
			admissionGrowth(
				"unreflected-row admissions",
				UNREFLECTED_SILENCE_ROWS,
				UNREFLECTED_SILENCE_ROW_CEILING,
			),
		).toEqual([]);
		// A floor, not a ratchet: the census must never pass by judging nothing.
		assertNonEmptyScan("silentOnClean markers", marked.length, 3);
		assertNonEmptyScan("auxiliary registry servers", AUXILIARY_SERVER_IDS.size);
	});

	const row = (over: Partial<MatrixRow>): MatrixRow => ({
		lang: "fixturelang",
		server: "fixture-language-server",
		mode: "push-only",
		cleanBehavior: "silent",
		withdrawal: "—",
		openClean: "—",
		...over,
	});
	const none = new Map<string, string>();
	const admitted = (key: string) => new Map([[key, "plain reason"]]);

	it("reds a marker whose row measured no withdrawal, whatever an admission says", () => {
		const rows = [row({ withdrawal: "no", openClean: "silent" })];
		expect(unbackedSilenceMarkers(rows, ["fixturelang"], none)).toHaveLength(1);
		expect(
			unbackedSilenceMarkers(rows, ["fixturelang"], admitted("fixturelang")),
		).toHaveLength(1);
	});

	it("reds a marker with nothing measured behind it unless it is named, and expires the name on measurement", () => {
		const unmeasured = [row({})];
		const measured = [row({ withdrawal: "yes", openClean: "silent" })];
		// Unmeasured and not named: nothing backs the marker.
		expect(
			unbackedSilenceMarkers(unmeasured, ["fixturelang"], none),
		).toHaveLength(1);
		// Named: accepted while the cell is unmeasured, stale once it is measured.
		const named = admitted("fixturelang");
		expect(unbackedSilenceMarkers(unmeasured, ["fixturelang"], named)).toEqual(
			[],
		);
		expect(
			staleSilenceMarkerAdmissions(unmeasured, ["fixturelang"], named),
		).toEqual([]);
		expect(
			staleSilenceMarkerAdmissions(measured, ["fixturelang"], named),
		).toHaveLength(1);
		// Measured withdrawing and marked: backed, no admission needed.
		expect(unbackedSilenceMarkers(measured, ["fixturelang"], none)).toEqual([]);
		// An admission for an unmarked key is stale whatever the row says.
		expect(staleSilenceMarkerAdmissions(unmeasured, [], named)).toHaveLength(1);
	});

	it("reds a measured silent-withdrawing row no marker reflects, and expires the name", () => {
		const silentWithdrawing = [row({ withdrawal: "yes", openClean: "silent" })];
		const none_ = none;
		const aux = new Set<string>();
		expect(
			unreflectedSilenceRows(silentWithdrawing, [], aux, none_),
		).toHaveLength(1);
		// Named (S2 pending): accepted; the name goes stale once marked or unmeasured.
		const named = admitted("fixturelang");
		expect(unreflectedSilenceRows(silentWithdrawing, [], aux, named)).toEqual(
			[],
		);
		expect(staleSilenceRowAdmissions(silentWithdrawing, [], named)).toEqual([]);
		expect(
			staleSilenceRowAdmissions(silentWithdrawing, ["fixturelang"], named),
		).toHaveLength(1);
		// Measured as something else: the name has nothing left to cover. Still
		// unmeasured (or half measured): it keeps its name. Gone from the push
		// population: stale.
		expect(
			staleSilenceRowAdmissions(
				[row({ withdrawal: "no", openClean: "silent" })],
				[],
				named,
			),
		).toHaveLength(1);
		expect(
			staleSilenceRowAdmissions([row({ withdrawal: "no" })], [], named),
		).toEqual([]);
		expect(staleSilenceRowAdmissions([row({})], [], named)).toEqual([]);
		expect(staleSilenceRowAdmissions([], [], named)).toHaveLength(1);
		expect(
			staleSilenceRowAdmissions([row({ mode: "pull" })], [], named),
		).toHaveLength(1);
		// Marked: reflected. An auxiliary's marker is unreadable (#5348): not owed.
		expect(
			unreflectedSilenceRows(silentWithdrawing, ["fixturelang"], aux, none_),
		).toEqual([]);
		expect(
			unreflectedSilenceRows(
				silentWithdrawing,
				[],
				new Set(["fixturelang"]),
				none_,
			),
		).toEqual([]);
		// Any other pair owes nothing: a server that publishes on a clean open, or
		// one that never withdraws, needs no marker to read a never-dirty file.
		for (const over of [
			{ withdrawal: "yes", openClean: "publishes" },
			{ withdrawal: "no", openClean: "silent" },
			{ withdrawal: "unknown", openClean: "silent" },
			{ withdrawal: "—", openClean: "—" },
		]) {
			expect(
				unreflectedSilenceRows([row(over)], [], aux, none_),
				JSON.stringify(over),
			).toEqual([]);
		}
		// A pull row never reads as one, even carrying the pair.
		expect(
			unreflectedSilenceRows(
				[row({ mode: "pull", withdrawal: "yes", openClean: "silent" })],
				[],
				aux,
				none_,
			),
		).toEqual([]);
	});

	it("resolves a lang alias to its strategy key like the live rows (markdown is marksman)", () => {
		const rows = [
			row({ lang: "markdown", withdrawal: "yes", openClean: "silent" }),
		];
		expect(unreflectedSilenceRows(rows, ["marksman"], new Set(), none)).toEqual(
			[],
		);
		expect(unreflectedSilenceRows(rows, [], new Set(), none)).toHaveLength(1);
		expect(
			unbackedSilenceMarkers([row({ lang: "markdown" })], ["marksman"], none),
		).toHaveLength(1);
	});

	// Recurrence it prevents (#6079 review F3): a fifth name (groovy, an
	// unmeasured row that keeps its name by design) joined the shrink-only map
	// and the census stayed green.
	it("reds a fifth admission identity, a dropped name's leftover ceiling entry and a reasonless one", () => {
		const grown = new Map(UNREFLECTED_SILENCE_ROWS).set(
			"groovy",
			"review plant: expands shrink-only list",
		);
		const problems = admissionGrowth(
			"unreflected-row admissions",
			grown,
			UNREFLECTED_SILENCE_ROW_CEILING,
		);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("groovy");
		expect(problems[0]).toContain("neither registered nor exempted");
		// S2 deletes `cue` from the map but not from the ceiling: the ceiling shrinks too.
		const shrunk = new Map(UNREFLECTED_SILENCE_ROWS);
		shrunk.delete("cue");
		expect(
			admissionGrowth(
				"unreflected-row admissions",
				shrunk,
				UNREFLECTED_SILENCE_ROW_CEILING,
			).join("\n"),
		).toContain("cue");
		// A ceiling entry with no real reason is refused.
		expect(
			admissionGrowth("unreflected-row admissions", new Map([["cue", "x"]]), {
				cue: "x",
			}).join("\n"),
		).toContain("no real reason");
		// The marker map is held the same way.
		expect(
			admissionGrowth(
				"unmeasured-marker admissions",
				new Map(UNMEASURED_SILENCE_MARKERS).set("groovy", "a plant, no more"),
				UNMEASURED_SILENCE_MARKER_CEILING,
			),
		).toHaveLength(1);
		// An emptied map is a shrunk one, not a dead sweep.
		expect(
			admissionGrowth("unreflected-row admissions", new Map(), {}),
		).toEqual([]);
	});

	it("reports a spelling nobody planned instead of passing it", () => {
		// Planted forms: a re-cased value, a compound value, an empty cell, and a
		// measurement on a pull row. Each is neither measured nor unmeasured.
		expect(
			unrecognizedSilenceCells([
				row({ withdrawal: "Yes" }),
				row({ withdrawal: "yes (held)" }),
				row({ openClean: "" }),
				row({ openClean: "SILENT" }),
				row({ mode: "pull", withdrawal: "yes" }),
			]),
		).toHaveLength(5);
		expect(
			unrecognizedSilenceCells([
				row({}),
				row({ withdrawal: "unknown", openClean: "unknown" }),
				row({ withdrawal: "no", openClean: "publishes" }),
				row({ mode: "pull", withdrawal: "—", openClean: "—" }),
			]),
		).toEqual([]);
	});
});
