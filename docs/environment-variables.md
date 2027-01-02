# Environment Variables

The reference for the environment variables you may want to set. Internal
tuning and test switches are not listed. Most variables here are read
once, at process start; set them in the shell that launches pi (`export …` in bash,
`$env:VAR = "…"` / `setx …` in PowerShell), your process manager, or CI config.
The variables read on each use (`PI_LENS_CASCADE_SETTLE_WAIT_MS`, `PI_LENS_LSP_DRIFT_CHECK_MS`,
`PI_LENS_DECLARATION_LOOK_MS`, `PI_LENS_REVERSE_DEPS_REUSE`, `PI_LENS_GRAPH_SEQ_FASTPATH`,
`PI_LENS_SNAPSHOT_PERSIST_SYNC`, `PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS`,
`PI_LENS_GRAPH_CHECKPOINT_MIN_INTERVAL_MS`, `PI_LENS_WORD_INDEX_PERSIST_DEBOUNCE_MS`,
`PI_LENS_TOOL_REFRESH_INTERVAL_MS`, `PI_LENS_TOOL_REFRESH_RETRY_MS`,
`PI_LENS_TOOL_REFRESH_MAX_PER_SESSION`, `PI_LENS_TOOL_REFRESH_DELAY_MS`,
`PI_LENS_INSTALL_TIMEOUT_MS`, `PI_LENS_REVIEW_GRAPH_MAX_FILES`,
`PI_LENS_SPAWN_USAGE` and `PI_LENS_WARMUP_DELAY_MS` (read when the warmup is scheduled: once per process,
unless a warmup fails) also apply a value a host sets on `process.env`
after start.

The idle-window variables (`PI_LENS_LSP_IDLE_EVICT_MS`, `PI_LENS_TS_IDLE_EVICT_MS`,
`PI_LENS_EPHEMERAL_LSP_IDLE_EVICT_MS`, `PI_LENS_WORD_INDEX_IDLE_EVICT_MS`,
`PI_LENS_PROJECT_SNAPSHOT_IDLE_EVICT_MS`, `PI_LENS_REVIEW_GRAPH_IDLE_EVICT_MS`,
`PI_LENS_READ_GUARD_IDLE_EVICT_MS` and
`PI_LENS_WORKSPACE_TOPOLOGY_IDLE_EVICT_MS`) read a positive integer of
milliseconds: zero, text the numeric rule refuses or a number above
`9007199254740991` (the largest safe integer) is the default. For
`PI_LENS_LSP_IDLE_EVICT_MS` an invalid or zero value reads
`PI_LENS_TS_IDLE_EVICT_MS` first and the default only when that is invalid too.
A valid value above `2147483647` (about 24.8 days, Node's largest timer delay)
is clamped to it, because Node arms a longer delay as 1 ms.

Every other `PI_LENS_*` millisecond knob whose value reaches a timer (a wait,
timeout, grace, delay, debounce or sample window, for example
`PI_LENS_LSP_INIT_TIMEOUT_MS`, `PI_LENS_LSP_RENAME_NOTIFY_TIMEOUT_MS`,
`PI_LENS_LSP_WARMUP_TIMEOUT_MS`, `PI_LENS_WARMUP_DELAY_MS`,
`PI_LENS_CASCADE_SETTLE_WAIT_MS` and `PI_LENS_INSTALL_TIMEOUT_MS`) clamps to the
same ceiling for the same reason. A delay computed
from one of them (a wait plus a margin, such as the pull race's backstop or the
event-loop keep-alive) is capped again where its timer is armed. The knobs compared
with a clock instead of armed (`PI_LENS_INSTALL_LOCK_TIMEOUT_MS`, the `*_TTL_MS`
and `*_INTERVAL_MS` throttles) take any value.

**How a numeric value is read.** Every numeric `PI_LENS_*` setting reads its value
through one rule in `clients/env-utils.ts`. The whole value must be a whole
number, with an optional `ms` suffix and spaces around it: `12`, ` 12 ` and `12ms`
are 12. Anything else is refused and the setting runs on its default: `10s`,
`2m`, `2e5`, `1e3`, `-5`, `12.5`, `Infinity`, `12MS` (the suffix is lower case)
and `abc`. pi-lens does not guess a unit, so `10s` is not 10 ms and `2e5` is not 2.
A setting that is set but blank (`FOO=`, or only spaces) is not refused: it reads
as unset. The rule applies to the text first. What a zero means then decides the rest: a
setting where zero is invalid (a timeout, a budget, a count or a window, where `0`
would mean "no wait" or "nothing") takes the default for `0`, and a setting where
zero is a value (a debounce, a grace or a backoff that `0` switches off) reads
`0` as zero. The log limits (`PI_LENS_LOG_RETENTION_DAYS`,
`PI_LENS_MAX_LOG_SIZE_MB` and the `*_LOG_MAX_BYTES` and
`PI_LENS_READ_GUARD_MAX_BYTES` caps) read the same text, and also take `off` or
`unlimited`; for them `0` means no limit. An unset or blank variable is the default
and says nothing. A refused value runs on the default, and the first refusal per setting is
counted once in the `env-knob-invalid` degradation row that `/lens-perf` and
`pilens_health` print (the log limits report theirs through the log-cleanup
sweep).

Boolean-style variables are compared literally against `"1"` or `"0"` — only the
exact string flips the switch.

**Precedence** varies by variable and is noted in each section, because the env
tier sits in a different place depending on what the variable controls:

- **Path / directory overrides** (`PILENS_DATA_DIR`, `PI_LENS_HOME`,
  `PI_LENS_CONFIG_PATH`) have no CLI or config-key equivalent, so the env var is
  the only surface.
- **The registry-bound toggle** (`PI_LENS_NO_CONTEXT_INJECTION`) resolves through
  the flag registry, where **env is the highest tier** — it outranks both the
  `--no-lens-context` CLI flag and the `contextInjection.enabled` config key
  (`clients/lens-config.ts` resolution order: `env → cli → project → global →
  default`).
- **Scale / limit knobs** (`PI_LENS_MAX_PROJECT_FILES` and friends) sit *between*
  the matching `config.json` value and the built-in default — the config value
  wins when present, else the env var, else the default. A few are outright
  overrides that win over everything; each says so below.

For the readable overview of all three configuration surfaces (env, CLI flags,
config JSON) and how they interact, see [Settings](settings.md).

## Config location

### `PI_LENS_CONFIG_PATH`

Override the path of the global config file. **Default:** the resolution order
below. When set, the value is resolved to an absolute path and used verbatim;
it wins over every other location. See the [winning-location table](configuration.md#global-config-location).

**When to set it:** keeping the config under version control or a dotfiles
manager at a non-default location, or pointing CI at a fixture config.

### `PI_CODING_AGENT_DIR`

Host-relative global config location, honored by pi-lens when pi sets it.
**Resolved path:** `$PI_CODING_AGENT_DIR/extensions/pi-lens.json`. The tier is
opt-in by creation: the file is read when it EXISTS and the legacy default
does not. Absent, nothing changes.

The full resolution order for the global config file, highest first:

1. `PI_LENS_CONFIG_PATH` — an explicit file override, used verbatim.
2. `~/.pi-lens/config.json` — **only when it already exists**; current users
   never move.
3. `$PI_CODING_AGENT_DIR/extensions/pi-lens.json` — **only when it exists**
   and step 2 missed.
4. `~/.pi-lens/config.json` — the canonical default (unchanged).

pi-lens does not write the global config; there is no settings writer in this
repository. Create or edit the selected file by hand. `effective_config` shows
which file supplies the global tier. If an existence probe errors (a file where
a directory belongs, permission errors, or a symlink loop), the errored tier is
retained and the read failure is reported under `PILENS_CFG_0001`; it is not
treated as absent. See the [XDG-like recipe](configuration.md#global-config-location).

## Data directory

### `PILENS_DATA_DIR`

Override the base directory for **per-project** persistent state
(scanner caches, project snapshot, change-log, code-quality-warnings,
review-graph, install-choices, etc.).

**Default resolution order:**

1. `$PILENS_DATA_DIR/<sanitized-cwd-slug>-<8-hex-hash>/` (if `PILENS_DATA_DIR` is set)
2. `~/.pi-lens/projects/<sanitized-cwd-slug>-<8-hex-hash>/` (default)

A project's own `.pi-lens/` folder holds configuration such as `lsp.json`, never
data. pi-lens before 4.9.0 kept data there when the folder already existed. That
data is no longer read, copied or deleted, and pi-lens says so once per project.
Marks saved there (dismissed or suppressed findings) no longer apply.

**When to set it:** keeping per-project state on another disk, or somewhere
other than the default, for example `~/.cache/pi-lens`.

**What is NOT moved by this variable:** tool binaries always live in
`~/.pi-lens/bin/` regardless (and are reused across projects); the
machine-global logs at `~/.pi-lens/{latency,cascade,tree-sitter,
read-guard,…}.log` likewise stay put.

## Machine-global directory

### `PI_LENS_HOME`

Override the machine-global pi-lens directory. This relocates global logs,
managed tools, install caches, and the cross-process instance registry from the
default `~/.pi-lens/` root to the supplied path. This is separate from
`PILENS_DATA_DIR`, which controls per-project state; the two are independent.

## Startup mode

### `PI_LENS_STARTUP_MODE`

`full` | `minimal` | `quick`. Override the auto-selected session-startup
path. One-shot `pi --print` sessions auto-use `quick` to reduce latency
without changing the steady-state behaviour of an interactive session.

### `PI_LENS_STARTUP_SCAN_VERDICT_TTL_MS`

How long (ms) a persisted size-skip startup-scan verdict (`too-many-source-files`
or `too-many-entries`) is trusted before the project is re-walked (default
24h). The verdict is cached in the project snapshot so repeated `pi -p` runs in
a very large repo skip the counting walk entirely; a repo that shrinks below
the threshold recovers when the TTL expires. The verdict also records the
bounds that produced it (`maxProjectFiles`, `PI_LENS_STARTUP_SCAN_MAX_ENTRIES`),
so raising either one invalidates it at once and the next session re-walks.
Other verdicts use content-based freshness and ignore this setting.

## Scale and limits

### `PI_LENS_MAX_PROJECT_FILES`

Base project-size scale knob (default `2000`). It derives five subsystem size
budgets together. In precedence it sits **below** a project's `maxProjectFiles`
config value and **above** the built-in default: a `.pi-lens.json`
`maxProjectFiles` wins when present, otherwise this env var, otherwise `2000`.

### `PI_LENS_REVIEW_GRAPH_MAX_FILES`

Override the review graph's own file budget. This wins **outright** over both the
config `reviewGraph.maxFiles` value and the adaptive taper derived from
`maxProjectFiles` — it is checked at the call site before any derivation.
The budget counts only files the graph keeps: test files and files over
`PI_LENS_REVIEW_GRAPH_MAX_FILE_BYTES` do not use it up.

### `PI_LENS_STARTUP_SCAN_MAX_ENTRIES`

Directory-entry ceiling for the startup source-count walk (default `50000`). This
bounds directory entries *visited* — a raw tree-walk safety valve — and is
deliberately **not** derived from `maxProjectFiles`, since the healthy ratio of
entries-visited to source-files-kept varies wildly by project shape.

### `PI_LENS_GRAPH_PERSIST_MAX_ELEMENTS`

Element-count ceiling (default `500000`) above which the review graph persists
only a ranked partial snapshot instead of the whole graph.

### `PI_LENS_RUNNER_TIMEOUT_FLOOR_MS`

Minimum wall-clock budget (ms) for every dispatch runner; the effective timeout
is `max(runner budget, floor)`. **Default:** `0` (no floor). Also settable via
the `dispatch.runnerTimeoutFloorMs` config key. When both are set, the larger
value applies.

### `PI_LENS_LSP_NAV_REQUEST_TIMEOUT_MS`

Per-request ceiling (ms) for language-server navigation requests: definition,
declaration, implementation, type definition, references, hover, signature help,
symbols, rename, code actions, call hierarchy and file-rename requests. A server
that accepts a request and never replies stops holding the tool call after this
window. Each timeout counts in the `lsp-nav-request-timeout` degradation ledger,
keyed by method and file. Only the first timeout per method and file in a
session writes an `lsp_nav_request_timeout` latency entry. A missing
value, a value the numeric rule refuses (`10s`, `2e5`), or a zero falls back
to the default. **Default:** 10 seconds (`10000`).

### `PI_LENS_WORD_INDEX_MEMO_BACKSTOP_MS`

Backstop (ms) for the word index's serialized memo, which is also its
incremental-serialize cache: it is kept while a run edits (so each per-edit
persist stays O(dirty tokens)) and released once per run at `agent_settled`.
The backstop releases it when no persist has refreshed it for this long, for a
host that never emits `agent_settled` and for a stalled run. It is re-armed by
every serialize and never keeps the process alive. **Default:** `600000` (10
minutes). `0`, a negative or a non-numeric value means the default (a backstop
that fired at once would switch the memo off), and a value above `2147483647`
(about 24.8 days, Node's largest timer delay) is clamped to it. The default is
deliberately conservative: the maintainer's
`latency.log` held only two intra-run gaps between `project_snapshot_persist`
records (5.8 s), too few to derive a percentile. A release leaves one
`word_index_memo_released` row in `latency.log` (`trigger`: `settle`,
`post_settle_persist` or `backstop`). Releasing costs the next persist a full
re-serialize.

## Slow filesystem mode

### `PI_LENS_ALLOW_SLOW_FS_SCAN`

Set to `1` to disable slow-filesystem reduced-scan mode. When the probe's
median `stat` cost crosses its threshold, pi-lens caps synchronous scans and
reports one degradation notice; this escape hatch always returns the full scan
path. **Default:** unset (detection stays active). Any value other than `1`
does not turn the override on.

## Subagent sessions

### `PI_LENS_SUBAGENT_FULL`

Set to `1` to force full (non-light) behavior inside a detected subagent
session. Light mode recognizes nicobailon/pi-subagents (`PI_SUBAGENT_CHILD=1`)
and avtc-pi-subagent (`PI_SUBAGENT_CHILD_AGENT` plus
`PI_SUBAGENT_PARENT_PID`), and skips heavyweight startup scans, background
auxiliary language servers, and the session-start language server until an
edit, a write, or an explicit LSP tool call starts it. Setting this variable to
`1` turns light mode off for either vocabulary. **Default:** unset (auto-detect).
See [Subagent compatibility](subagent-compat.md).

## Install control

### `PI_LENS_DISABLE_LSP_INSTALL`

Set to `1` to skip auto-installing language servers. Off by default.

### `PI_LENS_DISABLE_TOOL_INSTALL`

Set to `1` to skip auto-installing managed tools (formatters, linters,
scanners). Off by default. It stops three things: the managed installer,
govulncheck's `go install`, and any `npx` package-runner spawn, which runs
offline (`npm_config_offline=true`): it uses npm's cache or fails, and never
downloads. A govulncheck already on `PATH`, in `$GOBIN`, `$GOPATH/bin`
or `~/go/bin` still runs. A refused govulncheck install records one `install-disabled`
degradation row per session. It does not cover `bunx` (which ignores
that variable; pi-lens never spawns it) or language-server installs (see
`PI_LENS_DISABLE_LSP_INSTALL`).

## Context injection

### `PI_LENS_NO_CONTEXT_INJECTION`

Set to `1` to disable automatic context injection (equivalent to
`--no-lens-context` or `contextInjection.enabled: false` in
`~/.pi-lens/config.json`). Tools, LSP, read-guard, and formatting stay
active; findings are still cached for `lens_diagnostics` and
`/lens-health`. Useful when the model must read nothing that you or it did
not write. The turn summary (`--lens-turn-summary`) has its own switch and
still writes its entry.

This variable is bound into the flag registry, where **the env tier is highest**:
`PI_LENS_NO_CONTEXT_INJECTION=1` outranks the `--no-lens-context` CLI flag and the
`contextInjection.enabled` config key when they disagree.

## Spawn usage sampling

### `PI_LENS_SPAWN_USAGE`

Set to `0` to disable optional CPU/RSS sampling of short-lived tool child
processes (`spawn_resource_usage` records). Enabled by default; any value other
than the literal `0` leaves it on. This switch does not disable heartbeat usage
sampling or LSP CPU-liveness observations. A child that exits before the first
750 ms tick, or a disabled sampler, records `sampleCount: 0` with a reason
(`short-lived` or `disabled`) and no CPU/RSS values; unknown usage is never
reported as zero.

## Concurrent-session guard

### `PI_LENS_CONCURRENT_SESSION_GUARD`

Set to `0` to disable the concurrent-session guard. The guard is **on** by
default; it prevents a newly starting same-workspace session from resetting the
warm LSP of a live incumbent session.

## LSP warm attach

### `PI_LENS_WARM_ATTACH`

Set to `1` to opt into the same-workspace warm-attach soak (#822). A second
session reuses a live incumbent session's LSP diagnostics over local IPC.
Unset or `0` preserves the prior local-LSP behavior exactly. Any transport,
schema, freshness, deadline, or incumbent-liveness failure permanently falls
back to a local LSP fleet for that session.

## Variables pi-lens sets for its child processes

### `GIT_OPTIONAL_LOCKS`

pi-lens starts the child processes it runs through its spawn seam (its
background `git status` reads included) with `GIT_OPTIONAL_LOCKS=0`, so a read
does not refresh the index and cannot leave `.git/index.lock` behind after a
timeout or a host exit. The value you export in your shell does not change this
for those children, and your own git commands are unaffected. A caller that
passes its own environment to a child keeps its value. Language servers are
launched separately and inherit your environment unchanged. On a checkout whose
index is stat-dirty, each status read re-hashes the dirty files until one of
your own git commands refreshes the index.

### `GIT_CONFIG_COUNT`

pi-lens adds one entry to the git settings it passes to those children, with
`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`:
`core.fsmonitor=false`. git then starts no monitor program for a read by
pi-lens. Entries you already export stay in place, and your own git commands
are unaffected. A value that git inherits through `GIT_CONFIG_PARAMETERS`, as it
does when pi runs inside a `git -c` command, still wins over this entry.

In a project pi has not trusted, pi-lens adds more entries: they turn off git
hooks and every filter, diff driver and other program that the repository's own
settings name. It also sets `GIT_ALLOW_PROTOCOL=none`, so git fetches nothing.
Filters from your own git settings, such as git-lfs, keep working. git-lfs is
off when the repository's own settings hold an `lfs.` key other than the ones
git-lfs writes by itself: `lfs.repositoryformatversion`,
`lfs.<url>.locksverify` and `lfs.<url>.access`.

## Language-specific

### Ambient Python environments (`VIRTUAL_ENV`, `CONDA_PREFIX`, `UV_PROJECT_ENVIRONMENT`)

pi-lens reads three ambient channels when it resolves the interpreter that runs
pyright and jedi. `UV_PROJECT_ENVIRONMENT` names a uv project environment path
(relative paths resolve against the uv project root) and is consulted only when
the directory is a uv project root. The full chain, in the order the code walks
it, is: `UV_PROJECT_ENVIRONMENT`, a uv workspace's `.venv` for a declared
member, `VIRTUAL_ENV`, `CONDA_PREFIX`, the project's `.venv`, then its `venv`
(relative to the root being resolved). The first that holds
`bin/python` (`Scripts/python.exe` on Windows) wins, and the three variables are
read in that position, not ahead of the workspace environment. An ambient
environment is already active in the calling shell, so it needs no project
trust; a `.venv` or `venv` found inside the project does, because its binary is
project-sourced. Untrusted or absent, resolution falls through to the managed
install and then `PATH`.

These channels select an interpreter only. They never declare a syntax level;
that comes from `target-version`, `pythonVersion`, `requires-python`, or
`.python-version` (see [Features](features.md)).

### `PI_LENS_VULTURE_MIN_CONFIDENCE`

Minimum confidence for the Python dead-code (Vulture) scanner. **Default:** `60`.
Accepts `0`–`100`. A value over `100` counts as `100`. A negative or
non-numeric value is ignored, and the default applies.

### `PI_LENS_JAVA_LOMBOK`

Set to `0` to disable auto-attaching the Lombok javaagent to the Java language
server. Lombok support is on by default when a Lombok jar is resolved.

### `PI_LENS_LOMBOK_JAR`

Explicit path to a Lombok jar for the Java language server, used when
auto-resolution does not find one. The legacy `LOMBOK_JAR` variable is also
honored.

### `JDTLS_PATH`

Path to the `jdtls` executable the Java language server runs. **Default:**
`jdtls` from `PATH`.

### `JDTLS_JVM_ARGS`

JVM arguments for `jdtls`. pi-lens reads them to check whether a Lombok
`-javaagent` is already present before adding its own. **Default:** unset.

### `GROOVY_LANGUAGE_SERVER_JAR`

Path to the `groovy-language-server-all.jar` the built-in Groovy row runs as
`java -jar <jar>`, when no `groovy-language-server` launcher is on `PATH`.
groovy-language-server publishes no release: build it with `./gradlew build` in
a checkout of GroovyLanguageServer/groovy-language-server and point this at
`build/libs/groovy-language-server-all.jar`. Java 17 or newer is found the same
way the Java language server finds it. A path that is not a file reads as not
installed, and the session start log says so.

## Tool overrides

### `TFLINT_CONFIG_FILE`

When set, pi-lens does not pass `--config` to `tflint`, leaving the config
choice to tflint's own precedence. Unset lets pi-lens pass the config file it
discovered for the edited file's directory.

### `ZIZMOR_OFFLINE`

When non-empty, zizmor stays offline: pi-lens derives no GitHub token for it
and zizmor forces offline mode regardless of any token. **Default:** unset
(online when a token exists).

## Memory / idle eviction

Several in-memory caches release their contents after a period of inactivity so a
long-running session does not retain hydrated state indefinitely. Each has an
env-tunable window. Most default to 20 minutes (`1200000` ms). The read guard
defaults to 30 minutes, and a language server in a temporary checkout to 60
seconds.

### V8 heap ceiling for long pi sessions

If a long pi session with pi-lens approaches the memory available on its host,
set a V8 old-space ceiling before launching pi:

```sh
NODE_OPTIONS=--max-old-space-size=700 pi
```

`700` MB is a diagnosis-based starting point, not a universal project limit. In
the #1999 investigation, the capped and uncapped runs had the same settled live
heap (about 240 MB), while the cap reduced peak RSS from about 1,870 MB to
961 MB at the same point and did not add wall time in that run. GC CPU cost was not measured separately, so treat the value as a starting point to tune on your own workload. The measured
long-session parent heaps were otherwise about 1.3–1.8 GiB, so increase the
ceiling for a workload that needs more headroom. A ceiling that is too low can
make Node abort with an out-of-memory crash; it does not reduce the live state
that the workload requires.

This setting applies to that pi launch only. To make it persistent for a shell,
export it first, then launch pi:

```sh
export NODE_OPTIONS=--max-old-space-size=700
pi
```

To observe what the session is using, inspect `memory_sample` records in
`~/.pi-lens/latency.log`. Compare `process.heapUsedBytes` with the settled
`process.heapSettledBytes`, and check `process.externalNonBufferBytes` for
external memory that is not ArrayBuffer memory. The latest asynchronous
persist-worker readings are under
`subsystems.persistWorkers.reviewGraph` and
`subsystems.persistWorkers.projectSnapshot`. If `/lens-health` exposes the
same memory fields in a future pi-lens version, use those current readings
there as well; the current `/lens-health` output does not render them. The
complete field definitions are in
[`pi-lens-monitor.md`](pi-lens-monitor.md#memory-samples).

### `PI_LENS_LSP_IDLE_EVICT_MS`

Shared idle window (ms) after which every language-service client releases its
hydrated program and shuts down, rebuilding on the next request, on the pi host
and the MCP host alike. The window set here does not stop a server
declared `resident` (#5700): today the five project indexers held by #3952
(expert, kotlin, powershell, rust, svelte). A separate reset stops all servers,
resident ones too, about six minutes after the last turn end in pi, or after the
last tool call in an MCP host. Which servers are declared which way, and the nightly measurement
behind each declaration, is in
[`lsp-idle-eviction.md`](lsp-idle-eviction.md).
When unset or invalid, `PI_LENS_TS_IDLE_EVICT_MS` (below) is read.
**Default:** 20 minutes (`1200000`).

### `PI_LENS_LSP_OPEN_DOCUMENT_CAP`

How many documents one language-server client keeps open (#5700). Past it the
client closes its least recently sent document with `didClose`, so the server
drops its text and syntax tree. The closed file's last findings stay readable,
marked `closed: true` in the `lsp_navigation` workspace snapshot, and the next
touch opens the file again.
**Default:** `256`.

### `PI_LENS_EPHEMERAL_LSP_IDLE_EVICT_MS`

Idle window (ms) for language-service clients whose workspace is inside a
temporary or ephemeral Git checkout. This overrides the shared window above
for those roots; when unset or invalid, the default is 60 seconds (`60000`).
The nightly idle-eviction measurement temporarily sets this variable alongside
`PI_LENS_LSP_IDLE_EVICT_MS` so both root policies are measured.

### `PI_LENS_TS_IDLE_EVICT_MS`

The original, TypeScript-named spelling of the same window, retained for
compatibility with existing configuration. It has exactly the semantics above
and is ignored when `PI_LENS_LSP_IDLE_EVICT_MS` holds a valid value.
**Default:** 20 minutes (`1200000`).

### `PI_LENS_WORD_INDEX_IDLE_EVICT_MS`

Idle window (ms) after which the persisted word index (`symbol_search`'s BM25
index) is released from memory. **Default:** 20 minutes (`1200000`).

### `PI_LENS_PROJECT_SNAPSHOT_IDLE_EVICT_MS`

Idle window (ms) after which the cached project snapshot is released from
memory. **Default:** 20 minutes (`1200000`).

### `PI_LENS_REVIEW_GRAPH_IDLE_EVICT_MS`

Idle window (ms) after which the in-memory review graph (`file → symbol →
dependency`) is released. **Default:** 20 minutes (`1200000`).

## Bus events

### `PI_LENS_BUS_PUBLISH`

Set to `0` to stop all ten events that pi-lens sends on pi's shared
`pi.events` bus: the `pilens:*` and the `pi-lens/*` events (see
`docs/features.md` — "Bus Events" — for the list and the payloads). It is read
once, when the first event is due. Enabled by default. Publishing is fire-and-forget and
never affects the write path's own success or latency, so this switch exists
purely to opt out of the broadcast, e.g. if another extension's bus listener
misbehaves.

## Diagnostics and logging

### `PI_LENS_DEBUG`

Set to `1` for verbose installer/debug logging (same as `--debug`). Off by
default.

### `PI_LENS_DEBUG_HANDLES`

Set to `1` **before starting pi** to enable the handle-origin tracer
(institutionalized from the #1097 hand-rolled `async_hooks` investigation
that root-caused a leaked `setTimeout` keeping a `--print --no-session`
process alive). Read once at extension load — toggling it mid-session has no
effect. When set, pi-lens dumps `process.getActiveResourcesInfo()` counts by
resource type (plus per-type creation-site stack attribution, since the
`async_hooks` tracker only installs when the flag was already on at startup)
to `~/.pi-lens/debug-handles.log` at two points: `agent_settled` (after
quiet-window work is scheduled) and `session_shutdown` (after teardown —
whatever is still alive at that point is the leak). Off by default, and a
true no-op when unset — no writer, no `async_hooks` hook, zero overhead. Use
it to diagnose a pi process that won't exit: run once with the flag set,
reproduce the hang, then check `debug-handles.log`'s `session_shutdown`
entry for what's still holding the loop open.

### `PI_LENS_LOG_RETENTION_DAYS`

How many days the session-start cleanup keeps these files before it removes them:
the daily `logs/*.jsonl` files, rotated log backups, oversized tool-result spill
logs (`tool-result-<id>.log`), and per-session state snapshots. The current
session's snapshot stays whatever its age. **Default:** `7`. A positive integer, or
`0` / `off` / `unlimited` to keep them forever. An unusable value falls back to the
default and the session start report names it.

The same cleanup also removes two things this variable does not tune. An MCP
endpoint socket in the temp directory goes after one day, and only when its
owner process has exited or nothing answers on it. A project data directory goes after 30 days, and only
when no path on disk can still be the project the directory name encodes. The cleanup
never removes a project data directory on Windows, and it keeps any entry it
cannot judge. It runs once per session start, off the startup path. In pi it
records what it removed or rotated in `sessionstart.log`, not in the UI. When a
limit variable is unusable, the UI warning carries that report instead.

### `PI_LENS_MAX_LOG_SIZE_MB`

Maximum log size (MB) before rotation. **Default:** `10`. A positive integer,
or `0` / `off` / `unlimited` to never rotate. An unusable value falls back to
the default and the session start report names it.

### Log byte caps

`PI_LENS_READ_GUARD_MAX_BYTES`, `PI_LENS_AW_LOG_MAX_BYTES`,
`PI_LENS_AST_GREP_LOG_MAX_BYTES`, `PI_LENS_DISPOSITION_LOG_MAX_BYTES` and
`PI_LENS_DEAD_CODE_LOG_MAX_BYTES`: maximum size (bytes) of `read-guard.log`,
`actionable-warnings.log`, `ast-grep-tools.log`, `dispositions.log` and
`dead-code.log` before the one backup is replaced. **Default:** `1048576`; a
positive value below `131072` is raised to it. `0` / `off` / `unlimited` never
rotates. An unusable value falls back to the default and the session start
report names it.

## Diagnostic-only knobs

These use the `PILENS_` (no underscore after `PI`) prefix, so they are
invisible to a `grep PI_LENS_` sweep — use the wider `grep -E 'PI_?LENS_'`
below to find them and anything like them. Not part of the supported surface;
each exists for a narrow diagnostic or escape-hatch purpose, not everyday
tuning.

### `PILENS_PROBE`

Set to `1` to force an ad-hoc probe (a bare `node -e` or throwaway script
against built `clients/*.js`, run outside a test harness and without
`PI_LENS_HOME` set) to redirect its home/log directory away from the real
`~/.pi-lens`, the same way running from an agent worktree or `os.tmpdir()`
already does automatically (`clients/probe-home-state.ts`). Prefer setting
`PI_LENS_HOME` explicitly; this is the forced opt-in for a probe run from an
ordinary project checkout, where the automatic detection would not fire.

### `PILENS_UNSAFE_FORCE_GRAMMAR_LOAD`

Diagnostic escape hatch for the grammar-health probe only (`clients/grammar-source.ts`).
Set to `1` to force-load a tree-sitter grammar this runtime has blocklisted,
to test whether a newer build/runtime lifts the block. Disables the crash
protection the blocklist provides and can abort the process. Never set in
normal operation.

### `PILENS_PUB_DEBUG`

Set to `1` to trace each LSP server's `publishDiagnostics` behavior (version +
diagnostic count) to diagnose the clean-file affirmative-signal question:
which servers publish an empty-with-version set on a clean scan vs. go silent
(`clients/lsp/client.ts`). Off by default.

## Advanced tuning knobs

pi-lens also has many advanced/internal tuning variables — LSP timeouts and
memory budgets, debounce intervals (`PI_LENS_LSP_*`, and others). These are for
edge-case tuning, are not part of the supported surface above, and are documented
in the source; enumerate them with `grep -E 'PI_?LENS_' clients/` (the wider
pattern catches the `PILENS_` diagnostic-only knobs above too).

## Related

- [Settings](settings.md) — the configuration overview hub (env, CLI, config).
- `~/.pi-lens/config.json` schema — [Global and project config](globalconfig.md)
- CLI flags — [Runtime flags](usage.md#runtime-flags)
