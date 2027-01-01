# pi-lens — agent context

## How to use this file

Read order: the engineering principles (every harness here carries a verbatim
copy in its global instructions; vendored at
[`docs/engineering-principles.md`](docs/engineering-principles.md), never
hand-edited), then this file, then the role contract for the task. This file
holds only what is specific to pi-lens and wins on conflict. Dated incidents and
closed decisions live in `HISTORY.md`.

The principles, one line each, linked to their section of the vendored file.
The vendored file wins on any difference from this digest.

- Premise first: reproduce the defect through the production call path before
  the fix ([§1 Building](docs/engineering-principles.md#1-building)).
- Speculative robustness needs buy-in: no new mechanism for an unreproduced
  race or edge case without the trigger path, evidence, cost and a maintainer
  decision ([§1 Building](docs/engineering-principles.md#1-building)).
- Climb the minimalism ladder: reuse an existing seam before adding a line
  ([§1 Building](docs/engineering-principles.md#1-building)).
- Net-count rule: a new shared helper deletes a same-shape sibling in the same
  change ([§1 Building](docs/engineering-principles.md#1-building)).
- Sweep the pattern, not the instance, and record the consolidation verdict
  ([§1 Building](docs/engineering-principles.md#1-building)).
- Design shared state once, before a second writer joins
  ([§1 Building](docs/engineering-principles.md#1-building)).
- Give every new failure path one bounded, observable record
  ([§1 Building](docs/engineering-principles.md#1-building)).
- Diff the blast radius as a call tree, with `+`/`-` on moved lines
  ([§1 Building](docs/engineering-principles.md#1-building)).
- Red first, and paste the failing transcript
  ([§2 Testing](docs/engineering-principles.md#2-testing)).
- Ship the tests in the same commit as the code
  ([§2 Testing](docs/engineering-principles.md#2-testing)).
- Quote each mutation's red; a ticked box with no transcript is false
  ([§2 Testing](docs/engineering-principles.md#2-testing)).
- No tautological test: assert an independent effect through the real seam
  ([§2 Testing](docs/engineering-principles.md#2-testing)).
- Close only when every criterion is met; otherwise `Refs` and post the
  remainder ([§4 Honesty and records](docs/engineering-principles.md#4-honesty-and-records)).

<important if="a code change, subsystem-specific change, delegated work, or pi documentation work">

Task routing:

- Any code change: read **Issue and PR design contract**, **Recurring defect
  shapes**, and **Test requirements**.
- LSP, dispatch, runner, formatter, installer, cache, session, telemetry,
  review-graph, Git-guard, or rule work: read the matching row of the
  **Standing invariants** table and the file it names, plus the relevant
  source tests.
- Delegated work: read `docs/pi-lens-subagent.md` in full and exactly one role
  contract from `docs/pi-lens-{fixer,reviewer,investigator,monitor,warden,retro}.md`
  — read `## Core` first and later sections on demand for fixer and reviewer;
  read the others in full.
- Pi documentation work: read the installed pi documentation named by the
  global instructions. Do not infer SDK behavior from memory.

</important>

## What it is

pi-lens is a pi coding-agent extension. It runs bounded analyzers on file
writes, dispatches LSP and CLI runners, stores diagnostics, and exposes pi and
MCP tools. The host adapters are `index.ts` and `mcp/server.ts`; internal work
flows through `clients/lens-engine.ts` or the appropriate client seam.

Layers: the engine (`clients/`, `i18n.ts`) imports no host, and the pi host
(`index.ts`, `tools/`, pi packages) and the MCP host (`mcp/`, `clients/mcp/`)
do not import each other. `.oxlintrc.json` enforces it; its per-file exceptions
only shrink.

Analysis-root invariant: `clients/analysis-root.ts` is the sole classifier for
out-of-session edits. A marked project may be adopted for LSP and per-file
linters, but adopted roots are separate from session roots, capped at two with
early idle eviction, and never receive session bookkeeping, whole-project
scanners, turn-end tests, or project-local executables under unknown pi trust.
Registration follows the class, not a directory, through
`resolveSessionConfigRoot`: a `session` file registers the nearest directory
holding any file the config loader layers (`PROJECT_CONFIG_LOCATIONS`, else
the session root), a `linked-worktree` file the
same below the worktree root, spelled as the file spells it (the session-root
registry canonicalises keys through `normalizeMapKey`; the class
compares identities, #4689), and an `adopted` or `none` file registers nothing —
an adopted root reaches LSP only through `resolveServerRoot`'s adopted branch
and `ClientRegistry.admitAdoptedRoot`. A linked worktree is its own workspace,
so its edits take the same dispatch, formatting, autofix and LSP treatment as a
session edit, and `tool_result` records `tool-result-linked-worktree` for that
root and states a run a language server answered that recorded no finding
(`tool-result-linked-worktree-clean`, keyed off the required
`PipelineResult.checkedClean`, never off `output` or the all-clear line), so
the path is never silent.

The repository ships compiled JavaScript. TypeScript sources are authoritative;
compiled twins are generated and must not be edited by hand.

## Maintaining this file

Update this file in the same change as the behavior, structure, command, or
invariant it documents. Model-facing prose is derived: the schema constant owns
the sentence, docs link to it, and a doc that restates behaviour is a bug. Keep
live rules short and load-bearing. Put dated
narratives and completed arcs in `HISTORY.md`; do not delete their decision
record, and do not copy its detail back unless it changes a future decision.
Place new invariants in the matching subsystem section, not at the file
end. Cite symbols and section headings, not line numbers. A defect shape that
claims enforcement names its guard by path; a guard that is only planned is
named by its open issue, never described as if it runs.

Keep project instructions consistent with `CLAUDE.md`, role contracts, skills,
and tests. The repository wins when a runner-side copy differs. Role rules live
only in `docs/pi-lens-*.md`; `.claude/agents/*.md` are thin Claude Code
wrappers that point there and hold only harness-specific lines.

## Issue and PR design contract

The principles govern building, testing, and closes-versus-refs. pi-lens adds:

- Issues lead with the outcome, then evidence, root cause (or a labeled
  hypothesis), acceptance criteria, non-goals, failure semantics, test matrix,
  observability, and class-sweep coverage. A PR body leads with a short summary
  and stays short: proof is transcripts and mutation rows, not narrative. The
  issue reference goes in the PR title; the closing keyword goes in the body,
  because GitHub ignores it in a title.
- Mutation acceptance has one PR layer (#4005): every new guard, branch,
  filter, cap, or fallback, and the behaviour behind every relaxed or rewritten
  assertion, has bounded compile-valid hand-mutation proof under the
  engineering principles (rows: `docs/pi-lens-fixer.md` "Evidence"), and a
  missing proof or a demonstrated correctness gap blocks merge. There is no
  Stryker job, comment, or `MUTATION` line to read; the nightly Stryker
  report was retired.
- A declared behaviour-preserving refactor proves itself with an old-versus-new
  probe table through the built seam plus a shared-seam mutation that reds a
  caller-side witness; a passing pre-fix run is expected there.
- Test telemetry by flushing and reading the real sink. State the record that
  proves the fix in the PR body.
- Blast radius uses `module_report` with `blastRadius: true` before and after
  the edit, and is re-run after conflict resolution.
- A fold verdict tables the ordered stages each site passes through and the
  count each stage sees, not only the participants: moving a filter one stage
  late can starve it of its population (#3166 r1).
- A core-domain rule lives in its owning module; every other caller asks that
  owner. A fix that re-derives an owned rule at a consumer is wrong: extend the
  owner, or create a new one only with a stated reason (#3781, #3794, #3796).
- A lifecycle seam created or redesigned needs its model in the same PR
  (#3878, maintainer decision 2026-12-10). `formal/coverage-map.json` maps
  source globs to families; `scripts/lib/tla-coverage.mjs` owns the six-family
  per-PR gate. A retained row needs a `.tla`/`.cfg` move or a
  `TLA+ unaffected: <family> — <reason>` line for any retained family on it.
  Other known families print notes naming their models; unknown families fail
  closed. A kept family drops to note-only after 60 days with no model move
  that found a defect. The clock started 2026-12-10 (the commit date of #6036;
  owner apmantza). A PR whose model move found a defect adds
  `{family, pr, date}` to `sunset.defectFindingMoves` in the map, taken from
  its `### Detection` section. The nightly's sunset step files the tracking
  issue when a family passes 60 days without one, and the maintainer then
  drops it from `GATED_FAMILIES`. TLC runs on model changes in PRs and master
  pushes, and in `tla-nightly.yml`; the nightly prints note-only drift and
  maintains one tracking issue. A changed as-built config constant still moves
  its configs and switch pin in the same PR. A new family adds its coverage-map
  row in the same PR.

<important if="delegating work or coordinating a lane">

## Orchestration and delegated work

The principles' delegation contract applies. pi-lens adds:

- Plegma fix lanes publish themselves: `publishRefs` covers a new lane's own
  branch, `fixFor` covers its rounds, and `gh` passthrough comes with either.
  A worker still proves its own registered worktree before it touches Git. A
  worker without that authority hands off through `PR_BODY.md` and
  `COMMIT_MSG.txt`; the warden is read-only. Anyone who moves a hand-back tree
  ports the diff onto the lane base and never copies whole files over a newer
  base (#4504's copy reverted 5 AGENTS.md lines).
- Route to the strongest available fixer, whatever the priority label: a brief
  that adds or edits a `tests/support/sweep-kit.ts` registered-or-fail sweep,
  and a path-key or normalizer change on a shared map (#3178). A cheap model
  (Haiku) takes a fix lane only when its brief prescribes the change; a lane
  that must find its own failure space or make a design call goes to Sonnet or
  Opus.
- Human decision, never an agent verdict alone: workflow permission grants,
  release/version changes, dependency majors or lockfile regeneration, deletion
  of user data or durable records, external-contributor PRs, and changes to
  these rules.

The orchestrator-only procedure (brief authoring, review intake, the fold
check, the per-PR loop, and the CI read) lives in
[docs/pi-lens-orchestration.md](docs/pi-lens-orchestration.md).

</important>
## Glossary

- **finding** — Umbrella term for an agent-visible result; owned by `clients/finding-delivery-gate.ts`; retires `diagnostic`, `blocker`, `advisory`, and `record` (except a durable cache row).
- **diagnostic** — A structured finding carrying dispatch identity such as `tool`, `rule`, and location; owned by `clients/dispatch/types.ts`; retires unqualified `finding` when a structured dispatch value is meant.
- **blocker** — A semantic `blocking` finding that can stop progress; owned by `clients/dispatch/types.ts` (`OutputSemantic` and `Diagnostic`); retires `stop issue` and `error` when the delivery tier is meant.
- **advisory** — A non-blocking finding delivery tier; owned by `clients/finding-delivery-gate.ts`; retires `warning` when the model-facing tier is meant.
- **disposition** — A mark and its policy result (`false-positive`, `suppress`, `defer`, or `flagged`); owned by `clients/diagnostic-dispositions.ts`; retires `mark` and `status` for the stored policy concept.
- **strict anchor** — A content-bound `dd:` disposition identity; owned by `clients/diagnostic-dispositions.ts`; retires `content key` and `false-positive id`.
- **weak anchor** — A non-content-bound `ddw:` disposition identity; owned by `clients/diagnostic-dispositions.ts`; retires `soft anchor` and `persistent mark id`.
- **freshness** — The verdict that evidence still matches its reference (`fresh`, `stale`, or `indeterminate`); owned by `clients/freshness.ts`; retires `validity` and `age` when reference drift is meant.
- **delivery surface** — A concrete model-facing place that renders or returns findings; owned by `clients/finding-delivery-gate.ts`; retires `consumer` and `output path`.
- **delivery gate** — The freshness, disposition, and policy admission applied before a delivery surface emits findings; owned by `clients/finding-delivery-gate.ts`; retires `filter` and `render check`.
- **lane** — One producer-and-delivery contract within the delivery-surface registry; owned by `clients/finding-delivery-gate.ts`; retires `path` and `channel` for a registered surface.
- **seam** — A shared call through which sibling surfaces enforce one rule; owned by `clients/dispatch/finding-policy.ts`; retires `helper` when the call is an architectural enforcement boundary.
- **store** — The owner of durable or session rows, including their read/modify/write lifecycle; owned by `clients/durable-store.ts`; retires `cache` when state ownership, not derived reuse, is meant.
- **mirror** — A derived copy refreshed inside the writer's guard; owned by `clients/diagnostic-dispositions.ts`; retires `replica` and `shadow`.
- **path spelling** — The input string form of a path, before key or canonical normalization; owned by `clients/path-utils.ts`; retires `path name` and `raw path` when form is meant.
- **path key** — A normalized process-local map key; owned by `clients/path-utils.ts` (`normalizeEphemeralMapKey`); retires `canonical path` for ephemeral maps.
- **path identity** — The kernel-real path of a file: the realpath of its nearest existing ancestor plus the missing tail, what `normalizeMapKey` answers for an absolute spelling and `realpathOrResolve` for any spelling, on every platform; owned by `clients/path-utils.ts`; retires `canonical path` and `resolved path` where identity is meant.
- **rendezvous id** — A pure, cross-process string derivation shared by independent writers/readers; owned by `clients/mcp/ipc.ts`; retires `workspace key` and `IPC path key`.
- **generation** — A monotonic/session/content/scan/disposition-store identity that rejects late work; owned by `clients/generation-guard.ts` (`GenerationSource`, `GenerationHandle`, and `createGenerationSource`); retires `epoch` and `version` when the identity's lifecycle is meant.
- **degradation record** — A bounded once-only or counted ledger event for a partial, unavailable, or deferred result; owned by `clients/degradation-ledger.ts`; retires `log`, `warning`, and `telemetry`.
- **ratchet** — A governance assertion whose admitted population may shrink but not silently grow; owned by `tests/support/sweep-kit.ts`; retires `allowlist` and `baseline` when shrink-only enforcement is meant.
- **sweep** — A governance scan that enumerates a whole defect population and asserts its floor or emptiness; owned by `tests/support/sweep-kit.ts`; retires `grep check` and `spot check`.
- **pin** — A test assertion that keeps a known site, count, or identity from moving silently; owned by `tests/support/sweep-kit.ts`; retires `snapshot` when a semantic location is meant.
- **admission** — A recorded reason that permits a known exception into a governed population; owned by `tests/support/sweep-kit.ts`; retires `exemption` when the entry is accepted as a positive capability.
- **exemption** — A recorded reason that excludes a known non-member from a governance population; owned by `tests/support/sweep-kit.ts`; retires `ignore` and `exception`.
- **runner outcome** — The classified result of a tool run: clean/findings, skipped, failed, or rejected; owned by `clients/dispatch/runners/utils/spawn-outcome.ts`; retires `exit code` and `tool failure` as the user-facing classification. The classifier is `RunOutcome`; the older wording survives as `ToolFailureInput` (`tool-failure.ts`).

Where two spellings are still live, use the more specific canonical term above in new text: `diagnostic` for a structured dispatch value and `finding` for the umbrella delivery concept; `normalizeEphemeralMapKey` for a process-local path key and `workspaceHash` (`clients/mcp/ipc.ts`) for a cross-process rendezvous derivation.

ADR: docs/adr/0001-stale-advisory-live-arm.md
ADR: docs/adr/0002-workspace-hash-rendezvous.md
ADR: docs/adr/0003-git-guard-latch-writer.md
ADR: docs/adr/0004-disposition-policy-seam.md
ADR: docs/adr/0005-tool-availability-enforcement-seam.md
ADR: docs/adr/0006-derived-state-benchmark-first.md
ADR: docs/adr/0007-end-to-end-witness-per-seam-slice.md
ADR: docs/adr/0008-turn-end-lane-interface.md
ADR: docs/adr/0009-reported-path-attribution.md
ADR: docs/adr/0010-trace-validation-session-lifecycle.md

## Recurring defect shapes

Screen against these before writing code. Shapes are numbered once, grouped by
the surface they bite; each block loads only when its trigger applies. A shape
whose open population is countable names its census in its entry. The census
is one command, run at the repo root, printing one line per member or naming
one baseline key. A PR that fixes members of the shape quotes that census
before and after. A shape with no census in its entry is uncounted: a PR that
fixes its members says so instead of quoting a before and after.

The full entries live in [docs/defect-shapes.md](docs/defect-shapes.md): read
the entry for any shape a brief or a review names. Each line here is its
entry's screen, or its first sentence when it has none.

<!-- markdownlint-disable MD029 -->

<important if="touching a path key or path spelling">

### touching a path key or path spelling

1. **Divergent path keys:** Screen: does any spelling reach `normalizeMapKey` or `realpathOrResolve` through a `path.resolve` first?
2. **Host path functions in a shape branch:** once a path is classified as Windows-shaped, use `path.win32`; do not use host-default `path` functions.
32. **Mixed path comparison:** use one platform-aware containment expression; do not combine case-sensitive equality with case-folded relative paths.
39. **Walk-up result used as eligibility:** return ownership and start-directory identity separately; enumerate root-position by ambient-input cells.
74. **Split host-path resolution:** a path is resolved by its provenance, at one seam per provenance.
64. **Named path vs written set:** a guard keyed on the path a tool NAMES must hold for every path the tool WRITES, and its permission is per call, never per path.
65. **Unknown authorship range:** a producer that cannot recover a truthful range must carry UNKNOWN to `ReadGuard.creditAuthorship`; UNKNOWN creates no authorship.

</important>

<important if="adding or reading a cache, durable record, or project-intelligence state">

### adding or reading a cache / durable record

4. **Unsettled resource:** every timer, worker, child, watcher, and loser path is unref'd or cleared on every settle path.
6. **Incomplete freshness:** Screen: is every freshness stamp taken from the snapshot the value was built from?
9. **One-axis bound:** bound the resource axis that grows, including bytes, timers, WASM objects, and retained evidence.
12. **Out-of-guard mirror refresh:** refresh behavior-gating mirrors before the guard releases, or validate the committed generation/object identity.
15. **Timer versus long operation:** an operation holds a counted gate for its lifetime; a background timer checks it at fire time and re-arms a fresh, bounded delay.
18. **Cooldown beyond caller cadence:** verify both recovery suppression and promotion of values served during cooldown.
24. **Second writer without discriminator:** enumerate all writers and add a reason/kind field before composing branches.
28. **Cold-path work on warm path:** compute expensive record fields only inside the failure or timeout branch, and measure any hot-path cost.
29. **Reset cap counter:** a retire or skip records its decision where the selector reads it, so the same item cannot re-enter with a fresh count.
41. **Hot bound reached at p50:** record hit rate and prefer adaptive or demotion behavior over a constant that has become the work.
46. **Long-lived container without a bound:** module-level `Map`/`Set` state is bounded, evicted, or content-keyed; a reset or TTL read is not a bound.
47. **Retry or drain loop consumes its own work list:** a bounded retry or drain loop must not remove its tracked item from the collection it iterates on the first successful pass.
51. **Cross-request derived-state cache where a request-local pass is affordable:** for a derived value on a hot path, measure a request-local bounded recompute first; persist it only when the fresh-process benchmark shows the recompute is the cost, and then the entry carries the generation it was derived from.
93. **Unlocked async read-modify-write of a shared record:** Screen: does the write's value come from a read of the same target with an await between, and is any ordering field assigned outside the lock?
98. **Skipped touch skips the diagnostic wait:** Screen: does a skipped touch still wait for the server's next answer after a later save of another file, and does the state table have change, revert and change-again rows?

</important>

<important if="a delivery surface or lane">

### a delivery surface or lane

5. **Dropped side channel:** trace flags, bindings, and provenance through spreads, maps, filters, and JSON serialization.
10. **Silencing as fixing:** distinguish clean, filtered, unavailable, errored, suppressed, deferred, and partial results.
26. **Old-role filter on a substitute:** compare fallback output with the substituted surface's contract, including non-blocking findings.
27. **Unredacted user content:** parser messages and hand-authored strings may contain file input; normalize and redact at the shared diagnostic seam.
31. **Pull-only observability:** new behavior emits a success or decision record in the streams that monitors and analyzers read.
75. **Swallowed failure recorded as a different event:** Screen: force the failure through the real entry point and read the record it wrote.
43. **Prose mistaken for executable structure:** define lexical states and reachability before scanning shell, workflow, or source text.
61. **Stand-in for unknown text stripped per consumer:** when a lexer leaves a placeholder for text it cannot know (a command substitution's output), read the input under each bounding assumption rather than teaching each consumer to ignore the placeholder: empty (the text the rules matched before it existed) and opaque (no rule word matches it, no path resolves through it), denying if either reading denies.
49. **Whitespace counted as structure when it is alignment:** a leading run can be alignment, not one nesting unit (call continuations, block-comment and template-literal interiors; #3038, #3039, #3052, #3059, #3116).
54. **One-direction filter proof:** a filter that drops stale input is proven in both directions: it never passes stale input and never drops the only fresh answer.
79. **Prefix churn from a non-append write:** Screen: drive two real-session requests that differ only in the writer, and compare the head and pi-ai's collapsed head.
84. **Tool-state prose blind to a posture:** Screen: render the prose under each posture combination and each host, and assert every clause is true (#4293, #4294 enabled axis; #4682 lazy axis and the hand list that dropped two tools).
90. **Generated proof line for a step that did not run:** Screen: for each proof sentence a composer emits, which input proves the step ran, and does the failed branch render something else?
95. **Default checked against one peer:** Screen: which provider or edit tool was this checked against, and which peers were not?

</important>

<important if="a runner outcome or tool execution">

### a runner or tool outcome

94. **Ignore-glob path spelling:** Screen: does the runner hand the tool the absolute dispatched path while the tool matches its ignore globs against the argument string (probe the same file under `<root>/.claude/worktrees/<lane>` and a neutral ancestor, relative vs absolute argv)?
3. **Wrong argv transform:** verify a command is the wrapper shape before dropping an argv element or launcher name.
13. **Wrong failure classification:** derive availability and verdicts from raw evidence; preserve the classifier and evidence when a caller asserts a fact.
16. **Unverified external-tool claim:** probe the real binary before encoding exit codes, output shapes, severity names, or fixtures.
40. **Tool root drift:** all runner, formatter, and LSP child spawns use `resolveToolCwd`; mutation of the seam, log, or fallback must turn a test red.
42. **Language-specific rule:** use `LANGUAGES` and registry facts; add a non-TypeScript row whenever the rule is language-neutral.
48. **Fallback direction chosen without naming the user-facing obstruction:** "fail closed" is not a universal justification.
53. **Unhandled stream or process event is a host-fatal throw:** every callback on a child process, socket, or stream is total (catch, bound, record); a throw there bypasses the caller's `try/catch` and kills the pi host (#3375, #3383, #3389).
89. **Serial await of independent work on a hot path:** Screen: do the calls this loop or sequence awaits one at a time need each other's results, share a write order, or go to one server that answers one request at a time? If none, overlap them through `clients/map-with-concurrency.ts`; if one does, a comment at the loop names it. Measure before overlapping calls to one server.
60. **Wasm failure outside the #3605 containment:** every failure thrown out of web-tree-sitter classifies through `classifyTreeSitterWasmError`, and a `catch` inside a `withParsedTree` consumer calls `reportWasmAbort` before it swallows the error.
62. **Delete or rewrite through a dependency link:** a lane's `node_modules` is a symlink to the main checkout's install, so any verb that removes or rewrites under it reaches every lane (#3173: `git worktree remove` followed the link twice; #4044: a worker's `npm ci --dry-run` emptied it under ~7 lanes, because npm 9.2.0 ignores `--dry-run` for the clean-install family).
63. **Tool console output parsed unstripped:** parsing Vitest or any tool's console output: strip ANSI first, and test with `FORCE_COLOR=1`.
80. **Single scan root:** Screen: for each detector, list the roots its subject can write in.
83. **Rule re-derived beside its owner:** Screen: before writing a marker, pattern, bound or normaliser, grep the tree for its literal and for the matcher that applies it; does a module already own it, and does this caller route through that module?
88. **Learned attribution keyed on a name alone:** Screen: can a call whose work already ran, or a tool that never wrote, reach the learned lookup or the arm gate on name plus path alone?
91. **Failure kind checked after the generic error branch:** Screen: does every non-success exit reach the state updates the transition table gives it, or does a broader check catch it first?

</important>

<important if="a test double, ratchet or sweep">

### a test double, ratchet or sweep

7. **Vacuous test:** prove the real entry point and real fixture arm.
8. **Name heuristic:** a filename skip has an observable count and a content escape hatch; never silently drop a real file.
11. **Skipped CI as green:** absent required checks are not passing checks.
14. **Duplicate module instance:** tests import the same `.js` artifact as the runtime and never reset a private `.ts` twin.
33. **Source assertion for runtime behavior:** prefer a runtime probe; source scans need proof that runtime observation is impossible.
34. **Spelling enumerator:** detect semantic structure, not a finite list of syntactic spellings, and test an unlisted spelling.
35. **Platform-only red:** platform-dependent tests run under injectable `path.posix` and `path.win32` semantics on every authoritative lane.
36. **Count-based baseline laundering:** maintenance tools match content identity, not occurrence counts, and refuse replacement identities.
37. **Raw control byte:** source fixtures encode control characters as escapes or buffers; tracked-source sweeps enforce this.
38. **Data-only admission:** a new exemption or baseline row requires a reason in a separate checked file and a fixture that crosses the boundary.
44. **Portable entry-module check:** decide the entry module only with `isMainModule(import.meta.url)` from `scripts/lib/is-main-module.mjs`; `scripts/hooks/guard-bash.mjs` is the one standalone gate.
45. **Root wrapper drops metadata:** wrappers preserve the complete marker table and are checked against direct root resolution.
50. **Test double's fabricated identifier reaching code that acts on it:** a pid, fd, port, lock path or handle invented by a mock reaches production code that registers, signals, writes or deletes by it (#2042, #3091).
59. **Generated edit with unlisted consumers:** Screen: apply the generator's real output to the real tree (all-eligible case included), build, and run every test that mentions the field or the registry; this sweep is manual (#3994 F1, r3).
66. **In-process module double with a real seam:** when a `clients/` module has a test setter, adopter, or reset, drive that seam; keep a double only at a process or host boundary.
67. **Sink read before drain:** a log sink's `log`/`append` only enqueue, so a test that reads the sink's byte offset, line count, or rows while one of its own writes is queued counts late bytes on the wrong side of its window, or misses them.
68. **Model switch drift:** Screen: for a mapped file's diff, list the CONSTANTS in the family's as-built `formal/<family>/*.cfg` and check each against the changed branch.
69. **Enumerated detector:** Screen: plant an alias, an indirect call and a value reached through another binding, and quote each result; every green plant is fixed or named as a residual.
73. **Fixture adopts an ancestor root:** a fixture created with no project marker inherits whatever root sits above it, so one stray `.git` at the tmp root became the project root and #4559's quick-mode cell failed three pre-push runs.
76. **Instrument attributes by id and order, not by the emitting subject:** a probe that brackets each phase with an offset into a buffered async sink, and drains rows by subject id alone, folds a sibling's late row into its own phase.
77. **Cancellation read as failure:** an aggregate that compares each shard's result against `success` reds a required check when the shard finished every step and lost its race with `timeout-minutes`, and no rerun recovers it, because the infra-kill classifier reads only `failure` runs.
78. **A dependency's cache directory attributed to the fixture that triggered it:** a loader that materialises `os.tmpdir()/<tool>` on the caller's own stack looks like a fixture sibling, so the creator recorded for it is accurate per process and wrong per cause, and the sweep reds a file that never created it.
81. **Synchronous native-tree walk holds every tree:** Screen: does the loop's body parse, and does it reach a `setImmediate` or a real I/O await per iteration?
82. **One home variable pinned, the rest left at the real home:** Screen: which directory does the process I run resolve from, and is every variable that names it pinned?
85. **Default-budget tree census:** Screen: does this case call a walker or read a binding one produced, and is its budget one of those two forms?
86. **Turn-count wait for real I/O:** Screen: does the wait end on the event it waits for or on a real-clock deadline, never on a count?
92. **Test double with a result shape the real producer never returns:** Screen: was the double's result shape copied from a real run of the producer, or driven through `tests/support/fake-child.ts`, or written by hand?
96. **Gate that passes an outcome it never named:** Screen: list the outcomes this gate can see, including empty, missing, skipped, cancelled, thrown and `NaN`. Which ones reach pass or skip though nobody named them?
97. **A flag subject reads a cell that could not judge:** Screen: for each subject, what does the cell read when it judged nothing, and what does the subject read then?

</important>

<important if="session, turn or generation lifecycle">

### session, turn or generation lifecycle

17. **Process latch for session state:** every once-latch has a session reset; session dedupe belongs in the degradation ledger where possible.
19. **Re-derived identity:** carry resolved identity or correlation across asynchronous stages; do not reconstruct it from ambiguous later inputs.
20. **Staleness-only fallback:** stale work is not proof of ownership; require origin provenance before claiming it.
21. **Late loser overwrite:** concurrent writers carry a monotonic generation; mutation of the generation guard must turn a test red.
22. **Session-straddling write:** capture the session generation before an await and check it before publishing.
23. **Advanced cursor predicate:** predicates about the starting leaf receive the starting path, not the loop cursor.
25. **Module-scope uniqueness assumption:** process evaluation can create multiple copies; process-wide registries and latches use `getProcessSingleton`.
30. **Load-time platform constant:** use a live platform read or an isolated fresh import for every platform branch test.
55. **Field inherited across entry kinds:** when a coalescing queue carries a field from a replaced entry into its replacement (a read stamp, a save flag), check every kind the replacement can be, not only the kind the fix was written for (#3491: a queued close inherited a stale touch's read stamp and the stale-read drop discarded the close).
56. **Subset without a population verdict:** when a mechanism, policy, guard, or optimisation targets N of M members, name the excluded default and a generalization verdict; see `docs/pi-lens-reviewer.md` (recurrence: #3622).
57. **Released-writer input shapes:** property-test generators include the input shapes produced by older released writers (#3594 R2-F1).
58. **Known identity carried forward:** when a producer knows an identity, carry it through asynchronous stages instead of re-deriving it downstream (#3643 F3).
70. **Joined single flight answers for edits after it started:** Screen: for a join, list the writers that can store the row between the join and the next scan, and show the finding survives each.
71. **One signal wired consumer by consumer:** Screen: for a new detector, notifier or staleness marker, list every consumer that holds state derived from the same content, and show each one receives the change or record why not.
72. **Process-global last-write-wins session field:** a field that holds one session's value for the whole process answers for whichever session wrote last, so a second live session overwrites what another one read.
87. **Factory-time read of a host value set later:** pi applies an extension flag's command-line value after every factory has run, so a flag read while the factory runs answers the registered default. Screen: does any flag read run while the factory runs, and does the host test apply the value after the factory, as pi does?

</important>

<important if="availability policy or installer">

### availability or installer

52. **A second store answering the same availability question:** a new latch, map or cache answering "can `<tool>` run, at what path" beside the shared policy (`availability-policy.ts`, `createAvailabilityLatch`).

</important>

<!-- markdownlint-enable MD029 -->

## Standing invariants

The invariants hold across the tree. Each file below holds one seam's full
text, opened by the condition that loads it; the third column names the paths
it governs. Read the file for the seam a brief or a diff names.

| seam | file | source paths it covers |
| --- | --- | --- |
| Language and configuration | [docs/invariants/language-config.md](docs/invariants/language-config.md) | `clients/language-registry.ts`, `clients/config-core/`, `clients/tool-config.ts`, `rules/`, `tools/` |
| Paths, data, and operating systems | [docs/invariants/paths-os.md](docs/invariants/paths-os.md) | `clients/path-utils.ts`, `clients/file-utils.ts`, `clients/installer/index.ts`, `tests/support/` |
| LSP, trust, and process execution | [docs/invariants/lsp-trust-exec.md](docs/invariants/lsp-trust-exec.md) | `clients/lsp/`, `clients/safe-spawn.ts`, `clients/session-repository.ts`, `scripts/`, `formal/` |
| LSP feedback and conformance | [docs/invariants/lsp-feedback.md](docs/invariants/lsp-feedback.md) | `clients/lsp/spec-contract.ts`, `clients/lsp/server-traits.ts`, `clients/lsp/wait-policy/`, `clients/lsp-budget.ts`, `scripts/probe-lsp-conformance.mjs`, `scripts/lib/lsp-conformance.mjs`, `scripts/lib/lsp-production-budgets.mjs` |
| Dispatch, runners, formatters, and installers | [docs/invariants/dispatch-runners.md](docs/invariants/dispatch-runners.md) | `clients/dispatch/`, `clients/formatters.ts`, `clients/installer/`, `clients/test-runner-client.ts`, `tests/fixtures/runner-output/` |
| Caches, stores, and project intelligence | [docs/invariants/caches-stores.md](docs/invariants/caches-stores.md) | `clients/durable-store.ts`, `clients/content-stamp.ts`, `clients/review-graph/`, `clients/word-index.ts`, `tools/` |
| Session, telemetry, and delivery | [docs/invariants/session-telemetry.md](docs/invariants/session-telemetry.md) | `clients/runtime-*.ts`, `clients/session-lifecycle.ts`, `clients/degradation-ledger.ts`, `clients/finding-delivery-gate.ts` |
| Git guard and host adapters | [docs/invariants/git-guard-host.md](docs/invariants/git-guard-host.md) | `clients/git-guard.ts`, `clients/inline-blocker-fields.ts`, `clients/deferred-runner-blockers.ts`, `clients/lens-engine.ts`, `index.ts`, `mcp/` |

## Seam owners

One lookup for who owns a centralized concern. Call the owner; never
re-derive its rule at a consumer (shape 83). If the owner lacks what
you need, extend the owner. A new owner needs a stated reason in the
PR body and its table row in the same PR. `tests/config/seam-owners-table.test.ts` parses this table and
reddens when a named module or exported symbol rots. A row names the
owner to call and extend even where its concern also appears under
"Concerns with no single owner yet"; that list records the open fold.

### Paths, files and roots

| Concern | Owner | Never re-derive |
| --- | --- | --- |
| Path spelling, key, identity, transformation and URI ingest | `clients/path-utils.ts` (`normalizeMapKey`, `realpathOrResolve`, `normalizeEphemeralMapKey`, `toPosix`, `uriToPath`, `uriToDiskPath`); a pi tool's path argument: `clients/host-tool-path.ts` (`resolveToolCallFilePath`, `resolveHostToolPath`); a path shown to a person or an agent: `clients/path-types.ts` (`showPath`: relative inside the folder it is shown from, the full path outside it); a path a tool reports, typed: `clients/path-types.ts` (`toolBaseDir`, `resolveReported`, `pathKeyOf`, and `ownDiskPath` for a path git prints or a config or pointer file names, from the folder git ran in or the one that file is relative to, leaving dot-dot segments for the system to follow unless the reading tool folds it itself; a path a store recorded is read the same way, and `clients/git-tracked-ignore.ts` `trackedFileId` asks the tracked set) | A `path.resolve`-first key, a second normalizer for spellings, or a hand-rolled slash fold or file-URI parse outside the ingest boundary. Guard: `no-restricted-properties` in `.oxlintrc.json` refuses `resolve`/`relative` in `index.ts`, `clients/`, `tools/`, `mcp/`; the file list in its override only shrinks. |
| Analysis-root classification | `clients/analysis-root.ts` (`classifyAnalysisRoot`, `resolveSessionConfigRoot`) | A second classifier for session, linked-worktree, adopted, or none files. |
| Which git checkout is this folder in, which linked worktrees does it have, and what is its HEAD? | `clients/review-graph/git-identity.ts` (`resolveGitCheckout`, `resolveLinkedWorktreeOwner`, `listLinkedWorktreeRoots`, `resolveGitIdentity`) | A private reader of a `.git` file or folder, or a spawned `git` on a path that runs while the process exits. |
| The folder a path a tool reports belongs to | `clients/dispatch/runners/utils/tool-failure.ts` (`reportedPath`, `readReport`: each runner and project scanner diagnostic adapter passes the folder its tool ran in); `clients/dispatch/runner-context.ts` (`resolveRunnerPath`, the given folder and no other); `clients/path-types.ts` (`resolveReported`, which refuses a network path from a local folder). Trivy secrets and govulncheck call sites are also anchored at the scan root when stored | A parent-folder search, a disk probe to pick a base, or a bare file name handed to the dispatcher. |
| Data directories | `clients/file-utils.ts` (`getProjectDataDir`, `getGlobalPiLensDir`) | A spelled-out project-data or machine-state path. |
| Ephemeral and temp-root classification | `clients/ephemeral-root.ts` (`isEphemeralCheckoutRoot`, `isPiOwnedTempPath`) | A per-consumer temp-root check on raw spellings. |
| The script blocks of a markup file (`.vue`; the reader takes `.svelte` too), and whether the import graph reads one | `clients/sfc-script.ts` (`readSfcScript`, `isSfcFile`) | A regex over the open markup, or a second script extractor. |
| File-kind extensions | `clients/file-kinds.ts` (`KIND_EXTENSIONS`) | A private extension-to-kind or extension-to-language map beside this table. |
| Is this a tree-sitter rule file pi-lens ships, or a user's or a project's? | `clients/tree-sitter-query-loader.ts` (`isBundledQueryFile`) | A second path test against the bundled rules folder. |
| Is this file a test, generated, config or migration file? | `clients/file-role.ts` (`detectFileRole`, `testGateRole`, `isTestRolePath`, `isTestFileName` for the name alone); `clients/file-utils.ts` (`isTestFile`, the wider skip gate that adds fixtures, mocks and test utilities); `clients/generated-artifacts.ts` (`classifyGeneratedOrArtifactDetailed`, `isGeneratedOrArtifact`) | A private test-name or generated-file check. |
| Which trees does an external directory-walking scanner skip? | `clients/scratch-tree-policy.ts` (`getScratchTreeGlobPatterns`, `getScratchTreeDirNames`, `getScratchTreeFnmatchPatterns` for vulture, whose patterns are anchored at the project root, `nestedWorktreeOffsets` for linked worktrees, and for a secret scanner only `getSecretsLaneAllowlistPaths`, `getSecretsLaneSkipGlobs` (trivy) and `isUnderSecretsLaneScratchTree`) | A private scratch or cache exclude list, or the broad list on a secret scanner. |
| Read of a whole project file, with a type check and a size limit | `clients/bounded-file-read.ts` (`readBoundedFile`, `readBoundedFileAsync`) | A bare `readFileSync` of a file the project supplies, or a `stat` size gate before one. |
| Freshness of the project files import resolution reads | `clients/review-graph/resolver-project-files.ts` (`resolverProjectFilesFresh`, `readResolverJson`, `readResolverText`, `readResolverWorkspaceMembers`, `observeResolverProjectFile`) | A resolver read of a project file outside these recording helpers, or a second stamp of one. |
| Atomic file write | `clients/atomic-write.ts` (`writeFileAtomic`, `writeFileAtomicAsync`) | A hand-rolled write-temp-then-rename beside this seam. |
| Line-ending fold to LF (CRLF and lone CR), and the read guard's line numbering | `clients/host-edit-normalize.ts` (`normalizeToLF`); `clients/read-guard.ts` (`splitLines`, `scanFileLines`) | A `.replace(/\r\n/g, "\n")` copy or any other CR literal beside the owner; a site that needs a different answer is a row in `tests/config/line-ending-owner-census.test.ts` with its reason. |

### Processes, spawns and install

| Concern | Owner | Never re-derive |
| --- | --- | --- |
| Tool install and binary resolution | `clients/installer/index.ts` (`TOOLS`); `clients/dispatch/runners/utils/runner-helpers.ts` (`resolveToolCommandWithInstallFallback`, `resolveInstalledToolCommand`, `resolveAvailableOrInstall`) | A PATH probe, download, or managed-binary path beside the installer. |
| Which program runs a Node script, and whether a server start failed for want of it | `clients/node-runtime.ts` (`nodeProgram`, `hostNodeDir`, `startNotingNode`); `clients/lsp/diagnostic-binding.ts` (`primaryUnavailableCause`, the no-Node cause) | `process.execPath` as the program or its folder (a standalone pi is not Node; `.oxlintrc.json` refuses the read); testing for Node again where a sentence is written. |
| Tool availability policy and latch | `clients/dispatch/runners/utils/availability-policy.ts` (`createAvailabilityLatch`, `isLatchingOutcome`) | A second "can this tool run" latch, map, or cache (shape 52). |
| May a command whose spawn timed out run again this session? | `clients/spawn-timeout-cooldown.ts` (`isInSpawnTimeoutCooldown`, `reserveSpawnTimeoutRetry`, `settleSpawnTimeoutRetry`) | A per-tool "it hung" flag, or a retry that does not reserve its one slot. |
| Subprocess spawn and owned-child process-group lifetime | `clients/safe-spawn.ts` (`safeSpawnAsync`, `releaseOwnChildPid`); `clients/pid-liveness.ts` (`realIsProcessGroupGone`) | A direct child-process spawn outside the safe-spawn seam, or a leader-only liveness or kill judgement for a child tree. |
| Tool working directory and the project root of a runner, formatter, tool or language server | `clients/tool-cwd.ts` (`ROOT_RULES`, one rule row per subject, read by `resolveProjectRoot` and `resolveToolCwd`); `clients/lsp/server-roots.ts` (`serverRoot`, which builds each language server's root from its row) | A per-runner cwd choice (shape 40), a nearest-marker climb outside the owner, or a marker list outside the owner (the `project-root` kernel row's `root-climb` and `marker-list` primitives). |
| The package argument a Go tool gets for a file, and what a copy of the file needs beside it | `clients/go-client.ts` (`goPackageArg`, `goLintTarget`, `goFilesBeside`, `goErrorUnjudged`) | A Go check given one file, a second `./dir` rule, "not named as left out" read as covered, or every compile error of a lone run dropped |
| One run shared by callers that ask for the same work at once | `clients/single-flight.ts` (`createSingleFlight`) | A private in-flight promise, or a map of them, that callers join. |
| Did this caller stop waiting, or did the shared work fail? | `clients/single-flight.ts` (`isCallerRelease`, `unlessReleased`) | An `AbortError` name check, or a catch that records a caller's own cancel as a failed tool or server. |
| Shell command tokenization | `clients/bash-file-access.ts` (`tokenizeShellCommand`) | A second shell lexer in a consumer of a command string. |
| An idle-eviction timer or an exit flush, in a process that loads pi-lens again at every `/reload` | `clients/module-copy-hooks.ts` (`setIdleTimer`, `onProcessExit`); one hook for every copy: `clients/process-singletons.ts` (`getProcessSingleton`) | A minutes-long `setTimeout` or a `process.once("exit", …)` per module copy: the process then keeps the whole replaced copy (#6749). |
| A child's PATH: its value, and folders before or after it | `clients/safe-spawn.ts` (`withSearchPath`, `combinePathValuesForPlatform`, `searchPathValue`, `addToProcessSearchPath`) | A template string that joins a folder and `process.env.PATH`, or a read that falls back from `PATH` to `Path`. The caller keeps its folder list and its trust check. |
| How is a probe that reads no project spawned? | `clients/tool-probe.ts` (`probeToolAsync`, `untrustedProbeOptions`) | A probe that reads no project spawned through raw `safeSpawnAsync`. A probe that reads the project keeps its `cwd` and is not this row. |

### Stores, caches and records

| Concern | Owner | Never re-derive |
| --- | --- | --- |
| Durable read/modify/write | `clients/durable-store.ts` (`readDurableStore`, `commitDurableStore`, `commitDurableStoreAsync`, `jsonObjectStore`) | An unlocked read-modify-write of a shared record. |
| Did a fixer's run fail, change the file, or find nothing to fix? | `clients/file-utils.ts` (`autofixFailure`, `detectFileChangedAfterCommand`) | A fixer result read as a count, where a failed run and nothing to fix are both zero. |
| Degradation records | `clients/degradation-ledger.ts` (`recordDegradation`, `recordDegradationOnce`, `incrementDegradationCount`) | A free-form log or warning where a bounded ledger record belongs. |
| Which files depend on this file through imports, re-exports and includes followed? | `clients/review-graph/query.ts` (`importDependentFiles`, `computeImpactCascade`, `computeTransitiveImpact`) | A walk over `imports` edges beside `importDependents`, which misses the importers behind a re-export. |
| Which files does a Python import statement name, and can a file reach a definition its reference only names? | `clients/review-graph/import-resolvers.ts` (`resolveImportRef`); `clients/review-graph/python-bindings.ts` (`pythonBindingCheck`) | A `resolveImportToFiles` call on a Python source that drops the submodules it names, or a Python link from a unique name alone. |
| Project and own-store JSON read | `clients/json-cache-read.ts` (`readProjectJson`, `readProjectJsonAsync`, `readOwnJson`) | A private try/parse/catch that reads a broken own store as absent. |
| NDJSON logging | `clients/ndjson-logger.ts` (`createNdjsonLogger`) | A bespoke synchronous append logger on a hot path. |
| Bounded in-memory caches | `clients/bounded-cache.ts` (`BoundedFifoMap`, `BoundedLruCache`, `BoundedSet`) | An unbounded module-level Map or Set beside a bounded container. |
| Disk-change publication | `clients/disk-changes.ts` (`publishDiskChange`, `subscribeDiskChange`); `clients/agent-delete.ts` (`publishAgentDeletes`) for a delete the agent made | A change detector hand-wiring the consumers it remembers. |
| Does a language server know that a file changed, appeared or went? | `clients/lsp/file-changes.ts` (`FileChanges`) | A second record of what a server was last told about a file, or a second route that sends it a watched-files event for a changed one. |
| Does an open document still match what is on disk? (Whether the server is told of a changed file is the row above.) | `clients/lsp/document-drift.ts` (`DocumentDriftSync`, `DocumentDriftTracker`) | A second record of what a server holds compared against disk, or a second paced re-push of held documents. |
| Who is told when pi-lens renames a file for a language server? | `clients/lsp/rename-file.ts` (`renameFile`) | A second `willRenameFiles` / `didClose` / `didRenameFiles` sequence beside it. |
| Whether a file depends on one that appeared or went | `clients/lsp/dependency-scope.ts` (`judgeDependencyScope`) | A second match of import text to file names. |
| The record of an edit the agent's host reports (worklist, change log, cascade note) | `clients/file-edited.ts` (`recordFileEdited`); `clients/mcp/hook-edit.ts` (`readHookEdit`) for the hook's payload | A host adapter that writes `turn-state.json` or a change-log row for an edit itself; registering a file a caller only asked about (`pilens_analyze`). |
| Writer-route recording | `clients/mutation-bridge.ts` (`recordMutationOutcome`); `clients/writers.ts` (`WRITERS`) | A file-writing route that records nothing or through its own recorder. |
| What did a shell command change that its text does not name? | `clients/opaque-mutation-scan.ts` (`shouldRunOpaqueRecovery`, `resolveOpaqueRecoveryRoots`, `recoverOpaqueChangesViaGit`) | A second before-and-after file scan, or a `git status` read of your own around a command. |
| Did the language server see the files as they are on disk: may its answer read clean, or a stored one be replayed? (Whether a finding's own file changed since it was produced is the finding freshness row.) | `clients/out-of-band-changes.ts` (`lookBeforeAnswer`); `clients/project-disk-stamp.ts` (`readProjectDiskStamp`, `stampCovers`) | An LSP diagnostics answer or cache replay without a prior look, or a second disk stamp. |
| The turn-end test-run record (`test-runner-findings`) | `clients/test-run-record.ts` (`commitTestRunRecord`, `beginTurnDeferrals`) | A write of the record outside the owner (`tests/config/test-run-record-census.test.ts` refuses it). A snapshot spread through a publish is not a census hit; `tests/clients/runtime-turn-test-record-6208.test.ts` holds it. |

### Findings and verdicts

| Concern | Owner | Never re-derive |
| --- | --- | --- |
| Finding freshness verdict and path-freshness gate | `clients/freshness.ts` (`freshnessFromMtime`, `statFindingPath`); `clients/advisory-provenance.ts` (`gateFindingsByPathFreshness`, `findingPathFreshness`) | A second mtime/content freshness stamp or verdict, or a per-surface stale-drop loop beside the gate. |
| Finding delivery and surfaces | `clients/finding-delivery-gate.ts` (`DELIVERY_SURFACES`, `assertNoDeliveryBypass`) | A rendering path that bypasses the delivery-surface registry. |
| What pi-lens tells the agent on its own: the transcript entry (its text, `display`, whether the branch holds it) and what waits for one | `clients/transcript-delivery.ts` (`findingMessage`, `readTranscript`); `clients/turn-finding-entries.ts` (`createTranscriptEntries`) | A message to the model with no session entry, a changed request, or a second record of what the transcript already holds. |
| Which of a tool's findings are about this file, given the folder it resolves against | `clients/dispatch/runners/utils/tool-failure.ts` (`readReport`, through the sink it hands the parser) | A runner's own resolve-and-compare filter, which reads a path under the wrong folder as a clean file (#6761). |
| What does the agent hear about a linter or server that did not check this file? | `clients/dispatch/coverage-notice.ts` (`buildCoverageNotice`, `withRejectedNotice`, `resetCoverageNotices`) | A second notice, unchecked verdict or said-once record built from runner rows elsewhere. |
| Finding policy | `clients/dispatch/finding-policy.ts` (`applyPushedFindingPolicy`, `applyFindingPolicy`, `applyLspFindingPolicy`) | An inline-ignore, disposition, or policy filter re-derived at a consumer. |
| Finding identity | `clients/finding-identity.ts` (`findingIdentity`, `stableFindingId`, `crossLaneKey`) | A second hash or key for "the same finding". |
| Do two tools' rows state one problem (delta, recorded-blocker carry, panel), who may still say so, and when is a blocker its own tool dropped released? | `clients/blocker-ledger.ts` (`decideHeld`, the release); `clients/dispatch/rule-id-normalize.ts` (`reportsSameProblem`, either direction, `restatesFinding` for which copy stands, `mayRestate`, by rule alone); `clients/owed-restatement.ts` (`owedRestaters`, `releaseUnowedRestatements`, for who still owes the answer) | A private line, rule or column pairing, a two-direction `restatesFinding` lambda at a consumer, or an exit that releases or keeps a held row by its own test. |
| Settled collect-later verdict and verdict retirement | `clients/deferred-runner-blockers.ts` (`judgeDeferredRunnerFindings`, `retireSettledRunnerBlockers`) | A freshness-then-policy verdict or retire/keep rule re-implemented at the commit gate or turn end, or one that "mirrors" the gate instead of calling the owner. |
| Late language-server answer | `clients/late-answer-drain.ts` (`judgeLateAnswer`, `readLateAnswers`, `reconcileLateAnswer`, `hasStoredLateAnswer`, `dependentsAnsweredSince`) | A turn-end, settle or commit-gate reader deciding for itself whether a late answer is in, gone or stale, or sending its own diagnostic request, counting them or limiting them; recording or retiring a late blocker outside it, or for primary servers only. |
| Edit scope of a blocking `ast-grep` server finding | `clients/dispatch/types.ts` (`isOutsideEditScope`); `clients/dispatch/late-delta.ts` (`changedLinesFor`) | An on-time or late path testing the finding's span against the changed lines itself, or keeping its own copy of a write's changed lines. |
| Did the file hold a linter's finding before its first edit this session, and why does nobody know? | `clients/dispatch/pre-edit-seed.ts` (`originReader`, `takeOrigins`, `withUnknownOrigin`, `ageNow`, `noteMayHaveChanged`, `onlyMayHaveChanged`) | A read of the pre-edit record outside the owner, a second match of findings against it, or a missing answer read as "the file was clean". |
| Running linters on given bytes (a file before its first edit, a late answer, a staged file) | `clients/dispatch/seed-lanes.ts` (`capturePreEditLinterFindings`, `askLateAnswers`, `prepareSeedLaneRun`, `dispatchSeedLanes`) | A caller choosing the seed linters, writing its own copy beside the file, or asking a late answer itself. |
| Which rows of an answer that arrives after the write are old, new or unknown? | `clients/dispatch/late-delta.ts` (`lateDeltaAnswer`, `isOld`); `clients/dispatch/earlier-look.ts` (`pairMovedRows`, for a row the write moved) | A second old/new split of rows. The inline run's split is `filterDelta` in `clients/dispatch/dispatcher.ts`: extend it there. |
| How does a diagnostics tool report the findings of linters beside the main answer: which are listed, which are summarized by rule, and what was left out? | `clients/dispatch/auxiliary-summary.ts` (`planAuxiliary`, `assembleAuxiliaryListing`, `auxiliaryDisclosures`, `auxiliaryDetails`) | A rule filter, partition, summary, footer or shown count worked out in a tool. Exceptions: the project rows of delta mode, which are never summarized, and counts that only go to a log. |
| Which findings does a capped list keep? | `clients/findings-cap.ts` (`capFindings`) | A local select-and-slice by rank. |
| What does a turn end clean up, and on which exit? | `clients/turn-end/settle.ts` (`settleTurn`) | A cleanup list written at one `return` of the turn-end composer; a new exit is a `TurnExit` and its rule goes in the owner. |
| Which recorded blockers are still true at turn end, how is each said, and what is committed once delivered? | `clients/turn-end/blockers.ts` (`sweepRecordedBlockers`, `settleRecordedBlockers`, `liveReplayPart`, `resyncCommitGateForReadOnlyTurn`, `retireRenderedWidgetDemotions`) | A recorded blocker swept, demoted, worded or retired in the turn-end composer, or a second policy verdict over the recorded rows there. |
| Which waiting language-server answers does a turn end tell, and what happens to each pair and each cut late row? | `clients/turn-end/late-answers.ts` (`takeLateAnswers`, `createLateRows`) | A drain, settle or re-arm of a pending pair in the turn-end composer, or a second split or cut rule for late rows. |
| What happens to a late linter run at turn end? | `clients/turn-end/late-runners.ts` (`tellLateRunners`) | A drain, widget or runner record, replay hold, skip or failure note, retry line or late-row part for a collect-later run written in the turn-end composer. The verdict itself stays with `judgeDeferredRunnerFindings`, which the commit gate calls too. |
| Which cascade runs are in at a turn end, what is said of each, and what happens to a run that is delivered, cut or superseded? | `clients/turn-end/cascade.ts` (`settleTurnCascade`) | A take, supersede filter, claim or restore of a cascade run, a section or a coverage-gap note worded in the turn-end composer, or a second `appendCascadeRun` restore at turn end. |
| Which turn-end scans run, and how is each scanner's section worded? | `clients/turn-end/lanes/knip.ts` (`runTurnEndKnip`); `clients/turn-end/lanes/dead-code.ts` (`runTurnEndDeadCode`); `clients/turn-end/lanes/trivy.ts` (`renderTrivySections`); `clients/turn-end/lanes/madge.ts` (`checkTurnEndCircularImports`); `clients/turn-end/lanes/govulncheck.ts` (`govulncheckLane`); `clients/turn-end/lanes/secrets.ts` (`secretsLane`); `clients/turn-end/project-scan.ts` (`readScanBaseline`, `offerScanDelta`: the steps knip and dead code share) | A scanner's run, delta, wording or carried state in the turn-end composer; a lane that pushes a part or calls the freshness gate. |
| Which tests does a turn end start, and what does the finished batch store? | `clients/turn-end/test-runs.ts` (`startTurnEndTests`) | A test target picked, a batch started or a batch outcome judged in the turn-end composer. |
| How is the turn-end message cut to size? | `clients/turn-end/message-cap.ts` (`capTurnEndMessage`, `turnEndKeptChars`) | A second character cut of turn-end text. |
| Which parts of the turn-end message reach the agent, was all of it already told, and what is recorded as told? | `clients/turn-end/delivery.ts` (`fit`, `deliver`) | A cap, repeat check, hold settlement or staged record of the turn-end message written in the composer. |
| Which delivery slot holds an addressee's turn-end message? | `clients/turn-end-deliveries.ts` (`updateDeliverySlot`, `readDeliverySlot`, `deliveryId`) | A write of turn-end deliveries outside the slot. |
| Slow runner that answers after the edit (which runners wait, and one queued rerun per file) | `clients/dispatch/collect-later-tier.ts` (`classifyObservedRunner`, `runCollectLater`) | A per-linter background run, slow-tool list, or rerun queue. |
| Which runners does a file kind get in this session? | `clients/dispatch/runner-selection.ts` (`getDispatchGroupsForKind`, `sessionRunnerRegistry`) | A second registry, or a group list built beside the dispatch. |
| Runner outcomes | `clients/dispatch/runners/utils/spawn-outcome.ts` (`RunOutcome`, `classifyRunOutcome`) | A verdict derived from a raw exit code at a consumer. |
| Clean verdicts | `clients/dispatch/types.ts` (`cleanVerdict`, `checkedVerdict`); on the runner side `clients/dispatch/runners/utils/tool-failure.ts` (`finishParsedRun` for CLI runs, `finishLaneRun` for the in-process lanes: the language server, tree-sitter, fact rules, ast-grep-napi, each saying clean only from `checkCompleted`) | A local "was the scope checked" decision beside the producer; a runner returning a clean result for exit 0 itself, or a parser answering `[]` for output that is no report; a runner writing its own verdict or notice for a config its tool rejected (it passes `finishParsedRun` the `rejectedConfig` fact); a second question to a tool that already ran, judged by the runner itself (`secondAnswer` in `tool-failure.ts` judges it). |
| May an empty language-server answer for one file read clean? (`lsp_diagnostics` and the `mode=full` sweep ask it; the per-edit runner does not yet) | `clients/lsp/answer-verdict.ts` (`judgeAnswer`) | A second root-fallback, content-binding or stale-risk test beside an empty answer. |
| In which words does a diagnostics tool say why a file has no confirmed answer? | `tools/unconfirmed-reasons.ts` (`describeUnavailableReason`, `formatUnconfirmedReasonClause`, `tallyUnconfirmedReasons`) | Cause wording written inside one tool, so one cause reads differently on two surfaces. |
| What does a checked file's LSP answer become (lowered by a silent auxiliary, demoted, filtered, footer row, blocker retire)? (`lsp_diagnostics` single and batch; a cache replay and `lsp_navigation` do not ask it) | `tools/lsp-diagnostics.ts` (`applyCheckedAnswer`) | A second copy of those steps in a caller of `collectDiagnosticsForFile` or `checkFile`. |
| Staged-delta commit reading, and which linter skips hold a commit | `clients/staged-delta.ts` (`gateStagedDelta`, `stagedDeltaDecision`); the skips: `clients/dispatch/types.ts` (`unansweredAtCommit`) | A commit verdict derived from shell text where the staged read answers. |
| Whether anything checks a file on write | `clients/dispatch/primary-group.ts` (`primaryGroupFor`) | A file-kind test (`if (!kind)`) as the answer for a file a language server handles. |
| Is a blocker section or a test's commit hold about a file that is gone? | `clients/git-guard.ts` (`releaseDeletedTestHolds`) | A second existence check with its own error handling: only a missing file under a project folder that answers counts as gone, and any other stat error keeps the hold. |
| Inline-blocker records and their rules (BlockerLedger, owned by `RuntimeCoordinator` as `runtime.blockers`) | `clients/blocker-ledger.ts` (`BlockerLedger`, `gateCountedRecords`, `rearmOnReobservation`, `outsideChangeOf`, `narrowedRecord`, `recordedFindingKey`) | A copy of the records a reader keeps in step by hand (`updateGitGuardStatus(false, "")` after a retire), a second freshness binding beside `recordedAtMs`/`recordedSize`/`recordedHash`, or a new own-file changed-on-disk judge outside `outsideChangeOf` (two remain for the freshness slice to fold: `firstExpiredSuppressionVerdict` in `clients/git-guard.ts` and `detectSelfDrift` in `clients/blocker-freshness.ts`). Whether a row outlives a change to an import of its file is `importReaderOf`'s answer, and `clients/blocker-recheck.ts` runs its linter again: never a second "is this row a language server's" test that retires or keeps a non-LSP row. |

### LSP

| Concern | Owner | Never re-derive |
| --- | --- | --- |
| How long may a diagnostics wait on a server last, and how is any wait bounded? | `clients/lsp/wait-policy/classification.ts` (`classifyServerWaitTier`); `clients/lsp/wait-policy/auxiliary-allowance.ts` (`auxiliaryAnswerDeadline`); `clients/lsp/wait-policy/server-wait.ts` (`serverWaitLeftMs`, how long after a send a server may still publish); `clients/deadline-utils.ts` (`withDeadline`, `withBudget`, `bounded`) | A wait tier, auxiliary allowance or deadline hand-rolled per call site. |
| How many language servers may this machine run? | `clients/lsp-budget.ts` (`decideLspBudget`, `getLspBudgetCeiling`) | A second process-count cap. |
| Did this LSP touch confirm clean (may a server's silence read clean), and why is a primary unavailable? | `clients/lsp/diagnostic-binding.ts` (`resolveTouchVerdict`, `primaryUnavailableCause`, `touchPrimaryAnswered`); `clients/lsp/wait-policy/silence-gate.ts` (`confirmSilence`) | A clean or unavailable reading of a touch or of a silent server. |
| LSP request timeout, cancel and release (`safeSendRequest` + `RequestBound`) | `clients/lsp/client.ts` (`navRequest`, `runServerCommand`, `isConnectionBusy`) | A per-caller request timeout, cancel or busy-release beside the sender that owns them. |
| Is a language server told of a changed file? | `clients/lsp/file-changes.ts` (`FileChanges`); `clients/lsp/client.ts` (`LSPClientInfo`) | A choice of clients by the changed file's extension, which leaves out a server that registered a watcher for the file. |
| Which language server serves a file? | `clients/lsp/config.ts` (`primaryServerId`, the configured one); `clients/lsp/wait-policy/classification.ts` (`resolvePrimaryServerForWaitPolicy`, the one with a live client) | A first-non-auxiliary filter at a consumer. |
| What does an LSP server setting resolve to? | `clients/lsp/resolved-config.ts` (`resolveLspConfig`, over the merged resolution); the per-field trust gate is `clients/lsp/config.ts` (`compileLspRegistry`) | A second read of `lsp.servers`, `serverOverrides`, `disabledServers` or `warmFiles` from the merged value. Which file turned a server off is `serverDenialSource`, in the same module. |
| May a server be asked again about unchanged bytes? | `clients/lsp/cascade-tier.ts` (`serverCanBeAskedAgain`); `clients/lsp/server-traits.ts` (`answersUnchangedResend`) | A read of the `resendRecheck` literal, or a check on the server name. |
| Does the cascade ask an importer again, and why? | `clients/dispatch/cascade-reask.ts` (`askUntilAnswered`) | A second re-send of a neighbour's document, or a reason to ask judged, in `integration.ts`. |
| LSP server role and traits | `clients/lsp/server-traits.ts` (`isAuxiliary`, `serverTraits`) | A comparison against the role literal, or a re-derived trait default. |
| Which auxiliary servers are enabled, disabled or not run? | `clients/dispatch/auxiliary-lsp.ts` (`enabledAuxiliaryLspServerIds`, `isAuxiliarySwitchedOff`, `auxiliaryServersNotRun`, `configDisabledAuxiliaryLspServerIds`, `AUXILIARY_LSP_PROFILES`) | A second read of which auxiliaries flags or operator configuration enable. |
| LSP wait strategies | `clients/lsp/wait-policy/strategies.ts` (`getStrategy`, `SERVER_DIAGNOSTIC_STRATEGIES`, `ANALYZED_NOTICES`) | A per-server publish-behaviour guess outside the strategy table. |
| LSP diagnostic evidence (`state.evidence`, `DiagnosticEvidence`) | `clients/lsp/diagnostic-evidence.ts` (`storePushAnswer`, `clearDiagnosticsForPath`, `clearPullStateOnRefresh`, `retainFindingsOnClose`, `retractUnscannedEmptyPublications`) | A write to an evidence field outside the module (the mutable fields are module-private and `state.evidence` is a read-only view, so `tsc` refuses it), or a hand-written clear beside the named ones (`tests/clients/lsp/diagnostic-evidence-clears.test.ts`). |
| LSP pull requests (`state.pulls`, `PullRequests`): what was asked, how each ended, and whether a reply is still about the current bytes | `clients/lsp/pull.ts` (`createPullRequests`, `pullSourceKey`, `takeAnswerSerial`) | A `textDocument/diagnostic` send, a retry or cancel of one, or a second record of what is open, failed or superseded outside the module (the records are private to `createPullRequests`; what an answer proves stays with the evidence row above). |
| Pending late-primary and auxiliary pair store writes | `clients/lsp/pending-aux-coverage.ts` (`settleDrainedPendingPair`, `withPendingPairClaimsAtSettle`, `consumeSettledPendingPair`, `keepSettledPrimaryPair`, `releaseClaimedSettledPairs`, `carryUntoldFindings`, `oweDependentAnswer`, `hasNewerLatePublication`) | A write to the pair store outside its named operations (`tests/config/pending-pair-store-write-census.test.ts`, which reads imports and their uses). A caller re-deriving the restore, budget and live-entry order is judgment-only; the hold's `canHold`/`onDropped` budget read is a named residual. |
| LSP readiness decision and gate notice | `clients/lsp/client.ts` (`noteReadinessGate` records the gate notice, while pullDiagnosticsWhenReady waits in waitForQuiescence for the readiness decision) | A second readiness-decision wait beside pullDiagnosticsWhenReady or waitForQuiescence, or a gate-notice record beside the owner. |
| What a language server was told about a file: is it open, under which URI and version, with which bytes and save state, and what still waits to be sent | `clients/lsp/open-documents.ts` (`OpenDocuments`; its per-file send queue is `DocumentNotifyQueues` in `clients/lsp/document-notify-queue.ts`) | A second open set, version map, per-file queue, or record or hash of the sent bytes; a write to them outside the owner's transitions; a read of the retained text outside the range conversion in `position-encoding.ts`. |
| What one language server needs to hear about files on disk and already heard: the queued watched-files batch, the Created and Deleted memory, what its registered watchers cover, and the project reload a creation owes | `clients/lsp/watched-files.ts` (`WatchedFiles`) | A second watched-files queue or Created memory, a `didChangeWatchedFiles` or `didCreateFiles` decided outside the owner, or a read of the live watcher registrations to answer what a server watches. Which servers to tell is `file-changes.ts`. |
| Conversion between a server's ranges and offsets in the sent text | `clients/lsp/position-encoding.ts` (`ingestLspDiagnostics`, `ingestHoverResult`, `toWireDiagnostics`, `codeActionWireRange`, `toWirePosition`) | A `character` offset converted, or a range marked with its sent text, beside the owner. |
| What can a language server do (initialize reply and dynamic registrations)? | `clients/lsp/capability-detection.ts` (`detectOperationSupport`, `detectWorkspaceDiagnosticsSupport`, `readDynamicCapabilities`, `fileOperationFiltersMatch`) | A second derivation of one of these answers from the raw reply or registrations. |
| LSP spec rules and per-server deviations | `clients/lsp/spec-contract.ts` (`SPEC_RULES`, `RULE_IDS`, `deviationFor`) | A new per-server behaviour flag that names no rule id, or a deviation read outside `deviationFor`. |

The LSP client follows the 3.18 specification by default. A per-server
behaviour names the spec rule id it deviates from and its measurement: a
`deviations` entry on the server definition, measured by the nightly
conformance matrix (`scripts/probe-lsp-conformance.mjs`). The older flags in
`server-traits.ts` and the strategy table move onto rule ids; add no new one.

### Config and tools

| Concern | Owner | Never re-derive |
| --- | --- | --- |
| Is the pi host new enough for a feature? | `clients/host-version.ts` (`isHostAtLeast`, `checkHostVersionFloor`) | A second semver or host-version read. |
| Language identity | `clients/language-registry.ts` (`LANGUAGES`, `resolveLanguage`, `resolveFilenameLanguage`) | A language table or extension map beside the registry. |
| Config resolution | `clients/config-core/index.ts` (`resolveConfig`) | A second config loader, merge, or layering rule. |
| What does pi or pi-lens already decide a tool writes? | `clients/tool-config.ts` (`declaredToolWrites`) | A second list of pi's or pi-lens's tool names, or a learner or scan that judges a declared tool itself. |
| Tool registry and activation | `clients/tool-config.ts` (`readToolConfig`, `resolveLensToolEnabled`) | A tool-name list or activation check of your own. |
| Config presence (which config file and directory a tool reads) | `clients/tool-config-presence.ts` (`findToolConfig`, `hasToolConfig`) | A per-tool walk of config tiers or presence beside this seam. |
| Ast-grep rule sources | `clients/sgconfig.ts` (`getAstGrepRuleSources`, `resolveBaselineSgconfig`) | A runner-private rule-directory list beside this seam. |
| Numeric `PI_LENS_*` settings and the agent-nudge switch | `clients/env-utils.ts` (`nonNegativeIntEnv`, `positiveIntEnv`, `isAgentNudgeEnabled`) | A `Number(...)`, `parseInt(...)`, `parseFloat(...)` or `toPositiveFinite(...)` of environment text outside the owner, a second text rule beside it, or a second memo of `PI_LENS_AGENT_NUDGE`. |
| Read-only diagnostics check | `clients/dispatch/runners/utils/read-only-check.ts` (`READ_ONLY_CHECK_ROWS`, `readOnlyCheckInvocation`) | A per-runner fix-off flag, child package lookup, or "no project setting fixes" claim; every `AutofixToolName` has one row. |
| Which linter, formatter and fixer does a file get, and with which config arguments? | `clients/tool-policy.ts` (`getLinterPolicyForFile`, `getFormatterPolicyForFile`, `getAutofixPolicyForFile`, `getAutofixCapability`) | A tool choice or a config flag decided inside a runner or the pipeline. |
| Did the project choose this tool, so that it may rewrite files by itself? | `clients/tool-agreement.ts` (`establishToolAgreement`, `TOOL_AGREEMENT_POLICIES`) | A config-presence check as permission to rewrite. |

### Sessions, identity and trust

| Concern | Owner | Never re-derive |
| --- | --- | --- |
| Project trust | `clients/project-trust.ts` (`readProjectTrustFromContext`, `getProjectTrustState`, `isToolInstallAllowedByTrust`); whether a root may run its own code: `clients/project-code-admission.ts` (`projectCodeAdmission`, and for one file's own project `fileProjectTrust`, or `runInFileProject` to run edit work with a refused project's spawns refused) | A trust read, latch, or install/spawn refusal of your own. |
| May these bytes answer a command or path lookup under pi trust? | `clients/session-repository.ts` (`isUntrustedProjectPath`, `isRefusedCommandPath`, `trustedProjectRoot`) | A project-path test of your own, or a caller-threaded root. |
| Generations | `clients/generation-guard.ts` (`createGenerationSource`, `createGenerationMap`, `GenerationHandle`) | A hand-rolled epoch or counter that rejects late work. |
| Session role decision | `clients/session-lifecycle.ts` (`decideSessionStart`) | A per-host re-derivation of primary, replacement, or secondary. |
| MCP rendezvous and IPC paths | `clients/mcp/ipc.ts` (`ipcPathForCwd`, `diagnosticsIpcPathForCwd`) | A spelled-out socket path or a second rendezvous derivation. |

Layout with no single decision owner above, kept from the former block:
`index.ts` (pi host adapter), `mcp/` (MCP adapter and IPC hook bin),
`clients/lens-engine.ts` (engine seam shared by host adapters),
`clients/runtime-session.ts`, `clients/runtime-tool-call.ts`,
`clients/runtime-tool-result.ts`, `clients/runtime-turn.ts`, and
`clients/runtime-coordinator.ts` (the four host hooks and their state),
`clients/lsp/` (LSP service, roots, waits, and coverage),
`clients/dispatch/` (dispatch plans and runners beyond the rows above),
`clients/review-graph/` (graph build, query, and persistence),
`clients/word-index.ts` (symbol index and persistence), `tools/`
(model-facing pi tool handlers), and `tests/support/` (shared fixtures,
fault injection, and seams). These name places, not decision owners;
add a row above when one gains an exported decision a consumer must call.

Sources: checked against `docs/fable.md`, `docs/audit1.md`,
`docs/durable-store-audit-1202.md`, the one-owner lines in
`docs/invariants/*.md`, and the orchestrator audits `audit-seams`,
`audit-stores`, `audit-state`, `audit-modules`, `audit-paths`,
`audit-writer-route`, `audit-config`, `compensating-audit`,
`audit-lsp-answer`, `audit-deadline-abandon`, `audit-session`,
`audit-process`, `4632-internal-seam-audit`, `5300-spawn-sweep`, and
`cache-sweep`.

### Concerns with no single owner yet

One line each: the concern, the competing or missing owner, and the source audit. Issue numbers live in the PR body, because the AGENTS.md issue-ref ratchet is at its ceiling.

- Project-root engine per LSP server: `ROOT_RULES` in `clients/tool-cwd.ts` owns every rule, but servers read their rows through the async `serverRoot` engine, and the workspace hoists stay code in `clients/lsp/servers` (audit-seams).
- Session identity and the persisted owner stamp: missing owner; waits on the session-identity decision (audit-stores, audit-session).
- Store charter (bound, eviction, and unreadable policy per container and persisted record): missing owner; no layer reads a persisted record (audit-state, audit-stores).
- Kinded own-store JSON read: two competing readers; the kinded read exists beside fail-open and private-parse readers (audit-stores, audit-state).
- Tool-binary resolution for LSP launch: the launch ladder (`resolveAndLaunch`) and `SgRunner` still pick their own binary beside the runner resolver; the covering-lane gate reads whether the lane answered in the same dispatch group, not any ladder, and the direct-command negative cache rides the availability latch (audit-seams).
- Finding identity: competing keys; four private keys remain beside the finding-identity owner (audit-seams).
- Clean verdicts: competing claims; the CLI-runner exit-0 half (`finishParsedRun`) and the in-process lanes (`finishLaneRun`: language server, tree-sitter, fact rules, ast-grep-napi) are owned and censused (`clean-exit-census`); the project scan (`partialRunners`) and the `mode=full` analyzers mark a run they did not complete, but each decides that locally (audit-seams).
- Disk-change and writer-route fan-out: competing recorders; the classified chain still runs the fix-run capture, handled mark, own-write stamp and deferral for a call's own write (nine tool-result routes) beside the writer recorder, and spawned writers have no census (audit-seams, audit-writer-route).
- Commit-gate verdict: the staged read does not cover the record (a commit that does not carry the blocked file, an error at an unchanged line, a line equal to HEAD's), so both stay; the inline records' view is the BlockerLedger's, and what is still open is the store move, session identity and scanner entries (compensating-audit).
- Orphan reap after a host SIGKILL: `clients/instance-reaper.ts` judges a dead host's leaderless child by its process group, but a live leader still by its pid and recorded identity (audit-process).
- Config validation of wrong-typed project keys: two competing owners; the schema seam beside raw readers that ignore a bad value silently (audit-config; tracked openly).
- Read-guard staleness and authorship: three competing verdicts for one question, and the authorship policy itself is an open maintainer decision (compensating-audit).

Use `module_report` with `blastRadius: true` before and after production edits.
Use `read_symbol` or `read_enclosing` for bodies. Use LSP navigation as the
primary code-intelligence path; use AST search for semantic population sweeps.

<important if="tracing a host lifecycle hook or mutation seam">

## Lifecycle and mutation seams

The four primary host hooks are:

- `session_start`: reset session state, rehydrate snapshots, start bounded
  background work, and defer config/LSP discovery.
- `tool_call`: classify mutations, apply read-guard preflight, register
  reads or pending writes, and capture a file's pre-edit linter seed (below)
  before the host tool, or any other writer that names the file, runs.
- `tool_result`: record observed mutations through
  `RuntimeCoordinator.recordProjectMutation`, then run format, autofix, LSP,
  dispatch, and bounded deferred work.
- `turn_end`: settle deferred work, deliver findings, persist bounded state, and
  run the test/actionable-warning drains. One-shot state a producer consumes
  for a part of the message (a retirement, a delivery count, a drained run)
  commits only when that part reaches the capped message; a cut part stays
  pending for the next turn (`clients/turn-end/delivery-holds.ts`, #3813). An
  item-bearing advisory with no queue to restore (knip, dead-code, call-graph
  impact) parks the items it showed on the coordinator for ONE re-offer, taken
  by the lane's next successful run and offered only while that run still
  reports them (#3901); count-and-pointer advisories (actionable and
  code-quality warnings) are not held, their report is the pull record.
  A turn end reads only the inline blockers its own session's writes
  recorded; the commit gate reads every one
  ([git-guard invariants](docs/invariants/git-guard-host.md), #4921).
  The late-auxiliary drain may re-send the latest content once through the
  notify seam when a version-less burst left its answers unattributed with no
  sends owed. The settlement drain reads the settling session's own primary
  pairs as well as auxiliary pairs in place and marks them in flight through
  weak object membership without a separate cap; release never inserts an
  evicted or replaced object. It reconciles each primary answer before the
  next await, consumes
  an auxiliary pair only on hand-off (or a clean settle), leaves a foreign
  session's primary pairs verbatim, never spends a primary pair's re-arm
  budget, resyncs the persisted git-guard record when a clean answer retires a
  blocker, and records one bounded coverage gap for every remaining fresh
  uncollected pair (`clients/late-answer-drain.ts`). Turn end, settlement and
  the commit gate read one verdict (`judgeLateAnswer`); each keeps its own
  store writes. Settlement does not poll a pair whose client is gone, demoted
  or has never spoken, and its last read has one 100 ms limit. Every edit's
  touch leaves one pair per primary and session, kept after its answer because
  the server may replace it; a touch with no session makes no second one. An
  edit moves findings nobody was told onto the pair (`carryUntoldFindings`);
  they are told once, as a warning, unless the server publishes anything newer.
  A dependent file the cascade could not confirm owes its answer the same way
  (`oweDependentAnswer`): no reader waits for it, and an error in it is told
  once and holds the commit. A
  primary with document pull that is still owed an answer is sent one
  `textDocument/diagnostic` per reader, about bytes the disk still holds, since
  it may publish nothing (`LSPService.confirmCachedAnswer`).
- Only the write/edit `tool_result` path may block the host; `session_start`, `turn_end`, `agent_before_settle`, `agent_end`, `agent_settled`, and read-only `tool_result` are bounded by the outer wall; new hook awaits register in `tests/config/hook-await-bounds.test.ts`.

`RuntimeCoordinator.recordProjectMutation` is the one mutation bookkeeping seam.
Do not pair `bumpFileSeq` and change-log writes at a new call site. The mutation
bridge and opaque-write recovery feed this seam for non-native producers. A
write is stamped with its turn's session (`deps.sessionId`, else the
coordinator's), in the change log, the pipeline's log rows and the collect-later
answer it defers; `telemetrySessionId` is for coordinator-owned records.

Tier-4 mutation attribution is only for third-party tool names. A name pi or
pi-lens decides (`declaredToolWrites` in `clients/tool-config.ts`) is never
learned or observed as a generic edit: the table there says what pi's built-ins
write (its names are checked against pi's types), and one pi-lens tool may mix
write and read-only operations (for example `lsp_navigation`). MCP-only registry names remain
third-party names on pi and retain the bounded observation path. A provider's
display-only replay (`isProviderReplayCall` in `clients/mutating-tool.ts`,
keyed on the `cursor-replay-` id prefix) is neither armed for observation,
classified from a learned name, diffed by the opaque net, nor checked by the
read guard, built-in `edit` replays included, because the work ran before the
replay arrived. Its write credit passes `advanceAuthorship: false`.

The read guard keys all path state through its normalizer. It accepts Read,
search, LSP, bridge, bash-view, and authored-write evidence, but name-only
`ls`/`find` output is not file content. Partial edits consume preflight-approved
spans and never re-search stale bytes. Normalized oldText matches map back to
one raw span only when the normalized span has no length-expanding fold (for
example `ﬁ`→`fi`); the existing end validation remains the final guard. When
oldText is absent, the preflight wording distinguishes an unchanged full-file
read binding from actual content drift (#4265). Native writes with a matching disk-derived pre-image and saved post-write
hash refresh the newest bridge binding and retire older bindings; they add
no read coverage or caller binding. Async writers leave bindings stale.
A post-write hash mismatch retains the latest stale binding and refuses the
refresh; deleting that binding would bypass range-free content checks. Without edit ranges, a newer
non-provisional read supersedes a stale binding only when its hashes cover
every real file line (excluding the trailing EOF phantom) and match disk
(`newerReadSupersedesBinding`). A failed post-write binding capture retires
all bindings. Unavailable capture or a post-write hash mismatch records
`read-guard-binding-capture-failed` once per file per session. Authorship (`writtenThisSession`)
follows content identity (#4131): it holds the bytes the conversation last
wrote, `stat` only pre-filters the hash, and another writer's byte change ends
it at the next zero-read edit, bash write or drain on the file
(`retireChangedAuthorship`); no later write resumes it. A zero-read allow
over a whole-file authorship injects a whole-file read that names the
authorship's call, so the own edit's one-line read cannot shadow the rest
and a move keeps that read exactly when it keeps the authorship; a range
scope gets none. A mutation-bridge
write (no pre-write check) may create a first authorship but ends an
existing one; the observed replay alone advances it, its tool_call having
retired every file it may replay. The store holds at most 4096 files. A branch move keeps it
iff its write's tool result is on the branch (#3603). FileTime moves only over
bytes the conversation holds whole: process bridges, observed replays and
range bridge reads leave it (#3865).

</important>
## Commands and gates

Use a pinned home/data environment for probes and child processes.

```text
npm run build                         compile in-place runtime twins
npm run build:dist                    build the published dist bundle
npm run lint                          tsc plus oxlint
npm run lint:js:tests                 required type-aware oxlint rules over tests
npm run fmt:check                     oxfmt gate
npm run knip                          unused-code gate (CI job `knip`, gating)
npm test                              serialized full suite
npm run test:targeted -- <paths>      shared-slot targeted suite
npm run test:unit                     serialized unit suite
npm run test:integration              serialized integration suite
npm run preflight                     local merge/preflight gates
npm run check:lockfile                lockfile consistency, plus a libc field dropped against the lock a commit records (#5207)
npm run check:allow-scripts           allowScripts policy vs the resolved lockfile (#1185), and trustedDependencies and pnpm-workspace.yaml allowBuilds vs its approvals (#6187, #6189)
npm run changelog:check               rollup check: fragment area and shape (.changelog/README.md); check-changelog-fragments.mjs runs it standalone
npm run docs:rule-catalogs            regenerate rule catalogs
npm run hygiene -- --dry-run          inspect worktree/process hygiene
node scripts/ci-verdict.mjs <pr|sha>  exact-head CI verdict (a sha skips the PR-rollup check, #5629)
node scripts/gen-test-shard-weights.mjs (--run <dir>... | --journal <test-daily.ndjson> [--days n])  regenerate the Unit tests shard weights
                                        (journal: `git fetch <remote> data/test-history`, `git show FETCH_HEAD:history/test-daily.ndjson`)
node scripts/guard-bash-probe.mjs <matrix.jsonl> [--head <ref|file>] [--base <ref|file>]
                                  [--lane linked|real|both]
                                        real-hook corpus probe (#4071): per-row verdicts
                                        against tests/fixtures/guard-bash-probes; --base
                                        prints only the rows that changed head vs base
```

`node scripts/check-test-timeout-headroom.mjs --report <vitest-results.json>` reads a
shard's report, folds each test's effective timeout out of its source (the `it`
value, the enclosing `describe`, `vi.setConfig`, `scaledTestTimeout`, else the
Vitest default), and annotates the assertions past 60% of it. Each
Unit tests shard runs it advisory against the ratchet in
`scripts/test-timeout-headroom-baseline.json`, so a new offender is visible
without gating the merge;
`--fail-on-new` makes the same check block locally. The step's
`PI_LENS_TEST_TIMEOUT_SCALE` must equal the `Run tests` step's, or a
`scaledTestTimeout` cap is folded at the wrong width; regenerate the baseline
from the shard artifacts with that scale and `--write-baseline`. A baseline row
whose test no longer exists is printed as `stale` (only for files the reports
carried, so a partial shard never calls a row stale) and pruned by the same
`--write-baseline`; with `--fail-on-new` a stale row blocks like a new offender.

CI jobs, required contexts, the Windows leg, caches, smoke paths, shard weights
and the pre-push base-range logic are in [docs/ci.md](docs/ci.md). Two rules
bind an agent who edits a workflow or a hook:

- A workflow job no pull request can run needs a registered reason and a quoted
  branch run: see [docs/ci.md](docs/ci.md) "Workflow jobs no pull request runs".
- The stale-build guard (`tests/support/check-build-freshness.ts`) rejects a
  missing or older compiled twin. Pre-push fails when its bounded test-lock
  wait times out (#3717); `PI_LENS_PREPUSH_LOCK_SKIP=1` is the only lock
  opt-out and is logged to `pre-push.log`. CI stays the gate.

A red is "unrelated" only when `node scripts/red-on-base.mjs <test files…>
[--base origin/master] [--repeat 3]` reports `RED-ON-BASE` for every failing
test; paste its output. `CAUSED-BY-CHANGE`, `INCONCLUSIVE`, and `ALL-GREEN` are
not evidence of unrelated.

Never hand-edit generated `.js` or `dist/`. Open and close PR worktrees with
`node scripts/pr-worktree.mjs open <PR|branch> [--merge|--head]` and
`close <path>`; close unlinks a symlinked `node_modules` before removal
(#2704) and refuses the main checkout, a dirty tree, or a real `node_modules`.
Open refuses a destination inside a registered checkout (#3981); set
`PI_LENS_WORKTREES_ROOT` to a directory outside every checkout.

<important if="relocating project data, machine state, or telemetry">

## Data directories and logs

Project caches, snapshots, indexes, reports, and change logs use
`getProjectDataDir(cwd)`. Machine state uses `getGlobalPiLensDir()`; telemetry
uses `getGlobalPiLensLogDir()`. `PILENS_DATA_DIR` relocates project state and
`PI_LENS_HOME` relocates machine state. Display paths through
`displayProjectDataPath`; do not spell a project-data path in agent text.

All loggers use `createNdjsonLogger`. Flush the specific logger before reading
its file (shape 67); graceful `session_shutdown` returns the shared bounded drain before
pi closes stdin or exits. Relevant logs are `latency.log`, `sessionstart.log`, `cascade.log`,
`review-graph.log`, `read-guard.log`, `actionable-warnings.log`,
`extension.log`, `tree-sitter.log`, and `dispositions.log`.

</important>
## Build, packaging, and release

The build, packaging, and release rules live in
[docs/pi-lens-release.md](docs/pi-lens-release.md).

## Test requirements

- `setupTestEnvironment` plants the shared `.git` project-root marker on every
  fixture, so a fixture cannot adopt a project marker above the tmp root.
  `{ rootMarker: false }` is the named opt-out for a cell that asserts
  marker-less resolution, and says why. No cell plants a second marker at a
  fixture root: the shared one already supplies it, and a non-recursive
  `mkdirSync` there throws `EEXIST` in `beforeAll`. The hygiene owner
  (`tests/config/tmp-fixture-hygiene.test.ts`) also judges new non-`pi-lens-`
  entries at the tmp root that a test process created; a sibling a file leaves
  after the owner's `afterAll` is out of scope for its census, so fix the
  producer rather than reading the line as clean.
- A test that pins `HOME`/`USERPROFILE` uses `pinFixtureHome`
  (`tests/clients/test-utils.ts`): the home lives in the worker's scratch root
  beside its worker home, never inside a fixture root the harness deletes and
  never under `PI_LENS_HOME`, which production treats as its own housekeeping.
  A raw `process.env.HOME = …` pin in new test code is that shape
  (`tests/clients/fixture-home-teardown.test.ts`); the pin registers its undo
  with the harness, so a setup step that throws before the call site's
  `finally` cannot hand the next case a fixture directory.

Every logic change has relevant tests. Extend an existing test file before you
add one. A test waits for the event where it can, not for a fixed time. New tests use fake clocks and
`tests/clients/interleaving-kit.ts` before real time, raw sleeps, or real child
processes. Real elapsed-time assertions belong in the serialized
`wallClockBudgetInclude` lane; a slow test does not. Real LSP child tests
belong in `lsp-spawn-heavy`. Any admitted real spawn or timer carries the
flake-shape header and baseline row. Real `node:child_process` children are
also caught at run time, not by name: `tests/support/real-spawn-observer.ts`,
installed by `tests/support/vitest-setup.ts`, wraps every process-starting entry
point and charges the child to the file whose call chain holds a `tests/` frame,
so a helper, a `vi.importActual` spawn, a renamed import and a spawn reached
through `clients/` all count. A file that started a child and holds no
`flake-shape-baseline.json` row and no `tests/support/real-spawn-observed.json`
row reds at its own teardown; the observed ledger is the promotion queue, and a
row is deleted once the census carries the file. A child with no `tests/` frame
anywhere in its chain (a module-level timer, vitest's own pool) is recorded and
reported, never charged. A new `vi.mock` of a module outside
`PROCESS_BOUNDARY_MODULES` (`tests/support/flake-shape-scan.ts`), or a new
hand-rolled LSP client or service double, carries the flake-shape header for
its detector, a baseline row, and an `ADMITTED_AFTER_BASELINE` entry.

A flaky test is fixed at its cause: no sleeps, no retry-until-green, no skip,
no scaled timeout without a measured slow step. A repeat flake whose cause stays
unknown after a root-cause attempt may be deleted with the reason recorded in
the PR body, never when it alone pins a behaviour. What counts as a fix, when a
flake counts as fixed, and what a deletion records are in `docs/pi-lens-fixer.md`
"Flaky tests".

The real-pi harness defaults to `--no-session`; a persisted-session witness
opts into `withRealPi({ persistedSession: true })`, which pins `--session-dir`
under the probe home and uses pi's documented `--continue` flag for a second
process. Read lifecycle order from the real `session_scope_transition` rows
and dead-weight rows, not from the pi mock; the mock does not re-run the
extension factory or reproduce pi lifecycle ordering.

Two in-process pi tiers sit under that child lane. A case whose verdict
depends on what pi does with a handler's return value, what the model
receives, or how pi orders a session goes through one of them, never
`tests/support/pi-mock.ts` (#4631: the double kept a `context` list as
returned, pi rebuilt the system head, and every test passed). Tier 1,
`tests/support/pi-runner.ts`, loads the built extension into pi's real
`ExtensionRunner`: flags, tools, commands, declared registrations, and no
`emit`, by design. Tier 2, `tests/support/pi-session.ts`, runs a real
`AgentSession` with pi-ai's `fauxProvider`: turns, tool round trips, session
ids, and the request the model sees. By default it loads the built entry by
path, so a `vi.mock` or a test-side singleton never reaches the extension; its
opt-in inline-factory mode (`startPiSession({ inlineFactory })`) hands pi the
factory the test imported, so a `vi.mock`, a prototype spy or a module-scope
registry the test reads is the one the extension uses. Their header comments
state the APIs and limits. A new tier capability adds a case to
`pi-runner.test.ts` or `pi-session.test.ts` first.

`pi-mock.ts` stays only for a test file on `PI_MOCK_IMPORTERS`
(`tests/support/pi-mock-importers.ts`), whose row states one class:
`process-boundary`, `internal-seam` (the case interposes on a pi-lens `clients/`
module through `vi.mock`, which cannot reach the copy pi's loader builds, or
through a test-side copy of a process-global service the loaded copy does not
share), `unproducible-payload` (a payload a scripted provider cannot produce),
`double-subject` (the double is the subject), or `real-ui-harness` (the claim is
what the TUI shows or mounts, which no in-process tier can produce). The double
throws at load for a file not on the list, and the list only shrinks:
`tests/config/pi-mock-importer-sweep.test.ts` fails on a row whose file no
longer uses it and refuses a `pending slice` label. A row's class holds for the
whole file only while every case in it needs that class: a slice that edits an
admitted file re-checks it case by case, and its PR body records the split
(moved, or stays with the class). A file whose double replaces a spawned
process (a child spawn, a pipeline runner, or a language server binary) is
`process-boundary`, not `internal-seam`; a test-side copy of the in-process
`clients/lsp` service object stays `internal-seam`. The class counts reproduce
with `grep -oE '^[[:space:]]*"[^"]*": *"[^"]+"' tests/support/pi-mock-importers.ts | sed -E 's/.*": *"([^"]+)"$/\1/' | sort | uniq -c`.
A host claim names the host it ran on: the per-PR tiers run on the one
installed host (`@earendil-works/pi-coding-agent`, the dev pin), and the
certified spread is a manual or nightly run, never a per-PR gate
(`node scripts/probe-pi-host-tiers.mjs` after `npm run build`; its header and
`tests/scripts/probe-pi-host-tiers.test.ts` define host selection and
`--require-all`).

When the defect is an ordering of awaits on one seam (a coalescing queue, a
per-key serializer), or the seam has regressed before, write a scheduler
property with `fc.scheduler()` instead of one more replay:
`tests/support/scheduler-properties.md`, worked example
`tests/clients/lsp/notify-queue-properties.test.ts`.

Use `tests/support/fault-injection.ts` for wedged children, seam delays,
starved budgets, and gates; `makeRunnerCtx`, `makeLspServiceDouble`, and
`makeRealRunnerEnv` for dispatch, LSP, and rule behavior. Check `tests/support/`
before writing a helper: a host case uses a pi tier, and a JSON-lines sink is
read through `readNdjsonRows` (`docs/pi-lens-fixer.md` "Before code"). Mock only external binaries, network, host SDK
seams (not pi's own behaviour: see the pi tiers above), clocks, or fault
injection; an in-process store, registry or coordinator is never replaced by a
fake.

Test authoring screens:

- Enter through the production entry point, not a parallel helper path.
- Make unavailable prerequisites visible with `skipIf`, never a bare return.
  Every `skipIf(process.platform …)` names the lane that runs it or reads
  `// lane: dev-box-only`; prefer a cross-platform variant through the test's
  own seam when the divergence is a technique artifact.
- Measure a platform skip for a case-variant fixture: probe the real
  filesystem for the collision first, and create the sibling fixture only
  after the probe confirms it (#3159).
- Pin the seam that broke, not a value supplied by the test.
- Make doubles depend on explicit arguments, never stack or caller inspection,
  and honour every input the production seam honours on the axis under test (a
  timeout, a budget, a generation).
- Restore env, timers, cwd, and module state; run the case in isolation.
- A case never reads state a sibling case or file wrote (a file, a latch, a
  once-per-session claim). `Changed tests shuffled (advisory)` runs a PR's added
  or changed test files on its final head, alone and under two fixed shuffle seeds
  (`scripts/ci-shuffle-changed-tests.mjs`); the untouched tree is measured
  nightly by `scripts/ci-shuffle-census.mjs` (`shuffle-census-nightly.yml`;
  needs `npm run build` and `npm run build:dist` first). Its known members sit
  in `scripts/shuffle-census-ratchet.json`, which only shrinks: a new member
  reds, and an entry clean two nights running is deleted. A file whose subject
  IS the order its cases run in cannot be fixed by restoring state: that
  `describe` opts out with `{ shuffle: false }` and a header saying why order is
  the behaviour under test, never the whole file, and is registered in the
  ratchet's `byDesign` rows (`tests/scripts/ci-shuffle-census.test.ts` checks
  both ways). `tests/support/shuffle-opt-out-scan.ts` admits only the minimal
  marker: a spread, a computed key or a callee it cannot follow refuses.
- A `vi.doMock` is undone in the file's top-level `afterEach`, not in the case
  that mocks it: a shuffle runs the next case on the leaked mock.
  `vi.resetModules()` does not clear `globalThis` or pre-reset singletons, and
  every `await import(...)` after it is a second module copy, so import
  statically what the tool under test also reads. Per-case session cleanup
  calls `resetSessionScopedState` from `clients/runtime-session.ts`, rather than
  a hand-picked subset of resets; a test that proves a reset owner's own
  contract keeps the owner call and states why.
- Keep performance bounds close to measured fixed and regressed values.
- Assert real behavior, not only mock calls or `not.toThrow`.
- Derive expected values independently; do not mirror production tables.
- Prefer behavioral assertions over snapshots.
- Name tests as declarative behavior, not hopes.
- Assert the guard's reason or sink record, not only its boolean outcome.
- A test that pins user-facing behaviour asserts the user-facing text or
  effect, not only an internal status field. History: `HISTORY.md`, 2026-10-14.
- An admitted timing test states its contention model: it measures how long
  the OS paused the worker, or asserts on CPU time rather than wall time, so a
  descheduled worker cannot red it. History: `HISTORY.md`, 2026-10-14.

Governance sweeps use `tests/support/sweep-kit.ts`, explicit source roots, and
comment/string-blanked source. Every sweep has a real floor and a checked
exemption reason. A population-deriving scanner fails closed: a needle hit that
matches none of its classified forms reds as an unclassified spelling with its
file and line, never a skip, and the scanner ships a case that plants one.
History: `HISTORY.md`, 2026-10-15. A detector that decides a test exists counts
only live declarations (`testDeclarations` in `tests/support/sweep-kit.ts`) in
files vitest collects (`tests/support/vitest-collection.ts`): a skipped, todo,
conditional (`skipIf`/`runIf`, an options key, a body skip) or uncalled test is
absent. A governance question with a data-flow answer is asked structurally, not
by extending a spelling list: `tests/support/eviction-programs.ts` owns the
eviction question over the S0 census seam's AST, admits four tabled forms, and
refuses everything else. New mock exports, fixture shapes, path rules, spawn
lanes, and durable fields must update their registered-or-fail coverage tests.

<important if="adding or changing a rule or analyzer">

## Rule and analyzer contracts

Ast-grep rules live under `rules/ast-grep-rules/` and tree-sitter rules under
`rules/tree-sitter-queries/`; shared user rules use the same layout under
`<PI_LENS_HOME>/rules/`. The repo-only governance rules, which never ship,
live under `scripts/governance-rules/rules/`. Precedence is project > user >
bundled, and a shadowed rule is excluded from execution. Use AST patterns over regex where
possible. A rule with an unknown post-filter fails closed. Every shipped rule
has a real behavioral fixture; Java/Kotlin rules use the real CLI path because
NAPI lacks their grammars. The bundled ast-grep source census is recursive and
respects the same precedence.

The mutable rule corpus (project + user roots; bundled stays immutable per
process) has ONE identity seam, `ruleCorpusFingerprintForCycle` in
`clients/custom-rule-locations.ts`: a content fingerprint computed at most once
per dispatch cycle, keyed on `getTurnId()`, and shared by the tree-sitter
loader memo and the ast-grep source fingerprint, so both families refresh on
the same boundary. A per-call walk of that corpus is a measured regression
(#4212; the numbers are in `HISTORY.md`), and a per-cycle memo that omits the
turn identity never invalidates. A path that must see an edit inside its own
cycle passes `force`, which recomputes and republishes into the cycle; the
dispatch runner does, and its RuleCache key is the content fingerprint
recomputed per dispatched file. `resolveBaselineSgconfig` forces because #497
point 7 pins mid-session freshness for a spawned ast-grep LSP.

Tree-sitter queries compile against the grammar of the file, not the rule's
language label. Alternative capture groups share capture names. An unsupported or
blocked grammar produces visible bounded degradation, never a clean empty
result.

</important>
## Commit, prose, issue, and observability conventions

Commit subjects use the repository conventional prefix, imperative mood, issue
reference, and no trailing period. Non-trivial commits explain what and why
in a wrapped body. Keep user-facing prose active, present-tense, concise, and
consistent. Use sentence-case headings, Oxford commas, and no em-dash chains.
The full standard, with its judgement-only rules and the comment layout, is
`docs/prose-standard.md`.

Issue bodies, labels, and priorities follow "Issue and PR design contract" and
"Issue triage & labels". A PR body follows `.github/PULL_REQUEST_TEMPLATE.md`
within the caps `scripts/check-pr-body.mjs` enforces.

Observability is part of correctness. Name the record, sink, ledger, or test
that proves a change. If no telemetry is appropriate, state why. Keep records
bounded and preserve the identity that distinguishes one degradation from
another. A phase record's timer wraps only its own call; when two writers
share one phase literal they share one stated semantic, not one writer's
meaning attributed to the other's work (#3166 r1: a walk was reported as the
policy phase).

<important if="triaging or labeling an issue">

## Issue triage & labels

Every issue should carry one TYPE label and at least one `area:` label.

- **TYPE (pick one):**
  - `bug` — broken behavior.
  - `feature` — a net-new user or agent capability.
  - `enhancement` — an improvement to an existing capability.
  - `documentation` — documentation only.
- **AREA (one or more, color `#0052cc`):** `area:lsp`, `area:dispatch`,
  `area:installer`, `area:diagnostics`, `area:read-guard`,
  `area:project-intelligence`, `area:perf`, `area:observability`,
  `area:session`, `area:config`, `area:security`, `area:tests`.
- Reuse GitHub defaults as needed (`good first issue`, `help wanted`, `question`,
  `duplicate`, `wontfix`).
- New issues get labelled at creation with `gh issue create`.

When a session touches the repository, triage open unlabelled issues. Assign one
honest priority: `priority:p1` for release-blocking correctness, data loss,
crash, hang, or host impact; `priority:p2` for normal contained work; and
`priority:p3` for opportunistic polish or help-wanted work. Use the existing
labels from `.github/labels.yml`; never create labels only through GitHub.

</important>
<important if="changing host-mode or rendered UI behavior">

## Host-mode and UI rules

`ExtensionContext.mode` is read from the event context. Only `tui` supports raw
widgets. `print` and `json` suppress proactive user notifications; unknown
modes preserve existing behavior. Raw `Component.render(width)` output goes
through `fitLine` or `fitLines` from `clients/tui-fit.ts`. Never write directly
to the terminal from clients.

</important>
## Contributing

Bare-Node scripts import only `.js`/`.mjs`; type stripping is not assumed.

Every agent `Bash` call under Claude Code runs through
`scripts/hooks/guard-bash.mjs` (`PreToolUse`), which denies with its reason;
`tests/scripts/guard-bash-hook.test.ts` pins each rule, and `CONTRIBUTING.md`
"Local git hooks" is the human-facing version. Fix the command; never route
around it. The denied families: `git stash` outside the read-only `list` and
`show`; `git reset --soft`/`--hard`; a double-force `git worktree remove`, or
any remove over a symlinked `node_modules` or a path it cannot resolve
statically (every refusal names
`node scripts/worktree-remove.mjs <path> [--force]`; #3988); a mutating `npm`
verb where `node_modules` is a symlink out of the project, or a delete through
that link (`rm node_modules` without a slash or glob stays allowed; #4044); an
unpinned `node` probe loading `clients/` or `dist/`; `TMPDIR`/`TMP`/`TEMP` aimed
at the harness home; bare `pkill`/`killall` patterns (#3556); worktrees,
clones, `mktemp -d` or a write under `/tmp` (#3526); a commit or push chained
after a check with `;` or a pipe instead of `&&` (#3471); and every hook bypass
(`--no-verify`, commit `-n`, `core.hooksPath`, `HUSKY=0`, `PI_LENS_SKIP_HOOKS=`;
#3778). `kill $(pgrep -f …)` is a known blind spot; kill your own recorded PID.
For a red that looks unrelated, prove it with `node scripts/red-on-base.mjs` and
stop.

A new orchestrator hook or guard, and a new CLI or workflow guard, starts in
`observe` mode (it logs each would-be denial with its reason and passes) and
moves to `enforce` only once its log shows a fire rate and its false positives;
`off` is the third mode. The observe log is the fire data the net-count rule
asks for. A runtime trust boundary (the read guard, spawn and LSP trust) and a
Vitest governance gate are not this rule's: they fail closed from the first
commit.
