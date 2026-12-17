# Edit-check latency

The warm edit-check of a push server that publishes with no `version`: how
long `pilens_analyze` takes after each write, and whether it reports the
finding of the bytes on disk. The publish-version reading
(`readStoredAnswer` in `clients/lsp/diagnostic-evidence.ts`, #6230) decides
which publication answers which send. Scenario:
`scripts/scenarios/lsp-edit-check.mjs`.

## Sub-features

- A version-less publication answers the latest send only when the send
  backlog attributes it (#6230 PUBLISH_VERSION).
- A clean-to-clean change that typescript-language-server and marksman never
  answer lapses after the server's wait budget.
- yaml-language-server and intelephense publish once for a burst of two
  sends; the diagnostics fence's reply proves the publication answers the
  latest one.

## How to get to it (user POV)

An agent writes a file several times in a row, sometimes twice in quick
succession. Each check reports the current bytes, and none takes longer than
it did before the reading changed.

## Driving it with the MCP layer

Needs the servers on PATH, with nothing downloaded:
`VERIFY_SERVER_PATH=<dirs holding typescript-language-server,
yaml-language-server, marksman>` and `PI_LENS_DISABLE_TOOL_INSTALL=1`.

`node $S/verify.mjs drive lsp-edit-check <variant>`, with `$S` the scripts
directory from SKILL.md's Launch. Every variant runs the same sequence. Every
check must report the bytes it was asked about, and every clean check must be
confirmed: its LSP runner status in the result's JSON block is `succeeded`,
not `skipped` (a wait that expired with no answer).

- Eight steps, dirty and clean, two of them clean-to-clean.
- A burst: the second write lands while the first check runs; the later
  check reports no finding and is confirmed.
- Three more steps after the burst.

The variants:

- **Goal, `typescript`:** typescript-language-server on `src/main.ts`; it
  publishes nothing for a clean-to-clean change, so the owed send lapses.
- **Goal, `yaml`:** yaml-language-server on `conf.yaml`; it publishes once
  for the burst, and the fence's reply attributes that publication.
- **Goal, `markdown`:** marksman on `doc.md`, a version-less server with no
  fence.

The `latency <variant>:` line lists each step's milliseconds (`+` finding
  reported, `-` none). Run the same drive with `--tree` on the base commit and
  compare the lines.

## Gotchas

- The verdict counts findings and confirmation, not latency: a regression shows in
  the `latency` line and in `lsp-empty-publish-unattributed` or
  `lsp-diagnostics-timeout` rows in the evidence home's `latency.log`.
- typescript checks are confirmed through `typescript.tsserverRequest`, so
  its push wait shows less in the totals than yaml's.

## Answer binding: an answer slower than the next send

Scenario: `scripts/scenarios/lsp-answer-binding.mjs` (#6230 slice 2). Each
variant makes one answer land after the next write was sent, and checks
through `pilens_diagnostics source=lsp` (the dispatcher has no typst runner,
and `pilens_analyze` skips LSP on a document this large).

- **`slow-answer`** (tinymist): a clean write whose compile outlasts its
  wait, then a slow dirty write. The dirty check must not read
  "confirmed clean".
- **`burst-finding`** (tinymist): a dirty and a clean write checked at once.
  The clean check must not report the dirty one's finding.
- **`silence-refused`** (marksman, silent on clean): a clean write answered
  only after the dirty write was sent. The dirty check must not read
  "confirmed clean" from the silence fallback.

Servers on PATH as above (tinymist 0.15.14, marksman 2026-02-08 measured).
Knobs: `VERIFY_TYPST_LOOP` (16000000; tinymist compiles about 1.5 s per 10
million), `VERIFY_TYPST_LOOP_MEDIUM`, `VERIFY_TYPST_LOOP_SMALL`,
`VERIFY_MARKDOWN_SECTIONS` (5000).

Gotchas:

- `silence-refused` writes `~/.pi-lens/config.json` with
  `lsp.queryMaxFileLines: 40000` under the drive's pinned HOME: the probe tool
  refuses a document over 5000 lines otherwise.
- tinymist publishes a didOpen up to three times, the last about 380 ms
  later; that receipt is what bound to the next send on the base.
- An unconfirmed check reads "check timed out", the safe verdict; the
  expectation is only that no check reads a wrong one.
