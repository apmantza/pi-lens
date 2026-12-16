# SonarCloud rule ignores

SonarCloud automatic analysis does not read `sonar.issue.ignore.multicriteria` from `.sonarcloud.properties` (#6253), because that file takes only single-value keys. The rule ignores therefore live in the SonarCloud project settings, which a maintainer enters. This file is the repository's record of what those settings hold: 19 rows, 17 whole-project rules and 2 per-file rows. Change both together.

Since #6266 the nightly workflow `sonar-coverage.yml` also scans, reading `sonar-project.properties`, after it measures the Unit suite under coverage. The project settings apply to both routes. SonarCloud refuses the CI scan while automatic analysis is on, so a maintainer switches automatic analysis off (Administration, Analysis Method) and then deletes `.sonarcloud.properties`; until then the two properties files carry the same keys. After the switch the only analysis is the nightly one on master: no pull request is analysed. The scan runs only when the repository secret `SONAR_TOKEN` is present, on the schedule or on master.

## Why whole-project ignores

The first choice was a custom quality profile that turns these rules off. SonarCloud refused to assign it on this organization's plan ("Organization ... is not allowed to perform this action"), so whole-project multi-criteria ignores stand in for it. They replace the 71 per-file rows this file held before. A per-file row names one path, so a file added later gets no row and reports the same findings again. A `**/*` row matches every file, including new ones.

## Where the settings live

In SonarCloud, open the project, then **Administration**, then **General Settings**, then **Analysis Scope**, then the **Issues** group. Under **Ignore Issues on Multiple Criteria**, add one row per entry in the tables below. Put the rule key in **Rule Key Pattern** and the path in **File Path Pattern**, both exactly as the tables write them.

Reliability and security rules (S8786, S2871, S1751) stay on everywhere. A `NOSONAR` comment with a reason suppresses each remaining finding on its own line, and automatic analysis reads it. The rules in the first table stay off for the whole project. S3923 and S7767 stay off in one file each, as the second table shows.

## Whole-project ignores

Each row applies to every file, so its file path pattern is `**/*`.

| Rule key | File path | Reason |
| --- | --- | --- |
| `typescript:S1135` | `**/*` | Nine of the 11 open hits use the word TODO in prose about the TODO scanner or its baseline, and the other two name vitest's `test.todo` and a search-term example; none is an open task. |
| `typescript:S2310` | `**/*` | All 14 open hits sit in four tokenizer files, and 13 of them are an `i = end` skip over a quoted or escaped span; a `while` rewrite would be worse. |
| `typescript:S4782` | `**/*` | An optional property typed with an explicit undefined lets callers forward a possibly undefined value under `exactOptionalPropertyTypes`; removing it gains nothing and blocks the strict-optional spike. |
| `typescript:S6353` | `**/*` | `[0-9]` and `\d`, and `[A-Za-z0-9_]` and `\w`, match the same characters in JS; the explicit classes read as intent. |
| `typescript:S6582` | `**/*` | Short-circuit checks such as `record && record.client === x` equal the optional-chain form, and one generation-equality gate reads better spelled out. |
| `typescript:S7503` | `**/*` | The async signature is the interface: LSP request handlers, `pi.on` handlers, and `Promise<boolean>` returns depend on it. |
| `typescript:S7718` | `**/*` | `failure` and `refusal` are chosen names, since a refused syscall is not a generic error. |
| `typescript:S7737` | `**/*` | Most flagged parameters have required fields, so a caller cannot pass a partial object and lose the other defaults; the one `Record<string, unknown>` site (`tools/lens-diagnostics.ts`) has two callers that pass `undefined` or an object with `mode` set. |
| `typescript:S7755` | `**/*` | `arr[arr.length - 1]` is typed `T` under the repo's tsconfig, while `.at(-1)` returns a possibly undefined value that two sites would need to guard. |
| `typescript:S7758` | `**/*` | The scans work in UTF-16 code units, so `codePointAt` would change what they see. |
| `typescript:S7763` | `**/*` | Half the sites also use the import locally, so an `export ... from` line would add a second import. |
| `typescript:S7765` | `**/*` | Some sites use `.some` as a typed narrowing guard that `.includes` would reject on a literal-union tuple; the rest are one-token nits. |
| `typescript:S7773` | `**/*` | `parseInt`, `parseFloat` and `NaN` as globals are the same functions and values as their `Number` members; this is a spelling preference. |
| `typescript:S7776` | `**/*` | The lists hold 3 to 15 constants, so a `Set` gains nothing measurable and changes no verdict. |
| `typescript:S7778` | `**/*` | One call per line keeps each entry's diff and comment separate, so combining the calls gains nothing. |
| `typescript:S7780` | `**/*` | Doubled backslashes in Windows paths and regex strings are cosmetic and carry no behaviour. |
| `typescript:S7781` | `**/*` | `replace` with a global regex and `replaceAll` are equal; the path-key census (#1193) counts only the regex spelling. |

## Per-file ignores

| Rule key | File path | Reason |
| --- | --- | --- |
| `typescript:S3923` | `clients/runtime-turn.ts` | The one open site is deliberate: two `@delivery-surface` surfaces (five marker comments) that the census reads. S3923 is a BUG rule that finds real defects elsewhere, so it stays on in every other file. |
| `typescript:S7767` | `clients/hashline-anchor.ts` | All 18 open hits are XXH32 int32 wraps, which `Math.trunc` would get wrong, and the anchor vectors in `tests/fixtures/hashline-edit-pro/anchor-vectors.json` pin them. The rule stays on in every other file. |

## Kept on

Every rule that no table names stays on. That includes S3776 (cognitive complexity), S3358, S4624, S107, S2933, S3735, S4323, S1874, and S6551. S3776 keeps its threshold of 15, because the plan cannot change rule parameters.

Two rules the rule judgement proposed turning off stay on by the orchestrator's decision. S6551 can catch an object that prints as `[object Object]`, which is a correctness shape, and the oxlint rule that covers it is advisory only. `githubactions:S7677` (errors to stderr) has 10 open hits and a weak case either way, so it keeps the default.
