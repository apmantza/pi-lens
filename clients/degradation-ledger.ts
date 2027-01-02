/** Bounded, process-local telemetry for behavior degraded during one session. */

import type { ConfigDiagnosticCode } from "./config-diagnostic-codes.js";
import { createHash } from "node:crypto";
import { getInvalidEnvKnobs } from "./env-utils.js";
import { logExtension } from "./extension-log.js";
import {
	DEGRADATION_ENTRIES_PER_KIND,
	LEDGER_FIELD_MAX,
	normalizeForLedger,
	truncateForLedger,
} from "./ledger-bounds.js";
import { logLatency } from "./latency-logger.js";
import {
	getSinkRotations,
	getSinkOptionConflicts,
	getSinkTruncateRefusals,
	getSinkWriteFailures,
	resetSinkRotations,
	resetSinkWriteFailures,
} from "./ndjson-logger.js";
// #2146: pulled at READ time, never pushed. `process-singletons.ts` is a
// dependency leaf on purpose — it cannot import this module without closing a
// no-client-cycles cycle through instance-registry/instance-reaper — so the
// ledger reaches IN for its reset log, the same inversion `getSinkWriteFailures`
// above uses.
import {
	getProcessSingletonResets,
	PROCESS_SINGLETON_RESET_KIND,
} from "./process-singletons.js";
// #2506: same inversion, same reason — the log-dir resolver cannot import this
// module (directly OR dynamically). THIS module is on a no-client-cycles cycle
// via extension-log.ts; the resolver's whole correctness argument is that it
// sits off every cycle, so an edge in that direction would put it back on one.
// `getGlobalPiLensLogDir()`'s probe-home-redirect event is therefore written
// into `probe-home-state.ts` and read back here instead. See that module's doc
// comment for the full account.
import {
	getProbeHomeIgnoreFileFailure,
	getProbeHomeRedirectEvent,
} from "./probe-home-state.js";
// #4689: path-utils is a dependency leaf below this module, so its identity
// fallback tally is pulled here at read time, like the sinks above.
import {
	getPathIdentityFallbacks,
	resetPathIdentityFallbacks,
} from "./path-utils.js";

// Re-exported so existing importers keep one name for the ledger's bound.
export { LEDGER_FIELD_MAX, truncateForLedger };

export type DegradationKind =
	/**
	 * `actionable-warnings-cap`: #3071: an actionable-warnings phase (LSP code-action enrichment, the
	 * fix-application batch) truncated its eligible file/fix set at a bound —
	 * `clients/actionable-warnings.ts`'s several file/fix caps all share this
	 * one kind, distinguished by `subject`.
	 */
	| "actionable-warnings-cap"
	/**
	 * `actionable-warnings-deferred-superseded`: #2504 review round 7 (F5): the DEFERRED sibling of
	 * `actionable-warnings-inband-superseded` — a file changed while the
	 * off-hook deferred LSP pull was reading it, so its carried entry is
	 * dropped rather than published against content that has since moved.
	 * Same informational treatment: the next deferral or in-band analysis
	 * re-observes the file.
	 */
	| "actionable-warnings-deferred-superseded"
	/**
	 * `actionable-warnings-inband-superseded`: #2504 review round 8 (S1): a carried-forward deferred file entry was
	 * dropped from an IN-BAND `turn_end` publish (`clients/actionable-warnings.ts`)
	 * because its file changed, or the publish crossed a session boundary,
	 * before this turn's own publish could keep it. Informational, not a
	 * fault: the entry's findings are re-discoverable on the ordinary re-edit
	 * cadence (a later turn's own analysis, or a later deferral, sees the
	 * file again), so the loss self-heals and does not warrant a `⚠` in a
	 * dogfood summary. See `INFORMATIONAL_DEGRADATION_KINDS` below.
	 */
	| "actionable-warnings-inband-superseded"
	/**
	 * `actionable-warnings-quickfix-uncredited`: #3676: a report entry the settle's quick fix acted on was built under
	 * another read guard (a /fork, /new or resume) or carried no valid branch
	 * stamp (a cache file from before it, or a malformed value), so the pass
	 * was applied and credited to no branch: the read guard then
	 * asks for a re-read before the agent's next edit of that file. Subject is
	 * the project root; once per session.
	 */
	| "actionable-warnings-quickfix-uncredited"
	/** `adopted-root-binary-refused`: #4309: a resolved executable belongs to the adopted or session project. */
	| "adopted-root-binary-refused"
	/** `adopted-root-writer-skipped`: #4309, #5417: a write outside the session's writable roots (a formatter, fixer, `ast_grep_replace`, a language-server edit, `lens_diagnostic_mark` or a restored edit) is refused. */
	| "adopted-root-writer-skipped"
	/**
	 * `agent-advisory-dropped`: #3748: a model-facing advisory (`clients/agent-nudge.ts`'s queue) never
	 * reached a `context` call. Subject `cap:<scope id>`: the queue already held
	 * its bound. Subject `scope-retired:<scope id>`: the scope that queued it
	 * ended first, so no later call belongs to it. Counted.
	 */
	| "agent-advisory-dropped"
	/**
	 * `agent-delete-publish-failed`: #6541: a delete the agent made did not reach every store
	 * (`clients/agent-delete.ts`), so a file that imported it may keep its old
	 * answer. Subject: the route.
	 */
	| "agent-delete-publish-failed"
	/**
	 * `analyzer-bootstrap-latched`: The analyzer bootstrap stopped rebuilding after
	 * `BOOTSTRAP_FAILURE_STRIKE_LIMIT` consecutive failed loads (#2467 review).
	 * Recorded ONCE per session, because that is exactly what it reports: a
	 * state change, not a rate. The per-demand degradations that follow keep
	 * arriving under `analyzer-bootstrap-unavailable` with
	 * `unavailableReason: "latched"`, so the ledger still answers both "how
	 * often did a consumer degrade" and "why did it stop even trying".
	 */
	| "analyzer-bootstrap-latched"
	/**
	 * `analyzer-bootstrap-unavailable`: A demand for the analyzer bootstrap clients (`clients/bootstrap.ts`)
	 * could not be served, so the caller PROCEEDED WITHOUT them (#2467). The
	 * subject is the demand reason — `session-start-scans`,
	 * `tool-call-complexity-baseline`, … — so the ledger still answers WHICH
	 * consumer degraded after the bounded records stop; `unavailableReason` in
	 * the record says which of four SEAM causes fired (the primary session was
	 * shutting down, the caller's wall-clock ceiling elapsed, the load itself
	 * rejected, or the strike latch had already closed). A fifth possible
	 * reason, `aborted` — the caller's OWN signal firing (Escape, a turn
	 * ending) — is deliberately never written here: that is the caller
	 * choosing to stop waiting, not the seam degrading, and counting it would
	 * make a user's cancel read as an unhealthy analyzer graph. Counted rather
	 * than once-per-session: the load is retried on the next demand, so the
	 * number of failed demands is the observability question. Fail-open is the
	 * whole point — without this kind, an analyzer silently not running and an
	 * analyzer finding nothing read identically (AGENTS.md shape 10).
	 */
	| "analyzer-bootstrap-unavailable"
	/** `ast-grep-dump-compatibility`: A retired AST dump call was redirected to ast_grep_search dump mode. */
	| "ast-grep-dump-compatibility"
	/**
	 * `ast-grep-napi-html-js-grammar-missing`: The loaded addon exposed no `js` grammar while an HTML file's embedded
	 * `language: JavaScript` evaluation asked for one (#2347). The embedded
	 * coverage degrades to nothing for the whole file, silently prior to this
	 * kind. Once per file per session; subject is the file path.
	 */
	| "ast-grep-napi-html-js-grammar-missing"
	/**
	 * `ast-grep-napi-html-script-budget`: The napi HTML embedded-`<script>` evaluation (#2347) hit its evaluation
	 * budget (body-count and/or cumulative body-bytes cap) and dropped the
	 * remainder without parsing them. Subject is the file path, so the ledger
	 * says WHICH generated/pathological page keeps losing embedded coverage.
	 * Counted per file: the exact dropped total matters more than one retained
	 * reason, and the recorded counts (`scriptElementCount`, `bodiesEvaluated`,
	 * `truncatedBodies`) make the truncation reconstructable.
	 */
	| "ast-grep-napi-html-script-budget"
	/**
	 * `ast-grep-napi-html-script-parse-failed`: A `<script>` body of an HTML file the napi runner was evaluating (#2347)
	 * refused to parse as JavaScript, so that body contributed no embedded
	 * findings. Subject is the file path; counted so the totals survive the
	 * ledger's retained-entry window. A parse refusal on a whole file degrades
	 * that file to "no embedded coverage" like an unparseable `.js` file and is
	 * recorded as such, never as a clean empty result.
	 */
	| "ast-grep-napi-html-script-parse-failed"
	/**
	 * `ast-grep-napi-html-script-scan-failed`: The `script_element` scan of an HTML root threw while napi prepared the
	 * embedded-`<script>` evaluation (#2347). The embedded coverage degrades to
	 * nothing for the file, silently prior to this kind. Once per file per
	 * session; subject is the file path.
	 */
	| "ast-grep-napi-html-script-scan-failed"
	/**
	 * `ast-grep-napi-language-unavailable`: The napi fallback ADMITTED a file — its extension is in the in-process
	 * language matrix (`clients/dispatch/runners/ast-grep-napi.ts`) — and the
	 * addon that actually loaded then exposed no grammar for it, so every rule
	 * for that language is skipped in-process for the rest of the session
	 * (#2215). Before this kind that skip was the invisible half of the defect:
	 * `getLang` returned undefined and each caller read it as an ordinary
	 * "nothing to do", the AGENTS.md shape-10 clean-versus-unavailable
	 * collapse. Unreachable while the matrix and the addon agree (the coverage
	 * test pins that), so a record here means a napi upgrade dropped a grammar
	 * or the matrix claims one the package never shipped. Subject is the rule
	 * language rather than the file, because the gap is per-language: recorded
	 * once, not once per file.
	 */
	| "ast-grep-napi-language-unavailable"
	| "ast-grep-napi-unavailable"
	| "ast-grep-rule-invalid"
	/**
	 * `ast-grep-rules-dir-missing`: #2636 (the #2626 class sweep's ast-grep leg): `AstGrepClient`'s
	 * `ruleDir` fell back to `resolvePackagePath(import.meta.url, "rules")`
	 * with no existence check when the project has no `rules/` of its own —
	 * same managed-cache-relocation gap as `skills-dir-missing`. Fires only
	 * when NEITHER the project `rules/` nor the resolved bundled `rules/`
	 * yields a loadable `.yml` rule description. Subject is the resolved
	 * bundled `rules/` path; see `clients/bundled-resource-health.ts` and
	 * `clients/ast-grep-rule-manager.ts`'s `checkAstGrepRulesHealth`.
	 */
	| "ast-grep-rules-dir-missing"
	| "autofix-agreement-unavailable"
	/** `autofix-failed`: #6828: a fixer ran and failed (refused config, crash, timeout). Subject is `<tool>:<first line>`. */
	| "autofix-failed"
	/**
	 * `aux-runner-findings-lost`: Gate B (`clients/dispatch/runners/ast-grep-napi.ts`) skipped the napi
	 * fallback because the ast-grep LSP client has published for this file
	 * BEFORE, and a pending late-auxiliary pair for the same (file, "ast-grep")
	 * still sits in `clients/lsp/pending-aux-coverage.ts` (#2324 F2). Ordering
	 * makes this pair provably a LEFTOVER from an earlier touch, never this
	 * one: the aux-grace wait that marks a pair for THIS touch only runs to
	 * completion, and only decides to mark, after napi's Gate B check has
	 * already returned (napi's check is a synchronous map lookup; the wait's
	 * own budget is up to ~1800 ms) — so a pair visible here was marked by a
	 * PRIOR touch's wait and never got delivered. Subject is the server id, so
	 * the ledger still answers which server's earlier finding never resurfaced
	 * after the count-bound stops naming files.
	 */
	| "aux-runner-findings-lost"
	/** `auxiliary-profile-semantic-failed`: #6680: an auxiliary profile's `semantic()` threw while `isPromotedAuxiliaryRow` judged promotion; the row is treated as not promoted (summarized, never inline) and the failure records once per profile server id. */
	| "auxiliary-profile-semantic-failed"
	/** `availability-probe-overrun`: An availability probe exceeded its advertised wall-clock budget (#2131). */
	| "availability-probe-overrun"
	/**
	 * `background-write-drain-deadline`: The test-side runner of the registered background-write drains
	 * (`tests/support/background-write-drains.ts`, #5745) did not reach a fixed
	 * point, a full pass after which no drain reports pending work, before its
	 * deadline. The runner stops scheduling passes and rejects, naming the
	 * drains still pending, so the fixture root is not removed under them.
	 * Subject: `fixed-point`; once per ledger session.
	 */
	| "background-write-drain-deadline"
	/**
	 * `bash-secret-redacted`: a known token shape in a shell tool's output was
	 * replaced before the model and the session file got it (#2804). Subject:
	 * the shape's kind, never the text or its length; once per kind and session.
	 */
	| "bash-secret-redacted"
	| "bash-view-clipped"
	/**
	 * `bash-write-scope-guessed`: A bash command filled a directory the scan could not read (`rsync ... "$D"`,
	 * `tar x -C "$(mktemp -d)"`, #5552), so the working directory stood in for
	 * it and the files git lists as changed there are credited as the
	 * command's writes. Subject: the normalized root; once per session.
	 */
	| "bash-write-scope-guessed"
	/**
	 * `biome-explain-unavailable`: `biome-check.ts`'s `resolveBiomeFixKinds` (#1810) couldn't get a real
	 * fix-tier verdict for a rule from `biome explain <rule>` — either the
	 * spawn itself failed/exited nonzero, or it succeeded but the output
	 * matched neither the `- Fix: safe|unsafe` nor `- No fix available.`
	 * shape (e.g. a biome 1.x install, whose `explain` text differs). Both
	 * cases resolve the rule to "not fixable" for that one call WITHOUT
	 * caching the verdict — a poisoned cache entry would make a genuinely
	 * fixable rule permanently unfixable for the rest of the process. Subject
	 * carries the rule name so a specific stuck rule (vs. a whole-binary
	 * mismatch) is diagnosable from the ledger alone.
	 */
	| "biome-explain-unavailable"
	/**
	 * `blocker-carried-unobserved`: #4484 round 2: a write's dispatch did not observe a recorded inline
	 * blocker, and the blocker's runner or language server reached no verdict
	 * on that write (failed, timed out, unanswered, still in flight). The
	 * blocker stays pending. One subject per file key, counted across the
	 * session. #5804: also a neighbour's pending cascade errors that its own
	 * write, with no language-server verdict, did not retire.
	 */
	| "blocker-carried-unobserved"
	/**
	 * `blocker-clear-refused`: #4137 round 3: `clearInlineBlockers` refused a clean result from a run
	 * without authorship (an opaque recovery, #3226) over the very bytes an
	 * authored verdict recorded; the inline blocker record stays. One subject per
	 * file key, counted across the session.
	 */
	| "blocker-clear-refused"
	/**
	 * `blocker-import-recheck-failed`: #6560: an import of an unchanged file with a recorded blocker
	 * changed, and its runners could not be started to check it again. The rows
	 * stay blockers and read "not checked". Subject is the file's map key; once
	 * per file per session.
	 */
	| "blocker-import-recheck-failed"
	/**
	 * `blocker-position-unaligned`: #4484 round 3: a write could not align its bytes to the bytes the file's
	 * recorded blockers were read from (no stored line hashes, a file over the
	 * alignment caps, or a rewrite past `MAX_ALIGNMENT_EDITS`). Each recorded
	 * line and owed line is taken at its recorded number instead. Once per file
	 * per session.
	 */
	| "blocker-position-unaligned"
	/**
	 * `blocker-released-too-large`: #6911: a file grew over the own rules' size limit, so a blocker
	 * they recorded was released unconfirmed. Counted per file.
	 */
	| "blocker-released-too-large"
	/**
	 * `blocker-replay-suppressed`: #5784: a per-write blocker line (the withheld line, `Still unfixed`)
	 * whose blockers were all carried without a verdict, and which this
	 * session already delivered for the same file, surface and blocker set, was
	 * held back (`admitBlockerReplay`). The blockers stay in the record, the
	 * commit gate and `lens_diagnostics`. #6815: also a turn-end line of a file
	 * the turn did not write, whose blockers the transcript still shows
	 * (surface `turn-end`). Subject is `<surface>:<file>`; counted.
	 */
	| "blocker-replay-suppressed"
	/**
	 * `bounded-pid-lock-wait-skipped`: #3594: `acquireBoundedPidFileLock`'s wait (the durable-store sync
	 * waiter) was skipped because the same top-generation holder an earlier
	 * wait ran out on is still there. The call falls back at once, same as
	 * a timed-out wait — throwing, or returning `null` under `skip-log`.
	 * Once per session; subject is the lock's generation directory.
	 */
	| "bounded-pid-lock-wait-skipped"
	| "bus-stale"
	/**
	 * `cache-usage-attribution-stale`: A `message_end` event reached its handler on a ctx the SDK had already
	 * invalidated, so the `cache_usage` row wrote with an UNATTRIBUTED stable
	 * session id (#1956). Distinct from `extension-ctx-stale` on purpose: that
	 * kind means the handler was SKIPPED, while here the row KEEPS WRITING —
	 * the `message` payload is valid provider token/cost data, and dropping it
	 * would lose real usage numbers. Only the attribution degraded. Subject is
	 * the event name (`message_end`), so aggregation still answers WHICH
	 * handler keeps losing its id after the record count stops. Written only on
	 * a CONFIRMED stale probe; a live ctx that merely lacks a session id
	 * (older host, unexpected shape) never reaches this kind.
	 */
	| "cache-usage-attribution-stale"
	| "cascade-budget-override-disarmed"
	/** `cascade-cell-stale`: #6296 r5: a cascade write captured a session scope's cascade cell object and reached it after `clearCascadeState` replaced that cell, so the write was dropped by cell identity. Subject is `<scopeId>:<dropped kind>`, recorded once per pair. */
	| "cascade-cell-stale"
	/** `cascade-owner-unresolved`: #6296: a cascade run or pending compute had no live session scope owner, so it failed closed to the coordinator's turn state or was dropped instead of landing in another session's cell. Subject is `runtime-coordinator` for the fallback and `runtime-coordinator:retired` for the drop; recorded once per subject. */
	| "cascade-owner-unresolved"
	/** `cascade-pending-cap`: Deferred cascade admission reached its bounded in-memory queue. */
	| "cascade-pending-cap"
	/** `cascade-pending-neighbors-evicted`: #4487: the pending neighbour-error record reached its cap. */
	| "cascade-pending-neighbors-evicted"
	/**
	 * `cascade-pre-edit-answer`: #5040: a cascade neighbour's only answer was a cache entry published BEFORE
	 * the run's edit (a push-only server that never republishes a dependent). The
	 * neighbour is now unconfirmed rather than clean; the subject is
	 * `<serverId>:<path key>` and the record counts per session, so a repeated
	 * exporter edit does not need a new kind to be visible. #5675: the cascade
	 * now re-sends the document once first; the record is still written when
	 * that re-touch left the answer pre-edit or did not conclude, and its reason
	 * says so. #6704: an importer asked again because its empty answer was held,
	 * and still unanswered, is counted here too; the reason names why each ask
	 * went out. #6708: also counted when the capability read that says whether a
	 * server can be asked again fails.
	 */
	| "cascade-pre-edit-answer"
	/**
	 * `change-log-lock-unavailable`: #3511: the change-log lock stayed held past its bounded wait (or its
	 * directory failed), so a mutation's seq was allocated and appended without
	 * it, and that runtime stops stamping fresh snapshots until its next seed.
	 * Subject is the change-log path.
	 */
	| "change-log-lock-unavailable"
	/**
	 * `codemode-exposure-unavailable`: #6443: `tools.exposure` is `"codemode"`
	 * but the tools stayed declared. The reason names the condition that failed
	 * (host older than 1.9.0, or codemode could not be activated). Once per
	 * session.
	 */
	| "codemode-exposure-unavailable"
	/**
	 * `complexity-delta-failed`: #5087: an edit's complexity delta threw (a
	 * parser or store failure), so its tool result carries no delta; the
	 * edit's own output is unaffected. Subject is the edited file; once per
	 * file per session.
	 */
	| "complexity-delta-failed"
	/**
	 * `config-deprecated`: A config file location or root key the user wrote is DEPRECATED and was
	 * still honored (#2426). The deliberate opposite of `config-ignored`: the
	 * setting applied exactly as written, and the location it was written in is
	 * on the removal schedule in `DEPRECATED_CONFIG_SURFACES`. Kept as its own
	 * kind so "how many sessions ran on defaults because a config was rejected"
	 * stays answerable from the ledger without subtracting deprecations out of
	 * it. Same producer and same `<file>\0<key>` subject as `config-ignored`,
	 * one row per `(file, key)` per session, carrying `PILENS_CFG_0002`
	 * (deprecated key), `PILENS_CFG_0003` (deprecated file location) or
	 * `PILENS_CFG_0011` (retired key: accepted, and nothing reads it, #5905).
	 */
	| "config-deprecated"
	/**
	 * `config-ignored`: A config file the user wrote — or one key inside it — was rejected and
	 * IGNORED, so pi-lens ran on defaults instead of on what the user asked for
	 * (#2418). Written only through `warnIgnoredConfigOnce`
	 * (`clients/config-warn.ts`), the single seam behind all three config
	 * loaders. Before this kind the rejection existed only as a log line and a
	 * one-shot notification: nothing counted it, so a session could silently run
	 * the whole time on defaults with no durable trace. Subject is
	 * `<file>\0<key>` (empty key = the whole file was unreadable), so a per-key
	 * rejection and a whole-file rejection stay distinct rows for the same path;
	 * `metadata.subsystem` says which loader. Once per subject per session — a
	 * config is re-read on many paths and the count of re-reads is not the
	 * observability question, the fact of the ignore is. This is the only kind
	 * that carries a `code` (`PILENS_CFG_0001`) into the durable row.
	 */
	| "config-ignored"
	/**
	 * `config-location-probe-failed`: An existence probe for a global-config location failed (ENOTDIR when a
	 * file sits where a directory belongs, EACCES, ELOOP), so the resolution
	 * RETAINED that location under uncertainty instead of silently switching
	 * config sources (global-config-location PR, refs #2457; review H2
	 * remedy B). Nothing was ignored — the retained file supplies the global
	 * settings exactly as before; the read of it reports its own
	 * `config-ignored` row when it fails. Subject is the retained path; the
	 * reason names the failed probe's error class. Once per session via
	 * `recordDegradationOnce`.
	 */
	| "config-location-probe-failed"
	/** `config-location-shadowed`: Both supported global config files exist; the higher-precedence one won. */
	| "config-location-shadowed"
	/**
	 * `config-notice-suppressed`: A config file's NOTICE LIST was truncated by the per-resolution bound, and
	 * this row carries how many notices were summarised away (#2426 review round
	 * 6). Written through `warnIgnoredConfigOnce` like the two kinds above,
	 * under `PILENS_CFG_0007`, with the same `<file>` subject.
	 *
	 * Its own kind because it is a fact about the OUTPUT, not about the config:
	 * a legacy file whose every setting was applied still overflows the bound,
	 * and recording that under `config-ignored` — which it did before this kind
	 * existed — both told the user their valid file was being ignored and made
	 * "how many sessions ran on defaults because a config was rejected"
	 * unanswerable, since the ledger could no longer tell a rejection from a
	 * long list. One row per file per session.
	 */
	| "config-notice-suppressed"
	/**
	 * `cross-file-row-retired`: #5020: a row of an inline-blocker record that names ANOTHER file (a
	 * chart-wide or import-following runner reports one against the written
	 * file) left the record because the cited file was dispatched clean by the
	 * runner that raised it, or no longer exists. The reason names which. One
	 * subject per record file key, counted across the session.
	 */
	| "cross-file-row-retired"
	/**
	 * `data-dir-ephemeral`: #1129 decision B: a root inside a real git checkout below the host tmpdir
	 * got a process-owned data dir, so nothing it records outlives the process
	 * (and a durable dir it may have had before is not read). Subject is the
	 * slug hash; recorded once per root via the session-start data-dir drain.
	 */
	| "data-dir-ephemeral"
	/**
	 * `data_dir_migrated`: #2874: a pre-hash project data-dir slug directory was renamed once to
	 * its hashed slug (or an old/new pair was found coexisting and the new
	 * one preferred), so two roots that differ only in separator-vs-hyphen
	 * placement stop sharing one data directory. Subject is the new slug.
	 * Recorded ONCE per migrated directory via the session-start drain.
	 */
	| "data_dir_migrated"
	/**
	 * `dead-code-baseline-write-failed`: A late dead-code scan's baseline write threw (a full or read-only disk, a
	 * cache path taken by a file). The scan's findings are still delivered; only
	 * the on-disk baseline is lost. Subject is the client id (review of #4663).
	 */
	| "dead-code-baseline-write-failed"
	/**
	 * `dead-code-late-scan-dropped`: A dead-code scan that missed the turn_end budget finished in the
	 * background and was NOT used (#4117): its session ended before it settled
	 * (`session-ended`), or it failed (`scan-failed`; a timeout or kill also
	 * backs the root off). Subject is the client id; counted, because a slow root
	 * repeats it every turn.
	 */
	| "dead-code-late-scan-dropped"
	/** `deferred-autofix-duplicate-scope`: A deferred autofix scope was already attempted; once per tool/scope per session. */
	| "deferred-autofix-duplicate-scope"
	/**
	 * `deferred-blocker-gate-error`: #3814: the commit gate's pre-check of settled collect-later runner answers
	 * (`absorbSettledRunnerBlockers`) threw. The gate falls back to the blocker
	 * map as it stood, and the turn-end drain still records those answers. Subject
	 * is `commit_gate`; counted, so a recurring fault is one row, not one per
	 * commit.
	 */
	| "deferred-blocker-gate-error"
	/** `deferred-format-unsettled`: A deferred formatter outlived its bounded drain and has no clean result. */
	| "deferred-format-unsettled"
	/**
	 * `deferred-runner-note-dropped`: #6368 T3/T5: the turn-end cap cut a fileless
	 * deferred-runner failed or skipped note and its hold could no longer replay
	 * it (the turn scope retired or the pending entry's session handle is stale),
	 * so it was not counted or promised as held. Counted; subject is
	 * `<runnerId>:<cause>`, a closed runner-and-cause vocabulary.
	 */
	| "deferred-runner-note-dropped"
	/**
	 * `demoted-finding-retired`: A demoted finding was RETIRED from a delivery store instead of being
	 * re-served (#1944). Raised when the cited file shrank past the
	 * coordinates the finding is pinned to, so no re-run can ever confirm it.
	 * The subject carries the discriminating identity — `<store>:<file>` — so
	 * aggregation still answers "which file stopped being served, and from
	 * which store". Counted rather than once-per-session: a session can retire
	 * many findings, and the count is the number the observability question
	 * actually asks.
	 */
	| "demoted-finding-retired"
	| "diagnostic-retained-unreconciled"
	/**
	 * `disk-change-append-failed`: #4535: the change-log append a publish allocated its sequence through
	 * failed, so the subscribers hold a `seq` the durable log does not
	 * (clients/disk-changes.ts). Before this record the publish swallowed the
	 * failure and the whole fan-out proceeded on a sequence nothing could
	 * replay. Subject: the normalized project root; one row per root per
	 * session, the count carrying the repeat.
	 */
	| "disk-change-append-failed"
	/**
	 * `disk-change-heartbeat-publish-failed`: #4535 D5: a drift pass found held
	 * documents changed on disk and its `drift-heartbeat` publish rejected
	 * (the subscriber registration failed to load or threw), so the
	 * diagnostics cache was not told about the change
	 * (`DocumentDriftSync`, clients/lsp/document-drift.ts). The resync
	 * itself is unaffected. Subject: the origin; one row per session.
	 */
	| "disk-change-heartbeat-publish-failed"
	/**
	 * `disk-change-lsp-consumer-missing`: #4535 slice 2: a publish that a detector needed an LSP answer from reached
	 * no LSP subscriber, so no held document was checked for stale bytes
	 * (`readHeldDocumentsAnswer`, `clients/disk-change-subscribers.ts`). The
	 * registry is seeded by `ensureDiskChangeSubscribers`, so its absence means a
	 * second module copy owns the registry or the seed never ran. Subject: the
	 * normalized project root; one row per root per session.
	 */
	| "disk-change-lsp-consumer-missing"
	/**
	 * `disk-change-paths-truncated`: #4535: one publish carried more paths than
	 * `DISK_CHANGE_MAX_RECORDED_PATHS`, so the tail got no sequence and the
	 * record is reported as unenumerable (clients/disk-changes.ts). Once per
	 * root per session; the conservative direction for every subscriber.
	 */
	| "disk-change-paths-truncated"
	/**
	 * `disk-change-recovered-drift-failed`: #4502 (#4612 round 3): one chunk of the recovered set's detached resync
	 * rejected, so every chunk after it was never published and those paths
	 * keep whatever view their servers hold (clients/runtime-tool-result.ts).
	 * The recovery loop records it once with the chunk ordinal and the number
	 * of paths it dropped. Subject: the normalized root; counted.
	 */
	| "disk-change-recovered-drift-failed"
	/**
	 * `disk-change-subscriber-failed`: #4535: one disk-change subscriber threw while a publish delivered to it
	 * (clients/disk-changes.ts). The publish continues to the next subscriber;
	 * the record names the consumer and the root, once per consumer per session,
	 * so a broken consumer cannot spam the agent-facing summary.
	 */
	| "disk-change-subscriber-failed"
	/**
	 * `disk-change-unheld-notify-failed`: #4742: the exact-URI watched-files events for published paths no client
	 * holds could not be built or delivered (`notifyUnheldPaths`,
	 * clients/disk-change-subscribers.ts), so a closed module changed on disk
	 * may keep its old bytes in a live server. Subject: the normalized root;
	 * one row per root per session.
	 */
	| "disk-change-unheld-notify-failed"
	/**
	 * `dispatch-non-absolute-baseline-path`: #2489 round 2: `dispatchForFile`'s (`clients/dispatch/dispatcher.ts`)
	 * delta-baseline key is `session.baseline.<ctx.filePath>`. Every production
	 * caller reaches `ctx.filePath` through `createDispatchContext`, which
	 * guarantees it is always absolute (the #2016 invariant) — the same
	 * guarantee `review-graph-non-absolute-entity-path` enforces for the
	 * sibling entity-snapshot seam. A relative `ctx.filePath` here can only
	 * happen through a caller regression (a hand-built `DispatchContext`
	 * bypassing the constructor), so this fires at most once per subject (the
	 * offending path) and the baseline read/write is skipped for that
	 * dispatch rather than keyed under a value the constructor would never
	 * produce. Subject is the raw `ctx.filePath` received.
	 */
	| "dispatch-non-absolute-baseline-path"
	/**
	 * `env-knob-invalid`: #6166: a `PI_LENS_*` numeric knob was set to a value its
	 * reader refused (`nonNegativeIntEnv` / `positiveIntEnv` in
	 * `clients/env-utils.ts`: text that is not a whole number with an optional
	 * `ms` (`10s`, `2e5`, `12.5`, `-5`, a blank), or a zero where zero means
	 * "invalid"), so the knob runs on its default and the user is told.
	 * Same read-time fold as `path-identity-fallback`: env-utils is a
	 * dependency leaf of the loggers this module writes through, so
	 * `getDegradationSummary()` PULLS its tally. One entry per knob; subject is
	 * the variable name, reason the refused text and the rule it broke. The
	 * tally is process-lifetime (see `_resetInvalidEnvKnobsForTests`), so
	 * `resetDegradationLedger` does not clear it.
	 */
	| "env-knob-invalid"
	/**
	 * `extension-ctx-stale`: A session event reached a pi-lens handler on a ctx the SDK had already
	 * invalidated by a session replacement or reload, so the handler was
	 * skipped (#1925). Subject is the EVENT NAME, so the ledger still answers
	 * which handler is being skipped after the detailed records stop.
	 * `clients/session-event-guard.ts` is the only writer.
	 */
	| "extension-ctx-stale"
	/**
	 * `fact-store-capacity-eviction`: The dispatch `FactStore` (`clients/dispatch/fact-store.ts`) evicted a
	 * least-recently-used file fact because the record count passed its cap
	 * (#2243 item 4). The eviction is otherwise silent, yet a fact a live
	 * dispatch still needs can be the victim — `dispatcher.ts` reads
	 * `file.content` back with `?? ""`, so an evicted content fact turns into
	 * empty content and inline suppressions stop applying. Recorded once per
	 * session, stamped with the first evicted path, so the drop is visible in
	 * the ledger rather than inferred from a downstream symptom. Subject
	 * carries `<store>:<axis>` (#2247 review F1) so a count-axis and a
	 * byte-axis eviction on the SAME store each get their own once-per-session
	 * record instead of one collapsing into the other.
	 */
	| "fact-store-capacity-eviction"
	/**
	 * `fact-store-pinned-over-budget`: The dispatch `FactStore`'s pinned content bytes alone exceed the
	 * 64 MiB retained-content budget (#2247 review F2). A pin exempts an
	 * in-flight dispatch's file from eviction, so a leaked pin on a large
	 * file — or several overlapping ones — can put pinned bytes over budget
	 * on their own; evicting the remaining unpinned records can never bring
	 * total bytes back under budget in that state, so `FactStore` stops
	 * evicting and admits unpinned inserts without eviction until a pin
	 * releases. Without this kind that admission-without-enforcement state
	 * is invisible: the store just silently stops honoring its budget.
	 * Recorded once per session, subject is the store label.
	 */
	| "fact-store-pinned-over-budget"
	/**
	 * `fish-syntax-check-unavailable`: #4454: the fish runner could not find `fish` next to `fish_indent`, so it
	 * checked formatting but not syntax (`fish_indent --check` reports no syntax
	 * error). Subject is the tool; recorded once per session via
	 * `recordDegradationOnce`, since the binary's absence does not change per
	 * file.
	 */
	| "fish-syntax-check-unavailable"
	/**
	 * `fix-run-agent-edit-overwritten`: #3598: `cargo clippy --fix` or `dart fix --apply` rewrote a sibling file an
	 * agent edited during the run. Recorded ONCE per run, however many files:
	 * the reason carries the restored and lost counts and the first file names.
	 * Subject is the tool.
	 */
	| "fix-run-agent-edit-overwritten"
	/**
	 * `fix-run-loss-notice-failed`: #3915: the deferred autofix drain's loss notice threw while reporting a
	 * restore's loss — the advisory queue, the renderer, or the host `notify` —
	 * so the notice never reached the session. Recorded instead of letting the
	 * rejection reach `bounded()`'s boxed handler, which swallows it once the
	 * deadline has fired. #5891 r4: the drain's sibling-change notice (a
	 * package-wide fix modified a non-target file) shares the seam, and its
	 * reason names `sibling-change`. Subject is `<notice>:<drained file>`
	 * (`loss` or `sibling-change`), so each notice records once per file (#5891 r5).
	 */
	| "fix-run-loss-notice-failed"
	/** `fix-run-pending-call-cap`: A bounded pre-run call was not carried into a fixer run (#3830). */
	| "fix-run-pending-call-cap"
	/**
	 * `fix-run-restore-skipped-newer-edit`: #3830: a whole-package fixer's restore left a file alone, and named it
	 * possibly lost, because a newer agent edit may have won (a call in flight,
	 * or the bytes moved between the restore's read and its write). Recorded
	 * ONCE per run, however many files. Subject is the tool.
	 */
	| "fix-run-restore-skipped-newer-edit"
	/**
	 * `fix-run-scope-truncated`: #3598: the pre-run hash set for a whole-package fixer was cut (unreadable
	 * file, file over the size cap, or the byte budget), so an agent edit to an
	 * uncovered file during the run is not protected. Subject is the tool.
	 */
	| "fix-run-scope-truncated"
	/** `formatter-agreement-unavailable`: A formatter write was declined because project/tool agreement was not provable. */
	| "formatter-agreement-unavailable"
	| "formatter-failure"
	/** `formatter-requeue-dropped`: a deferred format failure reached its one-retry cap. */
	| "formatter-requeue-dropped"
	| "formatter-skip"
	/**
	 * `formatter-unavailable`: A selected formatter's executable was proven absent (#2413): its
	 * `resolveCommand` probed every install location and PATH and found nothing,
	 * or the static fallback spawn returned a typed `tool-not-found`. Distinct
	 * from `formatter-failure` (a tool that ran and failed) precisely so durable
	 * unavailability is never counted, requeued, or surfaced as a code error.
	 * Subject is `<formatter>:<basename>`.
	 */
	| "formatter-unavailable"
	/**
	 * `function-metrics-language-unsupported`: #5086: a read or edit touched a code file whose language has no table in
	 * `clients/metrics/function-metrics.ts`, so it gets no complexity metrics
	 * (none, never zeros). Subject is the grammar id, or the file kind when the
	 * language has no grammar; once per session.
	 */
	| "function-metrics-language-unsupported"
	/**
	 * `generation-guard-stale-write`: A `GenerationHandle.guardedWrite` (`clients/generation-guard.ts`) dropped
	 * a post-await write because the generation it captured is no longer
	 * current (#1754) — a session reset, a cache refresh, or a newer request
	 * for the same key landed while the write's producer was in flight. The
	 * drop is correct: the write belongs to a world that no longer exists.
	 * It is recorded because a silently dropped write is indistinguishable
	 * from a guard that never fires, which is how two hand-rolled versions of
	 * this guard reached review vacuous. Subject carries the source name and
	 * the identity of the dropped write.
	 */
	| "generation-guard-stale-write"
	/**
	 * `generation-lock-legacy-held`: #3476: a generation-lock holder (the bounded, quarantine or installer
	 * lock) backed off because that lock's pre-generation file is held: by a
	 * writer from an older version, or by this version's own holder whose
	 * generation outlived the lease. Once per acquisition. Subject is the old
	 * lock's path.
	 */
	| "generation-lock-legacy-held"
	/**
	 * `generation-lock-release-unmarked`: a generation-lock holder could not create its release marker:
	 * the directory refused the create (the generation stays held until its
	 * owner exits or the lease runs out), or an entry that is not a plain file
	 * is at the marker's name. Subject is the generation directory.
	 */
	| "generation-lock-release-unmarked"
	/**
	 * `generation-lock-stale-takeover`: #3476: a generation-lock acquisition (the bounded, quarantine or
	 * installer lock) took over a generation whose holder was dead or past the
	 * lock's lease. Subject is the generation directory.
	 */
	| "generation-lock-stale-takeover"
	/**
	 * `generation-lock-wait-skipped`: #3578: a sync generation-lock wait (the change-log and snapshot cache
	 * locks) was skipped because the holder an earlier wait ran out on is
	 * still inside. The call fell back as a timed-out wait does. Once per
	 * session; subject is the lock directory.
	 */
	| "generation-lock-wait-skipped"
	/**
	 * `git-attributes-unavailable`: #6647: the synchronous generated-file check
	 * could not read a repository's `linguist-generated` attribute through
	 * `git check-attr` (git failed or timed out in a repository). The check
	 * falls back to its path/content rules, never to "generated". Once per
	 * session; subject is `git check-attr`. A path outside every repository
	 * records the bounded `git_attributes_unavailable` latency phase instead,
	 * not a degradation, so healthy non-repository dispatches stay clean.
	 */
	| "git-attributes-unavailable"
	/**
	 * `git-guard-non-owner-write`: #4921: a concurrent in-process session's write, with no blocker of its
	 * own, met a commit-gate record another session owns and left it (and the
	 * process-wide latch) untouched. Subject is the writing session; once per
	 * session, because each of its clean writes meets the same record.
	 */
	| "git-guard-non-owner-write"
	/** `git-tracked-ignore-truncated`: A git ls-files collection was truncated before parsing completed (#2075). */
	| "git-tracked-ignore-truncated"
	/** `github-api-rate-limit`: An anonymous GitHub API request was rejected after its rate limit was exhausted. */
	| "github-api-rate-limit"
	/**
	 * `gitleaks_classification_timeout`: #3071: gitleaks finding classification (`classifyAndFilterFindings`)
	 * exceeded its `turn_end` wall budget. `runtime-turn.ts` fails OPEN —
	 * retains the raw, unclassified findings rather than dropping them.
	 */
	| "gitleaks_classification_timeout"
	/**
	 * `global-dir-probe-redirect`: `getGlobalPiLensLogDir()` (`clients/probe-home-state.ts`, #2506) redirected
	 * the LOG/ledger root away from the real `~/.pi-lens` because `PI_LENS_HOME`
	 * was unset and the process's `cwd` looked like a probe context (inside a
	 * specific `.claude/worktrees/<worktree>/` or under `os.tmpdir()`), or
	 * `PILENS_PROBE=1` forced the redirect — this fires in test mode too, not
	 * only outside it: `tests/support/vitest-setup.ts` pins `PI_LENS_HOME` for
	 * the workers it covers, but globalSetup and children spawned without that
	 * pin still redirect. Without this kind
	 * a probe run outside vitest that forgot to pin `PI_LENS_HOME` would
	 * silently write into the maintainer's real telemetry with no durable trace
	 * — the exact gap that let two review probes leave 42 fixture rows in real
	 * `~/.pi-lens` files on 2026-09-02. Subject is the redirected probe-home
	 * path.
	 *
	 * Scope note (#2506 round 3): only the log family moves.
	 * `getGlobalPiLensDir()` — installed tools, `bin/`, `instances.json`, the
	 * orphan-backstop lease, the probe cache, the global `config.json`, LSP
	 * server storage — stays cwd-independent, so a pi session running from a
	 * worktree keeps its tools and stays visible to the machine-wide registry.
	 * This row therefore means "telemetry was diverted", never "this session
	 * lost its tools".
	 *
	 * Never written via `recordDegradation`/`recordDegradationOnce` like every
	 * other kind above — the same `log-sink-write-failure`/
	 * `process-singleton-reset` shape: it is folded into
	 * `getDegradationSummary()` at READ time from `probe-home-state.ts`'s own
	 * process-scoped event, because the resolver cannot import this module
	 * (directly OR dynamically) without landing back on a `no-client-cycles`
	 * cycle — this one is on the `extension-log.ts` cycle, and staying off
	 * every cycle is the resolver's whole correctness argument. See
	 * `probe-home-state.ts`'s doc comment.
	 */
	| "global-dir-probe-redirect"
	/**
	 * `gone-blocker-unplaced`: #6746: a blocked file left the disk and git could not say
	 * whether it was moved (`publishGoneBlockedFiles`). The commit gate says so
	 * once, except outside a git checkout, where nothing can be committed.
	 * Subject: the file.
	 */
	| "gone-blocker-unplaced"
	/**
	 * `gone-importers-incomplete`: #6541: the importers of a deleted path were not all read within
	 * the bound (`clients/gone-importers.ts`). Each one not read shows as not
	 * checked, and a blocker in one stays. Subject: the root.
	 */
	| "gone-importers-incomplete"
	/**
	 * `gradle-ktlint-scan-budget-exceeded`: #3071: the Gradle build-logic ownership scan (`tool-policy.ts`) exceeded
	 * its entry budget, so ownership could not be established and ktlint
	 * autofix is declined for that scan rather than guessed at.
	 */
	| "gradle-ktlint-scan-budget-exceeded"
	/**
	 * `grammar-blocked`: a tree-sitter grammar could not be fetched or loaded,
	 * so the rules that need that grammar do not run (#1536, #1548, #4224).
	 * Subject is usually the grammar file, and most sites count, so one
	 * retrying grammar keeps one ring slot. grammar-source.ts records
	 * `grammars.lock.json` when it falls back to a weaker-integrity check and
	 * the download still proceeds. The PowerShell `-File` run failure used to share this kind and
	 * records `powershell-run-failed` now, because a blocked grammar download
	 * and a blocked PowerShell analysis need different user actions (#5400).
	 */
	| "grammar-blocked"
	/**
	 * `held-group-outlived-leader`: #5733: a held LSP process group was still
	 * present when its shutdown ladder ended, after its leader was seen to
	 * exit: a descendant ignored the ladder's SIGTERM. `releaseOwnChildPid`
	 * SIGKILLs the group and keeps the hold until that kill is confirmed.
	 * Counted; subject is the fixed site `lsp-shutdown`, the group id is in the
	 * reason. Informational: the kill is the ladder working, so a tally.
	 */
	| "held-group-outlived-leader"
	/**
	 * `held-own-pid-evicted`: #3096: `holdOwnChildPid` found the held-pid set full of still-live
	 * groups and `BoundedSet.add` dropped the oldest, usually the longest-lived
	 * LSP leader, so a group kill after that leader dies is refused. Counted;
	 * subject is the call site (`lsp-spawn`), a fixed tiny set; the dropped
	 * pids are in the reason and the per-call drop count in the metadata.
	 */
	| "held-own-pid-evicted"
	/**
	 * `hook-await-abandoned`: #2523: a bounded hook await was abandoned because the SESSION is tearing
	 * down, not because it was slow. A tally, not a call to action — teardown
	 * abandoning in-flight work is the design — so it is in
	 * `INFORMATIONAL_DEGRADATION_KINDS` and renders without the `⚠` a real
	 * degradation gets. Subject is `<hook>:<label>`, same as above, so the two
	 * causes stay separable in `pilens_health`.
	 */
	| "hook-await-abandoned"
	/**
	 * `hook-await-exceeded`: #2523: an `await` on a hook path exceeded its per-hook wall BUDGET, so
	 * `bounded()` (`clients/deadline-utils.ts`) abandoned it and the hook
	 * returned WITHOUT that await's answer. Subject is `<hook>:<label>`,
	 * recorded ONCE per pair so a hook that blows its budget every turn writes
	 * one row, not one per turn. Deliberately NOT informational: the hook
	 * shipped a partial answer, which is a degradation the reader has to act
	 * on (raise the budget, move the work off-hook, or fix what wedged), not a
	 * designed-for tally like a log rotation.
	 *
	 * The DEADLINE cause only. A caller's own abort (Escape, turn cancel) is a
	 * deliberate user action and records nothing at all; a shutdown abort
	 * records `hook-await-abandoned` below. Recording all three here inverted
	 * the reader's signal exactly as `clients/bootstrap.ts` documents at its
	 * `unavailableReason !== "aborted"` guard (#2530 review F1).
	 */
	| "hook-await-exceeded"
	/**
	 * `hook-handler-crash`: #2884: a pi hook handler in `index.ts` threw and the handler's own catch
	 * swallowed it so the crash could not take down the host's session. Subject
	 * is the catch site's handler name (`turn_end`, `quiet_window`, …), so the
	 * ledger answers WHICH handler keeps dying after the first detailed row.
	 * Bounded to one record per handler per session via `recordDegradationOnce`
	 * in `clients/session-event-guard.ts` — a handler that crashes on every turn
	 * must not turn the durable log into a stack-trace firehose.
	 */
	| "hook-handler-crash"
	/**
	 * `host-file-mutation-queue-unavailable`: #3506: the pi host adapter could not reach pi's `withFileMutationQueue`
	 * (the host SDK import failed, exported no such function, or loaded a
	 * second copy of the package whose `SessionManager` is not the host's), so
	 * pi-lens' own format and autofix writers run outside pi's per-file queue
	 * and can race a parallel agent edit of the same file. Subject is
	 * `withFileMutationQueue`, recorded ONCE: the lookup is resolved once per
	 * process.
	 */
	| "host-file-mutation-queue-unavailable"
	/**
	 * `host-path-probe-failed`: #6579: looking up a spelling of a pi tool's path
	 * failed with something other than "no such file". pi stops on that spelling,
	 * so pi-lens does too. Once per error code.
	 */
	| "host-path-probe-failed"
	/**
	 * `inline-blocker-file-changed`: #5932: an inline-blocker record left the
	 * store, and the commit gate with it, because its own file changed on disk
	 * after the verdict read it (the freshness kernel's `stale`). The change is
	 * not a confirmed fix, so the file is not named resolved. Subject is the
	 * file's map key; once per file per session.
	 */
	| "inline-blocker-file-changed"
	/**
	 * `inline-blocker-freshness-unknown`: #5932: an inline-blocker record was
	 * kept as a blocker because pi-lens could not tell whether its file changed:
	 * a stat failed with something other than a missing path (EACCES), or the
	 * record carries no read stamp. #5967 N4: the footer's rows for the file
	 * are kept on the same stat failure (`reconcileStaleWidgetFiles`) and leave
	 * the same record. Subject is the file's map key; once per file per
	 * session, since every read of the store asks again.
	 */
	| "inline-blocker-freshness-unknown"
	/**
	 * `inline-blocker-unstructured`: #3246: a live inline-blocker record re-served at turn end carried no
	 * structured diagnostics, so the shared finding policy had no identity to
	 * anchor a stored disposition against and the record's rendered summary was
	 * re-served verbatim (fail-open — a blocking finding is never hidden
	 * because its identity was unavailable). Subject is
	 * `inline-blocker:<display path>`, recorded ONCE per record and only while
	 * the project actually holds marks: the condition recurs on every turn end
	 * for the same record, so a counted row would grow without adding
	 * information, and with an empty store there is nothing the record failed
	 * to honor. Production pairs the two fields at the single writer
	 * (`runtime-tool-result.ts`); a row here names a producer that did not.
	 */
	| "inline-blocker-unstructured"
	/**
	 * `install-disabled`: #5231: an install govulncheck would have run was
	 * refused because `PI_LENS_DISABLE_TOOL_INSTALL=1` (`isToolInstallDisabled`).
	 * Subject is the tool id (`govulncheck`), recorded
	 * ONCE per tool per session (`recordDegradationOnce`): the entry point
	 * is reached per save, so a counted row would grow without adding
	 * information. The managed installer reports the same refusal through its
	 * own install-attempt record.
	 */
	| "install-disabled"
	/**
	 * `install-lock-lost-mid-install`: #3515: the install lock's generation was no longer owned when
	 * `installNpmTool` re-checked right before a second critical write (the
	 * ERESOLVE `--legacy-peer-deps` retry spawn) — a competing installer
	 * judged this hold stale and took over. The heartbeat that keeps the
	 * generation's mtime fresh for the whole hold is what USUALLY prevents
	 * this; this fires only on the tick it missed. Subject is the tool id,
	 * once per session (`recordDegradationOnce`) since the same install
	 * cannot lose the lock twice in one attempt.
	 */
	| "install-lock-lost-mid-install"
	| "install-retry-exhausted"
	/**
	 * `installer-path-candidate-unrunnable`: #3311: a command the resolution ladder found on PATH failed the registry
	 * entry's own check (`checkArgs`) with a verdict, so PATH was ignored for that
	 * tool and the rungs below it (including the managed install) were tried
	 * instead. The two shipped members: rustup's `rust-analyzer` proxy on a box
	 * with no `rust-analyzer` component installed, and a pipx-installed
	 * `cmake-language-server` whose venv resolved pygls 2. Subject is the tool id,
	 * recorded once per session — the condition is a property of the box, not of
	 * the call.
	 */
	| "installer-path-candidate-unrunnable"
	/**
	 * `installer-verification-inconclusive`: #2722: a managed-tool verification probe returned a NON-VERDICT — the
	 * #208 transport-required matcher was armed, never matched, and the kept
	 * output is a truncated prefix, so the probe could not decide whether the
	 * binary is a healthy stdio LSP server or a broken install. Subject is the
	 * binary path. Deliberately NOT `installer-verification-output-truncated`
	 * (which also fires on a probe that went on to VERIFY): a reader acting on
	 * this row is looking for an install kept without proof, not for a noisy
	 * one. The installer keeps such an installation rather than deleting it.
	 */
	| "installer-verification-inconclusive"
	/** `installer-verification-output-truncated`: A managed-tool verification probe exceeded its retained output bound. */
	| "installer-verification-output-truncated"
	/** `instance-registry-child-removal-deferred`: #6081: quit retains child evidence for whole-host exit removal. Counted
	 * per host; informational because the exit listener owns that cleanup. */
	| "instance-registry-child-removal-deferred"
	| "instance-registry-corrupt"
	/**
	 * `instance-registry-deregister-landed`: #3498: a removal queued by `deregisterInstance` (whole entry, at
	 * shutdown) or `deregisterInstanceRoot` (one root, #3587) took the
	 * registry lock and ran, whether or not there was still anything to
	 * remove. A queued removal with no landed record was lost (host exit, or
	 * the lock never came). Subject is this process's pid.
	 */
	| "instance-registry-deregister-landed"
	/**
	 * `instance-registry-deregister-queued`: #3498: the sync removal `deregisterInstance` attempts first (it runs off
	 * the tail, at shutdown) could not take the registry lock, so it was
	 * queued on the registry tail behind the holder. `deregisterInstanceRoot`
	 * no longer emits it: it has no sync attempt, only the lease-waiting
	 * lock on its tail slot (#3618). Subject is this process's pid.
	 */
	| "instance-registry-deregister-queued"
	/**
	 * `instance-registry-deregister-root-failed`: #4596 (#4563): a concurrent secondary's own root deregistration, queued at
	 * its shutdown, rejected. Before this row the call ended in
	 * `.catch(() => {})` (`index.ts`), so a root could stay registered in the
	 * process-wide registry with nothing to explain it: the next session that
	 * walks the registry reads a root no live session owns. Subject is the root
	 * the holder tried to release; counted, since each root is a separate leak.
	 */
	| "instance-registry-deregister-root-failed"
	/**
	 * `instance-registry-exit-settle-timeout`: #5745: a process about to exit
	 * explicitly waited for queued registry writes and gave up: the MCP worker
	 * has a 2 s bound; pi quit shares its hook deadline (#6081). The entry may outlive it.
	 */
	| "instance-registry-exit-settle-timeout"

	/**
	 * `instance-registry-identity-fallback`: #3071: a registration-record write fell back to the process cwd because
	 * the session's identity carried no `projectRoot` — `instance-registry.ts`
	 * still records the child, just without the caller-supplied root.
	 */
	| "instance-registry-identity-fallback"
	/**
	 * `instance-registry-lock-failed`: #3476: a registry-lock acquisition hit a filesystem error other than
	 * contention (e.g. EACCES on a root-owned `<registry>.locks/`); the write
	 * was skipped instead of throwing. Subject is the resolved lock target.
	 */
	| "instance-registry-lock-failed"
	/**
	 * `instance-registry-lock-legacy-held`: #3476: a registry-lock holder backed off because the pre-generation
	 * `<registry>.lock` file is held by a live writer from an older version.
	 * Subject is that lock file's resolved path.
	 */
	| "instance-registry-lock-legacy-held"
	/**
	 * `instance-registry-lock-own-hold`: A sync registry-lock acquisition returned without waiting because an
	 * async registry op of this process holds the lock: that holder cannot
	 * release while a sync wait blocks the event loop. The caller queues behind
	 * it (`instance-registry-deregister-queued`). Subject is the resolved lock
	 * target.
	 */
	| "instance-registry-lock-own-hold"
	/**
	 * `instance-registry-lock-stale-takeover`: #3476: a registry-lock acquisition took over a generation whose holder
	 * was dead or past the 5 s lease. Subject is the resolved lock target.
	 */
	| "instance-registry-lock-stale-takeover"
	/**
	 * `instance-registry-lock-timeout`: #3071: a registry-file lock acquisition exhausted its retry budget
	 * (`instance-registry-lock.ts`'s `recordLockTimeout`). Subject is the
	 * resolved lock target path.
	 */
	| "instance-registry-lock-timeout"
	/** `instance-registry-quit-removal-deferred`: #6081: the exit removal could not prove row ownership (`cause:
	 * identity`) or its write failed (`cause: write`, r3); it kept the row for the next session. Once per host; a
	 * degraded cleanup. */
	| "instance-registry-quit-removal-deferred"
	/**
	 * `instance-registry-registration-missing`: #3071: an LSP child was recorded before `registerInstance` had run for
	 * this process (or its entry was reaped) — `instance-registry.ts`
	 * synthesizes a minimal host entry so the child stays tracked. A
	 * `safeSpawnAsync` child's row is dropped instead (#5745 r5, subject
	 * `owned-child:<pid>`): a spawned command never creates its host's entry.
	 */
	| "instance-registry-registration-missing"
	/**
	 * `instance-registry-registration-superseded`: #3498: a registration made before `deregisterInstance` reached its
	 * intent or its write after it, and dropped itself. Subject is the
	 * normalized root it would have registered.
	 */
	| "instance-registry-registration-superseded"
	/**
	 * `io-bridge-mutate-dropped`: #3654: the File I/O Lifecycle Bridge dropped a `mutate` facet. The entry
	 * was malformed, out of scope, ignored, refused under `no-read-guard`, or
	 * failed its bookkeeping; a `delete` facet that fails its confirm gate (still
	 * present on disk) reports here too. Subject is `"${caller}:${reason}"` — the
	 * exact pair the synchronous `RecordResult` also returned, so a monitor can
	 * join this row to the caller's own drop count.
	 */
	| "io-bridge-mutate-dropped"
	/**
	 * `io-bridge-read-dropped`: #3654: the File I/O Lifecycle Bridge dropped a `read` facet, for the same
	 * reasons and with the same `"${caller}:${reason}"` subject as
	 * `io-bridge-mutate-dropped`. A v1 `read-bridge` zero-line read of a
	 * non-empty or unreadable file (#3652) reports here as
	 * `<consumer>:bookkeeping-error`; it was `read-bridge-zero-line-dropped`.
	 */
	| "io-bridge-read-dropped"
	/**
	 * `ipc-frame-overflow`: #3383: a newline-framed reader (`createWarmIpcLineReader`) discarded an
	 * unterminated line that had grown past `MAX_FRAMED_LINE_BYTES`. The peer is
	 * either broken or hostile: before this bound, one `buffer += chunk` per
	 * `data` event grew a single JS string with no ceiling — a 64 MiB
	 * newline-free reply measured +929 MiB of heap and ended only when the
	 * request's own timeout fired. Subject is the reader's label
	 * (`mcp-stdio`, `mcp-warm-server`, `warm-attach-server`,
	 * `warm-diagnostics-reply`, `warm-analyze-reply`) — a fixed set of five, so
	 * the ledger stays bounded however often a peer misframes. Counted: a peer
	 * that misframes once usually misframes every request, and the tally is what
	 * identifies it.
	 */
	| "ipc-frame-overflow"
	/**
	 * `kill-foreign-pid-refused`: #2042: a kill-by-raw-pid was REFUSED because `/proc/<pid>/status` showed
	 * the pid alive under a different parent — someone else's process. Subject
	 * is the call site (`safe-spawn-register`, `lsp-stop-posix-group`,
	 * `lsp-stop-windows-tree`), a fixed tiny set, so
	 * the ledger stays bounded however often the refusal fires; the pid and
	 * its real parent are in the reason. A pid that simply no longer exists is
	 * NOT recorded — that is the ordinary "child already exited" case and
	 * nothing is at risk.
	 */
	| "kill-foreign-pid-refused"
	/**
	 * `kill-ownership-unverifiable`: #3091 F4: this Linux host cannot read `/proc/self/status`, so
	 * kill-by-raw-pid ownership cannot be verified and falls back to the
	 * best-effort behaviour the non-Linux platforms get. Once per session
	 * (`recordDegradationOnce`); subject is the first call site that hit it.
	 * Without this row the fallback is indistinguishable from a healthy run.
	 */
	| "kill-ownership-unverifiable"
	/**
	 * `late-answer-unconfirmed`: #6417: tsserver did not confirm a late answer
	 * (timeout, refusal, or a newer send), so a recorded error stays. #6162: or a
	 * server answered none of the requests for a late answer, so the file stays
	 * unanswered until it changes. Once per file and server per session; subject
	 * is `<serverId>:<normalized path>`. #6603: or no tool answered that could
	 * still report a blocker its own tool dropped, so it was released; subject is
	 * `released:<normalized path>`, once per file per session.
	 */
	| "late-answer-unconfirmed"
	/**
	 * `late-auxiliary-recovery-failed`: #6230: the recovery notify send for an
	 * ambiguous version-less burst rejected. The pair is settled on its re-arm
	 * path and remaining pairs continue; counted with subject
	 * `late-auxiliary:<serverId>`.
	 */
	| "late-auxiliary-recovery-failed"
	/**
	 * `late-primary-pair-evicted`: #6094: the late-answer pair cap evicted a
	 * primary that still owed an answer, or held an untold finding, so it is not collected.
	 * Counted; subject is `late-primary:<serverId>`.
	 */
	| "late-primary-pair-evicted"
	/**
	 * `late-primary-probe-failed`: #6174 r14: the commit-gate absorb could not read a late primary pair's
	 * cached diagnostics (the probe rejected). The pair stays pending for turn
	 * end, so nothing is lost, but without this row a gate that could not read
	 * the server and a pair with no answer yet looked alike. Once per file per
	 * session (`recordDegradationOnce`); subject is `absorb:<display path>`.
	 */
	| "late-primary-probe-failed"
	/**
	 * `legacy-data-dir-ignored`: #6568: the project's own `.pi-lens` folder
	 * holds data from an earlier version, which is no longer read. Recorded
	 * once per project, with the one notice the user gets.
	 */
	| "legacy-data-dir-ignored"
	| "lens-diagnostics-analysis-root-rejected"
	/** `log-sink-option-conflict`: Cross-graph rotation options disagreed; the first writer retained ownership. */
	| "log-sink-option-conflict"
	/**
	 * `log-sink-rotate-failed`: A rotation that `ndjson-logger.ts` attempted and could NOT complete
	 * (#2505 review F2) — an unwritable backup path, or the Windows sharing
	 * violation another process holding the file open produces. This is the
	 * one that matters: the sink cannot bound itself, so the file keeps
	 * growing past `maxBytes` until something outside the writer moves it.
	 * Its sibling above is informational; this one renders as a warning.
	 * Same read-time pull, same cycle reason.
	 */
	| "log-sink-rotate-failed"
	/**
	 * `log-sink-rotated`: `ndjson-logger.ts` rotated a shared file-sink at its configured
	 * `maxBytes` bound mid-session (#2505) — the write path itself caught the
	 * crossing, not the once-per-process `runLogCleanup` session-start sweep
	 * (which a long-lived process, e.g. the warm MCP server, may never run
	 * again). Subject is the sink's absolute path, count is the number of
	 * rotations this session. Same "pulled at READ time" shape as
	 * `log-sink-write-failure` above and for the same reason:
	 * `degradation-ledger.ts` already imports `ndjson-logger.ts`
	 * (`getSinkWriteFailures`), so a reverse import to call
	 * `recordDegradation`/`recordDegradationOnce` directly from there would
	 * close a cycle — see `NdjsonWriterState.rotationCount`'s doc comment.
	 */
	| "log-sink-rotated"
	/**
	 * `log-sink-truncate-refused`: A test process called `truncate()` (behind `clearLatencyLog`) on a log
	 * under the real `~/.pi-lens` and was refused (#3721). Folded in at READ time
	 * like the other `log-sink-*` kinds: writing it through the sink would be a
	 * write into the real log from the very process the refusal guards against.
	 * One row per sink; `count` is the refused calls.
	 */
	| "log-sink-truncate-refused"
	/**
	 * `log-sink-write-failure`: `ndjson-logger.ts`'s shared file-sink lost a write even after its one
	 * reopen-and-retry (#1970) — the pi-analyze #15 shape, catching the
	 * `ERR_STREAM_DESTROYED` writes that were vanishing silently after a sink
	 * died mid-session. Subject is the sink's absolute path, so a specific
	 * dying log (latency.log vs tree-sitter.log vs extension.log, …) is
	 * diagnosable instead of one anonymous "logging broke" signal. This kind
	 * is never written via `recordDegradation`/`recordDegradationOnce`/
	 * `incrementDegradationCount` like every other kind above: it is folded
	 * into `getDegradationSummary()` at READ time from
	 * `ndjson-logger.ts`'s own in-memory tally, deliberately bypassing this
	 * module's usual durable-row emission (`logDurableDegradation`, which
	 * writes through `logLatency`/latency.log). Recording a lost write by
	 * writing ANOTHER line through the very sink that just lost a write is
	 * the recursion this design avoids — see `ndjson-logger.ts`'s
	 * `writeFailures` doc comment.
	 */
	| "log-sink-write-failure"
	| "lsp-adopted-root-evicted"
	/**
	 * `lsp-auxiliary-empty-after-finding`: #4786: an auxiliary's unversioned EMPTY publication refused because the
	 * path's stored or pending finding came from the same phase: one rules
	 * generation (`semgrep/rulesRefreshed` count) and one client send. Opengrep's
	 * open-documents scan publishes `[]` for every file it ever scanned and did
	 * not target, which read as a clean file. Subject
	 * `<serverId>:empty-after-finding:<file>:<phase>`.
	 */
	| "lsp-auxiliary-empty-after-finding"
	| "lsp-breaker"
	| "lsp-capability-skip"
	/**
	 * `lsp-client-root-look-capped`: #4532: one bash `tool_result` found more live primary client roots outside
	 * the session root than `CLIENT_ROOT_LOOK_CAP`, so the install look only ran
	 * at the first few (clients/runtime-tool-result.ts). An install in the rest
	 * reaches no server until a tool call names a file under that root. Subject is
	 * `cap`; once per session, because the population is the process's, not one
	 * command's.
	 */
	| "lsp-client-root-look-capped"
	/**
	 * `lsp-client-root-look-failed`: #4532: the install look at a live client root threw, so nothing is known
	 * about that root's install and the absence of a publish is not evidence of
	 * none. Subject is the root; once per root per session.
	 */
	| "lsp-client-root-look-failed"
	/**
	 * `lsp-client-skipped-broken`: A per-file touch skipped a language server because that server is in the
	 * breaker cooldown or is latched permanently broken (#1743). During an
	 * outage this fires once per file per touch, so the count here is the exact
	 * total and only the FIRST skip per (server, file) also writes an
	 * `lsp_client_skipped_broken` latency.log record.
	 */
	| "lsp-client-skipped-broken"
	/**
	 * `lsp-client-skipped-unavailable-command`: A per-file touch skipped a language server because its direct spawn
	 * command is temporarily marked unavailable (#1743). Same shape and same
	 * bounding as `lsp-client-skipped-broken`, but keyed on the command, since
	 * that is what the availability latch is about.
	 */
	| "lsp-client-skipped-unavailable-command"
	/**
	 * `lsp-covers-unvalidated`: #3968: a `lsp.servers.<id>.covers` claim was accepted WITHOUT runner-id
	 * validation, because no runner registry had populated this process yet
	 * (the first session's `loadLSPConfig` races the fire-and-forget dispatch
	 * warm-up — the fail-open arm `clients/dispatch/known-runner-ids.ts`
	 * names). Not an acceptance of unknown data without note: the claim is
	 * recorded as unvalidated, the next session's load validates it, and the
	 * record names exactly which claim it was. Subject `<file>\0<covers
	 * pointer>`; once per session.
	 */
	| "lsp-covers-unvalidated"
	/**
	 * `lsp-created-import-scan-incomplete`: #4346: a diagnostics call resolved the imports of only the first
	 * `CREATED_IMPORT_SCAN_MAX_FILES` finding-bearing files, so a module the
	 * rest import, created outside pi-lens, may not reach a server that caches
	 * a failed lookup. Subject is `capped`. Once per session.
	 */
	| "lsp-created-import-scan-incomplete"
	/**
	 * `lsp-declaration-look-capped`: Two emitters, both in clients/out-of-band-changes.ts.
	 *
	 * #4476, the cap: the walk of a root's declaration files passed its
	 * directory or file cap, so a declaration file created, edited or deleted
	 * outside pi-lens under that root reaches no language server and refuses no
	 * diagnostics-cache entry. Subject is the root. Once per root.
	 *
	 * #4905, the home ceiling: the root is the home folder or above it
	 * (compared by real path), so the declaration walk is skipped and a
	 * declaration file changed outside pi-lens under it is not looked for. The
	 * install stamp is still read and compared, so an install still publishes.
	 * Subject is `home-root`. Once per session.
	 */
	| "lsp-declaration-look-capped"
	/**
	 * `lsp-declaration-walk-unreadable`: #4596: the walk of a root's declaration files could not LIST a directory
	 * under it, so the walk's map is incomplete. Before this record the walk
	 * skipped the failed directory silently (`catch { continue; }`), the diff
	 * read every declaration file under it as deleted, and
	 * `lsp_out_of_band_change` published `deleted: 1` for a file that still
	 * existed (clients/out-of-band-changes.ts). Subject is the root; counted,
	 * because each unreadable subtree is a different blind spot. Metadata names
	 * the directory count, the first directory, and how many previous
	 * fingerprints were kept so no consumer is told the file went away.
	 */
	| "lsp-declaration-walk-unreadable"
	/** `lsp-deleted-document-close-failed`: #6538: the `didClose` of a deleted file failed, so the server may keep its old text. */
	| "lsp-deleted-document-close-failed"
	/** `lsp-diagnostics-compatibility`: A retired LSP diagnostics call was redirected to lens_diagnostics. */
	| "lsp-diagnostics-compatibility"
	| "lsp-diagnostics-file-too-large"
	/**
	 * `lsp-diagnostics-paths-cap`: #3965: a `paths` request's directory expansion reached the shared
	 * `MAX_FILES` bound, so later entries were not checked. Subject is the
	 * workspace cwd; `recordDegradationOnce` keeps one row per workspace per
	 * session, and the rendered result carries the same `(capped at N)`
	 * disclosure so a caller never reads a truncated scan as a full answer.
	 */
	| "lsp-diagnostics-paths-cap"
	| "lsp-diagnostics-timeout"
	| "lsp-diagnostics-unsupported"
	/**
	 * `lsp-did-save-recovery-exhausted`: #4532 gap 9 round 6 F4 (shape 31): the bounded recovery of a standalone
	 * `didSave` is spent — the save a debounced saved touch owed, the failure,
	 * and its ONE retry all resolved without a save leaving the process. The
	 * next saved touch of those bytes owes one again (the mark is withdrawn),
	 * but nothing else would tell the server before then, so a reader chasing a
	 * save-triggered server's silence needs this row. Subject is the server id
	 * (one row per server per session, like `lsp-did-save-text-omitted`), with
	 * the file in `metadata`; the failed ATTEMPT is
	 * `lsp-did-save-send-failed` in `clients/lsp/client.ts`.
	 */
	| "lsp-did-save-recovery-exhausted"
	/**
	 * `lsp-did-save-send-failed`: #4532 gap 9 round 6 F4: one `textDocument/didSave` notification did not
	 * leave the process (a stream error, or a write that resolved false).
	 * `lsp_touch_file` is written before the save finishes, so without this row
	 * "the save was queued" and "the save never landed" read the same. Subject
	 * is the server id and the file rides `metadata`, one row per server per
	 * session: a save-triggered project can fail one save per edit, and a
	 * per-save row would be one row per edit.
	 */
	| "lsp-did-save-send-failed"
	/**
	 * `lsp-did-save-text-omitted`: #3405: a `textDocument/didSave` was sent WITHOUT its `text` to a server
	 * that negotiated `includeText: true`, because the document exceeded the
	 * shared `exceedsLspSyncLimits` bound. The save itself still went out (the
	 * server already received these exact bytes in the didOpen/didChange it
	 * follows), so this is a dropped redundancy, not a dropped notification.
	 * Subject is the server id and `recordDegradationOnce` keeps it at one row
	 * per server per session — never one per edit, which is what a per-save
	 * record on a large file would be.
	 */
	| "lsp-did-save-text-omitted"
	/**
	 * `lsp-document-drift`: #3071: a live client's `onDrift` observer fired for a real resync or a
	 * pacing-deferred heal (never for `unchanged`/`vanished`/`unheld`
	 * bookkeeping) — `clients/lsp/index.ts`. Subject is the file path, and
	 * `incrementDegradationCount` keeps one bounded entry per file.
	 */
	| "lsp-document-drift"
	/** `lsp-document-send-order`: A didChange content mirror was recorded behind a newer document version. */
	| "lsp-document-send-order"
	/**
	 * `lsp-edit-stale-content`: #3541: an LSP workspace edit computed from a read of a file met other
	 * bytes on disk when its turn in pi's mutation queue came (an agent edit
	 * landed in between), so it was refused before any write rather than
	 * applied at stale positions. Subject is the file path;
	 * `incrementDegradationCount` keeps one bounded entry per file.
	 */
	| "lsp-edit-stale-content"
	/**
	 * `lsp-empty-classification-failed`: #5258: the silent-on-clean classification of an empty (or
	 * severity-filtered) `lsp_diagnostics` answer could not run (a rejected
	 * capability read or a throwing registry), so the file reads unconfirmed
	 * instead of "confirmed clean". Subject is the file path;
	 * `recordDegradationOnce` keeps it at one row per file per session.
	 */
	| "lsp-empty-classification-failed"
	/**
	 * `lsp-empty-publish-not-analyzed`: #6050: a check ended at its budget with an empty publish the
	 * server never confirmed (no `emptyUntilAnalyzed` notification for that
	 * version), so the file reads unconfirmed, not clean. Subject is the server
	 * id, the first such file rides `metadata`; `recordDegradationOnce` keeps one
	 * row per server per session.
	 */
	| "lsp-empty-publish-not-analyzed"
	/**
	 * `lsp-empty-publish-unattributed`: #6230: a check ended at its budget with an empty
	 * version-less publish that landed while an earlier send of other bytes
	 * was still owed (PUBLISH_VERSION), so it may answer that send and the
	 * file reads unconfirmed, not clean. Subject is the server id, the first
	 * such file rides `metadata`; `recordDegradationOnce` keeps one row per
	 * server per session.
	 */
	| "lsp-empty-publish-unattributed"
	/**
	 * `lsp-environment-gap-demoted`: #4532: a TypeScript diagnostic was demoted from blocking to warning
	 * because the file's root resolves no `node_modules`, so its ambient
	 * declarations (`node:*` module types, the `NodeJS` namespace, `node`'s
	 * globals) are absent. `clients/lsp/environment-gap.ts` produces it; the
	 * subject is the admitted TypeScript code (`2307`, `2503`, `2304`), which is
	 * also the admission key, so the count carries repeats and the ledger holds
	 * at most three subjects per session. A refusal never records here.
	 */
	| "lsp-environment-gap-demoted"
	/**
	 * `lsp-file-birth-unknown`: #4320: this process cannot tell when a path was born (the filesystem
	 * reports no birth time, or Node reports ctime as it without statx), so a
	 * file created while a language server runs is announced as Changed.
	 * Subject is the cause: `no-birth-time` or `ctime-alias`. Once per cause.
	 */
	| "lsp-file-birth-unknown"
	/**
	 * `lsp-idle-eviction`: An idle LSP client was released by the shared idle-eviction timer (a
	 * server whose registry `idleEviction` is not `resident`, #5700); it respawns on the
	 * next request. Subject is the client key.
	 */
	| "lsp-idle-eviction"
	/**
	 * `lsp-idle-eviction-declined`: #3952: `scheduleIdleEviction` was asked to arm a client and DECLINED,
	 * because the server object the service holds declares
	 * `idleEviction: "resident"` (#5700) and the client is not an adopted-root one.
	 * The pair this row separates is `resident-by-declaration` (a policy answer:
	 * `resident` servers are meant to stay) from
	 * `not-evicted` (a measurement whose arm never reached the policy), and
	 * before it both read as "the timer did not fire". Subject is the server id,
	 * recorded ONCE per server per session: the declaration is the same every
	 * time, so one row answers for every touch of that server.
	 */
	| "lsp-idle-eviction-declined"
	/**
	 * `lsp-idle-reset-failed`: #5700: the MCP host's session idle reset threw
	 * while releasing the language-server fleet, so the servers stay up until the
	 * next tool call re-arms it. Subject is `mcp-host`, ONCE per session.
	 */
	| "lsp-idle-reset-failed"
	/**
	 * `lsp-implicit-scope-unknown`: #4596: an implicit-scope question could not be answered — a JS/TS file
	 * that cannot be read or parsed, a Go package directory that cannot be
	 * listed, a Go package's mtime, or a Go peer's header
	 * (clients/lsp/implicit-scope.ts). The verdict is still conservative
	 * (`"unknown"` feeds the global scope, so the diagnostics cache refuses
	 * rather than serves); before this row the decision left no trace at all,
	 * so a wrong refusal could not be explained. Subject is the cause, so the
	 * retained population stays bounded, and the reason and metadata name the
	 * file. Counted: each unresolved file is a separate decision.
	 */
	| "lsp-implicit-scope-unknown"
	/**
	 * `lsp-late-primary-open`: #6644: opening the pending late-primary files when
	 * their server published failed to read a file or open the document, so the
	 * owed first answer was not requested. Subject is `<serverId>:<filePath>`.
	 */
	| "lsp-late-primary-open"
	/*
	 * `lsp-liveness-probe-failed`: A liveness probe (`clientPingLiveness`,
	 * `clients/lsp/client.ts`) did not answer at all — it threw. The caller's
	 * verdict is the same as a probe that answered `false`, but the two are
	 * different facts and the verdict alone cannot separate them: one says the
	 * server is wedged, the other says the check never ran. Recorded by the
	 * silent-clean confirm gates in `clients/lsp/index.ts`, with the `serverId`
	 * and the probe's own message, so a broken probe is visible instead of
	 * silently downgrading every clean touch to inconclusive.
	 */
	| "lsp-liveness-probe-failed"
	/**
	 * `lsp-liveness-probe-unsupported`: A liveness probe (`clientPingLiveness`, `clients/lsp/client.ts`) found no
	 * request method the server advertises that it could safely probe with, so
	 * it reported liveness from process and connection state alone (#1969).
	 *
	 * This matters because the probe exists precisely to catch what those two
	 * checks miss: a server still running, connection still open, that will
	 * never reply again. For a server in this state the probe is weaker than it
	 * looks, and that must be visible rather than assumed. Subject is the
	 * `serverId`, so the ledger names which servers are trusted on the weaker
	 * check.
	 */
	| "lsp-liveness-probe-unsupported"
	/**
	 * `lsp-missing-module-names-capped`: #5835: a path's publication reported more
	 * module-not-found names than the client keeps per path
	 * (`MISSING_MODULE_NAMES_MAX` names within `MISSING_MODULE_NAMES_CHARS_MAX`
	 * characters), so the rest are untracked: a created module with one of those
	 * names does not trigger the classic TypeScript server's project reload.
	 * Subject is the server id, ONCE per server per session.
	 */
	| "lsp-missing-module-names-capped"
	/**
	 * `lsp-mutation-bridge-unmounted`: A server-initiated `workspace/applyEdit` fell back to the mutation
	 * bridge (`clients/lsp-mutation.ts`, #2450) because its `LspMutationContext`
	 * carried no `runtime`/`cacheManager`, and no bridge is mounted in this
	 * process (`registerMutationBridge` only runs inside pi's own in-process
	 * extension activation — the standalone MCP server, `mcp/server.ts`,
	 * never calls it). The write still lands on disk; only its bookkeeping
	 * (read-guard stamp, turn-state entry, change-log receipt) is lost.
	 * Subject is the soliciting tool name.
	 */
	| "lsp-mutation-bridge-unmounted"
	/**
	 * `lsp-nav-late-answer`: The abandoned request behind an `lsp-nav-request-timeout` settled anyway
	 * after the caller gave up (#1716) — the nav-request sibling of
	 * `lsp-pull-late-answer`. Nav answers are read-once (no persistent cache
	 * to poison), but the count still tells a dogfood session whether a
	 * "hung" server is truly hung or just answering late.
	 */
	| "lsp-nav-late-answer"
	/**
	 * `lsp-nav-request-timeout`: `navRequest`'s (`clients/lsp/client.ts`) per-request sender bound
	 * abandoned a hover/definition/references/etc. request (#1716). Every
	 * timeout is counted here; only the FIRST occurrence per (method, file)
	 * this session also writes a detailed `lsp_nav_request_timeout`
	 * latency.log record — navRequest is the highest-volume LSP call site, so
	 * a stuck server storming timeouts must not storm log writes too.
	 */
	| "lsp-nav-request-timeout"
	| "lsp-notify-inflight-stall"
	/** `lsp-notify-stall-cpu-busy`: A busy notify-stall discriminator was deferred; detail is rising-edge bounded. */
	| "lsp-notify-stall-cpu-busy"
	/**
	 * `lsp-open-document-cap`: #5700: a client held more documents open than the
	 * registry's cap (`getLspOpenDocumentCap`) and closed its least recently sent
	 * ones with `didClose`. A closed document's last findings stay in the
	 * client's cache, marked `closed`, and a later touch opens it again. Subject
	 * is the server id, ONCE per server per session: the cap is the same every
	 * time, so one row answers for every close. A close whose send failed is
	 * counted under the subject `<server id>:close-failed` (the document stays
	 * open; the next open past the cap retries it).
	 */
	| "lsp-open-document-cap"
	/** `lsp-open-document-cap-close-failed`: #5737: a cap eviction's `didClose` failed, leaving the document open. */
	| "lsp-open-document-cap-close-failed"
	/**
	 * `lsp-outside-root-look-capped`: #6637: the outside-folder walk passed the
	 * shared vendored/outside 5,000-file or 1,024-directory budget. Project
	 * files its server serves read unconfirmed, not clean. Subject is the
	 * folder's identity; once per folder per session.
	 */
	| "lsp-outside-root-look-capped"
	/**
	 * `lsp-outside-root-look-skipped`: #6637: an outside dependency folder a
	 * live server's watcher registration named was never checked by rule
	 * (parent of project, home or above, root, temp/data folder, network path,
	 * node_modules or toolchain folder name, untrusted project, or unresolvable) or
	 * could not be checked (malformed baseUri, past the per-client cap, or an
	 * incomplete read). A folder that could not be checked leaves the project
	 * files its server serves unconfirmed, not clean; a never-checked folder
	 * leaves the project's answers as they are and a change under it is not
	 * noticed. Subject is the folder's identity; once per folder per session.
	 */
	| "lsp-outside-root-look-skipped"
	/**
	 * `lsp-position-content-missing`: #6233: a position-encoding conversion had
	 * no sent-content snapshot for the answered version (or a related/hover
	 * document), so the result keeps the raw server offsets instead of
	 * converting. Subject is the file. Once per file.
	 */
	| "lsp-position-content-missing"
	/**
	 * `lsp-private-root`: #6506: the private workspace folder of a server that
	 * keeps text by path could not be made, written, cleaned or trusted, or a
	 * scan passed its deadline, or a file lies outside the server's root. The
	 * affected versions read unanswered, never clean. Subject `<serverId>:<what>`, once per session.
	 */
	| "lsp-private-root"
	/**
	 * `lsp-probe-finding-policy`: #3071: `tools/lsp-diagnostics.ts`'s probe-disposition filter threw while
	 * applying policy to a batch of findings; the batch is returned unfiltered
	 * (nothing suppressed) rather than dropped. Subject is the cwd.
	 */
	| "lsp-probe-finding-policy"
	/**
	 * `lsp-project-refresh-retries-exhausted`: #5835: a created module's classic
	 * TypeScript `reloadProjects` request failed twice (initial attempt plus one
	 * retry) on a live client, so the creation's retry budget is spent and no
	 * further reload will be sent for it. Subject is the created file's
	 * normalized path, ONCE per file path per session (`recordDegradationOnce`
	 * keys on kind and subject).
	 */
	| "lsp-project-refresh-retries-exhausted"
	/**
	 * `lsp-project-stamp-unknown`: #6547: the disk stamp of a project could not
	 * be read (over its file cap, an unreadable folder, or the home folder), so
	 * no stored diagnostics are replayed for it and each full check asks its
	 * servers again. Subject is the walked root, once per session.
	 */
	| "lsp-project-stamp-unknown"
	/**
	 * `lsp-pull-diagnostic-timeout`: A `textDocument/diagnostic` pull's per-request
	 * `withDeadline` abandoned a GENUINELY dispatched request (#1771). Every
	 * pull timeout emits a detailed `lsp_pull_diagnostic_timeout` latency.log
	 * record already, but until now that record counted nothing in the
	 * ledger — the bounded-telemetry rule (`clients/bounded-telemetry.ts`)
	 * says a failure path omits `ledgerKind` only when it is not a
	 * degradation, and an abandoned pull is one. Subject carries server and
	 * file so a storming server is visible in aggregate, not just per-event.
	 */
	| "lsp-pull-diagnostic-timeout"
	/**
	 * `lsp-pull-failed`: A `textDocument/diagnostic` pull failed: a
	 * timeout, an error reply, an empty reply, or a refusal (-32601, method not
	 * found) (#6014). A refused document pull also makes the server push-only
	 * for the session. One `lsp_pull_failed` record per server and method per
	 * session; the count is every failure.
	 */
	| "lsp-pull-failed"
	/**
	 * `lsp-pull-late-answer`: A `textDocument/diagnostic` pull's per-request
	 * `withDeadline` abandoned the request, and the request later settled anyway
	 * (#1713). The answer arrived too late to serve the caller that timed out,
	 * so it is discarded — this kind is the only trace that it ever landed.
	 * #6162: a document pull left open stores its reply; this kind then counts
	 * only one that is outdated, not yet believable, or cancelled by trait.
	 */
	| "lsp-pull-late-answer"
	/**
	 * `lsp-pull-late-answer-stored`: a `textDocument/diagnostic` reply passed its
	 * time limit and was stored (#6162); subject is the server id and pull source
	 * key.
	 */
	| "lsp-pull-late-answer-stored"
	/**
	 * `lsp-pull-late-rejection`: The abandoned request behind an `lsp-pull-late-answer` timeout REJECTED
	 * instead of answering (#1774) — e.g. a permanent server error such as
	 * `RequestFailed` (-32803) surfacing after the caller gave up.
	 * `ContentModified` (-32801) does NOT reach here: `safeSendRequest`
	 * retries it once internally and resolves `undefined` rather than
	 * rejecting. Without this kind, "timeout then silence" and "timeout then
	 * rejection" both read as the same nothing in latency.log, which is
	 * exactly the discrimination #1549's requests-die-or-arrive-late verdict
	 * needs. The rejection handler still swallows the error; this only
	 * observes it.
	 */
	| "lsp-pull-late-rejection"
	/**
	 * `lsp-pull-skipped-budget-exhausted`: A `textDocument/diagnostic` pull was SKIPPED
	 * outright because the caller's budget was already exhausted (#1773,
	 * review round). Not dispatched, so it is not an LSP-side degradation the
	 * way `lsp-pull-diagnostic-timeout` is — the server never saw the
	 * request — but a caller that repeatedly hands out exhausted budgets to
	 * this call site is itself a shape worth seeing in aggregate (e.g. a
	 * sweep whose own upstream deadline math is too tight). Subject carries
	 * server and file for the same reason every other pull kind does.
	 */
	| "lsp-pull-skipped-budget-exhausted"
	/**
	 * `lsp-pull-skipped-request-open`: a diagnostic pull was not sent because
	 * the server still held an abandoned one for the same content, or two for
	 * any content (#1889, #6627). The caller got no answer and did not wait.
	 */
	| "lsp-pull-skipped-request-open"
	| "lsp-pull-unconfirmed"
	/**
	 * `lsp-readonly-command-released`: #4801: a read-only command (`runReadOnlyServerCommand`, reached from the
	 * warm-attach membership probe and the didOpen project-identity probe) hit
	 * `PROBE_COMMAND_TIMEOUT_MS` and gave up on the answer for good, so its
	 * request was cancelled on the wire and released locally instead of being
	 * left pending. Subject is the server id and `recordDegradationOnce` keeps
	 * it at one row per server per session — never one per probe, which on a
	 * wedged server would be one row per attach.
	 *
	 * This is deliberately NOT `warm-attach-membership-probe-abandoned`: that
	 * one fires when the CALLER's remaining budget abandons the wait
	 * (`clients/warm-attach.ts`'s `withDeadline`), not when the request's own
	 * ceiling wins, so before this row a release left no record anywhere. The
	 * row marks a release that happened; a regression that stopped releasing
	 * never reaches it, so the wire test of the ceiling pins that case.
	 */
	| "lsp-readonly-command-released"
	/** `lsp-registry-decision`: A config registry decision dropped or admitted executable project data. */
	| "lsp-registry-decision"
	/** `lsp-root-declined`: A host-created pi-agent staging root was declined as an LSP root. */
	| "lsp-root-declined"
	/**
	 * `lsp-root-replaced`: #6529: the project folder a language server was started
	 * in was deleted and made again at the same path, so the server was restarted.
	 * Subject is the client key. Counted: one count per replacement.
	 */
	| "lsp-root-replaced"
	/**
	 * `lsp-scan-failure-unattributed`: #6041: opengrep reported a scan that will
	 * never publish (`telemetry/event` "Error resolving reply" from
	 * `Scan_helpers.scan_file`) while no path, or more than one, owed an answer,
	 * so the client counted it for none. The path that lost the scan keeps one
	 * owed send until a quiet gap longer than the late-auxiliary re-arm TTL.
	 * Subject: the server id; counted per report.
	 */
	| "lsp-scan-failure-unattributed"
	| "lsp-scanner-coverage-gap"
	/**
	 * `lsp-server-config-load-failed`: #4764: a server reported over `window/showMessage` that its own config or
	 * rules could not be loaded (opengrep offline with `--config auto`: "Fatal
	 * error: Failed to download config from https://semgrep.dev/c/p/default").
	 * Subject `<serverId>:message:<digest>` is recorded ONCE per distinct message
	 * per session (`lsp_server_message`), and `<serverId>:dropped:<file>` counts
	 * each empty publication that was refused as evidence or retracted because of
	 * it. Without this kind, a scanner that never evaluated a byte of the project
	 * left no record at all while its empty publishes read as clean scans.
	 */
	| "lsp-server-config-load-failed"
	/**
	 * `lsp-server-loading-gated`: #5487: a diagnostics pull was held to the readiness the server announced
	 * (`experimental/serverStatus`, rust-analyzer): its empty answer came while
	 * the server was still loading, so it was retracted and asked again after
	 * quiescence instead of reading as a clean file. Subject is the server id;
	 * one `lsp_server_loading_gated` record per server per session, every
	 * occurrence counted here.
	 */
	| "lsp-server-loading-gated"
	/**
	 * `lsp-server-message`: #4764: any other `window/showMessage` text, recorded once per distinct
	 * message per session (`lsp_server_message`). Subject
	 * `<serverId>:message:<digest>`, reason the message itself (truncated at the
	 * ledger field bound). The per-client distinct-text cap
	 * (`MAX_TRACKED_SERVER_MESSAGES`) keeps a narrating server from flooding the
	 * sink; past it one `<serverId>:showMessage-cap` counter grows instead.
	 */
	| "lsp-server-message"
	/**
	 * `lsp-server-uncontained`: #5694: a Windows `.cmd` language-server shim
	 * that `resolveNpmCmdShim` (clients/lsp/launch.ts) could not run directly
	 * (not an npm cmd-shim template, a missing script, no Node `.exe`), so the
	 * server runs behind cmd.exe and outlives a pi that is killed. Once per
	 * shim path (the subject) per session; the reason names why.
	 */
	| "lsp-server-uncontained"
	/**
	 * `lsp-server-unexpected-close`: A language-server child process CLOSED without pi-lens having asked it to
	 * (#1969). `clientShutdown()` sets `state.shutdownRequested`, so evictions
	 * and ordinary teardown never reach this kind — only a mid-session death.
	 *
	 * The record exists because the fallout of such a death is highly visible
	 * (`lsp_client_skipped_broken` cooldowns, `lsp-scanner-coverage-gap`) while
	 * the CAUSE was not: an ast-grep child exited with `code=1` and EMPTY
	 * stderr 14 times in one day and left no cause record anywhere. Subject is
	 * the `serverId`, so the ledger answers WHICH server keeps dying; the
	 * reason carries the exit code, the signal, and whether stderr carried
	 * anything, which is the discrimination between "the server told us why"
	 * and "it went dark".
	 *
	 * Written on the process `close` event rather than `exit`: `close` fires
	 * only after the child's stdio streams have drained, so "stderr was empty"
	 * is a fact about the server rather than a race with the pipe.
	 */
	| "lsp-server-unexpected-close"
	/**
	 * `lsp-session-root-evicted`: #2518: the session-root registry hit its cap and dropped a root this
	 * process was serving, together with that root's loaded LSP config — so the
	 * operator's `lsp.disabledServers` denial for it stops applying until the
	 * next session start or tool call NAMING that root loads it again
	 * (`shouldInitializeSessionRoot` guarantees those two entry points do,
	 * which is why this is a degradation and not a fault; the readers of the
	 * denial trigger no load). Subject is the cap itself, so a process cycling
	 * through hundreds of roots keys ONE tally rather than one per dropped root
	 * — and it is a TALLY (`incrementDegradationCount`), because the number of
	 * roots this process has had to drop is exactly what an operator tunes the
	 * cap against. The reason names the first root dropped.
	 */
	| "lsp-session-root-evicted"
	/**
	 * `lsp-sibling-announcement`: A sibling LSP notification failed while touching a file, or a client's
	 * detached `workspace/didCreateFiles` announcement threw (#4787).
	 */
	| "lsp-sibling-announcement"
	/**
	 * `lsp-silence-refused`: #6055 r2: a still-outstanding primary's silence did
	 * not read clean, and `judgeSilence` (`clients/lsp/wait-policy/classification.ts`)
	 * names the check that refused it: `tier`, `held`, `unwithdrawn`, `liveness`
	 * or `probeable`. The touch reads unconfirmed either way; this says why.
	 * Subject is `<serverId>:<check>`, so the population is bounded by servers
	 * times five checks. Counted: each refusal is a touch that paid for it.
	 */
	| "lsp-silence-refused"
	/**
	 * `lsp-slow-start`: #6638: a language-server start exhausted its initialize
	 * budget. The client stays retryable after a growing, capped pause and is
	 * never latched off for a slow start. Subject is the server/root client key;
	 * recorded once per key per session, not once per try.
	 */
	| "lsp-slow-start"
	/**
	 * `lsp-source-look-capped`: #4535: the look for source files another
	 * program changed passed its directory or file cap under a root whose server
	 * watches them, or one diagnostics call covered more live server roots than
	 * it looks at (subject `roots`). A change there may reach no server, so the
	 * files read unconfirmed. Once per root.
	 */
	| "lsp-source-look-capped"
	/**
	 * `lsp-stale-launch-kill-failed`: #5985 F4: a launch the service retired
	 * mid-spawn could not load its shutdown ladder (`staleLaunch` in
	 * clients/lsp/server-launch.ts). Its leader is SIGKILLed through its own
	 * handle and its group is left to the host-exit kill. Once per server id.
	 */
	| "lsp-stale-launch-kill-failed"
	/**
	 * `lsp-tsconfig-extends-unloaded`: #6865: a file had TypeScript errors while
	 * a config in its `extends` chain did not load. Subject is the governing
	 * tsconfig; one row per config per session.
	 */
	| "lsp-tsconfig-extends-unloaded"
	/**
	 * `lsp-tsserver-reply-unreadable`: #6581: a server that advertises
	 * `typescript.tsserverRequest` replied `null`, as vtsls does, so its
	 * publications decide as for a server that cannot be asked.
	 */
	| "lsp-tsserver-reply-unreadable"
	/**
	 * `lsp-unheld-dependency-unreadable`: #4532 gap 13: a module a diagnostics call's target imports, open in no
	 * server, could not be read to compare its bytes with the ones last seen
	 * (clients/lsp/index.ts `unheldBytesMoved`). Its stat alone is compared, so
	 * a rewrite of the same bytes is sent as a change. Subject is the path.
	 * Once per path per session.
	 */
	| "lsp-unheld-dependency-unreadable"
	/**
	 * `lsp-unsent-clear-held`: #6524: a server that clears files nobody sent
	 * (a declared deviation, groovy) published an empty version-less set no send
	 * of the file explains. It was not taken as clean; the file's next check
	 * sends it again. Subject is the server id; counted per publish.
	 */
	| "lsp-unsent-clear-held"
	/**
	 * `lsp-vendored-look-capped`: #6637: the vendored-source walk of a root
	 * passed its own file or directory budget, so the vendored part is left
	 * out whole and its files read unconfirmed; the project's own walk, events
	 * and confirmed answer are kept. Subject is the root; once per root.
	 */
	| "lsp-vendored-look-capped"
	/**
	 * `lsp-warm-client-missing`: A warm-only client lookup (`getWarmClientForFile`) found no live client
	 * for a file that HAS a language server with a resolvable root (#1934).
	 * Subject is the candidate `serverId:root` set, so the ledger still answers
	 * which server and root the pool is cold for after the detailed records
	 * stop. Not every miss is a fault — the first touch of a project is always
	 * one — but the COUNT is the pool-miss signal that `lsp_client_selected`
	 * cannot carry, since the warm-only callers never reach selection.
	 */
	| "lsp-warm-client-missing"
	/**
	 * `lsp-watch-pattern-unreadable`: #5961: a server registered a
	 * `workspace/didChangeWatchedFiles` watcher whose pattern the client cannot
	 * read, so the watcher counts as covering every file. Subject is the server
	 * id, once per server per session (`recordDegradationOnce`).
	 */
	| "lsp-watch-pattern-unreadable"
	/**
	 * `lsp-watched-echo-held`: #5131: an empty version-less `publishDiagnostics` followed the client's own
	 * first-open `workspace/didChangeWatchedFiles` for a document the server had
	 * already reported on, and was held: the server recompiled from disk on the
	 * notice and cleared a real finding. Subject is the server id; counted per
	 * held publish, one latest-reason entry per server.
	 */
	| "lsp-watched-echo-held"
	/** `lsp-workspace-cache-migration`: A workspace diagnostics cache was rejected during the v3 provenance migration (#2776). */
	| "lsp-workspace-cache-migration"
	/** `lsp_dependency_touch_capped`: Scoped TypeScript cache repair hit its bounded dependency fan-out. */
	| "lsp_dependency_touch_capped"
	/**
	 * `madge-skip-visibility-unavailable`: #3436: madge's `--warning` is inert under `--json` (its CLI gates the flag
	 * on `!program.json`) and, ungated, prints the skip list to STDOUT where it
	 * would corrupt the parsed JSON — so neither madge lane (the turn-end
	 * `checkFilesBatch` and the session-start `scanProject`) can see which LOCAL
	 * files madge failed to resolve, and such a file could hide a cycle.
	 * Recorded from `parseMadgeCycles`, the one reader both lanes pass through,
	 * ONCE per session/root (`recordDegradationOnce`), because the gap is a
	 * property of the argv, not of any one scan. Subject is the project root.
	 * Replaces the removed `parseMadgeSkips`/`localSkips` discriminator, which
	 * was structurally always zero.
	 */
	| "madge-skip-visibility-unavailable"
	/** `managed-tool-download`: #5701: a managed release, Maven, or archive
	 * payload download failed after its bounded stream was started. The
	 * installer records the tool id and typed download failure once per attempt.
	 */
	| "managed-tool-download"
	/**
	 * `managed-tool-install`: #5561: a managed pip-tool install threw after
	 * its strategy ladder was exhausted. `clients/installer/index.ts` records
	 * the tool id and bounded install failure; npm/gem failures use their own
	 * existing install logs and lock-loss has its dedicated kind.
	 */
	| "managed-tool-install"
	/**
	 * `managed-tool-refresh`: A managed npm tool's periodic version refresh did not complete, or the
	 * refresh state file could not be read (#1730). The tool keeps serving on
	 * the version already installed — this kind means pi-lens cannot prove that
	 * version is the newest the tool's declared range permits.
	 */
	| "managed-tool-refresh"
	/** `mcp-complete-result-budget-exceeded`: A complete MCP result exceeded the hard input budget (#2848). */
	| "mcp-complete-result-budget-exceeded"
	/**
	 * `mcp-ignored-arguments`: An MCP `tools/call` carried argument keys the tool's schema does not
	 * declare (#3749). Counted, not once: the subject is the tool name, the
	 * group count is the exact number of such calls, the reason the latest keys.
	 */
	| "mcp-ignored-arguments"
	/**
	 * `mcp-warm-socket-held`: #5986: the project's workspace socket was taken
	 * when this MCP server started, and a connect did not prove it stale (a live
	 * listener answered, or the dial could not tell), so this server left it to
	 * its owner and runs without the warm side-channel: hooks for the project
	 * reach the owner. Subject is the bound socket path, the reason the probe
	 * verdict, or `claim lock busy` / `claim lock failed: <code>` when the
	 * claim lock (#5995) was not taken. `claim lock failed: <code>` (EACCES,
	 * EROFS) alone names a server that bound a free socket without the lock;
	 * with `; the socket is taken and is not reclaimed without the lock` it
	 * names one that left a taken socket alone, since without the lock it
	 * never dials or removes one. Process state: re-recorded after every
	 * session start's reset, so once per session for the server's life.
	 */
	| "mcp-warm-socket-held"
	/**
	 * `mode-suppression`: #5400 narrows this to its one remaining meaning: a
	 * user-facing notice the host mode cannot render, so it is logged instead of
	 * shown in print/json mode (#1334, #1366). Subject is the notice surface
	 * (`ctx.ui.notify`, `user degradation notice`) and the reason names the
	 * mode, so a headless operator still sees what was suppressed. zizmor
	 * running offline used to share this kind and records `zizmor-offline`
	 * now.
	 */
	| "mode-suppression"
	/**
	 * `mutation-bridge-invalid-branch-epoch`: #3677: the mutation bridge received a foreign `readGuardBranchEpoch` that
	 * was not an integer `>= 0` — NaN, a negative, a fraction, or not a number.
	 * (An integer above the live epoch is a dead session's capture, not this
	 * kind: the read guard refuses it and nothing is queued.) It is ignored so
	 * the `Math.max` merge cannot poison a legitimate deferred record with a
	 * bogus epoch (a false block, since `Math.max` can only raise it), and the
	 * ignored value is named. Once per session: a producer that sends one bad
	 * epoch sends it on every call, and one row is the signal.
	 */
	| "mutation-bridge-invalid-branch-epoch"
	/**
	 * `mutation-bridge-out-of-scope`: #4140: a v1 mutation-bridge producer (`ast_grep_replace`, LSP, observed
	 * replay, a third-party v1 bridge) supplied a path outside the project or
	 * one that could not be resolved, so its bookkeeping was not admitted. Once
	 * per `<consumer>:out-of-scope`, the path in the reason. The v2 io-bridge
	 * records the same drop as `io-bridge-mutate-dropped` and never this.
	 */
	| "mutation-bridge-out-of-scope"
	/**
	 * `mutation-bridge-stage-failed`: #5551 (review r1 F1): one stage of a
	 * mutation record (`stamp`, `turn-state` or `deferral`) threw, for
	 * example a turn-state write whose data directory cannot be created. The
	 * other stages and the change-log receipt still ran. Once per stage per
	 * session, the path and the error in the reason.
	 */
	| "mutation-bridge-stage-failed"
	/**
	 * `named-write-credit-withheld`: A bash call started with at least `SAME_HEAD_DIRTY_SET_CAP` dirty working-tree
	 * paths (#5552), so the baseline's dirty set was cut and no path can be
	 * shown clean before the command. A file or directory the command names is
	 * then not credited by content, and a write that keeps an old mtime stays
	 * on the mtime rule. Subject: the normalized root; once per session.
	 */
	| "named-write-credit-withheld"
	| "native-read-clipped"
	/**
	 * `native-read-raced-writer`: #3524: the file moved between a native read's tool_call and its
	 * tool_result, so the read is recorded from the text pi delivered and
	 * FileTime keeps the tool_call's stamp. Subject is the file, counted per
	 * occurrence (`incrementDegradationCount`): a writer racing the agent's
	 * reads repeatedly shows as a rising count.
	 */
	| "native-read-raced-writer"
	/** `node-runtime-missing`: #6794: pi is not Node and no `node` was found on PATH, so a pi-lens script did not run. Once per session. */
	| "node-runtime-missing"
	/**
	 * `observed-mutation-budget`: #2430: an observational capture — the pre-snapshot, the post-diff, or the
	 * `agent_settled` sweep — hit its per-turn wall-clock budget, timed out, or
	 * was aborted. The net then has NO opinion about that call, which must be
	 * visible rather than read as "nothing changed" (catalog shape 10).
	 */
	| "observed-mutation-budget"
	/**
	 * `observed-mutation-dir-cap`: #2430: an armed observation's universe was TRUNCATED — the tool named a
	 * directory with more entries than {@link
	 * clients/observed-mutation.ts#OBSERVED_TARGET_DIR_MAX_ENTRIES}, so the
	 * entries past the cap were never watched. Subject is the tool name. This
	 * is deliberately NOT `observed-mutation-budget`: no clock and no byte
	 * budget was exceeded, and a reader tuning a timeout would be chasing a
	 * structural cap that no amount of time changes (#2449 review round 3).
	 */
	| "observed-mutation-dir-cap"
	/**
	 * `observed-mutation-dispatch-cap`: one tool_result changed more paths than the same-turn analysis
	 * fan-out admits (`DISPATCH_MAX_PATHS`): an observed directory mutation, or a bash command whose
	 * recovered writes exceeded it (#6009). Subject is the tool name. The capped paths are recorded
	 * but not analysed, so they stay unconfirmed. Counted once per tool_result, never per path.
	 */
	| "observed-mutation-dispatch-cap"
	/**
	 * `opaque-baseline-lost`: #4137: a pending opaque baseline (a bash call's, or since #4732 any other
	 * captured tool's) was dropped before its `tool_result` took
	 * it, so that call could not prove it authored its own writes and withheld
	 * their blockers. Subject `overwrite`: a baseline with the same key was
	 * replaced (a host with no distinct tool-call ids, or a reused id). Subject
	 * `cap`: more baselines were pending than the store keeps, so the oldest
	 * went. Subject `unsettled`: a baseline outlived its turn with no
	 * `tool_result` (the call was blocked or aborted before it ran) and was
	 * retired; a result that still arrives loses its authorship. Counted.
	 */
	| "opaque-baseline-lost"
	/**
	 * `opaque-capture-refused`: #4732: a tool other than bash was not diffed, or its diff could not
	 * answer, so the files it wrote were not observed. Subject
	 * `no-tool-call-id`: the host gave the call no id (a shared slot would take
	 * a bash call's baseline). Subject `stamp-unreadable`: #4909: a dirty path
	 * could not be stat'ed before a bash call, so only its mtime judges it. Any
	 * other subject is the recovery's unknown verdict. Once per subject per
	 * session.
	 */
	| "opaque-capture-refused"
	/** `opaque-mutation-ownership-boundary`: Opaque mutation was analyzed without granting autonomous writer rights. */
	| "opaque-mutation-ownership-boundary"
	/**
	 * `opaque-recovery-root-refused`: #2050: a bash command named a git checkout that got NO opaque baseline, so
	 * its writes were not observed. Subject is the normalized root (once per
	 * root per session), or `cap` when the command named more checkouts than
	 * `OPAQUE_RECOVERY_ROOT_CAP`. Deliberately not `opaque-baseline-lost`, which
	 * is a baseline that WAS taken and then dropped: this one was never taken,
	 * because the root is not a linked worktree of the session's repository.
	 */
	| "opaque-recovery-root-refused"
	/**
	 * `open-blockers-hand-off-capped`: #5905: more open blockers crossed to the
	 * next session than it restores; the reason says how many were left out.
	 */
	| "open-blockers-hand-off-capped"
	/** `opengrep-partial-scan`: Opengrep completed with partial parsing warnings (#2943). */
	| "opengrep-partial-scan"
	/** `opengrep-scan-refused`: Opengrep refused the requested root or reported a scan error (#2943). */
	| "opengrep-scan-refused"
	/**
	 * `orphan-backstop-age-unknown`: A backstop candidate passed every other eligibility test, but the OS
	 * snapshot reported no usable process creation time. The spawn-grace guard
	 * could not rule out "spawned seconds ago, not yet registered", so the
	 * process was spared (#1857 item 4). Without this record the guard would
	 * be indistinguishable from finding nothing.
	 */
	| "orphan-backstop-age-unknown"
	/**
	 * `orphan-backstop-kill-unverified`: A backstop kill was attempted and the process was still alive
	 * afterwards. Subject carries `<binary>#<pid>` so a permanently unkillable
	 * process is identifiable, instead of counting as a successful reap and
	 * paying the full sweep again every session (#1857 items 1 and 3).
	 */
	| "orphan-backstop-kill-unverified"
	/**
	 * `orphan-backstop-scan-failed`: The registry-independent orphan backstop could not enumerate the OS
	 * process table (spawn error or scan timeout). Its empty result therefore
	 * means "did not look", not "found nothing" (#1857 item 2) — the same
	 * clean-vs-errored discrimination `runner-empty-result` makes for
	 * shell-out runners.
	 */
	| "orphan-backstop-scan-failed"
	/**
	 * `orphan-backstop-scanner-escalated`: The orphan backstop's OWN process-table scanner blew the scan timeout and
	 * had to be tree-killed (#1864 review F3). Reason carries the kill verdict,
	 * so a scanner that survived its own sweep's escalation — an orphan sweep
	 * leaking an orphan — is visible rather than silent.
	 */
	| "orphan-backstop-scanner-escalated"
	/**
	 * `orphan-reap-kill-unverified`: Same as `orphan-backstop-kill-unverified`, for the registry-driven
	 * reaper path, which spelled the identical attempt-counted-as-kill defect
	 * (#1857 class sweep).
	 */
	| "orphan-reap-kill-unverified"
	/**
	 * `own-store-unreadable`: #1741 (first #5983): a file pi-lens writes itself
	 * could not be read as itself through `readOwnJson`
	 * (`clients/json-cache-read.ts`): `unreadable` (a read error other than a
	 * missing file, such as EACCES or a directory in its place, or UTF-16
	 * text), `unparseable` (a truncated write, a trailing comma) or
	 * `wrong-shape` (JSON the store's validator refused), in
	 * `metadata.fault` and, when known, `metadata.outcome` (`refused`,
	 * `repair-not-published`, or `repaired`). The reason's tail is what the
	 * store does about it: the disposition and warning stores read as no marks
	 * and a commit refuses to overwrite the file (`clients/durable-store.ts`).
	 * Subject is the file path for a refusal, and `<file>:<outcome>` for a
	 * recovery outcome, so each distinct outcome per file is recorded once per
	 * session instead of a later repair being swallowed by an earlier row.
	 */
	| "own-store-unreadable"
	/**
	 * `path-attribution-orphan-unresolved`: A deferred-format record's origin (the cwd/worktree it was queued
	 * under) does not match the flush attempting to claim it as an orphan,
	 * so it stays queued and re-surfaces on every subsequent `agent_end`
	 * until a flush from its actual origin claims it (#1642 F3, #1678
	 * item 1).
	 */
	| "path-attribution-orphan-unresolved"
	/**
	 * `path-identity-fallback`: #4689: deriving a path identity (`clients/path-utils.ts`, the realpath of
	 * the nearest existing ancestor plus the missing tail) met a realpath error
	 * other than a missing component (an unreadable ancestor, a cyclic link),
	 * so the key fell back to an ancestor's identity and may differ from the
	 * key another spelling of the same file derives. Same read-time fold as
	 * `log-sink-write-failure`: path-utils cannot import this module, so
	 * `getDegradationSummary()` PULLS its tally. One entry per errno code;
	 * subject is the code, reason the count and the first refused spelling.
	 */
	| "path-identity-fallback"
	/**
	 * `path-variant-unresolved`: A tool-event path did not resolve to an existing file, and pi's own
	 * unicode/spacing variant ladder did not find it either (#1655 item 5).
	 * The issue names this `path_variant_unresolved`; the ledger's kind
	 * vocabulary is kebab-case, so it is spelled that way here.
	 */
	| "path-variant-unresolved"
	/**
	 * `persist-worker-message-contained`: #4402: a persist host's worker `message` listener contained a message.
	 * Subject is `<host> persist worker: rejected` (no routable `id` and
	 * `generation`; dropped) or `<host> persist worker: threw` (handling it
	 * threw; caught so the host survives). Reason carries the shape verdict or
	 * the error message.
	 */
	| "persist-worker-message-contained"
	/**
	 * `pi-host-unsupported`: #6362: pi-lens loaded on a pi host below the
	 * 1.8.0 floor; the recorded reason names the supported floor and the host
	 * release string found. Emitted once per session from the cached manifest
	 * verdict, after each session reset.
	 */
	| "pi-host-unsupported"
	/**
	 * `pi-host-version-unreadable`: #6362: the host package manifest was
	 * missing, malformed or not a version while checking the 1.8.0 floor. The
	 * recorded reason carries that failure and no version; emitted once per
	 * session from the cached verdict, after each session reset.
	 */
	| "pi-host-version-unreadable"
	/**
	 * `pid-liveness-unprobeable`: `realIsPidAlive` (`clients/pid-liveness.ts`) read a `process.kill(pid, 0)`
	 * error that is neither ESRCH (dead) nor EPERM (alive, not signalable) as
	 * alive: a pid Node refuses to signal at all, such as one above 2^31-1
	 * (`ERR_INVALID_ARG_TYPE`). Once per code per session. Subject is the
	 * error code.
	 */
	| "pid-liveness-unprobeable"
	/**
	 * `pip-constraint-file-unwritable`: #3311: a registry entry declares `pipConstraints`, but the constraints file
	 * the pip ladder hands to `PIP_CONSTRAINT` could not be written. The install
	 * then proceeds UNCONSTRAINED — the pre-#3311 resolution — so this row is the
	 * only place that says the declared bound was not in force. Subject is the
	 * tool id.
	 */
	| "pip-constraint-file-unwritable"
	/**
	 * `pip-constraint-path-unusable`: #3311 round 2: a registry entry declares `pipConstraints`, but every
	 * candidate directory for the constraints file has whitespace in its path.
	 * `PIP_CONSTRAINT`/`UV_CONSTRAINT` both carry a whitespace-separated LIST, so
	 * such a path is not a path to either resolver — uv fails the install
	 * outright. The install then proceeds UNCONSTRAINED, and this row is the only
	 * place that says the declared bound was not in force. Subject is the tool id.
	 */
	| "pip-constraint-path-unusable"
	| "pip-install-strategy-succeeded"
	| "pip-pep668-strategy-refused"
	/**
	 * `pip-venv-unusable`: #5827: the pip ladder's venv rung could not produce a
	 * usable venv — `python -m venv` failed (no venv module or no ensurepip),
	 * the created venv holds no pip script, or the venv's pip script does not
	 * run. When the interpreter or pip script answered (a clean non-zero exit,
	 * or no pip script), that tool's venv under `<PI_LENS_HOME>/pip-envs` is removed so
	 * the next attempt recreates from scratch and the reason leads with the
	 * python3-venv hint. When the check never answered (timeout, spawn error,
	 * signal) the venv is kept and the reason says the check did not
	 * complete. Subject is `<toolId>:venv`; once per session.
	 */
	| "pip-venv-unusable"
	/**
	 * `pipeline-post-write-hash-unavailable`: #3071: `clients/pipeline.ts` could not hash a just-written file to attach
	 * a post-write state fingerprint (`fs.readFileSync` failed). The write
	 * itself already landed; only the hash is missing. Subject is the file path.
	 */
	| "pipeline-post-write-hash-unavailable"
	/**
	 * `powershell-run-failed`: #5400 (the #1540 and #1598 records, split out of
	 * `grammar-blocked`): a PowerShell `-File` analysis run produced nothing
	 * usable. Three causes, named in the reason: the child died with no exit
	 * status (crash or signal), it exited nonzero, most often because the
	 * execution policy refused to load the script, or it exited 0 with empty or
	 * unparseable stdout. Subject is `psscriptanalyzer`; counted, so every
	 * affected save raises the exact tally while one retained entry holds the
	 * latest reason. Only the execution-policy cause latches analysis off.
	 */
	| "powershell-run-failed"
	/** `pre-edit-capture-incomplete`: #4543: first-write capture exceeded its deadline or capacity (once/session). */
	| "pre-edit-capture-incomplete"
	/**
	 * `probe-home-ignore-file-failed`: #6128: the probe home or its `.gitignore`
	 * could not be created, other than an existing regular ignore file, so
	 * redirected logs may appear in Git status. Same read-time fold as
	 * `global-dir-probe-redirect`; subject is the probe home and the reason
	 * names the error code.
	 */
	| "probe-home-ignore-file-failed"
	/** `process-bridge-unavailable`: A mounted process bridge refused calls during a primary-session gap. */
	| "process-bridge-unavailable"
	/**
	 * `process-group-walk-failed`: #5985 r3: the Linux /proc walk that lists a
	 * process group's running members could not read every entry (the
	 * listing failed, EMFILE under descriptor exhaustion, or a stat read
	 * failed other than with ENOENT/ESRCH). `judgeLinuxGroup` answers
	 * "unconfirmed": the group stays held and is not signalled. Once per
	 * session (subject `linux-proc`); the errno is in the reason.
	 */
	| "process-group-walk-failed"
	/**
	 * `process-singleton-reset`: #2146, #3140: an incompatible process-singleton cell was discarded and
	 * replaced with a fresh value (`clients/process-singletons.ts`,
	 * `PROCESS_SINGLETON_RESET_KIND`) — same read-time fold as
	 * `log-sink-write-failure`: that module cannot import this one back
	 * without closing a `no-client-cycles` cycle, so `getDegradationSummary()`
	 * PULLS its bounded reset log instead of writing through
	 * `recordDegradation`. One entry per family per process.
	 */
	| "process-singleton-reset"
	/** `process-snapshot-cap-reached`: shared process-table acquisition hit its row or waiter bound; the request is unavailable, never a clean absence. */
	| "process-snapshot-cap-reached"
	/**
	 * `process-snapshot-duplicate-pid`: #6405 B14: one process table listed the
	 * same pid more than once, so both rows were dropped and the acquisition
	 * is unavailable, never a last-writer-wins identity. Once per session
	 * (subject `table`).
	 */
	| "process-snapshot-duplicate-pid"
	/**
	 * `project-delta-generatedat-unparseable`: #3600: the projectDelta report carried diagnostics but its `generatedAt`
	 * could not be parsed, so those rows fell back to the fold's `Date.now()`
	 * instead of the report's own observation time. Recorded once per distinct
	 * unparseable value (`recordDegradationOnce` keys on kind and subject), so
	 * the fallback is visible rather than a silent freshness widening. Subject
	 * is the unparseable raw value.
	 */
	| "project-delta-generatedat-unparseable"
	/**
	 * `project-file-unreadable`: #6585: a file of the project (a manifest, a
	 * tsconfig, `.gitignore`, a TypeScript build cache, ...) exists but
	 * `clients/bounded-file-read.ts` did not read it: `too-large`,
	 * `not-regular` (a directory, a named pipe, a device) or `unreadable` (a
	 * read error such as EACCES), in `metadata.fault`. What the file declares
	 * does not apply. Once per file per session; subject is the file path. A
	 * settings file or a lockfile is reported by its own reader instead.
	 */
	| "project-file-unreadable"
	/**
	 * `project-json-unreadable-encoding`: #5980: a JSON file the user owns
	 * (`tsconfig.json`, `package.json`, `.pi-lens.json`, ...) is UTF-16, which
	 * Windows PowerShell 5.1 writes for a `>` redirect. pi-lens reads UTF-8
	 * only, so the file was not read: its aliases, scripts or settings do not
	 * apply, and a UTF-8 reader would call the NUL-interleaved bytes "invalid
	 * JSON" or, behind a bare catch, an absent file. Recorded once per file per
	 * session by `clients/json-cache-read.ts`'s decode step; subject is the file
	 * path, `metadata.encoding` the byte order.
	 */
	| "project-json-unreadable-encoding"
	/**
	 * `project-snapshot-lock-unavailable`: #3509: the project snapshot's cache-dir lock stayed held past its bounded
	 * wait (or its directory failed), so an admission meta write was skipped or
	 * a body promotion was dropped as a failed persist. Subject is the gz body
	 * path; reason names which of the two.
	 */
	| "project-snapshot-lock-unavailable"
	/**
	 * `project-snapshot-serialize-failed`: #3789: serializing the project snapshot body on the main thread (the step
	 * before the worker hand-off) threw, so the persist was dropped as failed.
	 * Subject is the gz body path; reason carries the error message.
	 */
	| "project-snapshot-serialize-failed"
	/**
	 * `project-snapshot-stage-reap-failed`: #4400: the host could not remove a project-snapshot stage file from inside
	 * the persist worker's `message` listener (a directory in its place, or a
	 * Windows handle held by antivirus). The reap is contained so the host
	 * survives and the persist continues. Subject is the gz body path (the stage
	 * path for a late result); reason carries the error message.
	 */
	| "project-snapshot-stage-reap-failed"
	/**
	 * `prompt-cache-miss-unexplained`: #4687 item 5: the session's SECOND prompt-cache miss with no local cause
	 * was recorded (the first counts silently; every later one only raises the
	 * count). One bounded row per session, so a provider-side miss pattern is
	 * visible in the ledger instead of only as an `unknown` verdict per turn.
	 * Subject is the session id.
	 */
	| "prompt-cache-miss-unexplained"
	/**
	 * `python-compile-target-mismatch`: #4638: jedi compiles with the interpreter it launched, so under a project
	 * declaration of Python 3.14 or newer its `compile` rows describe a grammar
	 * the project does not use. Dropped from delivery, never from the cached
	 * inline set, so a replay re-decides against the declaration current then.
	 * Subject is the analysed file; the reason and metadata name the declared
	 * level, its source file, and the dropped count.
	 */
	| "python-compile-target-mismatch"
	/**
	 * `python-project-launch-failed`: #4638 review: jedi's project-tier launch threw something other than a
	 * missing tool, so the managed/PATH fallback ran instead. Subject is the
	 * project root; the reason names the interpreter and the failure.
	 */
	| "python-project-launch-failed"
	| "query-predicates-invalid"
	/** `read-guard-authorship-cap`: Counted authorship-cap evictions; read-guard.log is rising-edge only. */
	| "read-guard-authorship-cap"
	/**
	 * `read-guard-authorship-retired`: #4131: another writer changed a file the agent authored without a read
	 * (a bash write, a created file), or a mutation-bridge write landed on it
	 * with no pre-write check (#4187 R2-4, the row's `writer: "bridge"`), so
	 * its authorship ended (`ReadGuard.retireChangedAuthorship`) and its next
	 * edit needs a read. Subject is the file; counted, the read-guard.log row
	 * on the rising edge.
	 */
	| "read-guard-authorship-retired"
	/**
	 * `read-guard-binding-capture-failed`: #5925: post-write disk capture was
	 * unavailable or differed from the saved write hash; refresh refused.
	 * Once per file per session.
	 */
	| "read-guard-binding-capture-failed"
	/**
	 * `read-guard-edit-range-malformed`: #5920: a pi-better-edit `edits[].range` was present, not
	 * null, and not exactly `{ from, to }` over 1 <= from <= to within the span cap, so the
	 * resolved-range adapter refused it and the call was judged as if it named no range, except
	 * that a value which also carries native range keys still reaches the native reader. Subject
	 * is the refusal reason (`not-an-object`, `unexpected-keys`, `bad-bounds`, `span-too-wide`);
	 * once per reason per session. The native reader writes it too, with subject
	 * `native:oldRange` or `native:edits[].range`, and blocks the edit.
	 */
	| "read-guard-edit-range-malformed"
	/**
	 * `read-guard-edits-cap-trim`: `read-guard.ts`'s per-file edits-cap splice (`READ_GUARD_MAX_EDITS_PER_FILE`)
	 * trimmed a file's edit history (#1918). The in-repo doc comment on that
	 * cap argues the trim is inert in practice, but this kind gives it a
	 * record instead of resting only on that argument. Rising edge gates the
	 * matching `edits_cap_trimmed` read-guard.log line, same shape as
	 * `read-guard-record-cap-trim`.
	 */
	| "read-guard-edits-cap-trim"
	/**
	 * `read-guard-file-evicted`: `read-guard.ts`'s whole-file evictor (`evictFile`) dropped a file's
	 * tracked read/edit state (#1918, the #1913 class sibling). Fires from
	 * three call sites — the consumed-file cap, the unconsumed-file cap, and
	 * the idle-eviction timer — the `reason` text in the matching
	 * `read_file_evicted` read-guard.log line says which. Rising edge gates
	 * that log line per file per session, same as `read-guard-record-cap-trim`.
	 */
	| "read-guard-file-evicted"
	/**
	 * `read-guard-record-cap-trim`: `read-guard.ts`'s per-file record cap (`READ_GUARD_MAX_RECORDS_PER_FILE`)
	 * trimmed a file's read history (#1913). A hot file trimmed on every push
	 * once it's past the cap, so this kind's rising edge gates the matching
	 * `read_cap_trimmed` read-guard.log line to the first trim and
	 * power-of-two milestones after it — the ledger's own dedupe, not a
	 * hand-rolled per-file Set (#1913 review F1).
	 */
	| "read-guard-record-cap-trim"
	/**
	 * `read-guard-scan-byte-gate`: #1649: a file the read-accounting scan (`scanFileLines`) would not read,
	 * because its size is over the byte gate (V8's string limit, past which
	 * the released whole-file read threw). Its reads count one line and keep no
	 * line hashes, as they did before. Subject is the file; once per file.
	 */
	| "read-guard-scan-byte-gate"
	/**
	 * `read-guard-write-after-branch-move`: #3521: a deferred writer (the agent_settled sweep or the format, autofix
	 * or LSP quick-fix drain) captured the read guard's branch epoch before a
	 * `/tree`, and its `recordWritten` landed after it. The write is not
	 * credited to the new branch, which never showed it. One subject, counted.
	 */
	| "read-guard-write-after-branch-move"
	/**
	 * `recent-touches-append-failed`: #5377: a cross-process `recent-touches.json` append (`clients/recent-touches.ts`)
	 * rejected, so this process's touched-file batch never reached the record and
	 * the #485 nudge cannot fire in a sibling pi process for it. Before the
	 * #5377 fold the append swallowed its own write failures, so a lost batch was
	 * indistinguishable from "nothing was touched" (catalog shape 10); the fold's
	 * throwing atomic publication makes the loss visible, and this kind is the
	 * operator-visible half of it (the caller's `dbg` line is caller-local).
	 * Subject is the project cwd; once per project per session, so a wedged lock
	 * that fails every write in a long session writes one row, not one per write.
	 */
	| "recent-touches-append-failed"
	/**
	 * `resource-sampler-lifetime-capped`: #2968: a `startSpawnUsageSampler` poll stopped at its LIFETIME cap — the
	 * caller-supplied bound, which `safeSpawnAsync` derives as the spawn's
	 * effective timeout plus `SPAWN_SAMPLER_TEARDOWN_GRACE_MS` — while the
	 * child it brackets was still running; the
	 * child outlived every teardown `safeSpawnAsync` owns. The summary
	 * gathered before the cap is still returned; this is the row that says the
	 * reading is truncated, and that something spawned is not dying. One
	 * subject for all samplers, counted, so a session that hangs four children
	 * for six hours writes a tally rather than a row per spawn.
	 */
	| "resource-sampler-lifetime-capped"
	/** `resource-sampler-query-failed`: A process-table resource sample failed or timed out; it is unknown. */
	| "resource-sampler-query-failed"
	/**
	 * `resource-sampler-scanner-escalated`: #2524: the resource sampler's OWN process-table scanner (heartbeat CPU/RSS
	 * sampling, `RESOURCE_SAMPLE_QUERY_TIMEOUT_MS` 2000ms — a much tighter and
	 * far more frequent budget than the orphan backstop's one-per-cooldown
	 * 5000ms scan) blew its timeout and was tree-killed, the sampler-path
	 * sibling of `orphan-backstop-scanner-escalated`. Before this kind existed,
	 * `terminateScannerChild` hardcoded the backstop's kind for BOTH callers, so
	 * every sampler escalation was misattributed to a backstop sweep that had
	 * provably not run (defect shape: a record's subject must be its producer).
	 * Informational, not a `⚠`: `terminateScannerChild` fires the instant its
	 * caller's timer elapses, strictly before `spawnCollectStdoutResult` knows
	 * which of "close" or the timeout handler's own settle will win — so this
	 * kind can and does fire on a query that goes on to settle `status: "ok"`
	 * (no matching `resource-sampler-query-failed` row), i.e. a kill attempt
	 * against a scanner that was already about to finish successfully. The
	 * sampler already treats a lost tick as ordinary best-effort data loss
	 * (self-healing on the next heartbeat), so this rising/falling noise
	 * doesn't warrant the same attention as the backstop's rare, single-sweep
	 * escalation.
	 */
	| "resource-sampler-scanner-escalated"
	/**
	 * `resource-sampler-tick-overlapped`: #2968: a `startSpawnUsageSampler` poll tick was SKIPPED because the
	 * previous tick's process-table query had not settled yet. Before the
	 * in-flight guard the tick fired anyway, so on Windows — where one tick is
	 * a `powershell.exe` CIM query plus, past the query timeout, a
	 * `taskkill.exe` — every slow query stacked another set of children on the
	 * host (the external report measured 234 of them). A skip means sampling
	 * resolution was lost, which #1863's "a failed query must not read as an
	 * empty table" rule says has to be visible; it is counted, not once-only,
	 * because the count is the backpressure signal.
	 */
	| "resource-sampler-tick-overlapped"
	/**
	 * `review-graph-file-unreadable`: a graph build could not read a file that is
	 * not simply gone, so the file is in the graph without its imports. Subject
	 * is the file; the reason names the error code.
	 */
	| "review-graph-file-unreadable"
	/**
	 * `review-graph-manifest-unreadable`: #6706: a `pubspec.yaml` the review
	 * graph could not read or parse, so `package:` imports of that package
	 * stay external. Subject is the manifest path, once per session.
	 */
	| "review-graph-manifest-unreadable"
	/**
	 * `review-graph-memory-cap`: #3071: the live review graph exceeded its element/byte cap
	 * (`clients/review-graph/builder.ts`) and centrality selection had to trim
	 * to the cap. Subject is the cwd; reason carries the pre-trim size.
	 */
	| "review-graph-memory-cap"
	/**
	 * `review-graph-memory-cap-floor`: #3071: the SAME cap's centrality selection retained ZERO nodes from a
	 * non-empty graph, which would otherwise read as an empty graph rather
	 * than a capped one — `builder.ts` falls back to a deterministic head
	 * slice instead and records the fallback under this distinct kind.
	 */
	| "review-graph-memory-cap-floor"
	/**
	 * `review-graph-non-absolute-entity-path`: #2477 round 2: `recordEntitySnapshotDiff` (`clients/review-graph/service.ts`)
	 * received a non-absolute `filePath`. Every production writer
	 * (`clients/dispatch/runners/tree-sitter.ts`) passes `ctx.filePath`, which
	 * `createDispatchContext` guarantees is always absolute (the #2016
	 * invariant) — this is a caller regression, not a runtime condition, so it
	 * fires at most once per subject (the offending path) and the diff is
	 * skipped rather than computed under a key the builder's reader could
	 * never reach. Subject is the raw (unnormalized) `filePath` received.
	 */
	| "review-graph-non-absolute-entity-path"
	/**
	 * `review-graph-snapshot-read`: The blind review-graph read (`getCachedReviewGraph`) either DROPPED a
	 * persisted snapshot because its git stamp names a different worktree, or
	 * SERVED one whose stamp names a different HEAD (#1961). Subject is
	 * `<verdict>:<cwd>`, so the ledger still answers which workspace and which
	 * verdict after the detailed `review-graph.log` records stop. Every caller of
	 * that accessor (module_report, lens-engine, project_report) can reach it on
	 * every call, so only the FIRST occurrence per (verdict, cwd) also writes a
	 * record; the count here is the exact total.
	 */
	| "review-graph-snapshot-read"
	/** `runner-collect-later`: A runner exceeded the observed inline budget and moved to collect-later. */
	| "runner-collect-later"
	/**
	 * `runner-coverage-empty`: #2962: a project-runner COVERAGE PRODUCER analysed the analysis root and
	 * declared zero scanned files (`AnalysedRootSignal.analyzedFiles === []` —
	 * today only `OpengrepClient`, e.g. a complete report whose `paths.scanned`
	 * is empty because no rule language matched). Its retained findings are
	 * therefore KEPT rather than retired: nothing was scanned, so nothing was
	 * proved gone. Without this row that kept finding is indistinguishable from
	 * a healthy mode=full run that simply re-found it — the same clean-vs-did-
	 * not-look discrimination `runner-empty-result` makes for shell-out runners.
	 * Subject is `<runnerId>:<analysisRoot>`, once per session per pair.
	 */
	| "runner-coverage-empty"
	/**
	 * `runner-empty-result`: A shell-out linter/analyzer runner (knip, vulture, jscpd, trivy-config, …)
	 * produced no usable output — empty stdout, unparseable stdout (e.g. a
	 * rejected CLI flag that prints usage text instead of the expected report;
	 * #1757), or (for report-file runners) no report file — on a NONZERO exit
	 * (#1736). The empty-result branches these runners fall back to for "no
	 * findings" must never fire here: a broken shim, crash, rejected flag, or
	 * config-load error must read as errored/skipped, not clean. Reason names
	 * the binary and exit status so a stuck/corrupted runner is diagnosable
	 * from the ledger alone.
	 */
	| "runner-empty-result"
	/** `runner-findings-evicted`: A pending runner entry was evicted at the bounded handoff cap (#2122). */
	| "runner-findings-evicted"
	/** `runner-findings-stale`: A completed runner answer was stale and dropped instead of being replayed. */
	| "runner-findings-stale"
	/**
	 * `runner-ignore-unanchored`: #5594: detekt, phpstan or credo matches the ignore globs of the
	 * project's own config against the file's absolute path, so a project under
	 * an ignored ancestor (`.claude/worktrees/<lane>`) reads clean without being
	 * analysed. The runner anchors the globs at the project root through a
	 * generated copy of the config; this row says it could not (an unrecognised
	 * pattern form, an unreadable config, a tool that cannot report what it
	 * resolved), so the tool ran on the original config and a clean answer was
	 * reported `inconclusive`. Subject is the tool id; the reason names the cause.
	 */
	| "runner-ignore-unanchored"
	/**
	 * `runner-parsed-nothing`: A shell-out runner's tool DID produce output, exited nonzero, and the
	 * runner's parser extracted ZERO diagnostics from it (#1948). The adjacent
	 * `runner-empty-result` covers "the tool produced nothing"; this covers
	 * "the tool produced something the runner could not read", which is how
	 * five parser bugs (vale #1933; taplo, stylelint, phpstan #1946; sqlfluff)
	 * reported clean files for months while their CLIs were reporting errors.
	 * Subject is the tool id; the reason names the exit status, the output
	 * length, and the first output line, so the ledger alone answers "is this
	 * file clean, or did the parser fail to read it?".
	 */
	| "runner-parsed-nothing"
	/**
	 * `runner-relative-path`: #6375: a runner handed the dispatcher a relative
	 * diagnostic path, which is read from the session folder rather than the
	 * folder its tool ran in. Subject is the runner id, once per session.
	 */
	| "runner-relative-path"
	/**
	 * `runner-skip-cause`: #5258: a runner skipped because its tool could not be
	 * found (`not-installed`) or the managed install is off
	 * (`install-disabled`, `PI_LENS_DISABLE_TOOL_INSTALL=1`), so the files it
	 * serves read "not checked" with a named cause. Subject is
	 * `<runnerId>:<reason>`, once per session: every later edit takes the same
	 * skip, so the record states the coverage gap once instead of once per edit.
	 */
	| "runner-skip-cause"
	/**
	 * `runner-spawn-timeout-cooldown`: #5413: a runner was skipped without
	 * running because one of its spawns used up its own timeout earlier this
	 * session (`spawn-timeout-cooldown.ts`). Subject is the runner id, once per
	 * session: every later edit takes the same skip, so the record states the
	 * coverage gap once instead of once per edit.
	 */
	| "runner-spawn-timeout-cooldown"
	/**
	 * `runner-timeout-retry`: #6520: the one background retry of a runner whose
	 * child timed out. Subject is `<runnerId>:<reserved|started|recovered|
	 * exhausted>`, once per runner, stage and session.
	 */
	| "runner-timeout-retry"
	/** `safe-spawn-owned-child-registry-failed`: A safeSpawnAsync child was created, but its best-effort registry update failed. */
	| "safe-spawn-owned-child-registry-failed"
	/** `safe-spawn-owner-tag-unavailable`: #5703: a POSIX safe-spawn child started with no `PI_LENS_OWNER` because this process's start was not read (failed, or past the spawn's bounded wait). */
	| "safe-spawn-owner-tag-unavailable"
	/**
	 * `safe-spawn-signal-reraise-unsupported`: The self-signal re-raise at the end of `installLifetimeCleanup`'s signal
	 * handler did not happen, so the host exits without the signal's default
	 * disposition. Two metadata `reason`s: `unsupported` — declined in advance,
	 * the measured Windows/libuv case where `process.kill(pid, "SIGHUP")` after
	 * console-close cleanup throws ENOSYS (#3239) — and `refused` (#3383), the
	 * attempt itself throwing on any other platform/signal/errno pair. Subject
	 * is `<platform>:<signal>`, a fixed tiny set. Once per subject: it fires
	 * while the host is already exiting, so a second row would never be read.
	 */
	| "safe-spawn-signal-reraise-unsupported"
	/**
	 * `same-head-discard-set-capped`: #4502 (#4612 round 3): more working-tree paths were dirty than
	 * `SAME_HEAD_DIRTY_SET_CAP` when a bash call started
	 * (clients/opaque-mutation-scan.ts), so a same-HEAD discard that reverts
	 * one of the rest is not detected for that call. Subject: the normalized
	 * root; counted, because the cap is per call.
	 */
	| "same-head-discard-set-capped"
	/**
	 * `scan-worktree-exclusion-skipped`: A project scanner (vulture, jscpd) was started over a root that holds a
	 * linked worktree it could not be told to leave out (#4117): the project's
	 * own scanner config could not be read, so passing the exclusion would have
	 * replaced it, or the worktree's path cannot be spelled in the scanner's
	 * argument (a comma, a glob character). The scan then counts the worktree's
	 * files as the project's. Subject is the scanner; counted, because the same
	 * root is rescanned every session and turn.
	 */
	| "scan-worktree-exclusion-skipped"
	/**
	 * `script-write-credit-withheld`: A file a bash call changed without naming it (a script's
	 * write, #5616) was not credited to the call, so its blockers went out as
	 * the withheld line, not a STOP. Subject: `<cause>:<normalized root>`, the
	 * cause one of `dirty-before`, `other-writer`, `dirty-set-cut`,
	 * `no-dirty-set` or `failed-command`; once per session each.
	 */
	| "script-write-credit-withheld"
	/**
	 * `security-scan-report-failed`: A report-file security scanner (gitleaks, trivy) could not produce a result:
	 * its CLI failed to spawn, exited non-zero without writing its report, or
	 * the scan threw. Subject is the tool; counted, with the latest message kept.
	 */
	| "security-scan-report-failed"
	/**
	 * `seed-exclude-unwritable`: #5621: the repository's local exclude file
	 * (`info/exclude` of the common git dir) could not be read or written, or
	 * git gave no answer, so the seed copy written beside a file for one run is
	 * not excluded from `git add -A`. The copy is still written. Once per
	 * session.
	 */
	| "seed-exclude-unwritable"
	| "self-drift-hash-budget-exhausted"
	/** `self-drift-unverifiable`: A self-drift baseline could not be verified within its available evidence. */
	| "self-drift-unverifiable"
	/**
	 * `session-member-disposed`: #4704: an activation's live session was dropped from the process-wide
	 * membership because pi invalidated its context with no `session_shutdown`
	 * (`AgentSession.dispose()`, a subagent runner's teardown). It no longer
	 * holds the shared teardown, and its own end-of-session work never ran.
	 * Subject `no-shutdown`; once per session.
	 */
	| "session-member-disposed"
	/**
	 * `session-scope-handoff-discarded`: #3819 r2: a demoted `/fork` or `/reload` start (a row-17 start held the
	 * primary registration) discarded the hand-off slot left for it, so the
	 * session cannot take it stale later. Once per start reason.
	 */
	| "session-scope-handoff-discarded"
	/** `session-scope-handoff-expired`: An unclaimed successor hand-off exceeded its fixed retention window. */
	| "session-scope-handoff-expired"
	/**
	 * `session-scope-handoff-interrupted`: #3881: a primary shutdown landed while its own `session_start` was still
	 * in flight, before it adopted; it forwarded the slot left for that start
	 * (or found none) and stashed nothing of its scope. Once per start reason.
	 */
	| "session-scope-handoff-interrupted"
	/**
	 * `session-scope-handoff-missed`: #3612: a `/fork` or `/reload` start found no hand-off slot left for its
	 * session file (file-less: its predecessor's ticket, #3819), so it started from a sidecar or from nothing. Once per
	 * start reason.
	 */
	| "session-scope-handoff-missed"
	/**
	 * `session-scope-lookup-missed`: #4965: a session-state write named a session with no live scope (never
	 * started here, or already retired), so it was dropped. Subject: the scope
	 * cell it targeted (`turn-warnings`, `cache-attribution`), or `turn-state:<site>:<cause>`
	 * for a turn-state owner miss. Counted.
	 */
	| "session-scope-lookup-missed"
	/**
	 * `session-scope-read-dropped`: #3611 (#3609 F1, decision A + C): a read-guard write was dropped because
	 * its session scope retired, and its entry is still on its conversation's
	 * branch. Subject `<retirement reason>:<site>` (`reload:deferred-format`),
	 * so correct `/new` drops can be told from `/reload` and resume false
	 * blocks. Counted.
	 */
	| "session-scope-read-dropped"
	/** `session-start-duplicate`: A duplicate RPC session start was suppressed after its first full pass. */
	| "session-start-duplicate"
	/**
	 * `session-start-guidance-addressed-elsewhere`: #5792: a request found the per-project session-start
	 * guidance record stamped for another session (or an unstamped one from
	 * before #5792, read by a non-coordinator session) and left it for its
	 * owner. Once per owner, so a skip reads apart from "no guidance was due"
	 * without one row per request. Subject is the owner's session id, or
	 * `unstamped`.
	 */
	| "session-start-guidance-addressed-elsewhere"
	/**
	 * `session-successor-pending`: #3662: a primary replacement shutdown left the process with no primary
	 * and a successor pending. Subject `declined`: a `startup` start in that
	 * gap was classified `concurrent-secondary` instead of taking the primary
	 * slot. Subject `expired`: no successor started within
	 * `SUCCESSOR_PENDING_TTL_MS`, so the marker stopped declining starts.
	 * #3855: subject `not-the-successor`: a non-`startup` start in that gap
	 * whose reason and key differ from the successor the shutdown named (a
	 * subagent's own replacement) was classified `concurrent-secondary`.
	 */
	| "session-successor-pending"
	/**
	 * `sgconfig-baseline-cap-evict`: #3071: `clients/sgconfig.ts` evicted the oldest sg-config baseline
	 * entries over its retained-entry cap. Subject is the baseline directory;
	 * reason carries the evicted count.
	 */
	| "sgconfig-baseline-cap-evict"
	/** `shared-checkout-probe`: #2007: `git status` could not answer for that same decision. */
	| "shared-checkout-probe"
	/**
	 * `shared-checkout-wip`: #2007: a worktree-mutating git command was declined because a live peer
	 * session shares this dirty checkout. The subject is the checkout root, so
	 * the ledger says WHICH shared directory is contended.
	 */
	| "shared-checkout-wip"
	/**
	 * `skills-dir-missing`: #2626: the `resources_discover` handler (#205) resolves
	 * `<packageRoot>/skills` and checks it — absent, unreadable, or holding no
	 * `SKILL.md`. Before #1416 it also contributed the resolved path to pi, so
	 * this record meant pi registered zero skills with no extension error and
	 * no stderr; the contribution is gone, so it now reports only the
	 * entry-relative health of that directory (the `pi.skills` manifest is the
	 * registrar and may still deliver the skills). Fires on an installed copy
	 * missing `skills/`, or on the entry file having been copied out of the
	 * package tree by a managed extension cache (so the nearest `package.json`
	 * is the cache's own). Subject is the resolved `skills/` path; see
	 * `clients/skills-resolver.ts`.
	 */
	| "skills-dir-missing"
	/**
	 * `snapshot-integrity`: The project-snapshot persist seam detected durable meta/body evidence
	 * failing the #2008 integrity gate — the meta's recorded gz size no longer
	 * matches the on-disk body (torn/truncated gzip under an intact meta), or a
	 * legacy meta carries no gzBytes yet — and withheld dedupe so the pending
	 * save republishes the body. Subject is the snapshot body path; the count
	 * is the exact number of detections this session.
	 */
	| "snapshot-integrity"
	/**
	 * `snapshot-sequence-meta-write-failed`: #5984: persisting the folded sequence
	 * index into the snapshot meta sidecar failed, so the read result stands for
	 * this session but the next session has no saved index to bound its replay.
	 * Recorded at most once per session and project root.
	 */
	| "snapshot-sequence-meta-write-failed"
	/**
	 * `snapshot-sequence-read-timeout`: `session_start`'s bounded change-log sequence read (#1162) blew its
	 * budget and a project snapshot existed on disk, but the freshness gate
	 * could not tell whether that snapshot was current (#1785). Hydration was
	 * skipped for the synchronous startup path; the deferred read (still
	 * running in the background) retroactively hydrates the runtime once it
	 * lands, unless the session had already advanced by then. Subject carries
	 * the project root so a project that repeatedly starves this read is
	 * visible in aggregate, not just per-session.
	 */
	| "snapshot-sequence-read-timeout"
	/**
	 * `snapshot-view-incomplete`: #3511: a runtime's view missed a logged change-log entry at or below its
	 * seq (a sibling process logged it, or the runtime was seeded at 0 by a
	 * timed-out read), so its snapshots are stamped incomplete and never
	 * served fresh until the next seed. Once per session; subject is the
	 * project root, reason names which.
	 */
	| "snapshot-view-incomplete"
	| "spawn-failure"
	/**
	 * `spawn-kill-failed`: #3375 round 2 (H3384-1): every signal available for one spawn's teardown
	 * was refused by the OS, so the child may still be running. Its own kind
	 * rather than a field on `spawn-output-cap-truncated`, because it fires on
	 * the abort and timeout teardowns too, which have nothing to do with an
	 * output cap. Subject is the command label; the reason names which teardown
	 * (`abort` / `output-cap` / `handler-fault` / `timeout`). Recorded at most
	 * once per spawn — a refused kill is usually refused again on the next
	 * teardown attempt, and a row per attempt would flood the sink.
	 */
	| "spawn-kill-failed"
	/**
	 * `spawn-output-cap-truncated`: #3375: a spawn's retained output was truncated at its cap. Emitted by
	 * `safeSpawnAsync` (which, unless a streaming matcher was still waiting, then
	 * terminated the child) and, since #3383, by the two off-seam accumulators
	 * that report a producer rather than kill it: the forked analyze worker in
	 * `clients/mcp/review.ts` and the installer's interpreter user-base probes.
	 * Subject is the command label (`resourceLabel`, else the command), a
	 * bounded set; the reason names the cap, whether it came from the caller or
	 * the module default, how many bytes the child had emitted, and whether the
	 * child was terminated. Counted, because a chatty tool trips it on every
	 * dispatch and the tally is what identifies the producer - the crash entry
	 * that motivated the cap carried no command, byte count or cap value.
	 */
	| "spawn-output-cap-truncated"
	/**
	 * `spawn-output-handler-fault`: #3375: a stdout/stderr chunk handler inside `safeSpawnAsync` THREW. Such a
	 * throw is delivered to the process, not to the awaiting caller, so before
	 * the handler became total one (`RangeError: Invalid string length` from an
	 * uncapped output string) terminated the Pi host. Retention stops and the
	 * child is killed, reported as an ordinary output-cap result; this row is
	 * the only evidence that the ending was a fault rather than a volume cap.
	 * Subject is the command label; the reason names the stream and the error.
	 */
	| "spawn-output-handler-fault"
	/**
	 * `spawn-usage-unsampled`: #6358: optional spawn-bracket usage sampling was
	 * unavailable for a child (a real loss of telemetry). Expected outcomes
	 * (`short-lived` before the first lazy tick, or `disabled`) stay latency
	 * rows only; unavailable records here with subject `unavailable`, counted
	 * so one retained row shows how many spawns went unsampled without one
	 * durable row per spawn.
	 */
	| "spawn-usage-unsampled"
	/** `staged-delta-degraded`: #5553: the commit gate could not read the staged delta (a command it cannot replay, a git read that failed or was cut, an unreadable file, a lane that gave no answer, a throw or the bound) and refused the commit. Subject is the reason; once per reason per session. */
	| "staged-delta-degraded"
	/** `staged-delta-gap-accepted`: #6759: a commit passed a staged file that a linter did not check, after the gate had refused the same bytes once for it. Subject is the file, then the linter, its skip reason and the blob; once per subject per session. */
	| "staged-delta-gap-accepted"
	/** `startup-analyzer-disabled`: A configured analyzer was deliberately skipped for this session. */
	| "startup-analyzer-disabled"
	/** `startup-warm-skipped`: A project-size bound skipped the session-start warm pipeline (#4126). */
	| "startup-warm-skipped"
	/**
	 * `test-checkout-identity-unavailable`: Automatic test ownership is indeterminate: filesystem identity or marker
	 * I/O failed, a target walk hit its depth bound, or the dispatch walk missed.
	 * Retain eligibility, once per complete hashed candidate/lookup identity;
	 * metadata carries bounded display paths, the side, and the miss/error reason.
	 */
	| "test-checkout-identity-unavailable"
	/**
	 * `test-discovery-foreign-checkout`: Automatic discovery rejected a foreign-checkout candidate before its
	 * first-match return. Once per hashed cwd/candidate/checkout identity;
	 * eligible alternatives remain discoverable in the existing order/limits.
	 */
	| "test-discovery-foreign-checkout"
	/**
	 * `test-report-unread`: #6797: a green gradle run's report folder or file
	 * could not be opened, so the run kept its exit code's answer.
	 * `test-runner-client.ts`, subject `<report dir>`; once per session.
	 */
	| "test-report-unread"
	/**
	 * `test-run-no-completed-result`: #5257: a turn-end test batch ended with no completed, parsed passing
	 * result (empty, skipped-only, unreadable report, or every target gone), so
	 * the test-failure blocker was left alone instead of cleared as a clean run.
	 * `runtime-turn.ts`, subject `<cwd>`; once per session and cwd.
	 */
	| "test-run-no-completed-result"
	/**
	 * `test-runner-batch-capped`: #3071: a deferred turn-end test target hit `TEST_RUNNER_MAX_DEFERRALS`
	 * and was retired from turn-end selection for the rest of the session —
	 * `turn-end/test-runs.ts`, subject `<cwd>:deferral-exhausted`. Counted, not
	 * once-only, so the durable tally is the exact number of suites cut this
	 * way; run the retired target explicitly.
	 */
	| "test-runner-batch-capped"
	/** `test-runner-delivery`: Automatic test-result delivery could not reach the host entry surface. */
	| "test-runner-delivery"
	/**
	 * `test-runner-failed-target-state`: Failed-first test state was retired only after ENOENT/ENOTDIR evidence,
	 * retained when the filesystem probe was indeterminate, or evicted at the
	 * state cap (#2044). Subject is outcome + runner + bounded path, so repeated
	 * checks stay attributable.
	 */
	| "test-runner-failed-target-state"
	/**
	 * `test-runner-pytest-not-executable` (#5410): the pytest on PATH has no
	 * execute bit, so it is no runner; once per file.
	 */
	| "test-runner-pytest-not-executable"
	/**
	 * `test-target-foreign-checkout`: The final automatic-test gate rejected a positively foreign checkout.
	 * Self and deferred targets may have no discovery/cache record; keep this
	 * decision visible even with dbg disabled, once per hashed cwd/target/owner.
	 */
	| "test-target-foreign-checkout"
	/**
	 * `told-line-append-failed`: #6623: pi refused the entry that draws what
	 * pi-lens added to a tool result; the result itself is unaffected.
	 */
	| "told-line-append-failed"
	/**
	 * `tool-call-handler-throw`: A pi-lens `tool_call` handler threw. pi's `emitToolCall` has no
	 * per-handler catch, so an escaped throw blocks the user's tool call —
	 * this kind means the total guard absorbed one (#1655 item 1).
	 */
	| "tool-call-handler-throw"
	/** `tool-cwd-resolution`: A runner, formatter, or LSP cwd/root used a bounded fallback (#2777). */
	| "tool-cwd-resolution"
	/** `tool-disabled`: A loader request named a configured-disabled tool. */
	| "tool-disabled"
	| "tool-result-adopted-project"
	/**
	 * `tool-result-linked-worktree`: An edit in a linked worktree of this repository was analysed with the full
	 * pipeline. Once per worktree root per session: the row exists so "analysis
	 * ran and the root was foreign to the session" is never only in `latency.log`
	 * (#2050 AC3).
	 */
	| "tool-result-linked-worktree"
	/**
	 * `tool-result-linked-worktree-clean`: That analysis produced no finding at all, so the agent gets one advisory
	 * instead of an ambiguous silence. Once per worktree root per session.
	 */
	| "tool-result-linked-worktree-clean"
	/** `tool-result-outside-project-root`: A project edit was outside the session root and skipped analysis (#4218). */
	| "tool-result-outside-project-root"
	/** `tool-set-scope-unavailable`: #3612: a lazy-tool activation arrived before its activation's session scope began. */
	| "tool-set-scope-unavailable"
	/**
	 * `transcript-delivery-refused`: #5905: pi did not take the finding entry a
	 * handler returned: another extension replaced the list, or pi could not
	 * validate it. The finding stays due and is offered again. Subject is the
	 * session id, once per session.
	 */
	| "transcript-delivery-refused"
	/**
	 * `tree-sitter-queries-dir-missing`: #2636: the bundled `rules/tree-sitter-queries` root — read identically
	 * by `clients/cache/rule-cache.ts` (`BUNDLED_RULES_ROOT`, to classify a
	 * rule file as bundled-vs-project for cache fingerprinting) and
	 * `clients/tree-sitter-query-loader.ts` (`ruleFilesForLanguage`, to
	 * enumerate the effective rule set) — is absent, unreadable, or
	 * (uncommonly) present but empty. Fires ONCE regardless of how many
	 * languages/call sites hit it, because the subject is the shared ROOT
	 * path, not a per-language one: a language with no bundled queries
	 * AUTHORED for it (cobol, plsql — disabled by design, see
	 * `tree-sitter-shared.ts`) resolves zero files from a HEALTHY root and
	 * must never be confused with the root itself being gone.
	 */
	| "tree-sitter-queries-dir-missing"
	/**
	 * `tree-sitter-query-parse-failed`: #3071: a bundled or project tree-sitter query file failed to parse
	 * (`tree-sitter-query-loader.ts`'s `recordQueryParseFailure`). Replayed
	 * into the ledger once per generation from the loader's own cross-session
	 * memo (#3070 N1), since a memoized `loadQueries` skips re-parsing.
	 * Subject is the query file path.
	 */
	| "tree-sitter-query-parse-failed"
	| "trust-refusal"
	/** `turn-context-identity-fallback`: The host context could not provide a stable session identity (#2815). */
	| "turn-context-identity-fallback"
	/**
	 * `turn-end-advisory-carry-dropped`: #3901: the turn-end cap cut an item-bearing advisory (knip, dead-code,
	 * call-graph impact) that showed only items already re-offered once, or the
	 * per-session parked-lane bound evicted a lane, so those items were NOT
	 * parked again. A part showing a new item is parked and counted under
	 * `turn-end-sections-held`. Counted; subject is the family
	 * (`knip` | `dead-code` | `call-graph`), a fixed set.
	 */
	| "turn-end-advisory-carry-dropped"
	/**
	 * `turn-end-delivery-addressed-elsewhere`: #4943 (#4961 review F4): a request found the per-project turn-end message
	 * addressed to another session (`deliverTo`, or the owner of a gate
	 * rewrite) and left it for that session. Once per addressee, so a skip
	 * reads apart from an empty slot without one row per request. Subject is
	 * the addressee's session id.
	 */
	| "turn-end-delivery-addressed-elsewhere"
	/**
	 * `turn-end-delivery-slot-lost`: #5999 S1: a session's own turn-end delivery
	 * slot lost an unread message or was not written. Subject is
	 * `expired:<address>:<staged ms>` (no request took the message inside the
	 * delivery window), `cap:<address>:<staged ms>` (the slot cap dropped it),
	 * both from the process that dropped it, or `write:<address>` (a held lock,
	 * a full disk, an unreadable file: the change lives in this process until
	 * its next write). Once per subject; a taken message leaves no row.
	 */
	| "turn-end-delivery-slot-lost"
	/**
	 * `turn-end-knip-nested-worktrees`: A turn_end knip scan did not fit the budget in a root that has linked
	 * worktrees nested under it (#3872): knip walks them as project files
	 * because the project never ignored them. The subject is the scan root.
	 * Counted, because a busy session defers once per turn; the root's `knip`
	 * latency rows carry `nestedWorktrees` for each turn.
	 */
	| "turn-end-knip-nested-worktrees"
	/**
	 * `turn-end-knip-root-skipped`: turn_end did not run knip in a checkout whose edit it was handed (#3872):
	 * the per-turn root cap was reached, or an earlier scan had already spent
	 * the turn_end budget. The subject is the reason (`root-cap` | `budget`);
	 * counted, because the number of skipped roots is the observability question
	 * and a busy orchestrator session would otherwise write one row per turn.
	 */
	| "turn-end-knip-root-skipped"
	/**
	 * `turn-end-sections-held`: #3813: the turn-end cap cut a part whose producer holds one-shot state
	 * (a past-EOF retirement, a dependency-drift delivery count, a cascade
	 * run, a settled runner result, a late auxiliary pair), so that state
	 * stayed pending for the next turn instead of being consumed unseen. One
	 * counted row per turn that held anything, never one per held part; the
	 * turn's `heldSections` latency field carries the per-turn number.
	 */
	| "turn-end-sections-held"
	/**
	 * `turn-end-test-root-skipped`: turn_end started no tests for a target in a linked worktree (#3871). The
	 * subject is the reason: `no-runner-install` (the worktree has no
	 * `node_modules/.bin`, venv or `vendor/bin` of its own, so running would
	 * fetch through `npx` or use another environment). Counted, because a plegma
	 * session edits many fresh worktrees and would otherwise write one row per
	 * turn.
	 */
	| "turn-end-test-root-skipped"
	/**
	 * `unclassified-mutating-tool`: #2430: a tool mutated a tracked file but matched no built-in name and no
	 * mutation shape adapter, so pi-lens could only find the change by diffing
	 * the disk around the call. Subject is the tool name, recorded ONCE per
	 * tool, so a session report names every gap in the classification registry
	 * instead of leaving the observational net's work invisible.
	 */
	| "unclassified-mutating-tool"
	/**
	 * `warm-attach-membership-probe-abandoned`: #4645: the warm incumbent abandoned its inferred-project membership probe
	 * so the reply could still land before the request's deadline. The reply
	 * carries the server's raw rows without the verdict, so the attached reader
	 * renders them at their raw severity (the pre-#4645 answer for that edit)
	 * while warm attach survives. Subject is the cause: `probe-timeout` (the
	 * probe ran out its window) or `no-time-left` (the touch left none). Once per
	 * session per cause.
	 */
	| "warm-attach-membership-probe-abandoned"
	/**
	 * `warm-attach-socket-error`: #3389: an accepted socket on the warm diagnostics server emitted `error`.
	 * A `net.Socket` with no `error` listener RETHROWS, so before this kind
	 * existed the event was an uncaught exception in the pi host: every
	 * `requestWarmDiagnostics` timeout, schema refusal and validation refusal
	 * destroys its socket, and a peer that walks away while the incumbent is
	 * still answering leaves a routine `read ECONNRESET` with nowhere to go.
	 * Subject is the errno (`ECONNRESET`, `EPIPE`, `unknown` for a non-system
	 * failure) — a tiny fixed set, so the ledger stays bounded however often a
	 * peer resets. Counted: a client whose deadline is too short resets EVERY
	 * request, and the tally is what identifies it.
	 */
	| "warm-attach-socket-error"
	/**
	 * `warm-ipc-endpoint-missing`: #3255: nothing is listening on the pid-scoped warm endpoint this session
	 * derived for its incumbent, while the instance registry still confirms that
	 * incumbent is alive. Narrowing the workspace-id case fold renamed the
	 * endpoint, so a peer that registered BEFORE the upgrade keeps serving the
	 * previous name and the two can no longer meet — the session drops to local
	 * analysis with nothing a reader could see. Subject is the derived endpoint;
	 * the remedy is restarting the incumbent, which no retry can substitute for.
	 */
	| "warm-ipc-endpoint-missing"
	| "wasm-abort"
	/** `wasm-query-batch-disposal-deferred`: #3834: a retired compiled query stayed alive for an active scan. Counted. */
	| "wasm-query-batch-disposal-deferred"
	/**
	 * `wasm-trap`: #3605: web-tree-sitter trapped (`memory access out of bounds`, `table
	 * index is out of bounds`, ...) while parsing or querying one file. That
	 * file degrades to not-parsed, and the parsers and tree cache are
	 * recycled. Counted; past `WASM_TRAP_BUDGET` the next trap becomes a
	 * `wasm-abort`. Subject is always `web-tree-sitter`.
	 */
	| "wasm-trap"
	/**
	 * `web-tree-sitter-load-failed`: `loadWebTreeSitter()` (clients/deps/web-tree-sitter.js) rejected during
	 * MODULE EVALUATION, not resolution (#1592). Node's ESM loader permanently
	 * memoizes a module record that threw while evaluating, so re-importing
	 * the same resolved URL replays the cached rejection rather than
	 * re-attempting the load — a same-process retry is dead. TreeSitterClient
	 * latches this permanently instead of retrying on every parse call.
	 */
	| "web-tree-sitter-load-failed"
	/**
	 * `widget-change-listener-failed`: a store-change listener registered beside
	 * the TUI render callback threw while a widget write was notifying it, or
	 * (subject `widget-hide-timer`) the host repaint the hide timer asks for
	 * threw from its detached callback. The write already committed and stays
	 * committed; the failure is bounded to one record per subject per session so
	 * a persistently broken projection cannot flood the ledger. See
	 * `requestRender` and `clearHideElapsed` in `clients/widget-state.ts`.
	 */
	| "widget-change-listener-failed"
	| "widget-disposition-reconcile-fallback"
	/**
	 * `widget-mark-anchor-unreadable`: #3183: a file whose widget record holds a `false-positive`-marked row could
	 * not be READ when the store needed its content to ask whether the marked
	 * line still exists ({@link WidgetDiagnostic.anchorSpan}). With no content
	 * there is no span to ask, so that file's suppressed rows fall back to the
	 * pre-#3183 rules — the per-entry mtime gate and the coarse retention
	 * identity — which can retire a mark that still stands, and the footer's
	 * `suppressed: N` chip then under-counts the file. Bounded at one record per
	 * file per session (`recordDegradationOnce`), never one per row or one per
	 * sweep; subject is the file path. See `readContentOrUndefined` in
	 * `clients/widget-state.ts`.
	 */
	| "widget-mark-anchor-unreadable"
	/**
	 * `widget-suppressed-retention-capped`: #3158: a file's disposition-tagged widget rows exceeded
	 * `MAX_RETAINED_SUPPRESSED_PER_FILE`, so the footer's `suppressed: N` chip
	 * under-counts that file by the stated number until its content changes.
	 * Bounded at one record per file per session (`recordDegradationOnce`), never
	 * one per dropped row; subject is the file path. See
	 * `WidgetDiagnostic.suppressedRetained` in `clients/widget-state.ts`.
	 */
	| "widget-suppressed-retention-capped"
	/**
	 * `widget-write-for-deleted-file`: #6884: a check settled after its file was
	 * deleted and the findings record had dropped it. The write is refused;
	 * admitted, it told every `pilens:diagnostics` listener that the deleted
	 * file has findings. Subject is the file; once per session.
	 */
	| "widget-write-for-deleted-file"
	/** `word-index-arena-recompact`: Incremental word-index churn required an arena re-compaction. */
	| "word-index-arena-recompact"
	/**
	 * `word-index-orphan-file-id`: A word-index posting named a file id the file table could not resolve to
	 * a path, so the posting was dropped from a search result or a decoded hit
	 * list (#2069). Since #2069 a posting carries an integer id rather than a
	 * shared string, and an id is only released once the forward index has
	 * enumerated and removed every posting naming it — so this is unreachable
	 * by construction and means that invariant broke. Without this kind the
	 * drop is invisible: the query returns a SHORTER result list and nothing
	 * distinguishes it from a genuinely smaller match set (AGENTS.md shape 10,
	 * an empty or reduced result that cannot tell clean from errored). Subject
	 * is the orphaned id, so aggregation still answers WHICH id leaked after
	 * the per-kind entry bound is reached.
	 */
	| "word-index-orphan-file-id"
	/** `word-index-refresh-failed`: an edited file did not reach the search index (#6776). */
	| "word-index-refresh-failed"
	| "workspace-glob-cap"
	/**
	 * `zizmor-offline`: #5400 (the #1535 record, split out of
	 * `mode-suppression`): zizmor starts without a GitHub token because the
	 * `gh auth token` probe never got a fair hearing, or is cooling down from
	 * one, so its online audits (`known-vulnerable-actions`, `unpinned-uses`,
	 * `impostor-commit`) are skipped while the scan still looks clean (#1459's
	 * security-silence shape). Subject is `zizmor`; counted per offline start,
	 * so a recurring offline start is one row with an exact tally. A genuine
	 * "not authenticated" answer records nothing: nothing unexpected happened.
	 */
	| "zizmor-offline";

export interface DegradationRecord {
	kind: unknown;
	subject: unknown;
	reason: unknown;
	metadata?: Record<string, unknown>;
	/**
	 * Optional STABLE config diagnostic code (#2418). Reserved row field: it is
	 * written into the durable row AFTER the bounded caller metadata, so the
	 * `MAX_METADATA_KEYS` cap can never evict the one field a user greps on.
	 */
	code?: ConfigDiagnosticCode;
}

export interface DegradationGroup {
	kind: string;
	/** Exact number recorded, including events no longer retained. */
	count: number;
	/** Number omitted from latestReasons by the per-kind bound. */
	droppedCount: number;
	latestReasons: Array<{ subject: string; reason: string }>;
}

const ENTRIES_PER_KIND = DEGRADATION_ENTRIES_PER_KIND;
const MAX_DISTINCT_KINDS = 32;
const OVERFLOW_KIND = "other";
const groups = new Map<
	string,
	{ count: number; entries: Array<{ subject: string; reason: string }> }
>();
const onceKeys = new Set<string>();
const tallies = new Map<string, number>();
// Monotonic session-boundary counter (#1536 review F5): callers that keep
// their OWN once-per-session latch outside the ledger (a per-instance Set
// the ledger itself doesn't own) can compare this lazily at use time and
// clear their latch on a mismatch — the same clear-on-transition shape as
// project-trust.ts's trustGeneration, but keyed to the ledger's own reset
// (resetDegradationLedger, wired into handleSessionStart) rather than a
// trust change.
let ledgerGeneration = 0;

/** Current session generation. Bump on every `resetDegradationLedger()`. */
export function getDegradationLedgerGeneration(): number {
	return ledgerGeneration;
}

/**
 * Test-only population probe for bounded-container regressions. Keep this
 * read-only and deliberately expose sizes, not the retained identities.
 */
export function _getDegradationLedgerStateForTests(): {
	onceKeys: number;
	tallies: number;
	retainedEntries: number;
} {
	return {
		onceKeys: onceKeys.size,
		tallies: tallies.size,
		retainedEntries: [...groups.values()].reduce(
			(total, group) => total + group.entries.length,
			0,
		),
	};
}

export function recordDegradation(record: DegradationRecord): boolean {
	try {
		const kind = boundedKind(record.kind);
		const subject = subjectForLedger(record.subject);
		const reason = truncateForLedger(record.reason);
		let group = groups.get(kind);
		if (!group) {
			group = { count: 0, entries: [] };
			groups.set(kind, group);
		}
		const admitted = group.entries.length < ENTRIES_PER_KIND;
		group.count += 1;
		// Bounded at RECORD time (#1366 review): reasons carry arbitrary error
		// text; a 10KB message must never become a 10KB health line or a 10KB
		// retained string.
		group.entries.push({ subject, reason });
		if (group.entries.length > ENTRIES_PER_KIND) group.entries.shift();
		return admitted;
	} catch (error) {
		debugLedgerFailure("record", error);
		// Telemetry must never break the observed path.
		return false;
	}
}

/** Record at most once per kind/subject during the current session. */
export function recordDegradationOnce(record: DegradationRecord): boolean {
	try {
		const {
			kind: rawKind,
			subject: rawSubject,
			reason,
			metadata,
			code,
		} = record;
		// Every identity component converts ONCE, before anything is armed
		// (#5359 r3, Qodo C1.1): the key and the bounded fields all read these
		// strings, so a conversion that throws arms no once-key and a later equal
		// subject is still admitted.
		const kindText = truncateForLedger(rawKind);
		const subjectText = subjectIdentity(rawSubject);
		const key = onceKey(kindText, subjectText);
		if (onceKeys.has(key)) return false;
		onceKeys.add(key);
		const kind = boundedKind(kindText);
		const subject = subjectForLedger(subjectText);
		if (recordDegradation({ kind, subject, reason })) {
			logDurableDegradation(kind, subject, 1, metadata, code);
		}
		return true;
	} catch (error) {
		debugLedgerFailure("record-once", error);
		// Telemetry must never break the observed path.
		return false;
	}
}

/**
 * The once-key is an event IDENTITY: it answers "has this exact degradation
 * already been told this session?". The rule (#5359) is that the key carries
 * the FULL identity while the retained row keeps the bounded one:
 *
 * - subject: the full normalized subject, with `subjectForLedger`'s blank fold
 *   (blank and missing name nothing, so they stay ONE row, #3389). Keying on
 *   the truncated text made two events whose subjects share their first
 *   `LEDGER_FIELD_MAX` characters dedupe, and the second was silently dropped —
 *   the shape a path-bearing subject hits once a checkout, fixture or TMPDIR
 *   path pushes it past 200 characters.
 * - kind: the bounded kind TEXT, taken BEFORE `boundedKind`'s cardinality fold.
 *   That fold bounds the GROUP population; folding the key too merged two
 *   distinct overflowed kinds that share a subject into one once-key.
 *
 * The two components are hashed together as a JSON array, which escapes NUL and
 * lone surrogates and keeps the boundary between them, so no two different pairs
 * share one byte string (#5359 r3). An entry stays fixed-size (64 hex chars)
 * whatever length the caller's subject is: the set grows with distinct events,
 * never with subject length. Hashing is collision-safe here because a collision
 * would only re-merge two subjects this function already treats as one, and the
 * population is distinct degradation events per session.
 *
 * Memory: one entry per distinct (kind, subject) event per session, cleared by
 * `resetDegradationLedger()` at `session_start`.
 */
function onceKey(kindText: string, subjectText: string): string {
	return createHash("sha256")
		.update(JSON.stringify([kindText, subjectText]))
		.digest("hex");
}

/**
 * Count a repeated degradation while retaining one latest-reason entry per
 * kind/subject. The group count remains the exact event total.
 *
 * Returns `true` when this call is the FIRST occurrence recorded for this
 * kind/subject pair (the ledger is the single source of truth for that
 * tally already — via `tallies` — so callers that need a once-per-subject
 * "rising edge" signal, e.g. to gate a verbose one-time log line before
 * falling back to the bounded count, read it off this return value instead
 * of hand-rolling their own parallel `Set`/latch). #1716 reuses this same
 * signal to gate `navRequest`'s detailed timeout/late-answer log writes.
 *
 * `tallies` is keyed through `onceKey`, the same event identity the once-path
 * uses, so it has the same bound and the same reset: one fixed-size entry per
 * distinct event per session, cleared by `resetDegradationLedger()` at
 * `session_start`. There is no separate key expression to keep in sync.
 */
export function incrementDegradationCount(record: DegradationRecord): boolean {
	try {
		const { kind: rawKind, subject: rawSubject } = record;
		// Converted ONCE, before the tally is set (#5359 r3, Qodo C1.1): the key
		// and the bounded display fields all derive from these strings.
		const kindText = truncateForLedger(rawKind);
		const subjectText = subjectIdentity(rawSubject);
		const kind = boundedKind(kindText);
		const subject = subjectForLedger(subjectText);
		const reason = truncateForLedger(record.reason);
		// The tally is keyed on the SAME event identity as the once-path (#5359
		// review F1): `${boundedKind}\0${subjectForLedger}` merged two file paths
		// sharing their first LEDGER_FIELD_MAX characters, and two distinct kinds
		// past the cardinality cap on one subject, into one tally — so the second
		// event lost the rising edge that ten callers gate a one-time log line on.
		// The RETAINED row below stays keyed by the bounded display identity: two
		// long subjects then share one slot showing the latest tally, and no
		// event drops out of the group count.
		const key = onceKey(kindText, subjectText);
		const count = (tallies.get(key) ?? 0) + 1;
		tallies.set(key, count);
		let group = groups.get(kind);
		if (!group) {
			group = { count: 0, entries: [] };
			groups.set(kind, group);
		}
		const existing = group.entries.findIndex(
			(candidate) => candidate.subject === subject,
		);
		const admitted = existing >= 0 || group.entries.length < ENTRIES_PER_KIND;
		group.count += 1;
		// #1816: append the count AFTER truncation, never before. `reason` is
		// already bounded above, so re-truncating the concatenation pushed the
		// suffix past LEDGER_FIELD_MAX and silently ate it — a 200-char reason
		// lost the one field that says how often the degradation fired.
		const entry = { subject, reason: `${reason} (count: ${count})` };
		if (existing >= 0) group.entries.splice(existing, 1);
		group.entries.push(entry);
		if (group.entries.length > ENTRIES_PER_KIND) group.entries.shift();
		// Durable rows use the summary's admission and emit the first event and
		// power-of-two milestones only, keeping the sink bounded.
		if (admitted && isPowerOfTwo(count)) {
			logDurableDegradation(kind, subject, count, record.metadata, record.code);
		}
		return count === 1;
	} catch (error) {
		debugLedgerFailure("increment", error);
		// Telemetry must never break the observed path.
		return false;
	}
}

/**
 * The row's `filePath` names a file only when the subject carries one. A
 * composite `<file>\0<key>` subject is an IDENTITY, not a path: `realpath`
 * refuses the NUL byte, the identity walk tallies a `path-identity-fallback`
 * the filesystem never produced, and `pilens_health` then reports a fault (an
 * unreadable ancestor or a cyclic link) that did not happen (#6005). The whole
 * subject still rides in `metadata.subject`, so nothing is lost.
 */
function subjectFilePath(subject: string): string {
	const separator = subject.indexOf("\0");
	return separator === -1 ? subject : subject.slice(0, separator);
}

/**
 * Persist the accepted ledger mutation through the existing rotated NDJSON
 * latency stream. `logLatency` owns the timestamp, PID, serialization, secret
 * redaction, and write queue. The subject and kind were already bounded by the
 * ledger before reaching this seam.
 */
function logDurableDegradation(
	kind: string,
	subject: string,
	count: number,
	metadata?: Record<string, unknown>,
	code?: ConfigDiagnosticCode,
): void {
	const boundedMetadata = boundLedgerMetadata(metadata);
	logLatency({
		type: "phase",
		phase: "degradation_ledger",
		filePath: subjectFilePath(subject),
		durationMs: 0,
		metadata: {
			...boundedMetadata,
			kind,
			subject,
			count,
			ledgerGeneration,
			// Reserved row field, written AFTER the bounded caller metadata so the
			// `MAX_METADATA_KEYS` cap cannot evict the stable code (#2418).
			...(code ? { code } : {}),
		},
	});
}

const MAX_METADATA_KEYS = 8;

function boundLedgerMetadata(
	metadata: Record<string, unknown> | undefined,
): Record<string, string | number> {
	if (!metadata) return {};
	const entries = Object.entries(metadata);
	const kept = entries.slice(0, MAX_METADATA_KEYS);
	const bounded = Object.fromEntries(
		kept.map(([key, value]) => [key, truncateForLedger(value)]),
	) as Record<string, string | number>;
	const dropped = entries.length - kept.length;
	if (dropped > 0) bounded.metadataDropped = dropped;
	return bounded;
}

function isPowerOfTwo(value: number): boolean {
	return value > 0 && (value & (value - 1)) === 0;
}

/**
 * A subject is an IDENTITY: it is the row's discriminator, the `filePath` of
 * its durable latency row, and the text `renderDegradationLines` prints after
 * the count. A blank one names nothing — `⚠ kind: 1 — : reason` — so blank and
 * missing are the same case and both read `unknown` (#3389 verify round 2,
 * F3395-02: a socket error carrying `code: ""` wrote an empty subject).
 *
 * This is deliberately NOT `normalizeForLedger`'s job, though every ledger
 * field passes through it: that normalizer keeps falsy primitives on purpose
 * (`tests/clients/ledger-bounds.test.ts` "keeps primitives, including falsy
 * ones"), because a metadata VALUE of `""` or `0` is data, not absence. Only
 * the identity fields fold blank into missing, and `0`/`false` still name
 * something here too — the check reads the NORMALIZED text, never the caller's
 * truthiness.
 */
function subjectForLedger(value: unknown): string {
	const subject = truncateForLedger(value);
	return subject.trim() === "" ? "unknown" : subject;
}

/**
 * The subject's IDENTITY text for the once-key: `subjectForLedger`'s blank fold
 * at FULL length. Same "blank names nothing" rule, minus the truncation that
 * makes two different long paths look identical (#5359).
 */
function subjectIdentity(value: unknown): string {
	const text = normalizeForLedger(value);
	return text.trim() === "" ? "unknown" : text;
}

function boundedKind(value: unknown): string {
	const kind = truncateForLedger(value);
	if (groups.has(kind) || kind === OVERFLOW_KIND) return kind;
	// Keep one slot available for all kinds beyond the cardinality bound.
	return groups.size < MAX_DISTINCT_KINDS - 1 ? kind : OVERFLOW_KIND;
}

export function getDegradationSummary(): DegradationGroup[] {
	const summary = [...groups.entries()].map(([kind, group]) => ({
		kind,
		count: group.count,
		droppedCount: group.count - group.entries.length,
		latestReasons: group.entries.map((entry) => ({ ...entry })),
	}));
	// Folded in at read time, not written into `groups` (#1970) — see the
	// `log-sink-write-failure` doc comment on `DegradationKind` for why this
	// kind never goes through `recordDegradation`.
	// #4689, same read-time fold: see the `path-identity-fallback` doc comment.
	const identityFallbacks = getPathIdentityFallbacks();
	if (identityFallbacks.length > 0) {
		summary.push({
			kind: "path-identity-fallback",
			count: identityFallbacks.reduce((total, row) => total + row.count, 0),
			droppedCount: 0,
			latestReasons: identityFallbacks.map((row) => ({
				subject: truncateForLedger(row.code),
				reason: truncateForLedger(
					`${row.count} fallback(s) to an ancestor identity; first: ${row.firstPath}`,
				),
			})),
		});
	}
	// #6166, the same read-time fold: see the `env-knob-invalid` doc comment.
	const invalidKnobs = getInvalidEnvKnobs();
	if (invalidKnobs.length > 0) {
		summary.push({
			kind: "env-knob-invalid",
			count: invalidKnobs.length,
			droppedCount: 0,
			latestReasons: invalidKnobs.map((knob) => ({
				subject: truncateForLedger(knob.name),
				reason: truncateForLedger(
					`"${knob.raw}" is not a ${knob.rule === "positive" ? "positive" : "non-negative"} whole number; the default applies`,
				),
			})),
		});
	}
	const sinkFailures = getSinkWriteFailures();
	if (sinkFailures.length > 0) {
		summary.push({
			kind: "log-sink-write-failure",
			count: sinkFailures.reduce((total, sink) => total + sink.droppedCount, 0),
			droppedCount: 0,
			latestReasons: sinkFailures.map((sink) => ({
				subject: truncateForLedger(sink.file),
				reason: truncateForLedger(
					`${sink.droppedCount} dropped write(s) after reopen-retry failed`,
				),
			})),
		});
	}
	// #2505, same read-time fold: a mid-session rotation is visible without
	// this module writing about it through the very sink family it is
	// reporting on — see the `log-sink-rotated` doc comment on
	// `DegradationKind`.
	const sinkRotations = getSinkRotations();
	const rotated = sinkRotations.filter((sink) => sink.rotationCount > 0);
	if (rotated.length > 0) {
		summary.push({
			kind: "log-sink-rotated",
			count: rotated.reduce((total, sink) => total + sink.rotationCount, 0),
			droppedCount: 0,
			latestReasons: rotated.map((sink) => ({
				subject: truncateForLedger(sink.file),
				reason: truncateForLedger(
					`${sink.rotationCount} rotation(s) at the configured byte bound`,
				),
			})),
		});
	}
	// A rotation the writer ATTEMPTED and could not complete is a different
	// fact from a rotation that happened, and the only signal that a sink is
	// growing past its bound right now (#2505 review F2).
	const rotateFailed = sinkRotations.filter((sink) => sink.failureCount > 0);
	if (rotateFailed.length > 0) {
		summary.push({
			kind: "log-sink-rotate-failed",
			count: rotateFailed.reduce((total, sink) => total + sink.failureCount, 0),
			droppedCount: 0,
			latestReasons: rotateFailed.map((sink) => ({
				subject: truncateForLedger(sink.file),
				reason: truncateForLedger(
					`${sink.failureCount} failed rotation attempt(s); this sink is growing past its byte bound`,
				),
			})),
		});
	}
	const optionConflicts = getSinkOptionConflicts();
	if (optionConflicts.length > 0) {
		summary.push({
			kind: "log-sink-option-conflict",
			count: optionConflicts.length,
			droppedCount: 0,
			latestReasons: optionConflicts.map((sink) => ({
				subject: truncateForLedger(sink.file),
				reason: truncateForLedger(
					"shared writer rotation options differed across module graphs; first writer retained ownership",
				),
			})),
		});
	}
	// #3721, same read-time fold: a refused truncation of a real-home log by a
	// test process is visible without writing a row through that sink.
	const truncateRefusals = getSinkTruncateRefusals();
	if (truncateRefusals.length > 0) {
		summary.push({
			kind: "log-sink-truncate-refused",
			count: truncateRefusals.reduce(
				(total, sink) => total + sink.refusedCount,
				0,
			),
			droppedCount: 0,
			latestReasons: truncateRefusals.map((sink) => ({
				subject: truncateForLedger(sink.file),
				reason: truncateForLedger(
					`${sink.refusedCount} truncate call(s) refused: a test process aimed them at the real ~/.pi-lens`,
				),
			})),
		});
	}
	// #2146, same read-time fold: process-singleton resets live in the leaf
	// module's own bounded log. One entry per family, so this group's count is
	// the number of families this build could not adopt, never an event tally.
	const singletonResets = getProcessSingletonResets();
	if (singletonResets.length > 0) {
		summary.push({
			kind: PROCESS_SINGLETON_RESET_KIND,
			count: singletonResets.length,
			droppedCount: 0,
			latestReasons: singletonResets.map((reset) => ({
				subject: truncateForLedger(reset.family),
				reason: truncateForLedger(reset.reason),
			})),
		});
	}
	// #2506, same read-time fold: `getGlobalPiLensLogDir()`'s probe-home redirect
	// fires at most once per process (see `probe-home-state.ts`), so this is a
	// presence check, not a tally.
	const probeHomeRedirect = getProbeHomeRedirectEvent();
	if (probeHomeRedirect) {
		summary.push({
			kind: "global-dir-probe-redirect",
			count: 1,
			droppedCount: 0,
			latestReasons: [
				{
					subject: truncateForLedger(probeHomeRedirect.probeHome),
					reason: truncateForLedger(
						"PI_LENS_HOME unset with cwd in an agent worktree/tmp probe context, or PILENS_PROBE=1 forced it; LOGS redirected away from the real home directory (tools, bin and instances.json are unaffected)",
					),
				},
			],
		});
	}
	const ignoreFileFailure = getProbeHomeIgnoreFileFailure();
	if (ignoreFileFailure) {
		summary.push({
			kind: "probe-home-ignore-file-failed",
			count: 1,
			droppedCount: 0,
			latestReasons: [
				{
					subject: truncateForLedger(ignoreFileFailure.probeHome),
					reason: truncateForLedger(
						`could not create the probe home or its .gitignore (${ignoreFileFailure.code})`,
					),
				},
			],
		});
	}
	return summary;
}

function isRenderableSummary(value: unknown): value is DegradationGroup[] {
	if (!Array.isArray(value)) return false;
	return value.every((group) => {
		if (group === null || typeof group !== "object") return false;
		const candidate = group as Partial<DegradationGroup>;
		return (
			typeof candidate.kind === "string" &&
			typeof candidate.count === "number" &&
			Array.isArray(candidate.latestReasons) &&
			candidate.latestReasons.every(
				(entry) =>
					entry !== null &&
					typeof entry === "object" &&
					typeof (entry as { subject?: unknown }).subject === "string" &&
					typeof (entry as { reason?: unknown }).reason === "string",
			)
		);
	});
}

/**
 * Kinds that record something the system did ON PURPOSE, correctly, and
 * that a reader only needs a tally of — never a call to action (#2505
 * review). A routine log rotation at the configured bound is the writer
 * working as designed; giving it the same warning marker a real
 * degradation gets trains the reader to ignore the marker. The FAILED
 * rotation is the line that has to stand out, so it is deliberately NOT
 * in this set.
 */
const INFORMATIONAL_DEGRADATION_KINDS: ReadonlySet<string> = new Set([
	"log-sink-rotated",
	// Project-scoped autofix dedupe is intentional, not a failed fixer (#4862).
	"deferred-autofix-duplicate-scope",
	// #2504 review round 8 (S1): both fire on the ordinary re-edit cadence
	// (a carry-forward window closing, or a session boundary) and are
	// self-healing -- the next turn's analysis or deferral re-observes the
	// file -- so a `⚠` overstates them the same way a routine log rotation
	// would.
	"actionable-warnings-inband-superseded",
	"actionable-warnings-deferred-superseded",
	// #2523: a hook await abandoned because the session is tearing down. The
	// teardown signal firing is the design working, so it is a tally; the
	// BUDGET blow-out (`hook-await-exceeded`) is the line that has to stand
	// out, and a caller's own Escape records nothing at all.
	"hook-await-abandoned",
	// #2524: can fire on a query that ultimately settles `ok` (see the kind's
	// doc comment above) and is frequent/self-healing by design — a `⚠` would
	// cry wolf on the sampler's ordinary best-effort data loss.
	"resource-sampler-scanner-escalated",
	// #1129: an ephemeral data dir for a tmp checkout is decision B working.
	"data-dir-ephemeral",
	// #2874: a successful legacy-directory migration is an upgrade tally, not
	// a call to action. The hash-only subject avoids exposing the project path.
	"data_dir_migrated",
	// #6568: the user already got the notice this row records.
	"legacy-data-dir-ignored",
	// #3498: a queued registry removal that landed is the retry working; the
	// `instance-registry-deregister-queued` beside it is the line that stands out.
	"instance-registry-child-removal-deferred",
	"instance-registry-deregister-landed",
	// #3813: a part the cap cut was kept pending for the next turn, which is
	// the cap and its re-offer working together; the agent's message carries
	// the "N held" note, and the ledger needs only the tally.
	"turn-end-sections-held",
	// #3952: both are the idle-eviction POLICY answering, not a timer that
	// failed. `lsp-idle-eviction` is the memory bound releasing a client that
	// respawns on the next request; `lsp-idle-eviction-declined` is the
	// declaration `resident` doing its job, once per server, so a
	// nominal session writes up to one row per `resident` server (the five
	// held indexers today, #5700). A `⚠` per server on every healthy session is
	// the cry-wolf shape #2505 rejected; the sibling that DOES stand out is a
	// measurement whose arm never reached the policy, and that one reads as a
	// missing row, not as a warning here.
	"lsp-idle-eviction",
	"lsp-idle-eviction-declined",
	// #5700: the open-document cap closing a cold document is the resident
	// budget working; the server reopens it on the next touch.
	"lsp-open-document-cap",
	// #5733: a group that outlived its leader at shutdown was SIGKILLed; the
	// ladder ending it is the design working.
	"held-group-outlived-leader",
]);

export function renderDegradationLines(
	summary: unknown = getDegradationSummary(),
): string[] {
	if (!isRenderableSummary(summary)) return [];
	if (summary.length === 0) return [];
	return [
		"Degradations:",
		...summary.map((group) => {
			if (INFORMATIONAL_DEGRADATION_KINDS.has(group.kind)) {
				return `  ${group.kind}: ${group.count}`;
			}
			const latest = group.latestReasons.at(-1);
			return `  ⚠ ${group.kind}: ${group.count}${latest ? ` — ${latest.subject}: ${latest.reason}` : ""}`;
		}),
	];
}

function debugLedgerFailure(operation: string, error: unknown): void {
	try {
		logExtension({
			subsystem: "degradation-ledger",
			level: "debug",
			message: `${operation} failed: ${error instanceof Error ? error.message : String(error)}`,
		});
	} catch {
		// Debug logging must not compromise the non-fatal telemetry contract.
	}
}

/** Session-boundary/test reset. */
export function resetDegradationLedger(): void {
	groups.clear();
	onceKeys.clear();
	tallies.clear();
	ledgerGeneration++;
	// #1970, catalog shape 17: the sink write-failure tally is a
	// process-lifetime latch too — it re-arms alongside the rest of the
	// ledger rather than surviving past the session that observed it.
	resetSinkWriteFailures();
	// #2505, same catalog shape 17 re-arm: a rotation tally recurs (new writes
	// keep crossing the bound), so clearing it costs nothing and a later
	// session re-observes the fact fresh.
	resetSinkRotations();
	// #4689, the same re-arm: an identity fallback recurs on the next key the
	// kernel refuses, so a later session re-observes it.
	resetPathIdentityFallbacks();
	// #2146 review F3: the OTHER pulled source, `getProcessSingletonResets()`,
	// deliberately does NOT re-arm here, and the difference from its neighbour
	// above is the point. A sink write failure recurs — new writes fail, so
	// clearing the tally costs nothing and a later session re-observes the
	// problem. A process-singleton reset happens once, at module-evaluation
	// time, and cannot recur: after it, the container holds only compatible
	// cells. Clearing it would show the fact in the first session's
	// `pilens_health` and hide it from every session after, which is exactly
	// when someone reads that line. The row is bounded independently of the
	// session (one entry per family, capped at 16), so leaving it costs a fixed
	// handful of lines and keeps a process-scope fact visible for the process's
	// life. Deliberate exception to catalog shape 17, not an oversight.
	//
	// `getProbeHomeRedirectEvent()` (#2506) is the same shape as the
	// process-singleton case above and for the same reason: the redirect is
	// resolved at most once per PROCESS (memoized in the `globalThis` slot
	// `probe-home-state.ts` owns, not a session-scoped one), so it cannot
	// recur within this process's life either — clearing it here would hide
	// the fact from every session after the first in the same probe process.
}

// Re-exported so every existing importer keeps its specifier. The value now
// lives in the `ledger-bounds.js` leaf (#2426), so a producer that only needs
// the BOUND does not have to import the ledger — and cannot be broken by a test
// that mocks it wholesale.
export { DEGRADATION_ENTRIES_PER_KIND };
export const DEGRADATION_MAX_DISTINCT_KINDS = MAX_DISTINCT_KINDS;
