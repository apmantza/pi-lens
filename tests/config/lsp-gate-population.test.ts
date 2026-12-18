// #3217 recurrence guard: 43 LSP fixtures were added to
// `scripts/smoke-tools.mjs` between #2780 (which built the nightly clean gate)
// and 2026-09-18 WITHOUT gate coverage — nightly run 35334544752 drove the real
// `lsp_diagnostics` handler for 7 servers out of ~50 while the other ~43 only
// had to complete an `initialize` handshake. That is the exact hole #2776
// (provenance) walked through: it passed the handshake layer and shipped.
// Nothing in the repo noticed, because opting in was a per-fixture flag with no
// counterpart asserting the flag was considered.
//
// The decision is explicit and mandatory: every fixture the gate COULD drive
// carries a phase-grid `appears` cell, `run` or an exemption citing an open
// issue (#5949, pinned by `tests/config/lsp-phase-grid-census.test.ts`), so a
// new fixture cannot silently join the handshake-only population.
//
// It reads the fixture table as DATA (`import { LSP_FIXTURES }`) rather than
// scanning `smoke-tools.mjs` as text, so no comment, string literal or
// commented-out block can satisfy any assertion here (#3217 F5 — the
// "detectors match code, not prose" screen, satisfied structurally instead of
// by comment-and-string blanking).
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertNonEmptyScan } from "../support/sweep-kit.js";
import {
	formatGateCensus,
	LSP_DIAGNOSTICS_WAIT_MS,
	LSP_FIXTURES,
	lensFullPopulation,
	lspGatePopulation,
} from "../../scripts/smoke-tools.mjs";
import { cellKind } from "../../scripts/lib/lsp-phase-grid.mjs";
import { LSP_SERVERS } from "../../clients/lsp/server.js";
import { SERVER_DIAGNOSTIC_STRATEGIES } from "../../clients/lsp/wait-policy/strategies.js";

type Fixture = (typeof LSP_FIXTURES)[number] & {
	phases?: Record<string, unknown>;
	lspGateMarker?: string;
	lensFull?: boolean;
	bornAfterStartConfig?: unknown;
	venvInstall?: unknown;
	setup?: string | string[];
	serverId?: string;
	expectServerId?: string;
	disableServers?: string[];
	clean?: boolean;
	auxiliaryServerIds?: string[];
	customServer?: { id?: string };
};

type FallbackAdmission = {
	serverId: string;
	reason: string;
	until: string;
};

// #3391 review r1: OmniSharp is registered as a fallback but has no committed
// smoke fixture yet. This is an admission, not a silent gap: lane C (#3311)
// owns adding the fixture and must remove this row in the same change.
const FALLBACK_ADMISSIONS: readonly FallbackAdmission[] = [
	{
		serverId: "vue",
		reason:
			"#5957 V1: Vue 3.4.1 has no standalone semantic checker; the Vue fixture tests TypeScript with its plugin, and vue-primary-5957.test.ts pins the unanswered fallback.",
		until: "#5957 accepted residual R1 / V2 verdict trait",
	},
	{
		serverId: "omnisharp",
		reason: "no smoke fixture yet; lane C (#3311) adds it",
		until: "#3311 lane C",
	},
];

function fallbackPopulationIssues(
	fixtures: readonly Fixture[],
	servers: readonly Pick<(typeof LSP_SERVERS)[number], "id" | "fallbackFor">[],
	admissions: readonly FallbackAdmission[],
): string[] {
	const pairs = servers
		.filter((server) => server.fallbackFor)
		.map((server) => [server.fallbackFor!, server.id] as const);
	const familyIds = new Set(pairs.flat());
	const labeled = fixtures.filter((fixture) =>
		familyIds.has(fixture.serverId ?? ""),
	);
	const labeledIds = new Set(labeled.map((fixture) => fixture.serverId));
	const admissionIds = new Set(
		admissions.map((admission) => admission.serverId),
	);
	const issues: string[] = [];

	for (const fixture of fixtures) {
		if (!fixture.serverId && familyIds.has(fixture.expectServerId ?? "")) {
			issues.push(`${fixture.lang} is an unlabelled fallback-family row`);
		}
	}
	for (const admission of admissions) {
		if (!familyIds.has(admission.serverId)) {
			issues.push(`${admission.serverId} admission is not a fallback member`);
		} else if (labeledIds.has(admission.serverId)) {
			issues.push(
				`${admission.serverId} admission is stale; fixture is present`,
			);
		}
		if (admission.reason.trim().length < 20 || !admission.until.trim()) {
			issues.push(`${admission.serverId} admission lacks reason or expiry`);
		}
	}
	for (const id of familyIds) {
		if (!labeledIds.has(id) && !admissionIds.has(id)) {
			issues.push(`${id} is neither pinned by a fixture nor admitted`);
		}
	}
	const expectedLabeledCount = familyIds.size - admissionIds.size;
	if (labeled.length !== expectedLabeledCount) {
		issues.push(
			`fallback fixture count ${labeled.length} !== registry members minus admissions ${expectedLabeledCount}`,
		);
	}
	return issues;
}

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const fixtures = LSP_FIXTURES as Fixture[];

// #3405 review r1 F1/F3: both helpers parse structure, not prose. A prose
// substring of a manifest or a result line satisfied the census while the
// project no longer compiled the seed (a commented-out Compile item) or a
// failed row padded the sample floor (`still unanswered` contains `answered`).
// Admitted form (round 2, F6): outside XML comments and CDATA, a whole
// manifest of `<Project>` (optional `Sdk`) holding only attribute-free
// `<PropertyGroup>`s of simple elements and attribute-free `<ItemGroup>`s of
// `<Compile Include="X" />` items. Anything else (a Condition, a Remove or
// Exclude, a Target or Choose wrapper, single quotes, another attribute)
// makes the manifest unreadable, so the census reds and a human looks. A
// per-element reading cannot see what makes an item live.
const FSPROJ_ADMITTED =
	/^\s*<Project(?:\s+Sdk="[^"]*")?\s*>(?:\s*<PropertyGroup>(?:\s*<(?<leaf>[A-Za-z]+)>[^<]*<\/\k<leaf>>)*\s*<\/PropertyGroup>|\s*<ItemGroup>(?:\s*<Compile Include="[^"]*"\s*\/>)*\s*<\/ItemGroup>)*\s*<\/Project>\s*$/;

// One left-to-right scan that skips comment and CDATA spans, as an XML reader
// does, instead of replace-then-match: removing a span can splice its
// neighbours into a new opener (`<!<!---->--`), which CodeQL flags (alert 78,
// js/incomplete-multi-character-sanitization). A spliced opener stays in the
// output, where the grammar below refuses it. An unterminated span is
// malformed XML: its opener stays in the output so the grammar refuses the
// manifest instead of reading past it.
function stripCommentsAndCdata(xml: string): string {
	let live = "";
	let at = 0;
	while (at < xml.length) {
		const close = xml.startsWith("<!--", at)
			? "-->"
			: xml.startsWith("<![CDATA[", at)
				? "]]>"
				: null;
		if (close === null) {
			live += xml[at];
			at += 1;
			continue;
		}
		const end = xml.indexOf(close, at + 4);
		if (end < 0) {
			live += xml.slice(at);
			break;
		}
		at = end + close.length;
	}
	return live;
}

function fsprojCompileIncludes(xml: string): string[] {
	const live = stripCommentsAndCdata(xml);
	if (!FSPROJ_ADMITTED.test(live)) return [];
	return [...live.matchAll(/<Compile Include="([^"]*)"/g)].map(
		(match) => match[1],
	);
}

function answeredSamples(rows: { line: string }[]): number[] {
	return rows.flatMap((row) => {
		const match = /^✓.*\banswered on call \d+, (\d+) ms/.exec(row.line);
		return match ? [Number(match[1])] : [];
	});
}

describe("LSP clean-gate population (#3217)", () => {
	it("keeps a non-empty gate population", () => {
		const { eligible, gated } = lspGatePopulation() as {
			eligible: Fixture[];
			gated: Fixture[];
		};
		// A floor, not a pin: if the fixture table or the eligibility filter ever
		// yields (almost) nothing, every assertion below passes on an empty set
		// and the guard reads clean while covering nothing. 45 eligible fixtures
		// on 2026-09-24 (28 gated, 17 exempt); the floor is deliberately well under
		// that so ordinary fixture churn never touches it. Whether each row has
		// its `appears` cell is the phase-grid census's job (#5949).
		assertNonEmptyScan("LSP gate-eligible fixtures", eligible.length, 30);
		assertNonEmptyScan("LSP gated fixtures", gated.length, 20);
	});

	// #6247 S2: lua-custom-provenance is the #2776 custom-primary provenance
	// regression (its fake custom server pushes the diagnostics the gate marker
	// asks for). Only the conformance matrix judges real servers, so this
	// fixture must stay in the gate population; filtering it at the shared
	// table hid the provenance row from the nightly clean gate.
	it("keeps the fake custom-server provenance fixture in the gate population", () => {
		const { gated } = lspGatePopulation() as { gated: Fixture[] };
		const provenance = gated.find(
			(fixture) => fixture.lang === "lua-custom-provenance",
		);
		expect(provenance?.lspGateMarker).toBe(
			"diagnostic from pushed custom server",
		);
		expect(provenance?.customServer?.id).toBe("emmylua");
	});

	// #2780: the nightly `lens_diagnostics mode=full` row drives exactly one
	// cheap fixture. It is a verdict-shaping probe, not a per-server matrix, so
	// a second opt-in would silently turn it into one; and it must stay
	// gate-eligible because the row requires a primary finding on a seeded
	// defect, which is what the gated marker assertion above already proves.
	it("pins the single lens_diagnostics mode=full fixture", () => {
		const lensFull = lensFullPopulation() as Fixture[];
		expect(lensFull.map((fixture) => fixture.lang)).toEqual(["typescript"]);
		expect(cellKind(lensFull[0].phases?.appears)).toBe("run");
	});

	// #4521/#4532: the config-file and root-marker phases run inside the same
	// gate on the same fixture. Dropping the flag would retire the nightly's only
	// end-to-end check that a config created after pyright answered is read.
	it("pins the born-after-start config witness to the gated python fixture", () => {
		const witnessed = fixtures.filter(
			(fixture) => fixture.bornAfterStartConfig !== undefined,
		);
		expect(witnessed.map((fixture) => fixture.lang)).toEqual(["python"]);
		expect(cellKind(witnessed[0].phases?.appears)).toBe("run");
	});

	// #4532 gap 3: the lockfile-less venv install phase runs inside the same gate
	// on the same fixture. Dropping the flag would retire the nightly's only
	// end-to-end check that a `pip install` into a project `.venv` clears the
	// importer's cached missing import.
	it("pins the venv install witness to the gated python fixture", () => {
		const witnessed = fixtures.filter(
			(fixture) => fixture.venvInstall !== undefined,
		);
		expect(witnessed.map((fixture) => fixture.lang)).toEqual(["python"]);
		expect(cellKind(witnessed[0].phases?.appears)).toBe("run");
	});

	// #2780's own guard, carried over from the deleted
	// tests/scripts/smoke-tools-lsp-gate-fixtures.test.ts: a fixture with no
	// seeded defect (`clean: true`) or one whose contract is an AUXILIARY
	// server's finding must never be asked for a PRIMARY finding.
	it("keeps clean and auxiliary fixtures out of the gate entirely", () => {
		const wronglyGated = fixtures
			.filter(
				(fixture) =>
					fixture.phases !== undefined &&
					(fixture.clean === true ||
						(fixture.auxiliaryServerIds?.length ?? 0) > 0),
			)
			.map((fixture) => fixture.lang);
		expect(wronglyGated).toEqual([]);
	});

	// #3217 F2 (the #3278 / ADR 0009 attribution class in miniature): a marker
	// that is not literally in the file it names cannot be removed to prove the
	// red direction, so the gate row would be unfalsifiable.
	it("requires every opted-in fixture's marker to be present in its own source", () => {
		const { gated } = lspGatePopulation() as { gated: Fixture[] };
		expect(gated.length).toBeGreaterThan(0);
		for (const fixture of gated) {
			expect(fixture.lspGateMarker, fixture.lang).toBeTruthy();
			const source = readFileSync(
				path.join(repoRoot, fixture.dir, fixture.file),
				"utf8",
			);
			expect(source, fixture.lang).toContain(fixture.lspGateMarker);
		}
	});

	// #3405 H1 recurrence: the Expert row's seeded bad.ex sat at the Mix project
	// root, outside the default `elixirc_paths` (["lib"]), so Expert had no
	// compile error to publish and the row read as a server limit for six weeks
	// (the same fixture was already known to be uncompiled:
	// scripts/capture-runner-fixtures.mjs). The F# row had the same shape: an
	// fsproj with no Compile item does not own Program.fs. A seed outside its
	// project's compile set proves nothing about the server. Scope: the two
	// manifest kinds whose compile set is explicit and cheap to read.
	it("seeds every Mix and F# fixture inside its project's compile set (#3405)", () => {
		let checked = 0;
		for (const fixture of fixtures) {
			const dir = path.join(repoRoot, fixture.dir);
			const manifests = readdirSync(dir);
			const fsproj = manifests.find((name) => name.endsWith(".fsproj"));
			if (manifests.includes("mix.exs")) {
				const mix = readFileSync(path.join(dir, "mix.exs"), "utf8");
				expect(
					mix,
					`${fixture.lang}: mix.exs redirects compile paths`,
				).not.toContain("elixirc_paths");
				expect(
					fixture.file.startsWith("lib/"),
					`${fixture.lang}: ${fixture.file} is outside Mix's default elixirc_paths ["lib"]`,
				).toBe(true);
				checked += 1;
			}
			// A script is never a Compile item: the server checks it on its own
			// (#6050), so this rule has nothing to say about a `.fsx` seed.
			if (fsproj && !fixture.file.endsWith(".fsx")) {
				const project = readFileSync(path.join(dir, fsproj), "utf8");
				expect(
					fsprojCompileIncludes(project),
					`${fixture.lang}: ${fsproj} lists no live Compile item for ${fixture.file}`,
				).toContain(fixture.file);
				checked += 1;
			}
		}
		// Floor: elixir, expert and fsharp. An empty scan would pass vacuously.
		expect(checked).toBeGreaterThanOrEqual(3);
	});

	// #3405 review r1 F1 recurrence (Greptile): the census matched a substring
	// of the manifest, so a commented-out `<Compile Include="Program.fs" />` kept
	// it green after the project stopped compiling the seed. Each plant is a
	// spelling the first design did not name.
	it.each([
		[
			"a commented-out item",
			`<Project><!-- <Compile Include="Program.fs" /> --></Project>`,
		],
		[
			"an item in an unterminated comment",
			`<Project><!-- <Compile Include="Program.fs" />`,
		],
		[
			"an item inside CDATA",
			`<Project><![CDATA[<Compile Include="Program.fs" />]]></Project>`,
		],
		[
			"a single-quoted Include",
			`<Project><Compile Include='Program.fs' /></Project>`,
		],
		[
			"an attribute before Include",
			`<Project><Compile Condition="false" Include="Program.fs" /></Project>`,
		],
		["a wildcard", `<Project><Compile Include="*.fs" /></Project>`],
		[
			"a property reference",
			`<Project><Compile Include="$(Seed)" /></Project>`,
		],
		["a Remove item", `<Project><Compile Remove="Program.fs" /></Project>`],
		[
			"a clean item inside a conditioned ItemGroup",
			`<Project><ItemGroup Condition="false"><Compile Include="Program.fs" /></ItemGroup></Project>`,
		],
		[
			"an Include cancelled by a later Remove",
			`<Project><ItemGroup><Compile Include="Program.fs" /><Compile Remove="Program.fs" /></ItemGroup></Project>`,
		],
		[
			"an Include with an Exclude attribute",
			`<Project><ItemGroup><Compile Include="Program.fs" Exclude="Program.fs" /></ItemGroup></Project>`,
		],
		[
			"an ItemGroup inside a Target",
			`<Project><Target Name="T"><ItemGroup><Compile Include="Program.fs" /></ItemGroup></Target></Project>`,
		],
		[
			"a split comment opener that a strip would splice together",
			`<Project><ItemGroup><!<!---->-- <Compile Include="Program.fs" /> --></ItemGroup></Project>`,
		],
		[
			"a split CDATA opener that a strip would splice together",
			`<Project><ItemGroup><![CD<!---->ATA[ ]]><Compile Include="Program.fs" /></ItemGroup></Project>`,
		],
		[
			"a complete project followed by an unterminated comment",
			`<Project><ItemGroup><Compile Include="Program.fs" /></ItemGroup></Project><!-- x`,
		],
		[
			"a Project with an attribute besides Sdk",
			`<Project Sdk="Microsoft.NET.Sdk" ToolsVersion="15.0"><ItemGroup><Compile Include="Program.fs" /></ItemGroup></Project>`,
		],
		[
			"a conditioned PropertyGroup",
			`<Project><PropertyGroup Condition="false"><A>b</A></PropertyGroup><ItemGroup><Compile Include="Program.fs" /></ItemGroup></Project>`,
		],
		[
			"a property whose closing tag names another element",
			`<Project><PropertyGroup><A>x</B></PropertyGroup><ItemGroup><Compile Include="Program.fs" /></ItemGroup></Project>`,
		],
		[
			"a conditioned PropertyGroup child",
			`<Project><PropertyGroup><A Condition="false">b</A></PropertyGroup><ItemGroup><Compile Include="Program.fs" /></ItemGroup></Project>`,
		],
		[
			"a nested comment",
			`<Project><ItemGroup><!-- <!-- x --> <Compile Include="Program.fs" /> --></ItemGroup></Project>`,
		],
		[
			"an ItemGroup under a conditioned When",
			`<Project><Choose><When Condition="false"><ItemGroup><Compile Include="Program.fs" /></ItemGroup></When></Choose></Project>`,
		],
		[
			"a longer file name",
			`<Project><Compile Include="Program.fs.bak" /></Project>`,
		],
	])("refuses %s as a Compile item for Program.fs", (_name, xml) => {
		expect(fsprojCompileIncludes(xml)).not.toContain("Program.fs");
	});

	it("admits a live Compile item next to CDATA", () => {
		expect(
			fsprojCompileIncludes(
				`<Project><ItemGroup><![CDATA[ <Compile Include="Old.fs" /> ]]><Compile Include="Program.fs" /></ItemGroup></Project>`,
			),
		).toEqual(["Program.fs"]);
	});

	it("admits a live Compile item next to a commented-out one", () => {
		expect(
			fsprojCompileIncludes(
				`<Project><!-- <Compile Include="Old.fs" /> --><ItemGroup><Compile Include="Program.fs" /></ItemGroup></Project>`,
			),
		).toEqual(["Program.fs"]);
	});

	// #3405: the readiness deadline is a measured constant (#3648). The raw Expert
	// rows live in the fixture; the shipped deadline must clear twice the slowest
	// answer, and the root-seeded arm must stay unanswered for the whole deadline
	// (the premise that the old fixture, not the server, was the limit).
	it("keeps the Expert readiness deadline above twice the measured answer time (#3405)", () => {
		const artifact = JSON.parse(
			readFileSync(
				path.join(
					repoRoot,
					"tests/fixtures/nightly-floors/expert-readiness.json",
				),
				"utf8",
			),
		) as { arms: Record<string, { run: number; line: string }[]> };
		const expert = fixtures.find((fixture) => fixture.lang === "expert") as {
			lspGateReadiness: { deadlineMs: number };
		};
		// every row of a measured arm is a passing answer: a row that is not
		// cannot be dropped silently and shrink the sample set
		const samplesA = answeredSamples(artifact.arms["A-didSave-lib-seed"]);
		const samplesB = answeredSamples(artifact.arms["B-no-didSave-lib-seed"]);
		expect(samplesA).toHaveLength(artifact.arms["A-didSave-lib-seed"].length);
		expect(samplesB).toHaveLength(
			artifact.arms["B-no-didSave-lib-seed"].length,
		);
		const samples = [...samplesA, ...samplesB];
		expect(samples.length).toBeGreaterThanOrEqual(6);
		expect(expert.lspGateReadiness.deadlineMs).toBeGreaterThanOrEqual(
			2 * Math.max(...samples),
		);
		const [root] = artifact.arms["C-didSave-root-seed"];
		const waited = Number(
			/still unanswered on call \d+, (\d+) ms/.exec(root.line)?.[1],
		);
		expect(waited).toBeGreaterThanOrEqual(expert.lspGateReadiness.deadlineMs);
	});

	// #3405 review r1 F3 recurrence (CodeRabbit): `answered on call` also
	// matches inside `still unanswered on call`, so an unanswered row parsed as
	// a sample and could pad the sample floor.
	it("counts only passing rows as answer-time samples", () => {
		expect(
			answeredSamples([
				{
					line: "✓  expert  x  1  lsp_diagnostics returned 1 primary finding (answered on call 6, 10955 ms after the cold call)",
				},
				{
					line: "✗  expert  x  0  lsp_diagnostics returned 0 diagnostic(s) but 0 primary findings (auxiliary=0) (still unanswered on call 61, 151521 ms after the cold call)",
				},
				{
					line: "⚠  expert  x  0  probe server unavailable (answered on call 2, 5 ms after the cold call)",
				},
			]),
		).toEqual([10955]);
	});

	// #3311 lane B recurrence: a fixture-local dependency must be prepared in
	// the copied scratch workspace before the server is touched. Pin the five
	// intended lane-B consumers so a future row cannot silently regain a
	// server-property exemption or add an ad-hoc script. The pre-existing TS7
	// setup rows are a separate native-server fixture contract.
	it("keeps lane B setup on exactly the five scaffolded servers", () => {
		const laneB = ["csharp", "elixir", "expert", "fsharp", "vue"];
		for (const lang of laneB) {
			const fixture = fixtures.find((candidate) => candidate.lang === lang)!;
			expect(
				fixture.setup,
				`${lang} must use the shared setup hook`,
			).toBeTruthy();
			expect(
				cellKind((fixture as Fixture).phases?.appears),
				`${lang} must be gated or carry an exemption citing an open issue`,
			).not.toBeNull();
			expect(
				fixture.lspGateMarker,
				`${lang} must retain a removable seed`,
			).toBeTruthy();
		}
	});

	// #3402 r2 recurrence: four servers were given `aggregateWaitMs: 8000`
	// because that is the number this gate passes as `waitMs` — but `waitMs` is a
	// CEILING over each server's own budget (`clients/lsp/index.ts`
	// `perServerTimeout`), never a floor, and `lsp_diagnostics` leaves it
	// undefined by default, so the strategy value is what an ordinary production
	// call pays in full on a file the server never publishes for. A budget above
	// this ceiling is therefore unwitnessable here AND unbounded there: the gate
	// would clip it while every uncapped production call paid it. Keeping the
	// declared budgets at or under the number this harness actually grants is what
	// makes "the nightly proved this budget" a true sentence.
	it("declares no diagnostic budget the gate itself cannot grant (#3402)", () => {
		const entries = Object.entries(SERVER_DIAGNOSTIC_STRATEGIES);
		expect(entries.length).toBeGreaterThan(0);
		for (const [serverId, strategy] of entries) {
			expect(
				strategy.aggregateWaitMs,
				`${serverId}: aggregateWaitMs (${strategy.aggregateWaitMs}) exceeds the ` +
					`gate's own waitMs ceiling (${LSP_DIAGNOSTICS_WAIT_MS}), so this gate ` +
					`can never observe that budget while production pays it in full`,
			).toBeLessThanOrEqual(LSP_DIAGNOSTICS_WAIT_MS);
		}
	});

	it("keeps the Vue gate fixture project-shaped for Volar", () => {
		// M-3402-1 recurrence: a ready Volar server with no publish was first
		// classified as a server property, but the fixture had no tsconfig project.
		const vue = fixtures.find((fixture) => fixture.lang === "vue")!;
		const config = JSON.parse(
			readFileSync(path.join(repoRoot, vue.dir, "tsconfig.json"), "utf8"),
		) as {
			include?: string[];
			compilerOptions?: { plugins?: Array<{ name?: string }> };
			vueCompilerOptions?: Record<string, unknown>;
		};
		expect(config.include).toContain("App.vue");
		expect(config.compilerOptions?.plugins).toContainEqual({
			name: "@vue/typescript-plugin",
		});
		expect(config.vueCompilerOptions).toBeDefined();
	});

	// #3217 F7: `java` and `java-lombok` are two fixtures over one server
	// (jdtls). A duplicated `lang` would let one server be counted twice in the
	// census line below, or let a fixture be edited while its twin silently
	// kept the old flag.
	it("keys every fixture by a unique lang", () => {
		const langs = fixtures.map((fixture) => fixture.lang);
		expect(langs).toEqual([...new Set(langs)]);
	});

	// #3217 F6: the nightly's `gated N / handshake-only M / unavailable K` line
	// is derived from the same population helper the runner selects with, so the
	// three counts must partition the eligible population exactly. A count
	// computed independently of the table is how a summary line drifts from the
	// matrix rows it claims to summarize.
	it("prints a census whose counts partition the eligible population", () => {
		const population = lspGatePopulation() as {
			eligible: Fixture[];
			gated: Fixture[];
			exempt: Fixture[];
		};
		const rows = population.gated.map((fixture, index) => ({
			lang: fixture.lang,
			state: index === 0 ? "skip" : "pass",
		}));
		const line = formatGateCensus(population, rows);
		const match =
			/gated (\d+) \/ handshake-only (\d+) \/ unavailable (\d+)/.exec(line);
		expect(match, line).not.toBeNull();
		const [gated, handshakeOnly, unavailable] = match!
			.slice(1)
			.map((value) => Number(value));
		expect(unavailable).toBe(1);
		expect(gated).toBe(population.gated.length - 1);
		expect(handshakeOnly).toBe(population.exempt.length);
		expect(gated + handshakeOnly + unavailable).toBe(
			population.eligible.length,
		);
	});

	// #3391 recurrence guard: when a primary server is unavailable, its
	// fallback can answer the handshake and produce a false green unless every
	// fixture in a fallback family pins the server identity it intends to test.
	it("pins the identity of every fixture in a fallback-server family", () => {
		const fallbackPairs = LSP_SERVERS.filter(
			(server) => server.fallbackFor,
		).map((server) => [server.fallbackFor!, server.id] as const);
		const fallbackIds = new Set(fallbackPairs.flat());
		const familyFixtures = fixtures.filter((fixture) =>
			fallbackIds.has(fixture.serverId ?? ""),
		);
		expect(
			fallbackPopulationIssues(fixtures, LSP_SERVERS, FALLBACK_ADMISSIONS),
		).toEqual([]);
		expect(familyFixtures).toHaveLength(
			fallbackIds.size - FALLBACK_ADMISSIONS.length,
		);
		for (const fixture of familyFixtures) {
			expect(fixture.expectServerId, `${fixture.lang} expected server`).toBe(
				fixture.serverId,
			);
			// The preferred Docker fixture deliberately leaves its fallback
			// enabled now that fallback-family grouping is measured separately;
			// acquisition still launches only the preferred member when it works.
			if (fixture.lang === "dockerfile") continue;
			expect(
				fixture.disableServers,
				`${fixture.lang} must disable fallback siblings`,
			).toEqual(
				fallbackPairs
					.filter(([primary, fallback]) =>
						[primary, fallback].includes(fixture.serverId!),
					)
					.map(([primary, fallback]) =>
						fixture.serverId === primary ? fallback : primary,
					),
			);
		}
	});

	it("rejects an unlabelled fallback-family row", () => {
		const unlabelled = fixtures.map((fixture) =>
			fixture.lang === "elixir" ? { ...fixture, serverId: undefined } : fixture,
		);
		expect(
			fallbackPopulationIssues(unlabelled, LSP_SERVERS, FALLBACK_ADMISSIONS),
		).toEqual([
			"elixir is an unlabelled fallback-family row",
			"elixir is neither pinned by a fixture nor admitted",
			"fallback fixture count 8 !== registry members minus admissions 9",
		]);
	});

	it("rejects an admission after its fixture arrives", () => {
		const withOmnisharp = [
			...fixtures,
			{
				lang: "omnisharp",
				serverId: "omnisharp",
				expectServerId: "omnisharp",
			},
		] as Fixture[];
		const stale = [
			...FALLBACK_ADMISSIONS,
			{
				serverId: "omnisharp",
				reason: "lane C fixture landed",
				until: "#3311 lane C",
			},
		];
		expect(
			fallbackPopulationIssues(withOmnisharp, LSP_SERVERS, stale),
		).toContain("omnisharp admission is stale; fixture is present");
	});
});
