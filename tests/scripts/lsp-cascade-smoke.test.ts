// flake-shape: real-process-spawn — #5182: exercise the inherited TypeScript fixture install once and a local setup failure through the real cascade runner.
// flake-shape: in-process-mock — #1712: the language server and the cascade compute are the process boundary for the nightly lane's runner; the lane's own runner, fixtures and verdict code are real, and the real servers are driven by `node scripts/smoke-tools.mjs --lsp-cascade` in .github/workflows/tool-smoke.yml.
/**
 * #1712: the nightly `--lsp-cascade` lane. Its live half runs only in the
 * nightly; this file pins what must not drift without a server: the verdict on
 * one cascade run, the row a measurement turns into, the fixtures' shape, and
 * the runner's exit status when a server never concludes.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CASCADE_FIXTURES,
	CASCADE_RENAME_EXTRA_DEADLINES,
	CASCADE_RETRY_INTERVAL_MS,
	type CascadeFixture,
	type CascadeMeasurement,
	type CascadeRunLike,
	cascadeRow,
	cascadeTimesRecord,
	classifyCascadeRun,
	classifyRenameImporter,
	describeLastTouch,
	discardedAfterEdit,
	neighbourShowsFinding,
	neighbourVerdict,
	judgeCascadeChoice,
} from "../../scripts/lib/lsp-cascade-smoke.mjs";
import {
	judgeLargeEdits,
	largeProjectFiles,
	requestsBehindWaits,
} from "../../scripts/lib/cascade-large-project.mjs";
import { CASCADE_GRAPH_KINDS } from "../../clients/dispatch/integration.js";
import {
	LSP_FIXTURES,
	passFloorBreach,
	report,
	runLspCascade,
} from "../../scripts/smoke-tools.mjs";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { editDriverDouble } from "../support/edit-driver-double.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const WS = "/work/space";
const fx: CascadeFixture = {
	lang: "demo",
	dir: "unused",
	file: "src/a.ts",
	symbol: "foo",
	neighbours: ["src/b.ts", "src/c.ts"],
	edit: { from: "x", to: "y" },
	expectFindings: "is not assignable",
};

const block = (rel: string, message: string) =>
	`<diagnostics file="${rel}" reason="references">\n  line 2, col 1 rule=x: ${message}\n</diagnostics>\n`;

/** A run as `computeCascadeForFile` shapes it after a live typescript-go edit. */
function liveRun(over: Partial<CascadeRunLike> = {}): CascadeRunLike {
	return {
		observedNeighborPaths: [`${WS}/src/c.ts`, `${WS}/src/b.ts`],
		result: {
			formatted:
				block("src/b.ts", "Type 'string' is not assignable to type 'number'.") +
				block("src/c.ts", "Type 'string' is not assignable to type 'number'."),
		},
		...over,
	};
}

describe("classifyCascadeRun (#1712)", () => {
	it("reads both importers concluded with the server's own finding", () => {
		expect(classifyCascadeRun(liveRun(), fx, WS)).toEqual({
			state: "conclusive",
			neighbours: { "src/b.ts": "findings", "src/c.ts": "findings" },
			detail: "all neighbours concluded",
		});
	});

	it("reads a skip reason as a cascade that never asked, even with every neighbour observed", () => {
		// Recurrence: #5021 review F3. computeCascadeForFile can return
		// skipReason "indeterminate" beside observedNeighborPaths (a graph that
		// failed to build after neighbours were selected); the observed paths must
		// not turn that into a conclusive run.
		expect(
			classifyCascadeRun(liveRun({ skipReason: "indeterminate" }), fx, WS),
		).toMatchObject({
			state: "inconclusive",
			skipReason: "indeterminate",
			detail: "cascade skipped: indeterminate",
		});
	});

	it("reads a neighbour the run never observed as unconfirmed", () => {
		// Recurrence: #4485, classic neighbours deferred and never asked, so the
		// run read as a leaf's all-clear. An unobserved neighbour is not clean.
		const run = liveRun({ observedNeighborPaths: [`${WS}/src/b.ts`] });
		expect(classifyCascadeRun(run, fx, WS)).toMatchObject({
			state: "inconclusive",
			neighbours: { "src/b.ts": "findings", "src/c.ts": "unconfirmed" },
		});
	});

	it("reads a neighbour listed under unconfirmed as unconfirmed even when observed", () => {
		// Recurrence: #4485, `unconfirmed` is the run's own word for "asked, no
		// answer in the bound", and outranks a path that was merely selected.
		const run = liveRun({
			unconfirmed: { servers: [{ paths: [`${WS}/src/c.ts`] }] },
		});
		expect(neighbourVerdict(run, WS, "src/c.ts")).toBe("unconfirmed");
		expect(classifyCascadeRun(run, fx, WS).state).toBe("inconclusive");
	});

	it("reads a skip reason as a cascade that never asked", () => {
		// Recurrence: #4485, `no_neighbors` (a leaf's all-clear) returned for an
		// edit that broke its importers.
		expect(
			classifyCascadeRun({ skipReason: "no_neighbors" }, fx, WS),
		).toMatchObject({
			state: "inconclusive",
			detail: "cascade skipped: no_neighbors",
		});
	});

	it("refuses a clean verdict on an importer of a broken export", () => {
		// Recurrence: measured on 2026-10-30, rust-analyzer started without cargo
		// loads no workspace and answered clean for both importers of a broken
		// export. Concluded is not correct: the stale importer is the defect.
		const run = liveRun({ result: { formatted: "" } });
		const verdict = classifyCascadeRun(run, fx, WS);
		expect(verdict.state).toBe("wrong-verdict");
		expect(verdict.neighbours).toEqual({
			"src/b.ts": "clean",
			"src/c.ts": "clean",
		});
	});

	it("takes a clean verdict when the fixture declares no expected finding", () => {
		const run = liveRun({ result: { formatted: "" } });
		expect(
			classifyCascadeRun(run, { ...fx, expectFindings: undefined }, WS).state,
		).toBe("conclusive");
	});

	it("matches the finding text inside the neighbour's own block only", () => {
		// A finding in src/b.ts must not satisfy src/c.ts.
		const run = liveRun({
			result: { formatted: block("src/b.ts", "is not assignable") },
		});
		expect(neighbourShowsFinding(run, "src/b.ts", "is not assignable")).toBe(
			true,
		);
		expect(neighbourShowsFinding(run, "src/c.ts", "is not assignable")).toBe(
			false,
		);
	});
});

describe("cascadeRow (#1712)", () => {
	const concluded = (
		state: "conclusive" | "inconclusive" | "wrong-verdict",
		detail = "x",
		skipReason?: string,
	) => ({
		state,
		detail,
		neighbours: {},
		...(skipReason ? { skipReason } : {}),
	});
	const m = (over: Partial<CascadeMeasurement> = {}): CascadeMeasurement => ({
		answered: true,
		warmMs: 10,
		attempts: 1,
		firstCascadeMs: 80,
		timeToConclusiveMs: 93,
		elapsedMs: 93,
		concluded: concluded("conclusive"),
		...over,
	});

	it("passes a conclusive run and names the time", () => {
		expect(cascadeRow(fx, m())).toMatchObject({
			state: "pass",
			detail: expect.stringContaining("93 ms"),
		});
	});

	it("reds a server that handshook and never answered the warm-up", () => {
		// Recurrence: #1712, a server that never answers within budget must red
		// the lane, not read as unavailable.
		expect(
			cascadeRow(fx, m({ answered: false, handshook: true, warmMs: 120000 })),
		).toMatchObject({ state: "fail" });
	});

	it("warns, not reds, for a server that never handshook or has no census", () => {
		expect(cascadeRow(fx, m({ answered: false, handshook: false })).state).toBe(
			"skip",
		);
		expect(cascadeRow(fx, m({ answered: false })).state).toBe("skip");
	});

	it("reds a run that never concluded inside the deadline", () => {
		const row = cascadeRow(
			fx,
			m({
				concluded: concluded("inconclusive", "src/c.ts unconfirmed"),
				attempts: 40,
				elapsedMs: 90000,
			}),
		);
		expect(row.state).toBe("fail");
		expect(row.detail).toContain("src/c.ts unconfirmed");
	});

	const defectFx = {
		...fx,
		expectDefect: {
			skipReason: "non_code",
			reason: "the cascade skips the language",
		},
	};
	const declaredShape = concluded(
		"inconclusive",
		"cascade skipped: non_code",
		"non_code",
	);

	// Recurrence: #6500, run 51155252115. gopls publishes the importers before
	// the cascade starts when the edit's auxiliaries take long; a fast run
	// passes. A strict declaration would red the fast run.
	// The declaration was dropped with the fix; the row logic is still pinned
	// against that shape.
	const go: CascadeFixture = {
		...(CASCADE_FIXTURES.find((f) => f.lang === "go") as CascadeFixture),
		large: undefined,
		expectDefect: {
			skipReason: "indeterminate",
			reason: "#6500: importer errors published before the cascade starts",
			intermittent: true,
		},
	};
	const open = Object.fromEntries(
		go.neighbours.map((rel) => [rel, "unconfirmed"]),
	);
	const goRow = (
		concludedRun: Record<string, unknown>,
		discarded = go.neighbours,
	) =>
		cascadeRow(
			go,
			m({
				concluded: { ...concludedRun, neighbours: open } as never,
				discarded,
			}),
		);
	const skipped = concluded(
		"inconclusive",
		"cascade skipped: indeterminate",
		"indeterminate",
	);

	// Recurrence: #6493 verify R2. A gopls that never answered after the edit,
	// a dead one and a degraded review graph all read "indeterminate" and passed
	// as #6500.
	it.each([
		["no importer answer was discarded", []],
		["one was discarded and one stayed silent", [go.neighbours[0]]],
	])("reds the Go cascade when %s", (_, discarded) => {
		expect(goRow(skipped, discarded as string[]).state).toBe("fail");
	});

	it("reds the Go cascade when the skip leaves no importer to excuse", () => {
		const none = m({
			concluded: { ...skipped, neighbours: {} },
			discarded: go.neighbours,
		});
		expect(cascadeRow(go, none).state).toBe("fail");
	});

	const touched = (metadata: Record<string, unknown>, rel = go.neighbours[0]) =>
		JSON.stringify({
			phase: "neighbor_touch",
			neighborFile: path.join(WS, rel),
			metadata: {
				preEditAnswer: true,
				answerPublishedAt: 20,
				cascadeStart: 30,
				...metadata,
			},
		});
	const read = (...rows: string[]) =>
		discardedAfterEdit(rows.join("\n"), WS, go.neighbours, 10);

	it("counts an answer published after the edit and before the cascade", () => {
		expect(read(touched({}), touched({}, go.neighbours[1]))).toEqual(
			go.neighbours,
		);
	});

	it.each([
		["published before the edit", touched({ answerPublishedAt: 5 })],
		["published after the cascade start", touched({ answerPublishedAt: 40 })],
		["without a publish time", touched({ answerPublishedAt: undefined })],
		["without a cascade start", touched({ cascadeStart: undefined })],
		["not a discarded answer", touched({ preEditAnswer: undefined })],
		["for a missing primary", touched({ primaryUnavailableCause: "x" })],
		["of another phase", touched({}).replace("_touch", "_snapshot")],
		["of no importer", touched({}, "src/other.go")],
		["unreadable", "not json"],
	])("counts nothing from a row %s", (_, row) => {
		const good = touched({}, go.neighbours[1]);
		expect(read(row, good)).toEqual([go.neighbours[1]]);
	});

	it("keeps the Go cascade's #6500 shape a named known-defect, and passes a fast run", () => {
		const known = goRow(skipped);
		expect(known.state).toBe("known-defect");
		expect(known.detail).toContain("#6500");
		const fast = goRow(concluded("conclusive", "all neighbours concluded"));
		expect(fast.state).toBe("pass");
		expect(fast.detail).toContain("#6500");
	});

	it.each([
		concluded("inconclusive", "app/app.go unconfirmed"),
		concluded("inconclusive", "cascade skipped: error", "error"),
		concluded("wrong-verdict", "app/app.go read clean"),
	])("reds the Go cascade when the failure changes shape (%#)", (run) => {
		expect(goRow(run).state).toBe("fail");
	});

	it("reads a declared defect's own outcome as a known-defect row that names the cause", () => {
		// Recurrence: #1712 review M2. The declared shape was a `skip` row, the
		// word for "unavailable", so the nightly log and the durable table read
		// "jdtls was not provisioned" and "jdtls answered and showed the known
		// defect" the same way.
		const row = cascadeRow(defectFx, m({ concluded: declaredShape }));
		expect(row.state).toBe("known-defect");
		expect(row.detail).toContain(
			"known defect (the cascade skips the language)",
		);
		expect(row.detail).toContain("cascade skipped: non_code");
	});

	it("reds a declared-defect fixture whose cascade concluded, so the declaration cannot outlive the defect", () => {
		// Recurrence: #1712 review (named output). A declaration that a fixed
		// server also passes stays forever and covers the next regression.
		const row = cascadeRow(defectFx, m());
		expect(row.state).toBe("fail");
		expect(row.detail).toContain("remove the declaration");
	});

	it.each([
		[
			"an unconfirmed importer",
			concluded("inconclusive", "src/c.ts unconfirmed"),
		],
		[
			"another skip reason",
			concluded("inconclusive", "cascade skipped: blockers", "blockers"),
		],
		[
			"an importer read clean after the export broke",
			concluded("wrong-verdict", "src/c.ts read clean"),
		],
		[
			"an importer whose finding is not the expected one",
			concluded("wrong-verdict", "src/c.ts read findings"),
		],
	])(
		"still reds a declared-defect fixture whose run is %s",
		(_name, outcome) => {
			// Recurrence: #1712 review M1. A declaration that excuses a state, not a
			// shape, painted a changed jdtls message and an unrelated importer error
			// as the known defect: the lane exited 0 where the same run without the
			// declaration exited 3.
			expect(cascadeRow(defectFx, m({ concluded: outcome })).state).toBe(
				"fail",
			);
		},
	);

	it("reds the declared shape on a fixture that declares no defect", () => {
		expect(cascadeRow(fx, m({ concluded: declaredShape })).state).toBe("fail");
	});

	const renameFx = {
		...fx,
		rename: {
			to: "src/renamed.ts",
			staleSpecifier: '"./a"',
			expectFindings: "Cannot find module",
		},
	};
	const renamed = (
		over: Partial<NonNullable<CascadeMeasurement["rename"]>> = {},
	) => ({
		state: "concluded" as const,
		detail: "importers concluded 118 ms after the rename",
		...over,
	});

	it("passes a rename fixture only when the rename phase concluded, and names both times", () => {
		const row = cascadeRow(renameFx, m({ rename: renamed() }));
		expect(row.state).toBe("pass");
		expect(row.detail).toContain("93 ms");
		expect(row.detail).toContain("118 ms after the rename");
	});

	it.each([
		["a rename that never ran", undefined, "rename: not run"],
		[
			"importers that never concluded",
			renamed({ state: "unconcluded", detail: "stale-clean" }),
			"rename: stale-clean",
		],
		[
			"a notify that failed",
			renamed({ state: "notify-failed", detail: "didRename typescript" }),
			"rename: didRename typescript",
		],
	])(
		"reds a rename fixture with %s even though the edit cascade concluded",
		(_name, rename, detail) => {
			// Recurrence: #1712 (the #1677 path). A lane whose rename phase cannot
			// red would stay green while a file move left every importer stale.
			const row = cascadeRow(renameFx, m({ rename }));
			expect(row.state).toBe("fail");
			expect(row.detail).toContain(detail);
		},
	);

	it("leaves a fixture with no rename phase unaffected by a stray rename measurement", () => {
		expect(
			cascadeRow(fx, m({ rename: renamed({ state: "unconcluded" }) })).state,
		).toBe("pass");
	});
});

describe("describeLastTouch (#1712)", () => {
	// Lines as latency.log writes them for a jdtls that never launched.
	const file = "/ws/src/lib/Lib.java";
	const line = (
		phase: string,
		metadata: Record<string, unknown>,
		filePath = file,
	) => JSON.stringify({ type: "phase", phase, filePath, metadata });
	const log = [
		line("lsp_client_selected", { serverId: "java", outcome: "spawn-failure" }),
		line("lsp_touch_file", {
			failureKind: "no_clients_none_spawning",
			candidates: [{ serverId: "java", clientFound: "none" }],
		}),
		line("lsp_touch_file", { failureKind: "other-file" }, "/ws/other.java"),
		"not json at all",
	].join("\n");

	it("names the launch outcome and the touch failure of the file", () => {
		// Recurrence: #1712 CI run 41019475461, a jdtls red that said only
		// "never answered a touch" and left the cause in a runner log.
		expect(describeLastTouch(log, file)).toBe(
			"client java: spawn-failure; touch no_clients_none_spawning",
		);
	});

	it("adds the launcher's spawn classification for a process that never started", () => {
		const extension = JSON.stringify({
			message: "spawn failure classified",
			metadata: {
				kind: "tool-not-found",
				command: "/runner/pi-lens-jdtls/bin/jdtls",
				cwd: "/ws",
			},
		});
		expect(describeLastTouch(log, file, extension)).toBe(
			"client java: spawn-failure; touch no_clients_none_spawning; spawn tool-not-found (jdtls)",
		);
		// A failure in another workspace is not this file's.
		expect(
			describeLastTouch(log, file, extension.replace("/ws", "/elsewhere")),
		).not.toContain("spawn tool-not-found");
	});

	it("says nothing for a file the log never mentions", () => {
		expect(describeLastTouch(log, "/ws/missing.java")).toBe("");
	});

	it("puts the reason into the red row", () => {
		const row = cascadeRow(
			{ ...fx, provisionedBy: "X" },
			{
				answered: false,
				handshook: true,
				warmMs: 5,
				attempts: 0,
				why: "client java: spawn-failure",
			},
		);
		expect(row.detail).toContain("(client java: spawn-failure)");
	});
});

describe("cascade fixtures (#1712)", () => {
	const baseLangs = new Set(LSP_FIXTURES.map((f: { lang: string }) => f.lang));

	it("covers the four priority servers", () => {
		// The four servers of #1712's remainder: typescript-go (the typescript7
		// row), rust-analyzer, gopls, jdtls.
		expect(CASCADE_FIXTURES.map((f) => f.lang)).toEqual([
			"typescript7",
			"rust",
			"go",
			"python",
			"java",
			"typescript",
			"csharp",
			"svelte",
			"vue",
		]);
	});

	it.each(CASCADE_FIXTURES.map((f) => [f.lang, f] as const))(
		"%s: reuses a handshake row and is a real import edge",
		(_lang, f) => {
			expect(baseLangs.has(f.lang)).toBe(true);
			const read = (rel: string) =>
				fs.readFileSync(path.join(REPO_ROOT, f.dir, rel), "utf8");
			const primary = read(f.file);
			// The edit applies once and changes the exporter.
			expect(primary.split(f.edit.from).length - 1).toBe(1);
			expect(primary.replace(f.edit.from, f.edit.to)).not.toBe(primary);
			expect(primary).toContain(f.symbol);
			// An empty symbol, replacement, or finding regex would still pass the
			// containment and compile checks above while making the fixture inert.
			expect(f.symbol.trim()).not.toBe("");
			expect(f.edit.to.trim()).not.toBe("");
			expect(f.expectFindings?.trim()).toBeTruthy();
			// Two importers, and in rust and python a third behind a re-export,
			// each calling the symbol the edit breaks.
			expect(f.neighbours).toHaveLength(
				f.lang === "rust" || f.lang === "python" ? 3 : 2,
			);
			for (const rel of f.neighbours)
				expect(read(rel)).toContain(`${f.symbol}(`);
			expect(() => new RegExp(f.expectFindings ?? "")).not.toThrow();
			// Each probe: its edit applies exactly once to its file, and each caller it
			// names exists and calls the probe's symbol. Recurrence: #6897 F1, a probe
			// edit that no longer matched was cascaded unchanged and read known-defect.
			// Exactly once matters: replace() would edit only the first of two matches.
			for (const probe of f.probes ?? []) {
				expect(probe.symbol.trim()).not.toBe("");
				const probeSource = read(probe.file);
				expect(probeSource.split(probe.edit.from).length - 1).toBe(1);
				expect(probeSource).toContain(`${probe.symbol}(`);
				for (const rel of probe.callers)
					expect(read(rel)).toContain(`${probe.symbol}(`);
			}
		},
	);

	// A declared defect stops the lane before the large phase, so such a row has
	// no large project to write. An intermittent one that concludes runs it.
	it.each(
		CASCADE_FIXTURES.filter((f) => !f.expectDefect || f.large).map(
			(f) => [f.lang, f] as const,
		),
	)(
		"%s: writes a large project whose importers all use the exporter",
		(_lang, f) => {
			// Recurrence: #6627, two short importers check so fast that a request
			// cut after 24 ms still got its answer.
			const { files, neighbours } = largeProjectFiles(f);
			expect(neighbours.length).toBeGreaterThanOrEqual(6);
			for (const rel of neighbours)
				expect(files[rel]).toContain(`${f.symbol}(`);
			expect(
				neighbours.filter((rel) => files[rel].split("\n").length >= 500).length,
			).toBeGreaterThanOrEqual(3);
			expect(new Set(neighbours).size).toBe(neighbours.length);
		},
	);

	it("sets each step's pass floor so that a night of declared defects alone reds", () => {
		// Recurrence: #6707 round 1, declared-defect rows count as work done, so
		// the old --min-pass=3 let a night with no working server read green.
		// #6729 round 1: with a fourth row, a floor of 2 read green on a night
		// where one server worked beside the declared one.
		// #6706: step two now has four rows and no declared defect; the absolute 3
		// keeps its floor, so two servers missing on one night red it.
		const workflow = fs.readFileSync(
			path.join(REPO_ROOT, ".github/workflows/tool-smoke.yml"),
			"utf8",
		);
		for (const step of [1, 2]) {
			const rows = CASCADE_FIXTURES.filter((f) => (f.step ?? 1) === step);
			const floor = Number(
				new RegExp(`--cascade-step=${step} [^\\n]*--min-pass=(\\d+)`).exec(
					workflow,
				)?.[1],
			);
			const declared = rows
				.filter((f) => f.expectDefect)
				.map((f) => ({ state: "known-defect" as const, lang: f.lang }));
			expect(floor).toBe(Math.max(rows.length - 2, declared.length + 2, 3));
			expect(passFloorBreach(declared, floor)).not.toBeNull();
		}
	});

	it("lists every fixture's language in the cascade graph unless it declares the skip", () => {
		// Recurrence: tool-smoke run 41027095385, jdtls answered every warm touch
		// and the cascade still returned skipReason=non_code for java, because
		// CASCADE_GRAPH_KINDS had no java: thirty attempts, no importer asked. A
		// fixture for a language the cascade skips can only measure the skip, so it
		// declares that skip; java joined the set with #5040 and declares nothing,
		// and a declaration for a language the cascade models would excuse nothing
		// and hide the next regression (re-declaring java's reds this test).
		const graphKind: Record<string, string> = {
			typescript7: "jsts",
			rust: "rust",
			go: "go",
			python: "python",
			java: "java",
			typescript: "jsts",
			csharp: "csharp",
			svelte: "jsts",
			vue: "jsts",
		};
		for (const f of CASCADE_FIXTURES) {
			const kind = graphKind[f.lang];
			expect(kind, `a graph kind for ${f.lang}`).toBeTruthy();
			expect(
				CASCADE_GRAPH_KINDS.has(kind),
				`${f.lang} (${kind}) is a cascade graph kind exactly when it declares no non_code skip`,
			).toBe(f.expectDefect?.skipReason !== "non_code");
		}
	});

	it("gives the rename phase a stale specifier every importer spells and a target that is not there yet", () => {
		const withRename = CASCADE_FIXTURES.filter((f) => f.rename);
		expect(withRename.map((f) => f.lang)).toEqual(["typescript7"]);
		for (const f of withRename) {
			const rename = f.rename as NonNullable<CascadeFixture["rename"]>;
			expect(fs.existsSync(path.join(REPO_ROOT, f.dir, rename.to))).toBe(false);
			for (const rel of f.neighbours)
				expect(
					fs.readFileSync(path.join(REPO_ROOT, f.dir, rel), "utf8"),
				).toContain(rename.staleSpecifier);
			expect(() => new RegExp(rename.expectFindings)).not.toThrow();
		}
	});
});

describe("classifyRenameImporter (#1712, #1677)", () => {
	const rename = {
		to: "src/renamed.ts",
		staleSpecifier: '"./a"',
		expectFindings: "Cannot find module",
	};
	const stale = 'import { foo } from "./a";\n';
	const rewritten = 'import { foo } from "./renamed";\n';
	const missing =
		"Cannot find module './a' or its corresponding type declarations.";

	it.each([
		["no answer", stale, undefined, "unconfirmed"],
		[
			"a stale importer reporting the missing module",
			stale,
			[missing],
			"concluded",
		],
		["a stale importer the server calls clean", stale, [], "stale-clean"],
		[
			"a stale importer with an unrelated finding",
			stale,
			["x is unused"],
			"wrong-finding",
		],
		["a rewritten importer that is clean", rewritten, [], "concluded"],
		[
			"a rewritten importer still in error",
			rewritten,
			[missing],
			"wrong-finding",
		],
	])("reads %s as %s", (_name, content, messages, verdict) => {
		// Recurrence: the stale importer (#4485's quiet form) after a file move: a
		// server that never learned of the rename leaves the importer clean while
		// its import names a module that is gone.
		expect(classifyRenameImporter(rename, { content, messages })).toBe(verdict);
	});
});

describe("runLspCascade (#1712)", () => {
	const dirs: string[] = [];
	const savedHome = process.env.PI_LENS_HOME;
	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0))
			fs.rmSync(dir, { recursive: true, force: true });
		if (savedHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = savedHome;
	});

	/** A workspace holding the real fixture files, as bootstrap would leave it. */
	function workspaceFor(f: CascadeFixture) {
		const workspace = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cascade-lane-"),
		);
		dirs.push(workspace);
		fs.cpSync(path.join(REPO_ROOT, f.dir), workspace, { recursive: true });
		return workspace;
	}

	const typescriptManifest = (workspace: string) =>
		path.join(workspace, "node_modules/typescript/package.json");

	async function runLane(opts: {
		fixture?: Partial<CascadeFixture>;
		setup?: "inherit" | string[];
		cascadeStep?: number;
		census?: string;
		answers?: boolean;
		launchVariant?: string;
		minPass?: number;
		/** How the server double behaves once the exporter is moved (#1677). */
		afterRename?: "reports-missing" | "rewrites-importers" | "stays-clean";
		renameThrows?: string;
		renameResult?: Record<string, unknown>;
		/** Importers still report an error after the exporter is restored. */
		neverClean?: boolean;
		/** Importers report an error until this much (fake) time has passed. */
		cleanAfterMs?: number;
		run: (workspace: string, attempt: number) => CascadeRunLike;
		/** cascade.log as the lane reads it, after the last attempt. */
		cascadeLog?: (workspace: string, ranAt: number) => string;
		/** The large project's phase (#6627): its latency rows, per cascade. */
		large?: {
			/** The mode the server reports; the fixture expects "pull". */
			mode: "pull" | "push-only";
			rows?: (workspace: string) => unknown[];
		};
	}) {
		const base = CASCADE_FIXTURES[0];
		const fixture = {
			...base,
			// The runner overlays this fixture on LSP_FIXTURES. Only the setup
			// witness needs its real TypeScript install for the doubled server.
			...(opts.setup !== "inherit" && { setup: opts.setup }),
			...(!opts.large && { large: undefined }),
			// The deadline is below one retry interval: one attempt, no sleeping.
			conclusiveDeadlineMs: 10,
			warmDeadlineMs: 10,
			serverHint: "probe-server",
			...opts.fixture,
		};
		const home = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cascade-home-"),
		);
		dirs.push(home);
		process.env.PI_LENS_HOME = home;
		if (opts.census)
			fs.writeFileSync(
				path.join(home, "lsp-handshake-census.json"),
				JSON.stringify({ [fixture.lang]: { state: opts.census } }),
			);
		const timesOut = path.join(home, "times.json");
		const workspace = workspaceFor(fixture);
		let attempt = 0;
		const output: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...a) =>
			output.push(a.join(" ")),
		);
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		// The language server is the process boundary, so it is the one thing
		// doubled: it answers a clean file as clean, and once the exporter has
		// moved it answers an importer the way `afterRename` says.
		let moved = false;
		const startedAt = Date.now();
		// Resolved, not suffix-matched: `path.join` spells a Windows path with
		// backslashes, and `endsWith("src/b.ts")` then matches no importer.
		const isImporter = (file: string) =>
			(fixture.neighbours ?? []).some(
				(rel) => path.resolve(file) === path.resolve(workspace, rel),
			);
		const touchFile = vi.fn(async (file: string, content: string) => {
			if (opts.answers === false) return undefined;
			const missing = {
				message:
					"Cannot find module './a' or its corresponding type declarations.",
			};
			if (opts.neverClean && isImporter(file)) return { diags: [missing] };
			if (
				opts.cleanAfterMs !== undefined &&
				!moved &&
				isImporter(file) &&
				Date.now() - startedAt < opts.cleanAfterMs
			)
				return { diags: [missing] };
			const stale =
				moved &&
				isImporter(file) &&
				content.includes('"./a"') &&
				opts.afterRename !== "stays-clean";
			return { diags: stale ? [missing] : [] };
		});
		const renameFile = vi.fn(async (from: string, to: string) => {
			if (opts.renameThrows) throw new Error(opts.renameThrows);
			fs.renameSync(from, to);
			moved = true;
			if (opts.afterRename === "rewrites-importers")
				for (const rel of fixture.neighbours ?? [])
					fs.writeFileSync(
						path.join(workspace, rel),
						fs
							.readFileSync(path.join(workspace, rel), "utf8")
							.replace('"./a"', '"./renamed"'),
					);
			return {
				applied: true,
				willRenameFailures: [],
				didRenameFailures: [],
				...opts.renameResult,
			};
		});
		let ranAt = 0;
		const deps = {
			readCascadeLog: async () => opts.cascadeLog?.(workspace, ranAt) ?? "",
			driveEdit: editDriverDouble(
				() => makeLspServiceDouble({ touchFile }),
				() => opts.large?.rows?.(workspace) ?? [],
			),
			fixtures: [fixture],
			touchFile,
			renameFile,
			getLSPService: () =>
				makeLspServiceDouble({
					touchFile,
					renameFile,
					getCapabilitySnapshots: vi.fn(async () => [
						{
							launchVariant: opts.launchVariant ?? "native-ts7",
							workspaceDiagnosticsSupport: { mode: opts.large?.mode },
						},
						// A helper server publishes beside every language server.
						{
							serverId: "typos",
							workspaceDiagnosticsSupport: { mode: "push-only" },
						},
					]),
					shutdown: vi.fn(async () => undefined),
				}),
			computeCascadeForFile: vi.fn(async () => {
				ranAt = Date.now();
				return opts.run(workspace, ++attempt);
			}),
			initLSPConfig: vi.fn(async () => undefined),
			ensureTool: vi.fn(async () => "/mock/tool"),
			getInstallAttempt: vi.fn(),
			adoptProjectTrustFromContext: vi.fn(),
			bootstrapFixtureWorkspace: vi.fn(async () => ({
				workspace,
				absFile: path.join(workspace, fixture.file),
				cleanup: vi.fn(),
			})),
		};
		const failures = await runLspCascade({
			langs: [fixture.lang],
			install: false,
			verbose: false,
			timesOut,
			minPass: opts.minPass ?? null,
			cascadeStep: opts.cascadeStep ?? null,
			deps,
		});
		const times = fs.existsSync(timesOut)
			? JSON.parse(fs.readFileSync(timesOut, "utf8"))
			: undefined;
		return { failures, times, output: output.join("\n"), deps, workspace };
	}

	const concludes = (workspace: string) =>
		liveRun({
			observedNeighborPaths: [
				path.join(workspace, "src/b.ts"),
				path.join(workspace, "src/c.ts"),
			],
		});

	it.each([
		[1, 1],
		[2, 0],
	])(
		"runs under --cascade-step=%i the rows of that step alone",
		async (cascadeStep, ran) => {
			// Recurrence: #6706, a step that ran every row would blow its time cap.
			const { failures, deps } = await runLane({
				census: "pass",
				run: concludes,
				cascadeStep,
			});
			expect(deps.computeCascadeForFile).toHaveBeenCalledTimes(ran);
			expect(failures).toBe(ran === 1 ? 0 : 1);
		},
	);

	it("passes and records the time when both importers conclude", async () => {
		const { failures, times, output, deps, workspace } = await runLane({
			census: "pass",
			setup: "inherit",
			run: concludes,
		});
		expect(failures).toBe(0);
		const manifest = fs.readFileSync(typescriptManifest(workspace), "utf8");
		expect(JSON.parse(manifest).version).toMatch(/^7\./);
		expect(output).toContain("✓  typescript7");
		// The edit reached disk before the cascade asked.
		expect(deps.computeCascadeForFile).toHaveBeenCalledOnce();
		expect(times.rows[0]).toMatchObject({
			lang: "typescript7",
			state: "pass",
			choice: "right",
			attempts: 1,
			timeToConclusiveMs: expect.any(Number),
			neighbours: { "src/b.ts": "findings", "src/c.ts": "findings" },
		});
		expect(times.schema).toBe(1);
	});

	it("reds when a server that handshook never concludes an importer", async () => {
		// Recurrence: #1712, the quiet shape: a cascade that never concludes
		// every night while the handshake layer stays green.
		const { failures, times, output } = await runLane({
			census: "pass",
			run: (workspace) =>
				liveRun({
					observedNeighborPaths: [path.join(workspace, "src/b.ts")],
					unconfirmed: {
						servers: [{ paths: [path.join(workspace, "src/c.ts")] }],
					},
				}),
		});
		expect(failures).toBeGreaterThan(0);
		expect(output).toContain("✗  typescript7");
		expect(output).toContain("src/c.ts unconfirmed");
		expect(times.rows[0]).toMatchObject({
			state: "fail",
			timeToConclusiveMs: null,
		});
	});

	it("reds an importer that concluded clean after the export broke", async () => {
		const { failures, output } = await runLane({
			census: "pass",
			run: (workspace) => ({
				...concludes(workspace),
				result: { formatted: "" },
			}),
		});
		expect(failures).toBeGreaterThan(0);
		expect(output).toContain("concluded without a");
	});

	const declaredDefect = {
		expectDefect: {
			skipReason: "non_code",
			reason: "the cascade skips the language",
		},
	};

	it.each([
		["every importer's post-edit answer was discarded", 2, "\u2248"],
		["nothing was discarded", 0, "\u2717"],
		["the discarded answers predate the edit", 2, "\u2717", -60_000],
	])(
		"judges the intermittent defect from cascade.log: %s",
		async (_, rows, mark, shift = 0) => {
			const { output } = await runLane({
				census: "pass",
				fixture: {
					expectDefect: {
						skipReason: "indeterminate",
						reason: "#6500",
						intermittent: true,
					},
				},
				run: () => ({ skipReason: "indeterminate" }),
				cascadeLog: (workspace, ranAt) =>
					["src/b.ts", "src/c.ts"]
						.slice(0, rows)
						.map((rel) =>
							JSON.stringify({
								phase: "neighbor_touch",
								neighborFile: path.join(workspace, rel),
								metadata: {
									preEditAnswer: true,
									answerPublishedAt: ranAt + shift,
									cascadeStart: ranAt + 1,
								},
							}),
						)
						.join("\n"),
			});
			expect(output).toContain(`${mark}  typescript7`);
		},
	);

	it("turns a declared defect's own outcome into a known-defect row with its cause and no time", async () => {
		// Recurrence: #1712 review M2, jdtls. The excuse ends at a row of its own
		// (not `skip`, the word for unavailable, which the durable table would
		// then share): it counts toward no failure and carries the cause in the
		// artifact, and no time-to-conclusive it never had.
		const { failures, output, times } = await runLane({
			census: "pass",
			fixture: declaredDefect,
			run: () => ({ skipReason: "non_code" }),
		});
		expect(failures).toBe(0);
		expect(output).toContain("≈  typescript7");
		expect(output).toContain("known defect (the cascade skips the language)");
		expect(output).toContain("1 known-defect (declared, not a pass)");
		expect(times.rows[0]).toMatchObject({
			state: "known-defect",
			detail: expect.stringContaining("the cascade skips the language"),
			timeToConclusiveMs: null,
		});
	});

	it("reds a declared-defect fixture whose run is a different defect than the one named", async () => {
		// Recurrence: #1712 review M1, through the production runner: the same run
		// without the declaration exited 3, with it exited 0.
		const withDeclaration = await runLane({
			census: "pass",
			fixture: declaredDefect,
			run: (workspace) => ({
				...concludes(workspace),
				result: { formatted: "" },
			}),
		});
		const without = await runLane({
			census: "pass",
			run: (workspace) => ({
				...concludes(workspace),
				result: { formatted: "" },
			}),
		});
		expect(without.failures).toBeGreaterThan(0);
		expect(withDeclaration.failures).toBe(without.failures);
		expect(withDeclaration.output).toContain("✗  typescript7");
		expect(withDeclaration.times.rows[0].state).toBe("fail");
	});

	it("reports a failed setup before touching the server", async () => {
		const { failures, times, output, deps } = await runLane({
			census: "pass",
			setup: [process.execPath, "missing-setup.cjs"],
			run: concludes,
		});
		expect(failures).toBe(1);
		expect(times.rows[0].state).toBe("setup-failed");
		expect(output).toContain("missing-setup.cjs");
		expect(deps.touchFile).not.toHaveBeenCalled();
		expect(deps.computeCascadeForFile).not.toHaveBeenCalled();
	});

	it("reds a server that handshook and answered nothing here", async () => {
		const { failures, output, deps } = await runLane({
			census: "pass",
			answers: false,
			run: concludes,
		});
		expect(failures).toBeGreaterThan(0);
		expect(output).toContain("never answered a touch");
		expect(deps.computeCascadeForFile).not.toHaveBeenCalled();
	});

	it("warns for a server whose handshake never passed", async () => {
		const { output, deps } = await runLane({
			census: "skip",
			answers: false,
			run: concludes,
		});
		expect(output).toContain("⚠  typescript7");
		// Recurrence: a missing server made the lane wait out its whole warm-up
		// deadline (4.5 minutes for two absent servers, measured 2026-10-30).
		expect(deps.touchFile).not.toHaveBeenCalled();
		expect(deps.computeCascadeForFile).not.toHaveBeenCalled();
	});

	it("takes a provisioned server's availability from its env var, not the census", async () => {
		// Recurrence: #1712/#3400, jdtls has no managed installer, so the nightly's
		// handshake step never starts it and its census row says skip every night.
		// A lane that read that row would skip java forever; one that ignored an
		// unset variable would red a developer's machine.
		const fixture = { provisionedBy: "PI_LENS_TEST_PROVISIONED_SERVER" };
		const savedVar = process.env[fixture.provisionedBy];
		try {
			delete process.env[fixture.provisionedBy];
			const missing = await runLane({
				census: "skip",
				fixture,
				answers: false,
				run: concludes,
			});
			expect(missing.output).toContain("⚠  typescript7");
			expect(missing.deps.touchFile).not.toHaveBeenCalled();

			process.env[fixture.provisionedBy] = "/opt/server/bin/server";
			const present = await runLane({
				census: "skip",
				fixture,
				answers: false,
				run: concludes,
			});
			expect(present.failures).toBeGreaterThan(0);
			expect(present.output).toContain("never answered a touch");
			expect(present.deps.touchFile).toHaveBeenCalled();
		} finally {
			if (savedVar === undefined) delete process.env[fixture.provisionedBy];
			else process.env[fixture.provisionedBy] = savedVar;
		}
	});

	it("asks the cascade again after a first unconfirmed answer and passes when the retry concludes", async () => {
		// Recurrence: #5021 review F3. rust-analyzer's first cascade call returns
		// in 62 ms and its neighbours conclude at 2887 ms (the committed table), so
		// a lane collapsed to one attempt reds most rust nights. Only setTimeout
		// is faked: the retry sleep resolves when the test advances it, and the
		// deadline clock stays real and far away.
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		try {
			const lane = runLane({
				census: "pass",
				fixture: { conclusiveDeadlineMs: 60_000, warmDeadlineMs: 60_000 },
				run: (workspace, attempt) =>
					attempt === 1
						? liveRun({
								observedNeighborPaths: [path.join(workspace, "src/b.ts")],
								unconfirmed: {
									servers: [{ paths: [path.join(workspace, "src/c.ts")] }],
								},
							})
						: concludes(workspace),
			});
			let settled = false;
			void lane.finally(() => {
				settled = true;
			});
			while (!settled)
				await vi.advanceTimersByTimeAsync(CASCADE_RETRY_INTERVAL_MS);
			const { failures, times, deps } = await lane;
			expect(failures).toBe(0);
			expect(deps.computeCascadeForFile).toHaveBeenCalledTimes(2);
			expect(times.rows[0]).toMatchObject({
				state: "pass",
				attempts: 2,
				timeToConclusiveMs: expect.any(Number),
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("reds a lane that passed fewer servers than its floor and holds one that met it", async () => {
		// Recurrence: #5021 review F2. A floor equal to the fixture population
		// reds one unavailable server as "installs nothing"; a floor of zero lets
		// an all-unavailable night read green. One passing server against a floor
		// of two is red, against a floor of one it is not.
		const breached = await runLane({
			census: "pass",
			minPass: 2,
			run: concludes,
		});
		// The row itself passed; the one failure is the floor breach.
		expect(breached.output).toContain("✓  typescript7");
		expect(breached.failures).toBe(1);
		const held = await runLane({ census: "pass", minPass: 1, run: concludes });
		expect(held.failures).toBe(0);
	});

	it("counts a known-defect row toward the floor and an unavailable one not", () => {
		// Recurrence: #1712. The declared java row counted toward `--min-pass=3`
		// before it had a state of its own (one unavailable server stays a
		// warning); a `skip` is unavailable and proves nothing.
		const row = (state: "pass" | "skip" | "known-defect") => ({
			lang: state,
			runner: "r",
			state,
			detail: "",
			diags: 0,
		});
		expect(passFloorBreach([row("pass"), row("known-defect")], 2)).toBeNull();
		expect(passFloorBreach([row("pass"), row("skip")], 2)).toContain(
			"1 runner(s) passed, at least 2 required (1 unavailable)",
		);
	});

	it("reds a silent fallback to the classic server", async () => {
		// Recurrence: #530, native and classic TypeScript share one server id, so
		// a cascade that concluded through the wrong server proves nothing about
		// typescript-go.
		const { failures, output, deps } = await runLane({
			census: "pass",
			launchVariant: "classic",
			run: concludes,
		});
		expect(failures).toBeGreaterThan(0);
		expect(output).toContain("silent fallback");
		expect(deps.computeCascadeForFile).not.toHaveBeenCalled();
	});

	it("reds a fixture whose edit no longer applies", async () => {
		const { failures, output, deps } = await runLane({
			census: "pass",
			fixture: { edit: { from: "no such text", to: "x" } },
			run: concludes,
		});
		expect(failures).toBeGreaterThan(0);
		expect(output).toContain("fixture drift");
		expect(deps.computeCascadeForFile).not.toHaveBeenCalled();
	});

	it("reds a probe whose edit no longer applies, before any cascade runs", async () => {
		// Recurrence: #6897 F1. A probe whose edit had drifted was cascaded on the
		// unchanged file, and the real TypeScript row read known-defect and passed.
		const { failures, output, deps } = await runLane({
			census: "pass",
			fixture: {
				probes: [
					{
						file: "src/own.ts",
						symbol: "lonely",
						edit: { from: "no such text", to: "x" },
						expect: "chosen",
						callers: ["src/b.ts"],
					},
				],
			},
			run: concludes,
		});
		expect(failures).toBeGreaterThan(0);
		expect(output).toContain(
			"fixture drift: 'no such text' not found in src/own.ts",
		);
		expect(deps.computeCascadeForFile).not.toHaveBeenCalled();
	});

	it("cascades a probe once, on the bytes its edit produced", async () => {
		// Recurrence: #6897 r2. A probe loop that lost the edited text it cascades
		// failed the real TypeScript row with "cascade error: edited is not
		// defined", and no runner test reached a probe cascade to red it.
		const { output, deps } = await runLane({
			census: "pass",
			fixture: {
				probes: [
					{
						file: "src/own.ts",
						symbol: "foo",
						edit: { from: "(x: number): number", to: "(x: string): number" },
						expect: "chosen",
						callers: ["src/b.ts"],
					},
				],
			},
			run: concludes,
		});
		expect(output).not.toContain("cascade error");
		expect(deps.computeCascadeForFile).toHaveBeenCalledWith(
			expect.stringContaining("own.ts"),
			expect.any(String),
			expect.objectContaining({
				fileContent: expect.stringContaining("(x: string): number"),
			}),
		);
	});

	describe("rename phase (#1677)", () => {
		it("moves the restored exporter through renameFile and records the importers' conclusion", async () => {
			const { failures, times, output, deps, workspace } = await runLane({
				census: "pass",
				run: concludes,
			});
			expect(failures).toBe(0);
			expect(deps.renameFile).toHaveBeenCalledWith(
				path.join(workspace, "src/a.ts"),
				path.join(workspace, "src/renamed.ts"),
				{ cwd: workspace, apply: true },
			);
			// The exporter was restored first: the move is of the original file.
			expect(
				fs.readFileSync(path.join(workspace, "src/renamed.ts"), "utf8"),
			).toBe("export function foo(x: number): number {\n\treturn x;\n}\n");
			expect(output).toContain("rename: importers concluded");
			expect(times.rows[0].rename).toMatchObject({
				state: "concluded",
				renameMs: expect.any(Number),
				timeToConclusiveMs: expect.any(Number),
				importersRewritten: 0,
				importers: { "src/b.ts": "concluded", "src/c.ts": "concluded" },
			});
		});

		it("passes importers the server's own edit rewrote when they are clean, and counts them", async () => {
			const { failures, times } = await runLane({
				census: "pass",
				afterRename: "rewrites-importers",
				run: concludes,
			});
			expect(failures).toBe(0);
			expect(times.rows[0].rename).toMatchObject({
				state: "concluded",
				importersRewritten: 2,
			});
		});

		it("reds importers a server calls clean while they still import the moved module", async () => {
			// Recurrence: the stale importer (#4485's quiet form) after a file move,
			// the #1677 path's silent failure: the notify was sent and the server
			// never learned of the move.
			const { failures, times, output } = await runLane({
				census: "pass",
				afterRename: "stays-clean",
				run: concludes,
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toContain("stale-clean");
			expect(times.rows[0].rename).toMatchObject({
				state: "unconcluded",
				timeToConclusiveMs: null,
			});
		});

		it("reds a rename the service refuses, naming the cause", async () => {
			const { failures, output } = await runLane({
				census: "pass",
				renameThrows:
					"workspace/didClose failed; rename aborted: typescript (timedOut)",
				run: concludes,
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toContain("renameFile threw: workspace/didClose failed");
		});

		it("reds a rename whose notify failed, even though renameFile returned", async () => {
			// Recurrence: #1621/#1677, a didRenameFiles notify that timed out is
			// recorded in the result, not thrown: a lane that read only the throw
			// would call a wedged notify a pass.
			const { failures, output } = await runLane({
				census: "pass",
				renameResult: {
					didRenameFailures: [
						{
							serverId: "typescript",
							error: "Timeout after 1500ms",
							disposition: "timedOut",
						},
					],
				},
				run: concludes,
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toContain(
				"didRename typescript (timedOut): Timeout after 1500ms",
			);
		});

		it("reds, without renaming, when the importers never return to clean", async () => {
			const { failures, output, deps } = await runLane({
				census: "pass",
				neverClean: true,
				run: concludes,
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toContain("did not return to clean");
			expect(deps.renameFile).not.toHaveBeenCalled();
		});

		it("spends no more than the lane's rename deadlines beyond the edit cascade", async () => {
			// Recurrence: #3123 (a lane hang costing the step cap), through the
			// rename phase: tests/config/lsp-cascade-lane.test.ts bounds the lane
			// by CASCADE_RENAME_EXTRA_DEADLINES; a third wait in the phase would
			// spend more than the bound counts. The importers return to clean just
			// before the baseline deadline, then never conclude after the move, so
			// both waits run nearly their whole deadline (fake clock).
			const deadlineMs = 20_000;
			const stepMs = 500;
			vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
			try {
				const lane = runLane({
					census: "pass",
					fixture: { conclusiveDeadlineMs: deadlineMs, warmDeadlineMs: 60_000 },
					cleanAfterMs: deadlineMs - 3_000,
					afterRename: "stays-clean",
					run: concludes,
				});
				let settled = false;
				void lane.finally(() => {
					settled = true;
				});
				// The fake clock is advanced in whole steps, so the steps taken are the
				// virtual time spent (a counter, not a read of the clock).
				let steps = 0;
				while (!settled) {
					await vi.advanceTimersByTimeAsync(stepMs);
					steps += 1;
				}
				const { times } = await lane;
				expect(times.rows[0].rename.state).toBe("unconcluded");
				expect(steps * stepMs).toBeGreaterThan(
					(CASCADE_RENAME_EXTRA_DEADLINES - 0.5) * deadlineMs,
				);
				expect(steps * stepMs).toBeLessThanOrEqual(
					CASCADE_RENAME_EXTRA_DEADLINES * deadlineMs + 2_000,
				);
			} finally {
				vi.useRealTimers();
			}
		});

		it("does not rename after an edit cascade that did not conclude", async () => {
			const { deps } = await runLane({
				census: "pass",
				run: (workspace) =>
					liveRun({
						observedNeighborPaths: [path.join(workspace, "src/b.ts")],
						unconfirmed: {
							servers: [{ paths: [path.join(workspace, "src/c.ts")] }],
						},
					}),
			});
			expect(deps.renameFile).not.toHaveBeenCalled();
		});
	});

	describe("large project (#6627)", () => {
		const large = (n: number) => `src/large${n}.ts`;
		const importers = [
			"src/b.ts",
			"src/c.ts",
			...[1, 2, 3, 4, 5, 6, 7, 8].map(large),
		];
		/** Every importer answers for the exporter's bytes on disk. */
		const answers = (workspace: string, silent: string[] = []) => {
			const broken = fs
				.readFileSync(path.join(workspace, "src/a.ts"), "utf8")
				.includes("x: string");
			return liveRun({
				observedNeighborPaths: importers
					.filter((rel) => !silent.includes(rel))
					.map((rel) => path.join(workspace, rel)),
				result: {
					formatted: broken
						? importers
								.map((rel) => block(rel, "'number' is not assignable to x"))
								.join("")
						: "",
				},
			});
		};
		const pushFixture = {
			...CASCADE_FIXTURES.find((f) => f.lang === "typescript7")!.large!,
			mode: "push-only" as const,
		};
		/** The phase paces its edits, so it runs on a fake clock. */
		async function runLarge(opts: Parameters<typeof runLane>[0]) {
			vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
			try {
				const lane = runLane({
					census: "pass",
					fixture: { rename: undefined },
					...opts,
				});
				let settled = false;
				void lane.finally(() => {
					settled = true;
				});
				while (!settled) await vi.advanceTimersByTimeAsync(100);
				return await lane;
			} finally {
				vi.useRealTimers();
			}
		}
		/** The row each importer's touch in a cascade leaves. */
		const touchRows = (workspace: string) =>
			importers.map((rel) => ({
				ts: "2026-12-24T19:27:54.000Z",
				phase: "lsp_touch_file",
				filePath: path.join(workspace, rel),
				durationMs: 20,
				metadata: { source: "cascade" },
			}));
		const lostWait = (workspace: string) => [
			...touchRows(workspace),
			{
				ts: "2026-12-24T19:27:54.000Z",
				phase: "lsp_diagnostics_timeout",
				filePath: path.join(workspace, large(3)),
				durationMs: 1000,
			},
		];

		it("breaks and repairs the exporter in turn and passes when each first cascade answers", async () => {
			const seen: boolean[] = [];
			const { failures, output, times, workspace } = await runLarge({
				large: { mode: "pull", rows: touchRows },
				run: (ws) => {
					const run = answers(ws);
					seen.push(run.result?.formatted !== "");
					return run;
				},
			});
			expect(output).toContain("9 edits concluded on the first cascade");
			expect(output).toContain("waits without a request: 0");
			expect(failures).toBe(0);
			// The small project's edit, then break and fix in turn.
			expect(seen).toEqual([
				true,
				false,
				true,
				false,
				true,
				false,
				true,
				false,
				true,
				false,
			]);
			expect(times.rows[0].large).toMatchObject({
				state: "concluded",
				waitsWithoutRequest: 0,
			});
			expect(
				fs.readFileSync(path.join(workspace, large(1)), "utf8").split("\n")
					.length,
			).toBeGreaterThan(500);
		});

		it("reds an importer the first cascade left open, and asks no second time", async () => {
			// Recurrence: #6627, seven importers got no answer after an edit while
			// this lane, which asked again until it had one, stayed green.
			let runs = 0;
			const { failures, output } = await runLarge({
				large: { mode: "pull", rows: touchRows },
				run: (ws, attempt) => {
					runs = attempt;
					return answers(ws, attempt === 4 ? [large(3)] : []);
				},
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toMatch(
				/edit 3 \(fix, [^)]*\): src\/large3\.ts unconfirmed/,
			);
			expect(runs).toBe(10);
		});

		it("reds a wait with no request behind it although every cascade concluded", async () => {
			// Recurrence: #6627, 21:28:26: the request was skipped, the wait ran.
			const { failures, output } = await runLarge({
				large: { mode: "pull", rows: lostWait },
				run: (ws) => answers(ws),
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toContain("waited without a request for large3.ts");
			expect(output).toContain("waits without a request: 9");
		});

		/** The cascade.log row of a passive snapshot the cascade used. */
		const snapshotRow = (
			file: string,
			over: Record<string, unknown> = {},
			ts = new Date().toISOString(),
		) =>
			JSON.stringify({
				ts,
				phase: "neighbor_snapshot",
				filePath: "src/a.ts",
				neighborFile: file,
				diagnosticCount: 0,
				autoPropagate: true,
				snapshotMissing: false,
				snapshotAgeSec: 0,
				...over,
			});
		/** Every importer but `large3` is touched; the rows are of the step. */
		const touchedButOne = (workspace: string) =>
			touchRows(workspace).filter((row) => !row.filePath.endsWith("large3.ts"));

		it("counts an importer the cascade read from a fresh snapshot, with no touch", async () => {
			// Recurrence: #6704, the nightly's Vue large row went red on three
			// importers answered from the passive snapshot, which logs no
			// `lsp_touch_file` row.
			const { failures, output, times } = await runLarge({
				large: { mode: "pull", rows: touchedButOne },
				run: (ws) => answers(ws),
				cascadeLog: (ws, ranAt) =>
					snapshotRow(
						path.join(ws, large(3)),
						{},
						new Date(ranAt).toISOString(),
					),
			});
			expect(failures).toBe(0);
			expect(output).toContain("importers answered from a fresh snapshot: 9");
			expect(times.rows[0].large).toMatchObject({ state: "concluded" });
		});

		it.each<[string, (ws: string, ranAt: number) => string]>([
			[
				"is of an earlier step",
				(ws, ranAt) =>
					snapshotRow(
						path.join(ws, large(3)),
						{},
						new Date(ranAt - 1).toISOString(),
					),
			],
			[
				"is of another file",
				(ws, ranAt) =>
					snapshotRow(
						path.join(ws, "other", "large3.ts"),
						{},
						new Date(ranAt).toISOString(),
					),
			],
			[
				"is cold",
				(ws, ranAt) =>
					snapshotRow(
						path.join(ws, large(3)),
						{ coldSnapshot: true },
						new Date(ranAt).toISOString(),
					),
			],
			[
				"missed the snapshot",
				(ws, ranAt) =>
					snapshotRow(
						path.join(ws, large(3)),
						{ snapshotMissing: true },
						new Date(ranAt).toISOString(),
					),
			],
			[
				"is the reverse-dependency cache's",
				(_ws, ranAt) =>
					snapshotRow(
						"[reverse-deps-cache]",
						{
							autoPropagate: false,
							snapshotMissing: undefined,
							metadata: { reverseDepsCache: true },
						},
						new Date(ranAt).toISOString(),
					),
			],
			[
				"is from a server that does not publish on its own",
				(ws, ranAt) =>
					snapshotRow(
						path.join(ws, large(3)),
						{ autoPropagate: false },
						new Date(ranAt).toISOString(),
					),
			],
			[
				"is of another phase",
				(ws, ranAt) =>
					snapshotRow(
						path.join(ws, large(3)),
						{ phase: "neighbor_touch" },
						new Date(ranAt).toISOString(),
					),
			],
			["is unreadable", () => "not json"],
		])("reds an untouched importer whose row %s", async (_name, cascadeLog) => {
			const { failures, output } = await runLarge({
				large: { mode: "pull", rows: touchedButOne },
				run: (ws) => answers(ws),
				cascadeLog,
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toContain("no complete latency row for large3.ts");
		});

		it("reds a wrong snapshot answer although the row covers the importer", async () => {
			// The verdict check is not the latency-row check: a snapshot that shows
			// no finding after a break is still wrong.
			const { failures, output } = await runLarge({
				large: { mode: "pull", rows: touchedButOne },
				run: (ws) => {
					const run = answers(ws);
					return {
						...run,
						result: {
							formatted: (run.result?.formatted ?? "").replace(
								block(large(3), "'number' is not assignable to x"),
								"",
							),
						},
					};
				},
				cascadeLog: (ws, ranAt) =>
					snapshotRow(
						path.join(ws, large(3)),
						{},
						new Date(ranAt).toISOString(),
					),
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toMatch(/edit 2 \(break,[^)]*\): src\/large3\.ts/);
			expect(output).not.toContain("no complete latency row");
		});

		it("reads a wait that its own request filled as answered for, and a short request as cut", () => {
			// Recurrence: #6627, 21:28:24: a 24 ms request that could not be answered.
			const at = (ms: number) =>
				new Date(Date.parse("2026-12-24T19:28:24Z") + ms).toISOString();
			const pull = (durationMs: number, effectiveBudgetMs: number) => ({
				ts: at(durationMs),
				phase: "lsp_pull_diagnostic_timeout",
				filePath: "a.ts",
				durationMs,
				metadata: { effectiveBudgetMs },
			});
			const wait = {
				ts: at(1010),
				phase: "lsp_diagnostics_timeout",
				filePath: "a.ts",
				durationMs: 1010,
			};
			expect(requestsBehindWaits([pull(1000, 1000), wait], [])).toEqual({
				unlogged: [],
				snapshot: [],
				waits: [],
				cut: [],
			});
			expect(requestsBehindWaits([pull(24, 24), wait], [])).toEqual({
				unlogged: [],
				snapshot: [],
				waits: ["a.ts"],
				cut: ["a.ts"],
			});
			const judged = judgeLargeEdits(
				[
					{
						edit: "fix",
						startedMs: 976,
						cascadeMs: 100,
						state: "conclusive",
						detail: "",
						...requestsBehindWaits([pull(24, 24)], []),
					},
				],
				{ expected: "pull", modes: ["pull"] },
			);
			expect(judged.state).toBe("failed");
			expect(judged.detail).toContain("request cut short for a.ts");
		});

		// Recurrence: #6631 review. The times of all requests were added up, so
		// requests that overlap, or began before the wait, covered time they
		// did not fill.
		it.each([
			[
				"overlap",
				2000,
				[
					[0, 1000],
					[100, 1100],
				],
			],
			["began before the wait", 1010, [[-900, 100]]],
		] as const)(
			"counts the time no request covers when requests %s",
			(_name, waitMs, pulls) => {
				const at = (ms: number) =>
					new Date(Date.parse("2026-12-24T19:28:24Z") + ms).toISOString();
				const rows = [
					...pulls.map(([from, to]) => ({
						ts: at(to),
						phase: "lsp_pull_diagnostic_timeout",
						filePath: "a.ts",
						durationMs: to - from,
						metadata: { effectiveBudgetMs: 1000 },
					})),
					{
						ts: at(waitMs),
						phase: "lsp_diagnostics_timeout",
						filePath: "a.ts",
						durationMs: waitMs,
					},
				];
				expect(requestsBehindWaits(rows, []).waits).toEqual(["a.ts"]);
			},
		);

		it("does not count requests for a server that is not asked", async () => {
			const { failures, output } = await runLarge({
				fixture: { rename: undefined, large: pushFixture },
				large: { mode: "push-only", rows: lostWait },
				run: (ws) => answers(ws),
			});
			expect(failures).toBe(0);
			expect(output).toContain("n/a, the server is not asked");
		});

		// Recurrence: #6631 review F3. The request checks ran only for a server
		// that said "pull", so one that fell back to publishing passed unchecked.
		it.each([
			["push-only", undefined, "pull"],
			["pull", pushFixture, "push-only"],
		] as const)(
			"reds a server that is %s where the fixture expects the other mode",
			async (mode, fixtureLarge, expected) => {
				const { failures, output } = await runLarge({
					fixture: {
						rename: undefined,
						...(fixtureLarge && { large: fixtureLarge }),
					},
					large: { mode, rows: touchRows },
					run: (ws) => answers(ws),
				});
				expect(failures).toBeGreaterThan(0);
				expect(output).toContain(
					`the server is ${mode}, the fixture expects ${expected}`,
				);
			},
		);

		it("reads a timeout row without its numbers as one it cannot judge", () => {
			// Recurrence: #6631 review CR2. A missing number compares as false, so
			// the wait or the short request it stood for was not counted.
			const row = { ts: "2026-12-24T19:28:24Z", filePath: "a.ts" };
			for (const bad of [
				{ ...row, phase: "lsp_diagnostics_timeout" },
				{ ...row, phase: "lsp_pull_diagnostic_timeout", durationMs: 24 },
			])
				expect(requestsBehindWaits([bad], []).unlogged).toEqual(["a.ts"]);
		});

		it("reds a run in which no language server says its mode", () => {
			const judged = judgeLargeEdits([], { expected: "pull", modes: [] });
			expect(judged.state).toBe("failed");
			expect(judged.detail).toContain(
				"the server is not running, the fixture expects pull",
			);
		});

		// Recurrence: #6631 review CR2. With no rows the judge counted 0 waits
		// without a request and passed an edit it had not measured.
		it.each<[string, (row: ReturnType<typeof touchRows>[number]) => unknown[]]>(
			[
				["no row", () => []],
				["a row without a time", (row) => [{ ...row, ts: undefined }]],
				[
					"a row without a duration",
					(row) => [{ ...row, durationMs: undefined }],
				],
				[
					"only another caller's row",
					(row) => [{ ...row, metadata: { source: "lsp_sync" } }],
				],
			],
		)("reds an edit whose cascade left %s for an importer", async (_n, row) => {
			const { failures, output } = await runLarge({
				large: {
					mode: "pull",
					rows: (ws) => touchRows(ws).flatMap((r, i) => (i === 4 ? row(r) : r)),
				},
				run: (ws) => answers(ws),
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toMatch(
				/edit 1 \(fix, [^)]*\): no complete latency row for large3\.ts/,
			);
		});

		it("reds an importer that keeps its finding after the repair", async () => {
			const { failures, output } = await runLarge({
				large: { mode: "pull", rows: touchRows },
				run: (ws, attempt) =>
					attempt === 2
						? {
								...answers(ws),
								result: { formatted: block(large(2), "is not assignable") },
							}
						: answers(ws),
			});
			expect(failures).toBeGreaterThan(0);
			expect(output).toContain(
				"src/large2.ts still reported a finding after the export was repaired",
			);
		});
	});

	it("applies the edit to the exporter before the cascade asks", async () => {
		const seen: string[] = [];
		const { workspace } = await runLane({
			census: "pass",
			run: (workspace) => {
				seen.push(fs.readFileSync(path.join(workspace, "src/a.ts"), "utf8"));
				return concludes(workspace);
			},
		});
		expect(fs.existsSync(typescriptManifest(workspace))).toBe(false);
		expect(seen).toEqual([
			"export function foo(x: string): string {\n\treturn x;\n}\n",
		]);
	});
});

describe("report with a skipped server (#1712)", () => {
	// Recurrence: #5021 verify F8. Retuning the floor from 4 of 4 to 3 of 4 made
	// "one unavailable server is a warning" load bearing: it holds only because a
	// skip row adds nothing to the failure count. The verifier's mutation
	// `failOnSkipOnly && counts.skip > 0` survived every cell before this one.
	const rows = [
		{ lang: "a", runner: "r", state: "pass" as const, detail: "", diags: 2 },
		{ lang: "b", runner: "r", state: "skip" as const, detail: "", diags: 0 },
	];

	it("reads one unavailable server beside a pass as a warning, not a failure", () => {
		vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(report(rows, "x", { failOnSkipOnly: true })).toBe(0);
		vi.restoreAllMocks();
	});

	it("reads a lane that only skipped as a failure", () => {
		vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(report([rows[1]], "x", { failOnSkipOnly: true })).toBe(1);
		vi.restoreAllMocks();
	});

	it("reads a known defect beside a skip as work done, and names it apart from the skip", () => {
		// Recurrence: #1712 review M2. The summary counts a known defect under its
		// own word after the `skipped` clause tool-smoke-drift parses, so a skip
		// and a known defect never read the same.
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...a) => {
			lines.push(a.join(" "));
		});
		const known = {
			lang: "c",
			runner: "r",
			state: "known-defect" as const,
			detail: "",
			diags: 0,
		};
		expect(report([rows[1], known], "x", { failOnSkipOnly: true })).toBe(0);
		const text = lines.join("\n");
		expect(text).toContain(
			"0 passed · 0 failed · 0 setup-failed · 1 skipped (tool/config unavailable) · 1 known-defect (declared, not a pass)",
		);
		expect(text).not.toContain("SKIPPED:");
		vi.restoreAllMocks();
	});
});

describe("cascadeTimesRecord (#1712)", () => {
	it("keeps null for a time that was not measured", () => {
		const record = cascadeTimesRecord(
			[
				{
					lang: "go",
					runner: "gopls",
					state: "skip",
					detail: "unavailable",
					diags: 0,
				},
			],
			{},
			{ GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "42" },
		);
		expect(record.runner).toMatchObject({ ci: true, runId: "42" });
		expect(record.rows[0]).toMatchObject({
			lang: "go",
			warmMs: null,
			timeToConclusiveMs: null,
		});
	});
});

// Recurrence: #6867 and #6814, the cascade checked a file that only had a
// function of the same name, and the nightly asked only about files it had
// itself listed, so a wrong choice could not red a row.
describe("the cascade's choice of files (#6475)", () => {
	const ws = path.resolve("choice-ws");
	const fx = {
		neighbours: ["src/b.ts", "src/c.ts"],
		carriers: ["src/index.ts"],
	};
	const chose = (...files: string[]) => ({
		observedNeighborPaths: files.map((rel) => path.join(ws, rel)),
	});
	const judge = (
		run: Parameters<typeof judgeCascadeChoice>[2]["runs"][number],
	) => judgeCascadeChoice(fx, ws, { runs: [run] });

	it("reads the importers, a carrier and the large importers as right", () => {
		const verdict = judgeCascadeChoice(fx, ws, {
			runs: [chose("src/b.ts", "src/c.ts", "src/index.ts", "src/large1.ts")],
			extra: ["src/large1.ts"],
		});
		expect(verdict.state).toBe("right");
	});

	it("names the file chosen beyond them, and the one missed", () => {
		expect(judge(chose("src/b.ts", "src/c.ts", "src/own.ts"))).toMatchObject({
			state: "wrong",
			detail: "named too many: src/own.ts",
		});
		expect(judge(chose("src/b.ts"))).toMatchObject({
			state: "wrong",
			detail: "missed: src/c.ts",
		});
	});

	it.each([
		["unconfirmed", { unconfirmed: { servers: [{ paths: ["src/own.ts"] }] } }],
		["selected", { selectedNeighborPaths: ["src/own.ts"] }],
		["impact", { result: { impact: { neighborFiles: ["src/own.ts"] } } }],
		[
			"note",
			{
				indeterminate: {
					reason: "unresolved_reference",
					detail:
						"1 file(s), and nothing proves which definition they mean: src/own.ts",
				},
			},
		],
	])("counts a file the run only %s as chosen", (_how, extra) => {
		expect(judge({ ...chose("src/b.ts", "src/c.ts"), ...extra }).detail).toBe(
			"named too many: src/own.ts",
		);
	});

	it("does not judge a cascade that skipped before it chose", () => {
		expect(judge({ skipReason: "error" }).state).toBe("not-judged");
		expect(judge({ skipReason: "no_neighbors" }).state).toBe("wrong");
	});

	it("judges the choice of an indeterminate run, and of a run beside a skipped one", () => {
		// Recurrence: #6897 F2. Dropping "chose nothing" from the not-judged guard
		// excused every wrong file an indeterminate run named.
		expect(
			judge({
				skipReason: "indeterminate",
				...chose("src/b.ts", "src/c.ts", "src/own.ts"),
			}),
		).toMatchObject({ state: "wrong", detail: "named too many: src/own.ts" });
		// Recurrence: #6897 F2. A skipped run must not excuse a neighbour that a
		// later run missed.
		expect(
			judgeCascadeChoice(fx, ws, {
				runs: [{ skipReason: "error" }, chose("src/b.ts")],
			}),
		).toMatchObject({ state: "wrong", detail: "missed: src/c.ts" });
		// Recurrence: #6897 F2. With runs.some, a run that chose nothing is excused
		// whenever any other run skipped: the prescribed pair above stays green.
		expect(
			judgeCascadeChoice(fx, ws, { runs: [{ skipReason: "error" }, chose()] }),
		).toMatchObject({ state: "wrong", detail: "missed: src/b.ts, src/c.ts" });
	});

	const note = (names: string) => ({
		skipReason: "indeterminate",
		indeterminate: {
			reason: "unresolved_reference",
			detail: `1 file(s), and nothing proves which definition they mean: ${names}`,
		},
	});
	type Probe = NonNullable<
		Parameters<typeof judgeCascadeChoice>[0]["probes"]
	>[number];
	type Run = Parameters<typeof judgeCascadeChoice>[2]["runs"][number];
	const probe = (
		run: Run | undefined,
		expected: Probe["expect"],
		defect?: Probe["defect"],
	) =>
		judgeCascadeChoice(
			{
				...fx,
				probes: [
					{
						file: "src/lone.ts",
						symbol: "lonely",
						edit: { from: "a", to: "b" },
						expect: expected,
						callers: ["src/caller.ts"],
						defect,
					},
				],
			},
			ws,
			{
				runs: [chose("src/b.ts", "src/c.ts")],
				probeRuns: run ? [run] : [],
			},
		);

	it("wants a computed caller named by the note", () => {
		expect(probe(note("src/caller.ts"), "noted").state).toBe("right");
		expect(probe(chose("src/caller.ts"), "noted").state).toBe("wrong");
		expect(probe({ skipReason: "no_neighbors" }, "noted").state).toBe("wrong");
		expect(probe(undefined, "noted").state).toBe("wrong");
	});

	it("wants a same-name exporter's caller chosen and the other file left", () => {
		expect(probe(chose("src/caller.ts"), "chosen").state).toBe("right");
		expect(probe(chose("src/caller.ts", "src/own.ts"), "chosen").state).toBe(
			"wrong",
		);
		expect(probe(note("src/caller.ts"), "chosen").state).toBe("wrong");
	});

	const declared = {
		skipReason: "indeterminate",
		named: ["src/caller.ts", "src/own.ts"],
		reason: "why",
	};

	it("excuses only the declared answer, and reds a declaration it outlived", () => {
		const known = probe(note("src/own.ts, src/caller.ts"), "chosen", declared);
		expect(known.state).toBe("known-defect");
		expect(probe(note("src/own.ts"), "chosen", declared).state).toBe("wrong");
		expect(
			probe(
				{ ...note("src/caller.ts, src/own.ts"), skipReason: "error" },
				"chosen",
				declared,
			).state,
		).toBe("wrong");
		expect(
			probe(note("src/caller.ts, src/own.ts (+1 more)"), "chosen", declared)
				.state,
		).toBe("wrong");
		expect(probe(chose("src/caller.ts"), "chosen", declared).state).toBe(
			"defect-gone",
		);
	});

	it("reds a passing row for a wrong choice and keeps a server red as it was", () => {
		const row = (state: "right" | "wrong" | "known-defect", answered = true) =>
			cascadeRow(
				{ lang: "go" },
				{
					answered,
					handshook: true,
					warmMs: 1,
					attempts: 1,
					concluded: {
						state: "conclusive",
						neighbours: {},
						detail: "all neighbours concluded",
					},
					choice: { state, detail: "chosen" },
				},
			);
		expect(row("right")).toMatchObject({ state: "pass", choice: "right" });
		expect(row("wrong")).toMatchObject({ state: "fail", choice: "wrong" });
		expect(row("wrong").detail).toContain("; selection: chosen");
		expect(row("known-defect").state).toBe("known-defect");
		expect(row("known-defect", false).state).toBe("fail");
		expect(row("right", false).state).toBe("fail");
	});

	// A project without its same-name file can never red "named too many".
	it.each(CASCADE_FIXTURES.map((f) => [f.lang, f] as const))(
		"%s: has a file with its own function of an exporter's name",
		(_lang, f) => {
			const own = fs
				.readdirSync(path.join(REPO_ROOT, f.dir), { recursive: true })
				.map(String)
				.filter((rel) => /^own\./i.test(path.basename(rel)));
			expect(own).toHaveLength(1);
			const text = fs.readFileSync(path.join(REPO_ROOT, f.dir, own[0]), "utf8");
			// rust and C#: a second `symbol` empties the whole choice there, so
			// theirs shadows a probe exporter's name.
			const name = ["rust", "csharp"].includes(f.lang) ? "lonely" : f.symbol;
			expect(text).toContain(`${name}(`);
			expect(text).not.toMatch(/\b(import|use|using)\b/);
			expect(f.neighbours).not.toContain(own[0]);
		},
	);
});
