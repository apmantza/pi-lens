# pi-lens as an MCP server

The MCP server gives Claude Code, and any other MCP client, the pi-lens checks
and code-reading tools without pi. It is experimental. It speaks JSON-RPC over
stdio and adds no dependency.

## Install and register

Install the package, then register its command. pi is not needed.

```bash
npm install -g pi-lens
claude mcp add pi-lens -- pi-lens-mcp --cwd=<workspace>
```

Use pi-lens 4.8.0 or later. Releases 4.1.1 to 4.7.0 do not start this way.

A `git:` install leaves out the host packages (`typebox`,
`@earendil-works/pi-tui`), so its standalone commands stop with
`ERR_MODULE_NOT_FOUND`. Register the command from an npm install instead.

From a checkout, run `npm install` and `npm run build:dist`, then register:

```bash
claude mcp add pi-lens -- node <repo>/dist/mcp/server.js --cwd=<workspace>
```

To run the session-start scans when the client connects, add
`-e PI_LENS_MCP_AUTO_SESSION=1` before the `--`. Without it, call
`pilens_session_start` when you want them.

## Hooks

Two Claude Code hooks, in `settings.json`, run checks without a tool call:

```json
{ "hooks": {
  "PostToolUse": [
    { "matcher": "Edit|Write",
      "hooks": [ { "type": "command", "command": "pi-lens-analyze --hook" } ] } ],
  "Stop": [
    { "hooks": [ { "type": "command", "command": "pi-lens-analyze --turn-end", "timeout": 60 } ] } ]
} }
```

Both hooks reach the running server over a socket for the project (a named pipe
on Windows). One server holds the socket for a project, and every client's hooks
reach that server. A server that finds the socket taken runs without it and
records `mcp-warm-socket-held`, which `pilens_health` shows (off by default). It
does not take over when the first server exits, so start a new server then.

The **edit hook** (`--hook`) checks the file, with language servers, in the
running server. Its report reaches the agent: every error, old ones too, a
warning only when the edit added it, and any check that did not answer. An error
that stays is held for `pilens_turn_end`. The report also lists the errors of the
files that depend on the edited file. It waits at most 2 s for them after the
file's own checks; when some did not answer by then, it says `dependents not
fully checked` and why. With no server, the hook checks the file in its own
process without language servers and without the files that depend on it, lists
everything it finds, and says what was not checked. Pass `--lsp`
(`pi-lens-analyze --hook --lsp`) to run that no-server fallback with language
servers enabled.

The **Stop hook** (`--turn-end`) runs the turn-end checks in the running server.
It has no fallback, because only the server holds the session state. It skips
with a line that names the reason when no server answers, when the server's build
is stale or uses another schema, or when the pass does not finish in time.
Findings from an unfinished pass come back on a later Stop. Its output shows in
your transcript and does not reach the agent. Register `--turn-end` for `Stop`
only: on `SubagentStop` it would run the turn-end checks too.

## What runs when

| When | What runs |
| --- | --- |
| Per edit (`pilens_analyze`, edit hook) | Language servers, tree-sitter, ast-grep, fact rules and linters on the file, errors and warnings. No formatting or fixing. The edit hook with a running server also checks the files that depend on the edited file; `pilens_analyze` does not. |
| Per turn (`pilens_turn_end`, Stop hook) | knip on the edited files, tests, and the warning summaries. The circular-dependency check runs only with `turnEnd.madge.enabled`. Tests run in the background, so their results can arrive on a later turn. |
| Per session (`pilens_session_start`) | Full project scans, complexity baselines and language-server warm-up. |

A `pilens_analyze` call checks the file and does not add it to the turn-end list.
After edits that the edit hook checked in the running server, call
`pilens_turn_end` with no `files`. Name any other edited file in `files`,
including one that the hook checked while no server was running.

## Warm and fresh mode

`pilens_analyze` takes `mode`:

- `warm` (default) runs in the server and reuses its running language servers.
  It runs the code the server started with.
- `fresh` starts a new process that loads the built code from disk, so it
  reflects your latest change to pi-lens. Its language server starts cold and
  may not answer in time on a large project. A fresh language-server result of
  0 is not "clean". Check the `lsp` field (`ran`, `status`, `diagnosticCount`),
  or use `warm`.

To measure a change to pi-lens, turn on `pilens_rebuild` and `pilens_latency`.
Both are off by default, see the tool table. Run `pilens_rebuild`, then
`pilens_analyze` with `mode: "fresh"`, then `pilens_latency`. `pilens_rebuild` is
listed only in a checkout that can rebuild itself.

## MCP tool surface

| tool | maps to | purpose |
|------|---------|---------|
| `pilens_analyze` | `analyzeFile` (warm) / worker (fresh) | run the per-edit pipeline on a file; returns diagnostics + timing. `mode: warm\|fresh`. **Correctness + mechanism probe.** Each `latency.runners[]` row carries `failureKind` when the runner set one: `failed` + `blocking_diagnostics` is a run whose findings failed the check; `failed` with any other kind, or none, is a runner that produced no usable result. |
| `pilens_ast_grep_search` | `ast_grep_search` | AST-aware structural search. |
| `pilens_ast_grep_replace` | `ast_grep_replace` | AST-aware structural replace. |
| `pilens_diagnostics` | `lens_diagnostics` | session or LSP diagnostics, selected by `source`, `scope`, and `severity`. `auxiliary` (`summary` default, `full`, `none`) groups, inlines, or omits auxiliary scanner findings; `includeRules`/`excludeRules` filter by `tool:rule`, bare rule, or `tool:*` (exclude wins); `ruleOffset` pages the auxiliary summary within the 16,000-character output budget. Omitted/filtered counts and any `nextRuleOffset` appear in the rendered text, since MCP strips `details`. |
| `pilens_effective_config` | `effective_config` | resolved configuration and provenance, plus a digest of every config path inspected. Adding, removing or editing a readable config file resets the MCP session on the next call; edits to a file that stays unreadable (including one over 1 MiB) do not. |
| `pilens_project_scan` | `scanProjectDiagnostics` | project-wide cheap scan. |
| `pilens_latency` | `getLatencyReports` | latency records (latency.log schema). **Review-loop measurement.** Off by default (`tools.latency.enabled: true`). |
| `pilens_health` | `/lens-health` internals | runtime health snapshot. Off by default (`tools.health.enabled: true`). |
| `pilens_lsp_navigation` | `lsp_navigation` | IDE-style LSP navigation. |
| `pilens_module_report` | `module_report` | navigable module outline and dependents. |
| `pilens_project_report` | `project_report` | project-level structure and diagnostics report. |
| `pilens_read_enclosing` | `read_enclosing` | read the smallest enclosing symbol or callback. |
| `pilens_read_symbol` | `read_symbol` | read one symbol body. |
| `pilens_rebuild` | `npm run build:dist` | rebuild dist so `fresh` reflects the latest commit. Makes the loop self-contained. Off by default (`tools.rebuild.enabled: true`). |
| `pilens_session_end` | session lifecycle | close the MCP session and flush lifecycle state. |
| `pilens_session_start` | session lifecycle | initialize session state and caches. |
| `pilens_symbol_search` | `symbol_search` | search the persisted symbol index. |
| `pilens_turn_end` | turn lifecycle | settle turn-end work and return findings. |

Every tool's `inputSchema` (from `tools/list`) is also the set of argument keys
the dispatcher accepts without comment: an undeclared key is reported in the
result (a leading `Ignored unknown argument(s) ...` line, plus
`structuredContent.ignoredArguments`). An ignored key that leaves a required
input missing, or that is a declared parameter the call did not send written
another way (`pilens_module_report {"filePath": ...}` for `path`; the three tools
that declare `filePath` as an alias run it instead; predicate in
[public-api-stability.md](public-api-stability.md)), turns the call into an error
instead of a run on defaults; a looser "did you mean" stays a warning (#3749;
details in [agent-tools.md](agent-tools.md)). The check is the one seam in
`mcp/server.ts` `tools/call`, through `mcp/tool-arguments.ts`.
