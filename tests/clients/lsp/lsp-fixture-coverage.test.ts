import { describe, expect, it } from "vitest";
import { LSP_SERVERS } from "../../../clients/lsp/server.js";
import { selectFixtureForServer } from "../../../scripts/lib/lsp-idle-eviction-probe.mjs";
// Typed via scripts/smoke-tools.d.mts (the harness itself is plain ESM JS).
import { LSP_FIXTURES } from "../../../scripts/smoke-tools.mjs";
import {
	catalogFixtureGaps,
	staleExemptions,
} from "../../support/public-surface-drift.js";
import { assertNonEmptyScan } from "../../support/sweep-kit.js";

/**
 * Every registered server has a project fixture of its own (#274, #278, #6498).
 *
 * `LSP_FIXTURES` is hand-maintained, so a newly registered server would get no
 * nightly coverage and nothing would complain: marksman (#274) and PSES (#278)
 * both shipped that way. Until #6498 this guard matched by file extension and
 * exempted every fallback server by a computed rule, so OmniSharp had no
 * fixture for months while the guard was green. A server is now covered only by
 * a fixture that runs that server, and a gap needs a reason written here.
 */
const NO_FIXTURE = new Map<string, string>([
	[
		"omnisharp",
		"#6498: has a Linux release; its project fixture is not written yet",
	],
	[
		"groovy",
		"#5123: no published release; it must be built from source, and the fixture is not written yet",
	],
]);

/** A server whose fixture seeds no finding, with the reason (#6498). */
const NO_SEEDED_FINDING = new Map<string, string>([
	[
		"cmake",
		"cmake-language-server documents no diagnostics provider, so there is no finding to seed",
	],
	[
		"powershell",
		"#5958: the seeded finding is flaky, so the row proves the handshake only",
	],
]);

type Row = {
	lang: string;
	lspGateMarker?: string;
	auxiliarySourceMatch?: unknown;
};

// Calibration: 52 servers and 64 fixtures on 2026-12-22; floors are half, so a
// narrowed registry or table cannot read as clean.
assertNonEmptyScan("LSP_SERVERS registry", LSP_SERVERS.length, 26);
assertNonEmptyScan("LSP_FIXTURES registry", LSP_FIXTURES.length, 32);

const pairs = LSP_SERVERS.map((server) => ({
	id: server.id,
	fixture: selectFixtureForServer(server, LSP_FIXTURES) as Row | null,
}));
const withFixture = pairs.filter((pair) => pair.fixture !== null);

describe("LSP fixture coverage: one project fixture per registered server", () => {
	it("every server has a fixture that runs it, or a listed reason", () => {
		expect(
			catalogFixtureGaps({
				ids: pairs.map((pair) => pair.id),
				covered: new Set(withFixture.map((pair) => pair.id)),
				exempt: NO_FIXTURE,
			}),
			"add an LSP_FIXTURES row in scripts/smoke-tools.mjs that runs the server, or a reason in NO_FIXTURE",
		).toEqual([]);
	});

	it("every fixture seeds a finding, or has a listed reason", () => {
		expect(
			catalogFixtureGaps({
				ids: withFixture.map((pair) => pair.id),
				covered: new Set(
					withFixture
						.filter(
							({ fixture }) =>
								fixture?.lspGateMarker || fixture?.auxiliarySourceMatch,
						)
						.map((pair) => pair.id),
				),
				exempt: NO_SEEDED_FINDING,
			}),
			"give the fixture an lspGateMarker (or auxiliarySourceMatch), or a reason in NO_SEEDED_FINDING",
		).toEqual([]);
	});

	it("a fallback server is not covered by the fixture of the server it replaces", () => {
		// Recurrence (#6498): the old guard read csharp's `.cs` row as
		// OmniSharp's coverage.
		const csharpOnly = LSP_FIXTURES.filter(
			(row: Row & { serverId?: string }) => row.serverId !== "omnisharp",
		);
		const omnisharp = LSP_SERVERS.find((server) => server.id === "omnisharp");
		if (!omnisharp) throw new Error("omnisharp left the registry");
		expect(selectFixtureForServer(omnisharp, csharpOnly)).toBeNull();
	});

	it("no listed reason outlives its gap", () => {
		const ids = LSP_SERVERS.map((server) => server.id);
		expect(staleExemptions(ids, NO_FIXTURE)).toEqual([]);
		expect(staleExemptions(ids, NO_SEEDED_FINDING)).toEqual([]);
		// A reason for a server that has a fixture now is a stale one.
		expect(
			withFixture.filter((pair) => NO_FIXTURE.has(pair.id)).map((p) => p.id),
		).toEqual([]);
		expect(
			withFixture
				.filter(
					({ id, fixture }) =>
						NO_SEEDED_FINDING.has(id) && fixture?.lspGateMarker,
				)
				.map((p) => p.id),
		).toEqual([]);
	});
});
