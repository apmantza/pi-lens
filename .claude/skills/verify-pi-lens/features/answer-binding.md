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

- **Goal, `slow-answer`:** tinymist (version-less); a clean write whose
  compile outlasts its wait, then a slow dirty write. The clean write's late
  answer pairs with the dirty write's send, so the dirty check may read
  "confirmed clean" (the `BacklogBurst` residual); otherwise it reads timed out
  or its own finding.
- **Goal, `burst-finding`:** tinymist (version-less); a dirty and a clean write
  checked at once. The dirty write's finding arriving after the clean write's
  send pairs with that send, so the clean check may read that finding as its
  answer (the `BacklogBurst` `FreshFinding` residual); otherwise it reads timed
  out or its own clean answer.
- **Goal, `silence-refused`:** marksman (silent on clean, version-less); a
  clean write answered only after the dirty write was sent. The late clean
  answer pairs with the dirty write's send, so the dirty check may read
  "confirmed clean" (the `BacklogBurst` residual); a preserved older answer
  still refuses the silence fallback.

The no-confirmed-clean goal holds only for versioned servers; for these
version-less drives the scenario asserts the arrival-allowed verdict.

Knobs: `VERIFY_TYPST_LOOP` (16000000; tinymist compiles about 1.5 s per 10
million), `VERIFY_TYPST_LOOP_MEDIUM`, `VERIFY_TYPST_LOOP_SMALL`,
`VERIFY_MARKDOWN_SECTIONS` (5000).

## Gotchas

- `silence-refused` writes `~/.pi-lens/config.json` with
  `lsp.queryMaxFileLines: 40000` under the drive's pinned HOME: the probe tool
  refuses a document over 5000 lines otherwise.
- The expectation is that each check lands on an arrival-allowed verdict
  (answered, reported, or timed out); see the Goals for the version-less
  residual.
- The compile times are host-dependent: on a faster host raise the loop knobs
  until the A check reads "check timed out".
- `burst-finding` is load-sensitive: at host load 12.6 the clean B's own
  answer outlasted its wait, and B reported A's finding at its deadline. That
  is the accepted slow-clean phantom (I1: a finding stands), not a binding
  defect. Read `/proc/loadavg` before calling a FAIL, and re-run at a lower
  load.
