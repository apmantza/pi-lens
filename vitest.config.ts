import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defineConfig } from "vitest/config";
import { BalancedShardSequencer } from "./scripts/lib/balanced-shard-sequencer.mjs";
import {
	formatTestWorkerBudget,
	resolveTestWorkerBudget,
} from "./scripts/lib/worker-budget.mjs";

/** Keep Vitest's filesystem module cache isolated per worktree (#5206). */
export function resolveVitestCacheDir(worktreeRoot: string): string {
	return path.join(path.resolve(worktreeRoot), ".vitest-cache");
}

// Applies to globalSetup as well as workers: ordinary tests never install tools.
process.env.PI_LENS_DISABLE_TOOL_INSTALL ??= "1";
process.env.PI_LENS_TMP_HYGIENE_RUN_ID ??= `${Date.now()}-${process.pid}`;

// #4673: pin jiti's fs cache off for the pre-fork process too. pi's loader
// mkdirs `path.join(os.tmpdir(), "jiti")` in-process on the first by-path
// extension load -- its `createJiti(import.meta.url, …)` call at
// `@earendil-works/pi-coding-agent/dist/core/extensions/loader.js:477` -- and
// the tmp-root census then judges it as a #4560 fixture sibling. Workers force
// the same pair in `tests/support/vitest-setup.ts` before any test module
// loads; this copy reaches globalSetup and every child forked ahead of the
// first worker, forced here for the same reason (an ambient value would put
// the sibling back). `tests/config/tmp-fixture-hygiene.test.ts` pins this
// file's half and drives the load.
process.env.JITI_FS_CACHE = "0";
process.env.JITI_CACHE = "0";

// #4019: GitHub's Windows runner exposes TEMP as an 8.3 short path
// (`C:\Users\RUNNER~1\...`), but production canonicalizes through
// `realpath.native`, which answers the long spelling (`...\runneradmin\...`).
// A fixture made under `os.tmpdir()` and the path the product reports for it
// then differ by spelling alone: ~25 Windows-lane tests asserted the short
// form and read the long one. Pin the tmp env to the long spelling of the SAME
// directory before any worker forks (they inherit `process.env`), so the 454
// raw `mkdtemp(os.tmpdir())` callers and the product agree. Same directory,
// never a relocation (AGENTS.md: do not move the harness home via TEMP).
// SonarCloud typescript:S5443 flags the two assignments below; this file is
// classified as a test file in sonar-project.properties for that reason.
if (process.platform === "win32") {
	try {
		const longTmp = fs.realpathSync.native(os.tmpdir());
		process.env.TEMP = longTmp;
		process.env.TMP = longTmp;
	} catch {
		// Unresolvable tmpdir: keep the runner's own spelling.
	}
}

// Background coding agents get worktrees under .claude/worktrees/ — vitest's
// default exclude covers node_modules/.git/dist but NOT those, so a "full
// suite" run in the main tree silently swept every agent's IN-PROGRESS
// worktree tests too (seen 2026-07-11: 40+ phantom failures, all from
// half-finished branches in sibling worktrees).
const sharedExclude = [
	"**/node_modules/**",
	"**/dist/**",
	"**/.{git,cache,output,temp}/**",
	// Stryker keeps in-place backups and sandboxes under the project (#2758).
	"**/.stryker-tmp/**",
	"**/.stryker/**",
	"**/.claude/**",
	// Probe homes (.probe-home/) can hold a whole worktree when a probe ran a
	// worktree-creating script under HOME=.probe-home; a path-filtered run (the
	// pre-push selection) collected a merged PR's stale copy (2026-10-08: 24
	// phantom reds blocked a push).
	"**/.probe-home/**",
	// Fixture projects carry *.test.ts files that belong to the FIXTURE's own
	// toolchain (e.g. the native-TS7/Vitest fixture the live integration suite
	// copies out and type-checks) — they are inputs, not repo tests, and fail
	// when collected here (#1412 PR #1433 CI).
	"tests/fixtures/**",
	// The live suite's copied-out temp projects (gitignored, cleaned in
	// afterAll, but a mid-run collection race must not pick them up).
	"tests/native-ts7-live-*/**",
];

// The two slow real-process files `npm run test:integration` runs on their own.
// `npm run test:unit` is the complement, and the switch has to live here: every
// project below sets its own `exclude`, which REPLACES the root/CLI value
// outright, so a `vitest run --exclude <file>` on the command line is silently
// ignored (it was, from #1101 until 2026-08-06). npm exports the script name it
// is running, and that survives the with-test-lock wrapper identically on every
// OS — unlike an inline `FOO=1 …` prefix, which cmd.exe cannot parse.
// `test:integration` names these same two files positionally in package.json
// (a positional filter DOES survive) — keep the two lists in step.
// EXPORTED so tests/config/lsp-spawn-heavy-coverage.test.ts can count these
// files as scanned under `test:unit`, where this list is removed from
// collection (#5227 round 3).
export const integrationInclude = [
	"tests/clients/lsp/integration.test.ts",
	"tests/index-integration.test.ts",
];
const unitOnlyExclude =
	process.env.npm_lifecycle_event === "test:unit" ? integrationInclude : [];

/**
 * The run-level setup arms. EXPORTED (#3104 review F2) so
 * tests/support/tests-tree-write-guard.test.ts can assert membership: every
 * arm here is a guard whose absence is silent — delete a row and the guard's
 * own unit tests stay green while the guard stops running for the whole suite.
 */
export const sharedGlobalSetup = [
	"./tests/support/check-build-freshness.ts",
	"./tests/support/prewarm-grammars.ts",
	// After check-build-freshness: the seed analyze runs the in-place build.
	"./tests/support/prewarm-tool-home.ts",
	"./tests/support/git-config-guard-setup.ts",
	// Last: every earlier step (the in-place build, the grammar prewarm, the
	// tool-home seed) has finished, so the baseline this guard snapshots is the
	// tree the test files will actually walk (#3082).
	"./tests/support/tests-tree-write-guard-setup.ts",
];

const sharedSetupFiles = ["./tests/support/vitest-setup.ts"];

// Fork concurrency and per-fork heap ceiling both come from ONE resolver
// (scripts/lib/worker-budget.mjs), which sizes them against the host's
// real memory. Before #2042 they were two constants tuned on a 32-core / 68 GB
// dev host and applied verbatim to CI, where `maxWorkers` fell back to
// vitest's `availableParallelism() - 1` and bounded worker COUNT while per-fork
// peak RSS — the axis that actually grows, and native rather than V8 heap — was
// bounded by nothing. That is how the Unit-tests job got SIGKILLed (exit 137)
// with no failing assertion. Local runs keep the measured 2026-07-29 posture
// (8 forks ≈ 40s / 9-11 GB peak RSS; 6 forks ≈ 44s / 8 GB); memory-constrained
// local runs still use PI_LENS_TEST_MAX_WORKERS=6. A host with more than 16
// logical CPUs is capped at those 8 forks (LOCAL_WORKER_CAP) rather than half
// its cores.
const testHost = {
	totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
	cpus: os.availableParallelism?.() ?? os.cpus().length,
	ci: Boolean(process.env.CI),
	workerOverride: Number(process.env.PI_LENS_TEST_MAX_WORKERS) || undefined,
	heapOverride: Number(process.env.PI_LENS_TEST_WORKER_HEAP_MB) || undefined,
};
const testBudget = resolveTestWorkerBudget(testHost);
if (testHost.ci) {
	// One line naming the host and the decision. Without it an exit 137 says
	// nothing about what the run was allowed to use.
	console.log(formatTestWorkerBudget(testHost, testBudget));
}

const sharedMaxWorkers = testBudget.maxWorkers;

// Worker heap headroom (#2042 note first: this ceiling is now DERIVED from the
// host by the budget resolver above, not the flat 4096 that the paragraph below
// describes — on a 68 GB dev host it still resolves to 4096, so the reasoning
// stands unchanged there; on a small CI runner it shrinks, and a fork that
// blows the smaller ceiling dies with Node's own heap-limit report naming the
// FILE, which is a far better failure than the OS killing the whole run).
//
// The full suite occasionally died with a "Worker
// exited unexpectedly" + a `node::GetNodeReport` dump. That report is emitted
// by Node's OWN fatal-error handler (V8 heap-limit reached) — an external OS
// OOM-kill SIGKILLs with no dump — so the crash is a single long-lived worker
// hitting its own V8 heap ceiling, not system memory exhaustion (32-core /
// 68 GB host). With `isolate: true` (vitest's default) each worker's module
// registry is reset per file, so the native addons (the many tree-sitter
// grammars + @ast-grep/napi) are re-loaded and re-compiled file after file.
// CORRECTION (#2042, measured 2026-08-25): this paragraph used to say those
// buffers "accumulate in the reused worker". They do not — Vitest 4's forks
// pool with `isolate: true` spawns a FRESH child process per test file (20
// files at `maxWorkers: 1` produced 20 distinct pids), so a fork's peak is its
// own file's peak and nothing carries over. The cost is per-file, not
// cumulative; it is simply large for the tail (p99 1405 MB, max 2267 MB).
// `execArgv` passes --max-old-space-size to every spawned worker.
// Tune via PI_LENS_TEST_WORKER_HEAP_MB. NOTE: Vitest 4
// flattened the config — `execArgv` is a direct `test` field (the v3
// `poolOptions.forks.execArgv` nesting no longer exists and is silently
// ignored).
//
// #6553: on Node 22 `AsyncLocalStorage` runs on a promise hook, and each storage a
// `vi.resetModules()` leaves enabled taxes every later promise. The flag gives the
// workers the implementation Node 24 uses by default. Only Node 22 gets it: Node 24
// does not register the flag. The two differ where a storage is disabled or exited,
// and production on Node 22 runs without the flag, so three set
// PI_LENS_TEST_ASYNC_HOOKS=1 and run as users do: `unit-tests-windows` (its files, on
// every pull request), the daily sonar-coverage.yml and the weekly
// unit-windows-nightly.yml (the full suite each).
const useAsyncContextFrame =
	process.versions.node.split(".")[0] === "22" &&
	process.env.PI_LENS_TEST_ASYNC_HOOKS !== "1";
const sharedExecArgv = [
	`--max-old-space-size=${testBudget.heapMb}`,
	...(useAsyncContextFrame ? ["--experimental-async-context-frame"] : []),
];

// Tier 1 fix (#902): these files all transitively drive real tree-sitter
// grammar parses (via clients/review-graph/builder.js or the project-diagnostics
// scanner), and `isolate: true` (required — see above, and removing it
// reintroduces the V8 heap-ceiling crash) means each test FILE gets a fresh
// module registry, so the native grammar addons get re-loaded/re-compiled
// per file rather than once per worker. Grammar prewarm
// (tests/support/prewarm-grammars.ts) only pre-fetches the wasm BYTES to
// disk — it does nothing to stop several of these files re-compiling their
// grammars concurrently once spread across forks under the default
// `maxWorkers: "50%"`. That contention was intermittently blowing past the
// fork teardown deadline ("Timeout terminating forks worker") even though
// every test in the file had already passed. Carving this glob into its own
// project with a small capped `maxWorkers` bounds how many of these heavy
// files compile grammars at once, without reducing parallelism for the rest
// of the suite (which keeps its existing `maxWorkers: "50%"` in the
// "default" project below).
const grammarHeavyInclude = [
	"tests/clients/module-report-call-graph.test.ts",
	"tests/clients/project-diagnostics/scanner.test.ts",
	"tests/clients/review-graph/extract-symbols.test.ts",
	"tests/clients/review-graph/rebuild-cost.test.ts",
	"tests/clients/review-graph/shared-extraction-ir.test.ts",
	"tests/clients/review-graph/tsconfig-paths.test.ts",
	// #1089: these two co-load most of the grammar set (incl. the heavy
	// swift/cpp/kotlin/csharp four) for the call-graph fixture matrices —
	// the exact #255/#902 contention shape this project exists to bound.
	"tests/clients/tree-sitter-call-graph.test.ts",
	// #3801: 1.3 GB peak RSS, and two concurrent tsc processes of 2.0 GB each. A
	// file of 1.4 GB in the default project got the CI job killed (#2074, exit 137).
	"tests/config/lsp-method-census.test.ts",
	"tests/config/strictness-ratchet.test.ts",
];

// Tier 2 fix (#902): event-loop *occupancy* guards (measureMaxSyncBlockMs —
// see tests/support/perf-harness.ts) measure the longest synchronous stretch
// the code under test holds the loop, via an independent setImmediate
// sampler. That sampler is a real event-loop citizen: it only gets scheduled
// when the OS actually gives this process a turn. Under the "default"
// project's `maxWorkers: "50%"` — dozens of sibling forks doing grammar
// compiles, `ast-grep`/biome child-process spawns, and LSP server smoke
// tests all competing for cores — the sampler itself can be descheduled for
// a while, which the guard cannot tell apart from the code under test
// actually blocking. That's a scheduling-jitter false positive, not the
// regression the guard exists to catch (confirmed 2026-07-31: both files
// pass cleanly and repeatedly run solo; they only fail mid-"default"-project
// full-suite runs, alongside grammar/CLI-heavy sibling files). Widening the
// ms threshold can't absorb this without also hiding the real ~800ms+
// non-yielding-walk regression the tests guard against (#188/#191/#192) —
// so, same fix shape as the grammar-heavy project above: reduce how much
// sibling-fork noise coincides with the *measurement window* itself, not
// how tolerant the measurement is. A capped, phased-last project means by
// the time these run, the default project's fork storm (and grammar-heavy's
// smaller one) has already fully drained, so the sampler only ever
// contends with (at most) one other file in this group.
const timingSensitiveInclude = [
	"tests/clients/cooperative-budget.test.ts",
	"tests/clients/instance-registry-lock.test.ts",
	"tests/clients/loop-block-stall-discrimination.test.ts",
	// Workspace-edit planning also uses the independent occupancy sampler; keep
	// its measurement window out of the default fork storm while the guard still
	// catches a genuinely non-yielding planner. #1081 additionally showed the
	// sampler gap alone could not tell a descheduled worker apart from a real
	// block, so the test now asserts a CPU-time budget as well — but CPU time is
	// NOT contention-proof here either: on Windows this payload is ~400
	// realpathSync.native calls (clients/path-utils.ts normalizeFilePath) whose
	// SYSTEM time is charged to this process and does inflate under load. Both
	// numbers therefore need this project's quiet measurement window.
	// Same measureMaxSyncBlockMs sampler + same contention-starvation flake
	// (observed 2026-07-31: cold buildOrUpdateGraph blew the 300ms budget at
	// ~82s under a full-suite fork storm, exhausting its retry:2). Its
	// existing retry isn't enough on its own; phasing it here removes the
	// sibling-fork noise the sampler was actually measuring.
	"tests/clients/lsp/edits.test.ts",
	// 2026-08-12 (#1230): the remaining measureMaxSyncBlockMs users. The list
	// above had drifted — these files run the SAME independent setImmediate
	// sampler under the SAME default-project fork storm, so they carry the same
	// scheduling-jitter false-positive risk and belong in the same quiet phase;
	// they were simply never added. tests/config/timing-sensitive-coverage.test.ts
	// now derives the expected membership from the sampler import itself and
	// fails if a new sampler test lands outside this list (or an entry here goes
	// stale), so the drift cannot silently recur. Each entry below was verified
	// to import measureMaxSyncBlockMs from tests/support/perf-harness.ts:
	//   - lens-diagnostics-occupancy: diagnostics-run loop occupancy.
	//   - workspace-diagnostics-occupancy: workspace-wide diagnostics fan-out.
	//   - pipeline-snapshot-occupancy: snapshot assembly walks.
	//   (performance-report-occupancy sat here until #2886 round 2; its
	//   occupancy row is a real-clock sampler assertion, so it now runs in
	//   the fully serialized wall-clock-budget lane instead, beside its
	//   deterministic yield-count row.)
	//   - word-index-async-build: the async word-index build's yield behaviour.
	//   - ruby-drive-dirs: not named "-occupancy", but runs two sampler-based
	//     fail-then-pass screens over the Ruby drive-dir walk (#902 pattern).
	//   - review-graph-superseded-persist: holds a worker generation in a 400ms
	//     test-only suspension window while admitting its replacement. Two #1318
	//     CI flakes under the default fork storm showed that deterministic
	//     admission alone (#1329) does not make that window contention-proof.
	"tests/clients/lsp/ruby-drive-dirs.test.ts",
	"tests/clients/lsp/workspace-diagnostics-occupancy.test.ts",
	"tests/clients/pipeline-snapshot-occupancy.test.ts",
	"tests/clients/review-graph-retention.test.ts",
	"tests/clients/review-graph-superseded-persist.test.ts",
	"tests/clients/source-filter-async.test.ts",
	"tests/clients/source-walk-occupancy.test.ts",
	"tests/clients/source-walker-io-occupancy.test.ts",
	"tests/clients/word-index-async-build.test.ts",
	"tests/clients/word-index-cooperative-occupancy.test.ts",
	// #1137: the shared walk engine's directory-read occupancy screen. Same
	// sampler, and its fail-then-pass pair injects a busy-wait stall, so it
	// must not compete with a fork storm for CPU turns.
	"tests/clients/word-index-persist-occupancy.test.ts",
	// #1980: blocks the real event loop twice (a parked-thread futex wait, then
	// a busy spin of the same length) and asserts the two classify differently
	// on the CPU axis, reading process.cpuUsage through getEventLoopStats.
	// Under the default fork storm a busy spin gets descheduled and burns less
	// CPU than the wall time it held, which would make the compute case read as
	// a stall — contention, not a regression, so the cure is a quiet host, not
	// a looser assertion. timing-sensitive-coverage.test.ts derives this
	// membership from the process.cpuUsage marker and fails if it is absent.
	//
	// Read the `maxWorkers: 2` note below together with this entry. That note
	// rests the cap on the remaining members' own measurements; this file is a NEW one — three
	// cases that busy-spin a core for ~4.8s in total, which is exactly the
	// shape that starved a sibling's sampler at cap 2 before. Measured rather
	// than assumed when this landed: the full lane ran clean 4/4 at cap 2 with
	// this file in it (19 files, 118 tests, ~49s). If a sampler-based sibling
	// starts flaking here, this file is the first suspect and the cap is the
	// first lever.
	"tests/tools/lens-diagnostics-occupancy.test.ts",
];

// #1022 fix: the "workspace LSP winner" case in this file spawns a REAL
// ast-grep LSP child process and waits on its `initialize` handshake plus
// its first-document diagnostics — both bounded by ast-grep's own
// deliberately-generous initializeTimeoutMs (~15s, see clients/lsp/server.ts)
// because the first scan of a session compiles the full rule set (~350
// files incl. the CodeRabbit catalog). `client.waitForDiagnostics`
// (clients/lsp/client.ts) resolves SILENTLY on timeout rather than throwing,
// so under the "default" project's `maxWorkers: "50%"` fork storm — dozens
// of sibling forks doing grammar compiles and their own process spawns —
// CPU contention can starve this real spawn past its budget, and that
// starvation surfaces not as a timeout but as a false "diagnostic not
// found" assertion failure (confirmed via 2026-08-01 repro: solo run green
// every time, full-suite run intermittently red on exactly this case).
// Same fix shape as grammar-heavy/timing-sensitive above: phase this file
// into its own low-concurrency, later project so its real-LSP-spawn
// budget window never has to compete with the rest of the suite's fork
// storm for CPU turns. This removes the CONTENTION rather than just
// widening the timeout (see the companion budget-alignment fix in the test
// file itself, which corrects the timeout values to match ast-grep's own
// declared budget instead of a shorter invented constant — belt-and-braces,
// not a substitute for phasing).
// Membership is enforced, not conventional (#2344): tests/config/
// lsp-spawn-heavy-coverage.test.ts derives candidates from the real spawn
// seams (a bare `launchLSP(` call, a `getServerById(` registry spawn, or an
// import of the fake-LSP fixture) and fails when a spawning test lands
// outside this list without a documented exemption — or a member here
// silently goes stale.
const lspSpawnHeavyInclude = [
	"tests/clients/ast-grep-rule-precedence-followups.test.ts",
	// #6500: runPipeline, the real LSPService and a real stdio scripted-server
	// child; waits on a real handshake and a publish per file.
	"tests/clients/cascade-answer-before-cascade-6500.test.ts",
	// #1712/#4485: the cascade's live twin over a real classic TypeScript
	// server (opt-in, PI_LENS_INTEGRATION=1); three cascades each wait on
	// the wrapper's tsserver answers.
	"tests/clients/cascade-classic-ts-live.test.ts",
	// #5675: a real jdtls-shaped stdio server behind the production LSPService
	// and cascade; the re-ask is read off the wire (flake-shape admission).
	"tests/clients/cascade-retouch-push-only-5675.test.ts",
	// #4403 round 4: the cascade line through pi's turn path. Real fake-LSP
	// children (typescript, typos, Opengrep stand-ins) behind project command
	// overrides, one of them held 8 s before it answers; same contention
	// class as tests/tools/diagnostics-route-switch-matrix.test.ts.
	"tests/clients/cascade-unanswered-primary-4403.test.ts",
	"tests/clients/dispatch/runners/lsp-real-runner.test.ts",
	// #3968: the builtin shuck row's smoke — a real `shuck server` child driven
	// through the production LSP runner (real initialize handshake, real
	// diagnostics publish, one didChange round trip). Real child + real wire,
	// same #1022/#2332 contention class as its lane siblings.
	"tests/clients/dispatch/runners/shuck-lsp-smoke.test.ts",
	// #4476, #4493, #4507 and the sibling-worktree case (#3801: 4476 and 4507 were
	// split out of 4493): real git repositories and real fake-LSP children
	// driven through the tool_call/tool_result seams (flake-shape admission). All
	// four build their repositories and servers through
	// tests/support/head-move-resync-kit.ts, which starts a real fake-LSP child.
	"tests/clients/head-move-resync-4476.test.ts",
	"tests/clients/head-move-resync-4493.test.ts",
	"tests/clients/head-move-resync-4507.test.ts",
	"tests/clients/head-move-resync-sibling-worktree.test.ts",
	// #6369: a real touchFile send to the fake LSP child (flake-shape admission).
	"tests/clients/late-answer-drain-real-child.test.ts",
	// #5559: a real rust-analyzer child (skipped, with a named reason, when none
	// is runnable) loads a Cargo workspace, answers a control references call
	// (up to 90 s) and then the graph-position call — the #1022/#2332 shape of
	// its lane siblings.
	"tests/clients/lsp/cascade-rust-references-position-5559.integration.test.ts",
	"tests/clients/lsp/client-crash-logging.test.ts",
	"tests/clients/lsp/client-exit-cause-ledger.test.ts",
	"tests/clients/lsp/client-retention-process-scope.test.ts",
	// #5258: a codeAction the real fake-server child never answers (exit, ContentModified, a non-list), observed through the client and the re-verify verdict (flake-shape admission).
	"tests/clients/lsp/code-action-unanswered-5258.test.ts",
	// #4758: the production LSPService over a real stdio fake-server child that
	// pulls `workspace/configuration` after `initialized`; waits on a real
	// handshake and the answer's trace line, the same #1022/#2332 shape as its
	// lane siblings.
	"tests/clients/lsp/config-section-answers-4758.test.ts",
	// #3501: two real fake-server children (the second a respawn after the
	// first is SIGKILLed), each through a real initialize handshake, then a
	// first-diagnostics wait on the replacement — the #1022/#2332 shape.
	"tests/clients/lsp/crash-respawn-debounce-wire.test.ts",
	// #5835: the live twin of created-module-project-refresh-5835 over a real
	// classic TypeScript server (opt-in, PI_LENS_INTEGRATION=1); its rows wait on
	// the wrapper's tsserver answers, the same contention class as the cascade and
	// cross-file twins in this list.
	"tests/clients/lsp/created-module-classic-ts-live.test.ts",
	"tests/clients/lsp/created-module-project-refresh-5835.test.ts",
	// #4322: the production LSPService over two real stdio fake-server children
	// (a JSON primary and a typos auxiliary); waits on real handshakes and a
	// diagnostics round, the same #1022/#2332 shape as its lane siblings.
	// #1712 slice 2: the cross-file live twins over the same real classic
	// TypeScript server (opt-in, PI_LENS_INTEGRATION=1); each case waits on the
	// wrapper's handshake, its willRenameFiles answer and one diagnostics round
	// trip, the same contention class as the cascade twin above.
	"tests/clients/lsp/crossfile-classic-ts-live.test.ts",
	// #6538: a real fake-server child per case; the wire order is the subject.
	"tests/clients/lsp/deleted-document-close-6538.test.ts",
	"tests/clients/lsp/diagnostics-health-unavailable-primary-4322.test.ts",
	// #3405: its last describe spawns two real fake-server children through
	// `spawnFakeLspServer` and waits on a real initialize handshake before
	// asserting which notifications reached the server — the same #1022/#2332
	// contention class as its lane siblings.
	"tests/clients/lsp/did-save-notification.test.ts",
	// #5504: real effect-tsgo stub + fake-LSP native child through ClientRegistry.spawnClient (real-process-spawn admission); waits on two initialize handshakes.
	"tests/clients/lsp/effect-tsgo-initialize-fallback-5504.test.ts",
	"tests/clients/lsp/fake-lsp-server-parent-watchdog.test.ts",
	// #6104: a real client stores a real fixture server's publish, and the prune reads the keys it stored (flake-shape admission).
	"tests/clients/lsp/get-all-diagnostics-prune.test.ts",
	"tests/clients/lsp/integration.test.ts",
	"tests/clients/lsp/lean-real-smoke.test.ts",
	"tests/clients/lsp/liveness-probe-capability-gate.test.ts",
	"tests/clients/lsp/navigation-timeout.integration.test.ts",
	// #5700: one real fake-server child through the real LSPService; the
	// open-document cap is read off the server's trace of didOpen/didClose
	// (flake-shape admission).
	"tests/clients/lsp/open-document-budget-5700.test.ts",
	// #4786: a real `createLSPClient` over stdio fake-server children that publish
	// a finding then an unversioned empty; waits on real handshakes and debounce
	// windows, the same #1022/#2332 contention class as its siblings.
	"tests/clients/lsp/opengrep-late-empty-4786.test.ts",
	// #4787: a real fake-server child gates its first diagnostic on the
	// production didCreateFiles-before-didOpen ordering.
	"tests/clients/lsp/opengrep-new-file-4787.test.ts",
	// #4764: the production LSPService touch and a real `createLSPClient` over
	// stdio fake-server children that report a failed rule download
	// (`window/showMessage`) and then publish; waits on real handshakes and
	// debounce windows, the same #1022/#2332 contention class as its siblings.
	"tests/clients/lsp/opengrep-offline-config-failure.test.ts",
	// #4765: the live twin over the real Opengrep binary with the network cut
	// (skipped, with a named reason, when none is installed). It has no
	// launchLSP/getServerById marker, so the census cannot derive it (its known
	// marker gap); membership is by hand.
	"tests/clients/lsp/opengrep-offline-findings-4765.integration.test.ts",
	// #5151: the bytes of a PowerShell BOM file over a real fixture-server stdio
	// stream; the same #1022/#2332 handshake contention class as its lane siblings.
	"tests/clients/lsp/powershell-bom-wire-5151.integration.test.ts",
	// #6592: a real fake-server child per case; its late push is the subject.
	"tests/clients/lsp/pull-empty-standing-finding-6592.test.ts",
	// #4758: a real pyright-langserver child (skipped, with a named reason, when
	// none is installed) behind a real initialize handshake, then a first-
	// diagnostics wait of up to 30 s per case — the #1022/#2332 shape of its
	// lane siblings.
	"tests/clients/lsp/pyright-settings-effect-4758.integration.test.ts",
	// #5978: a real pyright-langserver child behind the real LSPService and a real
	// python3 venv (skipped, with a named reason, when either is missing); the
	// import verdict waits on pyright's own diagnostics, the same #1022/#2332 shape
	// as the pyright sibling above.
	"tests/clients/lsp/python-root-config-5978.integration.test.ts",
	"tests/clients/lsp/refresh-and-sync-kind.test.ts",
	"tests/clients/lsp/service-notify-inflight-throttle-real-stream.test.ts",
	// #4248: the unknown-trust project-local binary witness resolves a real
	// PATH entry through launchLSP; keep that child-spawn boundary phased here.
	"tests/clients/lsp/service-project-trust.test.ts",
	"tests/clients/lsp/service-rename-file.test.ts",
	// #6055: the clean-confirm gates read the client's push-finding record after a real publish stream (flake-shape admission).
	"tests/clients/lsp/silence-verdict-6055.test.ts",
	// #2556: spawns the fake server with a `--config` argument and reads the
	// client's registry row for that child (flake-shape admission,
	// real-process-spawn; the row is in flake-shape-baseline.json).
	"tests/clients/lsp/spawn-marker-containment-2556.test.ts",
	"tests/clients/lsp/teardown-logging.test.ts",
	// #4755: a real terraform-ls child (skipped when the binary is absent) behind
	// a real initialize handshake, then a first-diagnostics wait of up to 15 s per
	// case — the #1022/#2332 shape of its lane siblings.
	"tests/clients/lsp/terraform-ls-tfvars-language-id.test.ts",
	// #4532 gap 9: the server's own view of what it was sent only exists on a
	// real stdio wire to a real fake-server child; the initialize handshake is
	// the same #1022/#2332 shape as its lane siblings.
	"tests/clients/lsp/touch-debounce-content-gate.test.ts",
	// #4299: real wrapper compiler-resolution security witness.
	"tests/clients/lsp/tsserver-project-trust-wire.test.ts",
	// #4742 / #4535 slice 3b: a real pyright-langserver child behind the production
	// LSPService, after a HEAD move in a real git checkout (skipped, with a named
	// reason, when no pyright-langserver exists); the same #1022/#2332 shape as its
	// lane siblings.
	"tests/clients/lsp/unheld-module-pyright-4742.integration.test.ts",
	// #4320: the watched-files wire frames only exist on a real stdio connection
	// to a real fake-server child; the handshake is the same #1022/#2332 shape as
	// its lane siblings.
	// #5131: the recompile-on-notice clear exists only on a real stdio wire to a
	// real fake-server child; the handshake is the same #1022/#2332 shape as its
	// lane siblings.
	// #6524: one file's clear caused by another file's send exists only on a real
	// stdio wire to the fake-server child.
	"tests/clients/lsp/unsent-clear-6524.test.ts",
	"tests/clients/lsp/vue-primary-5957.test.ts",
	"tests/clients/lsp/watched-clear-5131.test.ts",
	"tests/clients/lsp/watched-files-created-4320.test.ts",
	"tests/clients/lsp/workspace-diagnostics-language-neutral.test.ts",
	"tests/clients/lsp/workspace-diagnostics-sweep-attribution.integration.test.ts",
	"tests/clients/memory-sampler-root-discriminator.test.ts",
	"tests/clients/memory-sampler.test.ts",
	"tests/clients/opaque-mutation-scan.test.ts",
	// #4765: `OpengrepServer.spawn` cases launch a real PATH stub that only stays
	// alive; no launchLSP/getServerById marker, so membership is by hand.
	"tests/clients/opengrep-rule-pack-4765.test.ts",
	// #3961: the `--lsp` cold-path witness spawns the real bin, which spawns
	// real LSP children (deno `lsp`, opengrep `lsp`, typos-lsp, ast-grep `lsp`)
	// for the file. The indirect spawn is invisible to this lane's marker census
	// (a bare `launchLSP(`, a `getServerById(` lookup, or the fake-LSP fixture
	// import) because the bin is a separate process, so the membership is stated
	// here by hand rather than pretended to be derived. The file runs once: the
	// default project excludes this list.
	// #4632 slice 7: the same cascade line through a REAL pi AgentSession, whose
	// next provider request carries it. The same fake-LSP children behind the
	// same project overrides, one held 8 s; the session adds pi's own turn loop
	// on top of the wait.
	"tests/index-4632-s7-turn-end-ordering.test.ts",
	// #4913: the marker project's TypeScript server is a real fake-LSP child the
	// extension spawns (tests/support/marker-lsp-project.ts), read off the marker
	// file; the census misses it because the test names no spawn seam itself.
	"tests/index-4913-no-lens-spawn.test.ts",
	// #5248: lsp_navigation rename, rename_file and executeCommand through a REAL
	// pi AgentSession over a real fake-LSP child; the commit gate reads the
	// verdicts the multi-file dispatch publishes.
	"tests/index-5248-lsp-navigation-apply-dispatch.test.ts",
	// #5552: real tool_result/dispatcher LSP wire traffic for mtime-preserving
	// shell writes.
	"tests/index-5552-lsp-resync-wire.test.ts",
	"tests/mcp/analyze-cli.test.ts",
	// #5700: the MCP child's language server is released on its own idle timer;
	// the read polls the server's trace on a real-clock deadline (shape 86,
	// flake-shape admission).
	"tests/mcp/lsp-resident-budget-5700.smoke.test.ts",
	// #5487: pilens_diagnostics through a real MCP child over a fake-LSP rust
	// server that announces loading and a failed workspace load.
	"tests/mcp/server.readiness-5487.test.ts",
	// #4300: the MCP witness crosses Lean's real initialize handshake.
	"tests/mcp/server.smoke-fallback-5014.test.ts",
	"tests/mcp/server.smoke.test.ts",
	// #4521: the nightly born-after-start phase run through the production
	// lsp_diagnostics handler and LSPService over real stdio fake-server
	// children (two project custom servers); waits on real handshakes and
	// polls to a deadline like #4320's and #4346's.
	"tests/scripts/smoke-tools-born-after-start.test.ts",
	// #4403: the LSP scripts' touch reading over the production
	// LSPService, with fake-server children for the official Docker server and
	// typos; waits on real handshakes like its lane siblings.
	"tests/scripts/touch-result.test.ts",
	"tests/support/fake-lsp-server.test.ts",
	// #4403: the diagnostics route matrix. Real fake-LSP children (the JSON
	// server, typos and an Opengrep stand-in, project command overrides) behind
	// pi's hooks and tools, plus a real MCP server child per column; waits on
	// real handshakes and pull rounds like #4320's. The MCP bin receives the
	// fixture path, so the marker census cannot see that half; stated here by
	// hand like analyze-cli above. #3801: the 13 columns run from five
	// `-cols-N` files so the sequencer can balance them; the route scan stays here.
	"tests/tools/diagnostics-route-switch-matrix-cols-1.test.ts",
	"tests/tools/diagnostics-route-switch-matrix-cols-2.test.ts",
	"tests/tools/diagnostics-route-switch-matrix-cols-3.test.ts",
	"tests/tools/diagnostics-route-switch-matrix-cols-4.test.ts",
	"tests/tools/diagnostics-route-switch-matrix-cols-5.test.ts",
	"tests/tools/diagnostics-route-switch-matrix.test.ts",
	// #5123: launches the fake server THROUGH the production built-in
	// `GroovyServer` (a PATH shim) and waits on a real initialize handshake plus
	// a push round or a push-budget timeout per case -- the same #1022/#2332
	// contention class as its lane siblings.
	"tests/tools/lens-diagnostics-groovy-row-5123.test.ts",
	// #873/#448: the dispatch LSP runner against a real stdio JSON-RPC server
	// — a real child spawn through the production LSPService plus a
	// `.pi-lens/lsp.json` custom server, waiting on real first-document
	// diagnostics. Same #1022/#2332 contention class as its lane siblings.
	// #2436: spawns a real fake-lsp-server.mjs child (through a parent shim
	// process) and asserts it self-terminates within a 2s ceiling after the
	// shim is SIGKILLed — a process-death-timing budget across two nested
	// spawns, same #1022/#2332 contention class as its lane siblings.
	// #2436 review round 2: pins spawnFakeLspServer's onTestFinished backstop
	// by spawning a real fixture child via the shared helper and asserting,
	// in a later test, that it died within a 2s ceiling with no explicit
	// kill — same process-death-timing budget and contention class as the
	// watchdog test above.
	"tests/tools/lsp-diagnostics-2776.test.ts",
	// #5258: the production lsp_diagnostics handler and LSPService over a real
	// stdio fake-server child whose warning the severity filter drops.
	"tests/tools/lsp-diagnostics-classify-5258.test.ts",
	// #4535: the production lsp_diagnostics handler and LSPService over a real
	// stdio fake-server child that caches closed files.
	"tests/tools/lsp-diagnostics-closed-change-4535.test.ts",
	// #6418: the denied-auxiliary witness over real stdio fake-server children
	// (JSON primary and Opengrep shim), the same #1022/#2332 contention class
	// as its lane siblings.
	"tests/tools/lsp-diagnostics-config-disabled-6418.test.ts",
	// #4320: the production LSPService and the workspace-diagnostics cache over a
	// real stdio fake-server child configured as a project custom server; waits on
	// a real handshake and two diagnostics rounds like its lane siblings.
	"tests/tools/lsp-diagnostics-created-module-4320.test.ts",
	// #4346: the production lsp_diagnostics handler, LSPService and workspace
	// edit applier over a real stdio fake-server child (a project custom
	// server); waits on a real handshake and diagnostics rounds like #4320's.
	"tests/tools/lsp-diagnostics-created-outside-4346.test.ts",
	// #4535: the production lsp_diagnostics handler and LSPService over a real
	// stdio fake-server child in its dependents-on-save profile; waits on a real
	// handshake and a push round per call, like #4532's unheld-import file.
	"tests/tools/lsp-diagnostics-dependent-refresh-4535.test.ts",
	// #4532 gap 13: the production lsp_diagnostics and lsp_navigation handlers and
	// LSPService over a real stdio fake-server child (a project custom server);
	// waits on a real handshake and pull rounds like #4320's.
	"tests/tools/lsp-diagnostics-drift-sweep-4532.test.ts",
	// #4532 gap 13 round 1b: the same handlers over a real stdio fake-server child
	// with 200 and 500 held documents; each cell spawns its own service and waits
	// on the handshake and pull rounds, so the real child is the thing under test.
	"tests/tools/lsp-diagnostics-drift-sweep-caps-4532.test.ts",
	// #3310: launches the fake server THROUGH the production `PHPServer` entry
	// (an executable node_modules/.bin/intelephense shim) and waits on a real
	// initialize handshake plus a two-publish diagnostics sequence per case —
	// the same #1022/#2332 contention class as its lane siblings.
	"tests/tools/lsp-diagnostics-empty-first-publish-3310.test.ts",
	// #4532 gap 5: the production lsp_diagnostics handler and LSPService over a
	// real stdio fake-server child configured as a project custom server; each
	// cell waits on a real handshake and an ambient-declaration round, the same
	// #1022/#2332 contention class as its lane siblings.
	"tests/tools/lsp-diagnostics-forced-walk-4532.test.ts",
	// #4636: the production lsp_diagnostics handler and LSPService over a real
	// stdio fake-server child (a project custom server for `.json`), reading the
	// announced `languageId` off the wire after a real handshake and a
	// diagnostics round like its lane siblings.
	"tests/tools/lsp-diagnostics-jsonc-language-id-4636.test.ts",
	// #4322: the production lsp_diagnostics handler, LSPService and the dispatch
	// LSP runner beside a real stdio fake-server child (the typos auxiliary)
	// whose primary cannot start; waits on a real handshake like #4346's.
	"tests/tools/lsp-diagnostics-missing-primary-4322.test.ts",
	// #4322: the same handler and LSPService with no auxiliary at all; the
	// primary's spawn fails for real (a missing command) on every touch.
	"tests/tools/lsp-diagnostics-no-client-4322.test.ts",
	// #4323: the production lsp_diagnostics handler and LSPService over real
	// stdio fake-server children (the JSON server and an Opengrep stand-in,
	// project command overrides); waits on real handshakes and pull rounds like
	// #4320's.
	"tests/tools/lsp-diagnostics-opengrep-disabled-4323.test.ts",
	// #4763: the production lsp_diagnostics handler and LSPService over real
	// stdio fake-server children (the JSON server and an Opengrep stand-in that
	// publishes its empty pre-rules set, then the finding, 250 ms apart); waits on
	// real handshakes and publish rounds, the #1022/#2332 shape of #4323's.
	"tests/tools/lsp-diagnostics-opengrep-pre-rules-4763.test.ts",
	// #3750: launches the fake server THROUGH the production `RustServer`,
	// `OCamlServer` and `GoServer` entries (PATH shims) and waits on a real
	// initialize handshake plus a pull round trip per case -- the same
	// #1022/#2332 contention class as its lane siblings.
	"tests/tools/lsp-diagnostics-root-fallback-3750.test.ts",
	// #5954: the same RustServer PATH shim under a session rooted at a link;
	// waits on a real initialize handshake plus a pull round trip like #3750's.
	"tests/tools/lsp-diagnostics-symlink-root-5954.test.ts",
	// #4532 gap 13: the production lsp_diagnostics handler and LSPService over
	// a real stdio fake-server child in its closed-file cache profile; waits on
	// a real handshake and a push round per call, like #4346's.
	"tests/tools/lsp-diagnostics-unheld-import-4532.test.ts",
	// #3827: drives `lsp_navigation rename` over a REAL `createLSPClient` on the
	// fake server (a real initialize handshake per case), so the client's own
	// first-send stamp reaches the capture; the same #1022/#2332 contention
	// class as its lane siblings.
	"tests/tools/lsp-navigation-rename-first-open.test.ts",
	// #6547: both production diagnostics tools and LSPService over real stdio
	// fake-server children, restarted between checks.
	"tests/tools/stored-clean-replay-6547.test.ts",
];

// Real pi RPC sessions execute the built extension and a real host tool. Keep
// this admission outside the default fork storm: each scenario has a 60 s
// wall budget, and a child owns its fixture project unless the test supplied
// one (`withRealPi({ project })`, #2154) — the two-live-sessions case, where
// two children deliberately share one project root and one PI_LENS_HOME and
// the TEST owns the tree's lifetime.
export const realHarnessInclude = [
	// #4133: the real pi child environment is the subject of fixture-shape.
	"tests/real-harness/fixture-shape.test.ts",
	"tests/real-harness/scenario-1.test.ts",
	"tests/real-harness/scenario-3.test.ts",
	"tests/real-harness/negative.test.ts",
	"tests/real-harness/tools-enabled.test.ts",
	"tests/real-harness/bridge-reload.test.ts",
	"tests/real-harness/bridge-reload-ts.test.ts",
	"tests/real-harness/clean-verdict.test.ts",
	"tests/real-harness/unchecked-report.test.ts",
	"tests/real-harness/diagnostic-provenance.test.ts",
	"tests/real-harness/provider-compatibility.test.ts",
	"tests/real-harness/read-guard-moves.test.ts",
	"tests/real-harness/lifecycle.test.ts",
	// #4218/#4230: the real pi host must deliver the out-of-root advisory and
	// ledger record, including the second edit and the pi-owned path exemptions.
	"tests/real-harness/outside-root.test.ts",
	"tests/real-harness/scenario-2.test.ts",
	// #5699: a pi quit must end a language server that ignores EOF and
	// SIGTERM, and a quit that cannot confirm it keeps the row the next
	// session reaps: real pi children, a stubborn server, a second session.
	"tests/real-harness/lsp-host-exit-5699.test.ts",
	"tests/real-harness/runner-host-exit-5703.test.ts",
	// #6358 slice 1: idle startup must start no package-manager discovery.
	"tests/real-harness/startup-idle-manager-probes-6358.test.ts",
	// #6473: the built package in pi's npm layout, under a real pi.
	"tests/real-harness/npm-layout-6473.test.ts",
	// #6480: the shipped commands from a packed install, with no pi.
	"tests/real-harness/npm-commands-6480.test.ts",
];

// #1920: files that assert REAL wall-clock elapsed-time budgets (Date.now()
// deltas around awaited work, or a self-reported span whose window contains
// deschedulable real work). Unlike the timing-sensitive list above, these do
// not use the occupancy sampler — the timing-sensitive project's charter
// deliberately excludes plain wall-clock budgets (see
// tests/config/timing-sensitive-coverage.test.ts) — but they fail the same
// way under the default project's fork storm: the budget ends up measuring
// scheduler contention, not code speed (startup-overhead measured 659–2321ms
// against a 500ms budget under load, green solo every time). Same cure, one
// phase later: fully serial, so each budget window gets a quiet host.
//
// #3801: a member that measures nothing costs its full seconds on every head and
// buys nothing. tests/config/timing-sensitive-coverage.test.ts therefore wants a
// detected clock read or a written reason for each row. Changing files that other
// tests load is a reason too, and so is a case that repeat runs beside other files
// took past its limit. A real child, a timer or a slow case is not: such a
// file goes to the default project (or, with a language server, to lsp-spawn-heavy).
export const wallClockBudgetInclude = [
	// The product answers "not checked" for an importer it did not read in 300 ms.
	"tests/clients/agent-delete-6541.test.ts",
	// #4148: a 199K-blank-line rule is a real event-loop occupancy witness for
	// validateRule's synchronous language extraction, so it runs serialized.
	"tests/clients/ast-grep-rule-regex-budget.test.ts",
	// Not timing: beside two files a case took 4.2 to 5.0 s of its 5 s limit.
	"tests/clients/ast-grep-scan-ancestor-exclude.test.ts",
	// #4046: the impact-cascade and reverse-dependency cases assert a t(4N)/t(N)
	// scaling ratio of real clock deltas (flake-shape admission); the yield-count
	// cases ride along. No sampler, so it does not belong in the timing-sensitive lane.
	"tests/clients/cascade-graph-occupancy.test.ts",
	"tests/clients/cascade-turn-merge.test.ts",
	// #6166: a 64000-space refused value read through the numeric knob rule; the
	// defect was regex backtracking, so only the real synchronous cost shows it.
	"tests/clients/env-knob-text-nonbacktracking-6166.test.ts",
	// #2557 review round 3: a real 30s deadline margin is the subject of an abort-vs-deadline precedence assertion (flake-shape admission).
	"tests/clients/hook-await-fold-bounds.test.ts",
	"tests/clients/installer/verify-binary-semantics.test.ts",
	// #6081: physical exit and referenced timer liveness need real child processes.
	"tests/clients/instance-registry-quit.test.ts",
	// #5961: the close-time empty and the reopen's publish need a real wire.
	"tests/clients/lsp/docker-official-reopen-5961.test.ts",
	// #6503: the empty pull and the refresh request come from a real fixture-server child over stdio (flake-shape admission).
	"tests/clients/lsp/empty-until-refresh-6503.test.ts",
	// #6094: the progress/publish order arrives over a real fixture-server stdio stream; the same handshake contention class as its lane siblings.
	"tests/clients/lsp/late-primary-findings.test.ts",
	// #5169: natural Node exit after a real LSP partial message needs a serialized host.
	"tests/clients/lsp/partial-message-timer.test.ts",
	// #5097: a real fake-server child that hangs one method, read through the wire trace and the busy count; the 500 ms abort bound is a wall-clock assertion (flake-shape admission).
	"tests/clients/lsp/request-sender-5097.test.ts",
	// #5487: the readiness notice, the empty pull and the empty publish of a loading server arrive over a real fixture-server stdio stream; the same #1022/#2332 handshake contention class as its lane siblings.
	"tests/clients/lsp/server-status-readiness-5487.test.ts",
	// #2358: the flat-server discriminator asserts the real outstanding wedge
	// window. Keep child-process CPU sampling and this wall-clock lower bound in
	// the fully serialized, dead-last phase.
	"tests/clients/lsp/service-notify-cpu-liveness.test.ts",
	"tests/clients/lsp/shutdown-live-wedged-process.test.ts",
	// #5119: the no-fix wrapper child is killed, crashed and re-imported for real (flake-shape admission).
	"tests/clients/markdownlint-api.test.ts",
	// #2886 round 2: the /lens-perf occupancy row keeps its real-clock
	// sampler assertion (a yield count is O(input) and cannot see per-chunk
	// block growth), so the file runs here, fully serialized (flake-shape
	// admission).
	"tests/clients/performance-report-occupancy.test.ts",
	"tests/clients/pipeline-lsp-sync.test.ts",
	// #4148: pytest traceback and go.mod regex budgets (100K blank lines, a
	// 100K-character rule); a real event-loop occupancy witness, so it runs
	// serialized.
	"tests/clients/pytest-gomod-regex-budget.test.ts",
	"tests/clients/read-expansion-enrichment.test.ts",
	// #2622: adjacent read-guard stars previously produced exponential regex
	// backtracking against a long non-matching path; the test measures the real
	// synchronous matcher cost and belongs in the quiet serialized phase.
	"tests/clients/read-guard-glob-nonbacktracking.test.ts",
	// The child must install its SIGTERM handler inside the 250 ms before the teardown.
	"tests/clients/safe-spawn-timeout-teardown.test.ts",
	// #3403: real scratch-tree rotation performs cold-disk filesystem work;
	// measured p95 is 3.63s under six workers and eight CPU hogs, so the 10s
	// assertion/budget leaves bounded CI scheduling headroom.
	"tests/clients/sgconfig-scratch-bound.test.ts",
	"tests/clients/startup-overhead.test.ts",
	// #3871: runner-location regex budget (depth-30 paths, 100K blank runs
	// and tokens); a real event-loop occupancy witness, so it runs serialized.
	"tests/clients/test-runner-location-regex-budget.test.ts",
	// #2603 (was #2591 review round 2, F1): the workspace-member matcher's
	// budget asserts a real elapsed-time bound through detectPythonEnvironment;
	// the defect it pins is wall-clock (2^N regex backtracking on an interleaved
	// `**` chain), so a fake clock measures nothing.
	"tests/clients/workspace-glob-nonbacktracking-budget.test.ts",
	"tests/config/workflow-writers-governance.test.ts",
	"tests/index-5553-writer-baselines.test.ts",
	// Not timing: its `npm pack` rewrites this checkout's package.json for a moment.
	"tests/packaging-pack-manifest.test.ts",
	"tests/real-harness/child-exit.test.ts",
	// Not timing: its cases passed their 5 s limit beside two files on a busy host.
	"tests/scripts/check-pr-body.test.ts",
	"tests/scripts/guard-bash-probe.test.ts",
	"tests/scripts/lane-check-secondary.test.ts",
	"tests/scripts/lane-check.test.ts",
	"tests/scripts/local-nightly-process.test.ts",
	"tests/scripts/lsp-conformance-glob-budget.test.ts",
	// Not timing: it rewrites compiled modules of this checkout, which any file
	// that runs beside it may import.
	"tests/scripts/mutate.test.ts",
	// Not timing: the same limit as check-pr-body, over real git and hook runs (both).
	"tests/scripts/pre-push-lock-admission.test.ts",
	"tests/scripts/pre-push-targeted-tests.test.ts",
	"tests/scripts/prove-diff.test.ts",
	"tests/scripts/red-on-base.test.ts",
	"tests/scripts/rpc-load-check-spawn.test.ts",
	// #6475: the harness's own CLI against a fake server; its exit code and
	// report are the subject (flake-shape admission).
	"tests/scripts/smoke-tools-self-test.test.ts",
	"tests/scripts/stryker-diff.test.ts",
	"tests/support/fault-injection.test.ts",
];

// #5182: files that mostly WAIT. They sit on a server's settle window, a timeout
// or a child's exit, so in the serialized lanes they hold a runner that is doing
// nothing. The "waiting" project runs them three at a time.
//
// Admission: a file that launches a language server or asserts elapsed time also
// keeps its row in the registry whose rule asks for it. It qualifies when it
// takes 5 s or more and its process tree uses at most half a core: run it alone under
// `/usr/bin/time -v`, take off 2.3 s (user + system) for the vitest start, and
// divide by the file's seconds. Three such files leave more than half of a 4-core
// runner idle. A file that flakes here moves to `wallClockBudgetInclude`, with a
// written reason there. Deleting its row is not the fix: the file would then run
// in the parallel `default` project.
export const waitingInclude = [
	"tests/clients/cascade-retouch-push-only-5675.test.ts",
	"tests/clients/dispatch/runner-spawn-timeout-cooldown.test.ts",
	"tests/clients/formatters-live-flight.test.ts",
	"tests/clients/installer/posix-group-kill.test.ts",
	"tests/clients/installer/verify-binary-semantics.test.ts",
	"tests/clients/late-answer-drain-real-child.test.ts",
	"tests/clients/lsp/created-module-project-refresh-5835.test.ts",
	"tests/clients/lsp/empty-until-refresh-6503.test.ts",
	"tests/clients/lsp/integration.test.ts",
	"tests/clients/lsp/navigation-timeout.integration.test.ts",
	"tests/clients/lsp/open-document-budget-5700.test.ts",
	"tests/clients/lsp/request-sender-5097.test.ts",
	"tests/clients/lsp/server-status-readiness-5487.test.ts",
	"tests/clients/lsp/silence-verdict-6055.test.ts",
	"tests/clients/lsp/watched-clear-5131.test.ts",
	"tests/clients/runtime-turn-test-runner-bounds.test.ts",
	"tests/clients/safe-spawn-group-ledger-5985.test.ts",
	"tests/index-5108-opaque-blocker-disclosure-witness.test.ts",
	"tests/mcp/lsp-host-exit-5699.test.ts",
	"tests/mcp/lsp-resident-budget-5700.smoke.test.ts",
	"tests/mcp/server.readiness-5487.test.ts",
	"tests/mcp/server.smoke-fallback-5014.test.ts",
	"tests/scripts/lsp-conformance-error-artifacts.test.ts",
	"tests/scripts/probe-matrix-write-gate.test.ts",
	"tests/scripts/release-qa.test.ts",
	"tests/scripts/smoke-tools-born-after-start.test.ts",
	"tests/scripts/touch-result.test.ts",
	"tests/scripts/with-memory-watch.test.ts",
	"tests/support/pi-mock.test.ts",
	"tests/tools/lens-diagnostics-groovy-row-5123.test.ts",
	"tests/tools/lsp-diagnostics-created-module-4320.test.ts",
	"tests/tools/lsp-diagnostics-created-outside-4346.test.ts",
	"tests/tools/lsp-diagnostics-dependent-refresh-4535.test.ts",
	"tests/tools/lsp-diagnostics-empty-first-publish-3310.test.ts",
	"tests/tools/lsp-diagnostics-missing-primary-4322.test.ts",
	"tests/tools/lsp-diagnostics-opengrep-pre-rules-4763.test.ts",
	"tests/tools/lsp-diagnostics-root-fallback-3750.test.ts",
	"tests/tools/lsp-diagnostics-unheld-import-4532.test.ts",
];

// #2912: the tmp-fixture governance sweep compares the real process-wide
// namespace before and after one file. Run it after every other project drains
// so another worker cannot be mistaken for this file's owner.
export const tmpFixtureHygieneInclude = [
	"tests/config/tmp-fixture-hygiene.test.ts",
];
// #2512 round 2: runtime-turn-session.test.ts's "retires a deleted failed
// target through the real client and records real telemetry" spawns a REAL
// child process, and was seen timing out at vitest's 5000ms default under a
// 47-file parallel batch (5153/5013ms) — but it asserts no elapsed-time
// budget at all, only that the spawn completes and its telemetry lands. That
// fails this list's own charter (above: "carry a wall-clock budget assertion,
// not just slowness"), so it does not belong here. An explicit per-test
// timeout (20_000ms, 4× the observed 5013ms worst case) absorbs the same
// contention without pulling 49 unrelated synthetic/mocked tests in the same
// file into the serialized, dead-last phase — see the timeout at that test's
// call site in runtime-turn-session.test.ts.

export default defineConfig({
	test: {
		// Vitest's filesystem module cache (#5206). Its default is
		// node_modules/.vitest-cache, which every worktree that links the shared
		// install reads; Vite's cacheDir holds only results.json and is unrelated.
		fsModuleCachePath: resolveVitestCacheDir(process.cwd()),
		exclude: sharedExclude,
		// Root-config-only in Vitest 4 (see the grammar-heavy project's comment
		// below) — applies to every project's fork teardown, not just the
		// grammar-heavy one, which is strictly more forgiving everywhere else.
		teardownTimeout: 30_000,
		// #3771: `--shard=k/N` packs files by recorded duration instead of vitest's
		// equal-count sha1 cut (scripts/test-shard-weights.json). Root-config-only
		// in Vitest 4 (`sequencer` is shared across projects); only `shard()` is
		// overridden, so a run without `--shard` sorts exactly as before.
		sequence: { sequencer: BalancedShardSequencer },
		projects: [
			{
				test: {
					name: "default",
					exclude: [
						...sharedExclude,
						...unitOnlyExclude,
						...realHarnessInclude,
						...grammarHeavyInclude,
						...timingSensitiveInclude,
						...lspSpawnHeavyInclude,
						...wallClockBudgetInclude,
						...waitingInclude,
						...tmpFixtureHygieneInclude,
					],
					globalSetup: sharedGlobalSetup,
					setupFiles: sharedSetupFiles,
					maxWorkers: sharedMaxWorkers,
					execArgv: sharedExecArgv,
					// #4634: the only project without this field, so its hooks ran on
					// vitest's 10 s default while every sibling project and the
					// documented invariant (`tests/support/vitest-setup.ts`) say 60 s.
					// `availability-policy-coverage.test.ts`' whole-clients scan costs
					// ~9.9 s in `beforeAll` here and timed out at load 52.
					hookTimeout: 60_000,
					// Vitest 4 requires distinct groupOrder whenever projects have
					// different `maxWorkers` — see the "grammar-heavy" project below
					// for why that's actually desirable here, not just a workaround.
					sequence: { groupOrder: 0 },
				},
			},
			{
				test: {
					name: "grammar-heavy",
					include: grammarHeavyInclude,
					exclude: sharedExclude,
					globalSetup: sharedGlobalSetup,
					setupFiles: sharedSetupFiles,
					execArgv: sharedExecArgv,
					// Cap, don't serialize: bounds concurrent grammar re-compiles to
					// 2-at-a-time instead of whatever `maxWorkers: "50%"` would give
					// them (the root cause above), without going fully sequential.
					// NOTE: Vitest 4 removed `poolOptions.forks.maxForks` — pool
					// concurrency knobs were unified into the top-level
					// `maxWorkers` (applies to whichever pool is active; this repo
					// uses the default `forks` pool everywhere).
					// #2042: 2 locally, but derived on CI — these files carry the
					// suite's largest native footprints (measured 3345 MB and 3853 MB
					// peak RSS), so two at once is a bigger bite than a small runner
					// has to give.
					maxWorkers: testBudget.heavyMaxWorkers,
					// Distinct groupOrder is required whenever projects have
					// different `maxWorkers` (Vitest 4 throws otherwise). Side
					// effect: scheduling groups run as sequential PHASES (group 0
					// fully drains, then group 1 starts) rather than interleaved —
					// a feature here, not a cost: it guarantees these 4
					// grammar-heavy files never share fork-scheduling time with the
					// rest of the suite, so they can never race a batch of OTHER
					// files' concurrent grammar compiles either.
					sequence: { groupOrder: 1 },
					// Supplement, not a substitute for the maxForks cap above: give
					// fork teardown more headroom in case a heavy grammar compile is
					// still finishing when a test file's hooks wrap up.
					// NOTE: Vitest 4's per-project `ProjectConfig` type excludes
					// `teardownTimeout` (it moved to root-config-only), so the 30s
					// bump lives on the top-level `test` block below instead —
					// applies to both projects, which only makes the default
					// project's teardown MORE forgiving, never less.
					hookTimeout: 60_000,
				},
			},
			{
				test: {
					name: "timing-sensitive",
					include: timingSensitiveInclude,
					exclude: sharedExclude,
					globalSetup: sharedGlobalSetup,
					setupFiles: sharedSetupFiles,
					execArgv: sharedExecArgv,
					// At most two at a time so the event-loop-occupancy sampler in each
					// (measureMaxSyncBlockMs, see perf-harness.ts) contends with at most
					// one sibling fork for CPU turns while it's mid-measurement, not the
					// full-suite fork storm. This lane briefly ran at 1 while
					// word-index-per-edit lived here: that file rebuilt a 401-document
					// index (~1.2s, retry: 2) and at cap 2 starved
					// performance-report-occupancy's sampler on a loaded runner (107ms
					// against a 75ms budget, 3/3 retries). #2254 converted that guard to
					// a load-invariant clock-read count and moved it out of this lane;
					// #2886 round 2 moved performance-report-occupancy's re-admitted
					// sampler row to the fully serialized wall-clock-budget lane, so
					// the cap rests on the remaining members' own measurements (see
					// the lens-diagnostics-occupancy note at this list's tail).
					maxWorkers: 2,
					// Its own phase, after both "default" and "grammar-heavy" drain
					// (required anyway once maxWorkers differs from "default" — see
					// the grammar-heavy project above). By running last and alone,
					// these occupancy guards get a (near-)quiet host for their
					// measurement window instead of racing the full-suite fork storm
					// that was intermittently starving their sampler and tripping the
					// budget on ambient scheduling delay, not a real regression.
					sequence: { groupOrder: 2 },
					hookTimeout: 60_000,
				},
			},
			{
				test: {
					name: "lsp-spawn-heavy",
					include: lspSpawnHeavyInclude,
					exclude: [...sharedExclude, ...unitOnlyExclude, ...waitingInclude],
					globalSetup: sharedGlobalSetup,
					setupFiles: sharedSetupFiles,
					execArgv: sharedExecArgv,
					// Three at a time (#3801): what #1022/#2332 needed was no overlap
					// with the default project's files, which its own phase gives. The
					// members wait on their children for most of their time.
					maxWorkers: 3,
					sequence: { groupOrder: 3 },
					// Real LSP process spawn + rule-set compile can legitimately use
					// most of its declared ~15s budget twice over (initialize, then
					// first-document diagnostics) before shutdown; give teardown the
					// same headroom as the other heavy projects.
					hookTimeout: 60_000,
				},
			},
			{
				test: {
					name: "real-harness",
					include: realHarnessInclude,
					exclude: sharedExclude,
					globalSetup: sharedGlobalSetup,
					setupFiles: sharedSetupFiles,
					execArgv: sharedExecArgv,
					// Two at a time (#3801): a pi start uses more than one core, and each
					// scenario has a 60 s wall budget.
					maxWorkers: 2,
					sequence: { groupOrder: 5 },
					hookTimeout: 60_000,
				},
			},
			{
				test: {
					name: "wall-clock-budget",
					include: wallClockBudgetInclude,
					exclude: [...sharedExclude, ...unitOnlyExclude, ...waitingInclude],
					globalSetup: sharedGlobalSetup,
					setupFiles: sharedSetupFiles,
					execArgv: sharedExecArgv,
					// Fully serialized (#1920): these files' budgets measure real
					// elapsed time around awaited work, so even ONE concurrent
					// sibling can inflate them. One at a time.
					maxWorkers: 1,
					sequence: { groupOrder: 4 },
					hookTimeout: 60_000,
				},
			},
			{
				test: {
					name: "waiting",
					include: waitingInclude,
					exclude: [...sharedExclude, ...unitOnlyExclude],
					globalSetup: sharedGlobalSetup,
					setupFiles: sharedSetupFiles,
					execArgv: sharedExecArgv,
					// See `waitingInclude`: at most half a core each, after every
					// CPU-bound phase has drained.
					maxWorkers: 3,
					sequence: { groupOrder: 6 },
					hookTimeout: 60_000,
				},
			},
			{
				test: {
					name: "tmp-fixture-hygiene",
					include: tmpFixtureHygieneInclude,
					exclude: sharedExclude,
					globalSetup: sharedGlobalSetup,
					setupFiles: sharedSetupFiles,
					execArgv: sharedExecArgv,
					maxWorkers: 1,
					sequence: { groupOrder: 7 },
					hookTimeout: 60_000,
				},
			},
		],
	},
});
