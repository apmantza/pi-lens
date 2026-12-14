# Alignment families

Nine user-facing ideas that pi-lens implements in more than one place. The same idea has drifted into different meanings before: PR #5011 found one ignore pattern read three ways. This file is the single list. The daily alignment routine reads it to pick a family, and `scripts/check-pr-body.mjs` reads it to validate the `Alignment:` line in `### Class sweep`.

## Families

The family name is the text before the first colon in the Family column. Names contain no comma. A PR body names them exactly as written here.

| # | Family | Start from |
|---|---|---|
| 1 | Path globs and their anchors: `ignore`, `rules.<id>.ignorePaths`, rule-file `ignores` / `ignore_paths`, scanner directory exclusions, any include/exclude list | `clients/file-utils.ts` (project ignore matcher), `clients/dispatch/rule-policy.ts`, `clients/dispatch/runners/yaml-rule-parser.ts`, `clients/tree-sitter-query-loader.ts` |
| 2 | Turn-off and deny keys: `lsp.disabledServers`, `dispatch.disabledRunners`, `tools.<name>.enabled`, `rules.<id>.disable` / `select`, env kill switches | `clients/config-core/deny.ts`, `clients/config-schema.ts`, `clients/tool-config.ts` |
| 3 | Config tiers and nested owners: which readers resolve from the file's config owner and which from the workspace root; merge strategy per key | `clients/analysis-root.ts` (`resolveSessionConfigRoot`), `clients/config-core/resolve.ts`, `clients/config-core/merge.ts` |
| 4 | Verdict and coverage wording: clean, unconfirmed, unavailable, not checked, disabled; the same state worded differently on different surfaces | `clients/dispatch/dispatcher.ts` (`buildCoverageNotice`), `clients/dispatch/runners/lsp.ts`, the `lens_diagnostics` / `lsp_diagnostics` tool output |
| 5 | Tool parameter shapes across pi tools and MCP tools: names, defaults and accepted spellings of path / paths / scope / severity / wait parameters | `tools/`, `clients/mcp/` |
| 6 | Closed vocabularies: skip reasons (`RUNNER_SKIP_REASONS`), owner keys, degradation codes, `PILENS_CFG_*` diagnostic codes; one idea with two names, or one name with two meanings | `clients/config-diagnostic-codes.ts`, `clients/degradation-ledger.ts`, `tests/support/session-state-registry.ts` |
| 7 | Env tunables: `PI_LENS_*` variables, how each is parsed (int, bool, list), clamped and defaulted, and what an unparseable value does | `git grep -n "process.env.PI_LENS_" clients tools index.ts` |
| 8 | One object with different keys: a file, finding, session, turn, runner run, LSP document or blocker keyed by two spellings, or by a key that is not stable across its life (raw vs normalized path, URI vs path, display text, list position, a per-session counter) | `clients/path-keyed-map.ts` (`PathKeyedMap`), `clients/path-utils.ts` (the normalizers), `clients/finding-identity.ts`, `docs/invariants/`, `docs/defect-shapes.md` shape 1 |
| 9 | Tool config presence: whether tool X counts as configured for a file, answered by the tool policy (`hasXConfig` helpers), each runner's own gate, the formatter's explicit-config check and effective-config; where each looks, how far it walks, and what counts as config | `clients/tool-policy.ts` (`getLinterPolicyForCwd`, the `hasXConfig` helpers), `clients/dispatch/runners/`, `clients/formatters.ts`, `clients/effective-config.ts`; known divergences are #5408 |

## Machine-readable start-from rules

Each rule gives path globs and a positive JavaScript regular expression over
comment-and-string-blanked source. A match must touch an added line.
Template literal text is blanked, but its substitution expressions are code. References used as aliases or arguments
match; differently named concepts outside these selectors do not. These are
start-from rules, not a complete semantic census of each family.

```json
[
  {"family":"Path globs and their anchors","globs":["clients/file-utils.ts","clients/dispatch/rule-policy.ts","clients/dispatch/runners/yaml-rule-parser.ts","clients/tree-sitter-query-loader.ts"],"needle":"\\b(ignore|ignorePaths|ignores|ignore_paths)\\b"},
  {"family":"Turn-off and deny keys","globs":["clients/config-core/deny.ts","clients/config-schema.ts","clients/tool-config.ts"],"needle":"\\b(disabled[A-Za-z0-9_]*|enabled|disable|select)\\b"},
  {"family":"Config tiers and nested owners","globs":["clients/analysis-root.ts","clients/config-core/resolve.ts","clients/config-core/merge.ts"],"needle":"\\b(resolveSessionConfigRoot|mergeConfig|configOwner|merge)\\b"},
  {"family":"Verdict and coverage wording","globs":["clients/dispatch/dispatcher.ts","clients/dispatch/runners/lsp.ts","tools/lens-diagnostics.ts","tools/lsp-diagnostics.ts"],"needle":"\\b(buildCoverageNotice|unconfirmed|unavailablePrimaries|unavailable)\\b"},
  {"family":"Tool parameter shapes across pi tools and MCP tools","globs":["tools/**/*.ts","clients/mcp/**/*.ts"],"needle":"\\b(path|paths|scope|severity|wait)\\s*:"},
  {"family":"Closed vocabularies","globs":["clients/config-diagnostic-codes.ts","clients/degradation-ledger.ts","tests/support/session-state-registry.ts"],"needle":"\\b(RUNNER_SKIP_REASONS|PILENS_CFG_[A-Z0-9_]+|DEGRADATION_CODES|kind)\\b"},
  {"family":"Env tunables","globs":["clients/**/*.ts","tools/**/*.ts","index.ts"],"needle":"\\bPI_LENS_[A-Z0-9_]+\\b"},
  {"family":"One object with different keys","globs":["clients/path-keyed-map.ts","clients/path-utils.ts","clients/finding-identity.ts"],"needle":"\\b(PathKeyedMap|normalizeMapKey|normalizeEphemeralMapKey|findingIdentity)\\b"},
  {"family":"Tool config presence","globs":["clients/tool-policy.ts","clients/dispatch/runners/**/*.ts","clients/formatters.ts","clients/effective-config.ts"],"needle":"\\b(has[A-Za-z]+Config|getLinterPolicyForCwd)\\b"}
]
```

## What touches means

A change touches a family when it adds or edits a member of that family. Naming a family does not ask for a fix; it tells the reviewer and the alignment routine which meanings this change could move. Moving a member to the meaning its siblings already use still counts as touching it. A change that touches no member writes `none: <reason>`, with a reason of at least 12 characters.

1. **Path globs and their anchors.** Touched when the change adds or edits one of these: `ignore`, `rules.<id>.ignorePaths`, rule-file `ignores` / `ignore_paths`, scanner directory exclusions, any include/exclude list.
2. **Turn-off and deny keys.** Touched when the change adds or edits one of these: `lsp.disabledServers`, `dispatch.disabledRunners`, `tools.<name>.enabled`, `rules.<id>.disable` / `select`, env kill switches.
3. **Config tiers and nested owners.** Touched when the change adds or edits one of these: which readers resolve from the file's config owner and which from the workspace root; merge strategy per key.
4. **Verdict and coverage wording.** Touched when the change adds or edits one of these: clean, unconfirmed, unavailable, not checked, disabled; the same state worded differently on different surfaces.
5. **Tool parameter shapes across pi tools and MCP tools.** Touched when the change adds or edits one of these: names, defaults and accepted spellings of path / paths / scope / severity / wait parameters.
6. **Closed vocabularies.** Touched when the change adds or edits one of these: skip reasons (`RUNNER_SKIP_REASONS`), owner keys, degradation codes, `PILENS_CFG_*` diagnostic codes; one idea with two names, or one name with two meanings.
7. **Env tunables.** Touched when the change adds or edits one of these: `PI_LENS_*` variables, how each is parsed (int, bool, list), clamped and defaulted, and what an unparseable value does.
8. **One object with different keys.** Touched when the change adds or edits one of these: a key, map, cache or record that identifies a file, finding, session, turn, runner run, LSP document or blocker.
9. **Tool config presence.** Touched when the change adds or edits one of these: a config-file check, walk or stop rule that decides whether a linter, formatter or runner counts as configured.
