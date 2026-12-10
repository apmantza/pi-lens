/**
 * #5323 D3: every measured server gets a capability-matrix row, through the
 * real nightly merges over a recorded run.
 *
 * Recurrences this file prevents:
 *  - `mergeCharacterization` never appended a row, so run 41462786084 measured
 *    48 servers and kept 30 rows: go, cpp, kotlin, fish and the rest never got
 *    a version or a stale mark (#4512 items 1 and 4).
 *  - #5325 round 1 appended them all to the curated table, with blank
 *    clean-behavior cells and fixture variants as rows, and the census redded
 *    the refresh PR (review r1 F1, F2).
 *  - #5325 round 3 promoted a held row the night its clean-behavior settled,
 *    so `fallow` (measured silent, no `silentOnClean` marker) would have
 *    joined the curated table and redded the census on the refresh PR.
 *  - The same fold gated only on the clean-behavior census, so a held row
 *    settled `empty-first` with no `emptyFirstPublish` marker would have
 *    joined the curated table and redded the first-publish census (CodeRabbit
 *    on #5325).
 *  - #5325 round 2 held them in a table that rewrote a run date every night
 *    (36 flips over two identical nights, so the refresh never landed
 *    flip-free) and dropped a held row the night its server was absent, with
 *    nothing moving a row on to the curated table (verify r2 F12, F13).
 *
 * Input: recorded run 42149703889 (characterize rows and provenance, the
 * clean-signal report rows) merged into the recorded matrix
 * `matrix-before-4338.md`, with the server set from the real registry and
 * fixtures, through the same calls the two nightly scripts make.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { LSP_SERVERS } from "../../clients/lsp/server.js";
import { SERVER_DIAGNOSTIC_STRATEGIES } from "../../clients/lsp/wait-policy/strategies.js";
import {
	buildMatrixObservations,
	COMPARABLE_FIRST_PUBLISH,
	MEASURED_CLEAN_BEHAVIORS,
	resolveTargetLangRows,
	strategyKeyForLang,
} from "../../scripts/lib/clean-signal.mjs";
import { probePopulation } from "../../scripts/lib/lsp-idle-eviction-probe.mjs";
import {
	HELD_ROWS_MARKER,
	mergeCharacterization,
	parseTable,
	refreshCapabilityMatrix,
} from "../../scripts/lib/md-matrix.mjs";
import { listRefreshFlips } from "../../scripts/lib/refresh-flips.mjs";
import { LSP_FIXTURES } from "../../scripts/smoke-tools.mjs";
import { assertNonEmptyScan, stripSource } from "../support/sweep-kit.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const MATRIX_DOC = "docs/lsp-capability-matrix.md";
const MARKER = "| lang | server |";
const BASE = read("tests/fixtures/lsp-nightly/matrix-before-4338.md");
const RUN = JSON.parse(read("tests/fixtures/lsp-nightly/42149703889.json"));

// The same expression characterize-lsp.mjs passes as `serverLangs`.
const SERVER_LANGS = probePopulation(LSP_SERVERS, LSP_FIXTURES).flatMap(
	({ fixture }) => (fixture ? [fixture.lang] : []),
);

type Run = { rows: any[]; provenance: Map<string, any>; clean: any[] };
const recorded = (absent: string[] = []): Run => ({
	rows: RUN.characterize.rows.filter((r: any) => !absent.includes(r.lang)),
	provenance: new Map(
		Object.entries(RUN.characterize.provenance).filter(
			([lang]) => !absent.includes(lang),
		),
	),
	clean: RUN.cleanSignal.rows.filter((r: any) => !absent.includes(r.lang)),
});

function characterize(
	doc: string,
	run: Run,
	day: string,
	extra: { probedLangs?: string[] } = {},
) {
	return mergeCharacterization(doc, run.rows, run.provenance, "ci", undefined, {
		serverLangs: SERVER_LANGS,
		now: day,
		...extra,
	})!;
}

// The registry markers, read the way the censuses read them. probe-clean-signal
// passes the same lookup (pinned below), which differs only for typescript7.
const strategy = (lang: string) =>
	SERVER_DIAGNOSTIC_STRATEGIES[strategyKeyForLang(lang)];
const silentOnClean = (lang: string) => strategy(lang)?.silentOnClean;
const markers = (lang: string) => ({
	silentOnClean: silentOnClean(lang),
	emptyFirstPublish: strategy(lang)?.emptyFirstPublish,
});

/** One nightly: characterize-lsp's merge, then probe-clean-signal's refresh. */
function night(
	doc: string,
	run: Run,
	day: string,
	lookup: typeof markers = markers,
): string {
	const merged = characterize(doc, run, day).text;
	return refreshCapabilityMatrix(
		merged,
		buildMatrixObservations(resolveTargetLangRows(run.clean)),
		{ src: "ci", now: day, markers: lookup },
	).text;
}

function held(text: string): Map<string, Record<string, string>> {
	const tbl = parseTable(text, HELD_ROWS_MARKER);
	const out = new Map<string, Record<string, string>>();
	for (const cells of tbl?.rows ?? [])
		out.set(
			cells[0],
			Object.fromEntries(tbl!.header.map((name, i) => [name, cells[i]])),
		);
	return out;
}

function curated(text: string): Map<string, Record<string, string>> {
	const tbl = parseTable(text, MARKER)!;
	return new Map(
		tbl.rows.map((cells) => [
			cells[0],
			Object.fromEntries(tbl.header.map((name, i) => [name, cells[i]])),
		]),
	);
}

const flips = (a: string, b: string) =>
	listRefreshFlips({ [MATRIX_DOC]: a }, { [MATRIX_DOC]: b });

const PUSH_NEW = [
	"cmake",
	"cpp",
	"expert",
	"fallow",
	"fish",
	"fsharp",
	"go",
	"kotlin",
	"powershell",
	"typos",
	"typst",
	"zizmor",
];
const VARIANTS = [
	"ast-grep-baseline",
	"effect-tsgo",
	"java-lombok",
	"lua-custom-provenance",
	"typescript-clean",
	"typescript-nested-root-markers",
	"typescript7",
	"typescript7-clean",
];

describe("#5323 matrix rows for every measured server (run 42149703889)", () => {
	// characterize-lsp.mjs runs on load and spawns servers, so its wiring is
	// pinned on comment-and-string-blanked source: the merge gets the server set
	// this file uses. Without it the merge adds no row (fail closed), which is
	// the D3 defect again.
	it("hands the characterize merge the registry server set (#5323)", () => {
		const blanked = stripSource(read("scripts/characterize-lsp.mjs"));
		expect(blanked).toMatch(
			/const serverLangs = probePopulation\(LSP_SERVERS, LSP_FIXTURES\)\.flatMap\(/,
		);
		expect(blanked).toMatch(
			/mergeCharacterization\(\s*text,\s*measuredRows,\s*provenance,\s*src,\s*undefined,\s*\{\s*serverLangs,/,
		);
	});

	it("holds every new push server, adds no curated row, and makes no variant a row", () => {
		const night1 = characterize(BASE, recorded(), RUN.date).text;
		expect([...held(night1).keys()].sort()).toEqual(PUSH_NEW);
		// The curated table, the census's whole population, gains nothing yet.
		expect([...curated(night1).keys()]).toEqual([...curated(BASE).keys()]);
		const anyRow = new Set([...held(night1).keys(), ...curated(night1).keys()]);
		// Variants measured a mode (and some a provenance line) and still have no row.
		expect(VARIANTS.filter((lang) => anyRow.has(lang))).toEqual([]);
		// A server the run did not measure has no row either.
		const unmeasured = RUN.characterize.rows
			.filter((r: any) => r.mode === "unknown")
			.map((r: any) => r.lang);
		assertNonEmptyScan("recorded unmeasured servers", unmeasured.length);
		expect(unmeasured.filter((lang: string) => anyRow.has(lang))).toEqual([]);
		// Every server lang the run measured has a row in one table or the other.
		const measured = RUN.characterize.rows
			.filter((r: any) => r.mode === "pull" || r.mode === "push-only")
			.map((r: any) => r.lang)
			.filter((lang: string) => SERVER_LANGS.includes(lang));
		assertNonEmptyScan("recorded measured server langs", measured.length, 40);
		expect(measured.filter((lang: string) => !anyRow.has(lang))).toEqual([]);
		expect(held(night1).get("go")).toEqual({
			lang: "go",
			mode: "push-only",
			server: "gopls",
			src: "ci",
			version: "—",
			install: "—",
			stale: "—",
		});
		expect(held(night1).get("fish")?.version).toBe("1.1.5");
	});

	it("rewrites nothing on a night that measures the same thing again (F12)", () => {
		const first = characterize(BASE, recorded(), "2026-11-06").text;
		const second = characterize(first, recorded(), "2026-11-07").text;
		expect(second).toBe(first);
		// Through both nightly writers: night 2 commits the hysteresis (the
		// promotions below), and a third identical night is flip-free.
		const n1 = night(BASE, recorded(), "2026-11-06");
		const n2 = night(n1, recorded(), "2026-11-07");
		const n3 = night(n2, recorded(), "2026-11-08");
		expect(flips(n2, n3)).toEqual([]);
	});

	it("keeps a held row its server's run did not measure, stale from the first missed night (F13)", () => {
		const n1 = characterize(BASE, recorded(), "2026-11-06").text;
		const n2 = characterize(n1, recorded(["cmake", "go"]), "2026-11-07").text;
		const n3 = characterize(n2, recorded(["cmake", "go"]), "2026-11-08").text;
		expect(held(n2).get("cmake")?.stale).toBe("since 2026-11-07");
		expect(held(n3).get("go")?.stale).toBe("since 2026-11-07");
		expect(held(n3).get("fsharp")?.stale).toBe("—");
		// The stale stamp is bookkeeping, as in the curated table: no flip.
		expect(flips(n1, n3)).toEqual([]);
		const back = characterize(n3, recorded(), "2026-11-09").text;
		expect(held(back).get("go")?.stale).toBe("—");
		// A subset run (`characterize-lsp.mjs kotlin`) measures only kotlin and
		// says nothing about the servers it did not run.
		const onlyKotlin = recorded(
			RUN.characterize.rows
				.map((r: any) => r.lang)
				.filter((lang: string) => lang !== "kotlin"),
		);
		const subset = characterize(n1, onlyKotlin, "2026-11-07", {
			probedLangs: ["kotlin"],
		}).text;
		expect(held(subset).size).toBe(PUSH_NEW.length);
		expect(
			[...held(subset).values()].filter((row) => row.stale !== "—"),
		).toEqual([]);
	});

	it("moves a held row to the curated matrix the night its clean-behavior commits (F13)", () => {
		const n1 = night(BASE, recorded(), "2026-11-06");
		// One observation is pending, as for a curated `unknown` cell.
		expect(held(n1).has("go")).toBe(true);
		expect(curated(n1).has("go")).toBe(false);
		const n2 = night(n1, recorded(), "2026-11-07");
		expect(held(n2).has("go")).toBe(false);
		expect(curated(n2).get("go")).toMatchObject({
			server: "gopls",
			mode: "push-only",
			"clean-behavior": "publishes-versioned",
			"first-publish": "direct",
			tier: "2",
			stale: "—",
		});
		// A server the probe never classified stays held, and so does fallow
		// (next test).
		expect([...held(n2).keys()].sort()).toEqual(["cmake", "fallow", "fsharp"]);
	});

	// The census's both-directions rule (tests/config/lsp-clean-behavior-census.test.ts),
	// the rule a promoted row can break, over a merged doc's curated table.
	function markerMismatches(text: string): string[] {
		return [...curated(text).values()]
			.filter(
				(row) =>
					row.mode === "push-only" &&
					MEASURED_CLEAN_BEHAVIORS.has(row["clean-behavior"]),
			)
			.filter(
				(row) =>
					(silentOnClean(row.lang) === true) !==
					(row["clean-behavior"] === "silent"),
			)
			.map((row) => `${row.lang}: ${row["clean-behavior"]}`);
	}

	// The first-publish census's both-directions rule
	// (tests/config/lsp-first-publish-census.test.ts) over a merged doc.
	function firstPublishMismatches(text: string): string[] {
		return [...curated(text).values()]
			.filter((row) => COMPARABLE_FIRST_PUBLISH.has(row["first-publish"]))
			.filter(
				(row) =>
					(SERVER_DIAGNOSTIC_STRATEGIES[strategyKeyForLang(row.lang)]
						?.emptyFirstPublish ===
						"indexing") !==
					(row["first-publish"] === "empty-first"),
			)
			.map((row) => `${row.lang}: ${row["first-publish"]}`);
	}

	it("keeps a held row settled empty-first without an emptyFirstPublish marker held (#5323)", () => {
		// The recorded run measures php empty-first (its marker exists). Here a
		// held server, go, measures the same way on both nights; gopls has no
		// marker, so the first-publish census would red the night it joined.
		expect(
			RUN.cleanSignal.rows.find((r: any) => r.lang === "php")?.firstPublish,
		).toBe("empty-first");
		expect(silentOnClean("go")).not.toBe(true);
		expect(
			SERVER_DIAGNOSTIC_STRATEGIES[strategyKeyForLang("go")]?.emptyFirstPublish,
		).toBeUndefined();
		const run = recorded();
		run.clean = run.clean.map((r: any) =>
			r.lang === "go" ? { ...r, firstPublish: "empty-first" } : r,
		);
		const n1 = night(BASE, run, "2026-11-06");
		const n2 = night(n1, run, "2026-11-07");
		const n3 = night(n2, run, "2026-11-08");
		for (const doc of [n2, n3]) {
			expect(held(doc).has("go")).toBe(true);
			expect(curated(doc).has("go")).toBe(false);
			expect(firstPublishMismatches(doc)).toEqual([]);
		}
		expect(n3).toBe(n2);
		// The other direction: go as recorded (direct) under a registry that
		// marks gopls `emptyFirstPublish: "indexing"`, which the census reds.
		const marked = (lang: string) =>
			lang === "go"
				? { ...markers(lang), emptyFirstPublish: "indexing" as const }
				: markers(lang);
		const m1 = night(BASE, recorded(), "2026-11-06", marked);
		const m2 = night(m1, recorded(), "2026-11-07", marked);
		expect(held(m2).has("go")).toBe(true);
		expect(
			curated(night(m1, recorded(), "2026-11-07")).get("go"),
		).toMatchObject({ "first-publish": "direct" });
		// The rows that did move carry a first-publish the census compares.
		const promoted = [...curated(n2).values()].filter((row) =>
			held(n1).has(row.lang),
		);
		assertNonEmptyScan(
			"promoted rows with a comparable first-publish",
			promoted.filter((row) =>
				COMPARABLE_FIRST_PUBLISH.has(row["first-publish"]),
			).length,
		);
	});

	it("keeps a settled held row held while its silentOnClean marker disagrees, so the census still passes (#5323)", () => {
		// The recorded run measures fallow silent, and the registry has no
		// marker for it: the census would red the night it joined the matrix.
		const fallow = RUN.cleanSignal.rows.find((r: any) => r.lang === "fallow");
		expect(fallow?.behavior).toBe("silent");
		expect(silentOnClean("fallow")).not.toBe(true);
		const n1 = night(BASE, recorded(), "2026-11-06");
		const n2 = night(n1, recorded(), "2026-11-07");
		const n3 = night(n2, recorded(), "2026-11-08");
		for (const doc of [n2, n3]) {
			expect(held(doc).has("fallow")).toBe(true);
			expect(curated(doc).has("fallow")).toBe(false);
		}
		// A refused row's bookkeeping is the same each night (F12).
		expect(n3).toBe(n2);
		// The rows that did move were checked against their markers.
		assertNonEmptyScan(
			"promoted held rows",
			[...curated(n2).keys()].filter((lang) => held(n1).has(lang)).length,
		);
		expect(markerMismatches(n2)).toEqual([]);
		expect(markerMismatches(n3)).toEqual([]);
		// Without the marker lookup nothing is resolved, so nothing moves.
		const blind = refreshCapabilityMatrix(
			characterize(n1, recorded(), "2026-11-07").text,
			buildMatrixObservations(resolveTargetLangRows(RUN.cleanSignal.rows)),
			{ src: "ci", now: "2026-11-07" },
		).text;
		expect([...held(blind).keys()].sort()).toEqual([...held(n1).keys()].sort());
		// probe-clean-signal.mjs runs on load and spawns servers, so its wiring
		// is pinned on blanked source: the refresh gets the marker lookup.
		expect(stripSource(read("scripts/probe-clean-signal.mjs"))).toMatch(
			/refreshCapabilityMatrix\([^;]*\bmarkers: \(lang\) => \(\{\s*silentOnClean: lookupSilentOnClean\(lang\),\s*emptyFirstPublish:\s*SERVER_DIAGNOSTIC_STRATEGIES\[strategyKeyForLang\(lang\)\]\s*\?\.emptyFirstPublish,/,
		);
	});
});

describe("#6014 a curated push row measured pull", () => {
	// Recurrence: #6014. Once pi-lens declares the `textDocument.diagnostic`
	// capability, pyright registers its pull and the nightly measures python
	// `pull`. The merge rewrote only mode, tier and src of an existing row, so
	// the row kept its push measurements (`publishes-versioned`, `direct`) and
	// the clean-behavior census redded the refresh PR.
	it("reads as a pull row through both nightly writers, so the census holds", () => {
		const run = recorded();
		const pulled: Run = {
			...run,
			rows: run.rows.map((r: any) =>
				r.lang === "python" ? { ...r, mode: "pull" } : r,
			),
			clean: run.clean.map((r: any) =>
				r.lang === "python"
					? { lang: "python", behavior: "n/a (pull)", tierLabel: "1" }
					: r,
			),
		};
		expect(curated(BASE).get("python")?.mode).toBe("push-only");

		const doc = night(BASE, pulled, "2026-12-10");

		expect(curated(doc).get("python")).toMatchObject({
			mode: "pull",
			"clean-behavior": "—",
			"first-publish": "n/a (pull)",
			tier: "1",
		});
		expect(
			[...curated(doc).values()].filter(
				(row) =>
					row.mode !== "push-only" &&
					MEASURED_CLEAN_BEHAVIORS.has(row["clean-behavior"]),
			),
		).toEqual([]);
	});
});

describe("#6014 a curated pull row whose pulls only time out", () => {
	const timedOut = (run: Run): Run => ({
		...run,
		rows: run.rows.map((r: any) =>
			r.lang === "json" ? { ...r, mode: "push-only" } : r,
		),
		clean: run.clean.map((r: any) =>
			r.lang === "json"
				? { lang: "json", behavior: "publishes-versioned", tierLabel: "2" }
				: r,
		),
	});

	// Recurrence: #6014 remainder. `mode` came from the advertised capability,
	// so a server that never answered a pull read `pull`, Tier 1 and `n/a (pull)`.
	// Reading it push-only in place leaves a curated push row with no measured
	// clean-behavior, which the clean-behavior census refuses, so the row waits
	// in the held table.
	it("leaves the curated table for the held table, keeping its provenance", () => {
		expect(curated(BASE).get("json")?.mode).toBe("pull");

		const doc = night(BASE, timedOut(recorded()), "2026-12-10");

		expect(curated(doc).has("json")).toBe(false);
		expect(held(doc).get("json")).toMatchObject({
			mode: "push-only",
			server: "vscode-json-language-server",
			install: "pi-lens-auto",
		});
		// No curated push row without a measured clean-behavior beyond the
		// named admissions the base already carries (vue, groovy).
		const unmeasuredPush = (text: string) =>
			[...curated(text).values()]
				.filter(
					(row) =>
						row.mode === "push-only" &&
						!MEASURED_CLEAN_BEHAVIORS.has(row["clean-behavior"]),
				)
				.map((row) => row.lang);
		expect(unmeasuredPush(doc)).toEqual(unmeasuredPush(BASE));
	});

	it("returns to the curated pull table the night a pull answers", () => {
		const demoted = night(BASE, timedOut(recorded()), "2026-12-10");

		const back = night(demoted, recorded(), "2026-12-11");

		expect(held(back).has("json")).toBe(false);
		expect(curated(back).get("json")).toMatchObject({
			mode: "pull",
			"clean-behavior": "—",
			"first-publish": "n/a (pull)",
			tier: "1",
		});
	});

	// Recurrence: the matrix `mode` was read from `support?.mode` in
	// characterize-lsp and probe-fixture; a copy that reads it again brings
	// the capability-only `pull` back for that script, and a read taken at the
	// touch (no wait for the outcome) brought back `unknown` for rust (#6014
	// review r1 F1, F2). Both go through the one shared read.
	it("both mode writers read the mode through readMeasuredDiagnosticMode", () => {
		for (const rel of [
			"scripts/characterize-lsp.mjs",
			"scripts/lib/probe-fixture.mjs",
		]) {
			const blanked = stripSource(read(rel));
			expect(blanked, rel).toMatch(/readMeasuredDiagnosticMode\(/);
			expect(blanked, rel).not.toMatch(/support\?\.mode/);
		}
	});
});
