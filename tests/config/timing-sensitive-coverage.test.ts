import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { toPosix } from "../../clients/path-utils.js";
// The REAL config object, not its source text: a text scan would accept a
// commented-out entry (the comment-out evasion this guard exists to block).
// NOTE the explicit `.ts` — the usual `.js` spelling would resolve to the
// gitignored COMPILED `vitest.config.js` that `npm run build` emits at the repo
// root, so this guard would silently read a stale config (verified 2026-08-12:
// commenting an entry out of the .ts left the imported list unchanged).
import vitestConfig, { wallClockBudgetInclude } from "../../vitest.config.ts";
import {
	assertNonEmptyScan,
	auditRegistry,
	listSourceFiles,
	readWalkedFiles,
} from "../support/sweep-kit.js";
import { scanElapsedTimeAssertion } from "../support/flake-shape-scan.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

// Deliberate exception, defined ONCE and used for both directions of the
// check below: these tests validate the sampler itself with synthetic
// busy-loop/yielding examples, rather than guarding a production timing budget.
const timingMeasurementOnly = ["tests/support/perf-harness.test.ts"];

// Members of the timing-sensitive lane that are NOT sampler/cpuUsage tests.
// The lane's charter is a quiet measurement window, and these files need one
// for a different timing shape: real child-process lock/barrier races whose
// scheduling budget the default fork storm eats (#2173), a forced-GC heap
// guard whose MiB deltas need a quiet host, and a worker-generation
// suspension window whose admission is timing-critical but deterministic
// (#1318). Each entry carries its reason; the reverse check below fails a
// non-sampler file that lands here without one.
const timingSensitiveNonSamplerMembers: Readonly<Record<string, string>> = {
	"tests/clients/instance-registry-lock.test.ts":
		"real child-process lock contention with a scheduling budget; unsuitable for the default fork storm (#2173)",
	"tests/clients/review-graph-retention.test.ts":
		"forced-GC heap-retention guard whose MiB deltas need a quiet host (#2073)",
	"tests/clients/review-graph-superseded-persist.test.ts":
		"worker-generation promotion held in a 400ms test-only suspension window while admitting its replacement (#1318)",
};

// Members of the wall-clock-budget lane that no detector flags. The lane runs one
// file at a time, so a member costs its full seconds on every head (#3801: 200 of
// 233 files measured nothing). Four reasons count: a real clock decides the
// verdict (the test's, or a budget inside the product), the file changes what other
// tests load, its own children fill the 4-core runner, or repeat runs beside other
// files took a case past its limit. A slow test alone is no reason.
const wallClockUndetectedMembers: Readonly<Record<string, string>> = {
	"tests/clients/agent-delete-6541.test.ts":
		"clients/gone-importers.ts stops reading importers after GONE_IMPORTERS_BUDGET_MS (300 ms), and beside two files and a busy host a case read that answer",
	"tests/clients/ast-grep-scan-ancestor-exclude.test.ts":
		"one case starts several real ast-grep children, and took 4.2 to 5.0 s of its 5 s limit beside two files",
	"tests/clients/cascade-graph-occupancy.test.ts":
		"asserts the ratio t(4N)/t(N) of two real durations (#4046)",
	"tests/clients/lsp/service-notify-cpu-liveness.test.ts":
		"samples a wedged child's CPU and asserts a lower bound on its real wedge time (#2358)",
	"tests/clients/markdownlint-api.test.ts":
		"asserts the largest event-loop delay while a wrapper child runs (#5119)",
	"tests/clients/safe-spawn-timeout-teardown.test.ts":
		"its child must install a SIGTERM handler inside the 250 ms before the teardown starts",
	"tests/clients/startup-overhead.test.ts":
		"asserts a reported start-up span against 500 ms (#1920)",
	"tests/index-5553-writer-baselines.test.ts":
		"the product drops a writer's baseline after PRE_EDIT_SPANLESS_CAPTURE_BUDGET_MS (1500 ms); beside two files the first capture passed it and the case read the drop",
	"tests/packaging-pack-manifest.test.ts":
		"its npm pack rewrites this checkout's package.json until postpack restores it, and other tests read that file",
	"tests/scripts/check-pr-body.test.ts":
		"its cases take 2.0 s alone and passed their 5 s limit beside two files on a busy host",
	"tests/scripts/guard-bash-probe.test.ts":
		"its concurrent probes use 2.8 cores, so a neighbour saves no time",
	"tests/scripts/lane-check-secondary.test.ts":
		"its concurrent runs use 3 cores, so a neighbour saves no time",
	"tests/scripts/lane-check.test.ts":
		"its concurrent runs use 2.5 cores, so a neighbour saves no time",
	"tests/scripts/local-nightly-process.test.ts":
		"scripts/local-nightly.mjs dies on a signal that lands between its engine start and its handlers; a busy host widens that gap (#3801)",
	"tests/scripts/mutate.test.ts":
		"rewrites compiled modules of this checkout, which a file beside it may import",
	"tests/scripts/pre-push-lock-admission.test.ts":
		"its cases take 1.6 s alone and passed their 5 s limit beside two files on a busy host",
	"tests/scripts/pre-push-targeted-tests.test.ts":
		"its cases take 2.8 s alone and passed their 5 s limit beside two files on a busy host",
	"tests/scripts/prove-diff.test.ts":
		"--test-timeout-minutes ends a real runner, and the concurrent runs use 2 cores",
	"tests/scripts/red-on-base.test.ts":
		"its concurrent runs use 2.7 cores, so a neighbour saves no time",
	"tests/scripts/rpc-load-check-spawn.test.ts":
		"each of 24 runs has a 5 s wall budget that is the verdict, and the retry case uses 4 s of it",
	"tests/scripts/smoke-tools-self-test.test.ts":
		"asserts the harness's measured milliseconds: a primary under 1000, a warm-up over 3500 (#6475)",
	"tests/scripts/stryker-diff.test.ts":
		"its Stryker runs use 2.2 cores and end at a 30 s bound, which they passed beside two files",
};

// Self-exclusion: this meta-test must not match ITSELF. It searches for the
// very markers that define a timing-sensitive test, so the marker literals are
// split and re-joined at runtime — spelled out in full, this file would report
// itself as an unphased timing-sensitive test.
const samplerHelper = "measureMaxSyncBlock" + "Ms";
const cpuUsageCall = "process." + "cpuUsage(";

/** Every `*.test.ts` under `dir`, through the shared walker (#3082): this file
 *  used to hand-roll the identical recursive `readdirSync` walk. */
function testFiles(dir: string): string[] {
	return listSourceFiles(dir, { extensions: [".ts"] }).filter((file) =>
		file.endsWith(".test.ts"),
	);
}

/** The `include` list of the "timing-sensitive" project, read from the live config. */
function timingSensitiveInclude(): string[] {
	const projects: unknown = vitestConfig.test?.projects;
	if (!Array.isArray(projects)) {
		throw new Error(
			"vitest.config.ts default export has no test.projects array",
		);
	}
	const project = projects
		.map(
			(entry) =>
				(entry as { test?: { name?: unknown; include?: unknown } })?.test,
		)
		.find((test) => test?.name === "timing-sensitive");
	if (!project)
		throw new Error('vitest.config.ts has no project named "timing-sensitive"');
	const include = project.include;
	if (!Array.isArray(include) || include.length === 0) {
		throw new Error('the "timing-sensitive" project has no include list');
	}
	return include.map((entry) => toPosix(String(entry)));
}

/**
 * Detect by IMPORT/USAGE, not by assertion shape: a regex over the assertion
 * (`expect(<name>).…`, or a hardcoded `cpuMs` variable) is defeated by renaming
 * the variable or adding an expect message. A file counts as timing-sensitive
 * when it pulls the event-loop-occupancy sampler out of the perf harness, or
 * samples process CPU time directly.
 *
 * Out of scope on purpose: plain wall-clock `toBeLessThan` budgets. Those are
 * not measured by the sampler and are not what the timing-sensitive project's
 * quiet phase exists to protect; folding them in would sweep in most of the
 * suite for no contention benefit.
 */
function isTimingSensitive(source: string): boolean {
	const importsSampler = new RegExp(
		String.raw`import\s*(?:[\w$]+\s*,\s*)?\{[^}]*\b${samplerHelper}\b[^}]*\}\s*from\s*["'][^"']*perf-harness[^"']*["']`,
	).test(source);
	return importsSampler || source.includes(cpuUsageCall);
}

describe("timing-sensitive Vitest project coverage", () => {
	it(
		"phases every sync-block-sampler and process.cpuUsage budget test",
		() => {
			const included = timingSensitiveInclude();
			// readWalkedFiles: a path that vanished between the walk and the read is
			// out of the population, not a finding (#3082).
			const timingFiles = readWalkedFiles(
				testFiles(path.join(repoRoot, "tests")),
			)
				.filter(({ source }) => isTimingSensitive(source))
				.map(({ file }) => toPosix(path.relative(repoRoot, file)));
			// Calibration: 14 sampler/CPU-usage tests on 2026-08-26; half is 7.
			assertNonEmptyScan("timing-sensitive detection", timingFiles.length, 7);

			// Reverse check: a renamed or deleted test must not leave a dead glob
			// behind — a stale entry silently stops phasing anything at all.
			const dead = [...included, ...timingMeasurementOnly].filter(
				(file) => !fs.existsSync(path.join(repoRoot, file)),
			);
			expect(
				dead,
				"timing-sensitive include entries must exist on disk",
			).toEqual([]);

			const unexpected = timingFiles.filter(
				(file) =>
					!included.includes(file) &&
					!timingMeasurementOnly.includes(file) &&
					// A sampler test phased in the fully serialized wall-clock-budget
					// lane is quieter than this lane promises, not unphased
					// (#2886 round 2: performance-report-occupancy keeps its sampler
					// row there beside its deterministic yield-count row).
					!wallClockBudgetInclude.includes(file),
			);
			expect(
				unexpected,
				"sampler/cpuUsage tests must be in timingSensitiveInclude",
			).toEqual([]);

			const staleExceptions = timingMeasurementOnly.filter(
				(file) => !timingFiles.includes(file),
			);
			expect(
				staleExceptions,
				"escape-hatch entries must still be sampler/cpuUsage tests",
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Reverse check (#2933 round 2, F2): every entry must still be a timing test
	// or a documented member. Without this, adding a file that measures nothing
	// is green and the lane roster rots, which is how the serialized lane grew to
	// 233 files (#3801). The read also reds an entry whose file is gone (#1920).
	it.each([
		{
			lane: "timing-sensitive",
			included: timingSensitiveInclude(),
			measures: isTimingSensitive,
			exemptions: timingSensitiveNonSamplerMembers,
		},
		{
			lane: "wall-clock-budget",
			included: wallClockBudgetInclude,
			measures: (source: string) =>
				isTimingSensitive(source) ||
				scanElapsedTimeAssertion("", source).length > 0,
			exemptions: wallClockUndetectedMembers,
		},
	])("$lane entries measure time or are documented members", (roster) => {
		const audit = auditRegistry({
			sweepName: `${roster.lane} lane roster`,
			flagged: roster.included.filter(
				(file) =>
					!roster.measures(fs.readFileSync(path.join(repoRoot, file), "utf8")),
			),
			registered: [],
			exemptions: roster.exemptions,
			minReasonLength: 15,
			remediation:
				"Document why the file needs the lane (the clock read that decides its verdict, or the cores its children use), or remove it from the lane.",
		});
		expect(audit.unaccounted).toEqual([]);
		expect(audit.staleExemptions).toEqual([]);
		expect(audit.reasonlessExemptions).toEqual([]);
	});
});
