/**
 * The runner registry, the replay descriptors, the committed fixtures and the
 * re-capture manifest name one population (#5951).
 *
 * `smoke-fixture-coverage.test.ts` ties the registry to the captured fixtures
 * (a registered runner has one or an exemption; a fixture belongs to a
 * registered runner), and `captured-real-output.test.ts` ties the fixtures to
 * `RUNNER_DESCRIPTORS` in both directions. What nothing tied:
 *
 * - a descriptor's `module` and `kind`, which were typed by hand. A row whose
 *   module exports another runner, or whose kind the runner never applies to,
 *   replayed the bytes through the wrong door and passed;
 * - the manifest the nightly re-capture drives (`CAPTURES` in
 *   `scripts/capture-runner-fixtures.mjs`). A fixture committed by hand with no
 *   manifest row is never re-captured, so it stays frozen at the version it was
 *   captured from while the tool moves on: helm 4 (#4453), golangci-lint v2
 *   (#4455), vitest 5 (#5257), ast-grep 0.51.1 (#5424) and credo's exit bitmask
 *   (#5608) all reached users that way.
 *
 * Requires `npm run build` first (the registry and runner modules load as
 * compiled twins).
 */

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RunnerRegistry } from "../../../clients/dispatch/dispatcher.js";
import { registerDefaultRunners } from "../../../clients/dispatch/runners/index.js";
import { CAPTURES } from "../../../scripts/capture-runner-fixtures.mjs";
import { listCapturedOutputs } from "../../helpers/captured-runner-output.js";
import { EXEMPT } from "../../helpers/smoke-fixture-exemptions.js";
import {
	RUNNER_DESCRIPTORS,
	type RunnerDescriptor,
} from "../../helpers/runner-descriptors.js";

const runnersDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../../clients/dispatch/runners",
);

type RegisteredRunner = { id: string; appliesTo: readonly string[] };

function registeredRunners(): RegisteredRunner[] {
	const registry = new RunnerRegistry();
	registerDefaultRunners(registry);
	return registry.list() as unknown as RegisteredRunner[];
}

/**
 * Everything wrong with a descriptor table against a registry. A pure function
 * of its inputs so a synthetic registry can prove each hit fires.
 */
function descriptorProblems(
	descriptors: Readonly<Record<string, RunnerDescriptor>>,
	runners: readonly RegisteredRunner[],
	moduleExportsId: (module: string) => string | undefined,
	exempt: ReadonlySet<string>,
): string[] {
	const problems: string[] = [];
	// The registry-to-descriptor leg: a runner nothing replays is a parser no
	// captured byte has met, unless the exemption list says why none can.
	for (const runner of runners)
		if (!(runner.id in descriptors) && !exempt.has(runner.id))
			problems.push(
				`${runner.id}: registered runner with no replay descriptor and no exemption`,
			);
	for (const [id, descriptor] of Object.entries(descriptors)) {
		const runner = runners.find((candidate) => candidate.id === id);
		if (!runner) {
			problems.push(
				`${id}: descriptor for a runner the registry never registers`,
			);
			continue;
		}
		const exported = moduleExportsId(descriptor.module);
		if (exported !== id)
			problems.push(
				`${id}: module "${descriptor.module}" exports ${exported === undefined ? "no runner" : `"${exported}"`}`,
			);
		if (!runner.appliesTo.includes(descriptor.kind))
			problems.push(
				`${id}: kind "${descriptor.kind}" is not in appliesTo ${JSON.stringify(runner.appliesTo)}`,
			);
	}
	return problems;
}

/**
 * Everything wrong with the re-capture manifest against the committed fixtures
 * and the registry. A fixture with no row is frozen; a row for an unregistered
 * runner records bytes no dispatch will ever parse.
 */
function manifestProblems(
	manifest: ReadonlyArray<{ runner: string; case?: string }>,
	fixtures: ReadonlyArray<{ runner: string; caseName: string }>,
	runners: readonly RegisteredRunner[],
): string[] {
	const key = (runner: string, name: string) => `${runner}/${name}`;
	const rows = new Set(
		manifest.map((entry) => key(entry.runner, entry.case ?? "real")),
	);
	const files = new Set(
		fixtures.map((fixture) => key(fixture.runner, fixture.caseName)),
	);
	const registered = new Set(runners.map((runner) => runner.id));
	return [
		...[...files]
			.filter((name) => !rows.has(name))
			.map(
				(name) =>
					`${name}: committed fixture with no CAPTURES row, so the nightly re-capture never refreshes it`,
			),
		...[...rows]
			.filter((name) => !files.has(name))
			.map(
				(name) =>
					`${name}: CAPTURES row with no committed fixture, so a re-capture would add bytes nothing replays`,
			),
		...manifest
			.filter((entry) => !registered.has(entry.runner))
			.map(
				(entry) =>
					`${entry.runner}: CAPTURES row for a runner the registry never registers`,
			),
	];
}

async function moduleExportsId(module: string): Promise<string | undefined> {
	const loaded = (await import(`${runnersDir}/${module}.js`)) as {
		default?: { id?: unknown };
	};
	return typeof loaded.default?.id === "string" ? loaded.default.id : undefined;
}

describe("runner descriptors and the re-capture manifest are tied to the registry (#5951)", () => {
	it("every descriptor names a registered runner, its own module and a kind the runner applies to", async () => {
		const ids = new Map<string, string | undefined>();
		for (const descriptor of Object.values(RUNNER_DESCRIPTORS))
			ids.set(descriptor.module, await moduleExportsId(descriptor.module));
		expect(
			descriptorProblems(
				RUNNER_DESCRIPTORS,
				registeredRunners(),
				(module) => ids.get(module),
				new Set(EXEMPT.keys()),
			),
		).toEqual([]);
	});

	it("every committed fixture has a re-capture row and every row has a fixture, for a registered runner", () => {
		const fixtures = listCapturedOutputs().map((fixture) => ({
			runner: fixture.provenance.runner,
			caseName: fixture.caseName,
		}));
		// A walk over nothing reads as clean.
		expect(fixtures.length).toBeGreaterThan(0);
		expect(CAPTURES.length).toBeGreaterThan(0);
		expect(manifestProblems(CAPTURES, fixtures, registeredRunners())).toEqual(
			[],
		);
	});

	// Recurrence this prevents: the four census legs each passed while one
	// hand-typed field pointed the replay at the wrong runner or the wrong kind,
	// and a fixture with no manifest row aged out of date unnoticed (#5951).
	it("fires on a descriptor, a fixture or a row each tie has not seen", () => {
		const runners: RegisteredRunner[] = [
			{ id: "alpha", appliesTo: ["yaml"] },
			{ id: "beta", appliesTo: ["json", "yaml"] },
		];
		const exports = new Map([
			["alpha", "alpha"],
			["beta-mod", "alpha"],
		]);
		const lookup = (module: string) => exports.get(module);
		// The cases below each seed one hit; the registry leg gets its own at the end.
		const allExempt = new Set(["alpha", "beta"]);
		expect(
			descriptorProblems(
				{
					alpha: { module: "alpha", kind: "yaml" },
					beta: { module: "beta-mod", kind: "json" },
				},
				runners,
				lookup,
				allExempt,
			),
		).toEqual([`beta: module "beta-mod" exports "alpha"`]);
		expect(
			descriptorProblems(
				{ alpha: { module: "alpha", kind: "toml" } },
				runners,
				lookup,
				allExempt,
			),
		).toEqual([expect.stringContaining(`kind "toml" is not in appliesTo`)]);
		expect(
			descriptorProblems(
				{ ghost: { module: "alpha", kind: "yaml" } },
				runners,
				lookup,
				allExempt,
			),
		).toEqual([expect.stringContaining("never registers")]);
		expect(
			descriptorProblems(
				{ alpha: { module: "nowhere", kind: "yaml" } },
				runners,
				lookup,
				allExempt,
			),
		).toEqual([`alpha: module "nowhere" exports no runner`]);

		// A registered runner with no descriptor fails unless it is exempt, and a
		// descriptor for it clears the hit without an exemption.
		const alphaOnly = { alpha: { module: "alpha", kind: "yaml" } };
		expect(descriptorProblems(alphaOnly, runners, lookup, new Set())).toEqual([
			"beta: registered runner with no replay descriptor and no exemption",
		]);
		expect(
			descriptorProblems(alphaOnly, runners, lookup, new Set(["beta"])),
		).toEqual([]);

		expect(
			manifestProblems(
				[{ runner: "alpha" }, { runner: "ghost", case: "extra" }],
				[
					{ runner: "alpha", caseName: "real" },
					{ runner: "alpha", caseName: "hand-committed" },
				],
				runners,
			),
		).toEqual([
			expect.stringContaining("alpha/hand-committed: committed fixture"),
			expect.stringContaining("ghost/extra: CAPTURES row with no committed"),
			expect.stringContaining("ghost: CAPTURES row for a runner"),
		]);
	});
});
