# Answer binding: an answer slower than the next send

Which send a version-less publication answers when an answer lands after the
next write was sent (#6230 L2). The send ledger and the stored-answer reading
(`readStoredAnswer` in `clients/lsp/diagnostic-evidence.ts`) decide it.
Scenario: `scripts/scenarios/lsp-answer-binding.mjs`.

## Sub-features

- A receipt answers no send made after it arrived (tinymist publishes a
  didOpen up to three times, the last about 380 ms later).
- An in-order send is never credited as lost at the wait budget. A
  version-less receipt pairs to the send ordinal current when it arrives; an
  older owed send stays unanswered without making the receipt unattributed.
  A late answer arriving after a later send therefore pairs to that later send
  and can settle it: the `BacklogBurst` residual, an earlier edit's answer
  arriving after the touch send settling the touch.
- Only a receipt stored before a later send (a preserved older pairing) or a
  declared out-of-order or republish mark reads unattributed.
- A finding whose send binding is unattributed is listed but settles no wait,
  and a refused empty answer does not clear the silence check.

## How to get to it (user POV)

An agent writes a file whose check takes longer than the wait (a large typst
or markdown document), then writes it again. On the current-answer paths no
check reads "confirmed clean" for dirty bytes, and an unattributed earlier
write's finding never settles a later check's wait; it may stay listed while
that check reads "check timed out", the safe verdict (I1). A version-less
answer arriving after the later send pairs to that send (the `BacklogBurst`
residual), so an earlier edit's late answer can settle the later check; only a
preserved older receipt or a declared mark reads unattributed.

## Driving it with the MCP layer

Needs the servers on PATH, with nothing downloaded:
`VERIFY_SERVER_PATH=<dirs holding tinymist and marksman>` and
`PI_LENS_DISABLE_TOOL_INSTALL=1` (measured: tinymist 0.15.14, marksman
2026-02-08). Each check is `pilens_diagnostics source=lsp`: the dispatcher has
no typst runner, and `pilens_analyze` skips LSP on a document this large.

`node $S/verify.mjs drive lsp-answer-binding <variant>`, with `$S` the scripts
directory from SKILL.md's Launch.

- **Goal, `slow-answer`:** tinymist refuses a dirty B confirmed clean when A
  already read clean. A reported B must name `undefinedfn2`, never warm's
  `undefinedfn0`. Arrival pairing evidence is unavailable, so the variant
  reports INCONCLUSIVE even when these refusal checks pass.
- **Goal, `slow-answer-versioned`:** jedi refuses a dirty B confirmed clean.
  B's diagnostic must contain the line-3 SyntaxError; warm's error is on line 1.
  The run must prove a publication carried a version. Current evidence only
  records send versions, so the variant reports INCONCLUSIVE.
- **Goal, `burst-finding`:** tinymist must list `undefinedfn2` in A or B.
  The warm finding cannot substitute for the dirty revision's finding.
  Arrival pairing evidence is unavailable, so the variant reports INCONCLUSIVE.
- **Goal, `burst-finding-versioned`:** jedi must list the line-3 SyntaxError in
  A or B, and B must not report A's finding as its verdict. Coverage prose
  cannot satisfy the diagnostic check. Publication versions are unavailable
  in the run's evidence, so the variant reports INCONCLUSIVE.
- **Goal, `silence-refused`:** marksman refuses stale confirmed-clean B and
  requires `nope-2` when B reports a finding. After graceful shutdown drains
  the logger, the drive reads this run's pinned `PI_LENS_HOME/latency.log`.
  A silence confirmation during B's clean result fails. Without positive
  arrival pairing evidence, the variant reports INCONCLUSIVE, including when
  A timed out and B read clean. The preserved-answer timeout still requires
  `lsp-empty-publish-unattributed`.

Knobs: `VERIFY_TYPST_LOOP` (16000000; tinymist compiles about 1.5 s per 10
million), `VERIFY_TYPST_LOOP_MEDIUM`, `VERIFY_TYPST_LOOP_SMALL`,
`VERIFY_MARKDOWN_SECTIONS` (5000).

## Gotchas

- `silence-refused` writes a drive-local config with
  `lsp.queryMaxFileLines: 40000` under the drive's pinned HOME: the probe tool
  refuses a document over 5000 lines otherwise.
- A refused outcome is FAIL; missing distinguishing evidence is INCONCLUSIVE
  (exit 3), never PASS. These drives currently cannot certify arrival pairing
  or versioned publication: the latency sink records sends, but does not
  record those servers' publication versions or stored-answer pairings.
  The driver retains the drained latency rows and tool output as evidence.
- The Python finding matcher requires `SyntaxError:`; auxiliary coverage
  `INCOMPLETE` is not a diagnostic. Own-finding checks require revision 2's
  marker or line, so a warm finding cannot pass as B's.
- The compile times are host-dependent: on a faster host raise the loop knobs
  until the A check reads "check timed out".
- `burst-finding` is load-sensitive: at host load 12.6 the clean B's own
  answer outlasted its wait, and B reported A's finding at its deadline. That
  is the accepted slow-clean phantom (I1: a finding stands), not a binding
  defect. Read `/proc/loadavg` before calling a FAIL, and re-run at a lower
  load.
