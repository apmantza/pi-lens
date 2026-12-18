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
  answer stays unconfirmed past the server's wait budget (#6230 L2: no general
  lapse; skipped or coalesced answers read unconfirmed).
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
