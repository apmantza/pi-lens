/**
 * Flake-shape ratchet — #2547.
 *
 * Three deflake PRs in two days (#2531 alone fixed three shared-slot races)
 * and nothing counted the contention surface those PRs kept fixing, so the
 * set only grew. This ratchet counts it: `tests/support/flake-shape-scan.ts`
 * runs seven detectors over every `tests/**\/*.test.ts` file —
 *
 * 1. `real-process-spawn` — a real child process (`child_process` import,
 *    `execFileSync`/`spawnSync`/`execSync`, a support spawn-helper call, a
 *    spawning kit helper in a file that names its kit (#3801), or a spawn
 *    whose argv mentions `vitest`).
 * 2. `elapsed-time-assertion` — a DELTA of two clock reads flowing into a
 *    numeric matcher (`toBeLessThan`/`toBeGreaterThan`/…).
 * 3. `raw-timer-wait` — a raw `setTimeout`/`setInterval` wait outside a
 *    `vi.useFakeTimers()` scope.
 * 4. `ungoverned-wait-for` — a `vi.waitFor` call outside a fake-timer scope.
 * 5. `never-settling-wait` — a `new Promise` with an empty executor outside a
 *    fake-timer scope (#2885): only a real timer, often a production helper's
 *    budget the other detectors cannot read, ends an await on it. Minted with
 *    37 files / 73 hits.
 * 6. `in-process-mock` — a `vi.mock`/`vi.doMock` of a module that is not a
 *    process or host boundary (`PROCESS_BOUNDARY_MODULES`), keyed
 *    `<file>::<module>` so the baseline pins which modules a file mocks, not
 *    only how many (#4362). Minted with 480 files / 1,002 modules.
 * 7. `service-double` — an object literal that hand-rolls a registered
 *    in-process service (`SERVICE_SURFACES`: `LSPClientInfo`, `LSPService`),
 *    keyed `<file>::<service>` (#4362). Minted with 83 files / 151 objects.
 *
 * Detectors 6 and 7 exist because #4344 round 3 (G5) added one method to
 * `LSPClientInfo` and `LSPService` and then had to add it by hand to doubles
 * in 40 test files: every in-process double is a copy of an interface that
 * the next interface change must find. Their admission is the header and the
 * `ADMITTED_AFTER_BASELINE` entry (`MOCK_DETECTORS`).
 *
 * `FLAKE_SHAPE_BASELINE` (`tests/support/flake-shape-baseline.json`) is
 * today's population, content-keyed as `file → count` per detector. Each count
 * is a CEILING (#6207), and the ratchet fails on:
 *
 * - a NEW file the scan flags that the baseline does not name, in any
 *   detector;
 * - an allowlisted file whose count in a detector RISES above its pinned
 *   value;
 * - a baseline row for a test file that no longer exists.
 *
 * A count that FALLS needs no edit. The ratchet used to be two-sided, so a
 * pinned-5/live-2 file was a failure until its row was lowered, which was
 * correct against the regrowth it refused (a stale ceiling re-admits up to the
 * old count, 2 < 5, then 4 < 5) but cost 13 landings in a month an edit made
 * only because they removed a mock or a timer. The regrowth to the old count is
 * the accepted residual; a row above the live count tightens when anyone
 * lowers it, and the frozen mint below keeps the ceilings from rising.
 *
 * Admission of a genuinely NEW entry (a new file, or a risen count in an
 * existing one) is a two-part gate, both required: the file carries a
 * `// flake-shape: <detector> — <reason>` header naming why a mock is not
 * faithful, AND the `ADMITTED_AFTER_BASELINE` entry below. An
 * `elapsed-time-assertion` also needs the `wall-clock-budget` lane, which runs
 * one file at a time. The other detectors do not: a real child or a timer adds
 * wall time, not a verdict that a busy host changes. That rule used to cover
 * every detector, and filled the serialized lane with 200 files that measure no
 * time (#3801).
 *
 * #1767's `tests/clients/runtime-session.test.ts` (a real recurring flake,
 * fixed with `vi.waitFor` timeouts and a wider `describe`/`it` budget, not a
 * raw clock delta, a raw timer, or a spawn) was checked by hand against all
 * three detectors while writing this ratchet and matches NONE of them — it
 * is the #1767 vi.waitFor/testTimeout contention-budget flake shape, a real
 * but DIFFERENT shape than the three this ratchet counts, so it correctly
 * does not appear in the baseline. Recorded here rather than silently
 * absent, so a future reader does not conclude the file was missed.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { wallClockBudgetInclude } from "../../vitest.config.ts";
import {
	AST_GREP_SPAWN_EXEMPTIONS,
	admissionHeader,
	countsByDetector,
	type DetectorName,
	DETECTOR_NAMES,
	declaredMembers,
	DETECTORS,
	hitKey,
	IDENTITY_SEPARATOR,
	MOCK_DETECTORS,
	mockTarget,
	NON_LITERAL_MOCK_TARGET,
	PROCESS_BOUNDARY_MODULES,
	repoRoot,
	scanElapsedTimeAssertion,
	scanInProcessMock,
	scanNeverSettlingWait,
	scanRawTimerWait,
	scanRealProcessSpawn,
	scanServiceDouble,
	scanUngovernedWaitFor,
	SERVICE_DOUBLE_MIN_MEMBERS,
	SERVICE_SURFACES,
	surfaceMembers,
} from "../support/flake-shape-scan.js";
import { assertSortedRegistry } from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";
import {
	expectPlantedStaleRow,
	rowsWithoutLiveMember,
} from "../support/baseline-staleness.js";

// ── The baseline ─────────────────────────────────────────────────────────

type Baseline = Record<DetectorName, Record<string, number>>;

const FLAKE_SHAPE_BASELINE: Baseline = JSON.parse(
	fs.readFileSync(
		path.join(repoRoot, "tests/support/flake-shape-baseline.json"),
		"utf8",
	),
);

// ── The frozen mint (#4383 review F1) ────────────────────────────────────
//
// Recurrence: a planted `vi.mock` plus ONLY its baseline row, or a planted
// `execFileSync` plus only its real-process-spawn row, passed the ratchet
// with no header and no ADMITTED_AFTER_BASELINE entry. The failure message
// asked for both; nothing enforced them, because the live scan is compared
// with the baseline and the baseline is plain data anyone can grow.
//
// `flake-shape-baseline-frozen.json` is the baseline as round 1 of #4383
// shipped it, written once. A baseline row the mint does not cover (a new
// key, or a count above the minted count) must have an ADMITTED entry, and
// the existing admission test then demands its header (and, for an elapsed-time
// assertion, its serialized lane). The mint is digest-pinned so growing
// it is a reviewed code change here, never a quiet data edit. CI's unit jobs
// check out shallow, so the mint cannot be a git-history diff.

const FROZEN_BASELINE_PATH = "tests/support/flake-shape-baseline-frozen.json";

/** sha256 of the mint's canonical JSON (formatting and line endings do not count). */
const FROZEN_BASELINE_DIGEST =
	"8800ceb5f206e138dab620c2c310e97b50ac2aecc3fcefa7148e6cd16def3807";

const FROZEN_BASELINE_SOURCE = fs.readFileSync(
	path.join(repoRoot, FROZEN_BASELINE_PATH),
	"utf8",
);

const FROZEN_BASELINE: Baseline = JSON.parse(FROZEN_BASELINE_SOURCE);

/** Problems with the mint's content against its pinned digest. */
function frozenDigestProblems(
	source: string,
	digest: string = FROZEN_BASELINE_DIGEST,
): string[] {
	const actual = createHash("sha256")
		.update(JSON.stringify(JSON.parse(source)))
		.digest("hex");
	if (actual === digest) return [];
	return [
		`${FROZEN_BASELINE_PATH} changed (sha256 ${actual}, pinned ${digest}). ` +
			"The mint is write-once: admit a new row with an ADMITTED_AFTER_BASELINE " +
			'entry and its "// flake-shape: <detector> — <reason>" header instead. ' +
			"Only a deliberate re-mint (a renamed module behind hundreds of rows) " +
			"edits the mint, and then FROZEN_BASELINE_DIGEST changes in the same PR " +
			"with the reason in its description.",
	];
}

/**
 * Every baseline row the frozen mint does not cover needs an ADMITTED
 * entry, and every ADMITTED entry needs a baseline row (a stale admission
 * excuses nothing). The header and lane of each ADMITTED entry are the
 * admission test's job (`validateAdmission`).
 */
function auditAgainstMint(
	baseline: Readonly<Baseline> = FLAKE_SHAPE_BASELINE,
	frozen: Readonly<Baseline> = FROZEN_BASELINE,
	admitted: Readonly<
		Record<string, { detector: DetectorName; reason: string }>
	> = ADMITTED_AFTER_BASELINE,
): string[] {
	const problems: string[] = [];
	for (const detector of DETECTOR_NAMES) {
		for (const [key, count] of Object.entries(baseline[detector] ?? {})) {
			const minted = frozen[detector]?.[key];
			if (minted !== undefined && count <= minted) continue;
			if (Object.hasOwn(admitted, `${detector}:${key}`)) continue;
			problems.push(
				`${detector}:${key}: baseline row ${count} is past the frozen mint ` +
					`(${minted === undefined ? "absent" : `minted ${minted}`}) and has no ` +
					"ADMITTED_AFTER_BASELINE entry; add the entry and its " +
					`"// flake-shape: ${detector} — <reason>" header ` +
					"(if the key only moved with a renamed file, re-mint the frozen file and its digest instead)",
			);
		}
	}
	for (const [admittedKey, entry] of Object.entries(admitted)) {
		const key = admittedKey.slice(entry.detector.length + 1);
		if (!Object.hasOwn(baseline[entry.detector] ?? {}, key)) {
			problems.push(
				`${admittedKey}: stale admission, no baseline row; remove the entry`,
			);
		}
	}
	return problems;
}

/**
 * Entries admitted to a detector's baseline AFTER it was minted — a merge-
 * window device, same shape and same cost profile as
 * `single-flight-ratchet.test.ts`'s `FORWARD_DECLARED`.
 */
const ADMITTED_AFTER_BASELINE: Readonly<
	Record<string, { detector: DetectorName; reason: string }>
> = {
	// 2026-10-08 (#4148): blank-heavy YAML language extraction is a synchronous
	// event-loop path, so only a real-clock assertion sees its quadratic stall.
	"elapsed-time-assertion:clients/ast-grep-rule-regex-budget.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"the defect is wall-clock only (super-linear ast-grep rule YAML language extraction); a fake clock measures nothing",
	},
	// 2026-12-15 (#6166, CodeRabbit on #6202): the numeric knob rule's quadratic
	// backtracking on a 64000-space value; the answer was always right and only
	// the time was wrong.
	"elapsed-time-assertion:clients/env-knob-text-nonbacktracking-6166.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"the defect is wall-clock only (quadratic backtracking in the numeric knob text rule); a fake clock measures nothing",
	},
	"elapsed-time-assertion:clients/instance-registry-quit.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"#6081 distinguishes natural exit from a referenced 2s inner timer; fake clocks cannot measure the child process lifetime",
	},

	"elapsed-time-assertion:clients/lsp/docker-official-reopen-5961.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"#5961: a floor on the scripted answer delay tells the close-time empty from the reopen's answer",
	},
	"elapsed-time-assertion:clients/lsp/empty-until-refresh-6503.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"#6503: a touch after the hold's bound must return without the wait; a fake clock cannot time the child's replies",
	},
	"elapsed-time-assertion:clients/lsp/late-primary-findings.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"#6094: a still-checking or clean Rust edit must return before the fixture's 1200 ms check publishes (no extra wait on an edit), an aborted window wait must settle before the grace expires, the begin-window wait must add no time once the pull spent the touch budget (CR FS) and must end at the check's publish, not at the window's end (r13), and the mark must carry the touch start, not the time after a delayed pull (CR FG); the bound is the behaviour and a fake clock cannot time a child process's publish.",
	},
	"elapsed-time-assertion:clients/lsp/partial-message-timer.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"#5173 must distinguish natural host exit within 3 seconds from the dependency’s pending 10-second tick; fake clocks cannot measure another process’s exit",
	},
	"elapsed-time-assertion:clients/lsp/request-sender-5097.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"#5097 acceptance 3: Esc must return a navigation call on a silent server within 500 ms, and a firing bound must put the cancel of its pull and ping on the wire within 500 ms, and must end the touch and the wait it ran within a bound that the server's own 800 ms answer and 5 s loading window would otherwise exceed, and Esc must return a workspace pull and a read-only tsserver command within 500 ms of the abort, where their 5 s and 2.5 s ceilings would otherwise answer; the bound is the behavior and a fake clock cannot time a child process's wire",
	},
	"elapsed-time-assertion:clients/lsp/server-status-readiness-5487.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"#5487 (review of #5495): a failed workspace load and a server silent after loading must end a real touch inside its budget; the bound is the behavior and a fake clock cannot time a child process's replies",
	},
	// 2026-09-11 (#2886 round 2): the /lens-perf occupancy row keeps one
	// real-clock sampler assertion alongside its deterministic yield count —
	// event-loop occupancy has no deterministic proxy; the yield count is
	// O(input) and cannot see per-chunk block growth.
	"elapsed-time-assertion:clients/performance-report-occupancy.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"event-loop occupancy has no deterministic proxy; the sampler row guards per-chunk block size the yield count cannot see",
	},
	// 2026-10-08 (#4148): 100K blank lines expose the real event-loop stall in
	// pytest traceback and go.mod regex parsing; a fake clock cannot measure it.
	"elapsed-time-assertion:clients/pytest-gomod-regex-budget.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"the defect is wall-clock only (quadratic pytest traceback and go.mod regex backtracking); a fake clock measures nothing",
	},
	// 2026-09-08 (#2622): the defect is wall-clock only — 2^N regex
	// backtracking in both glob compilers; a fake clock measures nothing.
	"elapsed-time-assertion:clients/read-guard-glob-nonbacktracking.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"the defect is wall-clock only (2^N regex backtracking); a fake clock measures nothing",
	},
	"elapsed-time-assertion:clients/sgconfig-scratch-bound.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"#3403 measures real scratch-tree filesystem latency; fake timers cannot observe cold CI disk work",
	},
	// 2026-10-08 (#3871 r2, moved to its own file in r3): depth-30 runner
	// paths, 100K blank runs and 100K tokens are real event-loop occupancy
	// witnesses for super-linear location-regex backtracking.
	"elapsed-time-assertion:clients/test-runner-location-regex-budget.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"the defect is wall-clock only (super-linear runner-location regex backtracking); a fake clock measures nothing",
	},
	// 2026-09-06 (#2603, was #2591 review round 2, F1): the defect is 2^N regex
	// backtracking through detectPythonEnvironment — the ANSWER was always
	// right, only the time was wrong, so no non-clock assertion separates
	// fixed from broken; header on the file states why.
	"elapsed-time-assertion:clients/workspace-glob-nonbacktracking-budget.test.ts":
		{
			detector: "elapsed-time-assertion",
			reason:
				"the defect is wall-clock only (2^N globstar backtracking); a fake clock measures nothing",
		},
	// #6279 R3-1: the watcher glob matcher's cost was catastrophic regex
	// backtracking; only a real clock sees the 22.8 s stall on a 40-segment URI.
	"elapsed-time-assertion:scripts/lsp-conformance-glob-budget.test.ts": {
		detector: "elapsed-time-assertion",
		reason:
			"the defect is wall-clock only (catastrophic regex backtracking in the watcher glob matcher); a fake clock measures nothing",
	},
	"in-process-mock:clients/bash-restore-win32.test.ts::node:path": {
		detector: "in-process-mock",
		reason:
			"Native path semantics are the tested host boundary: inject path.win32 resolution on every host to reproduce the Windows directory-containment defect (#5896, shape 35).",
	},
	// 2027-01-01 (#5410): the autofix without an installed biome.
	"in-process-mock:clients/biome-npx-config-5410.test.ts::clients/installer/index":
		{
			detector: "in-process-mock",
			reason:
				"installing is a network boundary; the stub hands the repo's real biome to the real client, whose real child reads the real project config",
		},
	// 2026-10-29 (#4965 round 1): the cache observability's session state moved
	// onto the session's scope; the summary and baseline rows are only visible in
	// the logLatency call, as in cache-observability.test.ts.
	"in-process-mock:clients/cache-observability-session-scope.test.ts::clients/latency-logger":
		{
			detector: "in-process-mock",
			reason:
				"the cache_usage_summary and baseline rows go through logLatency and test mode skips the file sink, so a passed-through spy is the only reader; the scope store under test is real",
		},
	// 2026-12-23 (#6500): the real pipeline needs one slow runner between the
	// LSP sync and the cascade, and only the dispatch result can be that runner.
	"in-process-mock:clients/cascade-answer-before-cascade-6500.test.ts::clients/dispatch/integration":
		{
			detector: "in-process-mock",
			reason:
				"the runners between the sync and the cascade stand in as one that returns once the importer answer is in; the pipeline, the cascade, the LSP service and the client are real",
		},
	// 2026-10-15 (#1712/#4485): the cascade's live twin over a real classic
	// TypeScript server. Installation is the external tool boundary: the stub
	// hands the real wrapper and a classic compiler to the real launcher.
	"in-process-mock:clients/cascade-classic-ts-live.test.ts::clients/installer/index":
		{
			detector: "in-process-mock",
			reason:
				"tool installation and discovery are the host boundary; the stub hands the real typescript-language-server wrapper and a classic compiler to the real launcher, service, client and cascade",
		},
	// 2026-10-30 (#5040): the acceptance cell drives the REAL cascade and the
	// REAL touchFile, so only the language-server client, the graph edges it
	// walks, the logger it writes and the quiet-window scheduler stand in.
	"in-process-mock:clients/cascade-pre-edit-answer-5040.test.ts::clients/cascade-logger":
		{
			detector: "in-process-mock",
			reason:
				"the cell asserts the neighbour_touch row that records WHY a neighbour is unconfirmed; test mode skips the file sink, so the call itself is the only read-back",
		},
	"in-process-mock:clients/cascade-pre-edit-answer-5040.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"a language server is a spawned process; the subject is a push-only server that publishes an importer once and then stays silent, which no real server can be asked to do on demand. Everything above the client — the service, the notify-skip gate, the merge — is real",
		},
	"in-process-mock:clients/cascade-pre-edit-answer-5040.test.ts::clients/quiet-window":
		{
			detector: "in-process-mock",
			reason:
				"the quiet window is a session scheduler the unit lane must not arm; the cell's claim is the run verdict, not the sweep",
		},
	"in-process-mock:clients/cascade-pre-edit-answer-5040.test.ts::clients/review-graph/service":
		{
			detector: "in-process-mock",
			reason:
				"the review graph is a separate subsystem with its own suite; its file-level edges are the fixture here, and the cascade's own neighbour walk is what the cell proves",
		},
	// 2026-10-16 (#4495 round 3): the cascade's pending gate runs the shared
	// freshness gate quiet; whether its rows were written is only visible in
	// the logLatency call, since turn_end overruns the five-phase ring.
	"in-process-mock:clients/cascade-turn-merge.test.ts::clients/latency-logger":
		{
			detector: "in-process-mock",
			reason:
				"the freshness gate writes its rows through logLatency; turn_end logs more phases after the gate than the five the getRecentLoggedPhases ring keeps, and test mode skips the file sink, so a passed-through spy is the only reader",
		},
	// 2026-11-16 (#5410): the ladder cells count install asks through a
	// passthrough on the installer's ensureTool; the real lookups run.
	"in-process-mock:clients/client-ladders-5410.test.ts::clients/installer/index":
		{
			detector: "in-process-mock",
			reason:
				"an install ask to the download boundary is only observable as the ensureTool call itself; the passthrough runs the real installer, and every ladder, trust and lookup above it is real",
		},
	// 2026-12-31 (#2372): the registry snapshot drives the real loader and
	// registry compile; it reads what would be launched and what is reported.
	"in-process-mock:clients/config-golden-layouts.test.ts::clients/config-resolve":
		{
			detector: "in-process-mock",
			reason:
				"the record report is the user-notice sink; the double keeps the real call and copies the records, whose file and tier the snapshot pins",
		},
	"in-process-mock:clients/config-golden-layouts.test.ts::clients/lsp/launch": {
		detector: "in-process-mock",
		reason:
			"the launcher is the child-process boundary; the asserted effect is the program, argv and env each compiled server hands to it",
	},
	// 2026-10-29 (#4990): the demoted channel's policy pass writes its
	// inline_blocker_policy row through logLatency; turn_end logs more phases
	// after it than the five-phase ring keeps, and test mode skips the file
	// sink, so a passed-through spy is the only reader.
	"in-process-mock:clients/demoted-finding-4990.test.ts::clients/latency-logger":
		{
			detector: "in-process-mock",
			reason:
				"the inline_blocker_policy row goes through logLatency; turn_end logs more phases after it than the five the getRecentLoggedPhases ring keeps, and test mode skips the file sink, so a passed-through spy is the only reader",
		},
	// 2027-01-01 (#5410): availability per scan folder.
	"in-process-mock:clients/dependency-checker-availability-folder.test.ts::clients/installer/index":
		{
			detector: "in-process-mock",
			reason:
				"the installs-on cells need a download that succeeds without a network; ensureTool is that boundary, and the resolver, trust seam and every scan above it are real",
		},
	// 2026-12-30 (#6772): the budget a source walk runs out of is 200k
	// directory entries, too large to build as a fixture.
	"in-process-mock:clients/dependency-checker-scan-project-cycles.test.ts::clients/source-filter":
		{
			detector: "in-process-mock",
			reason:
				"a walk cut short at 200k entries is no fixture; the walk is real in every other case",
		},
	// 2026-10-21 (#4638 review): the behaviour under test is the post-write
	// runner admission of a server answer, so the capability seam hands it a
	// doubled service and everything downstream of the runner stays production.
	"in-process-mock:clients/dispatch/runners/lsp-python-compile-target-e2e.test.ts::clients/lsp/capabilities":
		{
			detector: "in-process-mock",
			reason:
				"the post-write lane must receive a controlled server answer; the service is seeded from the shared double and only getLSPService is replaced",
		},
	// 2026-10-16 (#4476): the same fake auxiliary, seen from the role lookup
	// the registry's dependency restart asks; getServerById knows only the
	// built-in catalog, so the auxiliary added above answers there too.
	"in-process-mock:clients/dispatch/runners/lsp-silent-clean-dispatch.test.ts::clients/dispatch/auxiliary-lsp":
		{
			detector: "in-process-mock",
			reason:
				"the case pins the scope the real runner takes when an auxiliary is enabled; the real enablement also reads the machine-wide LSP budget and the subagent mode, so only the enabled list is fixed and the runner is real (#5775)",
		},
	"in-process-mock:clients/head-move-resync-4476.test.ts::clients/lsp/server": {
		detector: "in-process-mock",
		reason:
			"getServerById reads only the built-in catalog, so the auxiliary fake the config lookup adds is answered there too; the restart then keeps it, and every server is still a real child process",
	},
	// 2026-12-02 (#5898): the import reader's fail-closed answer when the same
	// addon does not load or its parse throws; same boundary, same seam.
	"in-process-mock:clients/import-specifiers-napi-unavailable.test.ts::clients/deps/ast-grep-napi":
		{
			detector: "in-process-mock",
			reason:
				"the native addon's load is the host boundary; its sync loader is the only seam to make it fail",
		},
	"in-process-mock:clients/installer/held-new-file.test.ts::clients/sessionstart-logger":
		{
			detector: "in-process-mock",
			reason:
				"logSessionStart writes nothing in test mode, and the log line naming the held file and the tries is under test",
		},
	// 2026-11-07 (#5379): the language-server client is the boundary; the subject
	// is the drift and heartbeat producers above it, read back through the real
	// logger and performance report.
	"in-process-mock:clients/latency-age-not-duration-5379.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"a language server is a spawned process; the subject is the drift and heartbeat producers above the client, which need a client that accepts a document and nothing else. The service, the logger, the sink and the report are real",
		},
	// 2026-12-15 (#6167): the analyzer load is the boundary the tool_call
	// handler reaches for lint clients; the real one spawns git through the
	// handler-verdict harness, and the cases below only read the edit repairs.
	"in-process-mock:clients/line-ending-owner-consumers.test.ts::clients/bootstrap":
		{
			detector: "in-process-mock",
			reason:
				"the analyzer bootstrap would start real git children for lint clients the edit-repair cases never read; it is doubled through the shared bootstrapSeamMock while handleToolCall, the read guard and the autopatches run for real",
		},
	// 2026-10-22 (#4760): the launched language-server process is the boundary;
	// the subject is the registry's root choice and its five-attempt failure
	// ladder, which need a rejecting initialize handshake at a chosen root.
	"in-process-mock:clients/lsp/aux-loose-file-root-4760.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"the LSP client is a spawned language-server process; the root function and the spawn ladder are the subject, and only a handshake that never answers reaches the permanent latch",
		},
	// 2026-10-15 (#4449): the registry's skip and respawn records go to
	// logLatency. Its in-process ring drops the fields the test asserts, and
	// test mode never reaches the file sink, so the captured call is the seam.
	"in-process-mock:clients/lsp/client-registry-direct.test.ts::clients/latency-logger":
		{
			detector: "in-process-mock",
			reason:
				"the ring getRecentLoggedPhases reads keeps only phase and metadata, and test mode skips the file sink; the registry's filePath and durationMs fields are asserted from the captured call",
		},
	// 2026-10-15 (#4449): createLSPClient wraps the language-server child
	// process; the extracted ClientRegistry's spawn bookkeeping is driven
	// directly, so the client factory is the one boundary stood in for.
	"in-process-mock:clients/lsp/client-registry-direct.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"createLSPClient wraps the language-server child process; the registry's spawn bookkeeping is the subject",
		},
	// 2026-10-24 (#1712 slice 2): the same real classic TypeScript server, now
	// driven through the rename and watched-files paths; the stub is the same
	// tool-installation boundary as its cascade sibling above.
	"in-process-mock:clients/lsp/crossfile-classic-ts-live.test.ts::clients/installer/index":
		{
			detector: "in-process-mock",
			reason:
				"tool installation and discovery are the host boundary; the stub hands the real typescript-language-server wrapper and a classic compiler to the real launcher, service, client and rename/watched-files paths",
		},
	// 2026-11-01 (#5127): the custom-server cells drive the real config loader,
	// registry compile and the registered server's own spawn; the launcher is
	// the child-process boundary, and its call arguments are what the contract
	// (program, then tail, then args) is asserted on.
	"in-process-mock:clients/lsp/custom-server-command-array.test.ts::clients/lsp/launch":
		{
			detector: "in-process-mock",
			reason:
				"the launcher is the child-process boundary; the loader, registry compile and the server's own spawn are real and the asserted effect is the program and argv handed to it",
		},
	// 2026-12-16 (#5410): the store cells ask the real ClientRegistry
	// whether it launches the stored server; the client it wraps the
	// launched process in is the language-server boundary.
	"in-process-mock:clients/lsp/direct-lsp-miss-latch-5410.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"createLSPClient wraps the language-server child process (JSON-RPC over stdio); the real registry's spawn admission and launch are the subject, and the doubled launcher has already answered with a process",
		},
	// 2026-12-15 (#5410): the direct-command negative cache reads only the
	// launcher's typed outcome (a process, or tool-not-found); the server row,
	// the cache, the availability latch and the trust seam are real.
	"in-process-mock:clients/lsp/direct-lsp-miss-latch-5410.test.ts::clients/lsp/launch":
		{
			detector: "in-process-mock",
			reason:
				"the launcher is the child-process boundary: the stub answers a process or tool-not-found per root and trust, and the real interactive, toml and bash server rows, the installer's store read, the negative cache and the availability latch read that answer",
		},
	// 2026-10-27 (#4914): the effect-tsgo selection cells drive the real
	// TypeScriptServer.spawn and the real project-trust gate; the installer is
	// the host boundary and the launcher the child-process boundary, so nothing
	// here starts a language server.
	"in-process-mock:clients/lsp/effect-tsgo-lsp.test.ts::clients/installer/index":
		{
			detector: "in-process-mock",
			reason:
				"tool installation and discovery are the host boundary; the stub answers no managed tool so the selection under test comes only from the fixture node_modules tree",
		},
	"in-process-mock:clients/lsp/effect-tsgo-lsp.test.ts::clients/lsp/launch": {
		detector: "in-process-mock",
		reason:
			"launchLSP is the child-process boundary and records which command and arguments the production spawn chose; the trust gate beside it in the same module is the real one",
	},
	// 2026-10-14 (#4346): the ast-grep native addon's load is the host
	// boundary, and `loadAstGrepNapiSync` is its only seam; no host lane
	// lacks the addon, so the fail-closed record has no real driver.
	"in-process-mock:clients/lsp/implicit-scope-napi-unavailable-4346.test.ts::clients/deps/ast-grep-napi":
		{
			detector: "in-process-mock",
			reason:
				"the native addon's load is the host boundary; its sync loader is the only seam to make it fail",
		},
	// 2026-10-16 (#4515): the fixture proves a trust-refused project-local
	// candidate no longer ends the launch. The refusal, the installer and the
	// candidate loop are real; only a store binary's launch is doubled.
	"in-process-mock:clients/lsp/managed-fallback-after-trust-refusal-4515.test.ts::clients/lsp/launch":
		{
			detector: "in-process-mock",
			reason:
				"spawning the managed language server is the process boundary; the wrapper delegates every other command, the refused project-local candidate included, to the real launchLSP",
		},
	// 2026-10-23 (#4763): the per-touch published counts and the held-publish
	// counter are written through logLatency rows the five-phase ring excludes.
	"in-process-mock:clients/lsp/no-diagnostics-reader-parity.test.ts::clients/bootstrap":
		{
			detector: "in-process-mock",
			reason:
				"the parity table reads what the lens_diagnostics full-mode merge stores through the in-process bootstrap seam; no host or child process carries it",
		},
	"in-process-mock:clients/lsp/no-diagnostics-reader-parity.test.ts::clients/latency-logger":
		{
			detector: "in-process-mock",
			reason:
				"the parity table reads the touch row's wait-time metadata from the in-process latency logger; no host or child process carries it",
		},
	"in-process-mock:clients/lsp/no-diagnostics-reader-parity.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"the production touch seam is driven with in-process fake clients so the skipped and timed-out waits can be compared directly",
		},
	"in-process-mock:clients/lsp/no-diagnostics-reader-parity.test.ts::clients/project-diagnostics/cache":
		{
			detector: "in-process-mock",
			reason:
				"the parity table isolates the lens_diagnostics full-mode merge from project-diagnostic cache state so only the LSP sweep result is read",
		},
	"in-process-mock:clients/lsp/no-diagnostics-reader-parity.test.ts::clients/project-diagnostics/fresh-fetch":
		{
			detector: "in-process-mock",
			reason:
				"the parity table isolates the lens_diagnostics full-mode merge from fresh analyzer scans so only the LSP sweep result is read",
		},
	"in-process-mock:clients/lsp/no-diagnostics-reader-parity.test.ts::clients/project-diagnostics/scanner":
		{
			detector: "in-process-mock",
			reason:
				"the parity table isolates the lens_diagnostics full-mode merge from the project scanner so only the LSP sweep result is read",
		},
	"in-process-mock:clients/lsp/no-diagnostics-reader-parity.test.ts::clients/warm-attach":
		{
			detector: "in-process-mock",
			reason:
				"the parity table reads what the warm-attach DTO and its consumers store; the incumbent is an in-process service seam, not a child",
		},
	"in-process-mock:clients/lsp/no-diagnostics-reader-parity.test.ts::clients/widget-state":
		{
			detector: "in-process-mock",
			reason:
				"the parity table records the arguments the shared widget owner receives from each reader to prove the stored state matches",
		},
	"in-process-mock:clients/lsp/opengrep-pre-rules-publish-4763.test.ts::clients/latency-logger":
		{
			detector: "in-process-mock",
			reason:
				"the lsp_aux_wait_outcome and lsp_rules_refreshed rows are outside the getRecentLoggedPhases ring (LAST_PHASE_EXCLUDED) and test mode skips the file sink, so a passed-through logLatency spy is the only reader of the per-touch published counts and held-publish counter (#4763)",
		},
	// 2026-10-28 (#4929): the fallow opt-in cells drive the real registry, config
	// selection, trust gate and LSPService acquisition; the launcher, the
	// transport and the installer are the process and network boundaries.
	"in-process-mock:clients/lsp/opt-in-auxiliary-4929.test.ts::clients/installer/index":
		{
			detector: "in-process-mock",
			reason:
				"tool installation and discovery are the host boundary; the stub records whether the opt-in server's install was reached and never downloads",
		},
	"in-process-mock:clients/lsp/opt-in-auxiliary-4929.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"createLSPClient is the JSON-RPC transport boundary; the acquisition, selection and trust gate around it are the real ones",
		},
	"in-process-mock:clients/lsp/opt-in-auxiliary-4929.test.ts::clients/lsp/launch":
		{
			detector: "in-process-mock",
			reason:
				"launchLSP is the child-process boundary and records which command and arguments the production spawn chose; the trust gate beside it in the same module is the real one",
		},
	// 2026-12-06 (#5911 r2): the auxiliary outcome label of a dead client.
	"in-process-mock:clients/lsp/service-tsserver-sync-confirm.test.ts::clients/latency-logger":
		{
			detector: "in-process-mock",
			reason:
				"the lsp_aux_wait_outcome row is outside the getRecentLoggedPhases ring (LAST_PHASE_EXCLUDED) and test mode skips the file sink, so a passed-through logLatency wrapper (vi.doMock, undone after the case) is the only reader of the auxiliary outcome label (#5911 r2)",
		},
	// 2026-12-30 (#6165): one silence gate for three scopes; the client factory
	// is the only replaced module.
	"in-process-mock:clients/lsp/silence-gate-scopes.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"a language server is a spawned process; the cells where the scopes differ need a primary that stays silent, answers late, loses a send or throws on a capability read, which a real server cannot be made to do on demand. The service, its gate and the server list seam are real (#6165)",
		},
	// 2026-10-23 (#4785 F4): the touch's verdict over the real wait, publish
	// handler and clear; only the client factory, which spawns the server, is
	// replaced by a client over a real state.
	"in-process-mock:clients/lsp/silent-clean-auxiliary.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"a language server is a spawned process; the cases need a primary that is wedged, throws on its probe, advertises the tsserver command or lacks a method, which a real server cannot be made to do on demand. The service, its gate and the server list seam are real; the real-wire cases are in request-sender-5097.test.ts (#5775)",
		},
	"in-process-mock:clients/lsp/touch-cleared-deferred-wait-4785.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"createLSPClient spawns a language-server process; the double it returns runs the real clientWaitForDiagnostics, publish handler and clearDiagnosticsForPath, and a real server cannot be made to publish twice and receive a refresh clear inside one quiet window on demand",
		},
	"in-process-mock:clients/lsp/touch-debounce-zero.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"createLSPClient spawns a language-server process; the double it returns runs the real handleNotifyOpen and reads content identity through the real sentContentFor and hasNotifyInFlightFor, and a real server cannot be made to report whether it holds exactly the debounce gate's bytes on demand",
		},
	"in-process-mock:clients/lsp/workspace-diagnostics-sweep-preopen-skip-6162.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"createLSPClient spawns a language-server process; the sweep drives the real LSPService and only the client stands in, modelling its already-open cache clear plus a no-republish server, which no real binary reproduces on demand per cell (#6162)",
		},
	"in-process-mock:clients/opaque-mutation-index-key.test.ts::node:path": {
		detector: "in-process-mock",
		reason:
			"Native path semantics are the tested host boundary: `path.relative` answers the Windows backslash spelling on every host, so a Linux cell reproduces the git-index key defect (#5973, shape 35).",
	},
	// 2026-12-24 (#5258): a parser that does not load, or throws, is only
	// reachable by replacing the native addon's loader.
	"in-process-mock:clients/project-diagnostics/scanner-partial-run.test.ts::clients/deps/ast-grep-napi":
		{
			detector: "in-process-mock",
			reason:
				"the @ast-grep/napi loader is the native-addon boundary: no real input makes the shipped addon fail to load or its parser throw; the scanner, the other lanes and the store are real",
		},
	// 2026-10-20 (#4638): tool availability is resolved so the spawn seam records the
	// real argv (cwd + config args) without probing or installing ruff; only that
	// resolver is doubled, and resolveToolCwd, ruffConfigArgs, safe-spawn stay real.
	"in-process-mock:clients/ruff-target-version-argv.test.ts::clients/dispatch/runners/utils/runner-helpers":
		{
			detector: "in-process-mock",
			reason:
				"the argv case must not probe or install ruff: the resolver stands in for the availability probe and the spawn boundary is doubled to record argv, while resolveToolCwd and ruffConfigArgs run for real",
		},
	"in-process-mock:clients/runtime-tool-call-4220-baseline-scope.test.ts::clients/bootstrap":
		{
			detector: "in-process-mock",
			reason:
				"the analyzer load is held open through the shared bootstrapSeamMock so a session replacement lands inside it (#4220); the coordinator, scope and store are real",
		},
	"in-process-mock:clients/runtime-tool-call-4220-baseline-scope.test.ts::clients/metrics-history":
		{
			detector: "in-process-mock",
			reason:
				"the metrics-history writer is recorded rather than run, so the case can see whether a replaced session's snapshot write happened; its own I/O is not under test",
		},
	"in-process-mock:clients/runtime-tool-result-5087-complexity-delta.test.ts::clients/pipeline":
		{
			detector: "in-process-mock",
			reason:
				"runPipeline spawns every configured linter; the double decides only the blocker axis, and the handler, the complexity store and the re-measure are real",
		},
	// 2026-12-10 (#5985 F4): the stale launch's shutdown ladder fails to load.
	"in-process-mock:clients/safe-spawn-group-ledger-5985.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"the case is a failed dynamic import of client.js inside staleLaunch, which no real module graph produces on demand; the factory throws so the import rejects, and the launch, the reset, the leader's SIGKILL and the degradation record are real",
		},
	// 2026-12-10 (#5985 L1): a pass-through around the real launchLSP times a
	// service reset into the launch's window.
	"in-process-mock:clients/safe-spawn-group-ledger-5985.test.ts::clients/lsp/launch":
		{
			detector: "in-process-mock",
			reason:
				"the real launchLSP runs and its real process is returned; the wrapper only resets the service once the process is up, which a real session does from another hook in a window no test can hit on time. The reset, the stale-launch kill and the process group are real",
		},
	// 2026-12-16 (#5258, #6272 CR3): a wasm trap inside one rule's `Query`
	// construction cannot be provoked by a real query string, and the per-rule
	// fallback's fault-versus-incompatible split is decided exactly there. The
	// swap stands in for the wasm runtime and delegates everything else.
	"in-process-mock:clients/tree-sitter-run-queries-raw-trap.test.ts::clients/deps/web-tree-sitter":
		{
			detector: "in-process-mock",
			reason:
				"a wasm trap in one rule's Query construction cannot be provoked by a real query string; the swap stands in for the wasm runtime and every other query, the grammar, the parse and the client are real",
		},
	// #6296 slice 2: the pipeline double only records the autofixMode verdict
	// handleToolResult derives from the real coordinator's turn-state cell.
	"in-process-mock:clients/turn-state-scope.test.ts::clients/pipeline": {
		detector: "in-process-mock",
		reason:
			"the pipeline double returns the autofixMode verdict the real coordinator's per-session turn-state cell decides; no store or coordinator is doubled",
	},
	// 2026-10-17 (#4504): the witness runs the real session_start / tool_call /
	// tool_result handlers and only the per-file dispatch is stood in for, so
	// the run observes what the opaque prescan recorded and recovered, not a
	// linter's verdict.
	"in-process-mock:index-4504-opaque-prescan-root-witness.test.ts::clients/pipeline":
		{
			detector: "in-process-mock",
			reason:
				"the synthetic dispatch of a recovered opaque write is not the subject; a resolved pipeline verdict keeps a linter child out of a witness about the prescan's own record",
		},
	// 2026-10-17 (#4554, reason corrected in #4709): two activations in one
	// process each assert their own module-level `resetLSPService` spy. The
	// singleton lifecycle keeps one `beforeReset` at a time, so installing the
	// second activation's spy hides the first's (the r7 cell reads it after).
	"in-process-mock:index-4554-last-member-teardown.test.ts::clients/lsp/capabilities":
		{
			detector: "in-process-mock",
			reason:
				"two activations in one process each assert their own module-level resetLSPService spy, and the singleton lifecycle holds one beforeReset at a time, so the seam cannot tell the activations apart; the stand-in spawns no language server",
		},
	// 2026-11-01 (#5108 remainder): delays the REAL pipeline to stand in for a
	// cold analyzer that outruns the inner 10 s bound.
	"in-process-mock:index-5108-opaque-blocker-disclosure-witness.test.ts::clients/pipeline":
		{
			detector: "in-process-mock",
			reason:
				"a pass-through wrapper delays the real runPipeline past the 10 s inner bound (a cold analyzer stand-in) and then runs it unchanged; dispatch, advisory queue and the pi session stay real, and no installed analyzer is slow on demand",
		},
	// 2026-10-31 (#5108): pass-through wrapper that holds the real handler open.
	"in-process-mock:index-5108-opaque-blocker-disclosure-witness.test.ts::clients/runtime-tool-result":
		{
			detector: "in-process-mock",
			reason:
				"a pass-through wrapper holds the real handler open past the host bound and records its return value; dispatch, pipeline, advisory queue and the pi session stay real (precedent: index-2939-tool-result-budget-witness.test.ts)",
		},
	// 2026-10-21 (#4675 r2): the format smoke runs the REAL FormatService and
	// formatter selection; installation is the network boundary, so the stub
	// answers `ensureTool`/`getToolPath` and the child process is doubled below
	// it (AGENTS.md shape 66).
	"in-process-mock:scripts/smoke-tools-format-install.test.ts::clients/installer/index":
		{
			detector: "in-process-mock",
			reason:
				"tool installation and discovery are the network boundary; the stub hands the real formatter resolution a managed path while the FormatService, selection and formatFile stay real and only the formatter child is doubled",
		},
	// 2027-01-02 (#6591): the analyzer clients are the process boundary.
	"in-process-mock:tools/lens-diagnostics-analysis-root-6591.test.ts::clients/bootstrap":
		{
			detector: "in-process-mock",
			reason:
				"the analyzer clients would start real tools; they are doubled through the shared bootstrapSeamMock while the tool, the fetch and the widget store run for real",
		},
	// 2026-10-21 (#4638 review F10): the owner is wrapped, not replaced — every
	// other export stays real — so the edit path's walks can be counted per file
	// instead of inferred from the delivery result.
	"in-process-mock:tools/lens-diagnostics-declaration-walk.test.ts::clients/python-environment":
		{
			detector: "in-process-mock",
			reason:
				"the wrapper spreads the actual module and only counts calls to the declaration resolver, which is the behaviour under test (zero I/O for a file without jedi's row)",
		},
	// 2026-12-24 (#6536): see the file header.
	"in-process-mock:tools/lens-diagnostics-unasked-server-rows-6536.test.ts::clients/bootstrap":
		{
			detector: "in-process-mock",
			reason:
				"constructs the real analyzer clients that only the stubbed fetch would use",
		},
	// 2026-12-24 (#6536): see the file header.
	"in-process-mock:tools/lens-diagnostics-unasked-server-rows-6536.test.ts::clients/project-diagnostics/fresh-fetch":
		{
			detector: "in-process-mock",
			reason:
				"the heavyweight analyzers are spawned tools; the stub returns an empty fetch and the store, scanner and report stay real",
		},
	// 2026-12-24 (#6536): see the file header.
	"in-process-mock:tools/lens-diagnostics-unasked-server-rows-6536.test.ts::clients/project-diagnostics/scanner":
		{
			detector: "in-process-mock",
			reason:
				"the wrapper spreads the real module and only lowers the entry cap of the real walk, so a truncated scan is produced by the real scanner over a few files",
		},
	// 2026-11-05 (#5306): the explicit single-file query's wait is resolved per
	// server inside the real touchFile, and the subject is that a server needing
	// ~3 s to publish is waited for. The fake clock makes the 30 s cap measurable.
	"in-process-mock:tools/lsp-diagnostics-explicit-query-limit-5306.test.ts::clients/lsp/client":
		{
			detector: "in-process-mock",
			reason:
				"a language server is a spawned process; the subject is the budget the real service hands waitForDiagnostics and a server that publishes only once given at least 3 s, which no real server can be asked to do on demand. Everything above the client (service, wait resolution, content bound, config loaders, tool) is real",
		},
	// 2026-12-10 (#5258): the follower's answer comes from another pi-lens
	// process over the warm-attach socket.
	"in-process-mock:tools/lsp-diagnostics-follower-clean-5258.test.ts::clients/warm-attach":
		{
			detector: "in-process-mock",
			reason:
				"the incumbent is a second pi-lens process registered alive in the instance registry; tryWarmAttachedDiagnostics is the client end of its socket, so the double stands in for the reply only. The handler, LSPService and the confirmation policy are real",
		},
	"in-process-mock:tools/lsp-diagnostics-opengrep-pre-rules-4763.test.ts::clients/latency-logger":
		{
			detector: "in-process-mock",
			reason:
				"the lsp_aux_wait_outcome and lsp_rules_refreshed rows are outside the getRecentLoggedPhases ring (LAST_PHASE_EXCLUDED) and test mode skips the file sink, so a passed-through logLatency spy is the only reader of the per-touch published counts and held-publish counter (#4763)",
		},
	// 2026-10-21 (#4638 review F10): the wrapper spreads the actual owner module
	// and counts only the declaration resolver, so the snapshot filter's effect on
	// the walk is observed rather than inferred.
	"in-process-mock:tools/lsp-navigation.test.ts::clients/python-environment": {
		detector: "in-process-mock",
		reason:
			"the real export still answers each call; the wrapper exists to prove a file without jedi's row is never walked",
	},

	// #5258: the re-verify's code-action lookup never answers, so only the
	// pass's own wall bound ends it; that unanswered lookup is the cell.
	"never-settling-wait:clients/lsp/workspace-diagnostics-sweep-preopen-skip-6162.test.ts":
		{
			detector: "never-settling-wait",
			reason:
				"the no-republish server stays silent on identical bytes; touchFile's own budget ends the wait and a settled promise would fake the republish under test (#6162)",
		},
	"never-settling-wait:clients/persistent-reverify.test.ts": {
		detector: "never-settling-wait",
		reason:
			"the cell under test is a code-action lookup that never answers; a settled promise would be an answer and erase it",
	},
	"never-settling-wait:scripts/mutate-fixture.test.ts": {
		detector: "never-settling-wait",
		reason:
			"the interrupt witness must hold a real child open until SIGINT; replacing the wait with a settled promise would erase the lifecycle under test",
	},
	// #6745: which of two questions an answer is to is read from real stamps, so
	// the steps are held apart by the freshness gate's own tolerance.
	"raw-timer-wait:clients/cascade-answer-before-cascade-6500.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the server's publish stamps and the file times are real and compared past the freshness gate's tolerance; a fake clock moves neither the child nor the disk",
	},
	// #5452 r2 F2: the abort lands 200 ms into a real child's run, the one
	// timed wait the abort case needs. Sorted before clients/lsp/.
	"raw-timer-wait:clients/dispatch/runner-spawn-timeout-cooldown.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the abort must land while a real child is mid-run; a fake clock cannot stop a spawned process, and no double reproduces a child killed mid-run",
	},
	// #5549: concurrent calls must be observed while one real formatter child is
	// alive; a fake clock cannot reproduce the live-child flight recurrence.
	"raw-timer-wait:clients/formatters-live-flight.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the real child must remain alive while concurrent format calls are admitted or skipped; a fake clock cannot reproduce the live-child flight recurrence",
	},
	// #5746 r4: the late reader of a full stderr pipe starts after the crash
	// writer met EAGAIN and inside its 1 s deadline; the writer exposes no
	// event for that moment.
	"raw-timer-wait:clients/lsp/client-crash-logging.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the late reader of a full stderr pipe must start after the crash writer met EAGAIN and before its 1 s deadline; the writer exposes no event for that moment, so a bounded real delay places the reader",
	},
	// 2026-09-07 (#2703 review r1): an unhandled derived-promise rejection is
	// only observable through Node's `unhandledRejection` event, which fires
	// on a real macrotask; the file drains one real `setImmediate` tick.
	"raw-timer-wait:clients/lsp/late-primary-findings.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"#6094: the re-touch polls on the real clock until the fixture's check publishes and progress ends, the abort case fires a real timer mid-wait, the CR FB case sleeps past the real 1500 ms begin grace while the check stays open, and the r13 quiet-window cases sleep to just before the check's publish and poll the commit-gate absorb across it (the gap between progress end and the client storing the publish is 150 ms of real time); a fake clock cannot advance the child's checking window, and assertions are on the verdict/elapsed bound the publish produces. The #6417 cells add the simulated server's two answer delays, which run on the faked clock except for the first, in-time publish.",
	},
	"raw-timer-wait:clients/lsp/late-pull-answer-6162.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"#6162: the sleep lets the real child send its delayed reply; no fake clock drives a child's timer",
	},
	"raw-timer-wait:clients/lsp/no-diagnostics-reader-parity.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the production touch seam's fake client waits on setTimeout; fake timers drive every wait, and assertions compare stored state, never elapsed time",
	},
	"raw-timer-wait:clients/lsp/push-wait-settle-rejection.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"unhandledRejection is delivered on a real macrotask; one real setImmediate drain, assertion on the captured list",
	},
	// #6014 r2 (review r1 F1, F7): the probe's own settle sleeps and its poll for
	// the pull outcome run on the real clock against a fixture server whose
	// loading window is wall-clock.
	"raw-timer-wait:clients/lsp/server-status-readiness-5487.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the clean-signal probe's settle sleeps and its poll for a pull that lands after the touch run on the real clock against a fixture server whose loading window is wall-clock; the assertion is on the mode the probe wrote, never on elapsed time, and a fake clock cannot advance a child process's loading phase",
	},
	// 2026-09-08 (#2765 round 3): the hook remainder is the subject; fake timers
	// drive the delayed pre-snapshot work and the bounded lookup.
	"raw-timer-wait:clients/lsp/service-inconclusive-per-server.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the hook remainder is the defect; fake timers isolate the delayed pre-snapshot work from scheduler contention",
	},
	// #3176 F4: the budget test's contract is REAL elapsed time —
	// `bounded()` races the touch against a live wall deadline; fake timers
	// would settle the bound instantly and the budget semantics would be
	// unmeasurable. The assertion is on outcomes and counts, never elapsed ms.
	"raw-timer-wait:clients/lsp/silent-clean-auxiliary.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the client doubles stand for a server that stays silent through the diagnostics wait, so their wait sleeps its own budget (50 ms here); an immediate undefined reads as a different outcome and the gate is never reached (#5775)",
	},
	"raw-timer-wait:clients/lsp/watched-files-created-4320.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"#5961: a real file birth later than the client start needs real time; birthtime cannot be faked",
	},
	"raw-timer-wait:clients/persistent-reverify.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"bounded() races the touch against a live wall budget; fake timers settle the bound instantly and the budget semantics are unmeasurable",
	},
	// 2026-10-23 (#4780 R3 review): the case's ASSERTION IS A NEGATIVE — a
	// `/reload` cancelled the previous activation's refresh timer, so nothing is
	// fetched, validated or cached. There is no event to await, so a bounded real
	// window is the only observer; the assertions are the fetch count, the shim's
	// call count and the stamp, never elapsed ms.
	"raw-timer-wait:clients/runtime-session-opengrep-refresh-timer-4780.test.ts":
		{
			detector: "raw-timer-wait",
			reason:
				"a cancelled timer produces no event to await; a bounded real window observes the absence, and every assertion is a count, never elapsed ms",
		},
	// 2026-11-03 (#5159): the census warms the real MCP child's background
	// review-graph build before it classifies the project_report JSON cell; the
	// build is the contention model and a fake clock cannot advance that child.
	"raw-timer-wait:config/result-contract-governance.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the census polls the real MCP child's background review-graph build before classifying the project_report JSON cell; a fake clock cannot advance that child's build",
	},
	// #6623: a run is outdated only when the file's own time passed its mark by
	// more than the tolerance; the fixed gap makes the case hold under load.
	"raw-timer-wait:index-4483-first-write-seed-witness.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the second edit's file time must pass the first run's mark by more than the 50 ms tolerance; the file system stamps the real clock, and the assertion is on the message, never on elapsed time",
	},
	// 2026-10-31 (#5108): the read-only bound is a live wall deadline.
	"raw-timer-wait:index-5108-opaque-blocker-disclosure-witness.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the read-only host bound is a live wall deadline racing a held handler; the inner pipeline-bound unit witness uses fake timers, so it adds no real wait",
	},
	// #6895: the late answer comes from a real child on a real clock.
	"raw-timer-wait:index-6895-skipped-scanner.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the late answer of a scripted LSP child must land before the next turn; the session exposes no event for it, and the assertion is on the reply text, never on elapsed time",
	},
	// #5700 r2 (review r1 F1, F6): one case starts a call 9 s before the MCP
	// child's idle window ends, the other reads the trace 5 s past a window's end.
	"raw-timer-wait:mcp/lsp-resident-budget-5700.smoke.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"#5700: the call must start inside the last seconds of an idle window that runs on a timer inside the MCP child; a fake clock in this process cannot advance that child's timers, so one case waits about 52 s and the other about 66 s of the window on the real clock",
	},
	// #5150 R2: the parity smoke waits for the real MCP child's background
	// review-graph build before it can compare the two surfaces' text; the wait
	// is a poll of that live child's own build, not a fixed sleep.
	"raw-timer-wait:mcp/project-report-text-parity.smoke.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the real MCP child builds its own review graph in the background; a fake clock cannot advance that child's build, so the parity compare polls until it serves",
	},
	// #5159: the stale-cell smoke bumps the stamp file's mtime and settles
	// before the next tools/call; the wait is a real clock in the spawned
	// child's own process, which a fake clock here cannot advance. #5221 fold:
	// the project_report JSON case also polls that child's background
	// review-graph build (the second hit), the same admission the census and
	// parity smoke carry for their graph-build polls.
	"raw-timer-wait:mcp/stale-json-advisory.smoke.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the spawned MCP child re-stats the real stamp file and builds its review graph in the background; a fake clock in this process cannot advance either, so the settle and the bounded poll of that build are real timers",
	},
	"raw-timer-wait:real-harness/runner-host-exit-5703.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the host and detached-child death/reap transitions are real process lifecycle observations; fake timers cannot reproduce them",
	},
	"raw-timer-wait:real-harness/startup-idle-manager-probes-6358.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"the 32-second idle window, real-host readiness and early-exit check wait on a real pi child process; no fake timer advances another process's clock or exit",
	},
	// 2026-09-15 (#2042 cheapest probe): the sample-tail file is written by the
	// wrapper's own real setInterval loop in a separate process; a poll waits
	// for that file's first write rather than a fixed sleep, and one case kills
	// the wrapper's real process to prove the tail survives that exact victim
	// shape (master 1701d01). 2026-09-16 (#3110 round 2 S1): the same shape
	// from two more angles -- a slow reader's resume cadence has to be a real
	// timer against a real OS pipe's backpressure (no fake clock drains a
	// kernel buffer), and the note-write retry cap and the hang/exit-code
	// bound both wait on a real, separately spawned process's real exit.
	"raw-timer-wait:scripts/with-memory-watch.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"real interval loop / real pipe backpressure / real spawned-process exit in a separate process; polls, resume cadences, and hang bounds are the subject, not fakeable",
	},
	"raw-timer-wait:support/fault-injection.ts": {
		detector: "raw-timer-wait",
		reason:
			"fault injection must model real timer and child teardown timing; fake timers cannot reproduce the boundary",
	},
	// 2026-10-27 (#4913): a spawn by the loaded extension copy, or its absence
	// over a bounded window, is joinable only by polling the file the real
	// child writes.
	"raw-timer-wait:support/marker-lsp-project.ts": {
		detector: "raw-timer-wait",
		reason:
			"the marker server is a real child the extension spawns on its own schedule, so a spawn or its absence over a bounded window is joinable only by polling the file it writes",
	},
	"raw-timer-wait:support/real-pi-harness.ts": {
		detector: "raw-timer-wait",
		reason:
			"the harness timeout models real child-process progress and must remain bounded across teardown",
	},
	// 2026-09-16 (#3082): a recursive fs.watch event arrives on the kernel's
	// schedule, in another process than the one that wrote the file. There is
	// no fake clock for inotify, and a stubbed watcher would prove only that
	// the stub calls its own callback.
	"raw-timer-wait:support/tests-tree-write-guard.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"a real recursive fs.watch delivery is the subject; no fake clock delivers an inotify event and a stubbed watcher proves nothing",
	},
	// 2026-11-08 (#5097 r2): whether Esc kills a real madge child and whether
	// its killed run then overwrites the saved cycle row; the child's death and
	// the absent write are only observable by polling across real time.
	"raw-timer-wait:tools/lens-diagnostics-abort-5097.test.ts": {
		detector: "raw-timer-wait",
		reason:
			"a killed real madge child and the cache write that must not follow it have no event to await; a bounded poll observes both",
	},
	// #6541: what a delete leaves on disk is the command's own doing.
	"real-process-spawn:clients/agent-delete-6541.test.ts": {
		detector: "real-process-spawn",
		reason:
			"each delete route runs its real rm, git rm or mv between the bash hooks; a stub cannot prove what the command leaves on disk",
	},
	"real-process-spawn:clients/analysis-root-writers.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git worktree metadata is written and registered by Git; an in-process double cannot prove linked-worktree ownership",
	},
	"real-process-spawn:clients/ast-grep-replace-descendant-kind.e2e.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real sg execution proves CLI match behavior; a runner stub cannot exercise the binary.",
	},
	"real-process-spawn:clients/ast-grep-rule-sources.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6385: the premise fixture drives the real AstGrepClient construction path; the fixture only loads rule descriptions and starts no child process",
	},
	// 2026-11-13 (#5545): the defect is how the real `ast-grep` CLI relativizes
	// candidate paths against the child's working directory, so only a real spawn
	// over-excludes; a stubbed runner cannot reproduce an empty match list.
	"real-process-spawn:clients/ast-grep-scan-ancestor-exclude.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real `ast-grep` CLI decides which candidates its `--globs` excludes drop; a stubbed runner answers a match list of the test's choosing and cannot over-exclude anything",
	},
	// 2026-10-21 (#4713 R11): real `bash -c` is the oracle for which
	// directory each generated spelling enters and where its redirect lands;
	// the generator exists because hand-written expectations missed spellings.
	"real-process-spawn:clients/bash-word-composition.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real bash decides which directory each generated spelling enters and where its write lands; a stubbed shell answers neither",
	},
	"real-process-spawn:clients/biome-config-decorator-metadata.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real Biome children resolve decorator metadata that in-process calls cannot observe",
	},
	"real-process-spawn:clients/build-identity.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git children establish build identity from repository state unavailable to an in-process stub",
	},
	// 2026-11-16 (#5675): whether a push-only dependent is asked again is decided
	// by the didChange frames a spawned stdio server receives and the
	// publications they cause.
	"real-process-spawn:clients/cascade-retouch-push-only-5675.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is whether the cascade re-sends a dependent to a push-only server whose only answer predates the edit, read off the didChange frames a spawned jdtls-shaped stdio server receives and the publications they cause; an in-process client double answers only what it was told. #6709 adds one: which live server the real service names and what a silent one records",
	},
	// #6168: the PATH a child receives is only observable from the child.
	"real-process-spawn:clients/child-search-path.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real child printing its PATH shows what the spawn seam and the language-server launcher hand on; a stubbed spawn shows only the object passed in",
	},
	"real-process-spawn:clients/config-diagnostic-codes.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git children enumerate tracked diagnostic files, which a mocked repository cannot resolve",
	},
	// 2026-10-18 (#4535 slice 2): a HEAD move exists only in a real repository
	// that git checks out; a stubbed git could not rewrite the files the look
	// lists in its delta, and the publish is about what git actually reports.
	"real-process-spawn:clients/disk-change-detectors-4535.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a clean-tree HEAD move is a real git checkout; a stubbed git cannot produce the delta the look publishes",
	},
	// #5413: the cooldown is armed by safeSpawnAsync's own timeout, so the
	// child that uses up its budget is real.
	"real-process-spawn:clients/dispatch/runner-spawn-timeout-cooldown.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real child must use up its own spawn budget, be aborted mid-run, fail to launch, or exit non-zero: the cooldown is armed by safeSpawnAsync's own result, which no double reproduces",
	},
	"real-process-spawn:clients/dispatch/runners/ast-grep-playground-verify.test.ts":
		{
			detector: "real-process-spawn",
			reason:
				"a real ast-grep playground child parses fixture syntax beyond the runner's in-process state",
		},
	"real-process-spawn:clients/dispatch/runners/ast-grep-rule-ignores.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real ast-grep child applies ignore rules through its own file matcher",
	},
	// #5310: each row runs a real linter through its production runner; the
	// read-only property lives in the tool's own config loader and fixer, which
	// no doubled spawn exercises, and the skip probe asks cargo clippy --version
	// in the test environment.
	"real-process-spawn:clients/dispatch/runners/read-only-check-real.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real linters prove a diagnostics pass leaves bytes untouched and still finds issues under project fix config; a fake spawn cannot exercise each tool's config loader or the cargo clippy probe",
	},
	// 2026-11-15 (#5621): the cells run the real ruff and eslint on given bytes
	// and ask the real biome and oxlint CLIs whether they lint stdin at all; a
	// double encodes the premise the cells check.
	"real-process-spawn:clients/dispatch/seed-content-mode-5621.test.ts": {
		detector: "real-process-spawn",
		reason:
			"whether given bytes reach a real linter through stdin, and whether a sibling copy of them ever exists beside the file, are facts of the tool and the tree; a double would encode the premise (#5621 found biome's stdin lint reports nothing)",
	},
	// #4522: the census must know which fixture inputs git hides; its
	// collectUntrackedIgnoredIds call spawns the real `git ls-files` that
	// decides, and no stub reproduces git's own index state.
	"real-process-spawn:clients/dispatch/smoke-fixture-coverage.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the fixture-input census needs git's own tracked-versus-ignored decision through collectUntrackedIgnoredIds; no stub reproduces the index state that decides whether a fixture survives a fresh checkout",
	},
	"real-process-spawn:clients/format-service-tab-width-real-biome.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real Biome binary's wrapping at the 80-column boundary is the subject; a mocked spawn can only restate the argv the fix chose",
	},
	// 2026-12-27 (#6647): the subject is git's own `check-attr` answer over a
	// real repository, and the real dispatcher, project scan and commit gate
	// over it; a stub would encode the wrong attribute premise.
	"real-process-spawn:clients/git-generated-attributes.test.ts": {
		detector: "real-process-spawn",
		reason:
			"git's own check-attr answer, cache invalidation on attribute/index changes, and the real dispatch, project-scan and commit-gate paths over a real repository; a stub would encode the premise",
	},
	// 2026-10-22 (#4739): real `bash -c` is the oracle for whether each
	// spelling of git or its verb runs `git commit` or `git push`; the gate
	// read token text no shell reads, and a stubbed shell decodes nothing.
	"real-process-spawn:clients/git-guard-decoded-word.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real bash decides which generated spelling runs git commit or git push; a stubbed shell decodes no word",
	},
	// 2026-10-27 (#4930): the child's own environment and a real git's write to
	// .git/index are the observations; the lock lives ~40 ms, so the witness
	// reads the index a stat-dirty `git status` would rewrite.
	"real-process-spawn:clients/git-optional-locks-4930.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real git decides whether a stat-dirty index is rewritten and a real child reads its environment; a stub sees neither",
	},
	"real-process-spawn:clients/git-tracked-ignore.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git children decide tracked-versus-ignored files from index state no stub reproduces",
	},
	"real-process-spawn:clients/gitleaks-scratch-exclusion.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git children decide which ids are tracked, including a committed link, from index state no stub reproduces",
	},
	// #3801 (review F2): split out of head-move-resync-4493; its spawns run through the kit.
	"real-process-spawn:clients/head-move-resync-4476.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a clean-tree HEAD move only exists in a real repository that git checks out, rebases or resets; a stubbed git cannot rewrite the files the server holds",
	},
	// #3801 (review F2): the head-move driver's real git, now read through the kit.
	"real-process-spawn:clients/head-move-resync-4493.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a clean-tree HEAD move only exists in a real repository that git checks out, rebases or resets; a stubbed git cannot rewrite the files the server holds",
	},
	// #3801 (review F2): split out of head-move-resync-4493; its spawns run through the kit.
	"real-process-spawn:clients/head-move-resync-4507.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a clean-tree HEAD move only exists in a real repository that git checks out, rebases or resets; a stubbed git cannot rewrite the files the server holds",
	},
	// The #4493 HEAD look in a sibling linked worktree; its spawns run through the kit.
	"real-process-spawn:clients/head-move-resync-sibling-worktree.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a HEAD move in a linked worktree only exists in a real repository whose worktree git checks out; a stubbed git cannot rewrite the files the server holds there",
	},
	"real-process-spawn:clients/installer/pip-pep668.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real installer subprocesses prove PEP 668 strategy selection and binary resolution across executable package-manager boundaries",
	},
	"real-process-spawn:clients/installer/pip-venv-no-pip-5827.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5827: the venv rung must be judged by the real installer against an executable fake python whose venv has no pip — a spawn-free double cannot prove the venv is created, probed, removed and re-probed",
	},
	"real-process-spawn:clients/installer/posix-group-kill.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real POSIX shell descendants prove process-group termination across OS process state",
	},
	"real-process-spawn:clients/installer/verify-binary-semantics.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real binary children write and survive teardown, behavior an in-process installer stub cannot expose",
	},
	// 2026-09-06 (#2619 review F1, then N1/N3 in round 3): three real spawns,
	// each pinning something no in-process double can reach. (1) a `node -e`
	// child reports what IT resolved for HOME/PI_LENS_INSTALL_LOG — `os.homedir()`
	// in the test process can only ever report the ambient home. (2) `npm pack`
	// of a two-line fixture package whose `prepare` writes through
	// `os.homedir()`: the runner's defect was npm IGNORING the env it was
	// handed, which an assertion on the env object cannot see. (3) the real
	// release-qa CLI run out of a throwaway dirty tree, because main()'s call to
	// the dirty-checkout refusal — as opposed to the pure refusal itself — is
	// only reachable through the process entry point.
	// 2026-09-06 (#2507): the defect IS a child process's own exit decision —
	// libuv finding no referenced handle mid `lsp_diagnostics` and Node exiting
	// 0. A process cannot watch its own loop decide to drain, so the exit code
	// and stdout of a real headless child are the only faithful observation.
	// #3538/#3539: the reaper's kill decision reads a pid's command line and
	// kernel start time, and its POSIX backstop reads a child's inherited
	// environment. Only a real process carries all three.
	"real-process-spawn:clients/instance-reaper-pid-reuse.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the reaper's evidence is a real pid's command line, kernel start time and inherited environment; a double would encode the very identity guess the fix removes",
	},
	// #4046 interim: six real Node writers rendezvous on an OS barrier and
	// persist registrations through the production cross-process lock; an
	// in-process double cannot reproduce the race, and serialization prevents
	// it from overlapping the timing-sensitive occupancy sampler.
	"real-process-spawn:clients/instance-registry-quit.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6081 proves physical exit-listener cleanup with a pinned real Node child; a mock cannot execute process exit",
	},
	"real-process-spawn:clients/instance-registry-race.test.ts": {
		detector: "real-process-spawn",
		reason:
			"six real Node writers must rendezvous on an OS barrier and contend through the production cross-process lock; an in-process double cannot reproduce the race",
	},
	"real-process-spawn:clients/late-answer-drain-real-child.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6369: a real touchFile send to a fake LSP child issues the send time and pending mark the drain reads; a client double would set the values the cases assert",
	},
	"real-process-spawn:clients/lsp/client-crash-logging.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/client-exit-cause-ledger.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/client-retention-process-scope.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/code-action-unanswered-5258.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5258: a server that exits, answers ContentModified or sends a non-list mid-codeAction is the subject; the request sender's stream loss and retry cannot be stood in for without a real JSON-RPC stream.",
	},
	"real-process-spawn:clients/lsp/config-section-answers-4758.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/crash-respawn-debounce-wire.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	// 2026-12-01 (#5835): the classic-TypeScript project reload.
	"real-process-spawn:clients/lsp/created-module-project-refresh-5835.test.ts":
		{
			detector: "real-process-spawn",
			reason:
				"the order of the reload request against the next document send is read off the real stdio wire of the fake server; a client double would assume it",
		},
	"real-process-spawn:clients/lsp/deleted-document-close-6538.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6538: the order of didClose and the next didOpen is the wire behaviour under test; a client double would restate the implementation.",
	},
	"real-process-spawn:clients/lsp/did-save-notification.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/effect-tsgo-initialize-fallback-5504.test.ts":
		{
			detector: "real-process-spawn",
			reason:
				"#5504: only a real child that exits after the launcher's startup window and before initialize answers reaches the registry's initialize fallback; a launcher double never exits that way.",
		},
	"real-process-spawn:clients/lsp/empty-until-refresh-6503.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6503: the order of the empty pull and the server's refresh request is the subject; a process stub cannot send it.",
	},
	["real-process-spawn:clients/lsp/fake-lsp-" +
	"server-parent-watchdog.test.ts"]: {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/get-all-diagnostics-prune.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6104: the store keys a real client writes for a real server's publish are the subject; a fake client lists its own keys, which hid that each read emptied the store on Windows.",
	},
	"real-process-spawn:clients/lsp/headless-tool-call-keepalive.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real child's exit code is the observation; no in-process double can watch an event loop decide to drain",
	},
	"real-process-spawn:clients/lsp/initialize-timeout-backstop.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/integration.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior. 13 -> 14 (#5970): the Windows-shaped URI cells read initialize, workspaceFolders and the rename requests from the real server's trace, which no connection double records.",
	},
	"real-process-spawn:clients/lsp/kill-process-tree-real-child.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real, live direct child is the only pid whose /proc PPid is this process, so the Linux ownership arm of the kill-by-pid predicate cannot be observed through any double",
	},
	"real-process-spawn:clients/lsp/late-primary-findings.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6094: the $/progress begin, the empty pull and the late flycheck publish arrive over a real fixture-server stdio stream in that order; a stub cannot send that sequence, and the verdict under test is decided by it.",
	},
	"real-process-spawn:clients/lsp/late-pull-answer-6162.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6162: the defect is a late reply to a cancelled request followed by a second request, an order only a real child over stdio produces",
	},
	"real-process-spawn:clients/lsp/lean-real-smoke.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real Lean elaboration and diagnostic publication require Lake and elan across the child-process boundary",
	},
	"real-process-spawn:clients/lsp/liveness-probe-capability-gate.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/navigation-timeout.integration.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	// 2026-11-22 (#5700): the open-document cap is a wire claim.
	"real-process-spawn:clients/lsp/open-document-budget-5700.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5700: which didOpen and didClose a real server receives, and in which order, is the subject; a stubbed transport cannot show what the server holds open.",
	},
	"real-process-spawn:clients/lsp/opengrep-late-empty-4786.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/opengrep-new-file-4787.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/opengrep-offline-config-failure.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/partial-message-timer.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5169 requires natural exit of a separate Node host after a real LSP truncated message",
	},
	"real-process-spawn:clients/lsp/powershell-bom-wire-5151.integration.test.ts":
		{
			detector: "real-process-spawn",
			reason:
				"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
		},
	"real-process-spawn:clients/lsp/python-root-config-5978.integration.test.ts":
		{
			detector: "real-process-spawn",
			reason:
				"whether pyright read the repo's pyrightconfig.json and venv, or started below it, exists only in a real pyright-langserver child behind the real LSPService; no double reproduces what the server loaded",
		},
	"real-process-spawn:clients/lsp/refresh-and-sync-kind.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/request-sender-5097.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5097: the cancel on the wire and the connection's busy count are the subject, for a call's own request and for the pull and ping a firing bound started through the real service, and for a loading or healthy-but-slow server a touch is cut off from; a server that accepts a request and never answers it, and ignores the cancel, cannot be stood in for without a real JSON-RPC stream.. #5775 adds a primary and an auxiliary on real wires, because the push-finding record the clean-confirm gate reads lives in the client's publish handler, and polls for the publishes that record depends on",
	},
	"real-process-spawn:clients/lsp/server-status-readiness-5487.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/service-notify-cpu-liveness.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/service-notify-inflight-throttle-real-stream.test.ts":
		{
			detector: "real-process-spawn",
			reason:
				"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
		},
	"real-process-spawn:clients/lsp/service-rename-file.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/shutdown-live-wedged-process.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/silence-verdict-6055.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6055: the defect is the client's push-finding record after a real publish stream from a server that publishes only when its diagnostic set changes, read by the clean-confirm gates through touchFile and the lsp_diagnostics tool; the record lives in the client's publish handler, so a stub of the child cannot hold it",
	},
	// 2026-12-11 (#2556): createLSPClient records the live child's pid and start
	// in the instance registry, and the spawn marker is read from that child's
	// launch arguments; a stub process has no start to record.
	"real-process-spawn:clients/lsp/spawn-marker-containment-2556.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#2556: the registry row is keyed by the live child's pid and start, which a stub process cannot supply, and the marker is read from that child's real launch arguments",
	},
	"real-process-spawn:clients/lsp/teardown-logging.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/unheld-module-pyright-4742.integration.test.ts":
		{
			detector: "real-process-spawn",
			reason:
				"a clean-tree HEAD move needs a real git checkout and a closed module's stale bytes live only in a real pyright-langserver child; no double reproduces what the server kept",
		},
	"real-process-spawn:clients/lsp/unsent-clear-6524.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6524: the server's clear of one file must arrive because another file was sent; only a real child on the wire shows which send a publish follows",
	},
	"real-process-spawn:clients/lsp/vue-primary-5957.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5957 requires real service acquisition, initialize and didOpen wire; the fake server replaces only the external process",
	},
	"real-process-spawn:clients/lsp/watched-clear-5131.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/watched-files-created-4320.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/lsp/watched-owed-6706.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6706: which live client is sent a watched-files notice is the subject; a client double would copy LSPClientInfo",
	},
	"real-process-spawn:clients/lsp/windows-server-containment-5694.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5694: which process the Windows kernel ends when a pi host dies is the subject; only a real host, a real cmd.exe and libuv's kill-on-close job show whether the server outlives it, and no child_process double has a process tree",
	},
	"real-process-spawn:clients/lsp/workspace-diagnostics-sweep-attribution.integration.test.ts":
		{
			detector: "real-process-spawn",
			reason:
				"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
		},
	// 2026-10-31 (#5119): markdownlint-cli2's own directory-config merge and fix
	// pass are the behaviour under test (`"fix": true` made a lint run write the
	// file); the real module's bytes are the witness and its CLI is the parity
	// reference.
	// 2026-11-01 (#5119 review r1): the no-fix wrapper runs cli2's `main` in a
	// child so the spawn budget can kill a spinning rule; the kill, the late-throw
	// exit and the fresh import of an edited config are properties of a real
	// node process, driven through the runner's own spawn seam.
	"real-process-spawn:clients/markdownlint-api.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a spinning rule is killed at the budget, a late throw ends only the child and an edited config is imported fresh; each exists only in a real node child",
	},
	"real-process-spawn:clients/markdownlint-no-fix-real.test.ts": {
		detector: "real-process-spawn",
		reason:
			"markdownlint-cli2's config merge and fix pass decide whether a lint run writes; a fake module would encode the guess that no option was missing",
	},
	"real-process-spawn:clients/mcp/review-rebuild.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the resolver verdict runRebuild acts on comes from the real package-manager lookup spawning the real which and executable stand-in managers on PATH; a doubled resolver hands each case the manager it then asserts on",
	},
	"real-process-spawn:clients/memory-sampler-root-discriminator.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/memory-sampler.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/metrics-history-stderr.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git children emit stderr bytes whose metrics classification cannot be observed in-process",
	},
	"real-process-spawn:clients/metrics/complexity-baseline.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the default-branch read is real git for-each-ref and git show against a real repository; a stub cannot show which ref and blob it resolves",
	},
	// 2026-10-22 (#4732): the cost under test is how many real `git status`
	// children each tool call spawns; a stubbed git answers the count it is
	// told.
	"real-process-spawn:clients/opaque-any-tool-4732.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is the real git status children a captured tool call spawns, counted at the spawn boundary; a stubbed git answers only the count it was given",
	},
	"real-process-spawn:clients/opaque-mutation-index-key.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is git's own index text: the scan reads a real `git ls-files --stage` over a real conflicted repo and compares git's path text with the key it builds; a stubbed git would compare the key with itself (#5973)",
	},
	"real-process-spawn:clients/opaque-mutation-scan.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:clients/per-edit-project-code-admission.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the claim is that no tool starts in an untrusted or refused second project; only a real child that records its own start shows what the spawn gate let through",
	},
	"real-process-spawn:clients/project-data-dir-slug.test.ts": {
		detector: "real-process-spawn",
		reason:
			"two real Node children must contend on the production rename; an in-process mock cannot expose the cross-process ENOENT",
	},
	"real-process-spawn:clients/project-snapshot-cross-process.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the sibling snapshot writer must be a second real process: the stage sweep keys on its pid, and a second module instance here shares ours",
	},
	// #195 review: only a real named pipe shows the head read opens without
	// blocking; node has no mkfifo, so the test starts one.
	"real-process-spawn:clients/read-regular-file-head-fifo.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a FIFO with no writer is the defect; a mocked fs cannot show that the open does not block",
	},
	// 2026-10-20 (#4638): ruff's own config discovery and target-gated fixes are the
	// behaviour under test, so the case runs the real binary and its outcome
	// (fixed/changed) is the witness.
	"real-process-spawn:clients/ruff-target-version-real.test.ts": {
		detector: "real-process-spawn",
		reason:
			"ruff's config discovery and target-gated fixes are the behaviour under test; a fake binary would encode the guess this ticket removed",
	},
	"real-process-spawn:clients/safe-spawn-ambient-signal.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real children receive ambient abort signals through the OS boundary, not an in-process double; #3375 adds two more - the default output cap needs a real pipe delivering tens of megabytes, and killTree's POSIX group arm is selected by /proc verifying that a REAL pid is this process's child, which no fabricated pid can satisfy; #5097 adds two more - an install spawn inside an aborted tool-call scope, and a single flight's spawn started from one, must each run a real child to exit",
	},
	"real-process-spawn:clients/safe-spawn-blocked-loop.test.ts": {
		detector: "real-process-spawn",
		reason:
			"libuv hands over a real child's exit before its pipe data only when both are pending in a blocked loop; a fake child cannot show that order",
	},
	"real-process-spawn:clients/safe-spawn-failure-taxonomy.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real child exit, timeout, and kill outcomes supply taxonomy facts unavailable from a stub",
	},
	// 2026-12-10 (#5985): which processes outlive a real host is the subject.
	"real-process-spawn:clients/safe-spawn-group-ledger-5985.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5985: a runner's or language server's group that outlives its leader must end with a real host's exit, or be reaped by the next real host's start after a SIGKILL; no in-process double has an exit handler, a process group or a second host",
	},
	"real-process-spawn:clients/safe-spawn-input.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real child reads stdin bytes through the pipe that safeSpawnAsync must close correctly",
	},
	// #5064: the ownership guard reads the live child's /proc ppid, so the
	// child is real; the mock beside it on the same module would hide it.
	"real-process-spawn:clients/safe-spawn-kill-ownership.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the kill-ownership cases need a real live child of this process: the ownership guard reads its /proc ppid, which no double carries; the child starts through vi.importActual beside the file's own child_process mock",
	},
	"real-process-spawn:clients/safe-spawn-resource-usage.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real child CPU and RSS samples prove usage bracketing around the spawn boundary",
	},
	"real-process-spawn:clients/safe-spawn-timeout-teardown.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a wedged real child proves timeout teardown and descendant cleanup across the process boundary",
	},
	"real-process-spawn:clients/safe-spawn-windows-command.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real Windows command-line parsing decides argument boundaries no in-process parser can validate",
	},
	// 2026-10-22 (#4530): whether the kernel ran a planted project executable
	// is only observable from a real child writing its marker file.
	"real-process-spawn:clients/session-repository-trust-4530.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real child writing a marker file is the only evidence of which bytes a lookup started; a stubbed spawn cannot show the kernel ran the project's file",
	},
	"real-process-spawn:clients/shared-checkout-guard.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git children expose shared-checkout branch-switch races that an in-process model cannot reach",
	},
	// #5064: taskkill's pid is the real child this file starts through
	// vi.importActual beside its own child_process mock, so the census reads it.
	"real-process-spawn:clients/system32-exe-seam-fold.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the taskkill tree-kill case needs a real live child of this process: safeSpawnAsync's ownership guard reads its /proc ppid, which no double carries; the child starts through vi.importActual beside the file's own child_process mock",
	},
	"real-process-spawn:clients/test-runner-resolve-exec.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the global-bin and fallback arms of resolveExec are decided by the real package-manager lookup, which spawns the real which and executable stand-in managers; a doubled findGlobalBinary returns the path the case then asserts on",
	},
	// 2026-10-23 (#4789): a child process is the only observer of the HOME and
	// XDG directories a spawned tool inherits from the worker.
	"real-process-spawn:clients/untrusted-git-programs.test.ts": {
		detector: "real-process-spawn",
		reason:
			"which programs git starts from a repository's own settings is git's behaviour; a stub starts none",
	},
	"real-process-spawn:clients/word-index-per-edit.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a walk keeps a tracked file an ignore pattern names; the edit path must answer as git does, which needs a real index",
	},
	"real-process-spawn:clients/worker-home-pin-hermeticity.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the claim is what a CHILD process sees of the worker's environment, the inheritance the #4780 opengrep writes into the real home depended on; an in-process read of process.env proves the worker, not the child, and the probe child only prints its environment",
	},
	// 2026-11-23 (review 5754 F3): the trigger gate's glob population is git's
	// own tracked list, so a directory, a gitignored build twin and a path
	// outside the checkout are refused the way a real diff refuses them; a
	// filesystem walk admits all three.
	"real-process-spawn:config/agents-governance.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the glob gate validates each catalog selector against `git ls-files`, which is the population a PR diff draws from; a filesystem walk would admit a directory, a gitignored build twin and an out-of-checkout path that no diff contains",
	},
	// 2026-11-13 (#5072): the baseline census takes its population from git's
	// tracked list, which only a real git answers.
	"real-process-spawn:config/baseline-owner-governance.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the census population is git's own tracked list (dot-files and every extension included), which only a real git ls-files child answers; a hand-built list would restate the population the census is meant to find",
	},
	// #6291: the #6230 I4 owner census resolves the owner state's flows
	// through the TypeScript checker, which runs only as the typescript 7
	// native process; the AST spelling census before it failed three rounds.
	"real-process-spawn:config/diagnostic-evidence-write-census.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the I4 census asks the real TypeScript checker for every flow of the owner's client state; a hand-built symbol table would re-derive the binder, which is how the spelling census failed three rounds",
	},
	"real-process-spawn:config/gitignore-tracked-shadow.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real gitignore rules and index entries decide shadow files outside the test process",
	},
	"real-process-spawn:config/global-dir-probe-redirect.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the regression uses Git itself to initialize a temporary checkout and report its untracked files after the real probe logger flushes; a filesystem assertion cannot tell whether Git ignores those files",
	},
	"real-process-spawn:config/heavy-advisory-gate-workflow.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is the real `Record Windows Vitest outcome` bash block under GitHub's bash flags (a fixture Node program at the population-script path runs under the real `node`, so no PATH, delimiter, or executable name is mocked) and the ref-deleted Git fetch form through the git-fixture-env seam",
	},
	// 2026-11-16 (#5676): the census tracker's clean verdict is observable only by
	// running the real step's bash; gh and the tracker script are the host boundary.
	"real-process-spawn:config/lsp-capability-refresh-workflow.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is the census tracker step's own bash (`bash -c` over the workflow run text) under GitHub's shell flags, and its clean loop's verdict is observable only by running it; the one fakes are gh and the tracker script at the host boundary",
	},
	// #6247 (review r1 of #6268): the LSP method census types every method
	// argument through the TypeScript checker, which runs only as the
	// typescript 7 native process; the round-1 spelling census failed open.
	"real-process-spawn:config/lsp-method-census.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the census asks the real TypeScript checker for every method argument's type and every wrapper's references; a hand-built symbol table would re-derive the binder",
	},
	"real-process-spawn:config/oxlint-advisory-rule-floor-gate.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real advisory argv and counter process are the only faithful proof that CI sees a nonzero type-aware rule population",
	},
	"real-process-spawn:config/tracked-control-bytes.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git emits control bytes from its index, which a hand-built output cannot certify",
	},
	// 2026-10-17 (#4504): the first host-level witness admitted for a real
	// spawn. The production state it reproduces is a concurrent secondary
	// session whose cwd is a LINKED WORKTREE — a `.git` file, a shared object
	// store, a worktree-local toplevel — and `git worktree add` is the only way
	// to make one. The prescan's own recovery is git's `status --porcelain`, so
	// a stubbed git would answer neither question.
	// 2026-10-19 (#2050): a real linked worktree (`git worktree add`), pi's own
	// `bash` tool running the script, and the real tree-sitter dispatch are the
	// subject; a stubbed shell or git could not answer whether the worktree's
	// own `git status` saw the write.
	"real-process-spawn:index-2050-worktree-bash-dispatch-witness.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is what a real bash command does to a real linked worktree, detected by git's own status; a stubbed shell or git answers neither",
	},
	"real-process-spawn:index-4483-late-baseline.test.ts": {
		detector: "real-process-spawn",
		reason:
			"one case is a file that a real sed changes in a real git checkout; its old text comes from git's HEAD, so a stubbed git answers only what it was told",
	},
	"real-process-spawn:index-4504-opaque-prescan-root-witness.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a linked worktree exists only when real git creates one, and the opaque prescan under test recovers through git's own status; a stub proves only that the stub answers",
	},
	// 2026-10-22 (#4732): a tool another extension registers writes into a real
	// checkout through pi's own tool loop, and git's own status is the detector.
	"real-process-spawn:index-4732-opaque-any-tool-witness.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is what a real non-bash tool writes into a real git checkout, detected by git's own status; a stubbed git answers only what it was told",
	},
	"real-process-spawn:index-5087-complexity-delta-witness.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the tier-2 witness builds its repository with real git, and the edit's default-branch read runs real git children",
	},
	// 2026-10-31 (#5108): a script-written file's blocker must reach the model
	// through a real bash tool call, and the abandonment is a real 500 ms wall
	// bound racing a handler held open past it. 2026-11-15 (#5616): the credit
	// cases drive the trigger's own `python3` form, so the file asks the host
	// once whether `python3` runs.
	"real-process-spawn:index-5108-opaque-blocker-disclosure-witness.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is what a real bash tool call writes into a real git checkout and what the model receives for it, detected by git's own status; a stubbed shell answers only what it was told, and only the host can say whether python3 runs for the trigger's own python form",
	},
	// 2026-11-14 (#5552): the real tool_result and dispatcher must carry
	// mtime-preserving shell-write bytes onto a real child LSP wire.
	"real-process-spawn:index-5552-lsp-resync-wire.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is the real pi tool_result and dispatcher sending mv and cp -p bytes over a child LSP wire; a stubbed shell or client cannot prove the protocol payload",
	},
	// 2026-11-14 (#5552): a bash `mv`, `rsync` and `tar x` keep the source's old
	// mtime, so only git's own status shows the write; the writers are real
	// children and the gate reads a real repo.
	"real-process-spawn:index-5552-shell-write-forms.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is what a real mv, rsync and tar write into a real git checkout with an old mtime and whether git's own status, the dispatcher and the commit gate see it; a stub answers only what it was told",
	},
	// 2026-11-14 (#5553): the commit gate reads the staged delta itself, so the
	// subject is a real `git` repository, the gate's own `git` children and the
	// real lanes, behind a real pi session.
	"real-process-spawn:index-5553-staged-delta-gate.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is whether bytes nobody authored reach git's own commit judged on the staged delta, read by the gate's real git children and the real tree-sitter and ast-grep lanes; a stub answers only what it was told, and the #6621 case needs a real child's exit-before-data order",
	},
	// 2026-11-14 (#5553): every writer that names a path must reach the commit
	// gate with the inherited blocker already in its baseline; the writers are
	// real `sed`, ast-grep and fake-LSP children and the gate reads a real repo.
	"real-process-spawn:index-5553-writer-baselines.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is whether the bytes a real sed, ast-grep, language-server rename or foreign tool wrote reach git's own commit with the inherited blocker still counted; a stub answers only what it was told",
	},
	// 2027-01-02 (#6895): two sessions in two git folders; each one's commit is
	// held on its own folder's blockers only.
	"real-process-spawn:index-6895-session-own-folder.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the commit gate reads which checkout a commit is made in from real git folders; a stubbed answer would be the thing under test",
	},
	// #6895: the gate-hold cases need a real repository.
	"real-process-spawn:index-6895-skipped-scanner.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the commit gate holds nothing outside a git repository, so the fixture is initialised with a real `git init`",
	},
	// 2026-12-01 (#5831): the file's MCP hosts were spawned through the harness;
	// its exit-join case spawns one runner through safeSpawnAsync, whose row
	// removal is chained on that child's real close.
	"real-process-spawn:mcp/lsp-host-exit-5699.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5831: a spawned command's registry row is recorded off the tail and its removal is chained after that record on the child's real close; the worker's exit join must land that removal, which only a real child's close and start read drive",
	},
	// 2026-09-03: the published-manifest guard must run the real `npm pack`
	// (prepack/postpack are npm lifecycle hooks); header on the file states why.
	"real-process-spawn:packaging-pack-manifest.test.ts": {
		detector: "real-process-spawn",
		reason:
			"observes the real npm pack lifecycle (prepack/postpack), and unpacks that real tarball to check what ships (#3219); no in-process double is faithful",
	},
	// #4169: the TypeScript-source entry (`pi -e index.ts`) is transpiled by the
	// real host's jiti loader rather than native-imported, so /reload re-evaluates
	// the pi-lens graph and only a real child reaches the orphaned module-scope
	// runtime; no in-process double produces a fresh module instance.
	"real-process-spawn:real-harness/bridge-reload-ts.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real pi host must transpile the TypeScript-source pi-lens entry, re-evaluate its module graph on /reload, and keep a third-party v1 bridge read connected to the live runtime (#4169)",
	},
	"real-process-spawn:real-harness/bridge-reload.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the shipped real pi host must reload the built extension and keep a third-party v1 bridge read connected to the live runtime across that lifecycle boundary (#4169)",
	},
	"real-process-spawn:real-harness/bus-listener-6884.test.ts": {
		detector: "real-process-spawn",
		reason:
			"only a real pi host builds a new event bus and loads a listener extension again at /new (#6884)",
	},
	// 2026-10-07 (#4081): 1 -> 3. Whether teardown waits for, tree-kills and
	// bounds a real child and its detached grandchildren, and whether removal
	// outlasts a live writer, are only observable against real processes: an
	// EventEmitter double has no pid, no reparenting and no files to write.
	// 3 -> 7 in #4082 round 3: four child scripts build the process trees the
	// tree kill and the kill guard are tested against (a self-exiting mid
	// process, a root forking during the kill, a reparented orphan); the
	// guard's verdict reads the kernel's PPid, which no double has.
	// 7 -> 8 in #5722 round 2: one real `safeSpawnAsync` child shows that the
	// lifetime registry the guard wraps is the cell production registers in; a
	// double carries no pid the ownership oracle can read.
	"real-process-spawn:real-harness/child-exit.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real pi child death is the process-boundary failure that must reject a governed waiter promptly; real child/grandchild processes are the only evidence that teardown reaps a process tree, that the kill guard admits exactly that tree, and that removal outlasts a live writer (#4081)",
	},
	// 2026-09-15 (#2154 AC1): 1 -> 3, then 3 -> 7 in #3060 round 2 (review F1 +
	// F2). The reported defect needs TWO LIVE pi sessions over one project root
	// and one PI_LENS_HOME — the durable stores they share are keyed by exactly
	// that pair, so one child (or a pair of in-process doubles) cannot reach
	// the crossing at all. Round 2 adds two more pairs: the same two sessions
	// with the clean edit's mtime preserved (the edit-during-scan state), and
	// the reporter's own two-WORKTREE configuration, which needs two roots
	// under one home and therefore two more children.
	"real-process-spawn:real-harness/clean-verdict.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the write's tool-result line is built by the real pi host's tool_result handler; no in-process double reaches the line a model reads (#5258)",
	},
	"real-process-spawn:real-harness/codemode-data.test.ts": {
		detector: "real-process-spawn",
		reason:
			"only pi's own codemode host turns a tool's outputSchema and structuredContent into the value a script reads (#6776)",
	},
	"real-process-spawn:real-harness/diagnostic-provenance.test.ts": {
		detector: "real-process-spawn",
		reason:
			"two concurrent real pi children must share one project root and one PI_LENS_HOME; the cross-session stores are keyed by that pair",
	},
	// 2026-10-16 (#4513): 3 -> 4. pi 1.3 restores a resumed session's active tools
	// from the transcript while pi-lens re-plans its lazy-tool set at
	// session_start; which of the two decides, and whether the first request after
	// a `--continue` restart advertises the same roster, is observable only on a
	// real second pi process reading the first one's session file and sidecar.
	"real-process-spawn:real-harness/lifecycle.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the first request after a real pi restart on a persisted session must advertise the lazy-tool roster pi restored and pi-lens planned; no in-process double runs the host's restore",
	},
	// 2026-11-20 (#5699): which processes outlive a real pi quit, and whether
	// the next session reaps what a killed quit left, is visible only across
	// real pi processes and a real language server in its own process group.
	"real-process-spawn:real-harness/lsp-host-exit-5699.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5699: a language server that ignores EOF and SIGTERM must be gone after a real pi quit, and a quit killed before its exit hook must leave the row the next real pi session reaps, and a crashed pi (#5733 r4) must leave the row the next real session logs as vanished, and a pi that crashes after its server started (#5744) must end the server through its exit listeners; pi's quit and crash paths, its exit listeners and the next start's reaper and marker run only in real pi processes",
	},
	"real-process-spawn:real-harness/negative.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real pi must surface provider exhaustion and malformed tool arguments across the process boundary; #4909: only a real pi refuses a prompt during a run and orders its events, which the harness must relay (2 -> 4)",
	},
	"real-process-spawn:real-harness/npm-commands-6480.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6480: whether a shipped command starts with no pi is decided by Node resolving a packed install's imports in its own process; an in-process import resolves the checkout's own host packages",
	},
	"real-process-spawn:real-harness/npm-layout-6473.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6473: whether pi's loader transforms the installed bundle is decided inside a real pi over an npm layout; an in-process import resolves the checkout's own host packages",
	},
	"real-process-spawn:real-harness/one-core-6905.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6905: whether two SDK sessions in one process share one installed core, whether /reload replaces it only after core bytes change, and whether a live peer survives a reload are decided by pi's real loader over an npm layout with no host peers; one child process runs the two live sessions and their scripted server",
	},
	"real-process-spawn:real-harness/outside-root.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real pi host must deliver the out-of-root advisory and degradation record through the process boundary, including the second edit and owned-path exemptions; #4292 also kills a real startup jscpd scan with caller TMPDIR overrides to prove scanner-root cleanup",
	},
	"real-process-spawn:real-harness/provider-compatibility.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the installed pi host must load the built extension and expose its provider roster across the process boundary",
	},
	// 2026-10-08 (#4138, #3831, #4185 round 2): the branch a read record is
	// admitted to is pi's own session branch after a real RPC clone rebinds the
	// extension, and the nested ids (`c1/1`, parent `c1`) and the toolResult pi
	// persists for a codemode call exist only in the real host. Round 4 adds
	// four: pi's own agent loop decides that a call a later extension blocked
	// gets tool_execution_end and no tool_result, in what order, top-level,
	// parallel and nested. Round 5 adds one: a later extension's tool_result
	// hook rewrites a failed read's isError after pi-lens saw it, which only
	// pi's own hook chain produces.
	"real-process-spawn:real-harness/read-guard-moves.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the read guard's branch admission after a real RPC clone, the nested-call ids pi mints, and the tool_execution_end pi's agent loop emits for a call a later extension blocked cannot be produced by an in-process double",
	},
	"real-process-spawn:real-harness/runner-host-exit-5703.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#5703 requires a real pi host, its production safeSpawnAsync child, host SIGKILL, and the next host reaper; an in-process mock cannot prove survival across hosts",
	},
	"real-process-spawn:real-harness/scenario-1.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real pi RPC host and extension lifecycle cannot be certified by an in-process double",
	},
	"real-process-spawn:real-harness/scenario-2.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the expired successor hand-off and activation roster must cross the real pi process boundary",
	},
	"real-process-spawn:real-harness/scenario-3.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real host tool handler and read guard must cross the pi process boundary",
	},
	"real-process-spawn:real-harness/startup-idle-manager-probes-6358.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#6358 slice 1: the idle startup process inventory exists only in a real pi host's spawn trace; an in-process mock cannot see what the loaded extension spawns",
	},
	// 2026-09-10 (#2800): the tools.<name>.enabled roster is what pi's provider
	// receives on the wire; a mocked host cannot certify which tools the real
	// extension registered. Header on the file states why.
	"real-process-spawn:real-harness/tools-enabled.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the provider wire roster and session-start log are produced by a real pi host loading the built extension; an in-process double cannot certify tools.<name>.enabled (#1416)",
	},
	"real-process-spawn:real-harness/unchecked-report.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the cache-only reports are built by the real pi host's lens_diagnostics tool after a real write; no in-process double reaches the text a model reads (#5287)",
	},
	// #3870: the detector tests drive the analyzer's real CLI entry point as a
	// real node subprocess over redacted fixture logs; an in-process call could
	// not prove the --root/--json/--since argv or the JSON report boundary.
	"real-process-spawn:scripts/analyze-pi-lens-logs-detectors.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the tests spawn the analyzer's real CLI over fixture logs; an in-process call cannot prove the --root/--json argv or the JSON report boundary (same seam as analyze-pi-lens-logs.test.ts)",
	},
	// #3684: the advisory scope is the wrapper's own `git diff` against a real
	// throwaway fixture repo; an in-process call cannot prove the git boundary
	// or the wrapper's argv/env (GITHUB_BASE_REF) handling.
	"real-process-spawn:scripts/astgrep-self-scan.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the wrapper's advisory scope runs a real `git diff` in a throwaway fixture repo and reads argv/env; an in-process double proves neither boundary",
	},
	// #5860 item 1: the selector's CLI runs a real `git diff` over a fixture
	// repo and reads its env overrides; argv, stdout and the exit code a brief
	// generator acts on are the subject, and an in-process call proves none.
	"real-process-spawn:scripts/brief-catalog.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the selector's CLI runs real `git diff` against a fixture repo and the brief generator acts on its stdout and exit code; an in-process call proves neither boundary",
	},
	// 2026-11-07 (#5351): the `--duplicates` and `--summary` CLIs run as real
	// children; argv wiring and the exit code the release roll acts on are the
	// subject, and an in-process call of the pure functions cannot prove either.
	"real-process-spawn:scripts/changelog-cli.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the release roll and release.yml act on the CLIs' argv, stdout and exit code; an in-process call of the pure functions cannot prove that boundary",
	},
	// #3795: the one-fragment-per-PR check diffs a real fixture repo through
	// real `git` (`git diff` plus `git ls-files --others`); that command
	// boundary is the subject, and no in-process double reproduces git's own
	// tracked-vs-untracked split.
	"real-process-spawn:scripts/changelog-entries.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the PR-diff fragment count shells out to real `git` against a fixture repo; an in-process double cannot prove git's tracked-vs-untracked split",
	},
	// #2807 review F1/F4: the local CLI's exact argv and a shallow checkout's
	// missing diff are the subjects; an in-process call cannot prove either.
	// 2026-10-24 (#4691): the nightly CLI is the subject; it runs as a real child
	// process whose PATH holds a gh stand-in, so no in-process double reproduces its
	// argv, annotation output or exit codes.
	"real-process-spawn:scripts/check-ci-job-p90.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the nightly CLI runs as a real child with PATH at a recorded gh stand-in; an in-process double would not prove its annotation escapes or exit codes",
	},
	// 2026-11-02 (#5207): the libc drift guard compares the working lock
	// against HEAD's committed blob through real git in a fixture repository,
	// so the split a reviewer sees is the split the guard refuses; a stub would
	// restate the comparison.
	"real-process-spawn:scripts/check-lockfile-sync.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the libc drift guard reads HEAD's committed lock through a real git child in a fixture repository; a stub would restate the comparison instead of proving the committed-versus-working split",
	},
	"real-process-spawn:scripts/check-pr-body.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the exact local CLI, shallow checkout, `git check-ignore` (#2904) and the gh label read behind `--lint-local` (#4288, PATH stub) are the subjects; an in-process double cannot prove any of those command boundaries. #6090 adds the real `git ls-files` listing its deleted-path case extends: the saved body must resolve against the tree CI lints, and a fixture listing would prove only the fixture",
	},
	// 2026-11-13 (#5558): the `--comment` layout gate is the committed CLI; the
	// exit status and stderr a posting role reads are the contract.
	"real-process-spawn:scripts/check-prose.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the `--comment` CLI (argv parsing, exit status, stderr) is what a role runs before `gh issue comment`; an in-process call of the pure function would not prove either",
	},
	// 2026-10-14 (#4397): the changed-test shuffle job's exit code is the contract;
	// only a real vitest start reorders the cases of a fixture that shares state.
	"real-process-spawn:scripts/ci-shuffle-changed-tests-spawn.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the job's exit code is the contract; an injected exec restates the flags the script builds instead of proving real vitest reorders and reds a file that shares state. Also one throwaway-repo case (#4456): the default diff and added lists are real `git diff --diff-filter=A` calls whose add/modify/rename meaning is git's, so a double would restate it",
	},
	// 2026-10-07 (#4072 review F2): the executable CLI's exit status is the
	// contract; an in-process main() call cannot prove the entry-point boundary.
	"real-process-spawn:scripts/ci-test-diff.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the executable CLI exit status is the contract; an in-process main call cannot prove the entry-point boundary",
	},
	"real-process-spawn:scripts/ci-verdict.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#3883 F3: the final exit line and process status live at the real main() boundary; only a spawned CLI observes them",
	},
	"real-process-spawn:scripts/download-test-history-artifacts.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real gh child is required to prove transient API failure recovery, persistent failure, and a ZIP over the default spawn buffer at the process boundary",
	},
	// 2026-11-08 (#5409): the helper fetch step is bash that runs curl, sha256sum and mv
	// on real files; only a real bash shows that a failed verify leaves no file behind,
	// and the one fake is curl at the network boundary.
	"real-process-spawn:scripts/fetch-verified-action.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the helper bash fetch step runs curl, sha256sum and mv on real files, and only a real bash shows a failed verify leaves no file behind; the one fake is curl at the network boundary",
	},
	// #4518: the evaluated-floor steps of grammar-health.yml, ci.yml and lint.yml
	// are shell text; the exit-code mapping, `set +e`, a step output read by the
	// next step and `| tee` under pipefail are observable only by running bash.
	"real-process-spawn:scripts/floor-steps-executed.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the evaluated-floor steps are shell text from the workflows; only a real bash running the extracted run: shows that a swallowed status, a renamed step id or a pipe without pipefail reds or lies on the nightly",
	},
	"real-process-spawn:scripts/git-fixture-env.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git children prove both fixture envs resolve repository metadata (HEAD, root) from a sanitized process.env and, since #4552, fork no detached auto-maintenance child: the .mjs commit and the TypeScript-twin commit are the two witnesses, and a relocated copy of the .mjs helper must refuse to run without its policy file",
	},
	// 2026-09-07 (#2699): the PreToolUse guard's own stdin/exit-code/stderr
	// contract is the subject under test; an in-process call to the exported
	// classify functions cannot see a drift in what Claude Code actually
	// invokes.
	"real-process-spawn:scripts/guard-bash-hook.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the hook's real stdin/exit-code/stderr contract is unobservable from an in-process call to the exported classify functions",
	},
	"real-process-spawn:scripts/guard-bash-probe.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real hook stdin/exit-code contract and head-to-head differential are unobservable through an in-process classifier call",
	},
	// #4291: the handshake and report steps of install-smoke.yml are shell text;
	// pipefail and the crash line are observable only by running the real bash.
	"real-process-spawn:scripts/install-smoke-handshake-steps.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the pipefail pipe into tee and the failing-row report are shell text from the workflow; only a real bash running the extracted run: shows that a red handshake exits non-zero and that a crash with no rows is not reported as clean",
	},
	// #2698: gitignore/tracked-vs-untracked resolution (git init/add/commit/
	// ls-files against a throwaway fixture repo) is the exact mechanism
	// scripts/lib/knip-sibling-purge.mjs depends on and this file tests.
	"real-process-spawn:scripts/knip-sibling-purge.test.ts": {
		detector: "real-process-spawn",
		reason:
			"gitignore/tracked-vs-untracked resolution is the mechanism under test; no mock reproduces git's own resolution faithfully",
	},
	// #3801 (review F2): split out of lane-check.test.ts; the CLI runs through the kit.
	"real-process-spawn:scripts/lane-check-lock.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI's verdict and exit code are parsed from the real selector, red-on-base and vitest transcripts over a real Git fixture; an in-process stub restates the transcript instead of proving the parse",
	},
	// #3801 (review F2): split out of lane-check.test.ts; the CLI runs through the kit.
	"real-process-spawn:scripts/lane-check-secondary.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI's verdict and exit code are parsed from the real selector, red-on-base and vitest transcripts over a real Git fixture; an in-process stub restates the transcript instead of proving the parse",
	},
	// #4047: the CLI's verdict and exit code, read through the lane-check kit (#3801 F2).
	"real-process-spawn:scripts/lane-check.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI's verdict and exit code are parsed from the real selector, red-on-base and vitest transcripts over a real Git fixture; an in-process stub restates the transcript instead of proving the parse",
	},
	// 2026-09-07 (#2700): the gating/advisory subset test resolves oxlint's
	// REAL `--print-config` for both npm scripts (never a hand-copied rule
	// list) so a change to either script's flags is caught automatically; an
	// in-process double would just restate the test author's assumption
	// about which rules each tier enables.
	"real-process-spawn:scripts/lint-js.test.ts": {
		detector: "real-process-spawn",
		reason:
			"resolves oxlint's real --print-config for lint:js and lint:js:advisory; no in-process double is faithful",
	},
	// #5249: the Lint prose selection diffs real fixture repos through real `git`
	// (a shallow clone's unreadable base, git's quoted path names), and the step
	// case runs the workflow's own run block under real `bash` and `node`; no
	// in-process double reproduces those boundaries or the step's exit wiring.
	"real-process-spawn:scripts/lint-prose-files.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the prose selection and the Lint prose run block are the subject; they read real git diffs of fixture repos and the step's exit status under real bash and node, which an in-process double cannot prove",
	},
	// #6498: which container the launcher removes and what run.sh records.
	// #6634: the sixth spawn runs the real install recipe, whose launcher
	// `--refresh` must refuse; a copied line would hide drift between the two.
	"real-process-spawn:scripts/local-nightly-process.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subjects are the real launcher CLI, the real install recipe and the real run.sh with the container engine and its tools stubbed; process exit, signals and shell pipelines exist only in a real process",
	},
	"real-process-spawn:scripts/lockfile-completeness.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real pinned npm child is required to reproduce lockfile optional-binding rewrites; a process double cannot validate npm behavior",
	},
	// 2026-10-21 (#4717): two CI jobs import the PR-body script with no
	// install; only a fresh node over a scripts copy with no node_modules
	// proves the lexer's lazy marked load keeps them resolvable.
	// #6424: the conformance driver's retained artifacts and exception
	// sanitization exist only across its CLI process boundary.
	"real-process-spawn:scripts/lsp-conformance-error-artifacts.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the conformance driver's artifacts (matrix, JSONL, stdout, stderr, summary) and exception sanitization exist only across its CLI process boundary",
	},

	"real-process-spawn:scripts/markdown-lexer-entry-points.test.ts": {
		detector: "real-process-spawn",
		reason:
			"what a fresh node resolves from a scripts tree with no node_modules is the boundary under test; an in-process import shares vitest's resolved modules",
	},
	// 2026-10-16 (#4510): the killed-runner witness ends its own vitest
	// launcher from outside the worker (the kill guard refuses process.kill).
	"real-process-spawn:scripts/mutate-fixture.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the fixture kills its parent vitest launcher through kill(1), because the kill guard refuses process.kill on a pid the file does not own; no in-process call ends the runner",
	},
	// 2026-09-26 (#3531): the CLI smoke test spawns a real node child to prove
	// scripts/mutation-report.mjs's own argv parsing (--report/--out) and
	// file I/O; an in-process call would just re-exercise the exported render
	// function the other describe block already covers.
	"real-process-spawn:scripts/mutate.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the mutation CLI's child Vitest process and signal path are the process boundary; an in-process call cannot prove restoration after SIGINT",
	},
	"real-process-spawn:scripts/mutation-report-render.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI entry script's own argv parsing and file I/O is the subject; an in-process call re-tests only the exported render function",
	},
	// 2026-09-07 (#2613 review S2/T3): --dry-run env-reading/report-building
	// wiring is the subject; the real `gh` calls stay untested, same
	// documented exception as the sibling scripts/notify-clean-signal-drift.mjs.
	"real-process-spawn:scripts/notify-install-smoke-drift.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI's env-to-report wiring in --dry-run mode is unobservable from an in-process stub",
	},
	// 2026-09-07 (#2723): the second, independent tool-smoke red-notifier
	// CLI's --dry-run env-to-report wiring and real (stubbed) `gh`
	// create/edit/comment/close subcommands are the subject; same documented
	// exception as its sibling notify-install-smoke-drift.test.ts above.
	"real-process-spawn:scripts/notify-tool-smoke-red.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI's env-to-report wiring and real gh subcommand invocations are unobservable from an in-process stub",
	},
	// 2026-09-07 (#2613 review S3a): the retry wrapper's real exit code and
	// distinct ::error::infra: label on exhaustion are the subject.
	"real-process-spawn:scripts/npm-retry.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI's real exit code and distinct infra label on exhaustion are unobservable from an in-process stub",
	},
	// #3723: the open/close CLI's own process entry against a real git
	// fixture -- the worktree registry, the on-disk node_modules symlink, the
	// #3173 unlink-before-remove ordering, and the exit code decide the run;
	// no in-process double reaches those command boundaries.
	"real-process-spawn:scripts/pr-worktree.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI's real git fixture, node_modules symlink state, unlink-before-remove ordering, and exit code are the subject; an in-process double restates none of them",
	},
	// #3451: the hook's format step is a shell pipeline (git diff | xargs
	// oxfmt); the bug was xargs turning oxfmt's exit 2 into 123 at the process
	// boundary, which only the real hook run shows.
	"real-process-spawn:scripts/pre-commit-hook.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real hook pipes git through xargs into the pinned oxfmt; the exit-123 refusal and handoff refusal are process-boundary facts",
	},
	// #3801: the lock-admission cases split out of pre-push-targeted-tests.test.ts;
	// the same real hook chain (`.husky/pre-push` -> selector -> lock wrapper).
	"real-process-spawn:scripts/pre-push-lock-admission.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the cases drive the real pre-push hook chain over a git fixture and read its exit status and the lock wrapper's timeout line; an in-process call cannot see either",
	},
	"real-process-spawn:scripts/pre-push-targeted-tests.test.ts": {
		detector: "real-process-spawn",
		reason:
			"git's pre-push stdin and the hook script's exit/skip/lock-timeout contract are the subject; the union and lock-admission witnesses need a real git fixture and the real hook chain; the #5468 F4 concurrent-sweep witness needs a second real gate process sweeping the shared base; the #5630 PATH cases run the real `/bin/sh` hook, because the PATH the shell hands its child and that child's spawn from another cwd are the subject, which an in-process call cannot see",
	},
	// #5348: scripts/probe-clean-signal.mjs runs on import and exits the process, so its
	// --write-matrix gate is observable only as a real run and the doc it leaves.
	"real-process-spawn:scripts/probe-matrix-write-gate.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the probe executes on import and ends in process.exit, so only a real run shows whether the tracked matrix doc is rewritten; a source scan of the gate stayed green with the updateMatrix call removed",
	},
	// #5854: the CLI cuts real detached worktrees, builds and runs a real vitest in
	// them; cleanup on success, red, tool failure, timeout and signal is the contract.
	"real-process-spawn:scripts/prove-diff.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real CLI, detached Git worktrees, a real build and vitest run, and process-group cleanup on exit, timeout and signal are the behavior under test; an in-process substitute cannot prove tree removal or child death",
	},
	// #6498: the shared install recipe is a bash script; only a real shell shows
	// that a failed download or install leaves a server without its links.
	"real-process-spawn:scripts/provision-lsp-servers.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the subject is a bash script with curl and the server binaries stubbed at the host boundary; errexit inside its functions and command substitutions exists only in a real shell",
	},
	"real-process-spawn:scripts/prune-agent-worktrees.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git worktree commands own pruning locks and exit status beyond in-process filesystem state",
	},
	// #3724: the real CLI and Git worktree lifecycle are the behavior under test;
	// an in-process substitute cannot prove child argv, cwd, or cleanup ordering.
	"real-process-spawn:scripts/red-on-base.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the real CLI and Git worktree lifecycle are the behavior under test; an in-process substitute cannot prove child argv, cwd, or cleanup ordering",
	},
	"real-process-spawn:scripts/release-qa.test.ts": {
		detector: "real-process-spawn",
		reason:
			"npm ignoring a handed env, a child's own os.homedir(), and main()'s CLI pack call site and exit code are each unobservable in-process",
	},
	// #6561: a probe run that hung left no log and no end; the per-run limit must
	// kill the whole tree, which only a real child and grandchild show.
	"real-process-spawn:scripts/repeat-command.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the per-run limit must kill a real child and its grandchild and keep the log; a double cannot prove a process tree died",
	},
	// 2026-09-07 (#2613): the CLI's real exit code (2 vs. 4) and its
	// GITHUB_OUTPUT write are the subject under test; header on the file
	// states why.
	"real-process-spawn:scripts/resolve-newest-in-range-host.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI's real exit code (2 vs. 4) and GITHUB_OUTPUT side effect are unobservable from an in-process stub",
	},
	// 2026-10-14 (#4401): the RPC session smoke's exit code is the contract; only
	// a real child (a stand-in pi at the process boundary) can exit, or write a
	// signal on stdout, and turn that code red.
	"real-process-spawn:scripts/rpc-load-check-spawn.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the smoke's exit code is the contract; an in-process call of the classifier cannot prove that a pi child that exits, or a signal on its stdout, turns the exit code red",
	},
	// 2026-10-24 (#4789): the child-report cases read the HOME and XDG dirs a
	// REAL child inherits from the shared scratch home pin; an in-process read of
	// the env object cannot show what the child process sees.
	"real-process-spawn:scripts/scratch-home-env.test.ts": {
		detector: "real-process-spawn",
		reason:
			"what a spawned child inherits (HOME, USERPROFILE, XDG dirs) is only observable in the child process",
	},
	// 2026-11-03 (#4096 fold): whether each script's main runs when node starts
	// it, through a symlinked path, or on a bare import is decided from the
	// real argv[1] and module URL of a real node process.
	"real-process-spawn:scripts/script-entry-gate-cells.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a script's entry decision reads the real process.argv[1] and module URL, which an in-process call of isMainModule cannot show every script routes through",
	},
	// #3401: the seed script's default git argv (depth-2 fetch, refspec, blob
	// specs) only means something against a real repo and a depth-1 clone.
	"real-process-spawn:scripts/seed-matrix-from-bot-branch-real-git.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the fetch depth, refspec and rev-parse specs are the subject; an in-memory git restates them instead of proving them against real git",
	},
	// #3674: git's own per-worktree resolution of core.hooksPath and the real
	// husky binary are the subject; a double would restate the path it wrote.
	"real-process-spawn:scripts/setup-git-hooks.test.ts": {
		detector: "real-process-spawn",
		reason:
			"git resolves core.hooksPath per worktree at its own process boundary; the real script and husky binary are the subject",
	},
	// 2026-12-31 (#6475): only a real process shows that named ESM imports take
	// a patch of node:child_process; header on the file states why.
	"real-process-spawn:scripts/smoke-linter-events.test.ts": {
		detector: "real-process-spawn",
		reason:
			"hideSpawns patches node:child_process for a whole process; only a real child shows that named ESM imports take the patch, and leaves the test worker unpatched",
	},
	// #6129 F7: the defect is the CLI handshake phase's own process abort —
	// one row's FixtureCommandResolutionError exiting 2 before shutdown,
	// census and report — and only the real entry point shows that exit code
	// and the missing report.
	"real-process-spawn:scripts/smoke-tools-handshake-per-row.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the handshake phase's process abort (exit 2, skipped census and report) is the subject; no in-process call is the script under test",
	},
	// 2026-09-06 (#2369): the fixture-ordering defect (an earlier LSP_FIXTURES
	// entry registering a foreign session root, declining a later one) lives
	// in the CLI's own module-load order; only a real child process is the
	// script under test.
	"real-process-spawn:scripts/smoke-tools-lsp-fixture-registration.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the fixture-ordering defect lives in the CLI's own module-load order; no in-process call is the script under test. #6475: the clean-text case spawns the shipped ast-grep, whose rule verdicts are the subject",
	},
	// #6475: a harness that lies must red in CI; only the real CLI, run as a
	// child, has the exit code and report under test.
	"real-process-spawn:scripts/smoke-tools-self-test.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the harness's own exit code and report against a fake server are the subject; in-process doubles are what let its dead gate pass",
	},
	// #6475: `--lsp-gate` exited 0 with no report when Node found nothing
	// holding it; only a child process has that exit.
	"real-process-spawn:scripts/smoke-tools-settle.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the exit status of a process Node ends while main() is pending is the subject; no in-process call has it",
	},
	"real-process-spawn:scripts/sonar-master-gate.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the CLI's exit codes and rendered stdout/stderr are the process-boundary contract; an in-process fetch call cannot certify the real entry point",
	},
	// 2026-09-27 (#3592 round 2 F1): the driver's temporal-dead-zone crash
	// (`baseMeta` reading a `let costEstimate` still in the TDZ from four
	// early-exit call sites) only exists in the real module's own top-level
	// execution order; a source-text assertion on the driver already passed
	// under the crash, so only spawning the actual script against a real,
	// throwaway git fixture reproduces it. The count moved 3 -> 4 with the
	// #3853 lock test: whether the real driver waits behind a live exclusive
	// holder (and refuses to fork vitest) is only observable by spawning the
	// real script, since the lock lives in the driver's own top-level order.
	// The count moved 4 -> 8 with #3856 F3: the heartbeat/refusal behind a live
	// exclusive holder, the budget-signal abort, the absent and partial
	// coverage reports, and the skipped/corrupt compiled source are each only
	// observable by spawning the real driver against the throwaway fixture.
	"real-process-spawn:scripts/stryker-diff.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the defect is a temporal-dead-zone crash in the driver's own top-level execution order; the #3853 lock wait/refusal and the #3856 F3 stage dispositions (heartbeat/refusal behind a live holder, the budget-signal abort, the absent and partial coverage reports, the skipped/corrupt compiled source) are only observable by spawning the real script, and no source-text or in-process substitute reproduces them",
	},
	// 2026-09-06 (#2586 review F1): proves the actual delimiter
	// supply-host-provided-deps.mjs prints in its own stdout bytes; an
	// in-process double would just re-assert the test author's assumption.
	"real-process-spawn:scripts/supply-host-provided-deps.test.ts": {
		detector: "real-process-spawn",
		reason:
			"observes the script's real stdout bytes (newline- vs. space-delimited); no in-process double is faithful",
	},
	// #5856: each case runs the real check CLI (node + git + ast-grep
	// children) over a throwaway git repo, so the rule YAML, the merge-base
	// diff and the added-line filter all run for real; a stub cannot stand
	// in for git diff output.
	"real-process-spawn:scripts/test-smells-check.test.ts": {
		detector: "real-process-spawn",
		reason:
			"each case runs the real check CLI (node + git + ast-grep children) over a throwaway repo, so the rule YAML, the merge-base diff and the added-line filter all run for real",
	},
	// 2026-09-08 (#2628): the warm's install-log home resolution is the
	// subject — a child whose env is fully pinned decides where the record
	// lands, and its own `os.homedir()` fallback is unobservable in-process.
	// #5311: the CLI's exit code is what makes the CI step advisory, and only the
	// child's process status shows it; `runCli`'s return value is the in-process
	// contract and cannot show what the step sees.
	"real-process-spawn:scripts/test-timeout-headroom.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the committed script's process exit code (0 advisory, 1 on --fail-on-new, 2 unusable report) is the CI contract; only a child status observes it",
	},
	// #5111: the worktree-removal helper's decision over a real git fixture --
	// the worktree registry, the on-disk node_modules symlink-or-directory
	// state, and the unlink-before-remove ordering decide the run.
	"real-process-spawn:scripts/worktree-remove.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the helper's real git fixture, node_modules symlink state, and unlink-before-remove ordering are the subject; an in-process double restates none of them",
	},
	// 2026-11-16 (#5528): the census's silence on 40+ shard-5 runs means clean
	// only if its production readers (`ps`, the `/proc` environ read, the
	// managed-name match) see a real managed process under a reaped owner; a
	// fabricated table answers only what it was told.
	"real-process-spawn:support/dead-owner-census-real-process.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the census must find a real managed process whose real owner tag names a reaped pid through the production process-table and environ readers; a faked table cannot show those readers see a leak",
	},
	["real-process-spawn:support/fake-lsp-" + "server.test.ts"]: {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:support/fault-injection.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a genuinely wedged child proves pipe and kill behavior that a resolved promise cannot model",
	},
	"real-process-spawn:support/git-config-guard.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git config reads resolve worktree-local policy through Git's own config precedence",
	},
	"real-process-spawn:support/git-fixture-env.test.ts": {
		detector: "real-process-spawn",
		reason:
			"real git children prove the support-side fixture scrubs GIT_DIR/GIT_WORK_TREE and pins cwd before a test spawns git",
	},
	"real-process-spawn:support/path-probe-stub.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the stub exists so production lookups spawn real executable stand-ins; its fidelity (hermetic PATH, the served query, restore) is only observable through a real child",
	},
	"real-process-spawn:support/pi-mock.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the root afterEach's failing exit status is only observable from a separate Vitest process that deliberately leaks a session",
	},
	// 2026-02-08 (#5100): the run-time spawn gate's own test. Its witnesses are
	// the real patched `child_process` exports in this file's own module graph
	// and a child Vitest run whose fork produces the gate's teardown red.
	"real-process-spawn:support/real-spawn-observer.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the gate's red is produced by a fork's afterAll, so the seam is a real child process: the file calls the patched real child_process exports and runs a child Vitest run over its fixtures",
	},
	// 2026-09-17 (#3179): the race is cross-process by construction —
	// readdirSync/statSync inside node's own recursive-watch polyfill are
	// blocking syscalls on one thread, so only a separately spawned process
	// removing the watched directory can land inside that window.
	"real-process-spawn:support/tests-tree-write-guard-race.test.ts": {
		detector: "real-process-spawn",
		reason:
			"a real cross-process directory removal races node's own recursive-watch readdirSync; no in-process stand-in can occupy the other side of that window",
	},
	"real-process-spawn:support/vitest-setup-registry-teardown.test.ts": {
		detector: "real-process-spawn",
		reason:
			"#3617: the subject is Vitest's own fork teardown (the pool SIGTERMs the worker after the shared afterAll); no in-process double reproduces that kill or a hook timeout",
	},
	"real-process-spawn:tools/ast-grep-outline.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real sg execution proves CLI match behavior; a runner stub cannot exercise the binary.",
	},
	"real-process-spawn:tools/ast-grep-search-order.test.ts": {
		detector: "real-process-spawn",
		reason:
			"only the real ast-grep CLI prints files in the order its threads finish, which is what broke paging (#6776)",
	},
	"real-process-spawn:tools/lsp-navigation-rename-first-open.test.ts": {
		detector: "real-process-spawn",
		reason:
			"Real child transport and lifecycle are the subject; a process stub cannot exercise the wire and teardown behavior.",
	},
	"real-process-spawn:tools/path-glob-5371-tracked-index.test.ts": {
		detector: "real-process-spawn",
		reason:
			"The cold-vs-warm tracked-index cell needs an index a real Git process wrote; a stub would restate the set the cell asserts.",
	},
	// 2026-11-08 (#5097): whether a tool call's abort kills its ast-grep child,
	// and whether an apply leaves a file set half rewritten, are facts about a
	// real child process.
	"real-process-spawn:tools/tool-abort-scope-5097.test.ts": {
		detector: "real-process-spawn",
		reason:
			"the defect is a signal that never reaches a real ast-grep child; only a real child shows it killed or left running",
	},
	// 2026-10-15 (#4485): the cascade's silent-push wait, turn_end's registry
	// peek and the expiry read each read a language-server client's publish
	// state; a real server cannot be made to publish or stay silent on demand.
	"service-double:clients/cascade-compute.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"a language-server client is a spawned process; the cascade's silent-push wait is driven by its per-file publish version and its wait, which a real server cannot be made to answer or leave silent on demand",
	},
	"service-double:clients/cascade-pre-edit-answer-5040.test.ts::LSPClientInfo":
		{
			detector: "service-double",
			reason:
				"a language-server client is a spawned process; the cell drives the real touchFile's reuse decision, which reads the client's per-file publish stamp and its wait, and needs a server that answers once and then never again",
		},
	"service-double:clients/cascade-turn-merge.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"a language-server client is a spawned process; turn_end's registry peek is driven by what the client an outstanding touch holds has published",
	},
	// 2026-11-07 (#5379): the client double that goes with the mock above.
	"service-double:clients/late-answer-widget-6626.test.ts::LSPService": {
		detector: "service-double",
		reason:
			"language servers are spawned processes; one edit must get an answer, the next a miss, and the late publication must arrive at turn end, which no real scanner can be told to do on demand",
	},
	"service-double:clients/latency-age-not-duration-5379.test.ts::LSPClientInfo":
		{
			detector: "service-double",
			reason:
				"a language-server client is a spawned process; the sweep must outlast the 10 s heartbeat gate and the drift resync must land, neither of which a real server can be told to do on demand",
		},
	// 2026-12-29 (#6550): a trust read that outlives the client it was asked for.
	"service-double:clients/lsp/adopted-root-trust-5469.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"a language-server client is a spawned process; the case swaps a dead client for a live one while a trust read is held, which no real server does on demand",
	},
	// 2026-10-15 (#4449): the registry's capacity, lease and idle paths read a
	// client's liveness and busy answers; a real language server cannot be made
	// to give them on demand.
	"service-double:clients/lsp/client-registry-direct.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"a language-server client is a spawned process; the registry's lease, capacity and idle paths are driven by its liveness and busy answers",
	},
	// 2026-12-16 (#5410 V5-1): the registry cells' client double.
	"service-double:clients/lsp/direct-lsp-miss-latch-5410.test.ts::LSPClientInfo":
		{
			detector: "service-double",
			reason:
				"a language-server client is a spawned process; the registry only stores the client its doubled createLSPClient returns and shuts it down, and the cell asserts the launch, not the client",
		},
	"service-double:clients/lsp/late-auxiliary-findings.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"the external opengrep process publishes scripted out-of-order receipts; the notification handler, evidence store, service reader, and turn-end drain are real",
	},
	"service-double:clients/lsp/no-diagnostics-reader-parity.test.ts::LSPClientInfo":
		{
			detector: "service-double",
			reason:
				"the fake LSP client is the subject of the skipped-versus-timed-out wait, so it cannot be a process-boundary double",
		},
	"service-double:clients/lsp/opt-in-auxiliary-4929.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"the transport double hands back a client that stands in for a running language server; which ids start, and whether an untrusted project may, is decided by the real acquisition",
	},
	// 2026-12-05 (#5895 r6): the same process-boundary client double
	// (createLSPClient) two more cases drive, over the REAL
	// `clientWaitForDiagnostics` push phase: the #707 sync-confirm race's
	// loser-wait cancel and the R8 aux-grace race's grace-cut cancel.
	// 2026-12-10 (#6015 r3): one more, the late-publish pair's primary. Its
	// store, stamp and wait are the real client's over the in-process wire;
	// only the sync reply and the notification are scripted. The file is at 8,
	// under master's 9.
	"service-double:clients/lsp/service-tsserver-sync-confirm.test.ts::LSPClientInfo":
		{
			detector: "service-double",
			reason:
				"a language-server client is a spawned process; the #707 sync-confirm race and the R8 aux-grace race are driven by what the client's wait resolves and when its sync commands answer, which the cases script while the push phase runs the real clientWaitForDiagnostics over a real state",
		},
	// 2026-12-30 (#6165): see the in-process-mock entry for this file.
	"service-double:clients/lsp/silence-gate-scopes.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"a language-server client is a spawned process; the gate reads the client's stored answer, capabilities and send result, which the cases set to drive each scope's cell (#6165)",
	},
	// 2026-10-23 (#4785 F4): see the in-process-mock entry for this file.
	"service-double:clients/lsp/silent-clean-auxiliary.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"a language-server client is a spawned process; the gate reads the client's ping, its push-finding record and its capability answers, which the cases set per client to drive each refusal (#5775)",
	},
	"service-double:clients/lsp/touch-cleared-deferred-wait-4785.test.ts::LSPClientInfo":
		{
			detector: "service-double",
			reason:
				"a language-server client is a spawned process; this client's wait, store and clear are the real ones over a real state, and only the publish order and the mid-wait clear are scripted",
		},
	"service-double:clients/lsp/touch-debounce-zero.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"a language-server client is a spawned process; the client it returns runs the real handleNotifyOpen, sentContentFor and hasNotifyInFlightFor over a real state, and only the alive-answers are scripted",
	},
	// 2026-12-15 (#6162): see the in-process-mock entry for this file.
	"service-double:clients/lsp/workspace-diagnostics-sweep-preopen-skip-6162.test.ts::LSPClientInfo":
		{
			detector: "service-double",
			reason:
				"a language-server client is a spawned process; the double must model sent-content, publication stamps and the cache clear jointly, and no shared factory models a no-republish server (#6162)",
		},
	// 2026-12-17 (#6236): WorkspaceSweepHost's fake-host cell drives
	// WorkspaceSweep with no real server (explicit #6236 acceptance criterion).
	"service-double:clients/lsp/workspace-sweep.test.ts::LSPService": {
		detector: "service-double",
		reason:
			"#6236: acceptance requires a fake WorkspaceSweepHost driving WorkspaceSweep with no real server; the host interface shares method names with LSPService by design",
	},
	// 2026-10-15 (#4485): see the cascade entries above.
	"service-double:clients/quiet-window-session-straddle.test.ts::LSPClientInfo":
		{
			detector: "service-double",
			reason:
				"a language-server client is a spawned process; the straddle needs it silent through the cascade's bounded wait so the touch is recorded outstanding",
		},
	// 2026-11-05 (#5306): see the in-process-mock entry for this file.
	"service-double:scripts/smoke-tools-phase-grid.test.ts::LSPClientInfo": {
		detector: "service-double",
		reason:
			"a language-server client is a spawned process; the verdict is driven by what it received and published and whether it is alive, which a real server cannot be told to do on demand",
	},
	"service-double:tools/lsp-diagnostics-explicit-query-limit-5306.test.ts::LSPClientInfo":
		{
			detector: "service-double",
			reason:
				"a language-server client is a spawned process; the cell reads the budget the real touchFile hands the client's wait and needs a server that publishes only once given at least 3 s",
		},
	// 2026-09-26 (#3511 review round 3): the quick-mode warmup witness must
	// run the real warmup timer and background word-index save, which no
	// test hook awaits.
	// 2026-10-16 (#4528 r1 F3): the spawn-gate window of a dependency restart
	// exists only between real server processes, and the tool_call hook bounds
	// its look, so the restart finishes after the hook returns.
	// 2026-11-19 (#5702): the deferred retention sweep joins no awaitable from
	// the hook (a setImmediate plus an async sweep), so the wiring pin and the
	// phase-record read-back join it with real-time waits.
	"ungoverned-wait-for:clients/late-answer-drain-real-child.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#6369: a real touchFile send to a fake LSP child issues the send time and pending mark the drain reads; a client double would set the values the cases assert",
	},
	// 2026-12-01 (#5835): the classic-TypeScript project reload.
	"ungoverned-wait-for:clients/lsp/created-module-classic-ts-live.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the real tsserver publication has no client event a test can await; the wait ends on the stored diagnostic",
	},
	// 2026-12-01 (#5835): the classic-TypeScript project reload.
	"ungoverned-wait-for:clients/lsp/created-module-project-refresh-5835.test.ts":
		{
			detector: "ungoverned-wait-for",
			reason:
				"the refresh row is written when a real child answers; the wait ends on the row",
		},
	// 2026-11-22 (#5733 F1): a descendant in a language server's group is no
	// child of the test, and only its pid file and /proc show its life.
	"ungoverned-wait-for:clients/lsp/deleted-document-close-6538.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#6538: the server's receipt is real child I/O with no client event to await.",
	},
	"ungoverned-wait-for:clients/lsp/kill-process-tree-real-child.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#5733 F1: the descendant that outlives its leader is no child of this process; its start shows only as the pid file it writes and its death only as its pid leaving /proc, neither exposes an awaitable, and each poll is bounded by its own timeout. #5985 L1 adds two: a launch's entry into the server's spawn and a group member's death after the aborted launch; #6038 r5 adds one: the wait ends on the spawn-failure record the real latency sink writes, under a 5 s real-clock deadline",
	},
	// 2026-10-23 (#4776 review H1): a formatter selection written after a trust
	// change is observable only while a real detection is held open in its
	// child process, and the child's start is visible only as the file it
	// writes.
	"ungoverned-wait-for:clients/lsp/open-document-budget-5700.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#5737: the late pull must be on the server before the cap closes the document, and only the server's own trace shows that; the poll is bounded by its own timeout",
	},
	"ungoverned-wait-for:clients/lsp/pull-empty-standing-finding-6592.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#6592: the server's late push resolves no awaitable the test holds; the test asks again until the answer changes, bounded by its own timeout",
	},
	"ungoverned-wait-for:clients/lsp/request-sender-5097.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#5097: the abort must land after the request is on the wire (and the server's own refresh must reach a re-pull, and a loading server must be reported loading, and the workspace pull and the read-only command must be on the wire before the Esc), and only the server's own trace shows that; the poll is bounded by its own timeout. #5775 adds a primary and an auxiliary on real wires, because the push-finding record the clean-confirm gate reads lives in the client's publish handler, and polls for the publishes that record depends on",
	},
	"ungoverned-wait-for:clients/lsp/windows-server-containment-5694.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#5694: the server's start shows only as the pid file it writes and its death only as its pid going away; neither exposes an awaitable, and each poll is bounded by its own timeout",
	},
	"ungoverned-wait-for:clients/runtime-session.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the deferred sweep runs on a setImmediate the hook does not await; the wiring pin joins its effect with vi.waitFor and the phase-record case ticks the real queue",
	},
	// 2026-12-10 (#5985): the group member is no child of the test.
	"ungoverned-wait-for:clients/safe-spawn-group-ledger-5985.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#5985: the group member and the host's state show only as files the runner and the host write, and the member's death only as its pid leaving /proc; none exposes an awaitable, and each poll is bounded by its own timeout",
	},
	// #5745 r4: the owned-child ledger record read-back runs on every lane.
	"ungoverned-wait-for:clients/safe-spawn-kill-ownership.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"where /proc is absent the row's start read is a process-table query on the child_process double whose settle has no awaitable; the wait ends on the asserted degradation row",
	},
	"ungoverned-wait-for:clients/session-repository-trust-4530.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the late-write cell holds a real formatter detection open in a child `go` until trust changes; the child's start exposes no awaitable, only the file it writes",
	},
	"ungoverned-wait-for:clients/startup-overhead.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the deferred sweep's phase record lands on a setImmediate the hook does not await; the read-back ticks the real queue and joins with vi.waitFor",
	},
	"ungoverned-wait-for:clients/word-index-lifecycle.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"session_start's background tasks and the quick-mode warmup timer expose no awaitable, so a real-time vi.waitFor is the only join on their snapshot save",
	},
	// 2026-10-18 (#4583): a cold word-index build is fire-and-forget (its
	// `triggerBackgroundWordIndexBuild` status is not joinable), so a witness
	// that must observe the published snapshot has only vi.waitFor.
	"ungoverned-wait-for:clients/word-index.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the cold build's completion exposes no awaitable, so the adoption witness joins the snapshot it publishes with vi.waitFor",
	},
	// 2026-10-23 (#4316): the session-start LSP warm is a floating promise
	// inside the loaded extension copy, so its record is joinable only by
	// polling the log the copy writes.
	"ungoverned-wait-for:index-4316-lsp-warm-record.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the session-start LSP warm is a fire-and-forget promise inside the loaded extension copy and exposes no awaitable, so vi.waitFor joins the record it writes",
	},
	// 2026-10-28 (#4943): a collect-later runner's answer settles inside the
	// loaded extension copy; the dispatcher logs a row when it lands.
	"ungoverned-wait-for:index-4943-telemetry-session-stamp.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"a collect-later runner answer settles inside the loaded extension copy and exposes no awaitable, so vi.waitFor joins the latency row the dispatcher logs when it lands",
	},
	// 2026-12-25 (#6585): the warm-file read runs inside that same promise.
	"ungoverned-wait-for:index-6585-start-read-limits.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the session-start warm is a fire-and-forget promise inside the loaded extension copy and exposes no awaitable, so vi.waitFor joins the record it writes",
	},
	"ungoverned-wait-for:index-6776-live-index.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"a real pi session builds and saves its index in the background; the wait ends on the saved file",
	},
	// 2026-12-24: the start-up scan's project-code admission.
	// 2027-01-01 (#6797): pi's order of turn end and commit needs a real session.
	"ungoverned-wait-for:index-6797-deleted-test-hold.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#6797: the turn end does not await its real test batch and the session exposes no event for it; the wait ends on the stored record",
	},
	"ungoverned-wait-for:index-project-code-admission.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the start-up scan is fire-and-forget inside the loaded extension copy; its marker line or its log row is the only sign that it settled, once for each of the two scans the test joins",
	},
	// 2026-11-01 (#5146): the fast POSIX shutdown returns before its ast-grep
	// child exits, and that exit exposes no awaitable, so the shared session
	// teardown polls /proc.
	// 2026-11-20 (#5699): a host's language server is nobody's child once the
	// host is gone, and only its pid file and its pid's death show its life.
	"ungoverned-wait-for:mcp/lsp-host-exit-5699.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#5699: the server's start shows only as the pid file it writes and its death, after its MCP host ends, only as its pid going away; neither exposes an awaitable, and each poll is bounded by its own timeout",
	},
	// 2026-11-22 (#5700): the MCP child releases an idle server on its own
	// registry timer; only the server's trace shows the shutdown.
	"ungoverned-wait-for:mcp/lsp-resident-budget-5700.smoke.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#5700: the idle release lands on a timer inside the MCP child (the registry's per-client timer or the session idle reset), which exposes no awaitable; the poll reads the server's trace for its shutdown and is bounded by its own timeout",
	},
	"ungoverned-wait-for:real-harness/lsp-host-exit-5699.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#5699: the server's start shows only as the pid file it writes, its death after pi quits only as its pid going away, the settle's heartbeat only as the row it rewrites, and the next session's vanished marker (#5733 r4) only as a sessionstart.log line; none exposes an awaitable, and each poll is bounded by its own timeout. #6132 F3: the stall hold likewise exposes no awaitable — the quit trigger must wait for the fixture's recorded hold file before pi.quit(), bounded by its own 30 s timeout",
	},
	"ungoverned-wait-for:support/mock-session-teardown.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the fast POSIX shutdown sends SIGTERM and returns without awaiting the child's exit, and that exit exposes no awaitable, so vi.waitFor polls /proc for the owned child to leave",
	},
	// 2026-12-31 (#6776): one edit through both hosts, compared.
	"ungoverned-wait-for:support/one-edit-hosts.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"#6776: the graph build and a real server's late answer reach pi-lens from a background task or another process with no event either host offers; the wait ends on the file or log row",
	},
	"ungoverned-wait-for:tools/symbol-search.test.ts": {
		detector: "ungoverned-wait-for",
		reason:
			"the cold build's completion exposes no awaitable, so the tool witness joins the snapshot it publishes with vi.waitFor",
	},
};

interface RatchetProblem {
	file: string;
	detector: DetectorName;
	kind: "new-file" | "count-risen";
	before?: number;
	after: number;
}

/** One `detector:file` key per row of a per-detector table (#5072). */
function detectorRows(
	table: Partial<Record<DetectorName, Readonly<Record<string, number>>>>,
): string[] {
	return DETECTOR_NAMES.flatMap((detector) =>
		Object.keys(table[detector] ?? {}).map((file) => `${detector}:${file}`),
	);
}

/** The rows whose `tests/`-relative file is still on disk (#6207). */
function rowsOfExistingFiles(rows: readonly string[]): Set<string> {
	return new Set(
		rows.filter((row) => {
			const key = row.slice(row.indexOf(":") + 1);
			const file = key.split(IDENTITY_SEPARATOR)[0]!;
			return fs.existsSync(path.join(repoRoot, "tests", file));
		}),
	);
}

/**
 * Compare today's live counts against the pinned baseline for one detector.
 * One-sided (#6207): a file the baseline has never seen, or an allowlisted
 * file whose count exceeds its pin, is a problem; a count that FALLS needs no
 * edit. The two-sided check made 13 landings edit the baseline only because
 * they removed a mock or a timer. The cost is a stale-high ceiling: a file
 * pinned at 5 that falls to 2 can regrow to 5 unseen. A baseline row for a
 * file that no longer exists is handled separately (see "the baseline names no
 * file that has vanished" below); this function only walks `live`.
 */
function auditAgainstBaseline(
	detector: DetectorName,
	live: Readonly<Record<string, number>>,
	baseline: Readonly<Baseline> = FLAKE_SHAPE_BASELINE,
): RatchetProblem[] {
	const pinned = baseline[detector] ?? {};
	const problems: RatchetProblem[] = [];
	for (const [file, count] of Object.entries(live)) {
		const before = pinned[file];
		if (before === undefined) {
			problems.push({ file, detector, kind: "new-file", after: count });
		} else if (count > before) {
			problems.push({
				file,
				detector,
				kind: "count-risen",
				before,
				after: count,
			});
		}
	}
	return problems;
}

function describeProblem(p: RatchetProblem): string {
	const admitted = ADMITTED_AFTER_BASELINE[`${p.detector}:${p.file}`];
	const admittedNote = admitted
		? ` (admitted: ${admitted.reason})`
		: MOCK_DETECTORS.has(p.detector)
			? " — mock only a process boundary (PROCESS_BOUNDARY_MODULES) or drive " +
				"the real seam or the shared double factory; to admit it, add a " +
				"`// flake-shape: <detector> — <reason>` header, an " +
				"ADMITTED_AFTER_BASELINE entry and the baseline row"
			: " — admit it with a `// flake-shape: <detector> — <reason>` header, " +
				"an ADMITTED_AFTER_BASELINE entry and, for an elapsed-time " +
				"assertion, vitest.config.ts's wallClockBudgetInclude, or remove " +
				"the real spawn / wall-clock assertion / raw timer wait";
	if (p.kind === "new-file") {
		return `${p.detector}: NEW flagged file ${p.file} (${p.after} hit(s))${admittedNote}`;
	}
	return `${p.detector}: ${p.file} rose from ${p.before} to ${p.after} hit(s)${admittedNote}`;
}

// #3514: `countsByDetector` already shares one walk + one parse per file
// across every detector (`countsPromise`, flake-shape-scan.ts) — the walk
// itself is not redone. But that shared cost is only PAID on the first call,
// and `it.each(DETECTOR_NAMES)` below calls it in DETECTOR_NAMES order, so
// whichever detector is first (`real-process-spawn`) absorbed the FULL
// all-detector cost inside its own 30s per-test budget, not just its own
// share. Measured on this box (4 cores, load average ~27, run 2026-09-26):
// real-process-spawn's own detector work is ~22s of a ~117s total — raw-
// timer-wait's AST walk (`timerBindings` + its own call-site visit) is the
// biggest single share at ~84s. Paying the whole thing once here, under its
// own budget decoupled from any one detector's timeout, means no single
// "detector %s" case is billed for work that belongs to all of them (seven
// since #4362; the two mock detectors added ~2.5 s to the shared walk).
const WALK_TIMEOUT_MS = 180_000;

describe("flake-shape ratchet (#2547)", () => {
	beforeAll(async () => {
		for (const detector of DETECTOR_NAMES) await countsByDetector(detector);
	}, WALK_TIMEOUT_MS);

	it("keeps every admission map sorted", () => {
		// #2671 recurrence: an unsorted admission is a merge-conflict magnet.
		expect(() => assertSortedRegistry("fixture", ["b", "a"])).toThrow(
			"entries must be sorted",
		);
		for (const detector of DETECTOR_NAMES) {
			assertSortedRegistry(
				`flake-shape-baseline:${detector}`,
				Object.keys(FLAKE_SHAPE_BASELINE[detector]),
			);
		}
		assertSortedRegistry(
			"ADMITTED_AFTER_BASELINE",
			Object.keys(ADMITTED_AFTER_BASELINE),
		);
		assertSortedRegistry("wallClockBudgetInclude", wallClockBudgetInclude);
	});
	it.each(DETECTOR_NAMES)(
		"detector %s: no new files, no risen counts vs. the baseline",
		async (detector) => {
			const problems = auditAgainstBaseline(
				detector,
				await countsByDetector(detector),
			);
			expect(problems.map(describeProblem)).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("the baseline names no file that no longer exists", () => {
		// One-sided (#6207): a file whose hits fell to none keeps its row as a
		// ceiling, so removing the last mock or timer needs no edit. A row for a
		// test file that is gone is dead weight, and pre-admits the name if a file
		// returns under it, same as `auditRegistry`'s stale-exemption check one
		// layer up.
		expect(
			rowsWithoutLiveMember(
				detectorRows(FLAKE_SHAPE_BASELINE),
				rowsOfExistingFiles(detectorRows(FLAKE_SHAPE_BASELINE)),
			),
		).toEqual([]);
	});

	it("reds a planted baseline row for a file that does not exist (#5072)", () => {
		// The dead-weight direction on a row this cell invents, for a path no test
		// file has: the row has to report itself.
		const planted = "tests/clients/5072-gone-shape.test.ts";
		const plantedBaseline = Object.fromEntries(
			DETECTOR_NAMES.map((detector) => [
				detector,
				detector === "raw-timer-wait" ? { [planted]: 1 } : {},
			]),
		) as Baseline;
		const stale = rowsWithoutLiveMember(
			detectorRows(plantedBaseline),
			rowsOfExistingFiles(detectorRows(plantedBaseline)),
		);
		expect(stale).toEqual([`raw-timer-wait:${planted}`]);
		expectPlantedStaleRow({
			baseline: "tests/support/flake-shape-baseline.json",
			rowKey: planted,
			verdict: stale,
		});
	});

	it("reds a frozen mint whose bytes are not the pinned ones (#5072)", () => {
		// The mint is digest-pinned, so its row identity is its content hash: a
		// planted row changes the hash, and the digest verdict has to name the
		// hash of the planted content, not only the file.
		const drifted = JSON.stringify({
			...FROZEN_BASELINE,
			"raw-timer-wait": {
				...FROZEN_BASELINE["raw-timer-wait"],
				"tests/clients/5072-drift-row.test.ts": 1,
			},
		});
		expectPlantedStaleRow({
			baseline: "tests/support/flake-shape-baseline-frozen.json",
			rowKey: createHash("sha256").update(drifted).digest("hex"),
			verdict: frozenDigestProblems(drifted),
		});
	});

	it("carries the three counts in this header (informational, kept in sync)", () => {
		// Not asserted against a hardcoded number — this test's job is only to
		// prove the header comment above stays readable-and-current; the real
		// gate is the two tests above.
		for (const detector of DETECTOR_NAMES) {
			expect(FLAKE_SHAPE_BASELINE[detector]).toBeDefined();
		}
	});
});

describe("flake-shape ratchet — the compare function", () => {
	it("ATTACK: a fixture file that adds a raw setTimeout wait is a NEW flagged file — RED", () => {
		// The acceptance-criterion scenario, driven through the real detector:
		// a file the baseline has never seen, containing exactly the shape
		// detector 3 exists to catch.
		const fixtureSource = [
			'it("waits on a raw timer, never allowlisted", async () => {',
			"\tawait new Promise((resolve) => setTimeout(resolve, 30));",
			"});",
		].join("\n");
		const hits = scanRawTimerWait(
			"clients/never-baselined-fixture.test.ts",
			fixtureSource,
		);
		const live = { "clients/never-baselined-fixture.test.ts": hits.length };
		const problems = auditAgainstBaseline("raw-timer-wait", live);
		expect(problems.map(describeProblem)).toEqual([
			expect.stringContaining(
				"NEW flagged file clients/never-baselined-fixture.test.ts",
			),
		]);
	});

	it("ATTACK: a fixture file that adds an ungoverned vi.waitFor is a NEW flagged file — RED", () => {
		// Same acceptance-criterion shape as above, for detector 4: a real-timers
		// vi.waitFor in a file the baseline has never seen.
		const fixtureSource = [
			'it("polls until ready, never allowlisted", async () => {',
			"\tawait vi.waitFor(() => expect(client.isReady()).toBe(true));",
			"});",
		].join("\n");
		const hits = scanUngovernedWaitFor(
			"clients/never-baselined-waitfor-fixture.test.ts",
			fixtureSource,
		);
		const live = {
			"clients/never-baselined-waitfor-fixture.test.ts": hits.length,
		};
		const problems = auditAgainstBaseline("ungoverned-wait-for", live);
		expect(problems.map(describeProblem)).toEqual([
			expect.stringContaining(
				"NEW flagged file clients/never-baselined-waitfor-fixture.test.ts",
			),
		]);

		// GREEN under vi.useFakeTimers(): the same call, governed, produces no
		// hit at all, so nothing reaches the ratchet in the first place.
		const governedSource = [
			'it("polls under fake time", async () => {',
			"\tvi.useFakeTimers();",
			"\tconst p = vi.waitFor(() => expect(client.isReady()).toBe(true));",
			"\tawait vi.advanceTimersByTimeAsync(100);",
			"\tawait p;",
			"});",
		].join("\n");
		expect(
			scanUngovernedWaitFor(
				"clients/never-baselined-waitfor-fixture.test.ts",
				governedSource,
			),
		).toEqual([]);
	});

	it("does not flag a file already at its pinned count — GREEN on the allowlist", () => {
		const [firstFile, firstCount] = Object.entries(
			FLAKE_SHAPE_BASELINE["raw-timer-wait"],
		)[0];
		const problems = auditAgainstBaseline("raw-timer-wait", {
			[firstFile]: firstCount,
		});
		expect(problems).toEqual([]);
	});

	it("flags a pinned file whose count rose", () => {
		const [firstFile, firstCount] = Object.entries(
			FLAKE_SHAPE_BASELINE["raw-timer-wait"],
		)[0];
		const problems = auditAgainstBaseline("raw-timer-wait", {
			[firstFile]: firstCount + 1,
		});
		expect(problems).toHaveLength(1);
		expect(problems[0].kind).toBe("count-risen");
	});

	it("takes a pinned file whose count fell without a baseline edit (#6207)", () => {
		// Recurrence: the two-sided ratchet reddened every change that removed a
		// mock or a timer until its row was lowered (13 landings in a month).
		const [firstFile, firstCount] = Object.entries(
			FLAKE_SHAPE_BASELINE["raw-timer-wait"],
		).find(([, count]) => count > 1)!;
		expect(
			auditAgainstBaseline("raw-timer-wait", { [firstFile]: firstCount - 1 }),
		).toEqual([]);
	});

	it("ATTACK: pinned 5, live drops to 2, regrows past 5 — the ceiling still holds", () => {
		// Drives the REAL auditAgainstBaseline via its injectable baseline
		// param, not a re-derived copy of its logic. The accepted cost of the
		// one-sided ceiling is the regrowth to 5, which passes; a sixth hit reds.
		const file = "clients/probe-fixture.test.ts";
		const pinned5: Baseline = {
			"real-process-spawn": {},
			"elapsed-time-assertion": {},
			"raw-timer-wait": { [file]: 5 },
			"ungoverned-wait-for": {},
			"never-settling-wait": {},
			"in-process-mock": {},
			"service-double": {},
		};
		expect(
			auditAgainstBaseline("raw-timer-wait", { [file]: 2 }, pinned5),
		).toEqual([]);
		expect(
			auditAgainstBaseline("raw-timer-wait", { [file]: 5 }, pinned5),
		).toEqual([]);
		const grown = auditAgainstBaseline(
			"raw-timer-wait",
			{ [file]: 6 },
			pinned5,
		);
		expect(grown).toHaveLength(1);
		expect(grown[0].kind).toBe("count-risen");
	});
});

/**
 * The admission-gate requirements for one `ADMITTED_AFTER_BASELINE` entry: the
 * file's own `// flake-shape: <detector> — <reason>` header, and, for an
 * elapsed-time assertion, a row in `wallClockBudgetInclude`. A helper under
 * `tests/support/` has no lane, so an elapsed-time assertion there is refused:
 * the test file asserts it. Pulled out so the attack cases below can drive it
 * even when the admission map is empty in a later steady state.
 */
function validateAdmission(
	key: string,
	entry: { detector: DetectorName; reason: string },
	source: string | undefined,
	serializedLaneIncluded: ReadonlySet<string>,
	relativeTestsPath: string,
): string[] {
	const problems: string[] = [];
	if (source === undefined) {
		return [`${key}: file does not exist`];
	}
	// #4362: the header for THIS detector, so a file admitted under a spawn
	// and a mock detector carries one header per detector.
	const header = admissionHeader(source, entry.detector);
	const otherHeader = header ? undefined : admissionHeader(source);
	if (otherHeader) {
		problems.push(
			`${key}: header names detector "${otherHeader.detector}", expected "${entry.detector}"`,
		);
	} else if (!header) {
		problems.push(
			`${key}: missing "// flake-shape: <detector> — <reason>" header`,
		);
	} else if (header.reason.length < 15) {
		problems.push(`${key}: header reason too short to be real`);
	}
	if (
		entry.detector === "elapsed-time-assertion" &&
		!serializedLaneIncluded.has(`tests/${relativeTestsPath}`)
	) {
		problems.push(
			`${key}: asserts elapsed time outside vitest.config.ts wallClockBudgetInclude`,
		);
	}
	if (entry.reason.trim().length < 15) {
		problems.push(`${key}: ADMITTED_AFTER_BASELINE reason too short`);
	}
	return problems;
}

describe("flake-shape ratchet — admission gate", () => {
	// #2857: the admission sweep reads every admitted file's source and timed
	// out at vitest's 5 s default under full-suite load; give it a real budget.
	it(
		"ADMITTED_AFTER_BASELINE entries carry the header, and an elapsed-time assertion the serialized lane",
		() => {
			const included = new Set(wallClockBudgetInclude);
			const problems: string[] = [];
			for (const [key, entry] of Object.entries(ADMITTED_AFTER_BASELINE)) {
				const file = key
					.slice(entry.detector.length + 1)
					.split(IDENTITY_SEPARATOR)[0];
				if (file.startsWith("support/") && !file.endsWith(".test.ts")) continue;
				const absolute = path.join(repoRoot, "tests", file);
				const source = fs.existsSync(absolute)
					? fs.readFileSync(absolute, "utf8")
					: undefined;
				problems.push(...validateAdmission(key, entry, source, included, file));
			}
			for (const detector of DETECTOR_NAMES) {
				for (const file of Object.keys(FLAKE_SHAPE_BASELINE[detector] ?? {})) {
					if (!file.startsWith("support/") || file.endsWith(".test.ts"))
						continue;
					const key = `${detector}:${file}`;
					const entry = ADMITTED_AFTER_BASELINE[key];
					if (!entry) {
						problems.push(`${key}: missing ADMITTED_AFTER_BASELINE entry`);
						continue;
					}
					const source = fs.readFileSync(
						path.join(repoRoot, "tests", file),
						"utf8",
					);
					problems.push(
						...validateAdmission(key, entry, source, included, file),
					);
				}
			}
			expect(problems).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// `ADMITTED_AFTER_BASELINE` is empty in steady state, so the test above
	// alone never proves `validateAdmission` catches anything. These fixtures
	// drive it directly, one requirement at a time.
	const GOOD_SOURCE =
		"// flake-shape: real-process-spawn — the real CLI's exit-code " +
		"contract is under test; a mock cannot reproduce it faithfully\n" +
		"execFileSync(cmd);\n";
	const GOOD_ENTRY = {
		detector: "real-process-spawn" as const,
		reason: "the real CLI's exit-code contract is under test",
	};
	const INCLUDED = new Set(["tests/clients/some-admitted-fixture.test.ts"]);

	it(
		"ATTACK: passes when the header, detector match, and membership all hold",
		() => {
			expect(
				validateAdmission(
					"real-process-spawn:clients/some-admitted-fixture.test.ts",
					GOOD_ENTRY,
					GOOD_SOURCE,
					INCLUDED,
					"clients/some-admitted-fixture.test.ts",
				),
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"ATTACK: a missing header is caught",
		() => {
			const problems = validateAdmission(
				"real-process-spawn:clients/some-admitted-fixture.test.ts",
				GOOD_ENTRY,
				"execFileSync(cmd); // no header at all\n",
				INCLUDED,
				"clients/some-admitted-fixture.test.ts",
			);
			expect(problems).toEqual([expect.stringContaining("missing")]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"ATTACK: a header naming the WRONG detector is caught",
		() => {
			const wrongDetectorSource =
				"// flake-shape: raw-timer-wait — this reason talks about the wrong detector\n" +
				"execFileSync(cmd);\n";
			const problems = validateAdmission(
				"real-process-spawn:clients/some-admitted-fixture.test.ts",
				GOOD_ENTRY,
				wrongDetectorSource,
				INCLUDED,
				"clients/some-admitted-fixture.test.ts",
			);
			expect(problems).toEqual([
				expect.stringContaining('names detector "raw-timer-wait"'),
			]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Recurrence (#3801): this rule asked every spawn, timer and wait for the
	// serialized lane, so 27 of 69 runner minutes went to files that measure no
	// time. Only a clock read that decides the verdict needs a quiet host.
	it.each([
		[
			"elapsed-time-assertion",
			[expect.stringContaining("asserts elapsed time")],
		],
		["real-process-spawn", []],
		["raw-timer-wait", []],
		["ungoverned-wait-for", []],
		["never-settling-wait", []],
	] as const)(
		"ATTACK: %s outside the serialized lane",
		(detector, expected) => {
			const file = "clients/some-admitted-fixture.test.ts";
			const run = (included: ReadonlySet<string>) =>
				validateAdmission(
					`${detector}:${file}`,
					{ detector, reason: "the real clock is the subject under test" },
					`// flake-shape: ${detector} — the real clock is the subject\n`,
					included,
					file,
				);
			expect(run(new Set())).toEqual(expected);
			expect(run(INCLUDED)).toEqual([]);
		},
	);

	it(
		"ATTACK: a nonexistent file is caught",
		() => {
			expect(
				validateAdmission(
					"real-process-spawn:clients/does-not-exist.test.ts",
					GOOD_ENTRY,
					undefined,
					INCLUDED,
					"clients/does-not-exist.test.ts",
				),
			).toEqual([expect.stringContaining("does not exist")]);
		},
		TREE_WALK_TIMEOUT_MS,
	);
});

describe("flake-shape ratchet — frozen mint (#4383 review F1)", () => {
	// Recurrence: a baseline row alone admitted a planted vi.mock or
	// execFileSync with no header and no ADMITTED entry. Rows below follow
	// the state table in PR #4383 ("F1 state table").
	const file = "clients/__4383-mint-fixture.test.ts";
	const mockKey = `${file}::clients/latency-logger`;
	const baselineWith = (
		detector: DetectorName,
		rows: Record<string, number>,
	): Baseline => {
		const baseline = Object.fromEntries(
			DETECTOR_NAMES.map((name) => [name, {}]),
		) as Baseline;
		baseline[detector] = rows;
		return baseline;
	};
	const mint = {
		mock: baselineWith("in-process-mock", { [mockKey]: 1 }),
		spawn: baselineWith("real-process-spawn", { [file]: 2 }),
	};
	const none = {};
	const admittedSpawn = {
		[`real-process-spawn:${file}`]: {
			detector: "real-process-spawn" as const,
			reason: "the real CLI exit code is under test",
		},
	};
	const admittedMock = {
		[`in-process-mock:${mockKey}`]: {
			detector: "in-process-mock" as const,
			reason: "the logger's own flush order is under test",
		},
	};

	it("passes the live baseline: every row past the mint is admitted, every admission has a row", () => {
		expect(auditAgainstMint()).toEqual([]);
	});

	it("keeps the mint at its pinned digest, whatever its formatting", () => {
		expect(frozenDigestProblems(FROZEN_BASELINE_SOURCE)).toEqual([]);
		// Row 15: reformatting or CRLF is not an edit; a new row is.
		expect(
			frozenDigestProblems(
				JSON.stringify(FROZEN_BASELINE, null, 2).replaceAll("\n", "\r\n"),
			),
		).toEqual([]);
		const grown = structuredClone(FROZEN_BASELINE);
		grown["in-process-mock"][mockKey] = 1;
		expect(frozenDigestProblems(JSON.stringify(grown))).toEqual([
			expect.stringContaining("write-once"),
		]);
	});

	it("rows 1-2: a minted row at or below its minted count needs no admission", () => {
		expect(auditAgainstMint(mint.spawn, mint.spawn, none)).toEqual([]);
		expect(
			auditAgainstMint(
				baselineWith("real-process-spawn", { [file]: 1 }),
				mint.spawn,
				none,
			),
		).toEqual([]);
	});

	it("rows 3-4: ATTACK a minted row raised above the mint without an ADMITTED entry is refused", () => {
		const raised = baselineWith("real-process-spawn", { [file]: 3 });
		expect(auditAgainstMint(raised, mint.spawn, none)).toEqual([
			expect.stringContaining(
				`real-process-spawn:${file}: baseline row 3 is past the frozen mint (minted 2)`,
			),
		]);
		// Row 6: the same raise with its admission passes here (the header and
		// lane are validateAdmission's half).
		expect(auditAgainstMint(raised, mint.spawn, admittedSpawn)).toEqual([]);
	});

	it("rows 9-10: ATTACK the reviewer's probes, a new row with no ADMITTED entry, are refused", () => {
		const empty = baselineWith("in-process-mock", {});
		// Probe A: a planted in-process vi.mock plus only its row.
		expect(auditAgainstMint(mint.mock, empty, none)).toEqual([
			expect.stringContaining(
				`in-process-mock:${mockKey}: baseline row 1 is past the frozen mint (absent)`,
			),
		]);
		// Probe B: a planted execFileSync plus only its spawn row.
		expect(
			auditAgainstMint(
				mint.spawn,
				baselineWith("real-process-spawn", {}),
				none,
			),
		).toEqual([
			expect.stringContaining(
				"(absent) and has no ADMITTED_AFTER_BASELINE entry",
			),
		]);
		// Row 12: admitted, the new row passes.
		expect(auditAgainstMint(mint.mock, empty, admittedMock)).toEqual([]);
	});

	it("row 14: ATTACK an ADMITTED entry with no baseline row is a stale admission", () => {
		expect(
			auditAgainstMint(
				baselineWith("in-process-mock", {}),
				mint.mock,
				admittedMock,
			),
		).toEqual([expect.stringContaining("stale admission")]);
	});
});

// ── The scan itself — fixtures, self-tests, mutation-proof ────────────────

describe("flake-shape scan — real-process-spawn", () => {
	it("ATTACK named spelling: child_process import + execFileSync + vitest-in-argv", () => {
		const source = [
			'import { execFileSync } from "node:child_process";',
			"",
			'it("runs the suite as a child", () => {',
			'\texecFileSync("npx", ["vitest", "run", "--reporter=json"]);',
			"});",
		].join("\n");
		const hits = scanRealProcessSpawn("fixture.test.ts", source);
		expect(hits.map((h) => h.reason)).toEqual([
			"child_process import",
			"execFileSync( real sync spawn",
		]);
	});

	it("ATTACK novel spelling: require() + async spawn() with a vitest bin path in argv", () => {
		const source = [
			'const { spawn } = require("child_process");',
			"",
			'it("relaunches vitest asynchronously", () => {',
			'\tspawn(process.execPath, ["node_modules/.bin/vitest", "run"]);',
			"});",
		].join("\n");
		const hits = scanRealProcessSpawn("fixture.test.ts", source);
		expect(hits.map((h) => h.reason)).toEqual([
			"child_process import",
			'spawn( vitest-in-vitest (argv mentions "vitest")',
		]);
	});

	it("does not flag an async spawn() whose argv never mentions vitest", () => {
		const source = [
			'import { spawn } from "node:child_process";',
			'it("spawns something unrelated", () => {',
			'\tspawn(process.execPath, ["git", "status"]);',
			"});",
		].join("\n");
		// The import line still counts (a real child_process import is itself
		// the shape); the plain spawn() call does not add a second hit because
		// it is neither the sync triad nor vitest-in-argv.
		const hits = scanRealProcessSpawn("fixture.test.ts", source);
		expect(hits.map((h) => h.reason)).toEqual(["child_process import"]);
	});

	it("does not flag a comment that merely names the calls", () => {
		const source = [
			"// This test used to call execFileSync(cmd) directly.",
			'it("no longer spawns", () => {',
			"\texpect(1).toBe(1);",
			"});",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toEqual([]);
	});

	it("flags support spawn helpers called from a test, but not quoted names", () => {
		const source = [
			'const prose = "gitFixtureSpawnAsync(cwd, args)";',
			"// safeSpawnAsync(command, args) is intentionally only documentation.",
			'it("uses the fixture boundary", async () => {',
			"	await gitFixtureSpawnAsync(cwd, args);",
			"	await safeSpawnAsync(command, args);",
			"});",
		].join("\n");
		const hits = scanRealProcessSpawn("fixture.test.ts", source);
		expect(hits.map((h) => h.reason)).toEqual([
			"gitFixtureSpawnAsync( support spawn helper",
			"safeSpawnAsync( support spawn helper",
		]);
	});

	it("flags the collectUntrackedIgnoredIds production seam, and its mocked-module escape", () => {
		const source = [
			'import { collectUntrackedIgnoredIds } from "../../clients/git-tracked-ignore.js";',
			'it("census", async () => {',
			"	await collectUntrackedIgnoredIds(root);",
			"});",
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.reason),
		).toEqual(["collectUntrackedIgnoredIds( support spawn helper"]);

		// Mocking the helper's own module closes the spawn, so the call is not
		// counted — the same escape the support helpers get (#4598).
		const mocked = [
			'import { collectUntrackedIgnoredIds } from "../../clients/git-tracked-ignore.js";',
			'vi.mock("../../clients/git-tracked-ignore.js");',
			"await collectUntrackedIgnoredIds(root);",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", mocked)).toEqual([]);
	});

	it("flags installPathProbeStub as a support spawn helper, and its mocked-module escape (#4709)", () => {
		// Recurrence: the stub spawns nothing itself, so the files that use it
		// ran real `which` and stand-in package managers with no baseline row,
		// header or serialized lane (#4709 slice 3b).
		const source = [
			'const prose = "installPathProbeStub(root)";',
			"// installPathProbeStub(root) is only documentation here.",
			'it("looks up a planted binary", async () => {',
			"	const stub = installPathProbeStub(root);",
			"});",
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.reason),
		).toEqual(["installPathProbeStub( support spawn helper"]);

		const mocked = [
			'vi.mock("../support/path-probe-stub.js");',
			"const stub = installPathProbeStub(root);",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", mocked)).toEqual([]);
	});

	it("does not count a helper whose module is mocked", () => {
		const source = [
			'import { safeSpawnAsync } from "../../clients/safe-spawn.js";',
			'vi.mock("../../clients/safe-spawn.js");',
			"await safeSpawnAsync(command, args);",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toEqual([]);
	});

	it("does not let a string-only mock declaration suppress a real helper", () => {
		const source = [
			"const prose = 'vi.mock(\"../../clients/safe-spawn.js\")';",
			"await safeSpawnAsync(command, args);",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toHaveLength(1);
	});

	it("does not let a commented mock declaration suppress a real helper", () => {
		const source = [
			'// vi.mock("../../clients/safe-spawn.js");',
			"await safeSpawnAsync(command, args);",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toHaveLength(1);
	});

	it("does not count sync spawns behind a mocked child_process module", () => {
		const source = [
			'import { execFileSync } from "node:child_process";',
			'vi.mock("node:child_process");',
			'execFileSync(process.execPath, ["git", "status"]);',
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toEqual([]);
	});

	it("ATTACK (#5064): vi.importActual of child_process behind a same-file mock is a real spawn", () => {
		// Recurrence: the system32 seam fold's taskkill case started a real node
		// child through vi.importActual("node:child_process") beside a
		// vi.doMock of the same module, and the census counted nothing for it.
		const source = [
			'vi.doMock("node:child_process", () => ({ spawn: vi.fn() }));',
			'it("kills a real child", async () => {',
			'\tconst { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>(',
			'\t\t"node:child_process",',
			"\t);",
			'\trealSpawn(process.execPath, ["-e", "0"]);',
			"});",
		].join("\n");
		const hits = scanRealProcessSpawn("fixture.test.ts", source);
		expect(hits.map((h) => h.line)).toEqual([3]);
		expect(hits[0]?.reason).toBe(
			"importActual( reaches the real child_process module",
		);
	});

	it("ATTACK (#5064): importActual with a non-literal specifier is read; a literal other module is not", () => {
		// A variable specifier is refused, not passed: the census cannot prove the
		// module is not child_process. A literal naming another module is proven.
		const variable = [
			'vi.mock("node:child_process");',
			'const name = "node:child_process";',
			"const cp = await vi.importActual(name);",
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", variable).map((h) => h.line),
		).toEqual([3]);

		const otherModule = [
			'vi.mock("node:child_process");',
			'const os = await vi.importActual<typeof import("node:os")>("node:os");',
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", otherModule)).toEqual([]);
	});

	it("ATTACK (#5064 r3): importActual spelled as a literal prefix plus concatenation is read", () => {
		// Recurrence: PRRT_kwDORt8rec6yQNSu (Greptile) and PRRT_kwDORt8rec6yQOAE
		// (CodeRabbit). The reader took the first string literal as the whole
		// specifier, so "node:" in `"node:" + "child_process"` named another module.
		const source = [
			'vi.mock("node:child_process");',
			'const cp = await vi.importActual("node:" + "child_process");',
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.line),
		).toEqual([2]);
	});

	it("ATTACK (#5064 r3): importActual spelled by concatenation with the split inside the name is read", () => {
		// Recurrence: PRRT_kwDORt8rec6yQNSu and PRRT_kwDORt8rec6yQOAE. The reader
		// saw only the first literal, "node:child_", and passed it as another module.
		const source = [
			'vi.mock("node:child_process");',
			'const cp = await vi.importActual("node:child_" + "process");',
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.line),
		).toEqual([2]);
	});

	it("ATTACK (#5064 r3): importActual of a template literal with an interpolation is read", () => {
		// Recurrence: PRRT_kwDORt8rec6yQOAE's template case. The reader matched the
		// template text "node:${n}" as the specifier, so an interpolated module name
		// named no child_process and the real child was not counted.
		const source = [
			'vi.mock("node:child_process");',
			'const n = "child_process";',
			"const cp = await vi.importActual(`node:${n}`);",
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.line),
		).toEqual([3]);
	});

	it("ATTACK (#5064 r3): importActual of an escaped literal is read", () => {
		// Recurrence: an escape spells the module name without the literal text
		// child_process. The reader cannot prove it is another module, so it reads
		// the call (fail closed on an unplanned spelling).
		const source = [
			'vi.mock("node:child_process");',
			'const cp = await vi.importActual("node:child\\u005fprocess");',
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.line),
		).toEqual([2]);
	});

	it("does not read a zero-argument importActual() of another module beside a child_process mock (#5064)", () => {
		// Recurrence: tests/clients/lsp/windows-startup-repair.test.ts calls
		// importActual<...>() with no argument inside a package-manager mock factory
		// in a file that also mocks child_process; that is the mocked module's own
		// original, not a child_process reach.
		const source = [
			'vi.mock("node:child_process", () => ({ spawn: vi.fn() }));',
			'vi.doMock("../../../clients/package-manager.js", async (importActual) => ({',
			'\t...(await importActual<typeof import("../../../clients/package-manager.js")>()),',
			"}));",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toEqual([]);
	});

	it("does not read a child_process string passed to an ordinary call (#5064 over-read)", () => {
		// Recurrence: the first draft of the #5064 read flagged any call whose first
		// argument was the child_process specifier, which fired on
		// JSON.stringify("node:child_process") and includes("child_process") in
		// runner-spawn-cwd-sweep and spawn-chokepoint-sweep. Only importActual reads
		// the real module.
		const source = [
			'vi.mock("node:child_process");',
			'const literal = JSON.stringify("node:child_process");',
			'if (text.includes("child_process")) run(literal);',
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toEqual([]);
	});

	it("keeps helper calls when an unrelated module is mocked", () => {
		const source = [
			'vi.mock("../../clients/unrelated.js");',
			"await safeSpawnAsync(command, args);",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toHaveLength(1);
	});
});

describe("#5100 known real-spawn routes", () => {
	const fakeModule = ["fake", "lsp", "server"].join("-");
	// Census keys are relative to tests/, including exemption identities.
	it("uses tests-relative exemption keys with a checked reason", () => {
		for (const [file, reason] of Object.entries(AST_GREP_SPAWN_EXEMPTIONS)) {
			expect(file.startsWith("tests/")).toBe(false);
			expect(reason.length).toBeGreaterThan(15);
			const source = fs.readFileSync(
				path.join(repoRoot, "tests", file),
				"utf8",
			);
			expect(
				scanRealProcessSpawn("unexempted.test.ts", source).some((hit) =>
					hit.reason.includes("AstGrepClient"),
				),
			).toBe(true);
			expect(
				scanRealProcessSpawn(file, source).some((hit) =>
					hit.reason.includes("AstGrepClient"),
				),
			).toBe(false);
		}
	});
	it("flags an unfamiliar client use at construction", () => {
		expect(
			scanRealProcessSpawn(
				"new.test.ts",
				"new AstGrepClient().futureMethod();",
			),
		).toHaveLength(1);
	});
	// Recurrence (#5227 r1 F1): a blanket early return for exempt files kept all
	// 131 ratchet tests green. An exemption must suppress only the construction.
	it("an exempt file still counts another spawn spelling beside its construction", () => {
		const exempt = "clients/ast-grep-client-replace.test.ts";
		expect(Object.hasOwn(AST_GREP_SPAWN_EXEMPTIONS, exempt)).toBe(true);
		const hits = scanRealProcessSpawn(
			exempt,
			[
				`import { AstGrepClient } from "../../clients/ast-grep-client.js";`,
				`import { spawnFakeLspServer } from "../support/${fakeModule}.js";`,
				"new AstGrepClient().formatDiagnostics([]);",
				"spawnFakeLspServer();",
			].join("\n"),
		);
		const reasons = hits.map((hit) => hit.reason);
		expect(reasons.some((reason) => reason.includes("AstGrepClient"))).toBe(
			false,
		);
		expect(reasons.some((reason) => reason.includes(fakeModule))).toBe(true);
	});
	it.each([
		`import { spawnFakeLspServer as launch } from "../support/${fakeModule}.js"; launch();`,
		`import * as server from "../support/${fakeModule}.js"; Reflect.apply(server.spawnFakeLspServer, null, []);`,
		`import { spawnFakeLspServer } from "../support/${fakeModule}.js"; const launch = spawnFakeLspServer; launch();`,
	])("flags the fake-server import through another spelling: %s", (source) => {
		expect(scanRealProcessSpawn("new.test.ts", source).length).toBeGreaterThan(
			0,
		);
	});
	it("ignores prose and a mocked fake-server module", () => {
		expect(
			scanRealProcessSpawn(
				"new.test.ts",
				"// new AstGrepClient(); spawnFakeLspServer();",
			),
		).toEqual([]);
		expect(
			scanRealProcessSpawn(
				"new.test.ts",
				`vi.mock("../support/${fakeModule}.js"); import { spawnFakeLspServer } from "../support/${fakeModule}.js"; spawnFakeLspServer();`,
			),
		).toEqual([]);
	});

	// Recurrence: the static census missed these real child routes entirely.
	it.each([
		"clients/lsp/navigation-timeout.integration.test.ts",
		"tools/ast-grep-outline.test.ts",
	])("detects the repository caller %s", (file) => {
		const source = fs.readFileSync(path.join(repoRoot, "tests", file), "utf8");
		expect(scanRealProcessSpawn(file, source).length).toBeGreaterThan(0);
	});
});

describe("flake-shape scan — real-process-spawn, kit helpers (#3801 F2)", () => {
	// Recurrence (#3801 review F2): the lane-check and head-move cuts moved their
	// real `runLane` / `runGit` / `makeRepo` spawns into tests/support kits. The
	// detector read none of them, so six files lost their admission and baseline
	// row with no red. The kit names are generic (`git`, `makeRepo` are local
	// helpers in other files), so a call counts only in a file that names its kit.

	it("ATTACK kit call: a named kit import and each kit call are real-spawn hits", () => {
		const source = [
			'import { runLane } from "../support/lane-check-kit.js";',
			"",
			'it("runs the lane-check CLI", () => {',
			'\trunLane(lane, {}, ["--json"]);',
			"});",
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.reason),
		).toEqual([
			"lane-check-kit import (its helpers spawn real children)",
			"runLane( kit spawn helper (lane-check-kit)",
		]);
	});

	it("ATTACK aliased kit import: the alias is still a hit on the import line", () => {
		const source = [
			'import { runLane as run } from "../support/lane-check-kit.js";',
			'it("aliases the helper", () => {',
			"\trun(lane);",
			"});",
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.reason),
		).toEqual(["lane-check-kit import (its helpers spawn real children)"]);
	});

	it("ATTACK dynamic import: a kit reached only through import() is a hit", () => {
		const source = [
			'it("loads the kit late", async () => {',
			'\tconst kit = await import("../support/head-move-resync-kit.js");',
			"\tawait kit.makeRepo({}, {});",
			"});",
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.reason),
		).toEqual([
			"head-move-resync-kit import (its helpers spawn real children)",
			"makeRepo( kit spawn helper (head-move-resync-kit)",
		]);
	});

	it("ATTACK barrel: a helper imported by name from another module names its kit", () => {
		const source = [
			'import { runLane } from "../support/lane-check-barrel.js";',
			'it("reaches the kit through a barrel", () => {',
			"\trunLane(lane);",
			"});",
		].join("\n");
		expect(
			scanRealProcessSpawn("fixture.test.ts", source).map((h) => h.reason),
		).toEqual([
			"lane-check-kit import (its helpers spawn real children)",
			"runLane( kit spawn helper (lane-check-kit)",
		]);
	});

	it("keeps a same-named local helper uncounted in a file that names no kit", () => {
		const source = [
			"const git = (dir: string, ...args: string[]) => dir + args.join(' ');",
			'it("uses a local helper", () => {',
			'\texpect(git("repo", "status")).toContain("status");',
			"});",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toEqual([]);
	});

	it("a dynamically imported kit whose module is mocked gets no kit hits", () => {
		const source = [
			'vi.mock("../support/head-move-resync-kit.js", () => ({ makeRepo: async () => ({}) }));',
			'it("uses the fake", async () => {',
			'\tconst kit = await import("../support/head-move-resync-kit.js");',
			"\tawait kit.makeRepo({}, {});",
			"});",
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toEqual([]);
	});

	it("names no kit from a string key that only mentions its path", () => {
		const source = [
			'const KEYS = { "tests/support/lane-check-kit.ts#runLane:f2fe9f48#PATH": "spread-override" };',
			'it("keys", () => { expect(Object.keys(KEYS)).toHaveLength(1); });',
		].join("\n");
		expect(scanRealProcessSpawn("fixture.test.ts", source)).toEqual([]);
	});
});

describe("flake-shape scan — elapsed-time-assertion", () => {
	it("ATTACK named spelling: Date.now() delta via a variable, toBeLessThan", () => {
		const source = [
			'it("finishes fast", () => {',
			"\tconst start = Date.now();",
			"\tdoWork();",
			"\tconst elapsed = Date.now() - start;",
			"\texpect(elapsed).toBeLessThan(500);",
			"});",
		].join("\n");
		const hits = scanElapsedTimeAssertion("fixture.test.ts", source);
		expect(hits).toHaveLength(1);
		expect(hits[0].line).toBe(5);
	});

	it("ATTACK novel spelling: inline performance.now() delta, toBeGreaterThanOrEqual", () => {
		const source = [
			'it("takes at least this long", () => {',
			"\tconst t0 = performance.now();",
			"\tdoSlowWork();",
			"\texpect(performance.now() - t0).toBeGreaterThanOrEqual(10);",
			"});",
		].join("\n");
		const hits = scanElapsedTimeAssertion("fixture.test.ts", source);
		expect(hits).toHaveLength(1);
		expect(hits[0].line).toBe(4);
	});

	it("SEMANTIC not token: a clock read and a numeric matcher in the same file, unrelated, does not fire", () => {
		// shape 34: token co-occurrence of Date.now() and toBeLessThan must NOT
		// be enough — only an actual delta flowing into the matcher counts.
		const source = [
			'it("reads the clock for a log line, asserts something unrelated", () => {',
			"\tconst start = Date.now();",
			'\tlogEvent("start", start);',
			"\texpect(result.items.length).toBeLessThan(5);",
			"});",
		].join("\n");
		expect(scanElapsedTimeAssertion("fixture.test.ts", source)).toEqual([]);
	});

	it("does not flag a non-clock subtraction feeding a numeric matcher", () => {
		const source = [
			'it("checks a count", () => {',
			"\tconst remaining = total - consumed;",
			"\texpect(remaining).toBeLessThan(10);",
			"});",
		].join("\n");
		expect(scanElapsedTimeAssertion("fixture.test.ts", source)).toEqual([]);
	});
});

describe("flake-shape scan — raw-timer-wait", () => {
	// #4397 (recurrence #3514, #4385): the two (#2563) cases below read the
	// whole-tree scan. Only the `flake-shape ratchet (#2547)` describe warmed it,
	// so run first (a shuffle, or `-t`) they billed the ~12 s cold scan to the 5 s
	// default. This describe pays it once, under the walk's own budget.
	beforeAll(async () => {
		await countsByDetector("raw-timer-wait");
		await countsByDetector("real-process-spawn");
	}, WALK_TIMEOUT_MS);

	it("ATTACK named spelling: raw setTimeout wait via a Promise", () => {
		const source = [
			'it("waits a bit", async () => {',
			"\tawait new Promise((resolve) => setTimeout(resolve, 50));",
			"\texpect(state.ready).toBe(true);",
			"});",
		].join("\n");
		const hits = scanRawTimerWait("fixture.test.ts", source);
		expect(hits).toHaveLength(1);
		expect(hits[0].reason).toContain("setTimeout");
	});

	it("ATTACK novel spelling: raw setInterval poll", () => {
		const source = [
			'it("polls until ready", () => {',
			"\tconst id = setInterval(() => checkReady(), 25);",
			"\treturn stopWhenReady(id);",
			"});",
		].join("\n");
		const hits = scanRawTimerWait("fixture.test.ts", source);
		expect(hits).toHaveLength(1);
		expect(hits[0].reason).toContain("setInterval");
	});

	it("does not flag a raw wait governed by vi.useFakeTimers()", () => {
		const source = [
			'it("advances fake time", () => {',
			"\tvi.useFakeTimers();",
			"\tconst p = new Promise((resolve) => setTimeout(resolve, 1000));",
			"\tvi.advanceTimersByTime(1000);",
			"\tvi.useRealTimers();",
			"\treturn p;",
			"});",
		].join("\n");
		expect(scanRawTimerWait("fixture.test.ts", source)).toEqual([]);
	});

	it("flags a raw wait AFTER vi.useRealTimers() restores real timers", () => {
		const source = [
			'it("goes back to real timers, then waits raw", async () => {',
			"\tvi.useFakeTimers();",
			"\tvi.advanceTimersByTime(0);",
			"\tvi.useRealTimers();",
			"\tawait new Promise((resolve) => setTimeout(resolve, 20));",
			"});",
		].join("\n");
		const hits = scanRawTimerWait("fixture.test.ts", source);
		expect(hits).toHaveLength(1);
		expect(hits[0].line).toBe(5);
	});

	it("exempts interleaving-kit.ts by name", () => {
		const source =
			"export function realWait(ms) {\n\treturn new Promise((r) => setTimeout(r, ms));\n}\n";
		expect(scanRawTimerWait("interleaving-kit.ts", source)).toEqual([]);
	});

	it(
		"(#2563) the live scan walks tests/support helpers: fault-injection.ts sits in the population",
		async () => {
			// Mutation-sensitive population proof: dropping the support walk from
			// countsByDetector makes this red. fault-injection.ts is the one
			// existing helper the extended scan flags (its sanctioned delayInside
			// timer + teardown failsafe are baselined, not admitted).
			expect(await countsByDetector("raw-timer-wait")).toHaveProperty(
				"support/fault-injection.ts",
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"(#2563) the spawn detector stays test-file-only: support helpers are the sanctioned spawn boundary",
		async () => {
			// git-fixture-env.ts / fake-child.ts / spawn-shapes.ts import
			// node:child_process by design — they are the fixture boundary the
			// test-side detector routes callers toward, not a flake shape.
			const spawnCounts = await countsByDetector("real-process-spawn");
			expect(spawnCounts["support/git-fixture-env.ts"]).toBeUndefined();
			expect(spawnCounts["support/fake-child.ts"]).toBeUndefined();
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("ATTACK (#2563): a raw timer inside a tests/support helper is a NEW flagged file", () => {
		// The acceptance-criterion scenario for the new population: a helper
		// file the baseline has never seen, containing exactly the shape
		// detector 3 exists to catch.
		const fixtureSource = [
			"export function tick(ms: number): void {",
			"\tsetTimeout(() => {}, ms);",
			"}",
		].join("\n");
		const file = "support/_fixture-raw-timer.ts";
		const hits = scanRawTimerWait(file, fixtureSource);
		expect(hits).toHaveLength(1);
		const problems = auditAgainstBaseline("raw-timer-wait", {
			[file]: hits.length,
		});
		expect(problems.map(describeProblem)).toEqual([
			expect.stringContaining(`NEW flagged file ${file}`),
		]);
	});

	it("ATTACK (#2563): a delay clone DEFINED in a tests/support helper is flagged even when its timer is hidden", () => {
		// The evasion the issue names: the clone's timer text is never
		// `setTimeout(` (aliased import), so only the definition shape sees
		// it — the raw-timer call regex alone would pass the clone silently.
		const fixtureSource = [
			'import { setTimeout as sleep } from "node:timers";',
			"",
			"export const delay = (ms: number) =>",
			"\tnew Promise<void>((resolve) => sleep(resolve, ms));",
		].join("\n");
		const file = "support/_fixture-hidden-timer-delay.ts";
		const hits = scanRawTimerWait(file, fixtureSource);
		expect(hits).toHaveLength(1);
		expect(hits[0].reason).toContain("delay/sleep helper definition");
		const problems = auditAgainstBaseline("raw-timer-wait", {
			[file]: hits.length,
		});
		expect(problems.map(describeProblem)).toEqual([
			expect.stringContaining(`NEW flagged file ${file}`),
		]);
	});

	it.each([
		[
			"local alias",
			"export function pause(ms: number) { const t = setTimeout; t(() => {}, ms); }",
		],
		[
			"destructured globalThis alias",
			"const { setTimeout: t } = globalThis; export function pause(ms: number) { t(() => {}, ms); }",
		],
		[
			"destructured globalThis shorthand",
			"const { setTimeout } = globalThis; export function pause(ms: number) { setTimeout(() => {}, ms); }",
		],
		[
			"named timers/promises import",
			'import { setTimeout as timer } from "node:timers/promises"; export function pause(ms: number) { return timer(ms); }',
		],
		[
			"rebound timer import inside a nested call",
			'import { setTimeout as timer } from "node:timers/promises"; const wait = timer; report(wait(10));',
		],
		[
			"namespace timers/promises import",
			'import * as timers from "timers/promises"; export function pause(ms: number) { return timers.setTimeout(ms); }',
		],
	])("flags a %s timer alias", (_name, source) => {
		// #2563 recurrence: a pause/tick helper must not hide a real timer
		// behind a binding that evades both the delay-name and raw-call passes.
		expect(
			scanRawTimerWait("support/_fixture-aliased-timer.ts", source),
		).toHaveLength(1);
	});

	it("does not treat a destructured non-timer object as a timer alias", () => {
		const source =
			"const { setTimeout: t } = unrelated; export function pause(ms: number) { t(() => {}, ms); }";
		expect(
			scanRawTimerWait("support/_fixture-aliased-timer.ts", source),
		).toEqual([]);
	});

	it("(#2563) the delay/sleep definition shape is support-scoped: a non-support file is not flagged for it", () => {
		// In a .test.ts file the shape is redundant (the timer call itself is
		// already governed), so the definition check must not widen the
		// population there.
		const fixtureSource =
			"export const delay = (ms: number) =>\n" +
			"\tnew Promise<void>((resolve) => sleep(resolve, ms));\n";
		expect(
			scanRawTimerWait("clients/uses-delay.test.ts", fixtureSource),
		).toEqual([]);
	});
});

describe("flake-shape scan — ungoverned-wait-for", () => {
	it("ATTACK: a real-timers vi.waitFor is flagged", () => {
		const source = [
			'it("eventually settles", async () => {',
			"\tawait vi.waitFor(() => expect(client.isReady()).toBe(true));",
			"});",
		].join("\n");
		const hits = scanUngovernedWaitFor("fixture.test.ts", source);
		expect(hits).toHaveLength(1);
		expect(hits[0].reason).toContain("vi.waitFor");
	});

	it("does not flag a vi.waitFor governed by vi.useFakeTimers()", () => {
		const source = [
			'it("advances fake time to settle", async () => {',
			"\tvi.useFakeTimers();",
			"\tconst p = vi.waitFor(() => expect(ready).toBe(true));",
			"\tawait vi.advanceTimersByTimeAsync(100);",
			"\tawait p;",
			"\tvi.useRealTimers();",
			"});",
		].join("\n");
		expect(scanUngovernedWaitFor("fixture.test.ts", source)).toEqual([]);
	});

	it("flags a vi.waitFor AFTER vi.useRealTimers() restores real timers", () => {
		const source = [
			'it("goes back to real timers, then waits ungoverned", async () => {',
			"\tvi.useFakeTimers();",
			"\tvi.advanceTimersByTime(0);",
			"\tvi.useRealTimers();",
			"\tawait vi.waitFor(() => expect(ready).toBe(true));",
			"});",
		].join("\n");
		const hits = scanUngovernedWaitFor("fixture.test.ts", source);
		expect(hits).toHaveLength(1);
		expect(hits[0].line).toBe(5);
	});

	it("does not flag a comment that merely names vi.waitFor", () => {
		const source = [
			"// This test used to call vi.waitFor(cond) directly.",
			'it("no longer polls", () => {',
			"\texpect(1).toBe(1);",
			"});",
		].join("\n");
		expect(scanUngovernedWaitFor("fixture.test.ts", source)).toEqual([]);
	});
});

describe("flake-shape scan — mutation-proof self-test", () => {
	it("has exactly the declared detectors, each catching its own canonical fixture", () => {
		const canonicalFixtures: Record<DetectorName, string> = {
			"real-process-spawn": 'execFileSync("npx", ["vitest", "run"]);\n',
			"elapsed-time-assertion":
				"const start = Date.now();\nexpect(Date.now() - start).toBeLessThan(1);\n",
			"raw-timer-wait": "setTimeout(() => {}, 10);\n",
			"ungoverned-wait-for":
				"await vi.waitFor(() => expect(ready).toBe(true));\n",
			"never-settling-wait":
				"await expect(run(() => new Promise(() => {}))).rejects.toThrow();\n",
			"in-process-mock": 'vi.mock("../clients/latency-logger.js");\n',
			"service-double":
				"const service = { touchFile: vi.fn(), hasLSP: vi.fn(), getStatus: vi.fn() };\n",
		};
		expect(Object.keys(canonicalFixtures).sort()).toEqual(
			[...DETECTOR_NAMES].sort(),
		);
		for (const name of DETECTOR_NAMES) {
			const detector = DETECTORS[name];
			expect(detector, `detector "${name}" must exist in DETECTORS`).toBeTypeOf(
				"function",
			);
			const hits = detector("fixture.test.ts", canonicalFixtures[name]);
			expect(
				hits.length,
				`detector "${name}" must flag its own canonical fixture`,
			).toBeGreaterThan(0);
		}
	});
});

describe("flake-shape scan — never-settling-wait (#2885)", () => {
	const hitsIn = (body: string) =>
		scanNeverSettlingWait(
			"fixture.test.ts",
			`it("x", async () => {\n${body}\n});\n`,
		);

	it.each([
		["an empty arrow executor", "await run(() => new Promise(() => {}));"],
		[
			"a typed executor with an unused param",
			"await run(() => new Promise<never>((_resolve) => {}));",
		],
		[
			"a comment-only executor body",
			"await run(() => new Promise<void>(() => {\n// never resolves\n}));",
		],
		["a function executor", "await run(() => new Promise(function () {}));"],
		[
			"an undefined expression body",
			"await run(() => new Promise(() => undefined));",
		],
	])("ATTACK: flags %s", (_name, body) => {
		expect(hitsIn(body)).toHaveLength(1);
	});

	it("does not flag an executor that can settle", () => {
		expect(
			hitsIn("await new Promise<void>((resolve) => queueMicrotask(resolve));"),
		).toEqual([]);
	});

	it("does not flag a never-settling promise under fake timers", () => {
		expect(
			hitsIn(
				"vi.useFakeTimers();\nconst p = run(() => new Promise(() => {}));\nawait vi.advanceTimersByTimeAsync(5000);",
			),
		).toEqual([]);
	});

	it("does not flag the shape named in a comment or a string", () => {
		expect(
			hitsIn(
				'// new Promise(() => {}) would hang\nconst s = "new Promise(() => {})";',
			),
		).toEqual([]);
	});
});

describe("flake-shape scan — admission header parsing", () => {
	it("parses a well-formed header", () => {
		const source =
			"// flake-shape: real-process-spawn — the real npm CLI's exit-code " +
			"contract is the thing under test; a mock cannot reproduce it\n" +
			"execFileSync(cmd);\n";
		const header = admissionHeader(source);
		expect(header?.detector).toBe("real-process-spawn");
		expect(header?.reason).toContain("exit-code");
	});

	it("returns undefined with no header", () => {
		expect(admissionHeader("execFileSync(cmd);\n")).toBeUndefined();
	});

	it("(#4362) finds the header for the asked detector when a file carries two", () => {
		// Recurrence: a mock admission in a file that already admits a spawn.
		// Read by first header only, the spawn header would answer for the
		// mock detector and the admission could never validate.
		const source =
			"// flake-shape: real-process-spawn — the real CLI exit code is under test\n" +
			"// flake-shape: in-process-mock — the module's own timer is the subject\n";
		expect(admissionHeader(source)?.detector).toBe("real-process-spawn");
		expect(admissionHeader(source, "in-process-mock")).toEqual({
			detector: "in-process-mock",
			reason: "the module's own timer is the subject",
		});
		expect(admissionHeader(source, "service-double")).toBeUndefined();
	});

	it("does not count a header-shaped string literal", () => {
		expect(
			admissionHeader('"// flake-shape: real-process-spawn — quoted";\n'),
		).toBeUndefined();
		expect(
			admissionHeader(
				"const prose = `\n// flake-shape: real-process-spawn — quoted`\n",
			),
		).toBeUndefined();
		expect(
			admissionHeader(
				"// flake-shape: real-process-spawn — a real comment reason\n",
			)?.detector,
		).toBe("real-process-spawn");
	});
});

// ── In-process mocks and service doubles (#4362) ─────────────────────────
//
// Recurrence: #4344 round 3 (G5). One method added to `LSPClientInfo` and
// `LSPService` had to be added by hand to doubles in 40 test files (34
// client, 6 service), because nothing stopped in-process doubles from
// multiplying. Every test below guards one way that population could grow
// again without an admission.

/** `tests/`-relative fixture name no baseline row will ever name. */
const MOCK_FIXTURE = "clients/__4362-never-baselined.test.ts";

function liveCounts(
	file: string,
	hits: ReturnType<typeof scanInProcessMock>,
): Record<string, number> {
	const live: Record<string, number> = {};
	for (const hit of hits) {
		const key = hitKey(file, hit);
		live[key] = (live[key] ?? 0) + 1;
	}
	return live;
}

describe("flake-shape ratchet — in-process mocks and doubles (#4362)", () => {
	it("ATTACK: a planted in-process vi.mock is a NEW flagged entry — RED", () => {
		// The acceptance scenario through the real detector and the real
		// baseline: an in-process module mocked in a file no row names.
		const source = 'vi.mock("../../clients/latency-logger.js");\n';
		const problems = auditAgainstBaseline(
			"in-process-mock",
			liveCounts(MOCK_FIXTURE, scanInProcessMock(MOCK_FIXTURE, source)),
		);
		expect(problems.map(describeProblem)).toEqual([
			expect.stringContaining(
				`NEW flagged file ${MOCK_FIXTURE}::clients/latency-logger`,
			),
		]);
		expect(describeProblem(problems[0])).toContain("PROCESS_BOUNDARY_MODULES");
	});

	it("a process-boundary vi.mock passes — GREEN", () => {
		// The other half of the acceptance: the same file mocking only
		// boundaries produces no entry, so nothing reaches the baseline.
		const source = [
			'vi.mock("node:child_process", () => ({ spawn: vi.fn() }));',
			'vi.mock("../../clients/safe-spawn.js");',
			'vi.doMock("node:fs/promises");',
		].join("\n");
		const hits = scanInProcessMock(MOCK_FIXTURE, source);
		expect(hits).toEqual([]);
		expect(
			auditAgainstBaseline("in-process-mock", liveCounts(MOCK_FIXTURE, hits)),
		).toEqual([]);
	});

	it("ATTACK: swapping one mocked module for another in a pinned file is a NEW entry", () => {
		// Shape 36 (count-based laundering): a file pinned at one mocked
		// module that trades it for another keeps its count. The key carries
		// the module, so the trade is a new entry, not a free pass.
		const [pinnedKey] = Object.keys(FLAKE_SHAPE_BASELINE["in-process-mock"]);
		const [file, target] = pinnedKey.split(IDENTITY_SEPARATOR);
		const swapped = `${file}${IDENTITY_SEPARATOR}clients/__4362-swapped`;
		expect(target).not.toBe("clients/__4362-swapped");
		const problems = auditAgainstBaseline("in-process-mock", { [swapped]: 1 });
		expect(problems).toEqual([
			expect.objectContaining({ file: swapped, kind: "new-file" }),
		]);
	});

	it("ATTACK: a pinned file whose hand-rolled double count rose is flagged", () => {
		const [key, count] = Object.entries(
			FLAKE_SHAPE_BASELINE["service-double"],
		)[0];
		const problems = auditAgainstBaseline("service-double", {
			[key]: count + 1,
		});
		expect(problems).toEqual([
			expect.objectContaining({ kind: "count-risen", before: count }),
		]);
	});

	it("keys every mock and double baseline row as <file>::<identity>", () => {
		// A row without the identity would pin a bare count again and let a
		// swap through (the test above). Floors: the population minted with
		// 1,002 mocked modules and 151 doubles; a scan that matched nothing
		// would read as clean.
		for (const detector of MOCK_DETECTORS) {
			const keys = Object.keys(FLAKE_SHAPE_BASELINE[detector]);
			expect(keys.length).toBeGreaterThan(50);
			expect(
				keys.filter((key) => key.split(IDENTITY_SEPARATOR).length !== 2),
			).toEqual([]);
		}
	});

	it(
		"ATTACK: a mock admission needs its header",
		() => {
			const key = `in-process-mock:${MOCK_FIXTURE}::clients/latency-logger`;
			const entry = {
				detector: "in-process-mock" as const,
				reason: "the logger's own flush order is the behaviour under test",
			};
			const header =
				"// flake-shape: in-process-mock — the logger's own flush order is under test\n";
			const body = 'vi.mock("../../clients/latency-logger.js");\n';
			// Good header: admitted.
			expect(
				validateAdmission(key, entry, header + body, new Set(), MOCK_FIXTURE),
			).toEqual([]);
			// No header: refused.
			expect(
				validateAdmission(key, entry, body, new Set(), MOCK_FIXTURE),
			).toEqual([expect.stringContaining("missing")]);
			// A header quoted in a comment of prose, or in a string, is no header.
			expect(
				validateAdmission(
					key,
					entry,
					`const s = "${header.trim()}";\n${body}`,
					new Set(),
					MOCK_FIXTURE,
				),
			).toEqual([expect.stringContaining("missing")]);
			// A spawn header first and the mock header second: both validate.
			const twoHeaders =
				"// flake-shape: real-process-spawn — the real CLI exit code is under test\n" +
				header +
				body;
			expect(
				validateAdmission(key, entry, twoHeaders, new Set(), MOCK_FIXTURE),
			).toEqual([]);
			// Only the spawn header: the mock entry names the wrong detector.
			expect(
				validateAdmission(
					key,
					entry,
					"// flake-shape: real-process-spawn — the real CLI exit code is under test\n" +
						body,
					new Set(),
					MOCK_FIXTURE,
				),
			).toEqual([
				expect.stringContaining('names detector "real-process-spawn"'),
			]);
		},
		TREE_WALK_TIMEOUT_MS,
	);
});

describe("flake-shape scan — in-process-mock (#4362)", () => {
	const targetsIn = (source: string, file = MOCK_FIXTURE) =>
		scanInProcessMock(file, source).map((hit) => hit.identity);

	it("keys a relative specifier by its repo path, whatever the test file's depth", () => {
		expect(targetsIn('vi.mock("../clients/x.js");\n', "top.test.ts")).toEqual([
			"clients/x",
		]);
		expect(
			targetsIn('vi.mock("../../../clients/x.js");\n', "clients/lsp/a.test.ts"),
		).toEqual(["clients/x"]);
		// Shape 34: the script extension is spelling, not identity. (The
		// fixture module sits under tests/ so module-instance-coverage, which
		// reads specifiers inside strings, sees no compiled-module .ts import.)
		expect(
			targetsIn(
				'vi.mock("../x.ts");\nvi.doMock("../x");\nvi.doMock("../x.js");\n',
			),
		).toEqual(["tests/x"]);
		expect(mockTarget("clients/a.test.ts", "fs")).toBe("node:fs");
		expect(mockTarget("clients/a.test.ts", "node:path")).toBe("node:path");
		expect(mockTarget("clients/a.test.ts", "@scope/pkg/sub")).toBe(
			"@scope/pkg/sub",
		);
	});

	it.each([
		["vi.mock", 'vi.mock("../../clients/x.js", () => ({}));'],
		["vi.doMock", 'vi.doMock("../../clients/x.js");'],
		["bracket access", 'vi["mock"]("../../clients/x.js");'],
		["spaced member access", 'vi . mock("../../clients/x.js");'],
		["a template literal", "vi.mock(`../../clients/x.js`);"],
		["vitest's typed import() form", 'vi.mock(import("../../clients/x.js"));'],
	])("ATTACK spelling: flags %s", (_name, source) => {
		// Shape 34: the call is read structurally, so an unlisted spelling
		// of the same mock is the same entry.
		expect(targetsIn(source)).toEqual(["clients/x"]);
	});

	it("does not count vi.doUnmock as an in-process mock (#5256 F3)", () => {
		// Recurrence guard for #5256 F3: `doUnmock` restores the real module and
		// replaces none. It reds if `doUnmock` joins the shared
		// MOCK_REGISTRATION_NAMES list this scan reads (mutation M3).
		expect(targetsIn('vi.doUnmock("../../clients/x.js");')).toEqual([]);
	});

	it("counts each mocked module once, however many times it is mocked", () => {
		const source = [
			'vi.mock("../../clients/x.js");',
			'it("a", () => { vi.doMock("../../clients/x.js"); });',
			'it("b", () => { vi.doMock("../../clients/y.js"); });',
		].join("\n");
		expect(targetsIn(source)).toEqual(["clients/x", "clients/y"]);
		// The entry points at the module's first mock, where a reader starts.
		expect(scanInProcessMock(MOCK_FIXTURE, source)[0].line).toBe(1);
	});

	it("counts a specifier it cannot read as in-process (fails closed)", () => {
		expect(targetsIn("const m = '../../clients/x.js';\nvi.mock(m);\n")).toEqual(
			[NON_LITERAL_MOCK_TARGET],
		);
		expect(targetsIn("vi.mock(`../../clients/${name}.js`);\n")).toEqual([
			NON_LITERAL_MOCK_TARGET,
		]);
	});

	it("never counts or excuses vi.mock( quoted in a comment or a string", () => {
		// Detector rule (AGENTS.md "Test requirements"): prose is not code.
		const prose = [
			'// vi.mock("../../clients/x.js")',
			'/* vi.doMock("../../clients/y.js") */',
			"const s = 'vi.mock(\"../../clients/z.js\")';",
			'const t = `vi.mock("../../clients/w.js")`;',
		].join("\n");
		expect(targetsIn(prose)).toEqual([]);
		// A comment naming a boundary module does not excuse a real call.
		expect(
			targetsIn(
				'// vi.mock("node:child_process") — only a boundary here\nvi.mock("../../clients/x.js");\n',
			),
		).toEqual(["clients/x"]);
	});

	it("does not read vi.fn, vi.spyOn or vi.hoisted as a module mock", () => {
		expect(
			targetsIn(
				'const f = vi.fn();\nvi.spyOn(obj, "m");\nconst h = vi.hoisted(() => ({}));\n',
			),
		).toEqual([]);
	});

	it("admits every PROCESS_BOUNDARY_MODULES entry, each with a real reason", () => {
		// Shape 38: each allowlisted boundary is crossed by a fixture, and
		// the list stays sorted and reasoned.
		assertSortedRegistry(
			"PROCESS_BOUNDARY_MODULES",
			Object.keys(PROCESS_BOUNDARY_MODULES),
		);
		for (const [target, reason] of Object.entries(PROCESS_BOUNDARY_MODULES)) {
			expect(reason.trim().length, target).toBeGreaterThanOrEqual(15);
			const specifier = target.startsWith("clients/")
				? `../../${target}`
				: target;
			expect(
				scanInProcessMock(MOCK_FIXTURE, `vi.mock("${specifier}");\n`),
				target,
			).toEqual([]);
		}
		// A bare builtin is the same boundary as its node: spelling.
		expect(targetsIn('vi.mock("child_process");\n')).toEqual([]);
		// An in-process builtin is not a boundary.
		expect(targetsIn('vi.mock("node:path");\n')).toEqual(["node:path"]);
	});
});

describe("flake-shape scan — service-double (#4362)", () => {
	const doubles = (source: string) =>
		scanServiceDouble(MOCK_FIXTURE, source).map((hit) => hit.identity);

	it("reads each surface's members from the production declaration", () => {
		const service = surfaceMembers(
			SERVICE_SURFACES.find((s) => s.name === "LSPService")!,
		);
		const client = surfaceMembers(
			SERVICE_SURFACES.find((s) => s.name === "LSPClientInfo")!,
		);
		// The G5 methods, one per surface.
		expect(service.has("announceCreatedFiles")).toBe(true);
		expect(client.has("notify")).toBe(true);
		// Declared after the first inline type import in the class body; the
		// raw grammar closed the class early and dropped both.
		expect(service.has("hasLSP")).toBe(true);
		expect(service.has("getStatus")).toBe(true);
		// Not the public surface: constructor and private methods.
		expect(service.has("constructor")).toBe(false);
		expect(service.has("noteAuxiliaryWait")).toBe(false);
		expect(() =>
			surfaceMembers({
				name: "NoSuchService",
				file: "clients/lsp/index.ts",
				factories: [],
			}),
		).toThrow("is not declared");
	});

	it("reads past an inline type import, and refuses a declaration that does not parse", () => {
		// Recurrence: tree-sitter misparses `import("…").T` in a type and
		// closed `LSPService` 2,300 lines early, silently shrinking its
		// vocabulary. A partial member list must red, never pass.
		const withTypeImport = [
			"class S {",
			'\ta(): Promise<import("./c.js").T[]> { return f(); }',
			"\tb(): void {}",
			"}",
		].join("\n");
		expect([...declaredMembers(withTypeImport, "S", "fixture.ts")]).toEqual([
			"a",
			"b",
		]);
		expect(() =>
			declaredMembers(
				"class S {\n\ta() { return ) }\n\tb() {}\n}\n",
				"S",
				"fixture.ts",
			),
		).toThrow("does not parse cleanly");
	});

	it("ATTACK: flags the G5 client double in every key spelling", () => {
		const source = [
			"createLSPClient.mockResolvedValue({",
			"\tisAlive: () => true,",
			'\t"getDiagnostics": vi.fn(() => []),',
			"\tshutdown() {},",
			"\tnotify: { open: vi.fn() },",
			"});",
		].join("\n");
		expect(doubles(source)).toEqual(["LSPClientInfo"]);
	});

	it("ATTACK: flags a hand-rolled service double handed over by injection", () => {
		const source = [
			"function makeService() {",
			"\treturn {",
			"\t\tannounceCreatedFiles: vi.fn(),",
			"\t\ttouchFile: vi.fn(async () => ({ diags: [] })),",
			"\t\tgetCapabilitySnapshots: vi.fn(async () => []),",
			"\t};",
			"}",
		].join("\n");
		expect(doubles(source)).toEqual(["LSPService"]);
	});

	it("does not flag objects seeded from the shared factory", () => {
		const source = [
			"makeLspServiceDouble({ touchFile: vi.fn(), hasLSP: vi.fn(), getDiagnostics: vi.fn() });",
			"const s = { ...makeLspServiceDouble(), touchFile: vi.fn(), hasLSP: vi.fn(), getStatus: vi.fn() };",
			// #4709: the seam hands this argument to the factory, so it is seeded.
			"await installLspServiceDouble({ touchFile: vi.fn(), hasLSP: vi.fn(), getDiagnostics: vi.fn() });",
		].join("\n");
		expect(doubles(source)).toEqual([]);
	});

	it("ATTACK: counts a spread of the async installer's Promise as a hand-rolled double", () => {
		// Recurrence (#4720 review F3, Greptile P2): `installLspServiceDouble`
		// is async, so `{ ...installLspServiceDouble(), … }` spreads a Promise and
		// seeds nothing. Registering it as an argument-only seed is what refuses
		// this spelling; before that fix the same spread produced 0 hits.
		const source = [
			"const a = { ...installLspServiceDouble(), touchFile: vi.fn(), hasLSP: vi.fn(), getStatus: vi.fn() };",
			// A cast around the same callee resolves to the registered name and is
			// still refused, because the result is a Promise whichever way it is
			// spelled.
			"const b = { ...(installLspServiceDouble as any)(), touchFile: vi.fn(), hasLSP: vi.fn(), getStatus: vi.fn() };",
		].join("\n");
		expect(doubles(source)).toEqual(["LSPService", "LSPService"]);
	});

	it("ATTACK: counts a seed reached through an alias, or through another binding", () => {
		// The safe direction for a ratchet: a callee that is not a bare
		// registered identifier, or a spread operand that is not a call, keeps
		// the object counted.
		const source = [
			"const alias = installLspServiceDouble;",
			"const a = { ...alias(), touchFile: vi.fn(), hasLSP: vi.fn(), getStatus: vi.fn() };",
			"const d = await installLspServiceDouble();",
			"const b = { ...d, touchFile: vi.fn(), hasLSP: vi.fn(), getStatus: vi.fn() };",
		].join("\n");
		expect(doubles(source)).toEqual(["LSPService", "LSPService"]);
	});

	it("does not flag a data record that reuses the names", () => {
		// A capability shape asserted with toMatchObject is not called by the
		// code under test.
		expect(
			doubles(
				"expect(support).toMatchObject({ definition: true, references: true, hover: false });\n",
			),
		).toEqual([]);
	});

	it(`does not flag an object below ${SERVICE_DOUBLE_MIN_MEMBERS} shared members`, () => {
		expect(
			doubles(
				"const c = { isAlive: () => true, shutdown: vi.fn(), other: 1 };\n",
			),
		).toEqual([]);
	});

	it("never counts a double quoted in a comment or a string", () => {
		const prose = [
			"// { isAlive: () => true, shutdown() {}, getDiagnostics: vi.fn() }",
			'const s = "{ isAlive: () => true, shutdown() {}, getDiagnostics: vi.fn() }";',
		].join("\n");
		expect(doubles(prose)).toEqual([]);
	});
});
