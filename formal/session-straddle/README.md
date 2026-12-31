# Session straddle model

A TLA+ model of session-scoped runtime state across a same-process session
replacement: the cascade carry-over and the tier-3 touch registry. It also
models the #2890 duplicate-start gate. Every config here states its expected
verdict on its first line (see `formal/file-locks/README.md`), and the
`TLA+ models` CI job (`node scripts/check-tla-models.mjs`) checks them all.

Issues: #3499 (the quiet-window fix), #3512 (the overflow admission path and
session-1 strays), #3568 (the handler's capture at entry).

## What the model covers

- **Replacement in the same cwd** (`/new`, fork, or resume into the same
  cwd). pi caches the extension module per cwd (`loader.js`
  `loadExtensionModule`, `useExtensionCacheCwd`), so the module-level
  `runtime` (`index.ts` `runtime`) is one object for both sessions.
- **session_start, split at its awaits.**
  1. The process-lifetime admission key is reserved first (`clients/session-scope.ts`
     `reserveSessionStart`), keyed by session id (or file), reason, and previous
     session file; `session_shutdown` releases it.
  2. The pre-handler resets run.
  3. Then it awaits `configureWarmAttach` and `ensureLSPConfigInitialized`.
  4. Only then does `handleSessionStart` clear the tier-3 touch registry and
     bump the generation, in one tick (`runtime-session.ts` `handleSessionStart`). The
     bump also clears the cascade state (`runtime-coordinator.ts` `resetForSession`).
- **The session-1 quiet window.** It is fire-and-forget from `agent_settled`
  (`index.ts` `runQuietWindow`). `runQuietWindow` runs its tasks in sequence and captures
  the session generation as each task starts (`quiet-window.ts`), at the
  same instant the task snapshots its state:
  - `cascade_carry_over_settle` (`quiet-window.ts`) calls
    `settleCascadeRuns`. That takes `_pendingCascadeRuns`, awaits up to
    `PI_LENS_QUIET_WINDOW_WAIT_MS` (15 s), then appends the settled runs and
    re-parks the rest (`runtime-coordinator.ts` `settleCascadeRuns`).
  - Until #6745 a cascade-tier reconcile followed. It drained a touch
    registry synchronously, awaited per entry, then appended a run. The
    touches are owed pairs now (`clients/lsp/pending-aux-coverage.ts`
    `oweDependentAnswer`), and no quiet-window task reads them (`ownedPairs`).
- **The overflow admission path** (`Overflow`, #3512). Past 32 unsettled
  computes, `appendCascadePromise` appends a settled run from a detached
  `.then` (`runtime-coordinator.ts` `appendCascadePromise`) that the reset cannot reach.
  Under `Overflow` the session-1 compute takes this path, and session 2 admits
  one of its own past the cap (`Admit2`, `Resolve2`).
- **The admission's generation is the one captured at dispatch**
  (`Dispatch1Gen`, #3512 r1). The classified `tool_result` handler captures
  `writeSession` (`runtime-tool-result.ts` `handleToolResult`) before it awaits the
  pipeline, and hands that one handle to the pipeline (the tier-3 touch) and
  to `appendCascadePromise` (`runtime-tool-result.ts` `handleToolResult`). The admission
  drops on a stale handle on both branches, and the overflow `.then` reuses
  it.
- **The late admission** (`LateAdmit`, #3512 r1). `index.ts` wraps the handler
  in a 10 s bound that abandons without cancelling it. pi's `teardownCurrent`
  aborts only the agent's active run, so once the turn has ended nothing stops
  a handler still awaiting its pipeline. The handler can resume after the
  replacement's reset and admit its compute (`Admit1`, `Fire1`).
- **The late dispatch** (`EarlyAbandon`, #3568). The same bound can abandon
  the handler BEFORE its dispatch: during bash recovery, its clients bound or
  its claim join. It then dispatches in any phase (`Dispatch1`), and its
  compute, admission and stray touch follow the dispatch.
- **Session 2's own tier-3 touches**, split into the dispatch, which captures
  the generation, and the record (`clients/dispatch/integration.ts`
  `computeCascadeForFile`). Session 2's own readers take them (turn_end, the
  settle, the commit gate). The model lets a reader take any origin: that a
  pair names its session is not modelled, so `stray` is judged alone.
- **Session 2's turn_end** consumes and delivers
  (`runtime-turn.ts` `consumeCascadeRuns`). Its supersede filter is
  `getFilesChangedSince(origin.projectSeq)`. `projectSeq` restarts at the
  reset, so a session-1 run is never superseded.
- **Strays** (`Strays`, #3512). A still-running session-1 cascade compute
  records a touch after the reset (`clients/dispatch/integration.ts`,
  `noteUnconfirmed`). The compute carries the generation its
  dispatch captured in session 1, and the record site drops the touch through
  it.
- **The duplicate session_start** (#2890). pi RPC awaits `rebindSession`
  twice. The process-lifetime gate suppresses an identical `(session key,
  reason, previousSessionFile)` even when pi re-runs the extension factory.

`FixParts` selects the guards:

- `settle`: the settle's append and re-park drop on a stale generation.
- `ownedPairs` (#6745): the quiet window runs no reconcile. The three
  `reconcile*` parts below describe the code before it.
- `reconcile`: the reconcile's append drops on a stale generation.
- `reconcileTaskCapture`: the reconcile captures when its task starts, where
  it drains. Without it, the reconcile captures when the window starts, as
  review rounds 0 and 1 did.
- `reconcileStart`: the round-1 design. The reconcile stands down before its
  drain when its captured generation is stale.
- `admission` (#3512): the admission, parked or overflow, and the overflow
  append drop on a stale generation captured at dispatch.
- `admissionAtAdmit`: the round-0 mutant. The admission captures when it
  admits, after the pipeline await.
- `stray` (#3512): the tier-3 touch record drops on a stale generation
  captured when the dispatch started.
- Mutants of the #3512 captures: `admissionHoist` and `dispatchHoist` reuse
  session 1's handle for later admissions or dispatches; `strayRecordCapture`
  stamps a touch with the generation current when it is recorded.
- `entryCapture` (#3568): the session-1 handler's dispatch holds the
  generation it captured at handler entry, before its first await
  (`runtime-tool-result.ts` `handleToolResult`). Without it, the dispatch
  captures when it dispatches, as the code before #3568 did.

The shipped code is
`{"settle","ownedPairs","admission","stray","entryCapture"}`,
and `{}` is the code before #3499. `entryCapture` matters only under
`EarlyAbandon`; the configs that predate #3568 leave it out.

The retirement at shutdown (F1 of #3803) adds three parts:

- `retireAtShutdown` (#3611): `session_shutdown` retires the scope
  (`retireOwnScope`, `index.ts`; a handle is current only while its scope is
  live, `clients/session-scope.ts`), so every handle a session-1 writer holds
  is stale from `Shutdown1`, not only from the reset's new ticket. The model's
  `gen` was written before #3611 as a counter bumped at `resetForSession`
  (`StartReset`), so between the two a captured handle read as current. Every
  guard compares through `Stale(g)`: `g # gen`, or, with this part, the window
  (`s1down`, `s2starting`).
- `retireSticky`: a mutant. The retirement is never lifted, so session 2's own
  handles are stale as well.
- `watchWindow`: an instrument, not a mechanism. It records the origins whose
  write landed in the window, which `NoWriteBetween` reads. A part rather than
  a constant, because every older config lists its parts and a new constant
  would touch all of them; without it `late` never moves and the older
  configs keep their state counts.

## Invariants

- `NoCrossSessionState`: after session 2's reset, no session-1 run or parked
  compute is in the runtime. This is the promise "Session reset still clears
  it" (`runtime-coordinator.ts` `resetForSession`).
- `NoCrossSessionDelivery`: a run computed in session 1 is never delivered by
  session 2's turn_end.
- `NoDropFreshTouch`: no guard drops session 2's own tier-3 touch (catalog
  shape 54, the no-drop direction).
- `NoDropFreshAdmission`: the admission guard never drops a compute session 2
  admits (shape 54, #3512).
- `OneResetPerSession`: one `session_start` mutation pass per session.
- `NoWriteBetween` (F1 of #3803, with `watchWindow`): no session-1 write lands
  between the shutdown and the reset. The reset's clear removes it, but only
  when a reset comes: the replacement may be late or, in #3668's gap, never
  start, so the write would sit in a runtime between sessions (the model's
  `ResetClears = FALSE` mutants show what a write the reset does not reach
  does). The guard drops the write where it lands instead.

## Results

Distinct states as TLC reports them with one worker; a violated config stops
at its first counterexample.

| Config | Expect | States |
|---|---|---|
| `StraddleState` (shipped code) | pass | 94 |
| `StraddleDelivery` (shipped code) | pass | 94 |
| `StrayTouch` (shipped code with strays, #3512) | pass | 158 |
| `OverflowAdmission` (shipped code, overflow and strays, #3512) | pass | 644 |
| `LateAdmissionParked` (shipped code, late session-1 admission, #3512 r1) | pass | 544 |
| `LateAdmissionOverflow` (the same past the cap) | pass | 1548 |
| `LateDispatch` (shipped code, handler abandoned before its dispatch, #3568) | pass | 588 |
| `LateDispatchOverflow` (the same past the cap) | pass | 1684 |
| `FixDispatchCaptureLate` (captured at dispatch, the code before #3568) | violated `NoCrossSessionState` | 68 |
| `FixNoStartCheck` (window-start capture, the round-0 code) | violated `NoDropFreshTouch` | 125 |
| `FixWindowCaptureStartCheck` (round-1 design, see below) | pass | 135 |
| `FixSettleOnly` (only the settle is guarded) | violated `NoCrossSessionState` | 75 |
| `FixReconcileOnly` (only the reconcile is guarded) | violated `NoCrossSessionState` | 42 |
| `FixNoResetClear` (guard mutant of the shipped code) | violated `NoCrossSessionState` | 17 |
| `FixNoAdmissionGuard` (the overflow append unguarded, #3512) | violated `NoCrossSessionDelivery` | 43 |
| `FixAdmissionHoist` (one admission handle reused, #3512) | violated `NoDropFreshAdmission` | 27 |
| `FixAdmitCaptureParked` (admission captures when it admits, r0) | violated `NoCrossSessionState` | 48 |
| `FixAdmitCaptureOverflow` (the same past the cap, the review's probe) | violated `NoCrossSessionState` | 86 |
| `FixNoStrayGuard` (the touch record unguarded, #3512) | violated `NoCrossSessionDelivery` | 73 |
| `FixStrayRecordCapture` (stamped at record time, #3512) | violated `NoCrossSessionDelivery` | 73 |
| `FixDispatchHoist` (one dispatch handle reused, #3512) | violated `NoDropFreshTouch` | 44 |
| `StrayToolDrift` (documented, see below) | violated `NoDropFreshTouch` | 69 |
| `NoQuietWindow` (nothing in flight at the replacement) | pass | 26 |
| `NoQuietWindowNoResetClear` (guard mutant: no reset clear) | violated `NoCrossSessionState` | 7 |
| `DuplicateStart` | pass | 243 |
| `DuplicateStartNoDedupe` (guard mutant: no #2890 gate) | violated `OneResetPerSession` | 28 |
| `DuplicateStartToolDrift` (documented, see below) | violated `OneResetPerSession` | 28 |
| `RetiredStraddleState` (shipped code, retired at shutdown, F1 of #3803) | pass | 102 |
| `RetiredLateAdmission` (shipped code, late admission past the cap, strays, retired at shutdown) | pass | 1564 |
| `RetiredLateDispatch` (shipped code, handler abandoned before its dispatch, retired at shutdown) | pass | 1700 |
| `PreS1RetireAtReset` (pre-#3611: a handle is stale only at the reset) | violated `NoWriteBetween` | 16 |
| `PreS1RetireAtResetAdmission` (the same, a late admission in the window) | violated `NoWriteBetween` | 13 |
| `MutRetireSticky` (the retirement is never lifted) | violated `NoDropFreshTouch` | 48 |

Before #3499, `StraddleState` violated `NoCrossSessionState` and
`StraddleDelivery` violated `NoCrossSessionDelivery`. The delivery
counterexample:

1. Session 1 has a parked cascade compute.
2. `agent_settled` starts the quiet window, and the settle takes the pending
   list.
3. `session_shutdown`, then session 2's `session_start` and `resetForSession`
   (generation 1 -> 2; runs and pending cleared).
4. The compute resolves, and the settle appends it to `_cascadeRuns`.
5. Session 2's first turn_end consumes it and delivers it.

What each config proves:

- The settle guard is needed (`FixReconcileOnly`), and so was the reconcile's
  before #6745 (`FixSettleOnly`).
- The reconcile had to capture where it drained (`FixNoStartCheck`). A generation
  guard is captured at the instant the guarded state is snapshotted. The
  settle snapshots at its task start, which is window start. The reconcile
  drained at its own task start, up to about 17 s later, and the reset empties
  the registry in the same tick as the bump. A window-start capture therefore
  sees a stale generation on a drain that holds only touches recorded since
  the reset, and its append guard drops session 2's own.
- The reset's own clear is still needed for state parked before the
  replacement (`FixNoResetClear`).
- Strays need a generation captured when the dispatch starts (`StrayTouch`
  against `FixNoStrayGuard`). A stray is recorded after the reset, as session
  2's own touch is, so stamping it at record time reads session 2's
  generation and it is still delivered (`FixStrayRecordCapture`). Before
  #3512, `StrayTouch` violated `NoCrossSessionDelivery`.
- The overflow append needs its own guard (`FixNoAdmissionGuard`): the reset
  clears `_cascadeRuns` and `_pendingCascadeRuns`, but not a detached `.then`.
- The admission must use the dispatch's capture (`LateAdmission*` against
  `FixAdmitCapture*`). An abandoned handler that admits after the reset
  captures session 2's generation at admission, so a capture there passes
  its compute into session 2's parked list or, past the cap, its `.then`.
- Each #3512 capture is per admission and per dispatch. A handle reused from
  session 1 drops session 2's own compute or touch (`FixAdmissionHoist`,
  `FixDispatchHoist`), so both no-drop invariants can fail.
- The dispatch's capture must be taken at handler entry (`LateDispatch*`
  against `FixDispatchCaptureLate`). A handler that resumes after the reset
  and only then dispatches captures session 2's generation, and the #3512
  guards, which compare against that capture, pass its compute.

The retirement at shutdown (F1 of #3803):

- The three `Retired*` configs are `StraddleState`, `LateAdmissionOverflow` and
  `LateDispatchOverflow` with `retireAtShutdown` and `watchWindow`: every
  invariant of the originals still holds, and `NoWriteBetween` too. Their
  originals keep the reset-time counter, so the older rows stay comparable.
- The retirement is load-bearing in the settle and the admission
  (parked and overflow): reverting any one of those guards to `g # gen` reds a
  `Retired*` config (the mutation table of the F1 pull request). A write that
  lands between the shutdown and the reset with the older counter is
  `PreS1RetireAtReset` (a settle that finishes after the shutdown) and
  `PreS1RetireAtResetAdmission` (a handler that admits after it).
- Both directions (shape 54): `MutRetireSticky` drops session 2's own touch
  when the retirement outlives the reset. The shipped retirement belongs to
  the scope that shut down.
- The record site asks whether the scope is live (`Stale`), as the code does.
  The stray (`Stray`) and session 2's record (`Record2`) exist only in `s2`, so
  only `retireSticky` reaches the retirement arm there, and a stray recorded in
  the window is not modelled.

What the model cannot see: it has no clock. Before #6745, `FixWindowCaptureStartCheck`, the
round-1 design, passes every invariant here, yet it cost real behaviour. A
stale window stood down and left session 2's touch for session 2's next
window. That window can be a whole prompt away, because session 2's first
`agent_settled` window is skipped while the stale one is in progress. A touch
older than 15 minutes then expired unanswered. No window takes an owed pair
now.

## Replay on the real code

`tests/clients/quiet-window-session-straddle.test.ts` replays the
counterexamples on the built `RuntimeCoordinator`, the built-in quiet-window
tasks and `runQuietWindow`, with gates and fake
timers:

- the settle append (`StraddleDelivery`);
- the re-park (`StraddleState`);
- the same-session control;
- the overflow admission path: 33 gated computes, a replacement, then
  compute #33 resolves, beside a compute session 2 admits past the cap
  (`OverflowAdmission`, `FixNoAdmissionGuard`, `FixAdmissionHoist`);
- a stray and session 2's own touch, both recorded after the reset by the
  real `computeCascadeForFile` (`StrayTouch`, `FixNoStrayGuard`,
  `FixDispatchHoist`).

`tests/clients/runtime-tool-result.test.ts` pins where the dispatch
generation is captured (per dispatch, at dispatch: `FixStrayRecordCapture`,
`FixDispatchHoist`). It also replays the late admission through the real
`handleToolResult`, with a gated pipeline and a reset mid-flight, on both
branches (`LateAdmission*` against `FixAdmitCapture*`).
`tests/clients/pipeline.test.ts` pins that the pipeline hands the handle to
the compute.

The #3568 entry capture is replayed through the real `handleToolResult`:
`tests/clients/dispatch-pipeline-formal.test.ts` parks a handler on its
clients bound, replaces the session and releases it (`LateDispatch` against
`FixDispatchCaptureLate`); `tests/clients/runtime-tool-result.test.ts` and
`tests/clients/observed-mutation-integration.test.ts` pin that a bash
handler's synthetic writes and every observed path carry the handler's
entry capture.

## Scope

Not modelled:

- time. The settle cap, the delays and the 15-minute touch expiry are not
  modelled (see "What the model cannot see");
- the pre-handler resets in `index.ts` (latency brackets, telemetry,
  once-per-session phases) against late session-1 writers;
- a tier-3 touch recorded between the shutdown and the reset (see the
  retirement at shutdown above);
- the cross-cwd replacement. There the module is re-evaluated and the old
  `runtime` is a different object, so this straddle cannot occur.

## Duplicate start (#2890)

The gate holds for an identical duplicate (`DuplicateStart`), and it is not
vacuous (`DuplicateStartNoDedupe`).

`DuplicateStartToolDrift` is the #2895 design. A duplicate whose live tool set
drifted re-runs the *whole* mutation pass, including `resetForSession` and a
generation bump. `tests/index-integration.test.ts` pins two
`session_start_runtime_reset` rows. AGENTS.md describes this as re-entering
"the restore path". It is recorded here as a model finding, not as a bug.

`StrayToolDrift` is the same bump seen by the #3512 guards. A session-2
dispatch that started before the drifted duplicate has its touch dropped at
the record, and a session-2 overflow admission would drop the same way. The
reset already clears session 2's parked computes and recorded touches, so the
guards make the detached paths agree with it. Whether the host can dispatch
a tool_result between the two `session_start` events is not established
here; this is recorded as a model finding, not as a bug.

`PreEditCapture.tla` (#4543) covers the first-write capture's four live
slots: abandon/reset cancels without releasing a slot until teardown;
completion cannot publish a cancelled seed. `PreEditCapture.cfg` passes;
`PreEditCaptureNoCancel.cfg` reproduces the late-seed violation. Five paths
exercise refusal at the four-slot cap. Child process-group teardown is proven
by the real safe-spawn probe, outside this state abstraction.
