# SonarCloud per-file rule ignores

SonarCloud analysis runs from CI since #6266: the `SonarCloud scan (advisory)` job of `ci.yml` reads `sonar-project.properties`, which replaced `.sonarcloud.properties` (the file automatic analysis read, and the only one it read). Automatic analysis took only single-value keys, so it could not read `sonar.issue.ignore.multicriteria` (#6253). The scan can; the 71 rule and file pairs below still live in the SonarCloud project settings, which a maintainer enters by hand, and those settings apply to the CI scan. This file is the repository's record of what those settings hold. Change both together.

The project settings also hold what the properties file does not override. `sonar.exclusions` is restated in the file (it adds `vitest.config.ts`), so the file's value is the live one.

The scan runs only when the repository secret `SONAR_TOKEN` is present. A fork or Dependabot pull request has none and skips the scan.

## Where the settings live

In SonarCloud, open the project, then **Administration**, **General Settings**, **Analysis Scope**. Under **Ignore Issues on Multiple Criteria**, add one row per pair. Put the rule key in **Rule Key Pattern** and the path in **File Path Pattern**, both exactly as the table writes them.

Reliability and security rules (S8786, S2871, S1751) stay on everywhere. A `NOSONAR` comment with a reason suppresses each remaining finding on its own line, and the scanner reads it. Only the style rules below, and S3923 on one file, stay off per file.

## Pairs

| Rule key | File path | Reason |
| --- | --- | --- |
| `typescript:S2310` | `clients/bash-file-access.ts` | A tokenizer cursor is advanced by its own loop on purpose. |
| `typescript:S2310` | `clients/git-guard.ts` | A tokenizer cursor is advanced by its own loop on purpose. |
| `typescript:S2310` | `clients/path-utils.ts` | A tokenizer cursor is advanced by its own loop on purpose. |
| `typescript:S2310` | `clients/tool-config-presence.ts` | A tokenizer cursor is advanced by its own loop on purpose. |
| `typescript:S3923` | `clients/runtime-turn.ts` | Two branches deliver a late primary and a late auxiliary finding with identical code under two `@delivery-surface` markers that the delivery-surface census reads; no mutation of the `if` can fail a test, so a line suppression would add a row nothing can red. |
| `typescript:S7503` | `clients/dispatch/integration.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/dispatch/runners/utils/runner-helpers.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/formatters.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/installer/index.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/installer/managed-tool-refresh.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/lsp/client-registry.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/lsp/client.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/lsp/config.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/lsp/document-drift.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/lsp/index.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/path-globs.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/sg-runner.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `clients/tree-sitter-query-loader.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `index.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7503` | `tools/activate-tools.ts` | An async signature is the interface: callers await a Promise whether or not the body awaits. |
| `typescript:S7737` | `clients/lsp/aggregation.ts` | A read-only default object literal is built per call on purpose; the callee never keeps it. |
| `typescript:S7737` | `clients/review-graph/builder.ts` | A read-only default object literal is built per call on purpose; the callee never keeps it. |
| `typescript:S7737` | `clients/rules-scanner.ts` | A read-only default object literal is built per call on purpose; the callee never keeps it. |
| `typescript:S7737` | `clients/runtime-context.ts` | A read-only default object literal is built per call on purpose; the callee never keeps it. |
| `typescript:S7737` | `tools/lens-diagnostics.ts` | A read-only default object literal is built per call on purpose; the callee never keeps it. |
| `typescript:S7737` | `tools/lsp-diagnostics.ts` | A read-only default object literal is built per call on purpose; the callee never keeps it. |
| `typescript:S7758` | `clients/ast-grep-client.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/ast-grep-tool-logger.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/bash-file-access.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/config-core/records.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/dispatch/runners/ast-grep-napi.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/dispatch/runners/dotnet-build.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/generated-artifacts.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/gzip-stage-write.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/host-edit-normalize.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/installer/index.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/lsp/client.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/lsp/content-scan.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/lsp/edits.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/lsp/index.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/oldtext-autopatch.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/read-guard.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `clients/runtime-turn.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `mcp/analyze-cli.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `tools/ast-grep-replace.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7758` | `tools/ast-grep-search.ts` | The scans work in UTF-16 code units on purpose (a lone surrogate must stay one unit), so `codePointAt` would change what they see. |
| `typescript:S7767` | `clients/hashline-anchor.ts` | XXH32 needs an int32 wrap of a sum, not truncation; a bitwise OR with 0 is that wrap. |
| `typescript:S7773` | `clients/ast-grep-rule-manager.ts` | `parseInt`, `parseFloat` and `NaN` as globals are the same functions as the `Number` members; a spelling preference. |
| `typescript:S7773` | `clients/dispatch/runners/dart-analyze.ts` | `parseInt`, `parseFloat` and `NaN` as globals are the same functions as the `Number` members; a spelling preference. |
| `typescript:S7773` | `clients/dispatch/runners/htmlhint.ts` | `parseInt`, `parseFloat` and `NaN` as globals are the same functions as the `Number` members; a spelling preference. |
| `typescript:S7773` | `clients/dispatch/runners/oxlint.ts` | `parseInt`, `parseFloat` and `NaN` as globals are the same functions as the `Number` members; a spelling preference. |
| `typescript:S7773` | `clients/dispatch/runners/utils/diagnostic-parsers.ts` | `parseInt`, `parseFloat` and `NaN` as globals are the same functions as the `Number` members; a spelling preference. |
| `typescript:S7773` | `clients/persistent-reverify.ts` | `parseInt`, `parseFloat` and `NaN` as globals are the same functions as the `Number` members; a spelling preference. |
| `typescript:S7773` | `clients/smells-rollup.ts` | `parseInt`, `parseFloat` and `NaN` as globals are the same functions as the `Number` members; a spelling preference. |
| `typescript:S7781` | `clients/dispatch/runners/phpstan.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/dispatch/runners/spotbugs.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/dispatch/utils/format-utils.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/file-utils.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/formatters.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/hashline-anchor.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/host-edit-normalize.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/installer/index.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/lsp/launch.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/path-utils.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/read-guard-tool-lines.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/read-guard.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/runtime-tool-call.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/safe-spawn.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/scratch-tree-policy.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `clients/test-runner-client.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
| `typescript:S7781` | `tools/ast-grep-search.ts` | `replaceAll` is a style preference; the censuses that pin the path-key and line-ending folds count the regex spelling (#1193, #6167), and the other sites are equal either way. |
