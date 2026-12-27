/**
 * Tests for the pure helpers behind scripts/probe-clean-signal.mjs (#460):
 *   - scripts/lib/clean-signal.mjs  — classifyCleanBehavior, the PHASE-AWARE
 *     4-way classifier (2 publishes-versioned / 2* publishes-unversioned /
 *     3 silent / unknown). The phase dimension matters: a server that published
 *     only on the dirty touch and went silent on clean transitions (typescript —
 *     the true budget-wait case) must NOT be conflated with one that actively
 *     re-publishes version-lessly on clean transitions (opengrep — early-returns
 *     the wait at runtime).
 *   - scripts/lib/md-matrix.mjs     — the partial-doc MERGE guard (#390): a run
 *     that couldn't measure a server must NOT drop or blank its row.
 *
 * These are the classifier + merge logic the nightly relies on; spawning a server
 * is out of scope for a unit test (mirrors the repo pattern of testing script
 * helpers, not the scripts, per tests/scripts/changelog.test.ts).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	aggregateDriftRows,
	buildMatrixObservations,
	checkCleanSignalDrift,
	classifyCleanBehavior,
	classifyFirstPublish,
	COMPARABLE_FIRST_PUBLISH,
	createPublishTraceDrainer,
	describeFirstPublishAuthors,
	findCleanSignalDrift,
	resolveProbeServerId,
	resolveTargetLangRows,
	strategyKeyForLang,
	tallySilenceColumns,
	targetLangForFixture,
} from "../../scripts/lib/clean-signal.mjs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	createProbeFixture,
	probeWithinDeadline,
	SILENCE_PHASES_MS,
	unmeasuredTouch,
	type ProbeRow,
} from "../../scripts/lib/probe-fixture.mjs";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import {
	LSP_FIXTURES,
	realServerFixtures,
} from "../../scripts/smoke-tools.mjs";
import { stripSource } from "../support/sweep-kit.js";
import { RUN } from "../../scripts/lib/lsp-phase-grid.mjs";
import {
	mergeRows,
	mergeSrc,
	parseTable,
	replaceTable,
} from "../../scripts/lib/md-matrix.mjs";

/** One parsed `[lsp-pub]` record as the drainer pushes it into a phase sink. */
interface DrainedPublish {
	server: string;
	/** #4615: the document the row is about, absent on an unattributable row. */
	path?: string;
	pubVersion: string;
	diags: number;
	versioned: boolean;
}

const INTERLEAVED_FIXTURE = path.join(
	process.cwd(),
	"tests/fixtures/extension-logs/probe-clean-signal-interleaved.log",
);

/**
 * Drain one NDJSON sink window for one (server, document) through the real
 * drainer — the production offset/parse/filter path, fed from a buffer instead
 * of extension.log.
 */
function drainRows(
	logText: string,
	serverId: string,
	fixturePath: string,
): DrainedPublish[] {
	const bytes = Buffer.from(logText);
	const drain = createPublishTraceDrainer({
		readLog() {
			return {
				size: bytes.length,
				read(start) {
					const chunk = bytes.subarray(start).toString("utf8");
					return { chunk, bytesRead: bytes.length - start };
				},
			};
		},
	});
	const sink: DrainedPublish[] = [];
	drain(sink, serverId, fixturePath);
	return sink;
}

/** The saved interleaved sink window, drained for one (server, document). */
function drainFixtureLog(
	serverId: string,
	fixturePath: string,
): DrainedPublish[] {
	return drainRows(
		fs.readFileSync(INTERLEAVED_FIXTURE, "utf8"),
		serverId,
		fixturePath,
	);
}

/** One `[lsp-pub]` sink line, as the client's `logExtension` writes it. */
function pubLine(
	server: string,
	diags: number,
	documentPath?: string,
	versions: { pub: string; doc: string } = { pub: "undefined", doc: "1" },
): string {
	return `${JSON.stringify({
		subsystem: "lsp-pub",
		level: "debug",
		message: `server=${server} pubVersion=${versions.pub} docVersion=${versions.doc} diags=${diags}`,
		...(documentPath === undefined ? {} : { metadata: { path: documentPath } }),
	})}\n`;
}

/**
 * The probe's clean-open document sits under `clean-probe-open/` on a POSIX
 * host and under `clean-probe-open` plus a backslash on Windows (`path.join`);
 * the bare prefix also names the `-again` repeat, so only the separator tells
 * them apart. Recurrence it prevents: three `.includes("clean-probe-open/")`
 * reads matched nothing on Windows and the weekly run read `silent` for a
 * publish the simulated server had sent (#6122).
 */
const inOpenProbeDir = (file: string) => /clean-probe-open[\\/]/.test(file);

// #5960 r7 (PRRT_kwDORt8rec7Cyboi): a window that reads as empty is silence only
// if the read reached the end of the log. The drainer says so, and a sink that is
// empty after a read that did not is not evidence. Recurrence: the drainer
// returned normally with an untouched sink after a failed read, and the last
// repeat read `silent`.
describe("createPublishTraceDrainer: whether the log was read to its end (#5960 r7)", () => {
	const row = pubLine("marksman", 0, "/proj/a.md");
	const drainOnce = (opts: {
		text: string;
		offset?: number;
		read?: (start: number) => { chunk: string; bytesRead: number } | null;
	}) => {
		const bytes = Buffer.from(opts.text);
		const drain = createPublishTraceDrainer({
			readLog: () => ({
				size: bytes.length,
				read:
					opts.read ??
					((start) => {
						const chunk = bytes.subarray(start).toString("utf8");
						return { chunk, bytesRead: bytes.length - start };
					}),
			}),
		});
		drain.reset(opts.offset ?? 0);
		const sink: DrainedPublish[] = [];
		return { done: drain(sink, "marksman", "/proj/a.md"), sink };
	};
	it.each([
		["a complete read", { text: row }, true, 1],
		["nothing new", { text: row, offset: row.length }, true, 0],
		["a read that failed", { text: row, read: () => null }, false, 0],
		[
			// The read ended on a line boundary but short of the log's size.
			"a short read",
			{
				text: row + row,
				read: (start: number) => ({
					chunk: (row + row).slice(start, start + row.length),
					bytesRead: row.length,
				}),
			},
			false,
			1,
		],
		["a partial last line", { text: row + row.slice(0, 20) }, false, 1],
		["no complete line", { text: row.trimEnd() }, false, 0],
		// The log is smaller than the cursor: it was rotated or truncated, and
		// whatever was in it before is gone.
		["a log that shrank", { text: row, offset: row.length + 50 }, false, 1],
	])("returns the read's verdict for %s", (_name, opts, done, kept) => {
		const read = drainOnce(opts);
		expect(read.done).toBe(done);
		expect(read.sink).toHaveLength(kept);
	});
});

// #6083 r2: the producer's shared `primaryAnswered` verdict rides every
// collecting touch, so the silence gate admits it as a key on both shapes and
// requires it to agree with the shape's own verdict. Omitting the key blanks
// a ready server's measured silence to `unknown` (CI run 49421798178); a
// contradictory verdict is not an admitted shape either.
describe("unmeasuredTouch admits the primary-answer verdict (#6083)", () => {
	it("admits a confirmed touch carrying primaryAnswered: true", () => {
		expect(
			unmeasuredTouch(
				{ diags: [], confirmation: "confirmed", primaryAnswered: true },
				"marksman",
			),
		).toBeUndefined();
	});
	it("refuses a confirmed touch claiming primaryAnswered: false", () => {
		expect(
			unmeasuredTouch(
				{ diags: [], confirmation: "confirmed", primaryAnswered: false },
				"marksman",
			),
		).toBeDefined();
	});
	it("admits a quiet-deadline touch carrying primaryAnswered: false", () => {
		expect(
			unmeasuredTouch(
				{
					diags: [],
					inconclusive: true,
					inconclusiveReason: "diagnostics-wait",
					inconclusiveServerIds: ["marksman"],
					primaryAnswered: false,
				},
				"marksman",
			),
		).toBeUndefined();
	});
	it("refuses a quiet-deadline touch claiming primaryAnswered: true", () => {
		expect(
			unmeasuredTouch(
				{
					diags: [],
					inconclusive: true,
					inconclusiveReason: "diagnostics-wait",
					inconclusiveServerIds: ["marksman"],
					primaryAnswered: true,
				},
				"marksman",
			),
		).toBeDefined();
	});
	// #6669: after #6564 an empty set overtaken by an older owed send leaves the
	// touch a quiet deadline carrying the reused-answer note. That note does not
	// say the send failed; its absence blanked marksman's withdrawal and clean-open.
	it("admits a quiet-deadline touch carrying a reused answer", () => {
		expect(
			unmeasuredTouch(
				{
					diags: [],
					inconclusive: true,
					inconclusiveReason: "diagnostics-wait",
					inconclusiveServerIds: ["marksman"],
					primaryAnswered: false,
					binding: { boundToCurrentDisk: "unknown" },
					reusedAnswer: { serverId: "marksman", publishedAt: 1 },
				},
				"marksman",
			),
		).toBeUndefined();
	});
	// A confirmed touch that reused an older answer did not answer this send,
	// so it is still refused rather than admitted as this window's evidence.
	it("refuses a confirmed touch whose answer was reused", () => {
		expect(
			unmeasuredTouch(
				{
					diags: [],
					confirmation: "confirmed",
					primaryAnswered: true,
					reusedAnswer: { serverId: "marksman", publishedAt: 1 },
				},
				"marksman",
			),
		).toBeDefined();
	});
});

describe("classifyCleanBehavior (phase-aware 4-way)", () => {
	it("scopes an interleaved extension.log trace to the row's server and document", () => {
		// #3390 recurrence: a shared extension.log lets another live server's
		// publish become this row's first-publish and clean-signal evidence.
		// #4615: the same log also holds other DOCUMENTS of the same server id
		// (five typescript fixtures), so the drain is scoped to both.
		const drainA = drainFixtureLog("server-a", "/proj/a.ts");
		const own = drainA;
		expect(own).toHaveLength(2);
		expect(own.map((publish) => publish.diags)).toEqual([1, 0]);
		expect(
			classifyCleanBehavior({
				dirtyPublishes: own.slice(0, 1).length,
				dirtyVersioned: 1,
				cleanTransitionPublishes: own.slice(1).length,
				cleanTransitionVersioned: 1,
			}).behavior,
		).toBe("publishes-versioned");
		// The other server's rows are in the same window, interleaved, and do not
		// leak into A's phase; the same server on another document neither.
		expect(
			drainFixtureLog("server-b", "/proj/b.ts").map((p) => p.diags),
		).toEqual([7, 6]);
		expect(drainFixtureLog("server-a", "/proj/b.ts")).toEqual([]);
	});
	it("scopes an auxiliary fixture's trace to the auxiliary, not the file's primary (#3665)", () => {
		// #3665 recurrence (the inverse of #3390): the probe resolved serverId by
		// `role !== "auxiliary"`, so the ast-grep row read typescript's two
		// unversioned publishes instead of ast-grep's three versioned ones.
		const drainFor = (serverId: string | undefined) =>
			drainFixtureLog(serverId as string, "/proj/sample.ts");
		// `getServersForFileWithConfig` order for a .ts file with the ast-grep aux.
		const servers = [
			{ id: "typescript" },
			{ id: "ast-grep", role: "auxiliary" },
		];
		const auxFixture = { lang: "ast-grep", auxiliaryServerIds: ["ast-grep"] };
		const primaryFixture = { lang: "typescript" };

		const auxId = resolveProbeServerId(auxFixture, servers);
		expect(auxId).toBe("ast-grep");
		const auxTrace = drainFor(auxId);
		expect(auxTrace.map((p) => p.versioned)).toEqual([true, true, true]);
		expect(auxTrace.every((p) => p.server === "ast-grep")).toBe(true);

		// #3390 behaviour kept: a non-auxiliary fixture still resolves the primary.
		const primaryId = resolveProbeServerId(primaryFixture, servers);
		expect(primaryId).toBe("typescript");
		expect(drainFor(primaryId).map((p) => p.versioned)).toEqual([false, false]);
	});
	it("probeFixture attributes an auxiliary row to the auxiliary's own publishes (#3665 call site)", async () => {
		// #3665 recurrence: the unit test above pinned the helper, while a revert
		// of the CALL SITE to the primary-by-role expression stayed green. This
		// drives the production row construction (`createProbeFixture`, the step
		// scripts/probe-clean-signal.mjs runs per fixture) with a fake LSP whose
		// touches append the saved interleaved typescript/ast-grep window to the
		// log the real drainer reads: dirty touch = ts(unversioned), ast-grep v1,
		// ast-grep v2; clean touch = ts(unversioned), ast-grep v3.
		const lines = fs
			.readFileSync(INTERLEAVED_FIXTURE, "utf8")
			.trimEnd()
			.split("\n")
			.slice(4);
		let log = Buffer.alloc(0);
		const drain = createPublishTraceDrainer({
			readLog() {
				return {
					size: log.length,
					read(start) {
						const chunk = log.subarray(start).toString("utf8");
						return { chunk, bytesRead: log.length - start };
					},
				};
			},
		});
		const dst = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-probe-fixture-"),
		);
		try {
			const absFile = path.join(dst, "sample.ts");
			fs.writeFileSync(absFile, "export const x = 1;\n");
			// #4615: the saved window names its own document; re-stamp it to THIS
			// fixture's file so the rows are the ones its phase may claim.
			const stamped = lines.map((line) => {
				const row = JSON.parse(line) as { metadata?: { path: string } };
				row.metadata = { path: absFile };
				return JSON.stringify(row);
			});
			const phases = [stamped.slice(0, 3), stamped.slice(3)];
			let touches = 0;
			const probeFixture = createProbeFixture({
				lsp: {
					supportsLSP: () => true,
					// The wrapper `touchFile` has returned since #1179: the dirty touch
					// answers with one finding, the clean touch with none. A bare array
					// here kept the probe's own `Array.isArray` reading green while it
					// printed `dirtyDiags=0` for every real row (#4466 review F3).
					async touchFile() {
						const next = phases[touches++] ?? [];
						log = Buffer.concat([log, Buffer.from(`${next.join("\n")}\n`)]);
						return {
							diags:
								touches === 1
									? [{ message: "ast-grep finding", source: "ast-grep" }]
									: [],
							inconclusive: false,
						};
					},
					getWorkspaceDiagnosticsSupport: async () => ({ mode: "push-only" }),
				},
				repoRoot: process.cwd(),
				install: false,
				initLSPConfig: undefined,
				getServersForFileWithConfig: () => [
					{ id: "typescript" },
					{ id: "ast-grep", role: "auxiliary" },
				],
				bootstrapFixtureWorkspace: async () => ({ absFile }),
				drainPublishTrace: drain,
				flushPublishTrace: async () => undefined,
				pubLogSize: () => log.length,
				sleep: async () => undefined,
			});
			const row = {
				lang: "ast-grep",
				serverId: undefined as string | undefined,
				behavior: "unknown",
				tier: 0,
				tierLabel: "",
				mode: "?",
				detail: "",
				firstPublish: "unknown",
				cleanFixture: false,
			};
			await probeFixture(
				{
					lang: "ast-grep",
					file: "sample.ts",
					auxiliaryServerIds: ["ast-grep"],
				},
				dst,
				row,
			);
			expect(row.serverId).toBe("ast-grep");
			expect(row.behavior).toBe("publishes-versioned");
			expect(row.detail).toContain("dirtyPubs=2(v:2) cleanPubs=1(v:1)");
			expect(row.detail).toContain("dirtyDiags=1");
		} finally {
			fs.rmSync(dst, { recursive: true, force: true });
		}
	});
	describe("#4615 publish-trace attribution (document-scoped, fail-closed)", () => {
		it("drops a publish row that names no document", () => {
			// A line from a writer that predates the path stamp cannot be shown to
			// be this fixture's, so it is not evidence in either direction. Dropping
			// it under-counts a phase (conservative); keeping it is how a foreign
			// client decided a classification.
			expect(
				drainRows(pubLine("typescript", 1), "typescript", "/proj/x.ts"),
			).toEqual([]);
		});

		it("drops another live client's publish for the same server id", () => {
			const window =
				pubLine("typescript", 0, "/proj/x.ts") +
				pubLine("typescript", 1, "/proj/other-fixture/bad.ts");
			expect(
				drainRows(window, "typescript", "/proj/x.ts").map((p) => p.diags),
			).toEqual([0]);
		});

		it("probeFixture classifies a clean fixture empty-only when a foreign row lands in its phase (#4615)", async () => {
			// The plant: the clean fixture's own settled answer is the empty publish,
			// and a still-live sibling fixture's finding-bearing row flushes into
			// the same phase — the 2026-10-18..20 sequence, reproduced in the sink's
			// arrival order. A clean fixture's file has no finding to publish, so
			// `direct` from it is never its measurement.
			const row = await probePhaseTrace((absFile) => [
				pubLine("typescript", 0, absFile),
				pubLine("typescript", 1, "/proj/other-fixture/bad.ts"),
			]);
			expect(row.firstPublish).toBe("empty-only");
			expect(row.firstPublish).not.toBe("direct");
			expect(row.detail).toContain("first-publish=empty-only");
		});

		it("probeFixture refuses the direct class from a clean fixture even on its own path (#4615)", async () => {
			// The same file name never carries a finding in a `clean: true` fixture,
			// so a finding-bearing row attributed to it means the trace (or the
			// fixture's flag) is wrong. Refuse the class instead of writing it.
			const row = await probePhaseTrace((absFile) => [
				pubLine("typescript", 1, absFile),
			]);
			expect(row.firstPublish).toBe("unknown");
			expect(row.detail).toContain("refused (#4615)");
		});

		it("keeps a clean fixture's own empty-first class out of the matrix (#4615)", async () => {
			// The reviewer's sequence, end to end: the clean fixture's OWN document
			// publishes the empty set and then a finding-bearing one — the shape
			// `classifyFirstPublish` reads as `empty-first` — and no dirty sibling
			// exists (an unmeasured or absent one). A clean file has no finding to
			// publish, so this trace is not the axis's measurement in EITHER
			// comparable class: refusing only `direct` refused half the gap. The
			// producer must refuse the row, and the resolver must hand the matrix
			// nothing rather than the clean fixture's class.
			const row = await probePhaseTrace((absFile) => [
				pubLine("typescript", 0, absFile),
				pubLine("typescript", 1, absFile),
			]);
			expect(row.firstPublish).toBe("unknown");
			expect(row.detail).toContain("first-publish=unknown");
			expect(row.detail).toContain("refused (#4615)");
			const resolved = resolveTargetLangRows([
				{
					lang: "typescript-clean",
					cleanFixture: true,
					behavior: String(row.behavior),
					firstPublish: String(row.firstPublish),
				},
			]);
			expect(resolved).toHaveLength(1);
			expect(resolved[0].firstPublishFrom).toBeUndefined();
			expect(resolved[0].firstPublish).not.toBe("empty-first");
			expect(buildMatrixObservations(resolved)[0].firstPublish).toBeNull();
		});

		it("pins terraform's recorded burst as direct under document scoping (#4615 cross-document attribution)", () => {
			// Recurrence: #4615 cross-document attribution, second instance. The
			// pre-#4615 drainer kept rows by server id alone, so terraform-ls's
			// EMPTY set for the WORKSPACE DIRECTORY URI, published in the same ~1 ms
			// burst as the file's own finding, counted as the dirty file's first
			// publish and classified `empty-first`. That is how the 2026-10-17..20
			// nights were read. The fixture is one recorded burst (2026-10-22,
			// terraform-ls 0.39.0): the directory row (diags=0, path = the workspace
			// directory) leads each pair, then bad.tf (diags=1). Scoped to bad.tf,
			// the first dirty-phase row is the file's own finding: `direct`.
			const file = "/proj/terraform-burst/bad.tf";
			const burst = fs.readFileSync(
				path.join(
					process.cwd(),
					"tests/fixtures/extension-logs/probe-clean-signal-terraform-burst.log",
				),
				"utf8",
			);
			const scoped = drainRows(burst, "terraform", file);
			expect(scoped.map((publish) => publish.diags)).toEqual([1, 1, 1]);
			expect(scoped.every((publish) => publish.path === file)).toBe(true);
			expect(classifyFirstPublish(scoped.slice(0, 2)).firstPublish).toBe(
				"direct",
			);
			// The directory rows are real in the same burst. Pinned here so the
			// test cannot pass by the directory rows being absent from the fixture.
			expect(
				drainRows(burst, "terraform", "/proj/terraform-burst").map(
					(publish) => publish.diags,
				),
			).toEqual([0, 0, 0]);
		});

		/**
		 * Drive the production row construction for a `clean: true` fixture whose
		 * dirty phase appends exactly `buildLines(absFile)` to the sink.
		 */
		async function probePhaseTrace(
			buildLines: (absFile: string) => string[],
		): Promise<Record<string, unknown> & { detail: string }> {
			const dst = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-probe-clean-attr-"),
			);
			try {
				const absFile = path.join(dst, "clean.ts");
				fs.writeFileSync(absFile, "export const x = 1;\n");
				let log = Buffer.alloc(0);
				const drain = createPublishTraceDrainer({
					readLog() {
						return {
							size: log.length,
							read(start) {
								const chunk = log.subarray(start).toString("utf8");
								return { chunk, bytesRead: log.length - start };
							},
						};
					},
				});
				let touches = 0;
				const probeFixture = createProbeFixture({
					// #4362 shape 66: seeded from the shared LSPService factory, so
					// only the two methods this cell drives are overridden (the
					// service-double ratchet flags a hand-rolled service object).
					// The factory's `Record<string, unknown>` is looser than the
					// three-method shape `createProbeFixture` declares, hence the
					// same cast this file's trust-refusal cell already uses.
					lsp: makeLspServiceDouble({
						supportsLSP: () => true,
						touchFile: async () => {
							touches += 1;
							if (touches === 1) {
								log = Buffer.concat([
									log,
									Buffer.from(buildLines(absFile).join("")),
								]);
							}
							return { diags: [], confirmation: "confirmed" };
						},
						getWorkspaceDiagnosticsSupport: async () => ({
							mode: "push-only",
						}),
					}) as never,
					repoRoot: process.cwd(),
					install: false,
					initLSPConfig: undefined,
					getServersForFileWithConfig: () => [{ id: "typescript" }],
					bootstrapFixtureWorkspace: async () => ({ absFile }),
					drainPublishTrace: drain,
					flushPublishTrace: async () => undefined,
					pubLogSize: () => log.length,
					sleep: async () => undefined,
				});
				const row = {
					lang: "typescript-clean",
					serverId: undefined as string | undefined,
					behavior: "unknown",
					tier: 0,
					tierLabel: "",
					mode: "?",
					detail: "",
					firstPublish: "unknown",
					cleanFixture: true,
				};
				await probeFixture(
					{ lang: "typescript-clean", file: "clean.ts", clean: true },
					dst,
					row,
				);
				return row;
			} finally {
				fs.rmSync(dst, { recursive: true, force: true });
			}
		}
	});

	describe("#4615 first-publish axis prefers the dirty fixture", () => {
		const dirtyTypeScript = {
			lang: "typescript",
			behavior: "publishes-unversioned",
			tier: 2,
			tierLabel: "2*",
			firstPublish: "direct",
			cleanFixture: false,
		};
		const cleanTypeScript = {
			lang: "typescript-clean",
			behavior: "silent",
			tier: 3,
			tierLabel: "3",
			firstPublish: "empty-only",
			cleanFixture: true,
		};

		it("takes clean-behavior from the clean fixture and first-publish from the dirty one", () => {
			const [row] = resolveTargetLangRows([dirtyTypeScript, cleanTypeScript]);
			expect(row.lang).toBe("typescript");
			expect(row.behavior).toBe("silent");
			expect(row.tierLabel).toBe("3");
			// The matrix cell's own value: the dirty fixture's measurement.
			expect(row.firstPublish).toBe("direct");
			expect(row.firstPublishFrom).toBe("typescript");
		});

		it("resolves identically when the clean fixture is probed first", () => {
			const [row] = resolveTargetLangRows([cleanTypeScript, dirtyTypeScript]);
			expect(row.behavior).toBe("silent");
			expect(row.firstPublish).toBe("direct");
			expect(row.firstPublishFrom).toBe("typescript");
		});

		it("never derives a first-publish class from a clean fixture alone", () => {
			const [row] = resolveTargetLangRows([cleanTypeScript]);
			expect(row.lang).toBe("typescript");
			expect(row.firstPublish).toBe("empty-only");
			expect(row.firstPublishFrom).toBeUndefined();
			expect(COMPARABLE_FIRST_PUBLISH.has(String(row.firstPublish))).toBe(
				false,
			);
		});

		it("names the fixture behind each resolved row's class (#4615 nightly log)", () => {
			// The probe's summary line, pure so it is testable: `firstPublishFrom`
			// used to reach only the tests, so a clean-authored class would have
			// been committed with nothing in the nightly log naming its author.
			expect(
				describeFirstPublishAuthors(
					resolveTargetLangRows([dirtyTypeScript, cleanTypeScript]),
				),
			).toBe("typescript <- typescript");
			// A clean row that carries a comparable class anyway names no author,
			// so the log reads "none" rather than inventing one.
			expect(
				describeFirstPublishAuthors(
					resolveTargetLangRows([
						{ ...cleanTypeScript, firstPublish: "empty-first" },
					]),
				),
			).toBe("none");
		});

		it("refuses a comparable class a clean row carries anyway (#4615 seam defence)", () => {
			// The producer refuses every comparable class from a clean fixture, and
			// this seam keys on who may AUTHOR the axis rather than on which class
			// arrived: a row any other caller built with `empty-first` on a clean
			// fixture cannot become the matrix's class either — alone (the dirty
			// sibling absent) or beside an unmeasured dirty sibling.
			const leaked = { ...cleanTypeScript, firstPublish: "empty-first" };
			const [alone] = resolveTargetLangRows([leaked]);
			expect(alone.firstPublishFrom).toBeUndefined();
			expect(COMPARABLE_FIRST_PUBLISH.has(String(alone.firstPublish))).toBe(
				false,
			);
			expect(buildMatrixObservations([alone])[0].firstPublish).toBeNull();
			for (const order of [
				[leaked, { ...dirtyTypeScript, firstPublish: "unknown" }],
				[{ ...dirtyTypeScript, firstPublish: "unknown" }, leaked],
			]) {
				const [merged] = resolveTargetLangRows(order);
				expect(merged.firstPublishFrom).toBeUndefined();
				expect(COMPARABLE_FIRST_PUBLISH.has(String(merged.firstPublish))).toBe(
					false,
				);
				expect(buildMatrixObservations([merged])[0].firstPublish).toBeNull();
			}
		});
	});

	// Recurrence #4514 (acceptance 2): trust kept the server from launching, no
	// publish ever arrived, and the row read "no publish observed (server
	// slow/absent)" for six nights. Drives the production row construction with
	// a server that publishes nothing, and varies only the trust refusal.
	describe.each([
		["trust refused", "refused: project trust is unknown", true],
		["trust adopted", undefined, false],
	])(
		"probeFixture with a silent server, %s (#4514)",
		(_name, refusal, refused) => {
			it("names the refusal in the row instead of 'no publish observed'", async () => {
				const dst = fs.mkdtempSync(
					path.join(os.tmpdir(), "pi-lens-probe-refusal-"),
				);
				try {
					const absFile = path.join(dst, "sample.yaml");
					fs.writeFileSync(absFile, "a: 1\n");
					const probeFixture = createProbeFixture({
						// The shared double (an inline literal would be a second hand-rolled
						// service in this file, flake-shape service-double): a silent server.
						lsp: makeLspServiceDouble({
							supportsLSP: () => true,
							touchFile: async () => undefined,
							getWorkspaceDiagnosticsSupport: async () => ({}),
						}) as never,
						repoRoot: process.cwd(),
						install: false,
						initLSPConfig: undefined,
						getServersForFileWithConfig: () => [{ id: "yaml" }],
						bootstrapFixtureWorkspace: async () => ({ absFile }),
						trustRefusal: async () => refusal,
						drainPublishTrace: Object.assign(() => undefined, {
							reset: () => undefined,
						}),
						flushPublishTrace: async () => undefined,
						pubLogSize: () => 0,
						sleep: async () => undefined,
					});
					const row = {
						lang: "yaml",
						serverId: undefined as string | undefined,
						behavior: "unknown",
						tier: 0,
						tierLabel: "",
						mode: "?",
						detail: "",
						firstPublish: "unknown",
						cleanFixture: false,
					};
					await probeFixture({ lang: "yaml", file: "sample.yaml" }, dst, row);
					expect(row.behavior).toBe("unknown");
					if (refused) {
						expect(row.detail).toBe("refused: project trust is unknown");
						expect(row.mode).toBe("refused: project trust is unknown");
					} else {
						expect(row.detail).toContain("no publish observed");
						expect(row.mode).toBe("unknown");
					}
				} finally {
					fs.rmSync(dst, { recursive: true, force: true });
				}
			});
		},
	);
	it("classifies a versioned clean-transition publisher as publishes-versioned (tier 2)", () => {
		// ast-grep-shaped: re-publishes WITH a version on a clean transition.
		const v = classifyCleanBehavior({
			dirtyPublishes: 2,
			dirtyVersioned: 2,
			cleanTransitionPublishes: 1,
			cleanTransitionVersioned: 1,
		});
		expect(v.behavior).toBe("publishes-versioned");
		expect(v.tier).toBe(2);
		expect(v.tierLabel).toBe("2");
	});

	it("classifies a version-less clean-transition publisher as publishes-unversioned (tier 2*)", () => {
		// opengrep-shaped: re-publishes on the clean transition but every push is
		// version-less — the wait still early-returns at runtime (the client accepts
		// a version-less publish as fresh), so this is NOT the budget-wait case.
		const v = classifyCleanBehavior({
			dirtyPublishes: 2,
			dirtyVersioned: 0,
			cleanTransitionPublishes: 1,
			cleanTransitionVersioned: 0,
		});
		expect(v.behavior).toBe("publishes-unversioned");
		expect(v.tier).toBe(2);
		expect(v.tierLabel).toBe("2*");
	});

	it("classifies dirty-publish + clean-silence as silent (tier 3 — the #458 target)", () => {
		// typescript-shaped: demonstrably alive (published on the dirty touch) but
		// demonstrably silent on clean transitions — the budget-wait case.
		const v = classifyCleanBehavior({
			dirtyPublishes: 2,
			dirtyVersioned: 0,
			cleanTransitionPublishes: 0,
			cleanTransitionVersioned: 0,
		});
		expect(v.behavior).toBe("silent");
		expect(v.tier).toBe(3);
		expect(v.tierLabel).toBe("3");
	});

	it("a versioned clean publish wins even when the dirty phase was version-less", () => {
		// The clean-transition phase is the discriminator, not the dirty phase.
		const v = classifyCleanBehavior({
			dirtyPublishes: 1,
			dirtyVersioned: 0,
			cleanTransitionPublishes: 2,
			cleanTransitionVersioned: 1,
		});
		expect(v.behavior).toBe("publishes-versioned");
		expect(v.tierLabel).toBe("2");
	});

	it("reports unknown (not tier 3) when the server never published at all", () => {
		// Conservative: a slow/absent server must not be mislabeled as measured-silent.
		const v = classifyCleanBehavior({
			dirtyPublishes: 0,
			dirtyVersioned: 0,
			cleanTransitionPublishes: 0,
			cleanTransitionVersioned: 0,
		});
		expect(v.behavior).toBe("unknown");
		expect(v.tier).toBe(0);
		expect(v.tierLabel).toBe("");
	});

	it("tolerates missing/garbage observation fields", () => {
		expect(classifyCleanBehavior({}).behavior).toBe("unknown");
		expect(
			classifyCleanBehavior(undefined as unknown as Record<string, never>)
				.behavior,
		).toBe("unknown");
	});
});

describe("checkCleanSignalDrift (#529)", () => {
	it("flags marked-not-silent when the marker says silent but the probe observed a publish", () => {
		// The stale-marker direction: wait-policy/strategies.ts is too pessimistic.
		const d = checkCleanSignalDrift(
			{ lang: "typescript", behavior: "publishes-unversioned" },
			true,
		);
		expect(d.kind).toBe("marked-not-silent");
		expect(d.detail).toContain("typescript");
		expect(d.detail).toContain("publishes-unversioned");
	});

	it("flags silent-not-marked when the probe observed silence but no marker is set", () => {
		// The pre-#458 tsserver situation: cascade burns a full wait it could skip.
		const d = checkCleanSignalDrift(
			{ lang: "python", behavior: "silent" },
			undefined,
		);
		expect(d.kind).toBe("silent-not-marked");
		expect(d.detail).toContain("python");
	});

	it("is consistent when a silent observation matches a true marker", () => {
		const d = checkCleanSignalDrift(
			{ lang: "typescript", behavior: "silent" },
			true,
		);
		expect(d.kind).toBe("consistent");
	});

	it("is consistent when a non-silent observation matches an absent/false marker", () => {
		const d = checkCleanSignalDrift(
			{ lang: "yaml", behavior: "publishes-unversioned" },
			undefined,
		);
		expect(d.kind).toBe("consistent");
	});

	it("never treats 'unknown' as drift evidence in either direction (#240 doctrine)", () => {
		// A server marked silentOnClean:true whose probe came back unknown (slow/absent
		// this run) must NOT be reported as "marker says silent, observed not-silent" —
		// unknown means we didn't see it publish at all, not that it's not silent.
		const markedButUnknown = checkCleanSignalDrift(
			{ lang: "typescript", behavior: "unknown" },
			true,
		);
		expect(markedButUnknown.kind).toBe("not-comparable");

		const unmarkedAndUnknown = checkCleanSignalDrift(
			{ lang: "some-new-server", behavior: "unknown" },
			undefined,
		);
		expect(unmarkedAndUnknown.kind).toBe("not-comparable");
	});

	it("tolerates a falsy marker value explicitly set to false (same as undefined)", () => {
		const d = checkCleanSignalDrift(
			{ lang: "rust-analyzer", behavior: "silent" },
			false,
		);
		expect(d.kind).toBe("silent-not-marked");
	});

	// #558: typescript7/typescript7-clean get an explicit `false` expectation
	// instead of classic's shared "typescript" marker (probe-clean-signal.mjs's
	// `lookupSilentOnClean`, out of unit-test scope — see the file header). #558
	// set it on a 2026-07-12 reading of native-ts7 publishing on clean. The
	// `silent` rows the nightly filed from 2026-10-21 were classic's launch
	// (#5348, tests/scripts/probe-launch-variant.test.ts); the second
	// case is what a push-only silent native build would file.
	it("is consistent when native-ts7 is observed publishing on clean against its own expected-false marker (#558)", () => {
		const d = checkCleanSignalDrift(
			{ lang: "typescript7-clean", behavior: "publishes-unversioned" },
			false,
		);
		expect(d.kind).toBe("consistent");
	});

	it("flags silent-not-marked when a native-ts7 launch is observed silent (#558)", () => {
		// The explicit `false` expectation surfaces silence as a signal for a
		// human to decide on tier3-silent for native-ts7, instead of the row
		// being silently skipped like the old full exclusion.
		const d = checkCleanSignalDrift(
			{ lang: "typescript7", behavior: "silent" },
			false,
		);
		expect(d.kind).toBe("silent-not-marked");
		expect(d.detail).toContain("typescript7");
	});
});

describe("findCleanSignalDrift (#529)", () => {
	it("returns only the drifting rows, dropping consistent and not-comparable ones", () => {
		const rows = [
			{ lang: "typescript", behavior: "publishes-unversioned" }, // marked-not-silent
			{ lang: "python", behavior: "silent" }, // silent-not-marked
			{ lang: "yaml", behavior: "publishes-unversioned" }, // consistent
			{ lang: "rust-analyzer", behavior: "unknown" }, // not-comparable
		];
		const markers: Record<string, boolean | undefined> = {
			typescript: true,
			python: undefined,
			yaml: undefined,
			"rust-analyzer": undefined,
		};
		const warnings = findCleanSignalDrift(rows, (lang) => markers[lang]);
		expect(warnings).toHaveLength(2);
		expect(warnings.map((w) => w.lang).sort()).toEqual([
			"python",
			"typescript",
		]);
		expect(
			warnings.every(
				(w) => w.kind !== "consistent" && w.kind !== "not-comparable",
			),
		).toBe(true);
	});

	it("returns an empty array when everything is consistent", () => {
		const rows = [{ lang: "yaml", behavior: "publishes-unversioned" }];
		const warnings = findCleanSignalDrift(rows, () => undefined);
		expect(warnings).toHaveLength(0);
	});

	// #558: a native-ts7 row participates in the drift scan like any other row,
	// but the caller's lookup (mirroring probe-clean-signal.mjs's
	// lookupSilentOnClean) gives it an explicit `false` expectation instead of
	// routing it to classic's shared "typescript" marker. Today's
	// publishes-* observation is therefore consistent (no false alarm), while
	// classic's own row is unaffected.
	it("includes a native-ts7 row with its own expected-false marker, staying consistent while classic's row is unaffected (#558)", () => {
		const rows = [
			{ lang: "typescript", behavior: "silent" }, // consistent (classic, marked true)
			{ lang: "typescript7-clean", behavior: "publishes-unversioned" }, // consistent (native-ts7, expected false)
		];
		const strategyKeyFor = (lang: string) =>
			lang === "typescript7-clean" || lang === "typescript7" ? null : lang;
		const markers: Record<string, boolean | undefined> = { typescript: true };
		const warnings = findCleanSignalDrift(rows, (lang) => {
			const key = strategyKeyFor(lang);
			return key === null ? false : markers[key];
		});
		expect(warnings).toHaveLength(0);
	});

	it("flags a native-ts7 row as marked-not-silent only if it were ever mismarked true (defense in depth, not today's config)", () => {
		const rows = [
			{ lang: "typescript7-clean", behavior: "publishes-versioned" },
		];
		const warnings = findCleanSignalDrift(rows, () => true);
		expect(warnings).toHaveLength(1);
		expect(warnings[0].lang).toBe("typescript7-clean");
		expect(warnings[0].kind).toBe("marked-not-silent");
	});
});

describe("auxiliary rows are not drift inputs (#5348)", () => {
	// Recurrence it prevents: fallow-lsp (an auxiliary) published once on open
	// and then nothing on any unsaved edit, so the probe's dirty-fixture neutral
	// edit classified it `silent` and the nightly filed `silent-not-marked`
	// every night from 2026-11-03. The `silentOnClean` marker is read in
	// primary-scoped gates (cascade classifier, aggregate and silent-confirm) and
	// in the warm-up gate only for a server with `workspaceIndexing`, which no
	// auxiliary sets, so no marker could change an auxiliary's wait and the
	// finding could never be acted on.
	const fallowRow = {
		lang: "fallow",
		behavior: "silent",
		firstPublish: "direct",
		auxiliary: true,
	};

	it("does not call a silent auxiliary row silent-not-marked", () => {
		const d = checkCleanSignalDrift(fallowRow, undefined);
		expect(d.kind).toBe("not-comparable");
		expect(d.detail).toContain("auxiliary");
	});

	it("drops the auxiliary row from findCleanSignalDrift but still flags a silent primary beside it", () => {
		const warnings = findCleanSignalDrift(
			[fallowRow, { lang: "python", behavior: "silent", auxiliary: false }],
			() => undefined,
		);
		expect(warnings.map((w) => w.lang)).toEqual(["python"]);
	});

	it("keeps a row with no auxiliary flag comparable (fail closed to the old behaviour)", () => {
		const d = checkCleanSignalDrift(
			{ lang: "python", behavior: "silent" },
			undefined,
		);
		expect(d.kind).toBe("silent-not-marked");
	});

	it("probeFixture stamps auxiliary from the registry role of the measured server", async () => {
		// The production row construction (`createProbeFixture`) is what decides
		// `row.auxiliary`; a unit test of the checker alone would stay green with
		// the stamp missing (the #3665 call-site shape).
		const dst = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-aux-row-"));
		try {
			const absFile = path.join(dst, "sample.ts");
			fs.writeFileSync(absFile, "export const x = 1;\n");
			const measure = async (
				fx: { lang: string; file: string; auxiliaryServerIds?: string[] },
				servers: Array<{ id: string; role?: string }>,
			) => {
				const probeFixture = createProbeFixture({
					lsp: makeLspServiceDouble({
						supportsLSP: () => true,
						touchFile: async () => ({ diags: [], inconclusive: false }),
						getWorkspaceDiagnosticsSupport: async () => ({ mode: "push-only" }),
					}) as never,
					repoRoot: process.cwd(),
					install: false,
					initLSPConfig: undefined,
					getServersForFileWithConfig: () => servers,
					bootstrapFixtureWorkspace: async () => ({ absFile }),
					drainPublishTrace: Object.assign(() => undefined, {
						reset: () => undefined,
					}),
					flushPublishTrace: async () => undefined,
					pubLogSize: () => 0,
					sleep: async () => undefined,
				});
				const row: ProbeRow = {
					lang: fx.lang,
					behavior: "unknown",
					tier: 0,
					tierLabel: "",
					mode: "?",
					detail: "",
					firstPublish: "unknown",
					cleanFixture: false,
				};
				await probeFixture(fx, dst, row);
				return row;
			};
			const aux = await measure(
				{ lang: "fallow", file: "sample.ts", auxiliaryServerIds: ["fallow"] },
				[{ id: "typescript" }, { id: "fallow", role: "auxiliary" }],
			);
			expect(aux.serverId).toBe("fallow");
			expect(aux.auxiliary).toBe(true);
			const primary = await measure({ lang: "typescript", file: "sample.ts" }, [
				{ id: "typescript" },
				{ id: "fallow", role: "auxiliary" },
			]);
			expect(primary.serverId).toBe("typescript");
			expect(primary.auxiliary).toBe(false);
			// A declared auxiliary the registry does not list as one is not trusted.
			const unlisted = await measure(
				{ lang: "fallow", file: "sample.ts", auxiliaryServerIds: ["fallow"] },
				[{ id: "typescript" }],
			);
			expect(unlisted.auxiliary).toBe(false);
		} finally {
			fs.rmSync(dst, { recursive: true, force: true });
		}
	});
});

describe("mergeSrc", () => {
	it("combines dev + ci deterministically (dev before ci)", () => {
		expect(mergeSrc("dev", "ci")).toBe("dev+ci");
		expect(mergeSrc("ci", "dev")).toBe("dev+ci");
	});
	it("is idempotent and ignores placeholder dashes", () => {
		expect(mergeSrc("dev+ci", "ci")).toBe("dev+ci");
		expect(mergeSrc("—", "dev")).toBe("dev");
		expect(mergeSrc("", "ci")).toBe("ci");
	});
});

const DOC = `# matrix

| lang | server | mode | clean-behavior | tier | src |
|---|---|---|---|---|---|
| json | vscode-json-language-server | pull | — | 1 | dev |
| typescript | typescript-language-server | push-only | TBD | 2/3? | dev |
| ast-grep | ast-grep (aux) | push-only | TBD | 2/3? | dev+ci |

tail text preserved
`;

describe("md-matrix merge guard (#390)", () => {
	it("parses the table and locates its bounds", () => {
		const tbl = parseTable(DOC, "| lang | server |");
		expect(tbl).not.toBeNull();
		expect(tbl!.header).toEqual([
			"lang",
			"server",
			"mode",
			"clean-behavior",
			"tier",
			"src",
		]);
		expect(tbl!.rows).toHaveLength(3);
	});

	it("updates only owned columns of measured rows, preserving the rest", () => {
		const tbl = parseTable(DOC, "| lang | server |")!;
		const merged = mergeRows(
			tbl.rows,
			tbl.header,
			[
				{
					lang: "typescript",
					"clean-behavior": "silent",
					tier: "3",
					src: "dev+ci",
				},
			],
			"lang",
			["clean-behavior", "tier", "src"],
		);
		const ts = merged.find((r) => r[0] === "typescript")!;
		expect(ts[3]).toBe("silent"); // clean-behavior updated
		expect(ts[4]).toBe("3"); // tier updated
		// `mode` (not owned) is untouched:
		expect(ts[2]).toBe("push-only");
	});

	it("preserves rows a run did NOT measure (no regression on ubuntu-poor host)", () => {
		const tbl = parseTable(DOC, "| lang | server |")!;
		// Only typescript measured this run; json + ast-grep must survive verbatim.
		const merged = mergeRows(
			tbl.rows,
			tbl.header,
			[{ lang: "typescript", "clean-behavior": "silent", tier: "3" }],
			"lang",
			["clean-behavior", "tier"],
		);
		expect(merged).toHaveLength(3); // never shrinks
		expect(merged.find((r) => r[0] === "json")).toEqual(tbl.rows[0]);
		expect(merged.find((r) => r[0] === "ast-grep")![3]).toBe("TBD"); // untouched
	});

	it("round-trips through replaceTable, preserving surrounding text", () => {
		const tbl = parseTable(DOC, "| lang | server |")!;
		const merged = mergeRows(
			tbl.rows,
			tbl.header,
			[{ lang: "json", mode: "pull", src: "dev+ci" }],
			"lang",
			["src"],
		);
		const out = replaceTable(
			DOC,
			"| lang | server |",
			tbl.header,
			tbl.sep,
			merged,
		)!;
		expect(out).toContain("tail text preserved");
		expect(out).toContain(
			"| json | vscode-json-language-server | pull | — | 1 | dev+ci |",
		);
	});
});

describe("classifyFirstPublish (#3310)", () => {
	// The recurrence: intelephense's EMPTY pre-index publish resolved the push
	// wait, so a php file with an undefined-variable error rendered as
	// "confirmed clean". The runtime hold is keyed on this classification, so a
	// classifier that guessed either way would either re-open that false clean
	// or stall every Tier 2 clean file.
	it("classifies the measured intelephense shape as empty-first", () => {
		const verdict = classifyFirstPublish([{ diags: 0 }, { diags: 2 }]);
		expect(verdict.firstPublish).toBe("empty-first");
		expect(verdict.reason).toContain("EMPTY");
	});

	it("classifies a server whose first publish carries the findings as direct", () => {
		expect(
			classifyFirstPublish([{ diags: 1 }, { diags: 0 }]).firstPublish,
		).toBe("direct");
	});

	it("refuses to classify an all-empty dirty trace in either direction", () => {
		// A dirty fixture the server does not diagnose is indistinguishable from
		// an index that never finished — `empty-only` is the honest answer, and it
		// is not comparable against the strategy marker.
		const verdict = classifyFirstPublish([{ diags: 0 }, { diags: 0 }]);
		expect(verdict.firstPublish).toBe("empty-only");
		expect(COMPARABLE_FIRST_PUBLISH.has(verdict.firstPublish)).toBe(false);
	});

	it("reports unknown when nothing published at all", () => {
		expect(classifyFirstPublish([]).firstPublish).toBe("unknown");
		expect(classifyFirstPublish(undefined).firstPublish).toBe("unknown");
	});

	it("compares only the two classifiable values", () => {
		expect([...COMPARABLE_FIRST_PUBLISH].sort()).toEqual([
			"direct",
			"empty-first",
		]);
	});

	it("maps an alias fixture lang onto its strategy key", () => {
		expect(strategyKeyForLang("jedi")).toBe("python-jedi");
		expect(strategyKeyForLang("php")).toBe("php");
		// #3347: markdown's server id is `marksman`, the key its silentOnClean
		// marker lives under. While this mapping was missing, the drift check
		// looked the marker up under `markdown`, found nothing, and reported the
		// MARKED marksman as silent-not-marked on every run that reached it.
		expect(strategyKeyForLang("markdown")).toBe("marksman");
	});
});

describe("drift keyed by server, not fixture (#3444)", () => {
	// Sep 25 nightly, run 36126801198, verbatim from the probe's matrix:
	//   ast-grep           push-only   publishes-unversioned  unknown       2*
	//   ast-grep-baseline  push-only   silent                 empty-only    3
	// Both fixtures run `id: "ast-grep"`; the strategy table has no ast-grep
	// silentOnClean marker, so the runtime waits the full lane for it.
	const sep25 = [
		{
			lang: "ast-grep",
			behavior: "publishes-unversioned",
			firstPublish: "unknown",
		},
		{
			lang: "ast-grep-baseline",
			behavior: "silent",
			firstPublish: "empty-only",
		},
	];
	const noMarker = () => undefined;

	it("reports no drift for the Sep 25 probe output", () => {
		expect(findCleanSignalDrift(sep25, noMarker)).toEqual([]);
	});

	it("keys the baseline fixture to the ast-grep strategy", () => {
		expect(strategyKeyForLang("ast-grep-baseline")).toBe("ast-grep");
	});

	it("drops a silent row whose dirty phase never carried a diagnostic", () => {
		expect(
			findCleanSignalDrift([sep25[1]], (lang) =>
				lang === "ast-grep" ? undefined : true,
			),
		).toEqual([]);
		expect(checkCleanSignalDrift(sep25[1], undefined).kind).toBe(
			"not-comparable",
		);
	});

	it("still reports a silent row the dirty phase proved alive", () => {
		const [warning] = findCleanSignalDrift(
			[{ ...sep25[1], firstPublish: "direct" }],
			noMarker,
		);
		expect(warning).toMatchObject({
			lang: "ast-grep",
			kind: "silent-not-marked",
		});
	});

	it("keeps a clean fixture's silence comparable though its dirty phase is empty", () => {
		const [warning] = findCleanSignalDrift(
			[
				{
					lang: "python",
					behavior: "silent",
					firstPublish: "empty-only",
					cleanFixture: true,
				},
			],
			noMarker,
		);
		expect(warning?.kind).toBe("silent-not-marked");
	});

	it("judges two fixtures of one server together: any clean publish disproves silence", () => {
		const rows = [
			{
				lang: "ast-grep",
				behavior: "publishes-unversioned",
				firstPublish: "direct",
			},
			{ lang: "ast-grep-baseline", behavior: "silent", firstPublish: "direct" },
		];
		expect(findCleanSignalDrift(rows, noMarker)).toEqual([]);
		const marked = findCleanSignalDrift(rows, () => true);
		expect(marked).toHaveLength(1);
		expect(marked[0]).toMatchObject({
			lang: "ast-grep",
			kind: "marked-not-silent",
		});
		expect(aggregateDriftRows(rows)).toEqual([
			expect.objectContaining({
				lang: "ast-grep",
				behavior: "publishes-unversioned",
				fixtures: ["ast-grep", "ast-grep-baseline"],
			}),
		]);
	});
});

describe("buildMatrixObservations (#3401, review F3)", () => {
	// Recurrence: a probe run whose first-publish came back `empty-only` or whose
	// clean-behavior came back `unknown` must not reach the writer as a value, or
	// it blanks a prior good cell (the #3310/#390 regression). The mapping used to
	// sit inline in probe-clean-signal.mjs's `updateMatrix`, where no test could
	// reach it: passing `r.firstPublish`/`r.behavior` unfiltered left the suite
	// green.
	const row = (over: Record<string, unknown>) => ({
		targetLang: "x",
		firstPublish: "direct",
		behavior: "silent",
		tierLabel: "3",
		tier: 3,
		...over,
	});

	it("passes a comparable first-publish and clean-behavior through with the tier label", () => {
		expect(
			buildMatrixObservations([
				row({
					targetLang: "ast-grep",
					firstPublish: "empty-first",
					behavior: "publishes-unversioned",
					tierLabel: "2*",
					tier: 2,
				}),
			]),
		).toEqual([
			{
				lang: "ast-grep",
				firstPublish: "empty-first",
				cleanBehavior: "publishes-unversioned",
				tier: "2*",
			},
		]);
	});

	it.each(["empty-only", "unknown", "TBD", undefined])(
		"nulls a non-comparable first-publish (%s) so it cannot blank a prior cell",
		(firstPublish) => {
			expect(
				buildMatrixObservations([row({ firstPublish })])[0].firstPublish,
			).toBeNull();
		},
	);

	it.each(["unknown", "no-lsp", undefined])(
		"nulls a non-measured clean-behavior (%s)",
		(behavior) => {
			expect(
				buildMatrixObservations([row({ behavior })])[0].cleanBehavior,
			).toBeNull();
		},
	);

	it("filters the two axes independently", () => {
		expect(
			buildMatrixObservations([
				row({ firstPublish: "direct", behavior: "unknown" }),
				row({ firstPublish: "empty-only", behavior: "publishes-versioned" }),
			]).map((o) => [o.firstPublish, o.cleanBehavior]),
		).toEqual([
			["direct", null],
			[null, "publishes-versioned"],
		]);
	});

	it("falls back to the numeric tier when there is no tier label", () => {
		expect(
			buildMatrixObservations([row({ tierLabel: "", tier: 3 })])[0].tier,
		).toBe("3");
	});
});

describe("targetLangForFixture (#3401)", () => {
	// Recurrence: a subset probe scopes its bookkeeping to the langs it probed;
	// `typescript-clean` writes the `typescript` row, so scoping it by the raw
	// fixture lang would leave the row it just measured outside the scope.
	it("maps a clean fixture onto its base lang and leaves other langs alone", () => {
		expect(targetLangForFixture("typescript-clean", true)).toBe("typescript");
		expect(targetLangForFixture("typescript", false)).toBe("typescript");
		expect(targetLangForFixture("typescript7-clean", true)).toBe("typescript7");
		expect(targetLangForFixture("ast-grep-baseline")).toBe("ast-grep-baseline");
		// Only a clean fixture is renamed: a dirty fixture keeps its own name.
		expect(targetLangForFixture("x-clean", false)).toBe("x-clean");
	});
});

describe("silence columns: withdrawal and open-clean (#5960 S1)", () => {
	// Recurrence it prevents: the probe classified a push server `silent` from
	// the dirty>dirty-same step alone, and `silent` cannot tell "silent because
	// the set did not change" from "silent because the file is clean". marksman
	// publishes the finding, stays silent on the same set, and publishes the
	// empty set when the file is fixed; a server that never withdraws looks
	// identical until the fix is measured. The design's wire probe
	// (design-clean-silence.md 1.1) measured both; the nightly could not.
	type Policy = {
		publishes: "on-change" | "every-scan" | "never";
		// false: a fix that empties the set publishes nothing (a missed withdrawal).
		withdraws: boolean;
		// false: a touch of the fixed file leaves a non-empty set standing.
		clears?: boolean;
	};

	/** A push server that publishes by `policy`, driven only through `touchFile`. */
	function simulateServer(serverId: string, policy: Policy) {
		const lastSet = new Map<string, number>();
		let log = Buffer.alloc(0);
		// Rows the client has queued for the sink but the logger has not written
		// (#5960 r7, PRRT_kwDORt8rec7Cybof): `flush` writes them.
		let queued = Buffer.alloc(0);
		const touches: string[] = [];
		// A read of the sink that fails (#5960 r7, PRRT_kwDORt8rec7Cyboi).
		const state = { failReads: false };
		const touchFile = async (file: string, content: string) => {
			touches.push(file);
			const set = (content.match(/ERROR/g) ?? []).length;
			const previous = lastSet.get(file) ?? 0;
			lastSet.set(file, set);
			const publishes =
				policy.publishes === "every-scan" ||
				(policy.publishes === "on-change" &&
					set !== previous &&
					(set > 0 || policy.withdraws));
			if (publishes) {
				const published = policy.clears === false && set === 0 ? 1 : set;
				log = Buffer.concat([
					log,
					Buffer.from(pubLine(serverId, published, file)),
				]);
			}
			// The production answer of a ready server that took the send.
			return { diags: [], confirmation: "confirmed" };
		};
		const drain = createPublishTraceDrainer({
			readLog: () => ({
				size: log.length,
				read: (start) =>
					state.failReads
						? null
						: {
								chunk: log.subarray(start).toString("utf8"),
								bytesRead: log.length - start,
							},
			}),
		});
		const append = (line: string) => {
			log = Buffer.concat([log, Buffer.from(line)]);
		};
		const late = (file: string) => append(pubLine(serverId, 0, file));
		const lateQueued = (file: string) => {
			queued = Buffer.concat([queued, Buffer.from(pubLine(serverId, 0, file))]);
		};
		const flush = async () => {
			log = Buffer.concat([log, queued]);
			queued = Buffer.alloc(0);
		};
		return {
			touchFile,
			drain,
			touches,
			late,
			lateQueued,
			append,
			flush,
			state,
			size: () => log.length,
		};
	}

	const fixture = {
		lang: "markdown",
		file: "note.md",
		serverHint: "marksman",
		kit: { cleanText: "# fine\n" },
	};

	// #5960 r3 F9: the test's own clock. The probe's `sleep` and `clock` both read
	// this timeline, so a window runs without a real wait, and a publish scheduled
	// with `at` lands when a sleep crosses its time.
	function makeTimeline() {
		let now = 0;
		let due: Array<{ at: number; run: () => void }> = [];
		return {
			now: () => now,
			at(time: number, run: () => void) {
				due.push({ at: time, run });
			},
			async advance(ms: number) {
				now += Math.max(0, ms);
				const ready = due.filter((job) => job.at <= now);
				due = due.filter((job) => job.at > now);
				for (const job of ready) job.run();
			},
		};
	}
	type Timeline = ReturnType<typeof makeTimeline>;

	async function measure(
		policy: Policy,
		over: {
			fx?: Record<string, unknown>;
			alive?: () => string[];
			// The client object the service names for a file (#5960 r4): the probe
			// holds the serving client by identity, so a test replaces it by
			// returning another object.
			client?: (file: string) => object;
			// The server the row measures (default the markdown primary).
			serverId?: string;
			touchFile?: (
				sim: ReturnType<typeof simulateServer>,
				file: string,
				content: string,
				timeline: Timeline,
			) => Promise<unknown>;
			dirty?: string;
			serving?: (file: string) => Array<{ id: string }>;
			// What the client reports for the diagnostic mode (default push-only).
			support?: { mode: string; pullOutcome?: string };
			// Runs when the probe reads the diagnostic mode, between the dirty
			// phases' drains and the silence phases (a publish landing there
			// belongs to neither).
			onModeRead?: (
				sim: ReturnType<typeof simulateServer>,
				file: string,
			) => void;
			// One server and one clock shared by several probes (#5960 r5): the
			// publish log and its cursor are process-wide in the script.
			sim?: ReturnType<typeof simulateServer>;
			timeline?: Timeline;
			// Run the probe under the script's per-server deadline, in fake time.
			deadlineMs?: number;
			// The tool install the probe awaits first (#5960 r7); it gets the
			// fixture's document.
			ensureTool?: (absFile: string) => Promise<void>;
		} = {},
	) {
		const dst = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-silence-"));
		try {
			const absFile = path.join(dst, "note.md");
			fs.writeFileSync(absFile, over.dirty ?? "# t\n[[nope]] ERROR\n");
			const serverId = over.serverId ?? "marksman";
			const sim = over.sim ?? simulateServer(serverId, policy);
			const timeline = over.timeline ?? makeTimeline();
			const client = {};
			let silenceStartedAt = 0;
			const ensureFixtureTool = over.ensureTool;
			const probeFixture = createProbeFixture({
				lsp: makeLspServiceDouble({
					supportsLSP: () => true,
					touchFile: (file: string, content: string) =>
						over.touchFile
							? over.touchFile(sim, file, content, timeline)
							: sim.touchFile(file, content),
					getWorkspaceDiagnosticsSupport: async () => {
						over.onModeRead?.(sim, absFile);
						silenceStartedAt = timeline.now();
						return over.support ?? { mode: "push-only" };
					},
					getWarmClientForFile: async (file: string) =>
						(over.alive?.() ?? [serverId]).includes("marksman")
							? {
									client: over.client?.(file) ?? client,
									info: { id: "marksman" },
								}
							: undefined,
				}) as never,
				repoRoot: process.cwd(),
				install: ensureFixtureTool !== undefined,
				ensureTool: ensureFixtureTool
					? () => ensureFixtureTool(absFile)
					: undefined,
				initLSPConfig: undefined,
				getServersForFileWithConfig: (file: string) =>
					over.serving?.(file) ?? [{ id: "marksman" }],
				bootstrapFixtureWorkspace: async () => ({ absFile }),
				drainPublishTrace: sim.drain,
				flushPublishTrace: sim.flush,
				pubLogSize: sim.size,
				clock: () => timeline.now(),
				sleep: (ms: number) => timeline.advance(ms),
			});
			const row: ProbeRow & Record<string, unknown> = {
				lang: "markdown",
				behavior: "unknown",
				tier: 0,
				tierLabel: "",
				mode: "?",
				detail: "",
				firstPublish: "unknown",
				cleanFixture: false,
			};
			const fx = { ...fixture, ...over.fx } as never;
			if (over.deadlineMs === undefined) await probeFixture(fx, dst, row);
			else
				await probeWithinDeadline(probeFixture, fx, dst, row, over.deadlineMs);
			return { row, sim, dst, silenceMs: timeline.now() - silenceStartedAt };
		} finally {
			fs.rmSync(dst, { recursive: true, force: true });
		}
	}

	it("reads marksman's trace as silent on the same set, withdrawing, silent on a clean open", async () => {
		const { row, sim } = await measure({
			publishes: "on-change",
			withdraws: true,
		});
		// The classification this probe already made, unchanged.
		expect(row.behavior).toBe("silent");
		// The two columns it could not tell apart.
		expect(row.withdrawal).toBe("yes");
		expect(row.openClean).toBe("silent");
		expect(row.detail).toContain("withdrawal=yes open-clean=silent");
		// The open-clean phase touched a document the client had never seen.
		expect(sim.touches.some((f) => f.includes("clean-probe-open"))).toBe(true);
	});

	it("reads a server that publishes every scan as withdrawing and publishing on a clean open", async () => {
		const { row } = await measure({ publishes: "every-scan", withdraws: true });
		expect(row.behavior).toBe("publishes-unversioned");
		expect(row.withdrawal).toBe("yes");
		expect(row.openClean).toBe("publishes");
	});

	it("reads a fix that publishes nothing as no withdrawal, never as clean", async () => {
		const { row } = await measure({ publishes: "on-change", withdraws: false });
		expect(row.behavior).toBe("silent");
		expect(row.withdrawal).toBe("no");
	});

	// Unknown is its own value: each arm below is a way the probe could not
	// reach the answer, and none may read as yes/no or publishes/silent.
	it("reads both columns unknown when the dirty phase never published (a cold or absent server)", async () => {
		const { row, sim } = await measure({
			publishes: "never",
			withdraws: true,
		});
		expect(row.behavior).toBe("unknown");
		expect(row.withdrawal).toBe("unknown");
		expect(row.openClean).toBe("unknown");
		// The silence windows were not spent on a server that never proved live.
		expect(sim.touches).toHaveLength(2);
		expect(row.detail).toContain("no dirty publish");
	});

	it("reads withdrawal unknown when the dirty fixture was never diagnosed (empty-only)", async () => {
		// An undiagnosed dirty file publishes only empty sets, so a silent fix
		// withdraws nothing it ever published: `no` would be a guess.
		const { row } = await measure(
			{ publishes: "every-scan", withdraws: true },
			{ dirty: "# t\nno finding here\n" },
		);
		expect(row.withdrawal).toBe("unknown");
		expect(row.openClean).toBe("publishes");
	});

	it("reads withdrawal unknown when the fix leaves a non-empty set standing", async () => {
		const { row } = await measure({
			publishes: "on-change",
			withdraws: true,
			clears: false,
		});
		expect(row.withdrawal).toBe("unknown");
	});

	it("reads both columns unknown when the client is gone after the windows (a crash reads as silence)", async () => {
		let polls = 0;
		const { row } = await measure(
			{ publishes: "on-change", withdraws: true },
			{
				// Alive before the fix, gone once its window closed.
				alive: () => (polls++ === 0 ? ["marksman"] : []),
			},
		);
		expect(row.behavior).toBe("silent");
		expect(row.withdrawal).toBe("unknown");
		expect(row.openClean).toBe("unknown");
		expect(row.detail).toContain("client gone after the fix window");
	});

	it("reads open-clean unknown when the client dies during the clean-open window, keeping the withdrawal it measured", async () => {
		let polls = 0;
		const { row } = await measure(
			{ publishes: "on-change", withdraws: true },
			{ alive: () => (polls++ < 2 ? ["marksman"] : []) },
		);
		expect(row.withdrawal).toBe("yes");
		expect(row.openClean).toBe("unknown");
		expect(row.detail).toContain("client gone after the clean-open window");
	});

	it("reads both columns unknown when the client is not alive before the fix", async () => {
		const { row, sim } = await measure(
			{ publishes: "on-change", withdraws: true },
			{ alive: () => [] },
		);
		expect(row.withdrawal).toBe("unknown");
		expect(row.openClean).toBe("unknown");
		expect(row.detail).toContain("no client held the dirty finding");
		expect(sim.touches).toHaveLength(2);
	});

	it("reads both columns unknown when the fix touch throws (a timeout or a crash)", async () => {
		const { row } = await measure(
			{ publishes: "on-change", withdraws: true },
			{
				touchFile: async (sim, file, content) => {
					if (content === fixture.kit.cleanText)
						throw new Error("touch timed out");
					return sim.touchFile(file, content);
				},
			},
		);
		// The classification the earlier phases made stands.
		expect(row.behavior).toBe("silent");
		expect(row.withdrawal).toBe("unknown");
		expect(row.openClean).toBe("unknown");
		expect(row.detail).toContain("phase threw: touch timed out");
	});

	// #5960 r2 F1 and the #6079 review thread "Failed writes look like silence":
	// the phases threw the touch's result away, so a live server whose own touch
	// said it was loading, failed to load, never took the write, or had the send
	// superseded left an empty trace that read as a quiet server. Each shape below
	// is a result production `touchFile` produced (the loading shape and the
	// write-failure shape are also recorded off a real stdio child in
	// probe-matrix-write-gate.test.ts); the phase the touch ran in reads unknown.
	const QUIET_DEADLINE = {
		diags: [],
		inconclusive: true,
		inconclusiveServerIds: ["marksman"],
		inconclusiveReason: "diagnostics-wait",
		binding: { boundToCurrentDisk: "unknown" },
	};
	// #5960 r3 F6: the production partial shape (clients/lsp/index.ts, the
	// `coverageGap` branch): `confirmation: "partial"` names the servers the touch
	// did not hear from; `deferredServerIds` is the subset whose answer is still
	// pending (`lateDeliveryPending`). Built from the same keys, never invented.
	const PARTIAL_ANSWER = {
		diags: [],
		binding: { boundToCurrentDisk: "unknown" },
		confirmation: "partial",
	};
	const unmeasuredTouches: Array<[string, unknown]> = [
		[
			"still loading",
			{
				diags: [],
				inconclusive: true,
				inconclusiveServerIds: ["marksman"],
				inconclusiveReason: "server-loading",
			},
		],
		[
			"failed to load",
			{
				diags: [],
				inconclusive: true,
				inconclusiveServerIds: ["marksman"],
				inconclusiveReason: "server-load-failed",
				inconclusiveDetail: "Failed to load workspaces.",
			},
		],
		[
			"the write failed beside a lapsed wait",
			{
				diags: [],
				inconclusive: true,
				inconclusiveServerIds: ["marksman"],
				inconclusiveReason: "mixed",
			},
		],
		[
			"the write failed alone",
			{
				diags: [],
				inconclusive: true,
				inconclusiveServerIds: ["marksman"],
				inconclusiveReason: "notify-write",
			},
		],
		[
			"no primary answered",
			{
				diags: [],
				inconclusive: true,
				inconclusiveServerIds: ["marksman"],
				inconclusiveReason: "primary-unavailable",
			},
		],
		[
			"the file was declined",
			{ diags: [], skipReason: "outside-project-root" },
		],
		[
			"the send was superseded",
			{ diags: [], supersededServerIds: ["marksman"] },
		],
		[
			"a wait that lapsed on another server",
			{ ...QUIET_DEADLINE, inconclusiveServerIds: ["typos"] },
		],
		["a key no one has written yet", { diags: [], futureVerdict: "skipped" }],
		[
			"an inconclusive flag that is not a boolean",
			{ ...QUIET_DEADLINE, inconclusive: "yes" },
		],
		// #5960 r3 F6: an auxiliary's own wait ended before its answer, and the
		// touch says so by naming THIS server. The answer may still come, so its
		// silence is not this window's.
		[
			"a partial answer that names this server as unconfirmed",
			{ ...PARTIAL_ANSWER, unconfirmedServerIds: ["marksman"] },
		],
		[
			"a partial answer that names this server as deferred",
			{
				...PARTIAL_ANSWER,
				unconfirmedServerIds: ["marksman"],
				deferredServerIds: ["marksman"],
			},
		],
		[
			"a partial answer that names this server as deferred alone",
			{ ...PARTIAL_ANSWER, deferredServerIds: ["marksman"] },
		],
		[
			"a quiet deadline that also names this server as pending",
			{
				...QUIET_DEADLINE,
				unconfirmedServerIds: ["marksman"],
				deferredServerIds: ["marksman"],
			},
		],
		[
			"a partial answer whose unconfirmed list is not a list",
			{ ...PARTIAL_ANSWER, unconfirmedServerIds: "typos" },
		],
		// #5960 r7 (PRRT_kwDORt8rec7Cyboo): a result is a measurement only in the two
		// forms the probe admits (an answer that says "confirmed", and the quiet
		// deadline of this server alone). Every other value is refused, whether or
		// not anyone named it: `touchFile` resolves `undefined` when no client took
		// the send, and the earlier gate read that, `{}` and a bare `{ diags }` as
		// answers. A partial answer is refused too: it speaks for no one server.
		["no result at all (no client took the send)", undefined],
		["a null result", null],
		["an empty object", {}],
		["diagnostics with no verdict", { diags: [] }],
		["a confirmation over no diagnostics list", { confirmation: "confirmed" }],
		[
			"a confirmation over a diagnostics list that is not a list",
			{ diags: "none", confirmation: "confirmed" },
		],
		[
			"a partial answer that answers for this server",
			{
				...PARTIAL_ANSWER,
				answeredServerIds: ["marksman"],
				unconfirmedServerIds: ["typos"],
			},
		],
		[
			"a quiet deadline that names no server",
			{ ...QUIET_DEADLINE, inconclusiveServerIds: [] },
		],
		[
			"a quiet deadline with an unreadable server list",
			{ ...QUIET_DEADLINE, inconclusiveServerIds: "marksman" },
		],
		[
			"a confirmation beside a send that was superseded",
			{
				diags: [],
				confirmation: "confirmed",
				supersededServerIds: ["marksman"],
			},
		],
	];

	// #5960 r5 F16, turned round in r7: in every case the dirty publish stands and
	// the control publishes, so a window left empty would read `no`; only the
	// refusal of its touch result keeps it `unknown`. The refusal is one rule (two
	// admitted forms), so its mutation is the admitted-form check itself.
	it.each(unmeasuredTouches)(
		"reads both columns unknown when the fix touch's own result says: %s",
		async (_name, touched) => {
			const { row, sim } = await measure(
				{ publishes: "on-change", withdraws: true },
				{
					touchFile: async (sim, file, content) =>
						content === fixture.kit.cleanText
							? touched
							: sim.touchFile(file, content),
				},
			);
			// The classification the earlier phases made stands.
			expect(row.behavior).toBe("silent");
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("fix window not measured");
			// A server that is not ready for the fix is not asked about a clean open.
			expect(sim.touches.some((f) => f.includes("clean-probe-open"))).toBe(
				false,
			);
		},
	);

	it.each(unmeasuredTouches)(
		"keeps the withdrawal and reads open-clean unknown when the clean-open touch's result says: %s",
		async (_name, touched) => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{
					touchFile: async (sim, file, content) => {
						const real = await sim.touchFile(file, content);
						return file.includes("clean-probe-open") ? touched : real;
					},
				},
			);
			expect(row.withdrawal).toBe("yes");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("clean-open window not measured");
		},
	);

	it("measures silence from the expected quiet deadline of a ready server", async () => {
		// The one inconclusive reason that IS a ready server's silence: the wait
		// ran out with nothing published. Refusing it would blank every row.
		const { row } = await measure(
			{ publishes: "on-change", withdraws: true },
			{
				touchFile: async (sim, file, content) => {
					const real = await sim.touchFile(file, content);
					return content === fixture.kit.cleanText ? QUIET_DEADLINE : real;
				},
			},
		);
		expect(row.withdrawal).toBe("yes");
		expect(row.openClean).toBe("silent");
		expect(row.detail).not.toContain("not measured");
	});
	it("measures a withdrawal whose quiet-deadline touch reported a reused answer (#6669)", async () => {
		const { row } = await measure(
			{ publishes: "on-change", withdraws: true },
			{
				touchFile: async (sim, file, content) => {
					const real = await sim.touchFile(file, content);
					return content === fixture.kit.cleanText
						? {
								...QUIET_DEADLINE,
								reusedAnswer: { serverId: "marksman", publishedAt: 1 },
							}
						: real;
				},
			},
		);
		expect(row.withdrawal).toBe("yes");
		expect(row.openClean).toBe("silent");
		expect(row.detail).not.toContain("not measured");
	});

	/** The real LSP fixture row for a language, as the smoke record defines it. */
	function lspRow(lang: string) {
		const row = LSP_FIXTURES.find((f) => f.lang === lang);
		if (row === undefined) throw new Error(`no LSP fixture for ${lang}`);
		return row;
	}

	// #5960 r3 F7 (Greptile PRRT_kwDORt8rec7CsUuQ): Prisma reads every `.prisma`
	// file under the project as one schema, so the clean-open sibling beside the
	// original redeclares the datasource and the model and its publish reads an
	// invalid document. The smoke record marks that row's nested phases with
	// PRISMA_NESTED; the probe keys on that record, never on the language.
	it("skips the clean-open window for the real prisma row and never writes its nested copy", async () => {
		const { row, sim } = await measure(
			{ publishes: "on-change", withdraws: true },
			{ fx: { ...lspRow("prisma") } },
		);
		// The fix window touches the original file only, so it is still measured.
		expect(row.withdrawal).toBe("yes");
		expect(row.openClean).toBe("unknown");
		expect(row.detail).toContain("clean-open window not measured");
		expect(sim.touches.some((f) => f.includes("clean-probe-open"))).toBe(false);
	});

	it.each([
		["secondProject", "confirmedClean"],
		["confirmedClean", "secondProject"],
	])(
		"skips clean-open when the %s cell alone carries the record",
		async (_marked, other) => {
			// The real row with one marker cell turned to RUN: the other cell still
			// carries the record, so the skip must hold on either cell alone.
			const prisma = lspRow("prisma");
			const { row, sim } = await measure(
				{ publishes: "on-change", withdraws: true },
				{
					fx: {
						...prisma,
						phases: { ...prisma.phases, [other]: RUN },
					},
				},
			);
			expect(row.openClean).toBe("unknown");
			expect(sim.touches.some((f) => f.includes("clean-probe-open"))).toBe(
				false,
			);
		},
	);

	it("still measures clean-open for an ordinary LSP row with the same double", async () => {
		// Control: the typescript row carries no nested marker (every phase runs).
		const ordinary = lspRow("typescript");
		const { row, sim } = await measure(
			{ publishes: "on-change", withdraws: true },
			{ fx: { ...ordinary } },
		);
		expect(row.openClean).toBe("silent");
		expect(sim.touches.some((f) => f.includes("clean-probe-open"))).toBe(true);
	});

	// #5960 r3 F9 (Greptile PRRT_kwDORt8rec7CthFB): touchFile treats the wait as a
	// ceiling and may return before it (marksman's strategy budget is 1.5 s). A
	// window must still last STEP_WAIT_MS + 2 * SETTLE_MS from its start, so a
	// publish that lands inside that span counts. The fix window's touch returns
	// early here, with nothing published; the server's empty publish lands later.
	describe("a window lasts its full length whatever the touch returned (#5960 r3 F9)", () => {
		const earlyTouch =
			(publishAfter: number) =>
			async (
				sim: ReturnType<typeof simulateServer>,
				file: string,
				content: string,
				timeline: Timeline,
			) => {
				if (
					file.includes("clean-probe-open") ||
					content !== fixture.kit.cleanText
				)
					return sim.touchFile(file, content);
				timeline.at(timeline.now() + publishAfter, () => sim.late(file));
				await timeline.advance(1500);
				return { diags: [], confirmation: "confirmed" };
			};

		it("counts a publish that lands inside the full window after a touch that returned early", async () => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{ touchFile: earlyTouch(2400) },
			);
			expect(row.withdrawal).toBe("yes");
		});

		it("does not count a publish that lands after the full window closed as the window's, and does not read `no` either", async () => {
			// #5960 r5: the publish still belongs to the fix's document, so the
			// window's silence is cancelled instead of read as `no`.
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{ touchFile: earlyTouch(3400) },
			);
			expect(row.withdrawal).toBe("unknown");
		});

		it("settles two windows of SETTLE after a touch that outlasted the window", async () => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{
					touchFile: async (sim, file, content, timeline) => {
						if (
							file.includes("clean-probe-open") ||
							content !== fixture.kit.cleanText
						)
							return sim.touchFile(file, content);
						timeline.at(timeline.now() + 3500, () => sim.late(file));
						await timeline.advance(3400);
						return { diags: [], confirmation: "confirmed" };
					},
				},
			);
			expect(row.withdrawal).toBe("yes");
		});
	});

	it("reads both columns unknown for a fixture with no fixed text", async () => {
		const { row } = await measure(
			{ publishes: "on-change", withdraws: true },
			{ fx: { kit: undefined } },
		);
		expect(row.behavior).toBe("silent");
		expect(row.withdrawal).toBe("unknown");
		expect(row.openClean).toBe("unknown");
		expect(row.detail).toContain("no fixed text");
	});

	it("reads open-clean unknown when the registry does not map the clean sibling to this server", async () => {
		const { row } = await measure(
			{ publishes: "on-change", withdraws: true },
			{
				serving: (file) =>
					file.includes("clean-probe-open")
						? [{ id: "other" }]
						: [{ id: "marksman" }],
			},
		);
		expect(row.withdrawal).toBe("yes");
		expect(row.openClean).toBe("unknown");
		expect(row.detail).toContain(
			"the registry does not serve the clean sibling",
		);
	});

	it("measures a clean sibling the registry serves with this server among others", async () => {
		// Guards the `some` of the sibling check: a file served by this server
		// beside an auxiliary is this server's document.
		const { row } = await measure(
			{ publishes: "on-change", withdraws: true },
			{
				serving: (file) =>
					file.includes("clean-probe-open")
						? [{ id: "typos" }, { id: "marksman" }]
						: [{ id: "marksman" }],
			},
		);
		expect(row.withdrawal).toBe("yes");
		expect(row.openClean).toBe("silent");
	});

	// #5960 r4 A (PRRT_kwDORt8rec7Cuu1I, PRRT_kwDORt8rec7Cuu1N): an empty publish
	// trace read as `silent` for a hung server, a dead one, a client of another
	// root and a broken trace alike. An empty window now counts as silence only
	// if the SAME client, after the last window, publishes the dirty text's
	// finding for a document it has never opened (a fresh sibling, never the
	// original: a server that says nothing on an unchanged set would fail a
	// re-dirty of it). A non-empty window needs no control: the publish is the
	// proof.
	describe("an empty window needs a control the same client answers (#5960 r4)", () => {
		const DIRTY = "# t\n[[nope]] ERROR\n";
		const isControl = (file: string) => file.includes("clean-probe-control");
		const isSibling = (file: string) => file.includes("clean-probe-");
		/** A touch that reaches the server for `kept` files and says nothing for the rest. */
		const quietFor =
			(kept: (file: string, content: string) => boolean) =>
			async (
				sim: ReturnType<typeof simulateServer>,
				file: string,
				content: string,
			) =>
				kept(file, content) ? sim.touchFile(file, content) : QUIET_DEADLINE;
		// A hung server: it published its finding in the dirty phase, then answers
		// nothing for the fix, the clean sibling or the control.
		const hung = quietFor(
			(file, content) => !isSibling(file) && content !== fixture.kit.cleanText,
		);

		it("reads both columns unknown for a server that went quiet after its dirty publish (hung)", async () => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{ touchFile: hung },
			);
			expect(row.behavior).toBe("silent");
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("silence not proven, the control failed");
		});

		it("reads a quiet ready server as silence once a fresh sibling of the dirty text publishes", async () => {
			const seen: Array<[string, string]> = [];
			const { row } = await measure(
				{ publishes: "on-change", withdraws: false },
				{
					touchFile: async (sim, file, content) => {
						seen.push([file, content]);
						return sim.touchFile(file, content);
					},
				},
			);
			expect(row.withdrawal).toBe("no");
			expect(row.openClean).toBe("silent");
			// The control is the dirty text in a document no earlier phase opened,
			// never the original file re-dirtied.
			const control = seen.filter(
				([file, content]) => isControl(file) && content === DIRTY,
			);
			expect(control).toHaveLength(1);
			const earlier = seen
				.slice(0, seen.indexOf(control[0]))
				.map(([file]) => file);
			expect(earlier).not.toContain(control[0][0]);
		});

		it("runs one control for both windows, after the last of them and before the repeats", async () => {
			const { seen } = await (async () => {
				const touched: string[] = [];
				await measure(
					{ publishes: "on-change", withdraws: false },
					{
						touchFile: async (sim, file, content) => {
							touched.push(path.basename(path.dirname(file)));
							return sim.touchFile(file, content);
						},
					},
				);
				return { seen: touched };
			})();
			// The control, then the control's document again with the fixed text, then
			// one more fresh sibling (#5960 r5).
			expect(seen.slice(-4)).toEqual([
				"clean-probe-open",
				"clean-probe-control",
				"clean-probe-control",
				"clean-probe-open-again",
			]);
			expect(seen.filter((dir) => dir === "clean-probe-control")).toHaveLength(
				2,
			);
		});

		it("takes no control when every window published (the publish is the proof)", async () => {
			const { row, sim } = await measure({
				publishes: "every-scan",
				withdraws: true,
			});
			expect(row.withdrawal).toBe("yes");
			expect(row.openClean).toBe("publishes");
			expect(sim.touches.some(isControl)).toBe(false);
		});

		it("keeps a withdrawal that published and reads the empty clean open unknown when the control stays quiet", async () => {
			// The fix window published, so the withdrawal stands; the clean open was
			// empty and nothing proves that silence, so it is not claimed.
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{ touchFile: quietFor((file) => !isSibling(file)) },
			);
			expect(row.withdrawal).toBe("yes");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("control");
		});

		it("reads both columns unknown when the client was replaced during the phases", async () => {
			// A crash during the fix window and a respawn before the check: the
			// service is alive and the control publishes, from another client.
			let lookups = 0;
			const first = {};
			const second = {};
			const { row } = await measure(
				{ publishes: "on-change", withdraws: false },
				{ client: () => (lookups++ < 1 ? first : second) },
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("client gone after the fix window");
		});

		it("reads an empty window unknown when the client was replaced between the last window and the control", async () => {
			let lookups = 0;
			const first = {};
			const second = {};
			const { row } = await measure(
				{ publishes: "on-change", withdraws: false },
				{ client: () => (lookups++ < 3 ? first : second) },
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("control");
		});

		it("reads an empty window unknown when another root's client serves the control sibling", async () => {
			// The service is alive for the original file's root; the sibling resolves
			// to a client of another root. Its publish is not this client's answer.
			const own = {};
			const other = {};
			const { row } = await measure(
				{ publishes: "on-change", withdraws: false },
				{ client: (file) => (isControl(file) ? other : own) },
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("control");
		});

		it("takes no control from a dirty phase that published no finding (nothing known to re-publish)", async () => {
			// Every scan publishes the empty set, so the dirty phase published but
			// never a finding; later windows are quiet. Without a known finding there
			// is nothing to put to the control, so an empty window stays unknown.
			const { row, sim } = await measure(
				{ publishes: "every-scan", withdraws: true },
				{
					dirty: "# t\nno finding here\n",
					touchFile: quietFor(
						(file, content) =>
							!isSibling(file) && content !== fixture.kit.cleanText,
					),
				},
			);
			expect(row.openClean).toBe("unknown");
			expect(sim.touches.some(isControl)).toBe(false);
			// Refused for the stated reason, not by the write of a missing text.
			expect(row.detail).toContain("published no finding to put to it");
		});

		it("reads an empty window unknown when the control publishes only an empty set (the finding is what it must re-publish)", async () => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: false },
				{
					touchFile: async (sim, file, content) => {
						if (isControl(file)) {
							sim.late(file);
							return { diags: [], confirmation: "confirmed" };
						}
						return sim.touchFile(file, content);
					},
				},
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
		});

		// An auxiliary's client is not the file's warm client (that is the primary).
		// No auxiliary fixture carries fixed text today, so no live row takes this
		// path; one that did would read `unknown`, the closed direction, until the
		// probe learned to hold the auxiliary's own client.
		it("reads an auxiliary row unknown: the warm client the service names is the primary's", async () => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: false },
				{
					serverId: "typos",
					serving: () => [
						{ id: "marksman" },
						{ id: "typos", role: "auxiliary" },
					],
					fx: { auxiliaryServerIds: ["typos"], serverHint: "typos" },
					alive: () => ["marksman", "typos"],
				},
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("no client held the dirty finding");
		});

		it("reads an empty window unknown when the control touch throws", async () => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: false },
				{
					touchFile: async (sim, file, content) => {
						if (isControl(file)) throw new Error("touch timed out");
						return sim.touchFile(file, content);
					},
				},
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("control");
		});

		// Ready late: the touch said the server was still loading, and by the time
		// the control ran it had finished. The control passes and the window must
		// still read unknown, so the touch's own verdict is a check the control does
		// not replace. (The same holds for a failed write, a superseded send and a
		// deferred auxiliary: the control proves the client can publish at the end,
		// not that THIS send reached it. The rows of `unmeasuredTouches` above run
		// with a control that would pass.)
		it("reads a window unknown when the server was loading during it and ready for the control", async () => {
			const { row, sim } = await measure(
				{ publishes: "on-change", withdraws: false },
				{
					touchFile: async (sim, file, content) =>
						content === fixture.kit.cleanText
							? {
									diags: [],
									inconclusive: true,
									inconclusiveServerIds: ["marksman"],
									inconclusiveReason: "server-loading",
								}
							: sim.touchFile(file, content),
				},
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(sim.touches.some(isControl)).toBe(false);
		});

		// What the control replaces: a touch that found no client or no result
		// reads as an empty window, and the control that follows is equally empty.
		it("reads both columns unknown when no touch after the dirty phase resolves anything", async () => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{
					touchFile: async (sim, file, content) =>
						!isSibling(file) && content !== fixture.kit.cleanText
							? sim.touchFile(file, content)
							: undefined,
				},
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
		});

		// F10 (verify of round 3): fsharp's nested copy skips the row's dotnet
		// restore, so fsautocomplete loads no project for it and a touch of any
		// sibling is a conclusive empty answer. The real row, through the real
		// probe: its clean open can no longer read `silent`, and no exception names
		// the language.
		it("reads open-clean unknown for the real fsharp row whose nested copies publish nothing", async () => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{
					fx: { ...lspRow("fsharp") },
					touchFile: async (sim, file, content) =>
						isSibling(file)
							? { diags: [], confirmation: "confirmed" }
							: sim.touchFile(file, content),
				},
			);
			expect(row.withdrawal).toBe("yes");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("control");
		});

		// PRISMA_NESTED: the control copy would join the row's own project, so the
		// row has no control and an empty window there stays unknown. The skip of
		// its clean open stays: its harm is a false `publishes` from an invalid
		// schema, a NON-empty window, which no control rejects.
		it("reads an empty fix window unknown for the real prisma row (no control exists for it)", async () => {
			const { row, sim } = await measure(
				{ publishes: "on-change", withdraws: false },
				{ fx: { ...lspRow("prisma") } },
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(sim.touches.some(isSibling)).toBe(false);
		});

		it("spends no more than SILENCE_PHASES_MS on the windows, the control and the repeats", async () => {
			// The per-server cap adds SILENCE_PHASES_MS to its base; a control or a
			// repeat that ran past it would eat the cold-spawn margin and lose the
			// row. Every touch here waits its full 2500 ms ceiling (#5960 r5
			// PRRT_kwDORt8rec7CwCnT: a touch that returns at once never reached it),
			// the longest honest touch, so all five windows run their full length.
			const { silenceMs } = await measure(
				{ publishes: "on-change", withdraws: false },
				{
					touchFile: async (sim, file, content, timeline) => {
						await timeline.advance(2500);
						return sim.touchFile(file, content);
					},
				},
			);
			expect(silenceMs).toBe(SILENCE_PHASES_MS);
			expect(SILENCE_PHASES_MS).toBe(5 * (2500 + 2 * 400));
		});
	});

	// #5960 r5 F14 (the maintainer's call: S2 reads a `silent` here as clean, so a
	// false one is not accepted). The control proves the client CAN publish at the
	// end, not that a window's silence was a measurement. Three servers passed it
	// and read a false `no` / `silent`: B loads without saying so and is ready at
	// the control; C answers after the 3300 ms window; D answers during the
	// control or the repeats. An empty window now counts as silence only if the
	// same client, after the control, is also empty when the measurement is
	// repeated (the fixed text written into the control's document; one more fresh
	// clean sibling), and no publish for the window's document landed at any time
	// before the probe ended.
	describe("an empty window is measured again after the control (#5960 r5)", () => {
		const CLEAN = fixture.kit.cleanText;
		const isFixText = (content: string) => content === CLEAN;
		/**
		 * B: the server says nothing to the fix and the clean-open windows (it is
		 * still loading, and does not announce it) and is ready for everything after.
		 */
		const loadingThroughTheWindows = (also: (file: string) => boolean) => {
			let first: number | undefined;
			return async (
				sim: ReturnType<typeof simulateServer>,
				file: string,
				content: string,
				timeline: Timeline,
			) => {
				if (isFixText(content) && first === undefined) first = timeline.now();
				const windows = first !== undefined && timeline.now() < first + 6600;
				if (windows && isFixText(content) && also(file)) {
					await timeline.advance(2500);
					return QUIET_DEADLINE;
				}
				return sim.touchFile(file, content);
			};
		};
		/** C and D: the server answers the window's document, but after `after` ms. */
		const answeringLate = (after: number) => {
			let started = 0;
			return async (
				sim: ReturnType<typeof simulateServer>,
				file: string,
				content: string,
				timeline: Timeline,
			) => {
				const isWindow =
					isFixText(content) && started < 2 && !file.includes("-again");
				if (!isWindow) return sim.touchFile(file, content);
				started += 1;
				timeline.at(timeline.now() + after, () => sim.late(file));
				await timeline.advance(2500);
				return QUIET_DEADLINE;
			};
		};
		const never = { publishes: "on-change", withdraws: false } as const;

		it("reads a really silent server `no` and `silent`, after the control and both repeats", async () => {
			const { row, sim } = await measure(never);
			expect(row.withdrawal).toBe("no");
			expect(row.openClean).toBe("silent");
			// The control's document, written with the fixed text again, and one more
			// fresh clean sibling.
			expect(
				sim.touches.filter((f) => f.includes("clean-probe-control")),
			).toHaveLength(2);
			expect(
				sim.touches.some((f) => f.includes("clean-probe-open-again")),
			).toBe(true);
		});

		it("reads both columns unknown for a server that loads without saying so and is ready for the control (B)", async () => {
			const { row } = await measure(
				{ publishes: "every-scan", withdraws: true },
				{ touchFile: loadingThroughTheWindows(() => true) },
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("repeat");
		});

		it("takes only the column whose repeat published to unknown (B on the fix window alone)", async () => {
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{
					touchFile: loadingThroughTheWindows(
						(file) => !file.includes("clean-probe-"),
					),
				},
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("silent");
		});

		it("reads both columns unknown when the answers come after the 3300 ms window (C)", async () => {
			const { row } = await measure(never, { touchFile: answeringLate(3600) });
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("late");
		});

		it("reads both columns unknown when the answers land during the control and the repeats (D)", async () => {
			const { row } = await measure(never, { touchFile: answeringLate(8000) });
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
		});

		it("keeps the reading of a window that published: no repeat is needed", async () => {
			const { row, sim } = await measure({
				publishes: "on-change",
				withdraws: true,
			});
			expect(row.withdrawal).toBe("yes");
			expect(row.openClean).toBe("silent");
			// The clean-open window was empty, so only its repeat ran.
			expect(
				sim.touches.filter((f) => f.includes("clean-probe-control")),
			).toHaveLength(1);
			expect(
				sim.touches.some((f) => f.includes("clean-probe-open-again")),
			).toBe(true);
		});

		// #5960 r5 F17 (verify of round 5): a repeat checks the client it started on,
		// and reads its own touch's verdict. Neutering either check left every case
		// above green, so each case below reds on its own check. Recurrence: a later
		// edit drops either line, the nightly reads a respawned or still-loading
		// server's empty repeat as silence, and two agreeing nights commit `no`.
		describe("a repeat keeps its client and its verdict (F17)", () => {
			// The fixed text in the control's document (the fix repeat) and in a fresh
			// clean sibling (the clean-open repeat).
			const isRepeat = (file: string, content: string) =>
				isFixText(content) &&
				(file.includes("clean-probe-control") || file.includes("-again"));

			it("reads both columns unknown when the client was replaced before the repeats", async () => {
				// Only the repeat's client check sees this: the windows and the control ran
				// on the first client, and the replacement starts with the first repeat
				// touch and stays.
				const first = {};
				const second = {};
				let replaced = false;
				const { row } = await measure(never, {
					client: () => (replaced ? second : first),
					touchFile: async (sim, file, content) => {
						if (isRepeat(file, content)) replaced = true;
						return sim.touchFile(file, content);
					},
				});
				expect(row.withdrawal).toBe("unknown");
				expect(row.openClean).toBe("unknown");
				expect(row.detail).toContain("the serving client changed");
			});

			it("reads both columns unknown when a repeat touch says the server was still loading", async () => {
				// The control passed and nothing published, so the repeat's own verdict is
				// the only check that refuses an empty repeat the server did not answer.
				const { row } = await measure(never, {
					touchFile: async (sim, file, content) =>
						isRepeat(file, content)
							? {
									diags: [],
									inconclusive: true,
									inconclusiveServerIds: ["marksman"],
									inconclusiveReason: "server-loading",
								}
							: sim.touchFile(file, content),
				});
				expect(row.withdrawal).toBe("unknown");
				expect(row.openClean).toBe("unknown");
				expect(row.detail).toContain(
					"the touch was inconclusive: server-loading",
				);
			});
		});
	});

	// #5960 r5 (PRRT_kwDORt8rec7CwCnF, CwCnJ, CwCnQ and F15): the deadline stops a
	// probe at the next effect, and a deadline in the silence phases keeps the base
	// readings. Recurrence it prevents: an expired probe kept touching, recreated
	// its removed workspace and drained the publish trace the next fixture needed;
	// and a slow silence window cost a row the readings it had on master.
	describe("the per-server deadline (#5960 r5)", () => {
		afterEach(() => {
			vi.useRealTimers();
		});
		const policy = { publishes: "on-change", withdraws: true } as const;
		const isFix = (content: string) => content === fixture.kit.cleanText;
		// setImmediate stays real: it lets a probe parked on a gate run its tail.
		const flush = async () => {
			for (let i = 0; i < 6; i++)
				await new Promise<void>((resolve) => setImmediate(resolve));
		};

		it("keeps the base readings when the deadline fires in the silence phases", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const { row } = await measure(policy, {
				deadlineMs: 5000,
				touchFile: async (sim, file, content) => {
					// The fix window's touch outlasts the deadline.
					if (isFix(content)) await vi.advanceTimersByTimeAsync(5000);
					return sim.touchFile(file, content);
				},
			});
			expect(row.mode).toBe("push-only");
			expect(row.behavior).toBe("silent");
			expect(row.tierLabel).toBe("3");
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("per-server timeout after 5000ms");
		});

		it("still reads a deadline in the base phases as an unknown row", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const { row } = await measure(policy, {
				deadlineMs: 5000,
				touchFile: async (sim, file, content) => {
					await vi.advanceTimersByTimeAsync(5000);
					return sim.touchFile(file, content);
				},
			});
			expect(row.mode).toBe("?");
			expect(row.behavior).toBe("unknown");
			expect(row.detail).toBe("error: per-server timeout after 5000ms");
		});

		// Fixture A is parked at a step `aOver` gates when its deadline fires; the
		// caller removes its workspace. Fixture B then publishes its dirty finding
		// and parks before it drains. A's step returns now, after its deadline.
		// Recurrence: A's tail drained B's publish off the shared cursor and
		// recreated A's removed directory.
		async function expireThenResume(
			aOver: (gate: Promise<void>) => Parameters<typeof measure>[1],
			serverPolicy: Parameters<typeof measure>[0] = policy,
		) {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const sim = simulateServer("marksman", serverPolicy);
			const timeline = makeTimeline();
			let releaseA: () => void = () => undefined;
			const gateA = new Promise<void>((resolve) => {
				releaseA = resolve;
			});
			let releaseB: () => void = () => undefined;
			const gateB = new Promise<void>((resolve) => {
				releaseB = resolve;
			});
			const a = measure(serverPolicy, {
				sim,
				timeline,
				deadlineMs: 5000,
				...aOver(gateA),
			});
			await flush();
			await vi.advanceTimersByTimeAsync(5000);
			const expired = await a;
			expect(expired.row.detail).toContain("per-server timeout");
			expect(fs.existsSync(expired.dst)).toBe(false);
			let firstTouch = true;
			const b = measure(serverPolicy, {
				sim,
				timeline,
				touchFile: async (s, file, content) => {
					const answer = await s.touchFile(file, content);
					if (firstTouch) {
						firstTouch = false;
						await gateB;
					}
					return answer;
				},
			});
			await flush();
			releaseA();
			await flush();
			releaseB();
			return { expired, measured: await b };
		}
		const expectIntact = (
			result: Awaited<ReturnType<typeof expireThenResume>>,
		) => {
			expect(result.measured.row.detail).toContain("dirtyPubs=1");
			expect(result.measured.row.behavior).toBe("silent");
			expect(fs.existsSync(result.expired.dst)).toBe(false);
		};

		it("drains nothing after the deadline: the next fixture keeps its dirty publish", async () => {
			expectIntact(
				await expireThenResume((gate) => ({
					touchFile: async (s, file, content) => {
						if (isFix(content)) await gate;
						return s.touchFile(file, content);
					},
				})),
			);
		});

		it("starts no control, and no directory, after a deadline in the clean-open window", async () => {
			// A server that never withdraws: the fix window is empty, so the control
			// is what the expired probe would reach next.
			const result = await expireThenResume(
				(gate) => ({
					touchFile: async (s, file, content) => {
						if (file.includes("clean-probe-open")) await gate;
						return s.touchFile(file, content);
					},
				}),
				{ publishes: "on-change", withdraws: false },
			);
			expectIntact(result);
			expect(
				// The sim is shared with fixture B: A's touches are the ones in A's workspace.
				result.expired.sim.touches.some(
					(f) =>
						f.startsWith(result.expired.dst) &&
						f.includes("clean-probe-control"),
				),
			).toBe(false);
		});

		// PRRT_kwDORt8rec7Cybov: A is parked at its tool install when its deadline
		// fires and its file is still readable (the caller's removal can fail
		// quietly). Recurrence: A's tail moved the shared cursor to the end of the log
		// before its first guarded touch threw, and B lost its own dirty publish.
		it("moves no cursor after the deadline: a probe parked at its tool install leaves the next fixture its dirty publish", async () => {
			const result = await expireThenResume((gate) => ({
				fx: { tools: ["probe-tool"] },
				ensureTool: async (absFile) => {
					await gate;
					fs.mkdirSync(path.dirname(absFile), { recursive: true });
					fs.writeFileSync(absFile, "# t\n[[nope]] ERROR\n");
				},
			}));
			try {
				expect(result.measured.row.detail).toContain("dirtyPubs=1");
				expect(result.measured.row.behavior).toBe("silent");
			} finally {
				fs.rmSync(result.expired.dst, { recursive: true, force: true });
			}
		});

		it("starts no touch once the deadline fired between two steps", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const timeline = makeTimeline();
			const { sim } = await measure(policy, {
				timeline,
				deadlineMs: 5000,
				touchFile: async (s, file, content) => {
					// The deadline passes during the settle after the transition's write.
					if (!s.touches.length)
						timeline.at(timeline.now() + 900, () =>
							vi.advanceTimersByTime(5000),
						);
					return s.touchFile(file, content);
				},
			});
			await flush();
			expect(sim.touches).toHaveLength(1);
		});
	});

	// #5960 r7: a window counts only with positive evidence at every step, and
	// each case below is one step a review thread found failing without a word.
	// Recurrence they prevent: a step that failed (an unflushed sink, a failed
	// read, a touch that reached no client, a stale publish, another client, an
	// expired probe) left a trace that read as a quiet server, and the nightly
	// wrote `silent` into the matrix. In every case the dirty publish stands and
	// the control publishes, so the window would read `no` or `silent` but for the
	// step under test.
	describe("positive evidence at every step (#5960 r7)", () => {
		const never = { publishes: "on-change", withdraws: false } as const;
		const isOpenAgain = (file: string) =>
			file.includes("clean-probe-open-again");
		const isFixFile = (file: string, content: string) =>
			content === fixture.kit.cleanText &&
			!file.includes("clean-probe-") &&
			file.endsWith("note.md");

		// PRRT_kwDORt8rec7Cybof: the last repeat's publish is still queued in the
		// logger when the window closes.
		it("reads the clean open unknown when the last repeat's publish is still queued for the sink", async () => {
			const { row } = await measure(never, {
				touchFile: async (sim, file, content) => {
					if (isOpenAgain(file)) sim.lateQueued(file);
					return sim.touchFile(file, content);
				},
			});
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain(
				"the clean-open repeat published after the control",
			);
		});

		// PRRT_kwDORt8rec7Cyboi: the closing read of the last repeat fails.
		it("reads both columns unknown when the closing read of the last repeat failed", async () => {
			const { row } = await measure(never, {
				touchFile: async (sim, file, content) => {
					if (isOpenAgain(file)) {
						sim.late(file);
						sim.state.failReads = true;
					}
					return sim.touchFile(file, content);
				},
			});
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("the publish trace could not be read");
		});

		it("reads the fix window unknown when the read that closed it failed, and reads no further", async () => {
			// Only the window being closed is open at that read, so only its own
			// verdict can hold the failure: the touch's answer must not overwrite it.
			const { row } = await measure(never, {
				touchFile: async (sim, file, content) => {
					if (isFixFile(file, content)) {
						sim.append(pubLine("other-server", 1, file));
						sim.state.failReads = true;
					} else sim.state.failReads = false;
					return sim.touchFile(file, content);
				},
			});
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain(
				"fix window not measured: the publish trace could not be read",
			);
		});

		it("does not let a later good read hide a failed read inside an earlier window", async () => {
			// Another server's row sits in the log while the fix repeat's read fails;
			// every later read succeeds and sees nothing for this server.
			const { row } = await measure(never, {
				touchFile: async (sim, file, content) => {
					if (
						file.includes("clean-probe-control") &&
						content === fixture.kit.cleanText
					) {
						sim.append(pubLine("other-server", 1, file));
						sim.state.failReads = true;
					} else if (isOpenAgain(file)) sim.state.failReads = false;
					return sim.touchFile(file, content);
				},
			});
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
		});

		// PRRT_kwDORt8rec7Cyboo, in the repeat: the first clean-open window was
		// measured, the repeat's touch is the unplanned result.
		it.each(
			unmeasuredTouches.filter(
				([name]) =>
					name.startsWith("no result") ||
					name.startsWith("an empty") ||
					name.startsWith("diagnostics with no verdict") ||
					name.startsWith("a quiet deadline that names no server"),
			),
		)(
			"reads the clean open unknown when only its repeat's touch result is: %s",
			async (_name, touched) => {
				const { row } = await measure(never, {
					touchFile: async (sim, file, content) => {
						const real = await sim.touchFile(file, content);
						return isOpenAgain(file) ? touched : real;
					},
				});
				expect(row.openClean).toBe("unknown");
				expect(row.detail).toContain("the clean-open repeat not measured");
			},
		);

		// PRRT_kwDORt8rec7Cybot: an empty publish for the dirty edit's version 2
		// arrives after the fix (version 3) was sent.
		describe("a publish the document has moved past", () => {
			const late =
				(versions: { pub: string; doc: string }) =>
				async (
					sim: ReturnType<typeof simulateServer>,
					file: string,
					content: string,
				) => {
					if (isFixFile(file, content))
						sim.append(pubLine("marksman", 0, file, versions));
					return sim.touchFile(file, content);
				};
			it("is no withdrawal", async () => {
				const { row } = await measure(never, {
					touchFile: late({ pub: "2", doc: "3" }),
				});
				expect(row.withdrawal).toBe("no");
			});
			it.each([
				["the document's own version", { pub: "3", doc: "3" }],
				["a server that sends no version", { pub: "undefined", doc: "3" }],
				["a newer version", { pub: "4", doc: "3" }],
			])("stays a withdrawal when it carries %s", async (_name, versions) => {
				const { row } = await measure(never, { touchFile: late(versions) });
				expect(row.withdrawal).toBe("yes");
			});
			it("is no publish on a clean open either", async () => {
				const { row } = await measure(never, {
					touchFile: async (sim, file, content) => {
						if (inOpenProbeDir(file))
							sim.append(pubLine("marksman", 0, file, { pub: "1", doc: "2" }));
						return sim.touchFile(file, content);
					},
				});
				expect(row.openClean).toBe("silent");
			});
		});

		// #5960 r8 (F21, verify round 7 of #6079): a publish whose version cannot be
		// read was dropped, so its window read `silent`. Recurrence it prevents: a
		// server that stamps `version: null` (or any text the trace writes that is
		// not a whole number) reads as silence on the clean-open window, and the
		// nightly commits `silent` on a row nobody can date. The fix window's
		// document is at version 3; a first clean open is at version 0.
		describe("a publish whose version cannot be read (#5960 r8)", () => {
			const publishing =
				(window: "fix" | "clean-open", pubs: string[]) =>
				async (
					sim: ReturnType<typeof simulateServer>,
					file: string,
					content: string,
				) => {
					const onWindow =
						window === "fix" ? isFixFile(file, content) : inOpenProbeDir(file);
					if (onWindow)
						for (const pub of pubs)
							sim.append(
								pubLine("marksman", 0, file, {
									pub,
									doc: window === "fix" ? "3" : "0",
								}),
							);
					return sim.touchFile(file, content);
				};
			const forms: Array<[string, string[]]> = [
				["null", ["null"]],
				["3.5", ["3.5"]],
				["text", ["abc"]],
				// Number() reads `0x1` as 1, below the fix window's version 3: only the
				// whole-number test keeps this row from being dropped as stale.
				["hex text", ["0x1"]],
				["a readable publish after an unreadable one", ["null", "3"]],
			];
			it.each(forms)(
				"reads the fix window unknown when a publish carries %s",
				async (_name, pubs) => {
					const { row } = await measure(never, {
						touchFile: publishing("fix", pubs),
					});
					expect(row.withdrawal).toBe("unknown");
					expect(row.openClean).toBe("unknown");
					expect(row.detail).toContain(
						"fix window not measured: a publish whose version cannot be read",
					);
				},
			);
			it.each(forms)(
				"reads the clean-open window unknown when a publish carries %s",
				async (_name, pubs) => {
					const { row } = await measure(never, {
						touchFile: publishing("clean-open", pubs),
					});
					expect(row.openClean).toBe("unknown");
					expect(row.detail).toContain(
						"clean-open window not measured: a publish whose version cannot be read",
					);
				},
			);
			it.each([
				["undefined", { pub: "undefined", doc: "0" }],
				["the document's own version", { pub: "0", doc: "0" }],
				["a newer version", { pub: "1", doc: "0" }],
			])(
				"counts a clean-open publish that carries %s",
				async (_name, versions) => {
					const { row } = await measure(never, {
						touchFile: async (sim, file, content) => {
							if (inOpenProbeDir(file))
								sim.append(pubLine("marksman", 0, file, versions));
							return sim.touchFile(file, content);
						},
					});
					expect(row.openClean).toBe("publishes");
				},
			);
		});

		// PRRT_kwDORt8rec7Cybo1: the client that published the dirty finding is gone
		// before the mode read, and another one under the same server id is there for
		// the windows. The windows hold the client of the dirty drain, not the one
		// that happens to serve when they start.
		it("reads both columns unknown when the dirty finding came from a client that was replaced before the mode read", async () => {
			const first = {};
			const second = {};
			let replaced = false;
			const { row } = await measure(
				{ publishes: "on-change", withdraws: true },
				{
					client: () => (replaced ? second : first),
					onModeRead: () => {
						replaced = true;
					},
				},
			);
			expect(row.behavior).toBe("silent");
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("client gone after the fix window");
		});

		it("reads both columns unknown when no client held the dirty finding", async () => {
			let modeRead = false;
			const { row, sim } = await measure(
				{ publishes: "on-change", withdraws: true },
				{
					alive: () => (modeRead ? ["marksman"] : []),
					onModeRead: () => {
						modeRead = true;
					},
				},
			);
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("no client held the dirty finding");
			expect(sim.touches).toHaveLength(2);
		});
	});

	it("spends no silence window on a server whose diagnostic mode could not be read", async () => {
		// A pull that neither answered nor failed claims no push behaviour, so
		// its windows would measure nothing and cost the nightly their time.
		const { row, sim } = await measure(
			{ publishes: "on-change", withdraws: true },
			{ support: { mode: "pull" } },
		);
		expect(row.mode).toBe("unknown");
		expect(sim.touches).toHaveLength(2);
	});

	it("discards a publish that landed before the phase opened (a late dirty-phase row is not a withdrawal)", async () => {
		// The mode read between the phases can wait seconds, so a late dirty-same
		// publish for the fixture's own document would read as the fix's.
		let lateRowAdded = false;
		const { row } = await measure(
			{ publishes: "on-change", withdraws: false },
			{
				onModeRead: (sim, file) => {
					lateRowAdded = true;
					// A late empty publish for the fixture, after both drains.
					sim.late(file);
				},
			},
		);
		expect(lateRowAdded).toBe(true);
		expect(row.withdrawal).toBe("no");
	});

	it.each([
		// [name, obs, withdrawal, openClean]
		[
			"withdraws, silent on a clean open",
			{ withdrawPublishes: 1, withdrawEmpty: 1, openCleanPublishes: 0 },
			"yes",
			"silent",
		],
		[
			"a fix that publishes nothing",
			{ withdrawPublishes: 0, withdrawEmpty: 0, openCleanPublishes: 3 },
			"no",
			"publishes",
		],
		[
			"a fix that republishes a non-empty set",
			{ withdrawPublishes: 2, withdrawEmpty: 0, openCleanPublishes: 0 },
			"unknown",
			"silent",
		],
		[
			"phases not reached or not trustworthy",
			{ withdrawPublishes: undefined, openCleanPublishes: undefined },
			"unknown",
			"unknown",
		],
	])(
		"classifies the silence columns from the phase observations: %s",
		(_name, phases, withdrawal, openClean) => {
			const verdict = classifyCleanBehavior({
				dirtyPublishes: 1,
				dirtyNonEmpty: 1,
				...phases,
			});
			expect(verdict.withdrawal).toBe(withdrawal);
			expect(verdict.openClean).toBe(openClean);
			// The silence columns never move the clean-transition class.
			expect(verdict.behavior).toBe("silent");
		},
	);

	// Recurrence it prevents (#6079 review F5): the report filtered pull rows out
	// of the tally, and no test failed without the filter. A pull row keeps the
	// row's default `unknown` on both columns, so tallied it reads as a push row
	// the probe could not reach, and the run's "unknown" count lies.
	it("tallies the silence columns over push rows only, unknown on its own count", () => {
		const tally = tallySilenceColumns([
			{ mode: "push-only", withdrawal: "yes", openClean: "silent" },
			{ mode: "push-only", withdrawal: "no", openClean: "publishes" },
			{ mode: "push-only", withdrawal: "unknown", openClean: "unknown" },
			{ mode: "pull", withdrawal: "unknown", openClean: "unknown" },
			{ mode: "pull", withdrawal: "unknown", openClean: "unknown" },
		]);
		expect(tally.withdrawal).toContain("yes=1 no=1 unknown=1");
		expect(tally.openClean).toContain("publishes=1 silent=1 unknown=1");
	});

	it("needs a finding published in the dirty phase for withdrawal and any dirty publish for open-clean", () => {
		const phases = {
			withdrawPublishes: 0,
			withdrawEmpty: 0,
			openCleanPublishes: 0,
		};
		expect(
			classifyCleanBehavior({ dirtyPublishes: 2, dirtyNonEmpty: 0, ...phases }),
		).toMatchObject({ withdrawal: "unknown", openClean: "silent" });
		expect(
			classifyCleanBehavior({ dirtyPublishes: 0, dirtyNonEmpty: 0, ...phases }),
		).toMatchObject({ withdrawal: "unknown", openClean: "unknown" });
	});

	it("hands the matrix a silence value only when it is measured", () => {
		const base = {
			targetLang: "x",
			firstPublish: "direct",
			behavior: "silent",
			tierLabel: "3",
			tier: 3,
		};
		const [measuredRow, unknownRow, absentRow] = buildMatrixObservations([
			{ ...base, withdrawal: "no", openClean: "publishes" },
			{ ...base, withdrawal: "unknown", openClean: "unknown" },
			base,
		]);
		expect(measuredRow).toMatchObject({
			withdrawal: "no",
			openClean: "publishes",
		});
		for (const observation of [unknownRow, absentRow]) {
			expect(observation).not.toHaveProperty("withdrawal");
			expect(observation).not.toHaveProperty("openClean");
		}
	});

	it("reads the real marksman trace (recorded 2026-12-11, marksman 2026-02-08) as withdrawing and silent on a clean open", () => {
		// The two rows marksman wrote through the real probe: the finding on the
		// dirty touch, nothing for the same-dirty edit, the empty set when the
		// file was fixed, and nothing for the never-opened clean sibling. Replayed
		// through the real drainer, scoped per document as the probe scopes it.
		const recorded = fs.readFileSync(
			path.join(
				process.cwd(),
				"tests/fixtures/extension-logs/probe-clean-signal-marksman-fix.log",
			),
			"utf8",
		);
		const [finding, fix] = recorded
			.trimEnd()
			.split("\n")
			.map((line) => line + "\n");
		const own = "/proj/marksman-fix/bad.md";
		const sibling = "/proj/marksman-fix/clean-probe-open/bad.md";
		const dirty = drainRows(finding, "marksman", own);
		const withdrawn = drainRows(fix, "marksman", own);
		const openClean = drainRows(finding + fix, "marksman", sibling);
		expect(dirty.map((p) => p.diags)).toEqual([1]);
		expect(withdrawn.map((p) => p.diags)).toEqual([0]);
		expect(openClean).toEqual([]);
		const verdict = classifyCleanBehavior({
			dirtyPublishes: dirty.length,
			dirtyNonEmpty: dirty.filter((p) => p.diags > 0).length,
			cleanTransitionPublishes: 0,
			withdrawPublishes: withdrawn.length,
			withdrawEmpty: withdrawn.filter((p) => p.diags === 0).length,
			openCleanPublishes: openClean.length,
		});
		expect(verdict).toMatchObject({
			behavior: "silent",
			withdrawal: "yes",
			openClean: "silent",
		});
	});

	it("takes the silence columns from the dirty fixture, never from a clean sibling that could not measure them", () => {
		const dirty = {
			lang: "typescript",
			cleanFixture: false,
			behavior: "silent",
			firstPublish: "direct",
			withdrawal: "yes",
			openClean: "silent",
		};
		const clean = {
			lang: "typescript-clean",
			cleanFixture: true,
			behavior: "silent",
			firstPublish: "unknown",
			withdrawal: "unknown",
			openClean: "unknown",
		};
		for (const rows of [
			[dirty, clean],
			[clean, dirty],
		]) {
			const [resolved] = resolveTargetLangRows(rows);
			expect(resolved.withdrawal).toBe("yes");
			expect(resolved.openClean).toBe("silent");
		}
	});
});

// #5960 r4 B (PRRT_kwDORt8rec7Cuu1T). Recurrence it prevents: `withTimeout`
// rejected the race and the script went on, but the probe kept running and
// wrote measured values into the row the report already held as timed out.
describe("probeWithinDeadline (#5960 r4)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});
	const newRow = () => ({
		lang: "markdown",
		behavior: "unknown",
		tierLabel: "",
		mode: "?",
		detail: "",
		withdrawal: "unknown",
		openClean: "unknown",
	});

	it("keeps a row the deadline timed out unknown when the probe finishes late", async () => {
		vi.useFakeTimers();
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const row = newRow();
		const late = async (
			_fx: Record<string, unknown>,
			_dst: string,
			own: Record<string, unknown>,
		) => {
			own.mode = "push-only";
			await gate;
			Object.assign(own, {
				behavior: "silent",
				tierLabel: "3",
				withdrawal: "no",
				openClean: "silent",
				detail: "measured late",
			});
		};
		const finished = probeWithinDeadline(late, {}, "/x", row, 1000);
		await vi.advanceTimersByTimeAsync(1000);
		await finished;
		release();
		await vi.advanceTimersByTimeAsync(10);
		expect(row).toEqual({
			...newRow(),
			detail: "error: per-server timeout after 1000ms",
		});
	});

	it("takes the row a probe finished inside the deadline and leaves no timer behind", async () => {
		// The deadline's timer must not outlive a probe that finished: the script
		// runs one per fixture, and a live 55 s timer holds the process open.
		vi.useFakeTimers();
		const row = newRow();
		await probeWithinDeadline(
			async (_fx, _dst, own) => {
				Object.assign(own, {
					mode: "push-only",
					behavior: "silent",
					withdrawal: "no",
					openClean: "silent",
					detail: "measured",
				});
			},
			{},
			"/x",
			row,
			1000,
		);
		expect(vi.getTimerCount()).toBe(0);
		expect(row).toMatchObject({
			mode: "push-only",
			behavior: "silent",
			withdrawal: "no",
			openClean: "silent",
			detail: "measured",
		});
	});

	it("reports a probe that threw as unknown on both columns, naming the error", async () => {
		const row = { ...newRow(), behavior: "silent", withdrawal: "no" };
		await probeWithinDeadline(
			async () => {
				throw new Error("spawn failed");
			},
			{},
			"/x",
			row,
			1000,
		);
		expect(row).toMatchObject({
			behavior: "unknown",
			withdrawal: "unknown",
			openClean: "unknown",
			detail: "error: spawn failed",
		});
	});
});

describe("probe-clean-signal reads the shared real-server selector (#6247 F7)", () => {
	const repoRoot = path.resolve(import.meta.dirname, "..", "..");

	it("keeps the fake LSP test double out of the clean-signal probe population", () => {
		const source = stripSource(
			fs.readFileSync(
				path.join(repoRoot, "scripts", "probe-clean-signal.mjs"),
				"utf8",
			),
		);
		expect(source).toMatch(/\brealServerFixtures\(\)/);
		expect(source).not.toMatch(/\bLSP_FIXTURES\b/);
		expect(source).not.toMatch(/\bisFakeLspFixture\b/);
		const full = LSP_FIXTURES as Array<{
			lang: string;
			customServer?: { id?: string };
		}>;
		expect(
			full.find((f) => f.lang === "lua-custom-provenance")?.customServer?.id,
		).toBe("emmylua");
		const kept = realServerFixtures() as typeof full;
		expect(kept.map((f) => f.lang)).not.toContain("lua-custom-provenance");
		expect(kept.map((f) => f.customServer?.id)).not.toContain("emmylua");
		expect(kept.map((f) => f.lang)).toContain("typescript");
	});
});
