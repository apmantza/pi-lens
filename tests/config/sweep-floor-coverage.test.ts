import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	auditRegistry,
	listSourceFiles,
	readWalkedFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const TESTS_ROOT = path.join(REPO_ROOT, "tests");
const SELF = "tests/config/sweep-floor-coverage.test.ts";

/**
 * Sweep shape requires both an enumeration and an emptiness assertion. The
 * production-symbol list remains an intent exception for registries whose
 * walk is not syntactically obvious. Static detection is evadable by
 * construction; this catches natural shapes, while the exception list catches
 * intent. Exported as a pure function (source in, boolean out) so the
 * emptiness alternation can be unit-tested against literal snippets, not
 * only inferred from a whole-tree census.
 * Floor-call registration matches over comment/string-blanked source so
 * a call named only in prose cannot self-register (#2710; AGENTS.md
 * shape 38, #2693 r2 F1).
 */
export function looksSweepShaped(source: string): boolean {
	const enumerates =
		/(?:fs\.readdirSync|(?<![A-Za-z0-9_$])readdirSync|fs\.promises\.readdir|(?<![A-Za-z0-9_$.])readdir(?!Sync)|globSync|listSourceFiles|clientSourceFiles|walkFiles)/.test(
			source,
		) ||
		/(?:assertNonEmptyScan|auditRegistry|scanDualInstanceImports|LSP_SERVERS|LSP_FIXTURES|ALL_FORMATTERS|DYNAMIC_OR_EXEMPT|isTimingSensitive|scanHostEventShapeViolations)/.test(
			source,
		);
	// #2088 fix round 3, R1: the mainstream `expect(x.length).toBe(0)`
	// spelling (14 existing test files use it) was missing from this
	// alternation, so a sweep written that way never registered as
	// sweep-shaped at all -- invisible to the meta-sweep, not merely
	// unfloored.
	const empties =
		/\.toEqual\(\s*\[\s*\]\s*\)|\.toHaveLength\(\s*0\s*\)|\.toStrictEqual\(\s*\[\s*\]\s*\)|\.length\s*\)\s*\.toBe\(\s*0\s*\)/.test(
			source,
		);
	return enumerates && empties;
}

/**
 * Does this sweep-shaped file make a real sweep-kit floor call? #2710:
 * matched over stripSource-blanked source (AGENTS.md shape 38; the
 * raw-vs-blanked mismatch #2693 r2 F1 fixed in the runner-spawn-cwd sweep)
 * so a helper name quoted in a comment or string cannot register a file
 * that never called it.
 */
function isRegisteredFloorSource(source: string): boolean {
	const stripped = stripSource(source);
	return (
		/assertNonEmptyScan\s*\(/.test(stripped) ||
		/auditRegistry\s*\(\s*\{[\s\S]*?\bminScanned\s*:/.test(stripped)
	);
}

/** The sweep-shaped population, each with the source this scan already read —
 *  one read per file, so the floor check below cannot see a different tree
 *  than the shape check did. */
function sweepShapeFiles(): Array<{ file: string; source: string }> {
	const walked = listSourceFiles(TESTS_ROOT, { extensions: [".ts"] })
		.filter((file) => file.endsWith(".test.ts"))
		.filter((file) => relativePosix(REPO_ROOT, file) !== SELF);
	// readWalkedFiles, not readFileSync: a path that vanished between the walk
	// and the read is out of the population, not a finding (#3082).
	return readWalkedFiles(walked).filter(({ source }) =>
		looksSweepShaped(stripSource(source)),
	);
}

const DECLARED_EXCEPTIONS: Readonly<Record<string, string>> = {
	// #5960 r3 (F7): the nested-copy skip reads two named real rows (prisma,
	// typescript) through LSP_FIXTURES. It walks no population, and its empty
	// checks assert the probe's own silence, not a directory or fixture sweep.
	// #6506: the readdir calls read one private folder this case itself made;
	// there is no source population to floor.
	"tests/clients/lsp/opengrep-private-root.test.ts":
		"private-folder behaviour cases; its readdir checks what one run wrote and left, not a source population sweep",
	// #6550: the readdir lists the marks that one git command left behind.
	"tests/clients/untrusted-git-programs.test.ts":
		"behaviour table over git commands; its readdir reads one scratch folder of marks, not a source population sweep",
	"tests/scripts/clean-signal.test.ts":
		"single-row lookups of two real LSP fixtures by language (prisma, typescript), no population walk; the empty checks are the probe's own silence assertions",
	// #5411: an outcome table over four report-scanning clients. Its readdir
	// census asks whether one run left a report directory behind in its own
	// scratch parent, so there is no source population to floor.
	"tests/clients/report-scan-outcomes.test.ts":
		"behavior table over four report clients; its readdir checks one scratch parent for leftovers, not a source population sweep",
	// #5594: the overlay seam's behaviour table. Its readdir checks that one run
	// left nothing in its own scratch parent, so there is no source population.
	// #6775: the Go copy's behaviour cells. Their readdir lists what one run
	// held, or left, in its own scratch package.
	"tests/clients/dispatch/runners/excluded-file-6741.test.ts":
		"runner behaviour cells; its readdir lists one scratch Go package and the copy a run made of it, not a source population sweep",
	"tests/index-5553-staged-delta-gate.test.ts":
		"commit-gate behaviour cells; its readdir lists one scratch Go package while a copy is open (#6775), not a source population sweep",
	// #5621: the seed-copy behaviour cells. Their readdir checks that one failed
	// copy write left no `pi-lens-seed-*` file in its own scratch repo.
	"tests/clients/dispatch/seed-content-mode-5621.test.ts":
		"behavior cells over the seed-copy writer; its readdir checks one scratch repo for a leftover copy after a failed write, not a source population sweep",
	"tests/clients/dispatch/runners/ignore-anchor.test.ts":
		"behavior table over the config-overlay seam; its readdir checks one scratch parent for leftovers after a run, not a source population sweep",
	"tests/clients/ast-grep-rule-regex-budget.test.ts":
		"rule YAML corpus enumeration, not a production population sweep",
	"tests/config/lsp-idle-eviction-registry.test.ts":
		"LSP registry policy census; its registry-specific boundary tests are not a sweep-kit floor",
	"tests/config/github-token-write-gates.test.ts":
		"workflow population governance sweep; its own detector is not a production registry sweep",
	// #2725: two-direction set equality over every .d.mts/.mjs sibling pair; the
	// failure list is the whole registry and there are no exemptions by design.
	"tests/config/dmts-export-drift.test.ts":
		"set equality over sibling pairs, no exemption table to audit",
	"tests/clients/dispatch/format-smoke-style-contract.test.ts":
		"contract fixture assertions, not a registered-or-fail source population sweep",
	"tests/clients/formatter-probe-commands.test.ts":
		"direct formatter probe behavior tests; the formatter registry sweep is formatter-policy-consistency",
	"tests/clients/dispatch/runners/javac-build-descriptor-gate.test.ts":
		"javac runner behaviour cells; readdirSync asserts the output folders a run left, not a source population",
	"tests/clients/formatters.test.ts":
		"formatter marker parity assertion; formatter registry coverage is tested by formatter-policy-consistency",
	"tests/clients/runtime-tool-result.test.ts":
		"runtime seam behavior cases; filesystem counters verify re-detection, not a population sweep",
	"tests/clients/sg-runner.test.ts":
		"fault-injection cases enumerate one real temporary namespace seam; the test asserts cleanup for each setup operation, not a source population sweep",
	"tests/support/tmp-root-teardown.test.ts":
		"lists the private tmpdir of one child Vitest run to assert what its forks left behind; a fixture-behaviour check, not a registered-or-fail source population sweep (#2912)",
	"tests/clients/language-policy.test.ts":
		"policy unit cases over synthetic language definitions, not a production walk",
	"tests/clients/lsp/lsp-primary-reachability.test.ts":
		"synthetic candidate-routing behavior tests; server population coverage is lsp-fixture-coverage",
	"tests/clients/lsp/docker-official-fallback.test.ts":
		"docker-official acquisition and argv behavior matrix; the registry/admission population is guarded by lsp-gate-population, lsp-fixture-coverage and the idle-eviction census",
	"tests/clients/lsp/lsp-registry-consistency.test.ts":
		"registry relation assertions without a blindable source walk",
	"tests/clients/lsp/server-policy.test.ts":
		"server policy behavior cases, not the LSP fixture population sweep",
	// #5937: a pass-through recorder over node:fs/promises readdir; one cell
	// asserts a TypeScript boundary probe lists nothing on one fixture dir.
	"tests/clients/lsp/root-walk-hops-5814.test.ts":
		"root-walk probe-count cells over a fixture tree; its readdir recorder asserts one boundary probe made no listing (#5937), not a production population sweep",
	"tests/clients/ephemeral-root.test.ts":
		"temporary-checkout behavior cases (#1129); it lists one fixture checkout and one sweep directory, not a source population sweep",
	"tests/tools/path-glob-5371-reader.test.ts":
		"reader behaviour cells over temp trees (#5371); its readdir spy and empty-result assertions probe one function, not a production population sweep",
	"tests/tools/lens-diagnostics.test.ts":
		"diagnostic projection behavior cases, not a production population sweep",
	"tests/clients/ast-grep-rule-precedence-followups.test.ts":
		"rule precedence fixtures, not a production population sweep",
	"tests/clients/atomic-write.test.ts":
		"atomic-write behavior cases, not a production population sweep",
	"tests/clients/bounded-pid-file-lock.test.ts":
		"lock behavior cases; it lists one lock directory and asserts an empty " +
		"degradation ledger, not a production population sweep",
	// #6772: node:fs refuses the listing of named folders.
	"tests/clients/dependency-checker-scan-project-cycles.test.ts":
		"mocks node:fs readdir for EACCES fault-injection cases (#6772); its empty-result assertions probe one gate, not a production population sweep",
	"tests/clients/bundled-resource-health.test.ts":
		"mocks node:fs's readdirSync for one EACCES fault-injection case and asserts notify/degradation counts with toHaveLength(0); not a registered-or-fail production population sweep (#2636, same shape as skills-resolver.test.ts below)",
	"tests/clients/bus-producer-coverage.test.ts":
		"bus contract cases, not a registered-or-fail population sweep",
	"tests/clients/coderabbit-ast-grep-rules.test.ts":
		"rule fixtures, not a production population sweep",
	"tests/clients/debug-heap.test.ts":
		"heap diagnostic cases, not a production population sweep",
	"tests/clients/delivery-surface-ratchet.test.ts":
		"carries its own declared floor at the 'ratchet floor: at least one " +
		"advisory-marker file detected' check (count >= 3)",
	"tests/clients/deps-centralization.test.ts":
		"dependency relation cases, not a production population sweep",
	"tests/clients/diagnostic-dispositions.test.ts":
		"disposition cases, not a production population sweep",
	"tests/clients/dispatch/dispatch-coverage.test.ts":
		"dispatch relation cases; its stale-entry check is not a population sweep",
	"tests/clients/dispatch/runners/ast-grep-rule-tests.test.ts":
		"rule fixtures, not a production population sweep",
	"tests/clients/dispatch/runners/ast-grep-rule-validity.test.ts":
		"rule fixtures, not a production population sweep",
	"tests/clients/dispatch/runners/ast-grep-tsx-coverage.test.ts":
		"rule fixtures, not a production population sweep",
	"tests/clients/dispatch/runners/garbage-battery.test.ts":
		"runner fixtures, not a production population sweep",
	"tests/clients/dispatch/runners/helm-render.test.ts":
		"render fixtures, not a production population sweep",
	"tests/clients/dispatch/runners/parsed-nothing-sweep.test.ts":
		"runner outcome cases, not a production population sweep",
	"tests/clients/dispatch/runners/run-outcome-ratchet.test.ts":
		"runner outcome cases; its out-of-tree spawn census (#5308) carries its " +
		"own scanned/flagged floors in the same file",
	"tests/clients/extension-terminal-silence.test.ts":
		"terminal behavior cases, not a production population sweep",
	"tests/clients/gzip-stage-write.test.ts":
		"gzip stage cases, not a production population sweep",
	"tests/clients/log-cleanup.test.ts":
		"log retention and rotation behavior cases over a fixture home (#5702, #5771); its readdirSync lists one scratch session dir and the toEqual([]) assertions are on one run's invalid-value list, not a production population sweep",
	"tests/clients/installer/install-lock.test.ts":
		"lock behavior cases; it lists one lock directory and asserts an empty " +
		"degradation ledger, not a production population sweep",
	"tests/clients/installer/managed-tool-refresh-strategies.test.ts":
		"refresh behaviour cases over a fixture home; its readdirSync lists that one home's bin for leftover stage directories, not a production population sweep (#6509)",
	"tests/clients/installer/opengrep-pack-refresh-4765.test.ts":
		"refresh behavior cases; it lists the rule-pack cache directory once to assert no " +
		"candidate file outlives a refresh, not a production population sweep",
	"tests/clients/installer/archive-install.integration.test.ts":
		"archive install behavior cases; its #5701 cases list the tools directory once to assert no " +
		"partial download outlives a failed stream, not a production population sweep",
	"tests/clients/instance-reaper-prune-concurrency.test.ts":
		"concurrency cases, not a production population sweep",
	"tests/clients/instance-reaper-backstop.test.ts":
		"reaper behavior cases; one case lists its own fixture home's backstop " +
		"lock directory and asserts a settled sweep left no canonical or " +
		"quarantine name (#4581), not a production source-population sweep",
	// #5699: these four pass the built-in catalog (`LSP_SERVERS`) to the reaper
	// as its required `getServers` argument. The symbol alone made the census
	// read them as registry sweeps; none enumerates the registry.
	"tests/clients/instance-reaper-pid-reuse.test.ts":
		"real-process reaper behavior cases; LSP_SERVERS is only the catalog " +
		"handed to the sweep (#5699), not a production source-population sweep",
	"tests/clients/system32-exe-seam-fold.test.ts":
		"Windows launch-form cells over the real reaper; LSP_SERVERS is only the " +
		"catalog handed to the sweep and the spared forms expect no taskkill " +
		"(#5699), not a production source-population sweep",
	"tests/clients/instance-reaper-unref.test.ts":
		"reaper spawn-unref behavior cases; LSP_SERVERS is only the catalog " +
		"handed to the sweep (#5699), not a production source-population sweep",
	"tests/support/pi-session.test.ts":
		"tier-2 session helper contract cases; LSP_SERVERS is only the catalog " +
		"handed to one sweep call (#5699), not a production source-population sweep",
	"tests/clients/instance-registry-lock.test.ts":
		"lock behavior cases; it lists one lock directory and asserts an empty " +
		"degradation ledger, not a production population sweep",
	"tests/clients/instance-registry.test.ts":
		"registry behavior cases, not a production population sweep",
	"tests/clients/lsp/edits-rename-alias.test.ts":
		"rename behavior cases: it lists one fixture directory to read the " +
		"names a rename left, not a production population sweep",
	"tests/clients/lsp/edits.test.ts":
		"edit behavior cases, not a production population sweep",
	"tests/clients/lsp/ruby-drive-dirs.test.ts":
		"path behavior cases, not a production population sweep",
	"tests/clients/pi-host-contract.test.ts":
		"host contract cases, not a production population sweep",
	"tests/clients/project-data-dir-slug.test.ts":
		"data-dir naming and adoption cases (#4689 r5): it lists one fixture " +
		"data dir and asserts a migration drain is empty, not a production " +
		"population sweep",
	"tests/clients/project-diagnostics/scanner.test.ts":
		"scanner behavior cases, not a production population sweep",
	"tests/clients/project-snapshot.test.ts":
		"snapshot behavior cases, not a production population sweep",
	"tests/clients/project-snapshot-cross-process.test.ts":
		"cross-process project-snapshot cases; it lists one cache directory's stage files and asserts none are left, not a production population sweep",
	"tests/clients/recent-touches.test.ts":
		"touch behavior cases, not a production population sweep",
	"tests/clients/review-graph-git-stamp.test.ts":
		"graph behavior cases, not a production population sweep",
	"tests/clients/review-graph-superseded-persist.test.ts":
		"persistence behavior cases, not a production population sweep",
	"tests/clients/session-state-store.test.ts":
		"store behavior cases, not a production population sweep",
	"tests/clients/opaque-home-root-4905.test.ts":
		"passes a pass-through spy over fs.promises.readdir and asserts a listing count of 0 for one fixture session root (#4905); behavior cases over a fixture tree, not a production population sweep",
	"tests/clients/skills-resolver.test.ts":
		"mocks node:fs's readdirSync for one EACCES fault-injection case and asserts notify/degradation counts with toHaveLength(0); not a registered-or-fail production population sweep",
	"tests/clients/tree-sitter-879-post-filters.test.ts":
		"tree-sitter behavior cases, not a production population sweep",
	"tests/clients/tree-sitter-query-loader.test.ts":
		"mocks node:fs's readdirSync to fault-inject the bundled tree-sitter-queries root and asserts notify/degradation counts with toHaveLength(0); not a registered-or-fail production population sweep (#2636, same shape as skills-resolver.test.ts)",
	"tests/clients/tree-sitter-cache-stats-astgrep-coverage.test.ts":
		"tree-sitter behavior cases, not a production population sweep",
	"tests/scripts/smoke-linter-events.test.ts":
		"walks a scratch tree for snapshotTree cases and checks every declared row by name; a behavior case, not a production population sweep (#6475)",
	"tests/scripts/local-nightly-process.test.ts":
		"lists the marker files one run.sh wrote into its scratch volume; a behavior case, not a production population sweep (#6498)",
	"tests/scripts/provision-lsp-servers.test.ts":
		"lists the links one recipe left in its scratch tool tree; a behavior case, not a production population sweep (#6498)",
	"tests/host-sdk-type-only.test.ts":
		"host type cases, not a production population sweep",
	"tests/packaging.test.ts":
		"packaging behavior cases, not a production population sweep",
	"tests/mcp/harness-socket-teardown.test.ts":
		"lists one harness-owned TMPDIR root after dispose() and asserts no " +
		"socket remains (#4353); a behavior case over a fixture root, not a " +
		"production population sweep",
	"tests/scripts/guard-bash-probe.test.ts":
		"corpus-runner behavior cases over fixture rows and stub hooks (#4071), " +
		"not a production source-population sweep",
	"tests/scripts/exec-isolation.test.ts":
		"checks a freshly created temp directory is empty, not a production " +
		"population sweep",
	"tests/scripts/ci-verdict.test.ts":
		"enumerates .github/workflows/*.yml job names for gating/advisory " +
		"classification (#2618 F3) -- an external CI-contract governance " +
		"walk, not a clients/ production module registry sweep",
	"tests/scripts/lane-check.test.ts":
		"asserts empty failedFiles/scratch results of CLI fixture runs " +
		"(toEqual([])); behavior cases, not a production population sweep",
	"tests/scripts/prove-diff.test.ts":
		"lists one TMPDIR-scoped scratch directory of a CLI fixture run and " +
		"asserts it is empty after cleanup; not a production population sweep",
	"tests/scripts/red-on-base.test.ts":
		"lists one TMPDIR-scoped scratch directory of a CLI fixture run and " +
		"asserts it is empty after cleanup; not a production population sweep",
	"tests/scripts/stryker-diff.test.ts":
		"fake-Stryker fixture; linkRealNodeModules enumerates the local " +
		"node_modules install and the emptiness assertions are on mapRelatedTests " +
		"result sets (behavior cases), not a production source-population sweep",
	"tests/scripts/no-hardcoded-machine-paths.test.ts":
		"carries its own declared floor at the 'scans a nonzero number of " +
		"script files' check (files.length > 10)",
	"tests/scripts/rollup-changelog.test.ts":
		"changelog behavior cases, not a production population sweep",
	"tests/skills/skill-doc-drift.test.ts":
		"skill documentation cases, not a production population sweep",
	"tests/index-4483-late-baseline.test.ts":
		"lists one fixture project's folder and asserts that no copy of the old " +
		"text is left; behavior cases, not a production population sweep",
	"tests/typescript-runtime-free.test.ts":
		"runtime dependency cases, not a production population sweep",
};

describe("registered-or-fail sweep floors", () => {
	it(
		"every sweep-shaped test uses sweep-kit or declares a reason",
		() => {
			const shaped = sweepShapeFiles();
			const files = shaped.map(({ file }) => relativePosix(REPO_ROOT, file));
			const registered = shaped
				.filter(({ source }) => isRegisteredFloorSource(source))
				.map(({ file }) => relativePosix(REPO_ROOT, file));
			const scannedCount = listSourceFiles(TESTS_ROOT, {
				extensions: [".ts"],
			}).filter((file) => file.endsWith(".test.ts")).length;
			const audit = auditRegistry({
				sweepName: "sweep-floor meta-sweep",
				flagged: files,
				registered,
				exemptions: DECLARED_EXCEPTIONS,
				// Calibration: 831 test files walked on 2026-08-27 (fix round 3, #2088
				// R1: the `.length).toBe(0)` alternation added above pulled 3 more
				// already-registered sweep files into the census); half is 416,
				// rounded up to the documented 420 floor.
				scannedCount,
				minScanned: 420,
				// Calibration: this census flags 58 sweep-shaped files on 2026-08-27
				// (fix round 3) -- 13 registered via assertNonEmptyScan/minScanned, 45
				// declared exceptions. Half of 58 rounded up is 29. Earlier figures (28
				// for a census of 55) were accurate as of round 2 but went stale the
				// moment the R1 regex fix changed what counts as sweep-shaped.
				// Recalibrate by reading this test's OWN measured numbers, not by
				// copying a figure from a comment or a PR body.
				minFlagged: 29,
				minReasonLength: 20,
			});
			expect(audit.problems, audit.problems.join("\n")).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);
});

describe("looksSweepShaped emptiness detection (#2088 fix round 3, R1)", () => {
	const enumerateLine = "for (const f of fs.readdirSync(dir)) { use(f); }";

	// Mutation-proof: the R1 fix from a census of 55 to 58 pulled in files
	// spelled exactly this way (grep confirms 14 existing test files use
	// `expect(x.length).toBe(0)`). Deleting the new alternative from the
	// `empties` regex above must red this exact case.
	it("recognizes the expect(x.length).toBe(0) spelling", () => {
		const source = `${enumerateLine}\nexpect(violations.length).toBe(0);`;
		expect(looksSweepShaped(source)).toBe(true);
	});

	// #4104 F4: the repo-wide walker is an enumeration. A sweep that walks
	// through walkFiles and asserts emptiness is sweep-shaped, so a support
	// module with that walk is not invisible to the floor-coverage census.
	it("recognizes a walkFiles enumeration (#4104 F4)", () => {
		const source = `const files = walkFiles(ROOT, () => true, () => {});\nexpect(files).toEqual([]);`;
		expect(looksSweepShaped(source)).toBe(true);
	});

	it("still recognizes the three previously-supported spellings", () => {
		expect(
			looksSweepShaped(`${enumerateLine}\nexpect(violations).toEqual([]);`),
		).toBe(true);
		expect(
			looksSweepShaped(`${enumerateLine}\nexpect(violations).toHaveLength(0);`),
		).toBe(true);
		expect(
			looksSweepShaped(
				`${enumerateLine}\nexpect(violations).toStrictEqual([]);`,
			),
		).toBe(true);
	});

	it("does not flag an enumeration with no emptiness assertion at all", () => {
		expect(
			looksSweepShaped(`${enumerateLine}\nexpect(violations.length).toBe(3);`),
		).toBe(false);
	});

	it("does not flag an emptiness assertion with no enumeration", () => {
		expect(looksSweepShaped("expect(x.length).toBe(0);")).toBe(false);
	});
});

describe("floor-call registration over blanked source (#2710)", () => {
	// Red-first proof for the #2710 recurrence: a sweep file whose only
	// floor-call mention lives in a comment or a string must stay
	// unregistered, and the same file with a real call must register. The
	// file-level fixture drives the same walk/detect/register/audit
	// pipeline as the meta-sweep above over real fixture files on disk.
	const commentOnlyFixture = [
		`import * as fs from "node:fs";`,
		`import { assertNonEmptyScan } from "../support/sweep-kit.js";`,
		`describe("fixture", () => {`,
		`\tit("scans", () => {`,
		`\t\t// Registered via assertNonEmptyScan("fixture", files.length);`,
		`\t\tconst files = fs.readdirSync(dir);`,
		`\t\texpect(violations).toEqual([]);`,
		`\t});`,
		`});`,
		`const note = "quoted: assertNonEmptyScan(x)";`,
	].join("\n");
	const realCallFixture = [
		`import * as fs from "node:fs";`,
		`import { assertNonEmptyScan } from "../support/sweep-kit.js";`,
		`describe("fixture", () => {`,
		`\tit("scans", () => {`,
		`\t\tconst files = fs.readdirSync(dir);`,
		`\t\texpect(violations).toEqual([]);`,
		`\t\tassertNonEmptyScan("fixture", files.length);`,
		`\t});`,
		`});`,
	].join("\n");

	it("does not register a floor call named only in a comment", () => {
		expect(
			isRegisteredFloorSource(`// registered via assertNonEmptyScan("x", 1);`),
		).toBe(false);
	});

	it("does not register a floor call quoted inside a string", () => {
		expect(
			isRegisteredFloorSource(
				`const note = "call assertNonEmptyScan(x) here";`,
			),
		).toBe(false);
	});

	it("registers a real assertNonEmptyScan floor call", () => {
		expect(isRegisteredFloorSource(`assertNonEmptyScan("x", 1);`)).toBe(true);
	});

	it("registers a real auditRegistry minScanned floor call", () => {
		expect(
			isRegisteredFloorSource(
				`const audit = auditRegistry({ flagged, minScanned: 420 });`,
			),
		).toBe(true);
	});

	it(
		"reports a prose-only fixture sweep file uncovered and passes a real call",
		() => {
			const root = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-sweep-floor-2710-"),
			);
			try {
				fs.writeFileSync(
					path.join(root, "comment-only.test.ts"),
					commentOnlyFixture,
				);
				fs.writeFileSync(path.join(root, "real-call.test.ts"), realCallFixture);
				const flagged = listSourceFiles(root, { extensions: [".ts"] }).filter(
					(file) =>
						looksSweepShaped(stripSource(fs.readFileSync(file, "utf8"))),
				);
				expect(flagged.map((file) => relativePosix(root, file))).toEqual([
					"comment-only.test.ts",
					"real-call.test.ts",
				]);
				const registered = flagged.filter((file) =>
					isRegisteredFloorSource(fs.readFileSync(file, "utf8")),
				);
				const audit = auditRegistry({
					sweepName: "#2710 fixture sweep",
					flagged: flagged.map((file) => relativePosix(root, file)),
					registered: registered.map((file) => relativePosix(root, file)),
					exemptions: {},
				});
				expect(audit.unaccounted).toEqual(["comment-only.test.ts"]);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
});
