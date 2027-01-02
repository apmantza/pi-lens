/**
 * Test Runner Client for pi-lens
 *
 * Detects test files and runs them on write/edit to provide
 * immediate test feedback to the AI agent.
 *
 * Supports: vitest, jest, pytest, go, cargo, dotnet, gradle, maven, rspec,
 * minitest, phpunit, mix (extensible to more)
 *
 * Design: File-level targeted testing — only runs tests for the
 * specific file being edited, not the entire suite.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { BoundedFifoMap } from "./bounded-cache.js";
import { readBoundedFile, readRegularFileHead } from "./bounded-file-read.js";
import { emitBounded } from "./bounded-telemetry.js";
import {
	LEDGER_FIELD_MAX,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import { minimatch } from "./deps/minimatch.js";
import { createSubsystemLogger } from "./extension-log.js";
import {
	detectFileKind,
	DOTNET_CSHARP_ROOT_MARKERS,
	type FileKind,
} from "./file-kinds.js";
import { isTestRolePath } from "./file-role.js";
import { resolveLanguage } from "./language-registry.js";
import { resolveLanguageRootForFile } from "./language-profile.js";
import {
	findGlobalBinary,
	findLocalBinAt,
	localBinPath,
} from "./package-manager.js";
import { PathKeyedMap } from "./path-keyed-map.js";
import {
	augmentPythonEnvironment,
	detectPythonEnvironment,
} from "./python-environment.js";
import {
	basenameForShape,
	direntsHaveMarkerGlobMatch,
	findNearestMarkerRootDetailed,
	type MarkerRootResult,
	isRealGitMarker,
	isUnderDir,
	normalizeEphemeralMapKey,
	normalizeMapKey,
	pathsEqual,
	isAbsoluteFilePath,
	realpathOrResolve,
	relativeInside,
	toPosix,
	toProjectRelativePath,
} from "./path-utils.js";
import { findNearestDirWithAnyBasename } from "./workspace-topology.js";
import { findCommandOnPath } from "./command-path.js";
import { goPackageArg } from "./go-client.js";
import { readProjectJson } from "./json-cache-read.js";
import { isMeasuredDuration, toMeasuredDurationMs } from "./run-duration.js";
import { safeSpawnAsync } from "./safe-spawn.js";
import { scannerReportParentDir } from "./scanner-temp-root.js";
import { stripAnsi } from "./sanitize.js";
import { resolveGitCheckout } from "./review-graph/git-identity.js";
import { normalizeToLF } from "./host-edit-normalize.js";
import { resolveToolCwd } from "./tool-cwd.js";

// --- Types ---

export interface TestResult {
	file: string; // test file that was run
	sourceFile: string; // the file the agent edited
	runner: string; // "vitest", "jest", "pytest"
	passed: number;
	failed: number;
	skipped: number;
	failures: TestFailure[];
	/**
	 * #1479: elapsed run time in ms, or `undefined` when this run was not
	 * measured at all.
	 *
	 * The two states are different facts and a reader must be able to tell
	 * them apart. A present `0` is a MEASUREMENT — pytest really does print
	 * `in 0.00s`, and a suite whose `startTime` equals its `endTime` really did
	 * run in under a millisecond. `undefined` means no runner-reported figure
	 * was found: no suite timestamps in the payload, an unrecognised summary
	 * line, a runner error, or nothing run at all.
	 *
	 * Producers must not substitute `0` for "did not measure". That is the
	 * defect #1452 removed from the JSON path and #1479 removes from the log.
	 *
	 * #1480: `run-duration.ts` holds this contract in executable form.
	 * `toMeasuredDurationMs` normalises a freshly parsed figure into it,
	 * `isMeasuredDuration` tests it, and `formatRunDurationMs` renders it, so
	 * a reader does not have to find this comment to get the rule right.
	 */
	duration?: number; // ms; absent = not measured
	error?: string; // if runner itself failed
	/**
	 * Set when the run was deliberately not started (#3871 r2): the target's
	 * checkout root has no install of its own for this runner, so running it
	 * would fetch an unpinned tool or use the wrong environment. Not a pass and
	 * not a failure; the turn-end consumer counts it and publishes nothing.
	 */
	notRun?: "no-runner-install";
}

/**
 * #2532: the ONE classification seam for "this `TestResult` carries NO
 * counted failure the agent needs to fix, even though the runner also
 * reported an `error`" — i.e. `failed === 0 && !!error`. This is NOT "the
 * suite never started": a runner can report BOTH counted failures and an
 * error (pytest exit 2 "Interrupted" after `2 failed, 1 passed` already
 * printed — `parsePytestOutput` sets `error` from the exit code
 * independently of the parsed counts, review round 1 S2). The rule is
 * exactly `failed === 0`, nothing about `error`'s presence or cause: a
 * result with counted failures stays blocking even when `error` is also
 * set (`testResultToProjectDiagnostics`/`formatResult` still mention the
 * error in that case, they just don't let it downgrade the verdict).
 *
 * `hasRealFailure`/`runnerErrorOnly` (`turn-end/test-runs.ts`, #2522) key off the
 * exact same fact for the turn-end delivery framing — a batch made
 * entirely of `isRunnerErrorResult` results is advisory, one containing
 * even one counted failure keeps "fix before continuing". Three more
 * surfaces route through this SAME predicate instead of re-deriving it
 * (review round 1 S1's class sweep), so the identical `TestResult` cannot
 * classify differently across them: `testResultToProjectDiagnostics`
 * (`lens_diagnostics mode=full`), the `--lens-guard` merge call in
 * `turn-end/test-runs.ts`, and `TestRunnerClient.formatResult`/the turn-end dbg
 * summary (in this file / `turn-end/test-runs.ts`).
 *
 * Two call sites intentionally test the COMPLEMENT (a truly clean result,
 * no counted failure AND no error) rather than this predicate, and are not
 * a missed fourth spelling: `testResultToProjectDiagnostics`'s own early
 * "nothing to report" return needs "genuinely clean", which
 * `!isRunnerErrorResult(result)` cannot express (it is also true for a
 * counted failure). `turn-end/test-runs.ts`'s clear-blocker list uses
 * `isCompletedPassResult` below (#5257).
 */
export function isRunnerErrorResult(result: TestResult): boolean {
	return result.failed === 0 && !!result.error;
}

/**
 * #5257: the ONE predicate for "this run is evidence that the target PASSED":
 * it ran (`!notRun`), the runner reported no error, counted no failure, and
 * counted at least one passing test. A zero-test run (an empty file, a
 * skipped-only file, a suite the runner could not load) proves nothing about
 * the code, so it neither reads as "all tests passed" nor clears a
 * `--lens-guard` test-failure blocker. The complement of `isRunnerErrorResult`
 * is NOT this: it is also true for a zero-test run and for a counted failure.
 */
export function isCompletedPassResult(result: TestResult): boolean {
	return (
		!result.error && !result.notRun && result.failed === 0 && result.passed > 0
	);
}

export interface TestFailure {
	name: string; // test name
	message: string; // failure message
	location?: string; // "file.ts:42"
	stack?: string; // abbreviated stack trace
}

// Runner detection: config file → runner name
export interface RunnerConfig {
	configFiles: string[];
	/**
	 * #2870: the file kinds this runner can run, in `file-kinds.ts`'s
	 * vocabulary — the ONE gate that decides whether a runner may be handed
	 * an edited file. Before this, `detectRunner` answered from the project
	 * root's config files alone, so in a repo carrying both a `go.mod` and a
	 * Gradle build every `.java` file went to whichever runner is declared
	 * first in this table (`go test ./src/test/java/...` → `FAIL [setup
	 * failed]` on every Java edit).
	 *
	 * The kind check is the gate, NOT the resolved language root (AGENTS.md
	 * defect shape 39): a `.java` file in a go-only repo resolves to the
	 * workspace root — where `go.mod` lives — and must still get no target.
	 * A kind no entry claims (markdown, yaml, an unknown extension) has no
	 * runner, which is what stops a `README.md` under `docs/tests/` from
	 * becoming its own test target.
	 */
	kinds: readonly FileKind[];
	/**
	 * #2871: markers that anchor the CHILD's working directory, when they are
	 * not this runner's own `configFiles` (the default).
	 *
	 * A file-scoped runner names the file or its package in `args`, so running
	 * it from the nearest directory carrying its manifest is exactly right —
	 * `go test ./internal/lightning` only resolves from the module that owns
	 * `go.mod`. A WHOLE-PROJECT runner names nothing: moving its cwd changes
	 * WHICH project is built. `gradle` launches the literal `./gradlew`, so a
	 * module carrying `build.gradle.kts` but no wrapper would fail with `spawn
	 * ./gradlew ENOENT` — it anchors on its LAUNCHER: a module that carries
	 * its own wrapper is a self-contained build and runs there, anything else
	 * walks up to the build that owns the wrapper, which is what it did
	 * before #2871. `maven` must NOT launcher-anchor (#2944): its command is
	 * the PATH binary `mvn`, which never reads `mvnw`, so wrapper-only
	 * markers left a wrapper-less project with no anchor at all and dropped
	 * the child on the dispatch root instead of the module's `pom.xml`.
	 * Maven keeps the default and anchors on the module manifest; a wrapper
	 * is never a reason to anchor elsewhere, since `mvn` does not invoke it
	 * and a wrapper without a `pom.xml` beside it has nothing for `mvn` to
	 * build. `tests/clients/test-runner-spawn-cwd.test.ts` derives this
	 * contract over the whole `RUNNERS` table.
	 */
	spawnCwdMarkers?: readonly string[];
	command: string;
	// Name of the binary in node_modules/.bin (and every package manager's
	// global bin dir) — defaults to the runner key. Must match the ACTUAL
	// binary name resolution looks for (e.g. rspec's real binary is "bundle",
	// not "rspec" — see the rspec entry below), because `stripWrapperArgs`
	// only drops args()'s leading element(s) when they match this name (see
	// its doc comment for the exact wrapper-convention rule it applies).
	binName?: string;
	args: (testFile: string, cwd: string) => string[];
	/** Variables the child gets on top of the host's. */
	env?: Readonly<Record<string, string>>;
	parseJson: boolean;
	/**
	 * #5257: the JSON report is written to a file, not stdout. vitest 5 prints
	 * only `JSON report written to <path>` for `--reporter=json` (the report
	 * lands in `<root>/.vitest/json/output.json`), so the runner is asked for
	 * `--outputFile=<scratch path>` and the file is parsed. A run that leaves no
	 * file is an unreadable report (an error result): vitest 3 and 5 both print
	 * only the notice on stdout when `--outputFile` is passed (#5270).
	 */
	reportToFile?: boolean;
}

// Discovery table; exported so the #2928 parity test enumerates its conventions.
export const SOURCE_TO_TEST_PATTERNS: Array<{
	ext: string;
	testExts: string[];
	dirs: string[];
}> = [
	{
		ext: ".ts",
		testExts: [".test.ts", ".spec.ts"],
		dirs: ["__tests__", "tests", ".", "__tests__"],
	},
	{
		ext: ".tsx",
		testExts: [".test.tsx", ".spec.tsx"],
		dirs: ["__tests__", "tests", ".", "__tests__"],
	},
	{
		ext: ".js",
		testExts: [".test.js", ".spec.js"],
		dirs: ["__tests__", "tests", ".", "__tests__"],
	},
	{
		ext: ".jsx",
		testExts: [".test.jsx", ".spec.jsx"],
		dirs: ["__tests__", "tests", ".", "__tests__"],
	},
	{
		ext: ".py",
		testExts: ["test_*.py", "*_test.py"],
		dirs: ["tests", "test", ".", "."],
	},
	{ ext: ".go", testExts: ["_test.go"], dirs: [".", ".", ".", "."] }, // Go tests are co-located
	{ ext: ".rs", testExts: [".rs"], dirs: ["tests", "tests", "src", "."] }, // Rust: tests/ or #[test] in src
	// PHPUnit convention: tests/ mirrors src/ with ClassNameTest.php naming
	// (e.g. src/Foo/Bar.php -> tests/Foo/BarTest.php). Basename is already the
	// class name (PHP files are named after their class), so no case transform
	// is needed — the mirrored-directory search below handles the tests/ root.
	{ ext: ".php", testExts: ["Test.php"], dirs: ["tests"] },
	// ExUnit convention: test/ mirrors lib/ with a _test.exs suffix on the same
	// basename (e.g. lib/accounts/user.ex -> test/accounts/user_test.exs).
	{ ext: ".ex", testExts: ["_test.exs"], dirs: ["test"] },
];

/**
 * Nearest `node_modules/<packageName>` at or above `cwd` — monorepo workspace
 * hoisting (npm/yarn/pnpm), where a workspace package's own `node_modules` may
 * not exist at all and the runner lives in the workspace root's.
 *
 * #2870 net-count: this was a private bounded climb loop of its own (the
 * fourth walker in this file). It is now the shared workspace-topology
 * walker every other per-directory marker walk in the codebase goes through
 * — same `walkUpDirs` primitive, the `$HOME` ceiling the private loop
 * lacked, the `MAX_WALK_DEPTH` cap with its cap-trip latency record, and the
 * per-directory marker cache, so a chain already walked for a language root
 * is not re-`readdir`'d here. Returns the directory CONTAINING
 * `node_modules` (the private loop returned the `node_modules` path itself;
 * only the log line reads it).
 */
function findHoistedNodeModulesPackage(
	cwd: string,
	packageName: string,
): string | undefined {
	return findNearestDirWithAnyBasename(path.resolve(cwd), [
		`node_modules/${packageName}`,
	]);
}

// Bound for recursive descent into a Python test directory when the exact
// same-relative-subdir mirror doesn't match (e.g. tests/unit/ grouping by
// test type rather than mirroring source layout) — capped depth, never an
// unbounded walk of the whole tests tree.
const MAX_PYTEST_RECURSE_DEPTH = 3;

/**
 * #2522: built-in exclusion list for the turn-end auto-fired test selection.
 *
 * `getTestRunTarget`'s three strategies (failed-first / related / self) will
 * happily resolve to ANY test file on disk, including integration/e2e suites
 * that spawn external processes. A plegma dogfooding turn resolved
 * `tests/integration/opencode-delegate.test.ts` this way — it spawns
 * `opencode` and needs a configured provider, so on a box without one it took
 * 17s to fail and was reported to the agent as "3/3 failed, fix before
 * proceeding" on an unrelated model-switch turn (#2522, refs #2504/#2509).
 *
 * One hard-coded list, no per-project config knob (maintainer decision
 * 2026-09-03) — this is a safety bound on what turn_end may auto-fire, not a
 * project preference. Documented in AGENTS.md and docs/. Matched against the
 * resolved test file's project-relative, POSIX-folded path so it applies
 * uniformly to whichever strategy produced the target.
 */
export const TURN_END_EXCLUDED_TEST_GLOBS: readonly string[] = [
	"**/integration/**",
	"**/e2e/**",
	"**/*.integration.*",
	"**/*.e2e.*",
];

/** One hash-before-clipping record for both filesystem and ownership-walk gaps. */
function recordCheckoutIdentityGap(
	metadata: {
		cwd: string;
		candidate: string;
		lookup: "filesystem" | "target-root" | "dispatch-root";
		markerPath?: string;
	} & (
		| { detail: "realpath" | "marker-error"; errorCode: string | undefined }
		| { detail: Extract<MarkerRootResult, { kind: "not-found" }>["reason"] }
	),
): void {
	recordDegradationOnce({
		kind: "test-checkout-identity-unavailable",
		subject: createHash("sha256")
			.update(JSON.stringify(metadata))
			.digest("hex"),
		reason: "cannot establish automatic test checkout identity",
		metadata,
	});
}

/** A positively identified foreign checkout, including targets reached via aliases. */
function foreignGitRoot(testFilePath: string, cwd: string): string | null {
	let realCwd: string;
	let realTarget: string;
	try {
		// Both sides need filesystem identity. Walking the alias's lexical parents
		// skips a Git boundary when a file or a directory below that root is linked.
		realCwd = fs.realpathSync.native(path.resolve(cwd));
		realTarget = fs.realpathSync.native(
			path.resolve(cwd, toPosix(testFilePath)),
		);
	} catch (error_) {
		// Missing/unreadable paths do not prove foreign ownership. The existing
		// missing-target classifier and spawn checks retain their own decisions.
		const errorCode = filesystemErrorCode(error_);
		// A deleted or renamed target is ordinary and already reaches
		// `retired-missing`; recording it would fill the ledger's per-kind cap
		// and hide a real EACCES identity failure (#3691 F1).
		if (errorCode === "ENOENT" || errorCode === "ENOTDIR") return null;
		recordCheckoutIdentityGap({
			cwd,
			candidate: testFilePath,
			lookup: "filesystem",
			detail: "realpath",
			errorCode,
		});
		return null;
	}
	const targetWalk = findNearestMarkerRootDetailed(
		path.dirname(realTarget),
		[".git"],
		{
			markerPredicate: (marker) => isRealGitMarker(marker, true),
		},
	);
	if (targetWalk.kind !== "found") {
		if (targetWalk.kind === "unavailable") {
			recordCheckoutIdentityGap({
				cwd,
				candidate: testFilePath,
				lookup: "target-root",
				detail: "marker-error",
				markerPath: targetWalk.markerPath,
				errorCode: filesystemErrorCode(targetWalk.cause),
			});
		} else if (targetWalk.reason === "depth-limit") {
			recordCheckoutIdentityGap({
				cwd,
				candidate: testFilePath,
				lookup: "target-root",
				detail: targetWalk.reason,
			});
		}
		// Ordinary Gitless absence is not an incident. Error/cap uncertainty is
		// disclosed, but neither may delete an otherwise usable own-checkout test.
		return null;
	}
	const root = targetWalk.root;
	// A root below or disjoint from cwd cannot own cwd, even if cwd is Gitless.
	if (!isUnderDir(realCwd, root)) return root;
	// A marker error on EITHER walk must not turn an enclosing root into proof
	// of foreign ownership. In particular, do not retire cached failures on it.
	const dispatchWalk = findNearestMarkerRootDetailed(realCwd, [".git"], {
		markerPredicate: (marker) => isRealGitMarker(marker, true),
	});
	if (dispatchWalk.kind !== "found") {
		recordCheckoutIdentityGap({
			cwd,
			candidate: testFilePath,
			lookup: "dispatch-root",
			...(dispatchWalk.kind === "unavailable"
				? {
						detail: "marker-error",
						markerPath: dispatchWalk.markerPath,
						errorCode: filesystemErrorCode(dispatchWalk.cause),
					}
				: { detail: dispatchWalk.reason }),
		});
		return null;
	}
	return !pathsEqual(root, dispatchWalk.root) ? root : null;
}

/**
 * Whether the excluded checkout is another working tree of the dispatch root's
 * own repository (a sibling linked worktree, #3871) rather than an unrelated
 * repository: the one fact that tells a maintainer reading the record whether
 * the exclusion is the #3649 crossover guard or a selection gap. Unresolvable
 * on either side is `false`, never a guess.
 */
function sharesCommonDir(cwd: string, checkoutRoot: string): boolean {
	const dispatch = resolveGitCheckout(cwd);
	const excluded = resolveGitCheckout(checkoutRoot);
	return (
		dispatch !== null &&
		excluded !== null &&
		pathsEqual(dispatch.commonDir, excluded.commonDir)
	);
}

/**
 * Turn-end exclusion policy: out-of-tree files, foreign Git checkouts, and the
 * built-in integration/e2e globs (#2522). Absolute and cwd-relative inputs
 * share the same policy; explicit test execution does not use this gate.
 */
export function isExcludedTestTarget(
	testFilePath: string,
	cwd: string,
): boolean {
	const absolute = path.resolve(cwd, toPosix(testFilePath));
	let rel = relativeInside(cwd, absolute);
	// #2522 review round 2, F6: a target that resolves OUTSIDE the project root
	// yields a `..`-leading relative path (or, across Windows drives, a still
	// absolute one), which matches none of the globs — so the bare `some()`
	// below reported it as "not excluded" and turn_end would have auto-spawned a
	// runner against a file outside the project the turn is running in. An
	// out-of-tree target, and the project root itself, fail CLOSED.
	if (!rel) {
		// Different aliases can spell an in-tree target as lexically outside cwd.
		const realTarget = canonicalFailedPath(absolute);
		const realCwd = canonicalFailedPath(cwd);
		if (pathsEqual(realTarget, realCwd) || !isUnderDir(realTarget, realCwd))
			return true;
		// R4: ../other-spelling/... cannot match the existing globs. Only this
		// alias exception needs physical policy coordinates; display/cache keys
		// and ordinary in-tree spelling semantics remain unchanged.
		rel = toPosix(path.relative(realCwd, realTarget));
	}
	// A separate Git checkout remains foreign through an in-tree alias. Explicit
	// execution does not use this policy, and keeps its original display spelling.
	const checkoutRoot = foreignGitRoot(testFilePath, cwd);
	if (checkoutRoot) {
		// R6: self/deferred targets can reach this gate without discovery or
		// failed-cache records, and the MCP caller's dbg is deliberately a no-op.
		recordDegradationOnce({
			kind: "test-target-foreign-checkout",
			subject: createHash("sha256")
				.update(JSON.stringify([cwd, testFilePath, checkoutRoot]))
				.digest("hex"),
			reason: "automatic test target belongs to another Git checkout",
			metadata: {
				cwd,
				candidate: testFilePath,
				checkoutRoot,
				sameCommonDir: sharesCommonDir(cwd, checkoutRoot),
			},
		});
		return true;
	}
	// #2522 review round 2, F5: case-INSENSITIVE. `tests/Integration/`,
	// `tests/E2E/` and `foo.E2E.test.ts` are the same hazard as their lowercase
	// spellings, and on the case-insensitive filesystems Windows and macOS ship
	// by default they are literally the same files — so a case-sensitive match
	// made the SAME repo excluded on one box and unbounded on another. A safety
	// bound a capital letter defeats is not a bound.
	return TURN_END_EXCLUDED_TEST_GLOBS.some((glob) =>
		minimatch(rel, glob, { dot: true, nocase: true }),
	);
}

/**
 * The counts sit in a report's root element, ahead of the tests' own output. A
 * Java class name, the one long field before them, is at most 65535 bytes.
 */
const GRADLE_REPORT_HEAD_BYTES = 64 * 1024;

/** The counts of one module's report folder, or undefined when unread. */
function readGradleReports(
	dir: string,
): { passed: number; skipped: number } | undefined {
	let read = 0;
	let passed = 0;
	let skipped = 0;
	// Another build layout keeps its reports elsewhere: none here to open.
	if (!fs.existsSync(dir)) return undefined;
	try {
		for (const name of fs.readdirSync(dir)) {
			if (!name.startsWith("TEST-") || !name.endsWith(".xml")) continue;
			const head = readRegularFileHead(
				path.join(dir, name),
				GRADLE_REPORT_HEAD_BYTES,
			);
			if (!head) throw new Error("not a readable file");
			// Gradle's own attribute order, on the root element.
			const suite =
				/<testsuite name="[^"]*" tests="(\d+)" skipped="(\d+)"/.exec(head.text);
			if (!suite) return undefined;
			read += 1;
			passed += Number(suite[1]) - Number(suite[2]);
			skipped += Number(suite[2]);
		}
	} catch {
		recordDegradationOnce({
			kind: "test-report-unread",
			subject: dir,
			reason:
				"gradle's test reports could not be opened; the exit code decided the run",
		});
		return undefined;
	}
	// With XML reports off the folder holds none: unread, not zero.
	return read > 0 ? { passed, skipped } : undefined;
}

/**
 * #6797: what a green `gradle test` ran, or undefined when nothing says. A run
 * prints no counts, so they come from the JUnit XML of every module a covered
 * test file is in; gradle keeps or restores it for an UP-TO-DATE or FROM-CACHE
 * task.
 */
function readGradleCounts(
	output: string,
	testFiles: readonly string[],
	spawnCwd: string,
): { passed: number; skipped: number } | undefined {
	const tasks = [
		...normalizeToLF(output).matchAll(/^> Task \S*:test(?: ([A-Z-]+))?$/gm),
	];
	// Gradle writes no report for such a task; an older one may remain.
	if (tasks.length > 0 && tasks.every((t) => t[1] === "NO-SOURCE"))
		return { passed: 0, skipped: 0 };
	const dirs = new Set(
		testFiles.map((testFile) =>
			path.join(
				resolveToolCwd("runner", "gradle", testFile, {
					cwd: spawnCwd,
					rootMarkers: ["build.gradle", "build.gradle.kts"],
					suppressTelemetry: true,
				}).cwd,
				"build",
				"test-results",
				"test",
			),
		),
	);
	let passed = 0;
	let skipped = 0;
	for (const dir of dirs) {
		const counts = readGradleReports(dir);
		// One unread module leaves the count unknown, so the pass stands.
		if (!counts) return undefined;
		passed += counts.passed;
		skipped += counts.skipped;
	}
	return { passed, skipped };
}

// --- Runner Detection ---

export const RUNNERS: Record<string, RunnerConfig> = {
	vitest: {
		kinds: ["jsts"],
		configFiles: ["vitest.config.ts", "vitest.config.js", "vitest.config.mjs"],
		command: "npx",
		binName: "vitest",
		args: (testFile, _cwd) => [
			"vitest",
			"run",
			testFile,
			"--reporter=json",
			"--passWithNoTests",
		],
		parseJson: true,
		reportToFile: true,
	},
	jest: {
		kinds: ["jsts"],
		configFiles: [
			"jest.config.ts",
			"jest.config.js",
			"jest.config.json",
			".jestrc.js",
		],
		command: "npx",
		binName: "jest",
		args: (testFile, _cwd) => [
			"jest",
			testFile,
			"--json",
			"--passWithNoTests",
			"--forceExit",
		],
		parseJson: true,
	},
	pytest: {
		kinds: ["python"],
		configFiles: ["pytest.ini", "pyproject.toml", "setup.cfg", "tox.ini"],
		// #2879 review round 3, F7: `pyproject.toml` is CONTENT-conditional in
		// detection — the Priority-1 loop accepts it only when it carries
		// `[tool.pytest.ini_options]` — but the cwd seam walks basenames, so
		// handing `configFiles` over verbatim anchored the child on the very
		// file detection had refused. Omitting it here makes the spawn walk
		// stop only on evidence the detector itself would accept; a project
		// whose ONLY pytest config is a real `[tool.pytest.ini_options]`
		// section therefore falls back to the dispatch root, which is exactly
		// where master ran it. (The proper fix is to carry detection's
		// accepted evidence path into the spawn resolution instead of
		// re-deriving it from a basename table — filed as a follow-up.)
		spawnCwdMarkers: ["pytest.ini", "tox.ini", "setup.cfg"],
		command: "python",
		args: (testFile, _cwd) => ["-m", "pytest", testFile, "--tb=short", "-q"],
		parseJson: false, // pytest JSON requires plugin, use text parsing
	},
	go: {
		kinds: ["go"],
		configFiles: ["go.mod"],
		command: "go",
		args: (testFile, cwd) => {
			// Convert file path to package path
			// A file outside `cwd` is given by itself, never another package.
			return ["test", `-run`, ".", goPackageArg(cwd, testFile) ?? testFile];
		},
		parseJson: false, // Go test output is text-based
	},
	cargo: {
		kinds: ["rust"],
		configFiles: ["Cargo.toml"],
		command: "cargo",
		args: (_testFile, _cwd) => ["test", "--no-fail-fast"],
		parseJson: false, // cargo test output is text-based
	},
	dotnet: {
		kinds: ["csharp", "fsharp"],
		// #4806: the .NET marker seam, not a private copy of it.
		configFiles: [...DOTNET_CSHARP_ROOT_MARKERS],
		command: "dotnet",
		// Rebuild edits without triggering an implicit restore on every run (#6797).
		args: (_testFile, _cwd) => ["test", "--no-restore"],
		// The counts line is the only proof a test ran, and SDK 8 translates it.
		env: { DOTNET_CLI_UI_LANGUAGE: "en" },
		parseJson: false,
	},
	gradle: {
		kinds: ["java", "kotlin"],
		// #2870: `settings.gradle.kts` alongside its Groovy sibling — a
		// Kotlin-DSL build whose root carries only the settings script was
		// invisible to detection, the same one-spelling gap the java root
		// markers had.
		configFiles: [
			"build.gradle",
			"build.gradle.kts",
			"settings.gradle",
			"settings.gradle.kts",
		],
		// #3956: a cwd-relative launcher must carry a separator, or the Windows
		// resolver treats it as a PATH-only name and never looks in the child cwd
		// where the wrapper actually lives. Forward slash is the platform-neutral
		// spelling the resolver accepts on win32 (same #2870 lesson as ./gradlew).
		command: process.platform === "win32" ? "./gradlew.bat" : "./gradlew",
		// The child's cwd must be a directory the wrapper actually lives in.
		spawnCwdMarkers: ["gradlew", "gradlew.bat"],
		args: (_testFile, _cwd) => ["test", "--no-daemon"],
		parseJson: false,
	},
	maven: {
		kinds: ["java", "kotlin"],
		configFiles: ["pom.xml"],
		command: "mvn",
		// Not `-q`: it drops the `Tests run:` lines of a green run (#6797).
		args: (_testFile, _cwd) => ["test", "-B"],
		parseJson: false,
	},
	rspec: {
		kinds: ["ruby"],
		configFiles: [".rspec", "spec/spec_helper.rb"],
		command: "bundle",
		// The real binary is "bundle" (the command runs `bundle exec rspec
		// <file>`), NOT "rspec" — without this, binName defaulted to the
		// runner key "rspec" and local/global resolution looked for the wrong
		// binary name (#1098).
		binName: "bundle",
		args: (testFile, _cwd) => ["exec", "rspec", testFile],
		parseJson: false,
	},
	minitest: {
		kinds: ["ruby"],
		configFiles: ["Gemfile"],
		command: "ruby",
		args: (testFile, _cwd) => ["-Itest", testFile],
		parseJson: false,
	},
	phpunit: {
		kinds: ["php"],
		// phpunit.xml(.dist) is the strong signal; composer.json is checked for
		// a require-dev dependency on phpunit/phpunit (see the special case in
		// detectRunner's Priority-1 loop, mirroring the pytest/pyproject.toml
		// handling above).
		configFiles: ["phpunit.xml", "phpunit.xml.dist", "composer.json"],
		// #2879 review round 3, F7: same shape as pytest's `pyproject.toml`,
		// and this one is load-bearing — phpunit reads `phpunit.xml` from its
		// CWD only, so a child launched in a directory whose `composer.json`
		// carries no `phpunit/phpunit` dependency runs with no bootstrap and
		// no autoloader, and the resulting fatal error reaches the agent as a
		// test failure (measured end to end with a fake phpunit recording its
		// own cwd). `composer.json` is an anchor, never phpunit evidence.
		spawnCwdMarkers: ["phpunit.xml", "phpunit.xml.dist"],
		command: "phpunit",
		args: (testFile, _cwd) => [testFile],
		parseJson: false, // PHPUnit's default CLI output is text-based
	},
	mix: {
		kinds: ["elixir"],
		configFiles: ["mix.exs"],
		command: "mix",
		args: (testFile, _cwd) => ["test", testFile],
		parseJson: false, // mix test's default output is text-based
	},
};

/**
 * Drop the leading arg(s) of a runner's args() that merely NAME the binary
 * being invoked (the npx-wrapper convention: `npx vitest run …` → once
 * `vitest` becomes the resolved command itself, the leading "vitest" arg is
 * redundant). This must NOT strip a real subcommand.
 *
 * Two wrapper shapes are recognized:
 *   - `[binName, ...rest]` (vitest/jest-style: `npx <bin> ...`) → drop 1.
 *   - `["-m", binName, ...rest]` (pytest-style: `python -m <bin> ...`) → drop 2.
 * Anything else (cargo's `["test", "--no-fail-fast"]`, go's
 * `["test", "-run", …]`, rspec's `["exec", "rspec", file]` once binName is
 * "bundle", etc.) is a real subcommand/argv and is returned unchanged (#1098).
 */
/**
 * #5410 D2: the PATH `pytest` file both detection and the run answer from, or
 * null. `findCommandOnPath` walks PATH without a spawn and refuses a project
 * entry until pi trusts the project. On POSIX a file without the execute bit
 * is no answer (exec would refuse it). A relative PATH entry is anchored at
 * the cwd the walk read it from, never the child's cwd.
 */
function findPathPytest(): string | null {
	const isWindows = process.platform === "win32";
	const found = findCommandOnPath("pytest", isWindows);
	if (!found) return null;
	if (!isWindows) {
		try {
			fs.accessSync(found, fs.constants.X_OK);
		} catch {
			// Exec would refuse this file: no runner, said once per file.
			recordDegradationOnce({
				kind: "test-runner-pytest-not-executable",
				subject: found,
				reason: "the pytest found on PATH lacks the execute bit",
			});
			return null;
		}
	}
	return isAbsoluteFilePath(found)
		? found
		: `${process.cwd()}${path.sep}${found}`;
}

export function stripWrapperArgs(binName: string, args: string[]): string[] {
	if (args[0] === binName) return args.slice(1);
	if (args[0] === "-m" && args[1] === binName) return args.slice(2);
	return args;
}

/** What the runner's cwd is resolved from, for the run and its key (#2871). */
function spawnCwdRoots(config: RunnerConfig, testRoot: string) {
	return {
		cwd: path.resolve(testRoot),
		rootMarkers: config.spawnCwdMarkers ?? config.configFiles,
	};
}

/**
 * What a run of this target would start. Targets with the same key share one
 * run (#6797): derived from the command line, so a runner whose arguments
 * ignore the test file is covered without declaring it.
 */
export function testRunKey(target: {
	testFile: string;
	testRoot: string;
	runner: string;
	config: RunnerConfig;
}): string {
	const { testFile, testRoot, runner, config } = target;
	const { cwd } = resolveToolCwd(
		"runner",
		runner,
		path.resolve(testFile),
		spawnCwdRoots(config, testRoot),
	);
	const args = config.args(testFile, cwd);
	return JSON.stringify([runner, config.command, args, cwd, testRoot]);
}

// --- Client ---

const MAX_FAILED_TARGETS_PER_RUNNER = 32;
const MAX_FAILED_TARGET_CHECKS_PER_SELECTION = 8;
const FAILED_TARGET_DETAIL_CAP_PER_TURN = 8;

interface TestRunnerClientOptions {
	statFailedTarget?: (filePath: string) => void;
}

interface TestRunRequest {
	runner: string;
	config: RunnerConfig;
	turnIndex?: number;
	/**
	 * #2522 review round 2, F1: the turn-end BATCH's own abort signal, distinct
	 * from this spawn's 60s timeout. When the batch's 20s wall budget is spent
	 * the batch aborts it, which tree-kills this child immediately instead of
	 * leaving it to burn the remaining 40s and then hand back a result nobody
	 * is waiting for. Absent (`undefined`) falls back to `safeSpawnAsync`'s
	 * ambient turn signal exactly as before.
	 */
	signal?: AbortSignal;
	/**
	 * #6797: further test files of the same `testRunKey`. This run's result is
	 * their result too, in the failed-first list as for `testFile`.
	 */
	alsoCovers?: readonly string[];
	/**
	 * #3871 r2: the directory failure locations are rendered relative to. The
	 * dispatch root is the checkout that owns the test, but the reader is in the
	 * session checkout, which may hold a file at the same relative path; a
	 * worktree failure must read `.worktrees/x/tests/a.test.ts:12`. Absent
	 * renders against the dispatch root, as before.
	 */
	displayRoot?: string;
	/**
	 * #3871 r2: refuse to start the run when this root has no install of its own
	 * for the runner (resolution would reach `npx` or a bare interpreter). Set
	 * for linked-worktree roots only; the session checkout keeps its fallbacks.
	 */
	requireOwnInstall?: boolean;
}

interface FailedTargetStateRecord {
	outcome:
		| "retired-missing"
		| "retained-indeterminate"
		| "capacity-evicted"
		| "rejected-nested-checkout"
		| "retired-nested-checkout";
	runner: string;
	candidate: string;
	errorCode?: string;
	/** Every writer supplies this; explicit runs may have no turn context. */
	turnIndex: number | undefined;
}

interface FailedTargetEntry {
	displayPath: string;
	sequence: number;
	/** The last run failed. False: it gave no answer (#6797). */
	failed: boolean;
}

interface FailedTargetSelection {
	cwd: string;
	runner: string;
	failedTargets: PathKeyedMap<FailedTargetEntry>;
	relatedAbs?: string;
	selfAbs?: string;
	turnIndex?: number;
}

interface TestResultRecord {
	cwd: string;
	runner: string;
	testFile: string;
	result: TestResult;
	turnIndex?: number;
}

function canonicalFailedPath(filePath: string): string {
	// The kernel's identity of the spelling as written (#4689): no lexical `..`
	// fold first, which would name a path the kernel never opens.
	return normalizeMapKey(realpathOrResolve(filePath));
}

function canonicalProjectRoot(cwd: string): {
	key: string;
	resolved: boolean;
} {
	return {
		key: normalizeEphemeralMapKey(realpathOrResolve(cwd)),
		// A cwd that is not on disk still has an identity (its nearest existing
		// ancestor plus the tail), but is a guess about a path that may later be
		// a link: `getCanonicalProjectRoot` memoizes only a resolved one (#2077).
		resolved: fs.existsSync(cwd),
	};
}

export const MAX_CANONICAL_ROOT_MEMO_ENTRIES = 512;

/** The `package.json` fields runner detection reads. */
interface PackageManifest {
	dependencies?: Record<string, unknown>;
	devDependencies?: Record<string, unknown>;
}

/** The `composer.json` fields runner detection reads. */
interface ComposerManifest {
	require?: Record<string, unknown>;
	"require-dev"?: Record<string, unknown>;
}

interface RunnerAvailability {
	available: boolean;
	evidencePath?: string;
}

function filesystemErrorCode(error: unknown): string | undefined {
	if (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		return error.code;
	}
	return undefined;
}

interface PytestSummary {
	passed: number;
	failed: number;
	skipped: number;
	/** #5270: collection and fixture `N error(s)` term. */
	errors: number;
	duration?: number;
}

const PYTEST_SUMMARY_OUTCOME =
	"(?:passed|failed|skipped|reruns?|errors?|warnings?|deselected|xfailed|xpassed)";
const PYTEST_SUMMARY_LINE = new RegExp(
	`^\\s*(?:=+\\s*)?\\d+\\s+${PYTEST_SUMMARY_OUTCOME}` +
		`(?:\\s*,\\s*\\d+\\s+${PYTEST_SUMMARY_OUTCOME})*` +
		`\\s+in\\s+[\\d.]+s(?:\\s*=+)?\\s*$`,
	"i",
);

/** Extract aggregate values from pytest's final outcome line only. */
function parsePytestSummary(output: string): PytestSummary {
	// Pytest may color the whole summary or individual tokens. Strip ANSI before
	// selecting and extracting so formatting cannot turn the first count into 0.
	const normalizedOutput = stripAnsi(output);
	const summaryLine = normalizedOutput
		.split(/\r?\n/)
		.reverse()
		.find((line) => PYTEST_SUMMARY_LINE.test(line));
	let passed = 0;
	let failed = 0;
	let skipped = 0;
	let errors = 0;
	if (!summaryLine) return { passed, failed, skipped, errors };

	const summaryBody = summaryLine.replace(/^=+\s*|\s*=+\s*$/g, ""); // NOSONAR S8786: one line of pytest output, bounded only by the 32 MiB spawn output cap; quadratic on a long blank run (#6253)
	for (const field of summaryBody.split(",")) {
		const [countText, outcome] = field.trim().split(/\s+/, 2);
		const count = Number.parseInt(countText, 10);
		if (!Number.isFinite(count)) continue;
		switch (outcome) {
			case "passed":
				passed = count;
				break;
			case "failed":
				failed = count;
				break;
			case "skipped":
				skipped = count;
				break;
			case "error":
			case "errors":
				errors = count;
				break;
		}
	}

	const durationMatch = /in\s+([\d.]+)s/.exec(summaryLine);
	// Rounded, like `jsonRunDurationMs` and PHPUnit's legacy path:
	// `in 2.01s` is 2009.9999999999998 in binary floating point.
	const duration = durationMatch
		? toMeasuredDurationMs(Number.parseFloat(durationMatch[1]) * 1000)
		: undefined;
	return { passed, failed, skipped, errors, duration };
}

export class TestRunnerClient {
	private log: (msg: string) => void;
	// This is an instance-lifetime memo of RESOLVED spellings only, which leaves
	// two temporal edges. A symlink retargeted mid-session keeps its old
	// resolution until a new client instance — acceptable because round 2's
	// evidence re-validation already handles verdict-level staleness (positive
	// verdicts re-stat their config file). A spelling that did NOT resolve is
	// never memoized (#2077): the fallback key is a guess about a path that does
	// not exist yet, so memoizing it would pin an alias probed before its
	// symlink was created to a stale verdict for the instance's life. Re-probing
	// costs one failing existence probe plus the ancestor walk per call, and only
	// for a cwd that does not resolve — a state where `detectRunner` already
	// walks node_modules on every call. Keep the memo bounded so pathological
	// spelling churn cannot grow it without limit.
	private canonicalRootMemo = new BoundedFifoMap<string, string>(
		MAX_CANONICAL_ROOT_MEMO_ENTRIES,
	);
	private availableRunners = new PathKeyedMap<Map<string, RunnerAvailability>>(
		normalizeEphemeralMapKey,
	);
	private failedTestsByRunner = new Map<
		string,
		PathKeyedMap<PathKeyedMap<FailedTargetEntry>>
	>();
	private failedTargetSequence = 0;
	private readonly statFailedTarget: (filePath: string) => void;
	// Best-effort vitest config `test.include`/`test.exclude` globs, scraped as
	// plain text (never executed) and cached per cwd so the config file is
	// only read/parsed once, not on every edit. `null` means "no config found
	// or it couldn't be parsed in the simple shape we look for" — callers
	// treat that as "no additional signal" and fall back to naming-convention
	// detection only.
	private vitestTestGlobsCache = new PathKeyedMap<{
		result: { include?: string[]; exclude?: string[] } | null;
		/**
		 * #2252 F2: the config file `result` was derived from, present whether
		 * or not it parsed. `undefined` means no candidate config file existed
		 * at cache time. Re-checked on every read — same shape as
		 * `getRunnerAvailability`'s `evidencePath`: a `result: null` entry is
		 * revalidated by `fs.existsSync`, not trusted forever, so a config file
		 * that appears (or a broken one that gets fixed) converges instead of
		 * latching the earlier miss.
		 */
		evidencePath?: string;
	}>(normalizeEphemeralMapKey);

	constructor(verbose = false, options: TestRunnerClientOptions = {}) {
		this.log = verbose ? createSubsystemLogger("test-runner") : () => {};
		this.statFailedTarget =
			options.statFailedTarget ?? ((filePath) => void fs.statSync(filePath));
	}

	private getCanonicalProjectRoot(cwd: string): string {
		const cached = this.canonicalRootMemo.get(cwd);
		if (cached !== undefined) return cached;

		const { key, resolved } = canonicalProjectRoot(cwd);
		if (!resolved) return key;
		this.canonicalRootMemo.set(cwd, key);
		return key;
	}

	/** #2442 test-only: exercise canonicalRootMemo's bounded eviction directly. */
	_getCanonicalProjectRootForTests(cwd: string): string {
		return this.getCanonicalProjectRoot(cwd);
	}

	private getRunnerAvailability(
		byRunner: Map<string, RunnerAvailability> | undefined,
		runner: string,
	): boolean | undefined {
		const cached = byRunner?.get(runner);
		if (!cached) return undefined;
		if (
			cached.available &&
			cached.evidencePath !== undefined &&
			!fs.existsSync(cached.evidencePath)
		) {
			byRunner?.delete(runner);
			return undefined;
		}
		return cached.available;
	}

	/**
	 * #2252: only a POSITIVE verdict is memoized. A negative one has no
	 * `evidencePath` to re-stat, so `getRunnerAvailability` had no way to tell
	 * "still absent" from "a config file just appeared" and served the first
	 * miss for the client's whole process lifetime — measured live: probe an
	 * empty directory, add `vitest.config.ts`, and the SAME client kept
	 * answering "no runner". Same precedent as #2242's alias-canonicalization
	 * fix (`clients/test-runner-client.ts`'s `getCanonicalProjectRoot`): drop
	 * the memo write on the failure branch rather than adding a TTL or a
	 * re-arm signal. The cost is bounded and already paid today — a cache miss
	 * re-runs the exact same `configFiles.some(fs.existsSync)` walk this
	 * method's caller already does on every FIRST probe of a runner.
	 */
	private setRunnerAvailability(
		byRunner: Map<string, RunnerAvailability>,
		runner: string,
		available: boolean,
		evidencePath?: string,
	): void {
		if (!available) return;
		byRunner.set(runner, { available, evidencePath });
	}

	/**
	 * Which runners may be handed `sourceFilePath`, and the directory their
	 * config files are probed in (#2870).
	 *
	 * `eligible === null` means "no file was named" — the session-level
	 * caller (`runtime-session.ts`'s summary) asks "what runner does this
	 * project have" and has no file to scope to, so every runner stays a
	 * candidate and the probe root is the dispatch root, exactly as before.
	 *
	 * A named file resolves TWO independent facts, and the order matters:
	 *  - its KIND decides which runners may claim it at all (the gate), and
	 *  - `resolveLanguageRootForFile` decides WHERE that kind's config files
	 *    are looked for (the anchor) — the same per-kind, cached,
	 *    workspace-clamped walk the dispatch runners already resolve their
	 *    roots with, not a private walker.
	 *
	 * Returning `null` means no runner can own this file (a kind no entry
	 * claims: markdown, yaml, an unknown extension), so no directory is
	 * probed at all.
	 */
	private resolveDetectionScope(
		cwd: string,
		sourceFilePath?: string,
	): { root: string; eligible: ReadonlySet<string> | null } | null {
		if (sourceFilePath === undefined) return { root: cwd, eligible: null };
		const absoluteFile = path.resolve(sourceFilePath);
		// #2522 (pinned by "fails closed through the REAL getTestRunTarget when
		// the resolved target is out of tree"): a file OUTSIDE the dispatch root
		// keeps the pre-#2870 resolution — every runner, probed at the dispatch
		// root — so `getTestRunTarget` still hands the exclusion layer a target
		// to fail closed on instead of quietly answering "no runner" for a file
		// the turn should refuse loudly. Per-file anchoring has nothing to
		// anchor to out there: the language-root walk is clamped to the
		// workspace, so every out-of-tree file resolves to the dispatch root
		// anyway.
		if (!isUnderDir(absoluteFile, path.resolve(cwd))) {
			return { root: cwd, eligible: null };
		}
		const kind = detectFileKind(absoluteFile);
		if (!kind) return null;
		const eligible = new Set(
			Object.entries(RUNNERS)
				.filter(([, config]) => config.kinds.includes(kind))
				.map(([name]) => name),
		);
		if (eligible.size === 0) return null;
		return {
			root: resolveLanguageRootForFile(absoluteFile, cwd),
			eligible,
		};
	}

	/**
	 * Check if a test runner is available in the project
	 * Detection order:
	 * 1. Config files (vitest.config.ts, jest.config.js, etc.)
	 * 2. package.json dependencies
	 * 3. node_modules presence
	 *
	 * #2870: when `sourceFilePath` is given, the answer is scoped to that
	 * file's kind and resolved language root — see `resolveDetectionScope`.
	 */
	detectRunner(
		dispatchRoot: string,
		sourceFilePath?: string,
	): { runner: string; config: RunnerConfig } | null {
		const scope = this.resolveDetectionScope(dispatchRoot, sourceFilePath);
		if (!scope) return null;
		const { root, eligible } = scope;

		const anchored = this.probeRunnersAt(root, eligible);
		if (anchored) return anchored;

		// #2879 review round 2, F1: the anchor is a LANGUAGE root, and
		// the `language:<kind>` rows of ROOT_RULES (clients/tool-cwd.ts) are
		// deliberately BROADER than any runner's
		// `configFiles` — `requirements.txt`, `setup.py`, `Pipfile`,
		// `Rakefile`, `composer.lock`, `.classpath` all anchor a language
		// without configuring a test runner. Probing the anchored directory
		// ALONE therefore let any such intermediate marker shadow the
		// project root's real runner config, and pytest/rspec/minitest/
		// phpunit have no later priority to rescue them: four single-language
		// repos went from a working runner to no target at all (measured, the
		// review's `anchor.mjs` probe), which is exactly what #2870's amended
		// criterion 4 protects.
		//
		// So the anchored probe is a PREFERENCE, not a restriction: on a miss,
		// re-probe the dispatch root under the SAME kind gate. The gate is
		// what keeps #2870 fixed — a `.java` file re-probing a polyglot root
		// still cannot reach `go`, because `go` never claims the `java` kind.
		const dispatch = path.resolve(dispatchRoot);
		if (path.resolve(root) !== dispatch) {
			const atDispatch = this.probeRunnersAt(dispatch, eligible);
			if (atDispatch) return atDispatch;
		}

		// Priority 5: Check if pytest is available globally (Python files only)
		const isPythonSource =
			typeof sourceFilePath === "string" &&
			resolveLanguage(sourceFilePath)?.id === "python";
		if (!isPythonSource) return null;

		// #5410 D2: `resolveExec` runs this answer when the project has no
		// Python environment.
		if (findPathPytest()) {
			this.log("Detected pytest on PATH");
			return { runner: "pytest", config: RUNNERS.pytest };
		}

		return null;
	}

	/**
	 * Priorities 1-4 of the detection ladder, against ONE directory: config
	 * files, `package.json` dependencies, a hoisted `node_modules`, and the
	 * glob-capable whole-project runners. `eligible` is the kind gate
	 * (#2870); `null` means no file was named and every runner is a
	 * candidate. Returns `null` when this directory configures no eligible
	 * runner, which is what lets `detectRunner` try the dispatch root next.
	 */
	private probeRunnersAt(
		cwd: string,
		eligible: ReadonlySet<string> | null,
	): { runner: string; config: RunnerConfig } | null {
		// Keyed on the probed directory, not the dispatch root: two modules of
		// one polyglot repo have different runners available, and a memo keyed
		// on the shared dispatch root would serve the first module's verdict to
		// every other module (#2870).
		const rootKey = this.getCanonicalProjectRoot(cwd);
		let byRunner = this.availableRunners.get(rootKey);
		if (!byRunner) {
			byRunner = new Map();
			this.availableRunners.set(rootKey, byRunner);
		}
		// Priority 1: Config files
		for (const [name, config] of Object.entries(RUNNERS)) {
			if (eligible && !eligible.has(name)) continue;
			const cached = this.getRunnerAvailability(byRunner, name);
			if (cached !== undefined) {
				if (cached) {
					return { runner: name, config };
				}
				continue;
			}

			let configEvidencePath: string | undefined;
			const found = config.configFiles.some((cf) => {
				if (name === "pytest" && cf === "pyproject.toml") {
					const pyprojectPath = path.join(cwd, cf);
					const pyproject = readBoundedFile(pyprojectPath).text;
					const matches =
						pyproject?.includes("[tool.pytest.ini_options]") ?? false;
					if (matches) configEvidencePath = pyprojectPath;
					return matches;
				}
				if (name === "phpunit" && cf === "composer.json") {
					const composerPath = path.join(cwd, cf);
					const composer = readProjectJson<ComposerManifest | null>(
						composerPath,
					);
					if (composer.kind !== "ok") return false;
					const allDeps: Record<string, unknown> = {
						...composer.value?.require,
						...composer.value?.["require-dev"],
					};
					const matches = Boolean(allDeps["phpunit/phpunit"]);
					if (matches) configEvidencePath = composerPath;
					return matches;
				}
				const candidate = path.join(cwd, cf);
				const matches = fs.existsSync(candidate);
				if (matches) configEvidencePath = candidate;
				return matches;
			});

			this.setRunnerAvailability(byRunner, name, found, configEvidencePath);
			if (found) {
				this.log(`Detected runner via config: ${name}`);
				return { runner: name, config };
			}
		}

		const packageJsonPath = path.join(cwd, "package.json");
		const packageJson = readProjectJson<PackageManifest | null>(
			packageJsonPath,
		);
		if (packageJson.kind === "ok") {
			const pkg = packageJson.value;
			const allDeps: Record<string, unknown> = {
				...pkg?.dependencies,
				...pkg?.devDependencies,
			};

			// Check for vitest first (more specific than jest)
			if (allDeps.vitest && (!eligible || eligible.has("vitest"))) {
				this.log("Detected vitest in package.json");
				this.setRunnerAvailability(byRunner, "vitest", true, packageJsonPath);
				return { runner: "vitest", config: RUNNERS.vitest };
			}
			if (allDeps.jest && (!eligible || eligible.has("jest"))) {
				this.log("Detected jest in package.json");
				this.setRunnerAvailability(byRunner, "jest", true, packageJsonPath);
				return { runner: "jest", config: RUNNERS.jest };
			}
			if (
				(allDeps.pytest || allDeps["pytest-cov"]) &&
				(!eligible || eligible.has("pytest"))
			) {
				this.log("Detected pytest in package.json (unusual)");
				this.setRunnerAvailability(byRunner, "pytest", true, packageJsonPath);
				return { runner: "pytest", config: RUNNERS.pytest };
			}
		}

		// Priority 3: Check node_modules for installed packages, including a
		// hoisted monorepo layout where cwd is a workspace package (e.g.
		// packages/foo) but the runner only lives in node_modules at the
		// workspace root (npm/yarn/pnpm workspace hoisting).
		for (const name of ["vitest", "jest"] as const) {
			if (eligible && !eligible.has(name)) continue;
			const hoisted = findHoistedNodeModulesPackage(cwd, name);
			if (hoisted) {
				this.log(`Detected ${name} in node_modules (${hoisted})`);
				return { runner: name, config: RUNNERS[name] };
			}
		}

		for (const name of ["go", "cargo", "dotnet", "gradle", "maven"]) {
			if (eligible && !eligible.has(name)) continue;
			const config = RUNNERS[name];
			const found = config.configFiles.some((cf) => {
				// Handle glob patterns like *.csproj (#4806: the shared marker matcher,
				// anchored and files-only, not a private unanchored RegExp)
				if (cf.includes("*")) {
					try {
						return direntsHaveMarkerGlobMatch(
							fs.readdirSync(cwd, { withFileTypes: true }),
							cf,
						);
					} catch {
						return false;
					}
				}
				return fs.existsSync(path.join(cwd, cf));
			});
			if (found) {
				this.log(`Detected ${name} from config file`);
				return { runner: name, config };
			}
		}

		return null;
	}

	/**
	 * Depth-bounded breadth-first search under `rootDir` for a pytest-style
	 * test file matching `pattern` (exact, e.g. `test_foo.py`) or the
	 * looser `test_*<basename>*.py` convention. Used as a last-resort
	 * fallback when a Python test suite groups tests by kind
	 * (`tests/unit/`, `tests/integration/`) instead of mirroring the
	 * source directory layout, so the exact-mirror candidates in
	 * `findTestFile` don't match. Bounded by `maxDepth` levels below
	 * `rootDir` and skips hidden directories and `__pycache__` — never an
	 * unbounded walk of the whole tests tree.
	 */
	private findPytestMatchRecursive(
		rootDir: string,
		pattern: string,
		basename: string,
		maxDepth: number,
		acceptCandidate: (testFile: string) => boolean,
	): string | null {
		const queue: Array<{ dir: string; depth: number }> = [
			{ dir: rootDir, depth: 0 },
		];

		while (queue.length > 0) {
			const next = queue.shift();
			if (!next) break;
			const { dir, depth } = next;

			let entries: import("node:fs").Dirent[];
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}

			for (const entry of entries) {
				const fullPath = path.join(dir, entry.name);
				if (entry.isFile()) {
					if (
						(entry.name === pattern ||
							(entry.name.startsWith("test_") &&
								entry.name.endsWith(".py") &&
								entry.name.includes(basename))) &&
						acceptCandidate(fullPath)
					) {
						return fullPath;
					}
				} else if (entry.isDirectory() && depth < maxDepth) {
					if (entry.name === "__pycache__" || entry.name.startsWith("."))
						continue;
					queue.push({ dir: fullPath, depth: depth + 1 });
				}
			}
		}

		return null;
	}

	/**
	 * Path of `dir` relative to `cwd`, using forward slashes, or null if `dir`
	 * is not inside `cwd` (e.g. resolves to `..` or an absolute path).
	 * Used to compute a mirrored test-tree subdirectory (e.g. `clients` for
	 * `clients/knip-client.ts`, so `tests/clients/knip-client.test.ts` is
	 * checked alongside the flat `tests/knip-client.test.ts` candidate).
	 */
	private relativeSourceDir(
		sourceFilePath: string,
		cwd: string,
	): string | null {
		const dir = path.dirname(sourceFilePath);
		// The shared project-relative display path: relative when `dir` is
		// strictly inside `cwd`, otherwise the absolute spelling (the root itself
		// and an outside directory both land there).
		const relDir = toProjectRelativePath(path.resolve(cwd, dir), cwd);
		return isAbsoluteFilePath(relDir) ? null : relDir;
	}

	/**
	 * Best-effort, text-only scrape of a vitest config's `test.include` /
	 * `test.exclude` arrays. This deliberately does NOT execute the config
	 * file (that would mean loading arbitrary ESM/TS via Vite's config
	 * loader — too heavy for a per-edit hot path). It just looks for a
	 * simple `include: [ ... ]` / `exclude: [ ... ]` shape with string
	 * literals inside and pulls those out with a regex.
	 *
	 * Returns `null` (never throws) when there's no vitest config file, it
	 * can't be read, or the include/exclude shape isn't a plain array of
	 * string literals (e.g. it's built from a function call, spread, or
	 * template expression) — anything more dynamic than that is out of
	 * scope for this heuristic.
	 *
	 * Cached per `cwd`, including a `null` result — #2252 F2: a project with
	 * no vitest config, or one this heuristic can't scrape, is a COMMON shape
	 * (every non-vitest project pays this on every edit otherwise; measured
	 * ~1500x — 0.4µs cached vs. 598.7µs re-reading the candidate list every
	 * call). The cache entry is revalidated on every read, the same shape
	 * `getRunnerAvailability` uses for a positive verdict: bounded
	 * `fs.existsSync` checks against the config file the result was derived
	 * from (or, when none existed, against the candidate list itself), never
	 * a full re-read/re-parse on a cache hit. So a config file appearing (or
	 * a broken one being fixed) still converges — only the FULL parse is
	 * paid once, not the existence check.
	 */
	parseVitestTestGlobs(
		cwd: string,
	): { include?: string[]; exclude?: string[] } | null {
		const rootKey = this.getCanonicalProjectRoot(cwd);
		// .mts isn't in RUNNERS.vitest.configFiles (that list drives runner
		// *detection* priority) but is a legal vitest config extension, so it's
		// included here for the scrape even though detectRunner doesn't check it.
		const candidates = [...RUNNERS.vitest.configFiles, "vitest.config.mts"];

		const cached = this.vitestTestGlobsCache.get(rootKey);
		if (cached !== undefined) {
			const stillValid =
				cached.evidencePath !== undefined
					? fs.existsSync(cached.evidencePath)
					: !candidates.some((cf) => fs.existsSync(path.join(cwd, cf)));
			if (stillValid) return cached.result;
			this.vitestTestGlobsCache.delete(rootKey);
		}

		let content: string | null = null;
		let foundPath: string | undefined;
		for (const cf of candidates) {
			const candidatePath = path.join(cwd, cf);
			try {
				content = fs.readFileSync(candidatePath, "utf-8");
				foundPath = candidatePath;
				break;
			} catch {
				continue;
			}
		}

		let result: { include?: string[]; exclude?: string[] } | null = null;
		if (content !== null) {
			const include = this.extractGlobArrayLiteral(content, "include");
			const exclude = this.extractGlobArrayLiteral(content, "exclude");
			if (include || exclude) {
				result = {};
				if (include) result.include = include;
				if (exclude) result.exclude = exclude;
			}
		}

		this.vitestTestGlobsCache.set(rootKey, { result, evidencePath: foundPath });
		return result;
	}

	/**
	 * Extract `<key>: [ 'a', "b", `c` ]` as a plain string array from raw
	 * config text. Returns undefined if the key isn't present, or if the
	 * array body contains anything besides string literals and commas/
	 * whitespace (a function call, spread, variable reference, etc.) —
	 * that's a sign the value is dynamic and this best-effort scrape can't
	 * safely interpret it.
	 */
	private extractGlobArrayLiteral(
		content: string,
		key: string,
	): string[] | undefined {
		const arrayMatch = content.match(
			new RegExp(`\\b${key}\\s*:\\s*\\[([^\\]]*)\\]`),
		);
		if (!arrayMatch) return undefined;

		const body = arrayMatch[1];
		const literalPattern = /'([^'\\]*)'|"([^"\\]*)"|`([^`\\]*)`/g;
		const literals: string[] = [];
		let lastEnd = 0;
		let match: RegExpExecArray | null;
		while ((match = literalPattern.exec(body)) !== null) {
			const between = body.slice(lastEnd, match.index).trim();
			// Only whitespace/commas may appear between literals — anything
			// else (identifiers, parens, spreads) means the array isn't a
			// plain list of string literals.
			if (between !== "" && !/^,$/.test(between)) return undefined;
			literals.push(match[1] ?? match[2] ?? match[3] ?? "");
			lastEnd = literalPattern.lastIndex;
		}
		const trailing = body.slice(lastEnd).trim();
		if (trailing !== "" && trailing !== ",") return undefined;

		return literals.length > 0 ? literals : undefined;
	}

	/**
	 * Whether `sourceFilePath` is itself a test file (as opposed to a source
	 * file whose *related* test file needs to be discovered).
	 *
	 * Primary signal: `detectFileRole` (naming convention: `.test.`/`.spec.`
	 * basenames, `_test.`/`_spec.` suffix infixes, `*Test(s).<ext>` CamelCase
	 * suffixes, `test_`/`spec_` prefixes, `__tests__/`/`tests/`/`spec/`
	 * directories — shared with the rest of the codebase, not a second
	 * parallel detector).
	 *
	 * Secondary signal (vitest only): the project's own `test.include` /
	 * `test.exclude` globs, best-effort scraped by `parseVitestTestGlobs`.
	 * This can correct the naming-convention answer in both directions —
	 * an `exclude` glob can rule out a path that looks like a test by name,
	 * and an `include` glob can catch a project that puts tests somewhere
	 * unconventional. When no config is found or it can't be parsed, this
	 * is a no-op and behavior is unchanged.
	 *
	 * #628: a positive `include` override is only trusted when the glob is a
	 * *narrow* test signal (see `isNarrowTestGlob`) — a bare "any file with
	 * this extension" include (e.g. `src/**\/*.ts`) is common in real vitest
	 * configs and matches ordinary source files, so treating any match as
	 * "this is a test" produced vacuous `0p/0f` self-runs on plain source
	 * files (background-review.ts, index.ts, …). The `exclude` direction is
	 * left as a plain match: over-excluding only causes discovery to run on a
	 * file that's actually a test (falls back to `findTestFile`, not a false
	 * "self" positive), which is the safe failure mode.
	 */
	private isTestFile(
		sourceFilePath: string,
		cwd: string,
		runner: string,
	): boolean {
		let result = isTestRolePath(sourceFilePath);

		if (runner === "vitest") {
			const globs = this.parseVitestTestGlobs(cwd);
			if (globs) {
				const rel = toPosix(
					path.relative(cwd, path.resolve(cwd, sourceFilePath)),
				);
				const matches = (
					globs_: string[] | undefined,
					filter?: (g: string) => boolean,
				) =>
					!!globs_?.some(
						(g) => (!filter || filter(g)) && minimatch(rel, g, { dot: true }),
					);

				if (matches(globs.exclude)) {
					result = false;
				} else if (
					!result &&
					matches(globs.include, (g) => this.isNarrowTestGlob(g))
				) {
					result = true;
				}
			}
		}

		return result;
	}

	/**
	 * Whether an `include` glob is a specific enough signal to override a
	 * plain "this is source, not a test" naming-convention verdict (#628).
	 *
	 * Trusted when either:
	 *  - a literal (non-wildcard) path segment before the first wildcard
	 *    names a conventional test location (`tests/`, `test/`, `spec/`,
	 *    `specs/`, `__tests__/`) — the real case this override exists for:
	 *    a project whose test files live in such a directory without a
	 *    `.test.`/`.spec.` name (e.g. `tests/**\/*.ts`).
	 *  - the static suffix after the last wildcard encodes more than the
	 *    bare language extension (e.g. `.check.ts`, `.flow.ts`) — an explicit
	 *    project-specific naming convention, not "any file with this
	 *    extension" (e.g. `**\/*.check.ts`).
	 *
	 * Rejected for a bare extension glob with no test-ish directory (e.g.
	 * `src/**\/*.ts`, `**\/*.ts`) — that shape matches every source file in
	 * the tree and is exactly what produced vacuous self-runs in practice.
	 */
	private isNarrowTestGlob(glob: string): boolean {
		const testDirPattern = /^(tests?|specs?|__tests__)$/i;
		for (const segment of glob.split("/")) {
			if (segment.includes("*") || segment.includes("?")) break;
			if (testDirPattern.test(segment)) return true;
		}

		const lastWildcard = Math.max(glob.lastIndexOf("*"), glob.lastIndexOf("?"));
		const suffix = lastWildcard >= 0 ? glob.slice(lastWildcard + 1) : glob;
		const dotSegments = suffix.split(".").filter(Boolean);
		return dotSegments.length >= 2;
	}

	/**
	 * Find test file for a given source file
	 * Returns the test file path if it exists, null otherwise.
	 * Automatic selection supplies eligibility before each first-match return;
	 * ordinary discovery, existence checks, and suggestions remain unfiltered.
	 */
	findTestFile(
		sourceFilePath: string,
		cwd: string,
		runnerOverride?: string,
		acceptCandidate: (testFile: string) => boolean = () => true,
	): { testFile: string; runner: string } | null {
		const ext = path.extname(sourceFilePath);
		const basename = path.basename(sourceFilePath, ext);
		const dir = path.dirname(sourceFilePath);
		const patterns = SOURCE_TO_TEST_PATTERNS.find(
			(p) => p.ext === ext.toLowerCase(),
		);
		if (!patterns) return null;

		const detected = runnerOverride
			? { runner: runnerOverride, config: RUNNERS[runnerOverride] }
			: this.detectRunner(cwd, sourceFilePath);
		if (!detected) return null;

		// Relative subdirectory of the source file, used to check a mirrored
		// test-tree layout (tests/<same-subdir>/<basename><testExt>), on top of
		// the flat tests/<basename><testExt> layout already checked below.
		// Null when the source file sits at the project root (dir === ".") or
		// falls outside cwd — in that case there is no subdir to mirror.
		const relDir = this.relativeSourceDir(sourceFilePath, cwd);

		// Check each potential test file location
		for (let i = 0; i < patterns.testExts.length; i++) {
			const testExt = patterns.testExts[i];
			const testDir = patterns.dirs[i];

			// Handle glob patterns (pytest style: test_*.py)
			if (testExt.includes("*")) {
				const pattern = testExt.replace(/\*/g, basename);
				const searchDirs =
					testDir === "."
						? [dir]
						: relDir
							? [path.join(cwd, testDir, relDir), path.join(cwd, testDir)]
							: [path.join(cwd, testDir)];

				for (const searchDir of searchDirs) {
					let files;
					try {
						files = fs.readdirSync(searchDir);
					} catch (err) {
						void err;
						continue;
					}

					const match = files.find(
						(f) =>
							(f === pattern ||
								(f.startsWith("test_") &&
									f.endsWith(".py") &&
									f.includes(basename))) &&
							acceptCandidate(path.join(searchDir, f)),
					);
					if (match) {
						const testPath = path.join(searchDir, match);
						this.log(`Found test file: ${testPath}`);
						return { testFile: testPath, runner: detected.runner };
					}
				}

				// None of the exact-mirror candidates matched. Python test
				// suites commonly group tests by kind (tests/unit/,
				// tests/integration/) rather than mirroring the source tree,
				// so do a depth-bounded recursive search under the test
				// root as a last resort before falling back to import
				// scanning — bounded so a large repo can't turn this into
				// an unbounded directory walk.
				if (testDir !== ".") {
					const recursiveMatch = this.findPytestMatchRecursive(
						path.join(cwd, testDir),
						pattern,
						basename,
						MAX_PYTEST_RECURSE_DEPTH,
						acceptCandidate,
					);
					if (recursiveMatch) {
						this.log(`Found test file (recursive): ${recursiveMatch}`);
						return { testFile: recursiveMatch, runner: detected.runner };
					}
				}
			} else {
				// Exact pattern match (jest/vitest style)
				const testFilename = basename + testExt;
				// A testExt equal to the pattern's own ext (Rust: the tests live in
				// the source) names the source itself, so the same-directory probe
				// spells it as the file does (`lib.RS`, never the `lib.rs` twin).
				const sameDirFilename =
					testExt === patterns.ext ? basename + ext : testFilename;
				const searchPaths = [
					path.join(dir, sameDirFilename), // same directory
					path.join(dir, "__tests__", testFilename), // __tests__ subdirectory
					...(relDir
						? [
								path.join(cwd, "tests", relDir, testFilename), // mirrored tests/<subdir>/
								path.join(cwd, "__tests__", relDir, testFilename), // mirrored __tests__/<subdir>/
							]
						: []),
					path.join(cwd, "tests", testFilename), // top-level tests/
					path.join(cwd, "__tests__", testFilename), // top-level __tests__/
					// PHP/Elixir-style source-root mirroring (e.g. src/Foo/Bar.php ->
					// tests/Foo/BarTest.php, lib/accounts/user.ex ->
					// test/accounts/user_test.exs): strips a conventional source-root
					// segment and mirrors under this pattern's OWN configured test
					// root (testDir), not the hardcoded "tests"/"__tests__" above —
					// ExUnit's root is "test" (singular), which those don't cover.
					...this.sourceRootMirroredCandidates(dir, cwd, testDir, testFilename),
				];

				for (const testPath of searchPaths) {
					if (fs.existsSync(testPath) && acceptCandidate(testPath)) {
						this.log(`Found test file: ${testPath}`);
						return { testFile: testPath, runner: detected.runner };
					}
				}
			}
		}

		// Basename lookup found nothing — try import scanning as a fallback.
		const importMatch = this.findTestFileByImport(
			sourceFilePath,
			cwd,
			acceptCandidate,
		);
		if (importMatch) {
			return { testFile: importMatch, runner: detected.runner };
		}

		return null;
	}

	/**
	 * Select the most useful test target for this edit.
	 *
	 * Strategy:
	 * 1) If there are known failing tests, rerun those first (fast feedback loop).
	 * 2) Otherwise run related tests for the edited file.
	 */
	getTestRunTarget(
		sourceFilePath: string,
		cwd: string,
		turnIndex?: number,
	): {
		testFile: string;
		runner: string;
		config: RunnerConfig;
		strategy: "failed-first" | "related" | "self";
	} | null {
		const detected = this.detectRunner(cwd, sourceFilePath);
		if (!detected) return null;

		const failedSet = this.getFailedTargets(cwd, detected.runner);

		// If the edited file is itself a test file, there's no "related test"
		// to discover — running findTestFile on it would strip its own
		// extension and search for nonsense like foo.test.test.ts. Skip
		// discovery entirely and treat the file as its own target.
		const selfIsTest = this.isTestFile(sourceFilePath, cwd, detected.runner);
		const related = selfIsTest
			? null
			: this.findTestFile(sourceFilePath, cwd, detected.runner, (candidate) => {
					const checkoutRoot = foreignGitRoot(candidate, cwd);
					if (!checkoutRoot) return true;
					recordDegradationOnce({
						kind: "test-discovery-foreign-checkout",
						subject: createHash("sha256")
							.update(JSON.stringify([cwd, candidate, checkoutRoot]))
							.digest("hex"),
						reason: "automatic test candidate belongs to another Git checkout",
						metadata: { cwd, candidate, checkoutRoot, runner: detected.runner },
					});
					return false;
				});

		if (failedSet && failedSet.size > 0) {
			const failedFirst = this.retireIneligibleFailedTargets({
				cwd,
				runner: detected.runner,
				failedTargets: failedSet,
				relatedAbs: related ? path.resolve(related.testFile) : undefined,
				selfAbs: selfIsTest ? path.resolve(sourceFilePath) : undefined,
				turnIndex,
			});
			if (failedFirst) {
				return {
					testFile: failedFirst,
					runner: detected.runner,
					config: detected.config,
					strategy: "failed-first",
				};
			}
		}

		if (selfIsTest) {
			return {
				testFile: path.resolve(sourceFilePath),
				runner: detected.runner,
				config: detected.config,
				strategy: "self",
			};
		}

		if (!related) return null;

		return {
			testFile: path.resolve(related.testFile),
			runner: detected.runner,
			config: detected.config,
			strategy: "related",
		};
	}

	/**
	 * The working directory the test-runner CHILD is spawned in (#2871).
	 *
	 * AGENTS.md defect shape 40: `resolveToolCwd` is the one seam for a child
	 * process's cwd, and this file resolved its own — it handed
	 * `safeSpawnAsync` the dispatch root, so `RUNNERS.go.args` built
	 * `./tools/tapctl/internal/lightning` relative to a root module that does
	 * not own that package. Marker discovery, the `.git` fallback, the
	 * dispatch-root fallback, the `$HOME` ceiling, the once-per-key `tool-cwd`
	 * log line and the bounded `tool-cwd-resolution` degradation now all come
	 * from the seam, with the runner's own table as the markers.
	 *
	 * This is a SECOND value, never a reassignment of `cwd`: the failed-target
	 * ledger (`recordResult` → `getFailedTargets`, read back by
	 * `getTestRunTarget`) is keyed by the DISPATCH root, and re-keying it per
	 * module would make a recorded failure unfindable from the turn that
	 * selects targets.
	 *
	 * Review round 2, F6: there is deliberately NO clamp on a resolution that
	 * lands outside the dispatch root. The seam only answers outside it when
	 * the FILE is outside it (`tool-cwd.ts`: every in-tree branch is
	 * `isUnderDir`-checked), and the one production caller —
	 * `turn-end/test-runs.ts`'s turn-end batch, on both the fresh and the deferred
	 * path — filters every target through `isExcludedTestTarget`, which fails
	 * CLOSED out of tree (#2522). Round 1 shipped that clamp plus a
	 * `tool-cwd-resolution` ledger row for it; neither could fire in a live
	 * session, so the row was a record nothing could observe and the guard was
	 * defence against a caller that does not exist. Both are gone. If a second
	 * caller is ever added that can pass an out-of-tree file, it needs this
	 * decision made where that caller is, with a test that reaches it.
	 */
	/**
	 * Run tests for a specific file without blocking the event loop, so LSP
	 * messages, other file writes, and all async operations continue while
	 * tests run.
	 */
	async runTestFileAsync(
		testFile: string,
		cwd: string,
		runner: string,
		config: RunnerConfig,
	): Promise<TestResult>;
	async runTestFileAsync(
		testFile: string,
		cwd: string,
		request: TestRunRequest,
	): Promise<TestResult>;
	async runTestFileAsync(
		testFile: string,
		cwd: string,
		runnerOrRequest: string | TestRunRequest,
		legacyConfig?: RunnerConfig,
	): Promise<TestResult> {
		const absoluteTestFile = path.resolve(testFile);
		let request: TestRunRequest;
		if (typeof runnerOrRequest === "string") {
			if (!legacyConfig) {
				return this.emptyResult(
					absoluteTestFile,
					"",
					runnerOrRequest,
					"Runner configuration missing",
				);
			}
			request = { runner: runnerOrRequest, config: legacyConfig };
		} else {
			request = runnerOrRequest;
		}
		const {
			runner,
			config,
			turnIndex,
			signal,
			displayRoot,
			requireOwnInstall,
		} = request;
		if (!fs.existsSync(absoluteTestFile)) {
			return this.emptyResult(
				absoluteTestFile,
				"",
				runner,
				"Test file not found",
			);
		}

		const settle = (result: TestResult): TestResult => {
			for (const covered of [absoluteTestFile, ...(request.alsoCovers ?? [])])
				this.recordResult({
					cwd,
					runner,
					testFile: covered,
					result,
					turnIndex,
				});
			return result;
		};

		// #5257: the per-run scratch directory a file-reporting runner writes its
		// JSON report into; removed in the `finally` below on every exit path.
		let reportDir: string | undefined;
		try {
			const spawnCwd = resolveToolCwd(
				"runner",
				runner,
				absoluteTestFile,
				spawnCwdRoots(config, cwd),
			).cwd;
			const resolved = await this.resolveExec(
				runner,
				config,
				absoluteTestFile,
				cwd,
				spawnCwd,
				requireOwnInstall,
			);
			const { command, env, ownInstall } = resolved;
			// `npx` starts in pi-lens's own folder, where the runner finds no
			// config and no test, and passes (#5410): never run it.
			if (command === "npx" || (requireOwnInstall && !ownInstall)) {
				return settle({
					...this.emptyResult(absoluteTestFile, "", runner),
					notRun: "no-runner-install",
				});
			}
			// #5257: never the project tree (vitest 5's default report path) and
			// never a fixed name: one directory per run, under the scanner scratch
			// root that harnesses sweep.
			let reportPath: string | undefined;
			if (config.reportToFile) {
				reportDir = fs.mkdtempSync(
					path.join(scannerReportParentDir(), "pi-lens-testreport-"),
				);
				reportPath = path.join(reportDir, "report.json");
			}
			const args =
				reportPath === undefined
					? resolved.args
					: [...resolved.args, `--outputFile=${reportPath}`];
			this.log(
				`Running (async): ${command} ${args.join(" ")} (cwd ${spawnCwd})`,
			);

			const result = await safeSpawnAsync(command, args, {
				cwd: spawnCwd,
				timeout: 60000,
				env: config.env ? { ...(env ?? process.env), ...config.env } : env,
				// #2522 R2 F1. `safeSpawnAsync` resolves `options.signal ?? ambient`,
				// so an absent batch signal keeps the pre-#2522 ambient behaviour.
				signal,
			});

			const stdout = result.stdout || "";
			const stderr = result.stderr || "";
			// #5257: the report file when the runner is asked for one
			// (`reportToFile`). Stdout is no fallback for it: with `--outputFile`
			// vitest 3.2.4 and 5.0.5 both print only `JSON report written to <path>`
			// (probed #5270), so an absent or empty file is an unreadable report
			// and the parser returns an error result.
			// A file that exists but cannot be read throws into this run's catch,
			// which returns an error result (never a clean one).
			const reportText =
				reportPath !== undefined && fs.existsSync(reportPath)
					? fs.readFileSync(reportPath, "utf-8")
					: "";
			const jsonOutput = reportPath === undefined ? stdout : reportText;

			if (result.error) {
				this.log(`Runner error: ${result.error.message}`);
				return settle(
					this.emptyResult(
						absoluteTestFile,
						"",
						runner,
						`Runner error: ${result.error.message}`,
					),
				);
			}

			let parsed: TestResult;
			switch (runner) {
				case "vitest":
					parsed = this.parseVitestOutput(
						jsonOutput,
						stderr,
						absoluteTestFile,
						displayRoot ?? cwd,
						runner,
					);
					break;
				case "jest":
					parsed = this.parseJestOutput(
						stdout,
						stderr,
						absoluteTestFile,
						displayRoot ?? cwd,
						runner,
					);
					break;
				case "pytest":
					parsed = this.parsePytestOutput(
						stdout,
						stderr,
						result.status ?? 0,
						absoluteTestFile,
						cwd,
						runner,
						displayRoot ?? cwd,
						spawnCwd,
					);
					break;
				case "phpunit":
					parsed = this.parsePhpunitOutput(
						stdout,
						stderr,
						result.status ?? 0,
						absoluteTestFile,
						runner,
						displayRoot ?? cwd,
						cwd,
						spawnCwd,
					);
					break;
				case "mix":
					parsed = this.parseMixTestOutput(
						stdout,
						stderr,
						result.status ?? 0,
						absoluteTestFile,
						runner,
						displayRoot ?? cwd,
						cwd,
						spawnCwd,
					);
					break;
				default:
					parsed = this.parseGenericRunnerOutput(
						stdout,
						stderr,
						result.status ?? 0,
						absoluteTestFile,
						runner,
						displayRoot ?? cwd,
						cwd,
						spawnCwd,
						request.alsoCovers,
					);
					break;
			}

			return settle(parsed);
		} catch (err: any) {
			this.log(`Run error: ${err.message}`);
			return settle(
				this.emptyResult(absoluteTestFile, "", runner, err.message),
			);
		} finally {
			if (reportDir !== undefined) {
				fs.rmSync(reportDir, { recursive: true, force: true });
			}
		}
	}

	private getFailedTargets(
		cwd: string,
		runner: string,
		create = false,
	): PathKeyedMap<FailedTargetEntry> | undefined {
		let roots = this.failedTestsByRunner.get(runner);
		if (!roots && create) {
			roots = new PathKeyedMap<PathKeyedMap<FailedTargetEntry>>(
				canonicalFailedPath,
			);
			this.failedTestsByRunner.set(runner, roots);
		}
		if (!roots) return undefined;

		const root = canonicalFailedPath(cwd);
		let targets = roots.get(root);
		if (!targets && create) {
			targets = new PathKeyedMap<FailedTargetEntry>(canonicalFailedPath);
			roots.set(root, targets);
		}
		return targets;
	}

	private deleteFailedRoot(cwd: string, runner: string): void {
		const roots = this.failedTestsByRunner.get(runner);
		if (!roots) return;
		roots.delete(canonicalFailedPath(cwd));
		if (roots.size === 0) this.failedTestsByRunner.delete(runner);
	}

	private failedTargetCount(runner: string): number {
		const roots = this.failedTestsByRunner.get(runner);
		if (!roots) return 0;
		let count = 0;
		for (const targets of roots.values()) count += targets.size;
		return count;
	}

	private evictOldestFailedTarget(runner: string): string | undefined {
		const roots = this.failedTestsByRunner.get(runner);
		if (!roots) return undefined;
		let oldest:
			| {
					root: string;
					identity: string;
					entry: FailedTargetEntry;
			  }
			| undefined;
		for (const [root, targets] of roots) {
			for (const [identity, entry] of targets) {
				if (!oldest || entry.sequence < oldest.entry.sequence) {
					oldest = { root, identity, entry };
				}
			}
		}
		if (!oldest) return undefined;

		const targets = roots.get(oldest.root);
		targets?.delete(oldest.identity);
		if (targets?.size === 0) roots.delete(oldest.root);
		if (roots.size === 0) this.failedTestsByRunner.delete(runner);
		return oldest.entry.displayPath;
	}

	private classifyFailedTarget(candidate: string): {
		status: "present" | "missing" | "indeterminate";
		errorCode?: string;
	} {
		try {
			this.statFailedTarget(candidate);
			return { status: "present" };
		} catch (error) {
			const errorCode = filesystemErrorCode(error);
			if (errorCode === "ENOENT" || errorCode === "ENOTDIR") {
				return { status: "missing", errorCode };
			}
			return { status: "indeterminate", errorCode };
		}
	}

	private recordFailedTargetState(record: FailedTargetStateRecord): void {
		const { outcome, runner, candidate, errorCode, turnIndex } = record;
		const boundedTarget =
			candidate.length <= LEDGER_FIELD_MAX
				? candidate
				: `…${candidate.slice(1 - LEDGER_FIELD_MAX)}`;
		const targetIdentity = createHash("sha256")
			.update(runner)
			.update("\0")
			.update(candidate)
			.digest("hex");
		const identity = `${outcome}:${targetIdentity}`;
		const payload = {
			durationMs: 0,
			filePath: boundedTarget,
			metadata: {
				outcome,
				runner,
				errorCode: errorCode ?? "unknown",
			},
		};
		const options = {
			ledgerKind: "test-runner-failed-target-state" as const,
			risingEdgePer: "identity" as const,
			reason: `${outcome}: ${boundedTarget}`,
		};
		emitBounded(
			"test_runner_failed_target_state",
			identity,
			payload,
			turnIndex === undefined
				? options
				: {
						...options,
						capPerTurn: {
							limit: FAILED_TARGET_DETAIL_CAP_PER_TURN,
							turnIndex,
						},
					},
		);
	}

	/**
	 * Retire confirmed-missing or foreign-checkout failed-first entries, then
	 * return one usable target. A bounded prefix is checked; remaining candidates
	 * carry over to the next selection instead of adding unbounded synchronous
	 * filesystem work to turn_end. Related/self targets keep priority. An entry
	 * whose last run gave no answer comes after the failed ones, and never takes
	 * the place of a related or self target (#6797).
	 */
	private retireIneligibleFailedTargets(
		selection: FailedTargetSelection,
	): string | undefined {
		const { cwd, runner, failedTargets, relatedAbs, selfAbs, turnIndex } =
			selection;
		let checked = 0;
		const inspected = new Set<string>();
		const inspect = (
			identity: string,
			entry: FailedTargetEntry,
		): string | undefined => {
			if (checked >= MAX_FAILED_TARGET_CHECKS_PER_SELECTION) return undefined;
			checked += 1;
			inspected.add(identity);
			const candidate = entry.displayPath;
			// A Git boundary can appear after admission. Retire here, before
			// selection, so the turn-end spawn gate cannot starve parent failures.
			if (foreignGitRoot(candidate, cwd)) {
				failedTargets.delete(identity);
				this.recordFailedTargetState({
					outcome: "retired-nested-checkout",
					runner,
					candidate,
					turnIndex,
				});
				return undefined;
			}
			const verdict = this.classifyFailedTarget(candidate);
			if (verdict.status === "missing") {
				failedTargets.delete(identity);
				this.recordFailedTargetState({
					outcome: "retired-missing",
					runner,
					candidate,
					errorCode: verdict.errorCode,
					turnIndex,
				});
				return undefined;
			}
			if (verdict.status === "indeterminate") {
				this.recordFailedTargetState({
					outcome: "retained-indeterminate",
					runner,
					candidate,
					errorCode: verdict.errorCode,
					turnIndex,
				});
			}
			return candidate;
		};

		for (const preferred of [relatedAbs, selfAbs]) {
			if (!preferred) continue;
			const identity = canonicalFailedPath(preferred);
			const entry = failedTargets.get(identity);
			if (!entry) continue;
			const selected = inspect(identity, entry);
			if (selected) return selected;
		}

		for (const failed of (relatedAbs ?? selfAbs) ? [true] : [true, false]) {
			for (const [identity, entry] of failedTargets) {
				if (entry.failed !== failed || inspected.has(identity)) continue;
				if (checked >= MAX_FAILED_TARGET_CHECKS_PER_SELECTION) break;
				const selected = inspect(identity, entry);
				if (selected) return selected;
			}
		}

		if (failedTargets.size === 0) this.deleteFailedRoot(cwd, runner);
		return undefined;
	}

	/**
	 * Check if a source file has corresponding tests (without running them)
	 */
	hasTestFile(sourceFilePath: string, cwd: string): boolean {
		return this.findTestFile(sourceFilePath, cwd) !== null;
	}

	/**
	 * Suggest test files for a list of source files.
	 * Returns deduplicated test file paths with their corresponding source file.
	 */
	suggestTestFiles(
		sourceFiles: string[],
		cwd: string,
	): Array<{ testFile: string; sourceFile: string; runner: string }> {
		const seen = new Set<string>();
		const results: Array<{
			testFile: string;
			sourceFile: string;
			runner: string;
		}> = [];
		for (const sourceFile of sourceFiles) {
			const found = this.findTestFile(sourceFile, cwd);
			if (!found) continue;
			const abs = path.resolve(found.testFile);
			if (seen.has(abs)) continue;
			seen.add(abs);
			results.push({ testFile: abs, sourceFile, runner: found.runner });
		}
		return results;
	}

	// --- Shared JSON test output parser (Vitest + Jest share the same structure) ---

	private parseJsonTestOutput(
		stdout: string,
		stderr: string,
		testFile: string,
		cwd: string,
		runner: string,
	): TestResult {
		interface JsonResult {
			numPassedTests: number;
			numFailedTests: number;
			success?: boolean;
			// #1452: neither reporter emits `numSkippedTests`. Measured against
			// vitest 4.1.10 and jest 30.4.2: a `test.skip` lands in
			// `numPendingTests`, and `test.todo` in `numTodoTests`. Kept in the
			// shape (and still read first) because older reporter versions did
			// emit it and reading a present field costs nothing.
			numSkippedTests?: number;
			numPendingTests?: number;
			numTodoTests?: number;
			testResults?: Array<{
				name: string;
				status: string;
				message?: string;
				// #1452: per-suite wall clock, epoch ms. Present in BOTH reporters
				// (vitest emits `endTime` as a float). NOT `perfStats` — see
				// `jsonRunDurationMs`.
				startTime?: number;
				endTime?: number;
				assertionResults?: Array<{
					status: string;
					title: string;
					duration?: number | null;
					failureMessages?: string[];
					location?: { line: number; column: number };
				}>;
			}>;
		}

		try {
			const json: JsonResult = JSON.parse(stdout);
			// #5257: admit only a report that carries the reporter's two counts.
			// `{}`, `null`, a bare string or an array parse as JSON and used to read
			// as an empty clean run.
			if (
				json === null ||
				typeof json !== "object" ||
				!Number.isFinite(json.numPassedTests) ||
				!Number.isFinite(json.numFailedTests)
			) {
				throw new Error("not a test report");
			}
			const failures: TestFailure[] = [];

			for (const suite of json.testResults || []) {
				if (suite.status === "failed" && suite.assertionResults) {
					for (const test of suite.assertionResults) {
						if (test.status === "failed") {
							failures.push({
								name: test.title,
								message:
									test.failureMessages?.[0] || suite.message || "Test failed",
								location: test.location
									? `${path.relative(cwd, testFile)}:${test.location.line}`
									: undefined,
								stack: this.truncateStack(test.failureMessages?.join("\n")),
							});
						}
					}
				}
			}

			// #5257: the run reported itself unsuccessful with no failed test to
			// name: a suite that could not load (an import error), or an unhandled
			// error. Counted zero and error-free that read as a clean run.
			const unsuccessful = json.success === false && json.numFailedTests === 0;
			const unloadable = unsuccessful
				? (json.testResults ?? []).find((suite) => suite.status === "failed")
				: undefined;
			const [loadMessage = ""] = (
				unloadable?.message ?? "the runner reported success: false"
			).split("\n", 1);
			const loadError = `Test run failed without a failed test: ${loadMessage.slice(0, 300)}`;

			return {
				file: testFile,
				sourceFile: "",
				runner,
				...(unsuccessful ? { error: loadError } : {}),
				passed: json.numPassedTests || 0,
				failed: json.numFailedTests || 0,
				// #1452: `numSkippedTests` is absent from both reporters' JSON, so
				// this read was always 0. `numPendingTests` is where a `test.skip`
				// actually lands; `numTodoTests` is counted with it because the
				// text parsers (pytest `N skipped`, mix `N excluded` + `N skipped`)
				// also fold every not-run test into one `skipped` figure.
				// `??` would accept a present 0, so a reporter that emits
				// `numSkippedTests: 0` beside a real `numPendingTests` would
				// reproduce the very defect this removes. Take the larger reading.
				skipped: Math.max(
					json.numSkippedTests ?? 0,
					(json.numPendingTests || 0) + (json.numTodoTests || 0),
				),
				failures,
				duration: this.jsonRunDurationMs(json.testResults),
			};
		} catch (err) {
			void err;
			// #5257: shape 10. Output the parser cannot read is an ERROR result
			// whatever the stdout says; with no `FAIL` in it the old branch returned
			// an error-free zero, which `handleTurnEnd` read as "all tests passed".
			const failed = stdout.includes("FAIL") || stderr.includes("FAIL");
			return this.emptyResult(
				testFile,
				"",
				runner,
				failed
					? "Tests failed (could not parse output)"
					: `Could not read ${runner} test output (no report)`,
			);
		}
	}

	/**
	 * #1452: real run duration in ms from a vitest/jest `--json` payload.
	 *
	 * NOT `testResults[].perfStats`. That field exists on jest's INTERNAL
	 * `TestResult`, but the JSON reporter's `formatTestResults` projects it to
	 * per-suite `startTime`/`endTime` and drops it — measured absent from both
	 * vitest 4.1.10 and jest 30.4.2 output, so reading it would have left this
	 * at 0. The per-suite epoch pair is what both reporters actually emit.
	 *
	 * Wall-clock SPAN across suites (max end - min start), not a sum: suites in
	 * one payload may have run in parallel workers, and summing would report
	 * more elapsed time than the run took. With the single suite pi-lens
	 * actually produces (one test file per invocation) the two agree.
	 *
	 * The span excludes the runner's own startup: the top-level `startTime` is
	 * ~330ms earlier than the first suite's on this repo. What the per-suite
	 * pair then measures is NOT the same quantity across runners. On vitest it
	 * tracks test time closely (135ms span against 134ms of summed assertions),
	 * but jest stamps a suite's `startTime` before transform and module load,
	 * so the same fields give 5595ms against 128ms of assertions. Both are
	 * honest suite wall clock; neither is comparable to the other, and only the
	 * vitest figure is close to what pytest's `in 0.05s` or ExUnit's
	 * `Finished in 0.05 seconds` report.
	 *
	 * Falls back to the summed per-assertion `duration` when a reporter omits
	 * the suite pair. Never returns a negative or non-finite value — a garbled
	 * payload must degrade to "unmeasured", not to a wrong number.
	 *
	 * #1479: that degradation is now literal. This used to return 0 for a
	 * payload it could not read, which is the figure a sub-millisecond suite
	 * also produces, so the caller could not tell them apart. It returns
	 * `undefined` instead. A readable pair whose span is 0 still returns 0,
	 * because that is a measurement.
	 */
	private jsonRunDurationMs(
		suites:
			| Array<{
					startTime?: number;
					endTime?: number;
					assertionResults?: Array<{ duration?: number | null }>;
			  }>
			| undefined,
	): number | undefined {
		let minStart = Number.POSITIVE_INFINITY;
		let maxEnd = Number.NEGATIVE_INFINITY;
		let assertionTotal = 0;
		for (const suite of suites || []) {
			if (
				typeof suite.startTime === "number" &&
				Number.isFinite(suite.startTime) &&
				typeof suite.endTime === "number" &&
				Number.isFinite(suite.endTime)
			) {
				minStart = Math.min(minStart, suite.startTime);
				maxEnd = Math.max(maxEnd, suite.endTime);
			}
			for (const assertion of suite.assertionResults || []) {
				if (
					typeof assertion.duration === "number" &&
					Number.isFinite(assertion.duration) &&
					assertion.duration > 0
				) {
					assertionTotal += assertion.duration;
				}
			}
		}
		const span = maxEnd - minStart;
		if (Number.isFinite(span) && span > 0) return toMeasuredDurationMs(span);
		if (assertionTotal > 0) return toMeasuredDurationMs(assertionTotal);
		// Ordering above is unchanged from #1452 on purpose: a positive span
		// still beats the assertion sum, and the sum still beats a suite pair
		// that read as zero. Only the terminal case moved. A pair we could
		// read whose span is 0 is a run that took under a millisecond — report
		// it. Everything else was never measured.
		if (Number.isFinite(span) && span === 0) return toMeasuredDurationMs(span);
		return undefined;
	}

	// --- Vitest Parser ---
	private parseVitestOutput(
		stdout: string,
		stderr: string,
		testFile: string,
		cwd: string,
		runner: string,
	): TestResult {
		return this.parseJsonTestOutput(stdout, stderr, testFile, cwd, runner);
	}

	// --- Jest Parser ---
	private parseJestOutput(
		stdout: string,
		stderr: string,
		testFile: string,
		cwd: string,
		runner: string,
	): TestResult {
		return this.parseJsonTestOutput(stdout, stderr, testFile, cwd, runner);
	}

	// --- Pytest Parser (text-based, no JSON dependency) ---

	/**
	 * #3871: a text runner prints a path relative to the directory it ran in
	 * (`spawnCwd`, first in `bases`) or to the dispatch root. The first base
	 * that holds the file wins; a path that resolves nowhere stays as printed,
	 * and an absent capture is no location.
	 */
	private renderTextLocation(
		displayRoot: string,
		bases: readonly string[],
		file: string | undefined,
		line: string | undefined,
	): string | undefined {
		if (file === undefined || line === undefined) return undefined;
		for (const base of bases) {
			const resolved = path.resolve(base, file);
			if (fs.existsSync(resolved)) {
				return `${toPosix(path.relative(displayRoot, resolved))}:${line}`;
			}
		}
		return `${file}:${line}`;
	}

	private parsePytestOutput(
		stdout: string,
		stderr: string,
		exitCode: number,
		testFile: string,
		cwd: string,
		runner: string,
		displayRoot: string = cwd,
		spawnCwd: string = cwd,
	): TestResult {
		const failures: TestFailure[] = [];
		const output = `${stdout}\n${stderr}`;

		// #1479: `duration` stays undefined unless pytest emits its own `in N.NNs`
		// summary. A measured `in 0.00s` remains a real zero.
		const { passed, failed, skipped, errors, duration } =
			parsePytestSummary(output);

		// Parse individual failures: "FAILED tests/test_foo.py::test_something - AssertionError: ..."
		const failureRegex = /FAILED\s+(\S+::\S+)\s*-\s*(.+?)(?:\n|$)/g; // NOSONAR S8786: one line of pytest output, bounded only by the 32 MiB spawn output cap; quadratic on a long `::` run (#6253)
		let match;
		while ((match = failureRegex.exec(output)) !== null) {
			const [file, ...testParts] = match[1].split("::");
			const location = this.renderTextLocation(
				displayRoot,
				[spawnCwd, cwd],
				file,
				testParts.join("::"),
			);
			failures.push({
				name: match[1],
				message: match[2].trim().slice(0, 500),
				...(location === undefined ? {} : { location }),
			});
		}

		// Also look for assertion errors with traceback
		// #4148: `\s*\n\s*` was ambiguous over a blank run and `_{10,}` rescanned
		// its run from every offset; same matches, linear time.
		const tracebackRegex =
			/(?<!_)_{10,}[^\S\n]*\n\s*(\w+Error:\s*.+?)(?:\n|$)/gs; // NOSONAR S8786: one line of pytest output, bounded only by the 32 MiB spawn output cap; no super-linear input found by blank, digit, colon and token-run probes to 16k chars (#6253)
		while ((match = tracebackRegex.exec(output)) !== null) {
			// Add to last failure if exists, or create generic
			if (failures.length > 0 && !failures[failures.length - 1].stack) {
				failures[failures.length - 1].stack = match[1].trim().slice(0, 1000);
			}
		}

		return {
			file: testFile,
			sourceFile: "",
			runner,
			passed,
			failed,
			skipped,
			failures,
			duration,
			error:
				exitCode === 4
					? "Pytest configuration error"
					: exitCode === 2
						? "Pytest interrupted"
						: // #5270: the `N error(s)` term is a collection or fixture error:
							// that test never ran, so `1 passed, 1 error` is no pass.
							errors > 0
							? `Pytest reported ${errors} error${errors === 1 ? "" : "s"} (collection or fixture)`
							: // #5257: any other non-zero exit with no counted pass or failure
								// is a run whose summary was not read (exit 3 internal error,
								// exit 1 with an unrecognised summary), never a clean zero. A
								// summary that counted passes and no failure is the run's own
								// threshold (`--cov-fail-under` exits 1): a pass, not a runner
								// error (#5276 r1). Exit 5 is pytest's own "no tests
								// collected", a zero-test run `isCompletedPassResult` already
								// refuses to count as a pass.
								exitCode !== 0 && exitCode !== 5 && passed === 0 && failed === 0
								? `Pytest exited with ${exitCode} (no summary read)`
								: // #5270 acceptance 2 (#5276 r2): exit 3 is an internal error or
									// `pytest.exit(returncode=3)`. The run stopped early, so the
									// summary it still prints (`1 passed`) is partial, whatever it
									// counts. Exit 1 with passes stays the threshold case above.
									exitCode === 3
									? "Pytest internal error (exit 3)"
									: undefined,
		};
	}

	// --- PHPUnit Parser (text-based, default CLI output) ---

	private parsePhpunitOutput(
		stdout: string,
		stderr: string,
		exitCode: number,
		testFile: string,
		runner: string,
		displayRoot: string = path.dirname(testFile),
		cwd: string = path.dirname(testFile),
		spawnCwd: string = cwd,
	): TestResult {
		const output = `${stdout}\n${stderr}`;
		let passed = 0;
		let failed = 0;
		let skipped = 0;

		// Success (or success-with-incomplete/skipped): "OK (12 tests, 34 assertions)"
		const okMatch = output.match(
			/OK\s*\((\d+)\s+tests?,\s*\d+\s+assertions?\)/i,
		);
		if (okMatch) {
			passed = Number.parseInt(okMatch[1], 10);
		} else {
			// Failure summary: "Tests: 12, Assertions: 34, Errors: 1, Failures: 2, Skipped: 1."
			const testsMatch = output.match(/Tests:\s*(\d+)/i);
			const failuresMatch = output.match(/Failures:\s*(\d+)/i);
			const errorsMatch = output.match(/Errors:\s*(\d+)/i);
			const skippedMatch = output.match(/Skipped:\s*(\d+)/i);

			const total = testsMatch ? Number.parseInt(testsMatch[1], 10) : 0;
			const failures = failuresMatch
				? Number.parseInt(failuresMatch[1], 10)
				: 0;
			const errors = errorsMatch ? Number.parseInt(errorsMatch[1], 10) : 0;
			skipped = skippedMatch ? Number.parseInt(skippedMatch[1], 10) : 0;
			failed = failures + errors;
			passed = Math.max(0, total - failed - skipped);
		}

		// Individual failures: "1) Foo\BarTest::testSomething"
		const failures: TestFailure[] = [];
		const failureRegex = /^\d+\)\s+(\S+)/gm;
		let match;
		while ((match = failureRegex.exec(output)) !== null) {
			// #3871 r3: `[^\S\n]*`, not `\s*`, after a line anchor. `\s*` crossed
			// newlines, so every line of a blank run rescanned the whole run.
			const afterFailure = output.slice(match.index + match[0].length);
			const nextFailure = afterFailure.search(/(?:^|\n)[^\S\n]*\d+\)\s/);
			const failureBlock =
				nextFailure === -1 ? afterFailure : afterFailure.slice(0, nextFailure);
			const locationMatch = /(?:^|\n)[^\S\n]*([^\s:]+\.php):(\d+)/.exec(
				failureBlock,
			);
			const location = this.renderTextLocation(
				displayRoot,
				[spawnCwd, cwd],
				locationMatch?.[1],
				locationMatch?.[2],
			);
			failures.push({
				name: match[1],
				message: match[1],
				...(location === undefined ? {} : { location }),
			});
		}

		// #1452: PHPUnit prints its own elapsed time and this parser dropped it,
		// so every PHPUnit run reported 0ms. Two shapes are accepted because the
		// summary changed across supported majors:
		//   PHPUnit >= 9.3   "Time: 00:00.123, Memory: 8.00 MB"   (HH:)MM:SS.mmm
		//   PHPUnit <= 9.2   "Time: 1.23 seconds, Memory: 10.00MB" | "Time: 123 ms"
		// NOT VERIFIED AGAINST A LIVE PHPUnit — there is no PHP toolchain on the
		// box this was written on. Both shapes are covered by unit tests against
		// literal summary lines taken from the PHPUnit printers, and the parser
		// leaves duration UNMEASURED when neither matches (#1479 — it used to
		// leave 0, which the turn-end log printed as a measurement), so an
		// unrecognised summary degrades to "we do not know" rather than to a
		// wrong figure.
		let duration: number | undefined;
		const clockMatch = output.match(
			/^Time:\s*(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?/im,
		);
		if (clockMatch) {
			const hours = clockMatch[1] ? Number.parseInt(clockMatch[1], 10) : 0;
			const minutes = Number.parseInt(clockMatch[2], 10);
			const seconds = Number.parseInt(clockMatch[3], 10);
			// ".1" is a tenth, ".12" hundredths — pad rather than parseInt, or
			// "Time: 00:00.1" would read as 1ms instead of 100ms.
			const millis = clockMatch[4]
				? Number.parseInt(clockMatch[4].padEnd(3, "0"), 10)
				: 0;
			duration = toMeasuredDurationMs(
				((hours * 60 + minutes) * 60 + seconds) * 1000 + millis,
			);
		} else {
			const legacyMatch = output.match(
				/^Time:\s*([\d.]+)\s*(seconds?|s|ms|milliseconds?|minutes?)\b/im,
			);
			if (legacyMatch) {
				const value = Number.parseFloat(legacyMatch[1]);
				const unit = legacyMatch[2].toLowerCase();
				const scale =
					unit.startsWith("ms") || unit.startsWith("milli")
						? 1
						: unit.startsWith("min")
							? 60_000
							: 1000;
				if (Number.isFinite(value) && value > 0) {
					duration = toMeasuredDurationMs(value * scale);
				}
			}
		}

		return {
			file: testFile,
			sourceFile: "",
			runner,
			passed,
			failed,
			skipped,
			failures,
			duration,
			error:
				exitCode !== 0 && passed === 0 && failed === 0
					? "PHPUnit runner error"
					: undefined,
		};
	}

	// --- mix test Parser (ExUnit, text-based, default CLI output) ---

	private parseMixTestOutput(
		stdout: string,
		stderr: string,
		exitCode: number,
		testFile: string,
		runner: string,
		displayRoot: string = path.dirname(testFile),
		cwd: string = path.dirname(testFile),
		spawnCwd: string = cwd,
	): TestResult {
		const output = `${stdout}\n${stderr}`;
		let passed = 0;
		let failed = 0;
		let skipped = 0;
		// #1479: undefined until ExUnit's own `Finished in N seconds` is read.
		let duration: number | undefined;

		// Summary: "3 tests, 1 failure" (optionally ", N excluded" / ", N skipped")
		const summaryMatch = output.match(
			/(?<!\d)(\d+)\s+tests?,\s*(\d+)\s+failures?(?:,\s*(\d+)\s+excluded)?(?:,\s*(\d+)\s+skipped)?/i, // NOSONAR S5843: one mix summary row; the lookbehind guard is the S8786 fix (#6253)
		);
		if (summaryMatch) {
			const total = Number.parseInt(summaryMatch[1], 10);
			failed = Number.parseInt(summaryMatch[2], 10);
			const excluded = summaryMatch[3]
				? Number.parseInt(summaryMatch[3], 10)
				: 0;
			const skippedCount = summaryMatch[4]
				? Number.parseInt(summaryMatch[4], 10)
				: 0;
			skipped = excluded + skippedCount;
			passed = Math.max(0, total - failed - skipped);
		}

		const durationMatch = output.match(/Finished in\s+([\d.]+)\s+seconds?/i);
		if (durationMatch) {
			duration = toMeasuredDurationMs(
				Number.parseFloat(durationMatch[1]) * 1000,
			);
		}

		// Individual failures: "  1) test some behavior (MyModuleTest)"
		const failures: TestFailure[] = [];
		// #3871 r3: `^[^\S\n]*`, not `^\s*`: the multiline anchor restarted at
		// every line of a blank run and `\s*` rescanned the rest of it.
		// #6253 (S8786): `\s+(.+?)\s*\(` overlapped three ways on a blank run,
		// cubic time on one `N)` line followed by thousands of blanks. The runs
		// are capped at 32: a real row has one blank after `N)` and at most one
		// before `(`.
		const failureRegex = /^[^\S\n]*\d+\)\s{1,32}(.+?)\s{0,32}\(([^)]+)\)\s*$/gm; // NOSONAR S8786: one line of mix test output, bounded only by the 32 MiB spawn output cap; quadratic on a long carriage-return run (#6253)
		let match;
		while ((match = failureRegex.exec(output)) !== null) {
			const afterFailure = output.slice(match.index + match[0].length);
			const nextFailure = afterFailure.search(/(?:^|\n)[^\S\n]*\d+\)\s/);
			const failureBlock =
				nextFailure === -1 ? afterFailure : afterFailure.slice(0, nextFailure);
			const locationMatch = /(?:^|\n)[^\S\n]*([^\s:]+\.exs):(\d+)/.exec(
				failureBlock,
			);
			failures.push({
				name: match[1].trim(),
				message: match[1].trim(),
				location:
					this.renderTextLocation(
						displayRoot,
						[spawnCwd, cwd],
						locationMatch?.[1],
						locationMatch?.[2],
					) ?? match[2].trim(),
			});
		}

		return {
			file: testFile,
			sourceFile: "",
			runner,
			passed,
			failed,
			skipped,
			failures,
			duration,
			error:
				exitCode !== 0 && passed === 0 && failed === 0
					? "mix test runner error"
					: undefined,
		};
	}

	// --- Generic text parser for non-JSON runners ---

	/**
	 * #1480: elapsed time for the runners `parseGenericRunnerOutput` handles.
	 *
	 * Before this, only go's `ok  pkg  0.25s` was read and every other runner
	 * reported a hardcoded 0. #1479 made the log tell "measured" from
	 * "unmeasured", but this parser is the `default:` arm behind cargo, dotnet,
	 * maven, gradle, rspec, minitest and every unrecognised runner, so all of
	 * them still reported a number nobody measured. Each runner below prints
	 * its elapsed time in the same summary block this parser already regexes
	 * for pass/fail counts.
	 *
	 * Absent, not 0, is the answer when nothing is found — see
	 * `TestResult.duration` and `run-duration.ts`. A probe that returned 0 here
	 * would be claiming a measurement.
	 *
	 * One parser serves all runners, so the probe is selected BY RUNNER NAME.
	 * Running every probe over every runner's output was the original shape of
	 * this code, and it let gradle borrow a number: `BUILD SUCCESSFUL in 3s`
	 * plus a preceding `... ok` line satisfied go's `ok <pkg> <n>s` probe, so
	 * the whole-build wall clock got reported as test time — the exact wrong
	 * number this function refuses to print. Gating on the runner makes that
	 * structurally impossible rather than merely unlikely, and it matters most
	 * for the `default:` arm of the switch, which is where an unrecognised or
	 * custom runner's arbitrary output lands.
	 *
	 * Within a runner the patterns are still anchored where an anchor helps,
	 * for the same reason #1452's PHPUnit `Time:` pattern is anchored: an
	 * unanchored /m match takes the FIRST hit over stdout+stderr, and a failure
	 * diff quoting "Finished in ..." would beat the real summary. Note what the
	 * `^` in `^Finished in` does and does not buy. It rejects a decoy that is
	 * INDENTED, which is what a quoted expectation or an assertion diff is; it
	 * does NOT rank two column-0 matches, so an unindented decoy printed by the
	 * suite itself would still win. It is a cheap filter for the common shape,
	 * not a proof of uniqueness. And it is not an anchor to the counts line for
	 * rspec or minitest: both print their elapsed time on a `Finished in ...`
	 * line and their counts (`3 examples, 0 failures`, `1 runs, 1 assertions,
	 * ...`) on a different line.
	 *
	 * KNOWN LIMIT — first summary only. cargo across multiple crates, `dotnet
	 * test` across multiple assemblies, and `go test ./...` across multiple
	 * packages each print one summary per unit, and these probes take the
	 * first. A multi-unit run therefore UNDER-REPORTS its duration. That is
	 * left as-is deliberately: the count parsers below have the same first-match
	 * shape for those runners, so duration and counts describe the same scope.
	 * Fixing one without the other would trade an under-report for an
	 * inconsistency. Pinned by test so it stays a known limit, not an accident.
	 *
	 * Formats and how each was verified:
	 *
	 * - go — `ok  example.com/pkg  0.253s`. Pre-existing pattern, unchanged
	 *   apart from the shared finite/non-negative guard.
	 *
	 * - cargo — `test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured;
	 *   0 filtered out; finished in 0.253s`. NOT VERIFIED AGAINST A LIVE CARGO
	 *   RUN — this box has no MSVC linker, so `cargo test` cannot link. Format
	 *   read out of the libtest printer shipped with the local rustc 1.94.1:
	 *   `library/test/src/formatters/pretty.rs` builds `"; finished in
	 *   {exec_time}"` and `library/test/src/time.rs` renders `TestSuiteExecTime`
	 *   as `{:.2}s`. Older rustc omits the suffix entirely; that degrades to
	 *   unmeasured.
	 *
	 * - dotnet/vstest — `Failed: 1, Passed: 2, Skipped: 0, Total: 3, Duration:
	 *   1 m 30 s - t.dll (net8.0)`. NOT VERIFIED AGAINST A LIVE `dotnet test` —
	 *   NuGet restore has no network here. Format read out of the
	 *   vstest.console.dll shipped with the local .NET SDK 8.0.423, which holds
	 *   the literal `{0} - Failed: {1}, Passed: {2}, Skipped: {3}, Total: {4},
	 *   Duration: {5}` next to the unit literals `" h"`, `" m"`, `" s"`,
	 *   `" ms"`, `"< 1 ms"`. The duration is a space-joined token list, so it
	 *   is summed rather than read as one number.
	 *
	 * - maven/surefire — `Tests run: 4, Failures: 0, Errors: 0, Skipped: 0,
	 *   Time elapsed: 0.05 s -- in com.example.AppTest`. NOT VERIFIED AGAINST A
	 *   LIVE MAVEN — no mvn on this box. Summed across the per-class lines,
	 *   because surefire prints `Time elapsed` per test class and its final
	 *   `Results:` total carries no time. `[INFO] Total time: 3.4 s` is
	 *   deliberately NOT used: that is whole-build wall clock including compile,
	 *   which would report a wrong number rather than none. Surefire 2.x wrote
	 *   `sec` where 3.x writes `s`; both are accepted.
	 *
	 *   EXPECT THIS TO BE ABSENT IN PRACTICE. pi-lens invokes `mvn test -q`
	 *   (see RUNNERS.maven above), and surefire logs its per-class `Tests run:
	 *   ..., Time elapsed: ...` lines at INFO, which `-q` suppresses. Only the
	 *   ERROR-level lines of a FAILING class survive, so a green maven run
	 *   typically reports unmeasured and a red one reports the failing classes'
	 *   time alone. REASONED, NOT RUN — there is no mvn on this box to confirm
	 *   it. Left in rather than dropped: it costs nothing, it is correct when
	 *   the output does carry the lines (a repo that sets `-Dsurefire.useFile`
	 *   or drops `-q` via `.mvn/maven.config`), and `unmeasured` is an honest
	 *   report of the quiet case.
	 *
	 * - rspec — `Finished in 0.32394 seconds (files took 0.49427 seconds to
	 *   load)`. VERIFIED against a live rspec-core 3.13.6 run on ruby 3.4.10.
	 *   The minutes form (`Finished in 2 minutes 15.14 seconds`) comes from
	 *   `RSpec::Core::Formatters::Helpers.format_duration` in the same
	 *   installed gem; rspec never prints hours. Load time trails the run time
	 *   on the same line and must not be read instead of it.
	 *
	 * - minitest — `Finished in 0.254594s, 7.8557 runs/s, 7.8557 assertions/s.`
	 *   VERIFIED against a live minitest 5.25.4 run on ruby 3.4.10. The format
	 *   string is `"Finished in %.6fs, ..."` in minitest.rb, always seconds.
	 *
	 * - gradle — deliberately left unmeasured, and now UNREACHABLE by any other
	 *   runner's probe rather than merely unmatched by it. Gradle's console
	 *   summary (`4 tests completed, 1 failed`) carries no elapsed time, and
	 *   `BUILD SUCCESSFUL in 3s` is whole-build wall clock including compile
	 *   and dependency resolution. Reporting that as test time would be a wrong
	 *   number; #1479 makes the absence legible in the log instead.
	 */
	private parseGenericRunnerDuration(
		output: string,
		runner: string,
	): number | undefined {
		switch (runner) {
			case "go":
				return this.parseGoDuration(output);
			case "cargo":
				return this.parseCargoDuration(output);
			case "dotnet":
				return this.parseDotnetDuration(output);
			case "maven":
				return this.parseMavenDuration(output);
			case "rspec":
				return this.parseRspecDuration(output);
			case "minitest":
				return this.parseMinitestDuration(output);
			default:
				// gradle and anything unrecognised: unmeasured, never
				// zero-as-measurement and never another runner's number.
				return undefined;
		}
	}

	/** go: `ok  	example.com/pkg	0.253s`. First package summary only. */
	private parseGoDuration(output: string): number | undefined {
		const goSummary = output.match(/ok\s+\S+\s+([\d.]+)s/m);
		if (!goSummary) return undefined;
		return toMeasuredDurationMs(Number.parseFloat(goSummary[1]) * 1000);
	}

	/** cargo: `...; 0 filtered out; finished in 0.25s`. First crate only. */
	private parseCargoDuration(output: string): number | undefined {
		const cargoTime = output.match(
			/^test result:.*?;\s*finished in\s+([\d.]+)\s*s\b/im,
		);
		if (!cargoTime) return undefined;
		return toMeasuredDurationMs(Number.parseFloat(cargoTime[1]) * 1000);
	}

	/**
	 * dotnet/vstest: `..., Total: 3, Duration: 1 m 30 s - t.dll (net8.0)`.
	 *
	 * Anchored to the counts line, and the tail stops at the ` - <dll>`
	 * separator: without that stop an assembly name is scanned for unit tokens,
	 * and a name like `Timeouts.30s.Tests.dll` adds 30 seconds of nothing.
	 * First assembly only.
	 */
	private parseDotnetDuration(output: string): number | undefined {
		const dotnetTime = output.match(
			/Failed:\s*\d+,\s*Passed:\s*\d+,\s*Skipped:\s*\d+,\s*Total:\s*\d+,\s*Duration:\s*([^\r\n-]+)/i,
		);
		if (!dotnetTime) return undefined;
		// `< 1 ms` is vstest's "too fast to name a number", and under the
		// optional-duration contract 0 is exactly the right thing to say: the
		// run WAS measured and it rounds to 0 ms. The token scan below would
		// reach the same 0 by finding no tokens, but only by accident, and the
		// accident is indistinguishable from an unparseable tail — so the case
		// is spelled out.
		if (/^\s*</.test(dotnetTime[1])) return toMeasuredDurationMs(0);
		let total = 0;
		let tokens = 0;
		// "ms" before "m", or "250 ms" scores as 250 minutes.
		const units: Record<string, number> = {
			ms: 1,
			s: 1000,
			m: 60_000,
			h: 3_600_000,
		};
		for (const token of dotnetTime[1].matchAll(
			/(?<![\d.])([\d.]+)\s*(ms|h|m|s)\b/gi,
		)) {
			total += Number.parseFloat(token[1]) * units[token[2].toLowerCase()];
			tokens++;
		}
		// A tail we matched but could not read a single token out of is not a
		// zero-length run, it is an unrecognised format.
		if (tokens === 0) return undefined;
		return toMeasuredDurationMs(total);
	}

	/**
	 * maven/surefire: summed across per-class `Time elapsed` lines.
	 *
	 * The guard is "did any line match", NOT "is the sum positive". Surefire
	 * prints `Time elapsed: 0.00 s` for a trivial test class, and that is a
	 * measurement of zero, not a failure to measure.
	 */
	private parseMavenDuration(output: string): number | undefined {
		let surefireTotal = 0;
		let matched = false;
		for (const line of output.matchAll(
			/^.*Tests run:\s*\d+,.*?Time elapsed:\s*([\d.]+)\s*(?:s|sec|secs|seconds)\b.*$/gim,
		)) {
			const seconds = Number.parseFloat(line[1]);
			if (!Number.isFinite(seconds) || seconds < 0) continue;
			surefireTotal += seconds;
			matched = true;
		}
		if (!matched) return undefined;
		return toMeasuredDurationMs(surefireTotal * 1000);
	}

	/** rspec: `Finished in 2 minutes 15.14 seconds (files took 0.5 ...)`. */
	private parseRspecDuration(output: string): number | undefined {
		const rspecTime = output.match(
			/^Finished in\s+(?:([\d.]+)\s+minutes?\s+)?([\d.]+)\s+seconds?/im,
		);
		if (!rspecTime) return undefined;
		const minutes = rspecTime[1] ? Number.parseFloat(rspecTime[1]) : 0;
		return toMeasuredDurationMs(
			minutes * 60_000 + Number.parseFloat(rspecTime[2]) * 1000,
		);
	}

	/**
	 * minitest: `Finished in 0.254594s, 7.8557 runs/s, ...`.
	 *
	 * The trailing `,` is load-bearing, not decoration: it is what separates
	 * minitest's own line from a bare `Finished in 99s` the suite under test
	 * printed at column 0, which the `^` alone does not rank.
	 */
	private parseMinitestDuration(output: string): number | undefined {
		const minitestTime = output.match(/^Finished in\s+([\d.]+)s\s*,/im);
		if (!minitestTime) return undefined;
		return toMeasuredDurationMs(Number.parseFloat(minitestTime[1]) * 1000);
	}

	private parseGenericRunnerOutput(
		stdout: string,
		stderr: string,
		exitCode: number,
		testFile: string,
		runner: string,
		displayRoot: string = path.dirname(testFile),
		cwd: string = path.dirname(testFile),
		spawnCwd: string = cwd,
		alsoCovers: readonly string[] = [],
	): TestResult {
		// Colour codes would hide the line starts the .NET selectors anchor on.
		const plainStdout = stripAnsi(stdout);
		const output = `${plainStdout}\n${stripAnsi(stderr)}`;
		const lower = output.toLowerCase();

		let passed = 0;
		// #1487: NOT `exitCode === 0 ? 0 : 1`. Pre-seeding `failed` to 1 on a
		// non-zero exit made the runner-error branch below unreachable — it
		// requires `failed === 0`, which a spawn/config/load failure (no
		// counts to parse) could never reach once this had already claimed
		// the slot. `matched` tracks whether a count parser actually found
		// real counts; the exit-code-distrust fallback further down uses it
		// to tell "a runner that never ran" from "a runner whose summary
		// legitimately parsed to zero failures".
		let failed = 0;
		let skipped = 0;
		let matched = false;
		// #1480: `number | undefined`, and sourced per runner. This used to be
		// `let duration = 0` with only go's probe able to move it, so every
		// other runner reported a zero it never measured.
		const duration = this.parseGenericRunnerDuration(output, runner);

		// One summary per target. Zero is the answer only when every target
		// printed one (#6797).
		const cargoSummaries = [
			...output.matchAll(
				/test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/gi,
			),
		];
		for (const summary of cargoSummaries) {
			passed += Number.parseInt(summary[1], 10);
			failed += Number.parseInt(summary[2], 10);
			skipped += Number.parseInt(summary[3], 10);
		}
		if (cargoSummaries.length > 0) {
			const targets = output.match(/^[^\S\n]+(?:Running|Doc-tests) /gm);
			// A red run was read whatever it counted.
			matched =
				exitCode !== 0 ||
				passed + failed > 0 ||
				(targets?.length ?? 0) <= cargoSummaries.length;
		}

		const vstestSummary = output.match(
			/Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+)/i,
		);
		// Microsoft.Testing.Platform prints the same three counts as a block.
		const mtpSummary =
			runner === "dotnet"
				? output.match(
						/^ {2}total: \d+\s+failed: (\d+)\s+succeeded: (\d+)\s+skipped: (\d+)/m,
					)
				: null;
		// Its `error: N` line counts modules that never ran (protocol mismatch):
		// with no failed test, those zeros are no answer.
		const mtpNotRun =
			mtpSummary?.[1] === "0" && /^ {2}error: [1-9]/m.test(output);
		const dotnetSummary = mtpNotRun ? null : (vstestSummary ?? mtpSummary);
		if (dotnetSummary) {
			failed = Number.parseInt(dotnetSummary[1], 10);
			passed = Number.parseInt(dotnetSummary[2], 10);
			skipped = Number.parseInt(dotnetSummary[3], 10);
			matched = true;
		}

		// #1480 (adjacent, duration-independent): surefire prints one
		// `Tests run:` line PER TEST CLASS (those carry `Time elapsed:`) and
		// then a per-MODULE aggregate under `Results:` (which does not). Taking
		// the FIRST match scored a run by its first class alone — a two-class
		// run with a failure in the second class reported 0 failures.
		//
		// Taking the LAST match is just as wrong, in a worse direction. A
		// multi-module reactor run prints one `Results:` aggregate per module,
		// and the last is the last module: a `--fail-at-end` build whose first
		// module had 3 failures and whose second module was green would report
		// 0 failures, turning a red build into `PASS` in the turn-end log. That
		// is reachable without pi-lens passing the flag, because maven also
		// reads `.mvn/maven.config` and `MAVEN_ARGS`.
		//
		// So: SUM the aggregates. That makes counts reactor-wide, the same
		// scope `parseMavenDuration` sums its per-class times over. When no
		// aggregate is present (output truncated, or `Results:` suppressed) the
		// per-class lines sum to the same totals, so they are the fallback.
		const mavenLines = [
			...output.matchAll(
				/^.*?Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+).*$/gim, // NOSONAR S8786: one line of maven output, bounded only by the 32 MiB spawn output cap; no super-linear input found by blank, digit, colon and token-run probes to 16k chars (#6253)
			),
		];
		const mavenAggregates = mavenLines.filter(
			(line) => !/Time elapsed:/i.test(line[0]),
		);
		const mavenScored =
			mavenAggregates.length > 0 ? mavenAggregates : mavenLines;
		if (mavenScored.length > 0) {
			let total = 0;
			let mavenFailed = 0;
			let mavenSkipped = 0;
			for (const line of mavenScored) {
				total += Number.parseInt(line[1], 10);
				mavenFailed +=
					Number.parseInt(line[2], 10) + Number.parseInt(line[3], 10);
				mavenSkipped += Number.parseInt(line[4], 10);
			}
			failed = mavenFailed;
			skipped = mavenSkipped;
			passed = Math.max(0, total - failed - skipped);
			matched = true;
		} else if (
			runner === "maven" &&
			exitCode === 0 &&
			/^\[INFO\] (?:No tests to run\.|Tests are skipped\.)$/m.test(
				normalizeToLF(output),
			)
		) {
			matched = true;
		}

		// The runner prints its own summary last on stdout, after what the tests
		// print there. What they print on stderr counts only when stdout has none.
		const lastSummary = (summary: RegExp): RegExpMatchArray | undefined =>
			[...plainStdout.matchAll(summary)].at(-1) ??
			[...output.matchAll(summary)].at(-1);
		const rspecSummary = lastSummary(
			/(?<!\d)(\d+)\s+examples?,\s+(\d+)\s+failures?(?:,\s+(\d+)\s+pending)?/gi,
		);
		if (rspecSummary) {
			const total = Number.parseInt(rspecSummary[1], 10);
			failed = Number.parseInt(rspecSummary[2], 10);
			skipped = Number.parseInt(rspecSummary[3] ?? "0", 10);
			passed = Math.max(0, total - failed - skipped);
			matched = true;
		}

		const minitestSummary = lastSummary(
			/(?<!\d)(\d+)\s+runs?,\s+\d+\s+assertions?,\s+(\d+)\s+failures?,\s+(\d+)\s+errors?(?:,\s+(\d+)\s+skips)?/gi,
		);
		if (minitestSummary) {
			const total = Number.parseInt(minitestSummary[1], 10);
			const failures = Number.parseInt(minitestSummary[2], 10);
			const errors = Number.parseInt(minitestSummary[3], 10);
			failed = failures + errors;
			skipped = Number.parseInt(minitestSummary[4] ?? "0", 10);
			passed = Math.max(0, total - failed - skipped);
			matched = true;
		}

		const gradleSummary = output.match(
			/(?<!\d)(\d+)\s+tests? completed,\s+(\d+)\s+failed/i,
		);
		if (gradleSummary) {
			const total = Number.parseInt(gradleSummary[1], 10);
			failed = Number.parseInt(gradleSummary[2], 10);
			passed = Math.max(0, total - failed);
			matched = true;
		} else if (runner === "gradle" && exitCode === 0) {
			const counts = readGradleCounts(
				output,
				[testFile, ...alsoCovers],
				spawnCwd,
			);
			if (counts) {
				({ passed, skipped } = counts);
				matched = true;
			}
		}

		// #1487/#1524/#1524-r3: `--- FAIL: TestName` is extracted first and
		// separately from the other two name patterns, because it is the
		// ONLY one of the three that is unambiguous evidence a real go test
		// ran — see the `runnerError` comment below for why the other two
		// may no longer veto on their own. go otherwise has no count parser
		// at all (only a duration probe), so without this go's `matched`
		// stayed false even on a real failure.
		//
		// #1524-r3: go ALSO gets a real count parser here, not just a name
		// extractor. A panic inside `TestMain`/package `init` (exit 2) never
		// prints a `--- FAIL:` line — there is no test to name, the process
		// died before any test ran — so `goFailNames` alone left `matched`
		// false and such a panic hit the same runner-error branch as a
		// spawn failure, even though `go test` DID run and DID fail. `FAIL
		// \t<pkg>` is go's own per-package verdict line and is printed for
		// exactly this case; `ok  <pkg>  <n>s` is its pass counterpart.
		// Package-line counts, like the go duration probe above, take the
		// FIRST package summary only — the same known limit already
		// documented on `parseGenericRunnerDuration`.
		const goFailNames = [...output.matchAll(/--- FAIL:[^\S\n]+([^\s(]+)/g)];
		// #1524-r4: only COUNT unparented failures. go prints a `--- FAIL:`
		// line for every level of a failing subtest tree — `TestA` AND
		// `TestA/sub` each get their own line for what is really one
		// underlying failure — so counting every line inflated `failed`
		// (two lines here read as two failures for one broken test). A name
		// containing "/" whose prefix up to that "/" is itself in the list
		// is a subtest of an already-counted parent; only names that are
		// NOT such a subtest count. `goFailNames` itself (all lines) is
		// still what decides `matched`/the runner-error veto below and
		// what's listed in `failures` — subtest names are still useful
		// detail there, just not double-counted.
		const goFailNameSet = new Set(goFailNames.map((m) => m[1].trim()));
		const goTopLevelFailCount = goFailNames.filter((m) => {
			const name = m[1].trim();
			const slash = name.indexOf("/");
			return slash === -1 || !goFailNameSet.has(name.slice(0, slash));
		}).length;
		// #2870: go's own `[setup failed]` verdict line — "there was no package
		// to test" — the positive twin of the `(?:build|setup) failed`
		// lookahead below. #1524-r4 stopped it from being counted as a test
		// failure but left it with no classification of its own, so whether the
		// agent saw "could not run tests" or a fabricated `✗ 1/1 failed ✗ go
		// failure` came down to whether go's output happened to contain the
		// substring "error" (the runner-error condition below): `FAIL <pkg>
		// [setup failed]` + `error: no packages to test` was advisory, the same
		// line on its own was a blocking failure the agent could not tell from
		// a real one (#2870, measured).
		//
		// `[build failed]` is deliberately NOT included (review round 2, F5).
		// The maintainer's amendment on #2870 names `[setup failed]`; a go
		// COMPILE error is usually one the agent just introduced, and
		// downgrading it to advisory is a signal change on master's behaviour
		// that belongs on the issue, not in this fix. Its classification is
		// still the coin flip described above — see the PR body's follow-ups.
		let goInfraVerdict = false;
		if (runner === "go") {
			goInfraVerdict = /^FAIL[^\S\n]+\S+[^\S\n]+\[setup failed\]/m.test(output);
			// #1524-r4: `(?![^\n]*\[(?:build|setup) failed\])` rejects go's
			// INFRASTRUCTURE verdict lines — `FAIL <pkg> [build failed]` (a
			// compile error) and `FAIL <pkg> [setup failed]` (no packages to
			// test) — which matched the same shape as a real `FAIL <pkg>
			// <duration>` test verdict line. Neither ran a single test; both
			// were rendering as `✗ 1/1 failed ✗ go failure` instead of the
			// runner error they are.
			const goFailPackage =
				/^FAIL(?![^\n]*\[(?:build|setup) failed\])[^\S\n]+\S+/m.test(output);
			const goOkPackages = [
				...output.matchAll(
					/^ok[^\S\n]+\S+[^\S\n]+(?:[\d.]+s|\(cached\))(?![^\n]*\[no tests to run\])/gm,
				),
			];
			matched ||=
				exitCode === 0 &&
				/^(?:ok|\?)[^\S\n][^\n]*\[no (?:tests to run|test files)\]/m.test(
					output,
				);
			if (goFailNames.length > 0 || goFailPackage) {
				failed = Math.max(failed, goTopLevelFailCount || 1);
				matched = true;
			}
			// #1524-r4: unconditional, not `else if`. A multi-package run
			// can have BOTH a real failure and packages that passed clean —
			// `ok a` / `--- FAIL: TestB` / `ok c` is 2 passed AND 1 failed,
			// not "1 failed, 0 passed" with the green packages silently
			// dropped because the fail branch above already ran.
			if (goOkPackages.length > 0) {
				passed = Math.max(passed, goOkPackages.length);
				matched = true;
			}
		}

		// #1524-r3: anchored to line START (`^`), and `[^\S\n]` (horizontal
		// whitespace only) in place of `\s` between the keyword and the
		// name. The prior `\bFAILED\s+([^\n]+)` and `Failure:\s+([^\n]+)`
		// let their OWN `\s+` gap cross the newline: a bare `FAILED` at the
		// end of a line has nothing after it on that line, so `\s+` ate the
		// newline itself and `([^\n]+)` captured the FIRST TOKEN OF THE
		// NEXT LINE as the "test name" — proven on a gradle compile failure
		// (`> Task :compileJava FAILED` followed by
		// `FAILURE: Build failed with an exception.`, which then rendered
		// as the invented failure name) and the newline-spanning shape in
		// general (`FAILED\n\nsome trailing note` → name "some trailing
		// note"). Requiring `(\S.*)$` on the SAME line makes a keyword with
		// nothing following it on that line simply not match, rather than
		// reaching across for content that was never the name.
		const failures: TestFailure[] = [];
		for (const m of goFailNames.slice(0, 5)) {
			failures.push({ name: m[1].trim(), message: m[1].trim() });
		}
		const otherNames = [
			...output.matchAll(/^[^\S\r\n\u2028\u2029]*FAILED[^\S\n]+(\S.*)$/gm), // NOSONAR S5869: \r and \n are listed so the leading run stops at every line end, which is the S8786 fix (#6253)
			...output.matchAll(/^[^\S\r\n\u2028\u2029]*Failure:[^\S\n]+(\S.*)$/gm), // NOSONAR S5869: \r and \n are listed so the leading run stops at every line end, which is the S8786 fix (#6253)
		];
		for (const m of otherNames) {
			if (failures.length >= 5) break;
			const name = m[1].trim();
			// #3871 r3: `(?<!\S)` starts a location only at a token start. The
			// unanchored match restarted at every offset of a long token, and
			// took `//host/a.py:80` out of a prose URL.
			const locationMatch =
				/(?<!\S)([^\s:]+\.(?:go|rs|rb|java|kt|cs|fs|py|php|exs)):(\d+)/.exec(
					name,
				);
			const location = this.renderTextLocation(
				displayRoot,
				[spawnCwd, cwd],
				locationMatch?.[1],
				locationMatch?.[2],
			);
			failures.push({
				name,
				message: name,
				...(location === undefined ? {} : { location }),
			});
		}

		// #1487: gated on `!matched`, not on `failed === 0`. A non-zero exit
		// with NO count parser match — a spawn/config/load failure, nothing
		// ran — is infrastructure, not a test verdict: report it as a runner
		// error. A non-zero exit a count parser DID match (even to a
		// legitimate `failed === 0`, e.g. a green last module of a red
		// reactor) is a real run that produced real counts, so it is never a
		// runner error, and the exit-code-distrust guard below still forces
		// at least one failure so it can't render as PASS.
		//
		// #1524-r3: the veto is `goFailNames.length === 0`, NOT
		// `failures.length === 0`. Only `--- FAIL:` is a marker a test
		// runner emits SPECIFICALLY for a failed test; `FAILED`/`Failure:`
		// are generic words a build tool prints for reasons that have
		// nothing to do with a test — a gradle task failing to compile, a
		// maven goal failing before surefire ever runs, an rspec file that
		// never loaded. Letting those two veto the runner-error branch on
		// their own reintroduced #1487's exact symptom for the commonest
		// gradle/maven/rspec failure shapes (proven: `[ERROR] Failed to
		// execute goal ... FAILED` and rspec's `Failure: cannot load such
		// file` both rendered as a fabricated test failure instead of the
		// runner error they actually are). They still label a name onto
		// `failures` above when `matched` or `goFailNames` already settled
		// the question some other way, but they no longer settle it alone.
		//
		// #2870: `goInfraVerdict` is a SECOND sufficient condition, not a
		// widening of the first. go's `[build failed]`/`[setup failed]` line is
		// the runner itself saying no test ran, which is exactly what this
		// branch reports — so it no longer has to also print the word "error"
		// to be classified as one. The `!matched`/`goFailNames` vetoes still
		// apply: a run that produced real go counts or a real `--- FAIL:` is a
		// verdict, never a runner error, even if a later package failed to
		// build.
		// #6797: a project that does not compile is a failed run, not a runner
		// that could not start. MSBuild's `file(line,col): error CSnnnn` form
		// only: a locked output or a missing SDK carries no source position.
		const compileError =
			runner === "dotnet" && exitCode !== 0 && failed === 0
				? /^[ \t]*(\S.*\.(?:cs|fs))(\(\d+,\d+\): error (?:CS|FS)\d+: .*?)(?: \[[^\]\n]*\])?$/m.exec(
						output,
					)
				: null;

		const runnerError =
			exitCode !== 0 &&
			!matched &&
			!compileError &&
			goFailNames.length === 0 &&
			(lower.includes("error") || goInfraVerdict)
				? `Runner ${runner} exited with ${exitCode}`
				: undefined;

		// #1524-r4 (tidy): a runner-error result reports through
		// `formatResult`'s runner-error branch, not the failed-tests
		// branch, so any name `otherNames` picked up before this was
		// decided (e.g. a same-line `Failure: cannot load such file`)
		// would sit in `failures` unused but visible to anything reading
		// the raw `TestResult` — an error result with a non-empty
		// `failures` list is a self-contradiction. Clear it here so the
		// result is one or the other, never both.
		if (runnerError) {
			failures.length = 0;
		}

		// #1480 (adjacent): a non-zero exit is the runner saying the run
		// failed. Every count parser above can legitimately arrive at
		// `failed === 0` — a summary that only covers part of the run, a green
		// module of a red reactor build, a failure outside any test — and the
		// turn-end log would then print PASS over a build the runner rejected.
		// Trust the exit code: no parse of the text may talk it out of at least
		// one failure. Skipped when `runnerError` is set — that case already
		// reports through `formatResult`'s runner-error branch, which requires
		// `passed === 0 && failed === 0` to stay reachable, and forcing
		// `failed` to 1 here would make it unreachable again (#1487).
		// MTP exits 8 when no test ran (none, or all skipped). VSTest exits 0
		// there, and neither is a pass or a failure.
		const mtpNoTests = exitCode === 8 && mtpSummary !== null;
		if (exitCode !== 0 && failed === 0 && !runnerError && !mtpNoTests) {
			failed = 1;
		}

		// A count that was read stands, zero included. Only a green run with
		// none read still counts as a pass, so a held file has a way out (#6797).
		if (!matched && exitCode === 0) {
			// Without restored test SDK props, dotnet can silently skip the project (#6797).
			if (runner === "dotnet" && !output.trim()) {
				return this.emptyResult(
					testFile,
					"",
					runner,
					"dotnet test produced no output. Check that the test project has been restored.",
				);
			}
			// dotnet prints a counts line for every project that ran a test, so
			// without one nothing passed (#6797).
			if (runner !== "dotnet") passed = 1;
		}

		if (failures.length === 0 && failed > 0) {
			const lines = output.split("\n");
			// A build warning can match "fail" before VSTest names the test.
			const testLine =
				(runner === "dotnet" &&
					lines.find((l) => /^[ \t]*Failed .+ \[/.test(l))) ||
				(runner === "maven" && lines.find((l) => l.startsWith("[ERROR]")));
			const firstLine =
				(compileError
					? basenameForShape(compileError[1]!) + compileError[2]
					: testLine || lines.find((l) => /fail|error|exception/i.test(l))
				)
					?.trim()
					.slice(0, 300) || `Tests failed for runner ${runner}`;
			const failure: TestFailure = {
				name: `${runner} failure`,
				message: firstLine,
			};
			// VSTest runs the project. Match the test's own frame before the
			// first summary, never a helper or a second failure (#6797).
			if (runner === "dotnet" && dotnetSummary?.[1] === "1") {
				const blocks = plainStdout
					.slice(0, dotnetSummary.index)
					.split(/^[ \t]*Failed /m, 3);
				if (blocks.length === 2) {
					const name = /^(\S+) \[/.exec(blocks[1]!)?.[1];
					for (const frame of blocks[1]!.matchAll(
						/^[ \t]*at (\S+)\(\) in (.+\.(?:cs|fs)):line (\d+)$/gm,
					)) {
						if (frame[1] !== name) continue;
						// A structured location would put this line on the dispatched file.
						failure.name = name!;
						failure.message =
							"at " + basenameForShape(frame[2]!) + ":" + frame[3];
						break;
					}
				}
			}
			failures.push(failure);
		}

		this.log(
			runnerError
				? `Generic runner ${runner}: never started (${runnerError})`
				: `Generic runner ${runner}: ran (matched=${matched}, passed=${passed}, failed=${failed}, failures=${failures.length})`,
		);

		return {
			file: testFile,
			sourceFile: "",
			runner,
			passed,
			failed,
			skipped,
			failures,
			duration,
			error: runnerError,
		};
	}

	// --- Formatting ---

	/**
	 * Format test result for LLM consumption
	 */
	formatResult(result: TestResult): string {
		// #2532 review S1: folded onto `isRunnerErrorResult` instead of the old
		// local `error && passed === 0 && failed === 0` spelling — that missed a
		// runner error reported alongside partial passes (pytest `Interrupted`
		// after some tests already ran clean), which fell through to the normal
		// "N/N passed" branch below and silently dropped the interruption.
		if (isRunnerErrorResult(result)) {
			return result.passed > 0
				? `[Tests] ⚠ Could not complete tests: ${result.error} (${result.passed} passed before)`
				: `[Tests] ⚠ Could not run tests: ${result.error}`;
		}

		// #6797: its own answer, neither a pass nor a failure.
		if (result.passed === 0 && result.failed === 0) {
			return `[Tests] ∅ No test ran (${result.skipped} skipped) — ${result.runner}. This is not a pass.`;
		}
		const total = result.passed + result.failed + result.skipped;

		// #1479 deliberately does NOT change this surface. The agent-facing
		// string already suppressed the suffix for a 0, so an unmeasured run
		// and a zero-length one look the same here and always did. The issue
		// scopes the unmeasured/zero distinction to the turn-end log line;
		// widening it to the LLM prompt is a separate call about prompt noise.
		// #1480: the "is this a measurement at all" half of the test comes from
		// `run-duration.ts` so this surface cannot drift from the log's answer.
		// The `> 0` half is the scope decision above and stays local to it — it
		// is what suppresses the suffix for a measured zero, which is a choice
		// about prompt noise rather than about the duration contract. Routing
		// the first half through the shared predicate also stops a non-finite
		// duration rendering as ` (Infinitys)`.
		const durationStr =
			isMeasuredDuration(result.duration) && result.duration > 0
				? ` (${(result.duration / 1000).toFixed(2)}s)`
				: "";

		if (result.failed === 0) {
			return `[Tests] ✓ ${result.passed}/${total} passed${durationStr} — ${result.runner}`;
		}

		// Has failures. No duration here: an unchanged batch then reads the same,
		// and the transcript does not take its details twice (#6599).
		let output = `[Tests] ✗ ${result.failed}/${total} failed, ${result.passed} passed — ${result.runner}\n`;

		for (const failure of result.failures.slice(0, 5)) {
			output += `  ✗ ${failure.name}\n`;
			const msg = failure.message.split("\n")[0].slice(0, 200); // First line, truncated
			output += `    ${msg}\n`;
			if (failure.location) {
				output += `    at ${failure.location}\n`;
			}
		}

		if (result.failures.length > 5) {
			output += `  ... and ${result.failures.length - 5} more failure(s)\n`;
		}

		output += `  → Fix failing tests before proceeding\n`;

		return output.trimEnd();
	}

	// --- Helpers ---

	/**
	 * Additional mirrored-directory candidate for source trees whose test
	 * tree mirrors the source tree under a *different*, conventional
	 * source-root segment rather than the source file's full relative
	 * directory — e.g. PHPUnit's `src/Foo/Bar.php` -> `tests/Foo/BarTest.php`
	 * (strips `src`) or ExUnit's `lib/accounts/user.ex` ->
	 * `test/accounts/user_test.exs` (strips `lib`).
	 *
	 * Unlike the `relDir`-based candidates above (which mirror under the
	 * hardcoded "tests"/"__tests__" roots), this uses `testDir` — the
	 * pattern's own configured test root from `SOURCE_TO_TEST_PATTERNS`
	 * (e.g. "tests" for PHP, "test" for Elixir) — since ExUnit's root is
	 * singular and wouldn't otherwise be checked.
	 *
	 * Returns an empty array when the source directory doesn't start with a
	 * known source-root segment (src/lib/app) followed by at least one more
	 * path segment — i.e. this is a no-op for languages/layouts that don't
	 * use this convention.
	 */
	private sourceRootMirroredCandidates(
		dir: string,
		cwd: string,
		testDir: string,
		testFilename: string,
	): string[] {
		const knownSourceRoots = new Set(["src", "lib", "app"]);
		const relDir = path.relative(cwd, dir);
		const segments = relDir.split(path.sep).filter(Boolean);
		if (segments.length > 1 && knownSourceRoots.has(segments[0])) {
			return [path.join(cwd, testDir, ...segments.slice(1), testFilename)];
		}
		return [];
	}

	/**
	 * Fallback discovery: scan known test directories for a file that imports
	 * the source module. Catches cases where the test file name doesn't match
	 * the source basename (e.g. cline.test.ts testing cline-auth.ts).
	 *
	 * Checks for the basename appearing in a quoted import/require path:
	 *   from "../providers/cline/cline-auth"   → /cline-auth"  ✓
	 *   from "./cline-auth.js"                 → /cline-auth.  ✓
	 *   import("cline-auth")                   → "cline-auth"  ✓
	 */
	private findTestFileByImport(
		sourceFilePath: string,
		cwd: string,
		acceptCandidate: (testFile: string) => boolean,
	): string | null {
		const ext = path.extname(sourceFilePath);
		const basename = path.basename(sourceFilePath, ext);
		const testPattern = /\.(test|spec)\.(ts|tsx|js|jsx|mjs)$/;

		const searchDirs = [
			path.join(cwd, "tests"),
			path.join(cwd, "__tests__"),
			path.dirname(sourceFilePath),
		];

		for (const dir of searchDirs) {
			let entries: string[];
			try {
				entries = fs.readdirSync(dir);
			} catch {
				continue;
			}
			for (const entry of entries) {
				const testPath = path.join(dir, entry);
				if (!testPattern.test(entry) || !acceptCandidate(testPath)) continue;
				let content: string;
				try {
					content = fs.readFileSync(testPath, "utf-8");
				} catch {
					continue;
				}
				if (
					content.includes(`/${basename}"`) ||
					content.includes(`/${basename}'`) ||
					content.includes(`/${basename}.`) ||
					content.includes(`"${basename}"`) ||
					content.includes(`'${basename}'`)
				) {
					this.log(`Found test file via import scan: ${testPath}`);
					return testPath;
				}
			}
		}
		return null;
	}

	/**
	 * Resolve the executable and args for a runner, preferring a local
	 * node_modules/.bin binary over npx to avoid the ~150ms npx startup cost.
	 *
	 * When a resolved binary becomes the command itself, `stripWrapperArgs`
	 * drops ONLY the leading arg(s) that named the wrapped binary — never a
	 * real subcommand (#1098: `cargo test --no-fail-fast` unconditionally lost
	 * `test` here because the old code assumed every runner's args() started
	 * with an npx-style runner-name arg, which only holds for wrapper-style
	 * runners like vitest/jest/pytest).
	 */
	private async resolveExec(
		runner: string,
		config: RunnerConfig,
		testFile: string,
		cwd: string,
		/**
		 * #2871: the directory the child will RUN in, which is the only cwd
		 * `args()` may be built against — go's package path is relative to it.
		 * Where the binary and the Python environment are INSTALLED is a
		 * different question with a different answer: they stay resolved from
		 * the dispatch root, exactly as before, so a workspace package whose
		 * dependencies are hoisted to the repo root still finds
		 * `node_modules/.bin/<runner>` instead of falling through to `npx`.
		 * Defaults to `cwd`, which is every call where the two are the same.
		 */
		spawnCwd: string = cwd,
		requireOwnInstall = false,
	): Promise<{
		command: string;
		args: string[];
		env?: NodeJS.ProcessEnv;
		/**
		 * #3871 r2: false when resolution reached a fallback that needs no
		 * install under `cwd` because it fetches (`npx`) or borrows (a bare
		 * interpreter or `phpunit` on PATH) the tool. Toolchain runners
		 * (`go`, `cargo`, ...) have no per-project install and are always own.
		 */
		ownInstall: boolean;
	}> {
		const needsInstall =
			config.command === "npx" || runner === "pytest" || runner === "phpunit";
		// Run pytest through the project interpreter itself, not a generic `python`
		// resolved from the host PATH. The child-only environment also keeps tools
		// spawned by tests inside the same project environment.
		if (runner === "pytest") {
			const pythonEnvironment = await detectPythonEnvironment(cwd, undefined, {
				allowAmbient: !requireOwnInstall,
			});
			if (pythonEnvironment) {
				return {
					command: pythonEnvironment.pythonPath,
					args: config.args(testFile, spawnCwd),
					env: augmentPythonEnvironment(process.env, pythonEnvironment),
					ownInstall: true,
				};
			}
			// #5410 D2: with no project environment, the pytest on PATH (the file
			// detection admits, trust-scoped) runs, not a bare `python -m pytest`.
			// Resolved here, where every target executes, so a deferred re-run
			// built from `RUNNERS` takes the same binary as a fresh one.
			const pathPytest = findPathPytest();
			if (pathPytest) {
				// `python -m pytest` puts its cwd on `sys.path`; the console script
				// does not, so the spawn cwd goes first on PYTHONPATH and a root
				// module imports as it did under `-m`.
				const pythonPath = process.env.PYTHONPATH;
				return {
					command: pathPytest,
					args: stripWrapperArgs("pytest", config.args(testFile, spawnCwd)),
					env: {
						...process.env,
						PYTHONPATH: pythonPath
							? `${spawnCwd}${path.delimiter}${pythonPath}`
							: spawnCwd,
					},
					ownInstall: false,
				};
			}
		}

		// PHPUnit has no npx-style automatic local-binary resolution — Composer's
		// standard local-install location is vendor/bin/phpunit, so check that
		// explicitly before falling back to a global `phpunit` on PATH.
		if (runner === "phpunit") {
			const suffix = process.platform === "win32" ? ".bat" : "";
			const vendorBin = localBinPath(
				findLocalBinAt("phpunit", cwd, {
					windowsExt: suffix,
					binDirs: [path.join("vendor", "bin")],
				}),
			);
			if (vendorBin) {
				return {
					command: vendorBin,
					args: config.args(testFile, spawnCwd),
					ownInstall: true,
				};
			}
			return {
				command: "phpunit",
				args: config.args(testFile, spawnCwd),
				ownInstall: false,
			};
		}

		const binName = config.binName ?? runner;
		const suffix = process.platform === "win32" ? ".cmd" : "";
		const localBin = localBinPath(
			findLocalBinAt(binName, cwd, {
				windowsExt: suffix,
				binDirs: [path.join("node_modules", ".bin")],
			}),
		);

		// A resolved binary (local, or any manager's global bin) becomes the command
		// itself, so the leading wrapper-name arg(s) that named it (e.g. "vitest",
		// or "-m pytest") are stripped from args() — see stripWrapperArgs.
		if (localBin) {
			return {
				command: localBin,
				args: stripWrapperArgs(binName, config.args(testFile, spawnCwd)),
				ownInstall: true,
			};
		}

		// Any package manager's global bin dir (npm/pnpm/yarn/bun) before npx (#375).
		const globalBin = await findGlobalBinary(binName, ".cmd", cwd);
		if (globalBin) {
			return {
				command: globalBin,
				args: stripWrapperArgs(binName, config.args(testFile, spawnCwd)),
				ownInstall: !needsInstall,
			};
		}

		return {
			command: config.command,
			args: config.args(testFile, spawnCwd),
			ownInstall: !needsInstall,
		};
	}

	private emptyResult(
		testFile: string,
		sourceFile: string,
		runner: string,
		error?: string,
	): TestResult {
		return {
			file: testFile,
			sourceFile,
			runner,
			passed: 0,
			failed: 0,
			skipped: 0,
			failures: [],
			// #1479: no duration key at all. Nothing ran, so there is nothing
			// to report — this used to say 0, which reads as "ran, instantly".
			error,
		};
	}

	private truncateStack(stack?: string): string | undefined {
		if (!stack) return undefined;
		// Keep first 3 lines of stack trace
		const lines = stack.split("\n").slice(0, 3);
		return lines.join("\n").slice(0, 500);
	}

	private recordResult(record: TestResultRecord): void {
		const { cwd, runner, testFile, result, turnIndex } = record;
		const targetPath = path.resolve(testFile);
		// Explicit execution still returns the failure, but a separate checkout
		// must not seed the parent's automatic retry state or evict its failures.
		if (result.failed > 0 && foreignGitRoot(targetPath, cwd)) {
			this.recordFailedTargetState({
				outcome: "rejected-nested-checkout",
				runner,
				candidate: targetPath,
				turnIndex,
			});
			return;
		}
		const target = canonicalFailedPath(targetPath);
		let failedTargets = this.getFailedTargets(cwd, runner, result.failed > 0);
		if (!failedTargets) return;

		if (result.failed > 0) {
			const alreadyRecorded = failedTargets.has(target);
			if (
				!alreadyRecorded &&
				this.failedTargetCount(runner) >= MAX_FAILED_TARGETS_PER_RUNNER
			) {
				const evicted = this.evictOldestFailedTarget(runner);
				if (evicted) {
					this.recordFailedTargetState({
						outcome: "capacity-evicted",
						runner,
						candidate: evicted,
						turnIndex,
					});
				}
				// Eviction can remove this root's final prior target. Reacquire the
				// root map before inserting so the newest failure never lands in a
				// detached PathKeyedMap.
				failedTargets = this.getFailedTargets(cwd, runner, true);
				if (!failedTargets) return;
			}
			// Sequence is global across roots, so a refreshed target becomes the
			// newest failure without relying on one root map's insertion order.
			failedTargets.set(target, {
				displayPath: targetPath,
				sequence: ++this.failedTargetSequence,
				failed: true,
			});
			return;
		}

		const entry = failedTargets.get(target);
		if (!entry) return;
		failedTargets.delete(target);
		// A pass or a skip answers and retires the file. No answer keeps it, last,
		// so a file that never answers cannot hide the next one.
		const skippedOnly = !result.error && result.skipped > 0;
		if (!isCompletedPassResult(result) && !skippedOnly) {
			failedTargets.set(target, { ...entry, failed: false });
		} else if (failedTargets.size === 0) {
			this.deleteFailedRoot(cwd, runner);
		}
	}
}
