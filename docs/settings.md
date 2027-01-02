# Settings

How pi-lens is configured, and what you can change. This page is the overview
hub. For the full per-field docs of the config JSON, see the
[Configuration reference](./globalconfig.md); for the complete environment-variable
reference, see [Environment variables](./environment-variables.md); for the CLI
flags in context, see [Usage](./usage.md).

pi-lens ships with sensible defaults, so **zero configuration is needed** — it
works out of the box. Everything below is optional tuning.

Tool root resolution is recorded in the pi-lens extension log as one bounded
line per session key: `cwd <kind> <tool> cwd=<path>
reason=<dispatch-root|marker:<name>|git-root|file-dir-fallback|home-cap>`.
Fallbacks also create one `tool-cwd-resolution` degradation record per tool and
session, so repeated files do not create unbounded health or log rows.

Complete MCP tool results use `COMPLETE_MCP_RESULT_INPUT_BUDGET_BYTES` (8 MiB) as
their input budget. Results above this budget
write a bounded head, an `[incomplete: N bytes omitted, budget M]` marker, and a
tail to the session log, and record one `mcp-complete-result-budget-exceeded`
degradation per session. Results at or below the budget keep the complete-log
contract.

## The three ways to configure pi-lens

1. **Environment variables** (`PI_LENS_*`) — read at process start; set them in
   the shell that launches pi, your process manager, or CI. Best for machine- or
   CI-scoped switches and for the handful of tuning knobs that have no config key.
2. **CLI flags** (`--no-lsp`, `--immediate-format`, …) — per-session, passed on
   the pi command line.
3. **Config JSON** — a per-user global file selected by the
   [global-location table](configuration.md#global-config-location) and an
   optional per-project file (`.pi-lens.json` at the repo root).

Every toggle in the flag table below is settable **both** from its CLI flag and
from its `config.json` key; the two surfaces are driven by one declarative
registry (`clients/lens-flag-registry.ts`), so neither can gain a flag toggle the
other lacks. Config-only settings such as `trivy.enabled`,
`helm.renderValidation.enabled`, `startup.scans.enabled`, `widget.*` and
`contextInjection.requirePreExistingFixes` have no CLI flag and are listed under
[Non-flag config knobs](#non-flag-config-knobs).

## Precedence

For a single toggle, highest priority first:

1. **Environment variable**, for the toggles that have one bound (only
   `PI_LENS_NO_CONTEXT_INJECTION` today).
2. **CLI flag**.
3. **Nearest project `.pi-lens.json`** that defines the key — for the
   project-scoped keys only: the three mutation controls (`format.enabled`,
   `autofix.enabled`, `actionableWarnings.autoFix.enabled`), the per-tool
   switches `tools.<name>.enabled` (`tools.lazy` itself stays global-only),
   and the auxiliary kill switches (`opengrep.enabled`, `astGrep.enabled`,
   `zizmor.enabled`, `typos.enabled`). In a
   monorepo the closest config to the edited file wins for the three mutation
   controls and the auxiliary kill switches. The per-tool switches are read once per session from the
   repository's `.pi-lens.json` files at your working directory, up to the git
   root, so a package's own file does not switch a tool off or on. A repository
   with no `.pi-lens.json` of its own still inherits the nearest one above it,
   whole: the git-root limit applies to layered reads, not to that fallback.
4. **Global `~/.pi-lens/config.json`**.
5. **Built-in default**.

**The `--no-*` one-way rule.** Config keys are positive (`"enabled": true` means
the feature runs), so a `--no-*` flag corresponds to setting its key `false`. A
`--no-*` flag on the command line is a *one-way switch*: it can disable but never
re-enable. `--no-lsp` overrides `lsp.enabled: true`, but nothing on the CLI
overrides `lsp.enabled: false`. To re-enable, set the config key back to `true`.

## Defaults at a glance

### Runtime toggles (flags)

Each is settable via the CLI flag *or* the `config.json` key. The **Default**
column is the effective behavior when nothing is set.

| CLI flag | `config.json` key | Scope | Default |
| --- | --- | --- | --- |
| `--no-lens` | `lens.enabled` | global | pi-lens **on** |
| `--no-lsp` | `lsp.enabled` | global | LSP diagnostics **on** |
| `--no-autoformat` | `format.enabled` | project | autoformat **on** (deferred) |
| `--immediate-format` | `format.mode` (`"immediate"`) | global | `"deferred"` |
| `--no-autofix` | `autofix.enabled` | project | autofix **on** |
| `--lens-package-wide-autofix` | `autofix.packageWide` (project file only) | project | **off** (`rust-clippy` and `dart-analyze` report, and do not fix) |
| `--no-tests` | `tests.enabled` | global | test runner **on** |
| `--no-delta` | `delta.enabled` | global | delta mode **on** (new warnings only; errors are always told) |
| `--lens-guard` | `guard.enabled` | global | **off** |
| `--lens-checkout-guard` | `guard.sharedCheckout` | global | **off** |
| `--no-opengrep` | `opengrep.enabled` | project | Opengrep scanner **on** |
| `--no-ast-grep` | `astGrep.enabled` | project | ast-grep auxiliary server **on** |
| `--no-zizmor` | `zizmor.enabled` | project | zizmor auxiliary server **on** |
| `--no-typos` | `typos.enabled` | project | typos auxiliary server **on** |
| `--lens-spotbugs` | `spotbugs.enabled` | global | SpotBugs **off** |
| `--no-read-guard` | `readGuard.enabled` | global | read-before-edit monitor **on** |
| `--no-read-expansion` | `readGuard.expandReads` | global | read widening **on** (guard stays active when disabled) |
| `--no-lens-context` | `contextInjection.enabled` | global | context injection **on** |
| `/lens-context-show-toggle` (session only) | `contextInjection.show` | global | what pi-lens told the agent, at turn end and in edit results, in your terminal **off** |
| `--lens-turn-summary` | `turnSummary.enabled` | global | **off** |
| `--lens-actionable-warnings` | `actionableWarnings.enabled` | global | **off** |
| `--lens-actionable-warning-actions` | `actionableWarnings.includeLspCodeActions` | global | **off** |
| `--lens-actionable-warning-autofix` | `actionableWarnings.autoFix.enabled` | project | **off** |
| `--lens-actionable-warning-all` | `actionableWarnings.deltaOnly` (`false`) | global | `deltaOnly` **on** (report this turn only) |
| `--lens-warnings-as-errors` | `warningsAsErrors.enabled` | global | **off** (warnings advise; **on** makes a warning on a line the write changed block like an error, see [globalconfig.md](globalconfig.md#every-toggle-both-ways)) |
| `--lens-compact-tool-line` | `ui.compactToolLine` | global | **off** (two-row tool rendering) |
| `--lens-compact-lsp-status` | `ui.compactLspStatus` | global | **off** (footer lists the active server names) |
| `--lens-hide-lsp-status` | `ui.hideLspStatus` | global | **off** (footer publishes the `pi-lens-lsp` status; outranks `ui.compactLspStatus` when both are set) |
| `--lens-compact-widget` | `ui.compactWidget` | global | **off** (widget stacks file rows, suppressed count and blocker details below its summary header; **on** renders only that header — languages + totals, plus the `LSP↑` chip while servers are spawning) |
| `--lens-issues-status` | `ui.issuesStatus` | global | **off** (footer publishes no `pi-lens-issues` status; **on** publishes `●<N>E`, `!<N>W`, `⚠ <N> unchecked`, or `✓ clean` from the widget header's tallies) |
| `--no-lazy-tools` | `tools.lazy` | global | `true`: the seven situational tools start inactive on every model (`"auto"` only on a model that keeps mid-conversation system messages, `false` never) |
| `--no-tool=<name>` | `tools.<name>.enabled` | project | every lens tool **on** |
| `--lens-turn-end-madge` | `turnEnd.madge.enabled` | global | **off** (madge runs at session start, not per turn) |
| `--lens-fallow` | `fallow.enabled` | global | **off** (fallow-lsp advisory auxiliary on JS/TS files; nothing installed or launched while off) |
| `--no-knip` | `knip.enabled` | project | knip analyzer **on** |
| `--no-jscpd` | `jscpd.enabled` | project | jscpd analyzer **on** |
| `--no-madge` | `madge.enabled` | project | madge analyzer **on** |
| `--no-gitleaks` | `gitleaks.enabled` | project | gitleaks analyzer **on** |
| `--no-govulncheck` | `govulncheck.enabled` | project | govulncheck analyzer **on** |
| `--no-dead-code` | `deadCode.enabled` | project | dead-code analyzer **on** |
| `--no-complexity` | `complexity.enabled` | project | complexity analyzer **on** |

`--no-lazy-tools` (or `tools.lazy: false`) keeps every pi-lens tool active for
the whole session, so the advertised tool list never changes. The opt-in
`"auto"` decides per model, at session start and on a model switch only; see
[globalconfig.md](globalconfig.md#startup-controls) for the rule, why `true`
stays the default, and the precedence over `tools.<name>.enabled`. The `pi_lens_activate_tools` loader
stays registered and keeps its usual description; when the tools it names are
already active, calling it is a no-op.

The `tools.<name>.enabled` population covers every model-facing pi and MCP
tool. The loader `pi_lens_activate_tools` and MCP lifecycle tools
`pilens_session_start`, `pilens_turn_end`, and `pilens_session_end` are
required by their host protocols and cannot be disabled. Unknown or
non-disableable names emit `PILENS_CFG_0009`.

When a lower-precedence supported global config file is shadowed by the
winning file, pi-lens records the notice once with `PILENS_CFG_0010`.

The `contextInjection.retain*` keys of earlier releases still load and have no
effect. pi-lens names the ones it finds in one notice, `PILENS_CFG_0011`.

Valid names for `tools.<name>.enabled` include `ast_grep_search`,
`ast_grep_replace`, `ast_grep_outline`, `lsp_navigation`,
`lens_diagnostics`, `lens_diagnostic_mark`, `symbol_search`,
`module_report`, `project_report`, `read_symbol`, `read_enclosing`,
`effective_config`, `analyze`, `health`, `latency`, `project_scan`, and
`rebuild`. The activation loader and MCP lifecycle tools `session_start`,
`turn_end`, and `session_end` cannot be disabled.

`--lens-guard` is **EXPERIMENTAL and strictly opt-in**. When enabled, actual
`git commit`/`git push` commands are blocked only for current, structured
blocking findings (including blocking test failures); advisory/no-action-required
findings do not block. Stale, malformed, or ambiguous persisted state blocks
conservatively until checks run again.

At `git commit` the guard also judges what the commit carries, whoever wrote it.
It runs the linters, ast-grep and tree-sitter over those bytes, not language
servers or type checks. It refuses for a blocking finding on a line the commit
adds.

- It replays the commit as a dry run. Before the commit, the same command may
  hold steps that it can replay or skip, such as `git add`, `cd`, `export`,
  `set -e`, `pwd`, read-only git, `make`, and `npm test` or `npm run`. `git rm`
  and `git mv` need `&&` after them. It refuses a step that it cannot judge, such
  as a script, `cargo build` or `git reset`: run that first, then commit.
- A linter that is paused, or whose probe did not finish, refuses once. The next
  commit of the same content passes and records the gap. A linter that failed
  refuses every time.
- A file that another program changed after pi-lens recorded a blocker in it
  loses that blocker. The file reads as not checked, never clean. The first
  commit refuses and asks you to check it again.

`--immediate-format` and `--lens-actionable-warning-all` are not `--no-*` flags,
so they set a value rather than flipping a boolean off.

### Non-flag config knobs

These take values (numbers, arrays, strings) rather than being on/off, so they
have no CLI flag. See the [Configuration reference](./globalconfig.md) for full
field docs.

A project-scoped key is layered across every `.pi-lens.json` from the working
directory up to the git root (#5291; the `$HOME` ceiling when there is no git
root, and a file in a folder above the repo is never merged in): the nearest
file that sets a key wins, field by field, so a package that sets one key keeps the repo root's other settings;
the turn-off lists (`rules.<id>.disable`, `lsp.disabledServers`,
`dispatch.disabledRunners`) are the union of every file, so a nearer file can
add a denial but never re-enable one. See
[Which file wins](./configuration.md#which-file-wins).

| Key | Where | Default | What it does |
| --- | --- | --- | --- |
| `ignore` | global + project | `[]` | Gitignore-style globs excluded from every scan |
| `widget.visible` | global | `true` | Whether the diagnostics widget shows at session start |
| `widget.position` | global | `"belowEditor"` | `"aboveEditor"` or `"belowEditor"`: where the widget draws relative to the input box |
| `widget.hideWhenClean` | global | `false` | Hide the widget 5 s after it first shows `✓ clean`. See [globalconfig](globalconfig.md#widget-position-and-hiding) |
| `widget.autoClearTurns` | global | `0` | Retire a footer row after N full untouched turns, once the file's last check completed and the row holds no finding, unchecked notice, or formatter failure. `0` keeps rows until a newer check replaces them. See [globalconfig](globalconfig.md#widget-position-and-hiding) |
| `dispatch.runnerTimeoutFloorMs` | global | none (no floor) | Minimum wall-clock budget per dispatch runner |
| `lsp.queryMaxFileLines` | global | `5000` | Line limit of the explicit single-file `lens_diagnostics source=lsp` query only; a whole number from `5000` to `40000` (suggested `20000`). See [globalconfig](globalconfig.md#explicit-diagnostics-query-line-limit) |
| `dispatch.disabledRunners` | global + project | `[]` | Dispatch runner ids that never run (for example `["dotnet-build"]`). A denial: the union of every tier, so a project can add but never re-enable. Unknown ids are dropped with a warning. See [configuration](configuration.md#dispatchdisabledrunners--turning-a-dispatch-runner-off) |
| `languages.<language>.lsp.server` | global + project | absent (automatic choice) | Experimental. The one primary language server for a language, by id. Merged field by field: the nearest file that sets it wins. `lsp.disabledServers` still wins. See [Per-language settings](languages.md#the-lsp-setting) |
| `languages.<language>.lsp.enabled` | global + project | absent | Experimental. `false` means no language server for that language. A denial: a nearer file cannot set it back to `true` (#195). See [Per-language settings](languages.md#the-lsp-setting) |
| `languages.<language>.lint.tools` | global + project | absent (automatic choice) | Experimental. Exactly the linters to run for a language, by runner id; `[]` means none. A listed linter runs even when the primary language server covers it. The nearest file that sets the list supplies the whole list. `dispatch.disabledRunners` still wins. See [Per-language settings](languages.md#the-lint-setting) |
| `languages.<language>.lint.mode` | global + project | `all` | Experimental. `all` runs every listed linter; `fallback` runs the first listed linter that is installed. See [Per-language settings](languages.md#the-lint-setting) |
| `languages.<language>.lint.enabled` | global + project | absent | Experimental. `false` means no linters for that language. See [Per-language settings](languages.md#the-lint-setting) |
| `languages.<language>.format.formatter` | global + project | absent (automatic choice) | Experimental. The one formatter for a language, by name; if it is not installed, the language is not formatted. See [Per-language settings](languages.md#the-format-setting) |
| `languages.<language>.format.enabled` | global + project | absent | Experimental. `false` means pi-lens does not format that language. See [Per-language settings](languages.md#the-format-setting) |
| `languages.<language>.autofix.tools` | global + project | absent (follows `lint.tools`, else automatic) | Experimental. The fixers for a language, in the order they run; `[]` means none. Only safe fixers can be listed. See [Per-language settings](languages.md#the-autofix-setting) |
| `languages.<language>.autofix.enabled` | global + project | absent | Experimental. `false` means pi-lens does not autofix that language. `true` cannot override a top-level `autofix.enabled: false` or `--no-autofix`. See [Per-language settings](languages.md#the-autofix-setting) |
| `languages.<language>.files` | global + project | absent | Experimental. Name or path patterns that put files such as `.zshrc` under that language. A pattern with a `/` is relative to the declaring config file (`$HOME` for the global file). See [Per-language settings](languages.md#files-patterns) |
| `languages.<language>.lsp.apply` | global + project | `unconfigured` in the global file, `always` in a project file | Experimental. `unconfigured` steps aside when the project has its own server marker (`deno.json`, `pyrightconfig.json`), and the automatic choice applies; `always` applies anyway. `enabled: false` always applies. See [Per-language settings](languages.md#when-a-project-has-its-own-tool-config) |
| `languages.<language>.lint.apply` | global + project | `unconfigured` in the global file, `always` in a project file | Experimental. `unconfigured` steps aside when the project has its own linter config, and the automatic choice applies; `always` applies anyway. `enabled: false` always applies. See [Per-language settings](languages.md#when-a-project-has-its-own-tool-config) |
| `languages.<language>.format.apply` | global + project | `unconfigured` in the global file, `always` in a project file | Experimental. `unconfigured` steps aside when the project has its own formatter config, and the automatic choice applies; `always` applies anyway. `enabled: false` always applies. See [Per-language settings](languages.md#when-a-project-has-its-own-tool-config) |
| `languages.<language>.autofix.apply` | global + project | `unconfigured` in the global file, `always` in a project file | Experimental. `unconfigured` steps aside when the project has its own linter config, and the automatic choice applies; `always` applies anyway. `enabled: false` always applies. See [Per-language settings](languages.md#when-a-project-has-its-own-tool-config) |
| `opaqueScan.nonWriterTools` | global + project | `[]` | Tool names you know never write, so a call to one skips the before/after working-tree comparison (two `git status` runs in a repository). Exact names; a shell or pi-lens tool is refused. A project file's list counts only when pi trusts the project. See [configuration](configuration.md#opaquescannonwritertools--telling-pi-lens-a-tool-never-writes) |
| `format.mode` | global | `"deferred"` | `"deferred"` (at `agent_end`) or `"immediate"` |
| `actionableWarnings.autoFix.maxFixes` | global | `5` | Cap on quickfixes applied per turn (`0` = report only) |
| `rules.high-complexity.threshold` | global + project | `15` | Cyclomatic-complexity threshold. Read per file from its nearest `.pi-lens.json` field by field, like `rules.<id>.disable`, so a nested file governs the files under it and a global file applies where no project file sets one. See [configuration](configuration.md#rulesid--read-from-each-files-own-config) |
| `rules.high-fan-out.threshold` | global + project | `20` | Distinct-function-call threshold. Read per file from its nearest `.pi-lens.json` field by field, like `rules.<id>.disable`, so a nested file governs the files under it and a global file applies where no project file sets one |
| `rules.<id>.disable` | global + project | absent | Disable diagnostics for a rule (output-only filter, project-wide; same normalization as `pi-lens-ignore`). Read per file from its nearest `.pi-lens.json`, so a nested file governs the files under it. A denial: the union of every tier (global, root and nested files), so a nearer file can add rules but never re-enable one. See [configuration](configuration.md#rulesid--read-from-each-files-own-config) |
| `rules.<id>.select` | global + project | absent | Allowlist of rule ids (output-only filter, project-wide across every key; disable wins over select). Not a denial: per grouping key, the nearest file that sets it supplies the whole list, and a global `select` applies to a key no nearer file sets. Lists under different keys are unioned |
| `rules.<id>.ignorePaths` | global + project | `[]` | Experimental rule-scoped path entries matched like the `ignore` field: gitignore rules, relative to the directory of the file that declares them (the project root for a global entry). A later entry beats an earlier one, `!` re-includes, a leading `/` roots the entry at that directory, a trailing `/` names a directory, and an entry with no slash matches at any depth below it. Matching files skip that rule's scan and output. Entries are monotonic across files: a `!` re-includes only against the entries of its own file, and a nearer file never lifts another file's carve-out. Changed from earlier releases, which matched each entry as a plain glob: a `!` entry used to hide every path its glob did not name, and a leading `/` or trailing `/` matched nothing; they now follow gitignore. An entry with a slash keeps its meaning, and a slashless entry such as `*.gen.ts` now also matches below the root. See the [configuration reference](./configuration.md#rulesid--read-from-each-files-own-config). |
| `maxProjectFiles` | project | `2000` | Base scale knob; derives five subsystem size budgets |
| `reviewGraph.maxFiles` | project | derived (clamped `100`–`20000`) | Explicit review-graph file budget |
| `trivy.enabled` / `trivy.minSeverity` | project | off | Opt-in Trivy vulnerability scanning |
| `helm.renderValidation.enabled` | project | off | Opt-in `helm template` rendering plus rendered-manifest validation. Rendering executes chart templates, so it **also requires host project trust** and is read from the chart's own project root — see below |

## Global vs project config

### Global — winning location

User-level. The file is selected by the [global-location table](configuration.md#global-config-location)
and applies to **every** project. It honors **all** flag keys from the
table above plus the non-flag global knobs (`ignore`, `widget.visible`,
`widget.position`, `widget.hideWhenClean`, `widget.autoClearTurns`, `dispatch.runnerTimeoutFloorMs`, `dispatch.disabledRunners`, `opaqueScan.nonWriterTools`, `format.mode`,
`actionableWarnings.autoFix.maxFixes`, `lsp.queryMaxFileLines`). On Windows the path is
`%USERPROFILE%\.pi-lens\config.json`.

```json
{
  "lsp": { "enabled": true },
  "tests": { "enabled": false },
  "widget": { "visible": false },
  "format": { "enabled": true, "mode": "immediate" },
  "actionableWarnings": {
    "enabled": true,
    "autoFix": { "enabled": false, "maxFixes": 5 }
  }
}
```

### Project — `.pi-lens.json`

Per-repo. Discovered by walking **upward** from the current directory, so a
monorepo can keep one config at the repo root and every subdirectory picks it up
(closest config wins per edited file). `pi-lens.json` (no leading dot) is also
accepted, but that name is deprecated; prefer `.pi-lens.json`.

A project file honors **only**:

- the project-scoped flag keys: `format.enabled`, `autofix.enabled`,
  `autofix.packageWide`, `actionableWarnings.autoFix.enabled`,
  `opengrep.enabled`, `astGrep.enabled`, `zizmor.enabled`, `typos.enabled`,
  `knip.enabled`, `jscpd.enabled`, `madge.enabled`, `gitleaks.enabled`,
  `govulncheck.enabled`, `deadCode.enabled`, and `complexity.enabled`;
- `ignore`, `rules`, `maxProjectFiles`, `reviewGraph` (`reviewGraph.maxFiles`),
  `trivy` (`trivy.enabled`, `trivy.minSeverity`), `helm`
  (`helm.renderValidation.enabled`), `startup` (`startup.mode`,
  `startup.scans.enabled`), `opaqueScan` (`opaqueScan.nonWriterTools`, honored
  only when the host trusts the project), `languages`, and `tools`
  (`tools.<name>.enabled`);
- the LSP server keys `lsp.servers`, `lsp.serverOverrides`,
  `lsp.disabledServers`, `lsp.warmFiles`, and `dispatch.disabledRunners`.

### `helm.renderValidation.enabled` needs trust as well as consent

Rendering a Helm chart runs the chart's own Go templates, so this switch is not
sufficient on its own. Two independent conditions must both hold:

1. **The project consents.** `helm.renderValidation.enabled` must be `true`,
   read from the `.pi-lens.json` that governs the **chart's own project root** —
   not the current working directory. An opt-in in an unrelated directory does
   not authorize rendering another project's chart.
2. **The host trusts the project.** `.pi-lens.json` is a tracked file, so a
   cloned repository can arrive with the switch already on and would otherwise
   authorize execution of its own templates. In untrusted mode pi-lens refuses
   to render and reports the refusal, naming trust as the reason, rather than
   skipping silently. This is the same trust gate that governs LSP server spawns
   and tool auto-installs.

Most toggles are **global-only**. Putting a global-only key such as
`"lsp": { "enabled": false }` in a `.pi-lens.json` is **not** honored at project
scope — pi-lens logs a one-time warning saying so (rather than silently doing
nothing) and you should set it in `~/.pi-lens/config.json` or pass the CLI flag
instead. `dispatch` is mixed-scope: `dispatch.disabledRunners` is honored in a
project file, while `dispatch.runnerTimeoutFloorMs` stays global-only and is
reported as such. `lsp` is mixed-scope the same way: the LSP server keys are
honored, while `lsp.enabled` and `lsp.queryMaxFileLines` stay global-only. Foreign LSP-loader namespaces that a shared file legitimately
carries (`servers`, `serverOverrides`, `disabledServers`, `warmFiles`) and
`$schema` are tolerated without warning; anything else is logged once as a
likely typo.

```json
{
  "ignore": ["**/*.test.ts", "vendor/**"],
  "rules": {
    "high-complexity": { "threshold": 25 },
    "high-fan-out": { "threshold": 30 },
    "no-eval": { "disable": ["no-eval", "ast-grep:no-eval", "no-eval-js"] }
  },
  "maxProjectFiles": 5000,
  "format": { "enabled": false }
}
```

A project's own mutation-control value wins over the global default in **either**
direction (a repo can re-enable a mutation path the user disabled globally, and
vice versa); only an explicit disabling CLI flag (`--no-autoformat`,
`--no-autofix`) outranks it. See
[Mutation controls](./globalconfig.md#mutation-controls) for the full precedence.

## Environment variables

Environment variables are read once at process start; set them in the launching
shell (`export VAR=…` in bash, `$env:VAR = "…"` in PowerShell), your process
manager, or CI config. The handful you are most likely to reach for:

- `PI_LENS_NO_CONTEXT_INJECTION=1` — disable automatic context injection while
  keeping tools, LSP, read-guard, and formatting active.
- `PILENS_DATA_DIR` — relocate per-project persistent state (caches, snapshot,
  review graph) out of the workspace.
- `PI_LENS_HOME` — relocate the machine-global root (logs, tool binaries, install
  caches, instance registry).
- `PI_LENS_CONFIG_PATH` — point the global config file at an explicit path.
- `PI_CODING_AGENT_DIR` — when pi sets it, `$PI_CODING_AGENT_DIR/extensions/
  pi-lens.json` is read when it exists and the default global config file does
  not; pi-lens does not write the file.
- `PI_LENS_MAX_PROJECT_FILES` — base project-size scale knob (default `2000`).
- `PI_LENS_STARTUP_MODE` — force the startup path: `full`, `minimal`, or `quick`.

**Full environment-variable reference:** [environment-variables.md](./environment-variables.md)
— every supported variable with its default, behavior, and precedence (install
control, scale/limit knobs, logging, language-specific, and more).

## See also

- [Configuration reference](./globalconfig.md) — full field-by-field docs for
  `~/.pi-lens/config.json` and `.pi-lens.json`.
- [Usage](./usage.md) — the CLI flags in context.
- [Environment variables](./environment-variables.md) — the complete
  environment-variable reference.
