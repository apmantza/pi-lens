<important if="touching session, telemetry, and delivery rules">

### Session, telemetry, and delivery

- Registry root ownership (#3849): each holder's record in a pid entry's
  `projectRootHolders` lists exactly the roots THAT holder registered (`host`
  for `registerInstance`, a per-activation id for a declined secondary). Only
  its own `deregisterInstanceRoot`, whole-entry removal, or cap eviction ends
  a record; a root stays while any record lists it. No anonymous counts; one
  settle (`settleRootHolders`) for every writer; `getInstanceRoots` reads.
- Session state is owned by the stable session identity and activation owner.
  Detached callbacks resolve live emitters at delivery time and pair them with
  their own activation context. Never use a process-global latest session.
- Process-global bridge dependencies and the quiet-window turn-summary holder
  bind only from a live primary `SessionScope`; `clients/process-bridge.ts`
  accepts only a strictly newer scope ticket, so a concurrent secondary or
  stale activation cannot rebind a held bridge/task to its runtime (#4258).
- Sessions of one process share the loaded core only while another session
  holds it open and its bytes match; otherwise a load takes a fresh core, so a
  lone `/reload` drops every module memo (#6905). `scripts/dist-entry/index.mjs`
  owns the holds. Shutdown ends one; `endDisposedMember` in `index.ts` ends it
  for a session pi only disposed. Add no memo reset on reload instead.
- Session degradation uses the ledger's bounded once/count APIs and resets at
  the correct primary session boundary. `SessionStartClassification`
  (`clients/session-lifecycle.ts`): `primary` and `sequential-replacement`
  (resume and reload) both run the full start and reset; only
  `concurrent-secondary` skips the reset, since a subagent reset tears down the
  primary's warm state. `secondary` belongs to the shutdown classification. A process-lifetime latch cannot store a
  session fact without an explicit reset.
- Turn state is the turn's session's (#3613): `RuntimeCoordinator.beginTurn`
  takes the ctx's stable session id and moves the coordinator's counters,
  write-order turn and change window only for its own session, and per-turn
  warnings are partitioned by the session that recorded them. Every
  producer and reader passes that id (`tool_result`, a partial apply's
  pipeline, `turn_end`). The read guard is the turn's session's too (#4942,
  the half of #3613 this paragraph used to leave open):
  `RuntimeCoordinator.readGuardFor(sessionId)` answers with the coordinator's
  own guard for a turn with no session id of its own, and with a guard of its
  own, built on first use and dropped at its shutdown or at the coordinator's
  own reset, for a concurrent secondary. It keys that guard by the opaque owner
  the inline blockers use
  (#4921, `recordSession`), so an edit is judged by the reads and writes of
  the session that edits. The coordinator's own guard is the primary's only
  while the ctx's stable session id equals the pinned telemetry id
  (`setSessionLifecycle`); a start that cannot read its id would leave the
  primary's turns on a foreign guard, where a primary `/tree` no longer
  filters their reads (a hypothesis, reproduced only as a composite probe,
  #4955 review F3).
  A read or write reported through the mutation or
  read bridge is credited to the coordinator's guard, even when the
  mutation entry names a session (`BridgeMutationEntry.sessionId` routes
  only the turn state and the change log, #4955 review F11). A concurrent
  secondary keeps its own turn-end worklist: an id-keyed partition of
  `turn-state.json` (`sessions[<id>]`, reserved at its turn start by
  `ensureSecondaryTurnStatePartition`), which only its own turn end reads
  and clears (#4435). State `turn_end` parks
  in a scope cell for a later turn lives on the activation's own scope
  (`TurnEndDeps.sessionScope`, passed by `index.ts`), never on
  `runtime.sessionScope`, which is the primary's during a secondary's turn
  (#4154: the late dead-code scan). A turn-end drain or write-back is fenced
  by the scope that owns the store, taken at entry (#4161, #4168 round 3):
  the coordinator's for the coordinator and module stores a secondary
  shares, the activation's for its own scope cell. One store never answers
  to two scopes, and a secondary's end fences only its cell.
- The project worklist (`turn-state.json`) is owner-keyed (#5987,
  `formal/turn-state-worklist`). Its owner is the writing session's stable id:
  the pi session id, or `mcp-<pid>` for an MCP server. The envelope is the
  worklist of the owner that holds it. Any other live writer keeps its own
  `sessions[<id>]` partition, which it uses from its first write until its own
  clear. Each turn end reads and clears only its own worklist. The envelope
  owner's clear leaves every partition in place. An owner whose process ended
  loses its envelope to the next writer or turn end, which starts from no
  files. Its partition goes once its last write is 30 minutes old; a live
  owner's partition never ages out. An owner lives while its process does
  (its pid is this process, or another pid found alive), whatever its kind
  and however long since its last write. A pi primary that leaves with its own
  partition pending marks it, and its in-process successor takes those files
  at turn_start into the worklist it holds. The owner's next write drops the
  mark, so a resumed session keeps its partition. A pi id that holds the
  envelope has no other worklist: the claim that hands it the envelope folds
  its own partition in, and its writes, its turn end and its clear all take
  the envelope (#5994 r4). A turn end selects its worklist
  from one read of the file. A cold `pi-lens-analyze` process registers
  nothing.
- The project's session-start guidance record (`session-start-guidance`) is
  stamped with the writing session's id (#5792), the coordinator's
  `telemetrySessionId`: only a full start writes it, and a declined
  concurrent secondary never does. The `context` hook takes it only for the
  session whose id it carries; any other request leaves it untouched and
  writes one `session-start-guidance-addressed-elsewhere` ledger record per
  owner. A record with no stamp (written before #5792) is the coordinator's.
  The cache's 30-minute age bound refuses an untaken record, and one record
  per project is overwritten by the next full start.
- The project's one turn-end record (`turn-end-findings`'s
  `content`) is addressed (#4943): the composer stamps `deliverTo` with its
  turn's session, a commit-gate rewrite of the content leaves it out so the
  record's owner (`sessionId`) is the addressee, and the `context` hook
  consumes only a record addressed to its own session (the composer's id
  expression); any other request leaves it untouched and writes one
  `turn-end-delivery-addressed-elsewhere` ledger record per addressee. A
  record with neither field goes to whoever asks. The sibling
  `test-runner-findings` slot is read with the same id
  (`deliveryEligible.sessionId`): a concurrent secondary never pins the
  coordinator id. The MCP host stages to one address shared by every server
  process (`MCP_DELIVERY_ADDRESS`) and reads as that address, with its
  coordinator id, reassigned at each session start, for a record whose rewrite
  left only the owner: a restarted server still delivers what the last one
  staged, and neither its Stop pass nor its acknowledge takes a pi session's
  message. The exception is a record a commit-gate rewrite replaced: it holds
  only the owner id, so a server whose id was reassigned since (a restart, or
  a later `pilens_session_start`) skips it and leaves it in place (accepted
  residual, #4973).
- Each addressee also has its own turn-end delivery slot (#5999 S1,
  `clients/turn-end-deliveries.ts`, `cache/turn-end-deliveries.json`): its
  last staged message, whole (one-shot advisories included), and its
  last-delivery signature, which the duplicate check and the read-only early
  return read. Only the addressee's own turn end and request put a message
  there or take it, under the `durable-store` lock, so a message another
  session's turn end replaced in the record still reaches its session's next
  request. The one other writer is the commit gate: a blocker that leaves its
  owner's part of the record (fixed, marked, its file gone) also leaves the
  owner's waiting message, a test failure that passed leaves every waiting
  message, and the rest of the message stays (`settleGuardRecord`, the one way
  a gate writer changes a record whose blockers it judged). A turn end writes its slot, then the record.
  The slot owns the message: a reader is told its slot's text whole, then each
  paragraph a record addressed to it has and the slot lacks, and settles both.
  No write time and no `deliverTo` decides between them, so a gate rewrite,
  which holds blockers alone, never takes the message's place. Text the slot
  already dropped and the record still holds is told once more. A slot
  write that fails (a lock held past 500 ms, a full disk, an unreadable file)
  holds in that process until its next write, so it never takes a message
  twice, while at most 16 slots wait for a failed write. A gate retirement
  whose write fails is held only for a message this process already holds;
  for any other, the next request can tell the resolved blocker once, with
  its `turn-end-delivery-slot-lost` record. If the process dies first, an
  MCP server tells a message it took once more (pi asks the branch, see the
  next bullet), and a message it staged has only the record: it is lost if another session's
  turn end replaces that one unread, as before #5999 (accepted gap,
  `Open6075CrashForgets`).
  A message leaves when it is taken, when a session that does not hold the
  primary registration shuts down, 30 minutes after it was staged
  (`DEFAULT_MAX_AGE_MS`), or past the 16 most recently written slots. An
  unread message the window or the cap drops leaves one
  `turn-end-delivery-slot-lost` ledger record, and so does, once per
  addressee, a store that cannot be written. A damaged part of one slot is
  dropped alone with an `own-store-unreadable` record; a file that is no
  store at all is left as it is, and each process then keeps its own
  messages in memory. Modelled by
  `formal/session-lifecycle/TurnEndDelivery.tla`. pi-lens 4.6.0 and older
  read and write the record alone, whose shape is unchanged, so an older
  process in the same project cannot take a newer session's message but
  still loses its own when the record is replaced.
- On pi, everything pi-lens tells the agent on its own is an entry of the
  session's transcript (#5905, `clients/transcript-delivery.ts`,
  `clients/turn-finding-entries.ts`): session guidance, turn findings and the
  blocker reminder, test findings, agent nudges. pi itself sends it again in
  each request, and no request is changed. One hook drafts one entry for all
  that waits; `details.deliveries` names each text in it. pi does not say
  whether it took an entry, so each hook first reads the active branch: a
  waiting text whose id is there is settled, any other is drafted again under
  the same id. Guidance is named by its text and settles only while the next
  request would replay it, so a restart after a compaction tells it again,
  once. A test finding and a changed-file nudge have no reminder behind them.
  While the next request would replay one, it is not drafted again; its record
  settles when the model answers such a request (`message_end`). A failed or
  interrupted request, or a run that ends at the entry, settles neither. A turn finding's slot, record and last-delivery signature carry its
  one id. A blocker the next request would not replay comes back once with the
  next prompt (`clients/open-blockers.ts`). The commit gate reads the blocker
  ledger and the record, never the transcript.

  | State of one delivery | The model sees | What settles it |
  | --- | --- | --- |
  | pending (staged) | nothing yet | nothing |
  | drafted, no answer from pi | nothing yet | the next hook, if the branch holds the id |
  | on the branch | the entry, at its place | settled; the blockers in it count as told; a test finding or nudge at the first answer to a request that held it |
  | compacted away | an open blocker once more, with the next prompt | the reminder is a delivery of its own |
  | off the branch after `/tree`, or a fork from before it | the same | the same |
  | the same two states, for a test finding or nudge no request with it was answered | the text once more, with the next prompt; a fork leaves it with the parent | the first answer |
  | forked after it, resumed, restarted | the entry, same bytes | stays settled |
  | replaced by another extension, or refused by pi | the finding at the next turn end or prompt | the later entry; one `transcript-delivery-refused` record |
  | host died between draft and commit | the finding at the next turn end or prompt | the later entry |
  | context injection off | older entries only | nothing; the message waits, 30 minutes at most |

  A tool result counts as well (#6599). `details` of the result name the
  blockers its text shows, the lines it gives them and a hash of the text, so a
  result another extension rewrote counts for nothing. The record is made from
  the text as sent (`toldBlocker`): a row the message cap cut, a finding past
  the rows a block prints, and a new line past the five places of the short
  line are not told, and come with the next text. An entry never repeats
  what the next request would replay; what it says then depends on what is held:

  | The next request replays | The agent is told |
  | --- | --- |
  | nothing of this blocker | file, line and reason in full |
  | some of the file's blockers | the others in full, and one line for the told ones |
  | an older version (other message, tool or rule, or one more of the same) | the new one in full |
  | the same blocker at the same line, and nothing else is new | nothing; the commit gate still gets its record |
  | the same blocker at the same line, beside other news | one line with file, line and rule |
  | the same blocker at a line pi-lens itself moved | one line with the new line |
  | the same blocker, resolved since and back | full again |
  | the note that this blocker is outdated (#6623) | nothing; the turn still counts towards the cap that ends the record |
  | a late finding row (#6623), and its file was not written since | nothing |
  | a late finding row whose checker now calls it an error | full again, as an error |
  | a late warning, its file was written since | nothing if the file had it before; one count line if pi-lens cannot tell; full if it is new or the size cap cut it |
  | a late error, its file was written since, and it is still reported | one line with its place and rule while the transcript shows its full text, else full; it starts at most one request per user prompt |
  | a late error that its checker did not report in between | full again |
  | that note, and the blocker is confirmed since, or the reverse | full again: outdated and live never count as told for each other |
  | the same failing test result, told last of the results with these failing names | the header and the failing names |
  | the same reason a check did not run, told last for this language | one line that still says `unconfirmed` |
  | an error listed on an edit that does not block, reported again | one line with the count, places and rules of the ones the transcript shows; the rows past the ten printed come in full next |
  | any of these with a different one told since (A, B, then A) | full again |

  The MCP host and a nested call have no transcript to read, so they always get
  the full text.

  The line "Fix 🔴 blockers before continuing" stands above a message that
  holds a blocker, an error or a failed test. The turn end marks a message with
  none of them (`noBlocker`, in the delivery slot only); one without the mark,
  from an older version or read from the record, keeps the line.

  Accepted gap (`Open5905CrashRetells`): a slot write refused under a held lock
  and a crash before the next hook can tell one finding twice.
- Every session-scope hand-off decision leaves one `latency.log` row per
  lifecycle event, never one per occurrence in a loop (#3873):
  `session_handoff_slot`, `session_handoff_adopt`, `session_store_action`
  (a store's `restore` returns its `StoreCarry`, items in and kept),
  `session_scope_transition` (`end`, `demote`) and `session_end_fence_rollup`.
  `docs/pi-lens-monitor.md` lists the fields; a new session store or hand-off
  branch adds its row there in the same change.
- Logger writes use `createNdjsonLogger`; flush before reading a log. Redact at
  the sink. New failure records preserve the discriminating file/tool/record
  identity and retain dropped counts.
- `memory_sample` remains one bounded latency record. Its heap, external,
  worker-isolate, tree-sitter, and word-index fields are latest-value or O(1)
  reads; sampler assembly time is recorded in `samplerDurationMs`.
- Delivery surfaces are registered in `clients/finding-delivery-gate.ts`.
  Every model-facing diagnostic, blocker, advisory, widget, nudge, and snapshot
  either passes the shared freshness/disposition gate or carries an explicit
  bounded age label.
- The coverage notice (`buildCoverageNotice` in `clients/dispatch/coverage-notice.ts`) latches once per
  session (`coverageNoticeSeen`) for the pi push surface; pull surfaces
  (`pilens_analyze`, including its warm PostToolUse hook route) pass
  `dedupeCoverageNotice: false` so every call carries the notice and the push
  latch stays untouched (#3791). The warm hook deliberately repeats the notice
  on every edit, matching its cold hook route. A primary off in
  `lsp.disabledServers`, or by `enabled: false`, gets one "disabled in config"
  note per server per session instead of the per-file notice.
- `pilens:files:touched` publishers are `clients/pipeline.ts`,
  `clients/drain-batch.ts` (the deferred drain's batch) and
  `clients/runtime-agent-end.ts` (quick fixes); `clients/agent-nudge.ts` is the
  subscriber. Update this bullet for any publisher or subscriber change; no
  test enforces the list.
- Deferred work has a bounded queue, wall budget, abort path, carry-forward
  identity, and honest partial/deferred delivery. It never publishes a false
  clean result after cutting work.

</important>
