// Vitest lane registries shared by vitest.config.ts and plain Node scripts (#6122).
// The Windows per-PR selection imports them directly so an unreadable list
// fails its enumeration step instead of silently excluding nothing.

// The two slow real-process files `npm run test:integration` runs on their own.
// `npm run test:unit` is the complement, and the switch has to live here: every
// project below sets its own `exclude`, which REPLACES the root/CLI value
// outright, so a `vitest run --exclude <file>` on the command line is silently
// ignored (it was, from #1101 until 2026-08-06). npm exports the script name it
// is running, and that survives the with-test-lock wrapper identically on every
// OS — unlike an inline `FOO=1 …` prefix, which cmd.exe cannot parse.
// `test:integration` names these same two files positionally in package.json
// (a positional filter DOES survive) — keep the two lists in step.
// Imported by vitest.config.ts and tests/config/lsp-spawn-heavy-coverage.test.ts.
export const integrationInclude = [
	"tests/clients/lsp/integration.test.ts",
	"tests/index-integration.test.ts",
];

// Membership is enforced, not conventional (#2344): tests/config/
// lsp-spawn-heavy-coverage.test.ts derives candidates from the real spawn
// seams (a bare `launchLSP(` call, a `getServerById(` registry spawn, or an
// import of the fake-LSP fixture) and fails when a spawning test lands
// outside this list without a documented exemption — or a member here
// silently goes stale.
export const lspSpawnHeavyInclude = [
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
