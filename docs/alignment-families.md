# Alignment families

Nine user-facing ideas that pi-lens implements in more than one place. The same idea has drifted into different meanings before: PR #5011 found one ignore pattern read three ways. This file is the single list. The daily alignment routine reads it to pick a family, and `scripts/check-pr-body.mjs` reads it to validate the `Alignment:` line in `### Class sweep`.

## Families

The family name is the text before the first colon in the Family column. Names contain no comma. A PR body names them exactly as written here.

| # | Family | Start from |
|---|---|---|
| 1 | Path globs and their anchors: `ignore`, `rules.<id>.ignorePaths`, rule-file `ignores` / `ignore_paths`, scanner directory exclusions, any include/exclude list | `clients/file-utils.ts` (project ignore matcher), `clients/dispatch/rule-policy.ts`, `clients/dispatch/runners/yaml-rule-parser.ts`, `clients/tree-sitter-query-loader.ts` |
| 2 | Turn-off and deny keys: `lsp.disabledServers`, `lsp.servers.<id>.enabled`, `dispatch.disabledRunners`, `tools.<name>.enabled`, `rules.<id>.disable` / `select`, env kill switches | `clients/config-core/deny.ts`, `clients/config-schema.ts`, `clients/tool-config.ts` |
| 3 | Config tiers and nested owners: which readers resolve from the file's config owner and which from the workspace root; merge strategy per key | `clients/analysis-root.ts` (`resolveSessionConfigRoot`), `clients/config-core/resolve.ts`, `clients/config-core/merge.ts` |
| 4 | Verdict and coverage wording: clean, unconfirmed, unavailable, not checked, disabled; the same state worded differently on different surfaces | `clients/dispatch/coverage-notice.ts` (`buildCoverageNotice`), `clients/dispatch/dispatcher.ts`, `clients/dispatch/runners/lsp.ts`, the `lens_diagnostics` / `lsp_diagnostics` tool output |
| 5 | Tool parameter shapes across pi tools and MCP tools: names, defaults and accepted spellings of path / paths / scope / severity / wait parameters | `tools/shared.ts`, `tools/ast-grep-search.ts`, `tools/ast-grep-outline.ts`, `tools/ast-grep-replace.ts`, `tools/effective-config.ts`, `tools/lens-diagnostic-mark.ts`, `tools/lens-diagnostics.ts`, `tools/lsp-diagnostics.ts`, `tools/lsp-navigation.ts`, `tools/module-report.ts`, `tools/symbol-search.ts`, `mcp/server.ts`, `mcp/input-schema.ts`, `mcp/tool-arguments.ts` |
| 6 | Closed vocabularies: skip reasons (`RUNNER_SKIP_REASONS`), owner keys, degradation codes, `PILENS_CFG_*` diagnostic codes; one idea with two names, or one name with two meanings | `clients/config-diagnostic-codes.ts`, `clients/degradation-ledger.ts`, `tests/support/session-state-registry.ts` |
| 7 | Env tunables: `PI_LENS_*` variables, how each is parsed (int, bool, list), clamped and defaulted, and what an unparseable value does | `git grep -n "process.env.PI_LENS_" clients tools index.ts` |
| 8 | One object with different keys: a file, finding, session, turn, runner run, LSP document or blocker keyed by two spellings, or by a key that is not stable across its life (raw vs normalized path, URI vs path, display text, list position, a per-session counter) | `clients/path-keyed-map.ts` (`PathKeyedMap`), `clients/path-utils.ts` (the normalizers), `clients/finding-identity.ts`, `docs/invariants/`, `docs/defect-shapes.md` shape 1 |
| 9 | Tool config presence: whether tool X counts as configured for a file, answered by the tool policy (`hasXConfig` helpers), each runner's own gate, the formatter's explicit-config check and effective-config; where each looks, how far it walks, and what counts as config | `clients/tool-policy.ts`, `clients/tool-config-presence.ts`, `clients/formatters.ts`, `clients/effective-config.ts`, `clients/php-cs-fixer-config.ts`, `clients/dispatch/integration.ts`, `clients/dispatch/runners/ast-grep-napi.ts`, `clients/dispatch/runners/biome-check.ts`, `clients/dispatch/runners/credo.ts`, `clients/dispatch/runners/detekt.ts`, `clients/dispatch/runners/elixir-check.ts`, `clients/dispatch/runners/eslint.ts`, `clients/dispatch/runners/golangci-lint.ts`, `clients/dispatch/runners/javac.ts`, `clients/dispatch/runners/ktlint.ts`, `clients/dispatch/runners/mypy.ts`, `clients/dispatch/runners/oxlint.ts`, `clients/dispatch/runners/phpstan.ts`, `clients/dispatch/runners/shellcheck.ts`, `clients/dispatch/runners/shfmt.ts`, `clients/dispatch/runners/sqlfluff.ts`, `clients/dispatch/runners/stylelint.ts`, `clients/dispatch/runners/tflint.ts`, `clients/dispatch/runners/vale.ts`, `clients/dispatch/runners/yamllint.ts` |

## Machine-readable start-from rules

The rules are read from the PR's base revision, never the PR working tree, so a
PR cannot loosen its own check. When the base predates this section (the PR
that adds it), the committed HEAD revision is read instead, still never the
working tree.

Each rule gives path globs and, for a family whose globs are broad, a `seam`:
a JavaScript regular expression over the source with comments, string and
template text, and regular-expression text blanked by
`blankCommentsAndStrings`; template substitutions are lexed as code. A seam
match whose span touches an added line is a hit unless the whole match fits
the rule's `admit` expression. A rule with no seam counts every added
non-whitespace token in its globs, admitting only static
`import ... from "<literal>"` statements on blanked text, so any code,
punctuation or string added to a start-from file touches that family.

The check fails closed. A form it cannot resolve to an admitted literal, such
as a computed key, an alias, or a renamed member, is a hit. Env tunables reads
the environment seam: any `PI_LENS` text, and any `process` reference other
than a member read on another object (`x.process`, `x?.process`,
`x.process.killed`), `process.<member>`, or `process.env.<NAME>` with a
literal name outside `PI_LENS_*`. Bare `process`, `process.env`,
`globalThis.process.env`, and the spread `...process.env` hit. Known gaps:
an env helper called with a name bound on an unchanged line, a name built from
pieces that never spell `PI_LENS`, a change that only deletes lines, and files
outside the start-from globs.

```json
[
  {"family":"Path globs and their anchors","globs":["clients/file-utils.ts","clients/dispatch/rule-policy.ts","clients/dispatch/runners/yaml-rule-parser.ts","clients/tree-sitter-query-loader.ts"]},
  {"family":"Turn-off and deny keys","globs":["clients/config-core/deny.ts","clients/config-schema.ts","clients/tool-config.ts"]},
  {"family":"Config tiers and nested owners","globs":["clients/analysis-root.ts","clients/config-core/resolve.ts","clients/config-core/merge.ts"]},
  {"family":"Verdict and coverage wording","globs":["clients/dispatch/coverage-notice.ts","clients/dispatch/dispatcher.ts","clients/dispatch/runners/lsp.ts","tools/lens-diagnostics.ts","tools/lsp-diagnostics.ts"]},
  {"family":"Tool parameter shapes across pi tools and MCP tools","globs":["tools/shared.ts","tools/ast-grep-search.ts","tools/ast-grep-outline.ts","tools/ast-grep-replace.ts","tools/effective-config.ts","tools/lens-diagnostic-mark.ts","tools/lens-diagnostics.ts","tools/lsp-diagnostics.ts","tools/lsp-navigation.ts","tools/module-report.ts","tools/symbol-search.ts","mcp/server.ts","mcp/input-schema.ts","mcp/tool-arguments.ts"]},
  {"family":"Closed vocabularies","globs":["clients/config-diagnostic-codes.ts","clients/degradation-ledger.ts","tests/support/session-state-registry.ts"]},
  {"family":"Env tunables","globs":["clients/**/*.ts","tools/**/*.ts","index.ts"],"seam":"PI_LENS|(?:\\bglobalThis\\s*(?:\\?\\.)?\\s*\\.\\s*process\\b|(?:(?<!\\.)|(?<=\\.\\.))\\bprocess\\b)(?:\\s*\\??\\.\\s*env\\b(?:\\s*\\??\\.\\s*[A-Za-z_$][\\w$]*|\\s*(?:\\?\\.)?\\[)?|\\s*(?:\\?\\.)?\\[|\\s*\\??\\.\\s*[A-Za-z_$][\\w$]*)?","admit":"(?:globalThis\\s*(?:\\?\\.)?\\s*\\.\\s*)?process\\s*\\??\\.\\s*(?!env\\b)[A-Za-z_$][\\w$]*|(?:globalThis\\s*(?:\\?\\.)?\\s*\\.\\s*)?process\\s*\\??\\.\\s*env\\s*\\??\\.\\s*(?!PI_LENS)[A-Za-z_$][\\w$]*"},
  {"family":"One object with different keys","globs":["clients/path-keyed-map.ts","clients/path-utils.ts","clients/finding-identity.ts"]},
  {"family":"Tool config presence","globs":["clients/tool-policy.ts","clients/tool-config-presence.ts","clients/formatters.ts","clients/effective-config.ts","clients/php-cs-fixer-config.ts","clients/dispatch/integration.ts","clients/dispatch/runners/ast-grep-napi.ts","clients/dispatch/runners/biome-check.ts","clients/dispatch/runners/credo.ts","clients/dispatch/runners/detekt.ts","clients/dispatch/runners/elixir-check.ts","clients/dispatch/runners/eslint.ts","clients/dispatch/runners/golangci-lint.ts","clients/dispatch/runners/javac.ts","clients/dispatch/runners/ktlint.ts","clients/dispatch/runners/mypy.ts","clients/dispatch/runners/oxlint.ts","clients/dispatch/runners/phpstan.ts","clients/dispatch/runners/shellcheck.ts","clients/dispatch/runners/shfmt.ts","clients/dispatch/runners/sqlfluff.ts","clients/dispatch/runners/stylelint.ts","clients/dispatch/runners/tflint.ts","clients/dispatch/runners/vale.ts","clients/dispatch/runners/yamllint.ts"]}
]
```

## What touches means

A change touches a family when it adds or edits a member of that family. Naming a family does not ask for a fix; it tells the reviewer and the alignment routine which meanings this change could move. Moving a member to the meaning its siblings already use still counts as touching it. Adding code or text to a family's start-from file counts too, because the check cannot tell a renamed member from an unrelated line. A change that touches no member writes `none: <reason>`, with a reason of at least 12 characters.

1. **Path globs and their anchors.** Touched when the change adds or edits one of these: `ignore`, `rules.<id>.ignorePaths`, rule-file `ignores` / `ignore_paths`, scanner directory exclusions, any include/exclude list.
2. **Turn-off and deny keys.** Touched when the change adds or edits one of these: `lsp.disabledServers`, `lsp.servers.<id>.enabled`, `dispatch.disabledRunners`, `tools.<name>.enabled`, `rules.<id>.disable` / `select`, env kill switches.
3. **Config tiers and nested owners.** Touched when the change adds or edits one of these: which readers resolve from the file's config owner and which from the workspace root; merge strategy per key.
4. **Verdict and coverage wording.** Touched when the change adds or edits one of these: clean, unconfirmed, unavailable, not checked, disabled; the same state worded differently on different surfaces.
5. **Tool parameter shapes across pi tools and MCP tools.** Touched when the change adds or edits one of these: names, defaults and accepted spellings of path / paths / scope / severity / wait parameters.
6. **Closed vocabularies.** Touched when the change adds or edits one of these: skip reasons (`RUNNER_SKIP_REASONS`), owner keys, degradation codes, `PILENS_CFG_*` diagnostic codes; one idea with two names, or one name with two meanings.
7. **Env tunables.** Touched when the change adds or edits one of these: `PI_LENS_*` variables, how each is parsed (int, bool, list), clamped and defaulted, and what an unparseable value does.
8. **One object with different keys.** Touched when the change adds or edits one of these: a key, map, cache or record that identifies a file, finding, session, turn, runner run, LSP document or blocker.
9. **Tool config presence.** Touched when the change adds or edits one of these: a config-file check, walk or stop rule that decides whether a linter, formatter or runner counts as configured.
