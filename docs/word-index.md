# Feature — word index + `symbol_search` (discovery funnel)

An identifier-aware inverted index over source files, ranked with BM25, that
answers "which files are most relevant to `<query>`" by identifier — the
lexical half of the "codebase mental model" ask (#162). Implementation:
`clients/word-index.ts`.

## What it is

- **Inverted index**: one posting per `(token, file, line)` — a token
  repeated on the same line counts once, so term frequency is "lines
  mentioning the token", not raw occurrence count.
- **BM25 ranking** (`k1=1.2`, `b=0.75`) over the query's identifier tokens.
- **Priors**: files under `tests?/__tests__/spec/vendor/node_modules/
  examples?/fixtures?/dist/build/coverage` (or matching `.test.`/`.spec.`)
  are demoted ×0.3; doc/data files (`.md`, `.json`, `.yml`, `.lock`, …) are
  demoted ×0.5 — so a real source match isn't starved by a README or a test
  fixture repeating the same identifier.
- **Optional graph-centrality boost**: when the project snapshot's
  `reverseDeps` (importedBy) is available, well-connected files get a
  `1 + log(1 + importers)/4` multiplier (`centralityFromReverseDeps`) — a
  file many others import ranks a little higher for the same BM25 score.

It complements rather than duplicates the host's `grep`: grep finds raw
substrings, this ranks files by identifier relevance.

## Tokenization

`splitIdentifier` (`clients/word-index.ts`) splits each identifier across
camelCase, PascalCase, snake_case, kebab-case, dotted, and digit boundaries,
lowercases every piece, drops sub-tokens under 2 chars, and filters a small
language-agnostic stopword list (`the`, `const`, `function`, `async`, `pub`,
`impl`, …). The whole lowercased identifier is kept alongside its parts:

```
getUserByID   → getuserbyid, get, user, by, id
MAX_RETRY_2   → max_retry_2, max, retry, 2
HTTPServer    → httpserver, http, server
```

`tokenizeLine` extracts identifier-shaped substrings from a line and runs
each through `splitIdentifier`; queries are tokenized the same way so
`"authenticate user"` matches `authenticateUser`, `auth_user`, etc.

## Query prefix filters (#1450)

The query string can mix plain terms with composable `key:value` filters,
parsed by `parseWordIndexQuery` (`clients/word-index.ts`) before tokenization:

- `lang:<kind|id>` — resolved by `resolveLanguageScope`
  (`clients/language-registry.ts`), the one owner shared with the structured
  `lang`.
- `file:<substr>` — path substring match against the index's own stored path,
  normalized through `wordIndexKey` (case-folded on win32 only, matching how
  the index's own path-keyed maps already fold win32 paths, #1025).
- `ext:<ext>` — path-suffix match on the index's display path, case-insensitive,
  leading dot optional (`ext:ts` and `ext:.ts` are equivalent; `ext:test.ts`
  matches `foo.test.ts`; `ext:ts` does not match `foo.tsx`).
- Any filter may be negated with a leading `-` (`-file:test`).

Example: `lang:jsts file:clients/ -file:test rank`. Multiple positive filters
of the SAME key OR together; different keys AND; negations always subtract.
Filters are applied as a `fileFilter` predicate BEFORE BM25/priors/centrality
scoring (same seam as the pre-existing `paths`/`lang` structured options,
#771), so a surviving file's score is unaffected by filtering. An unrecognized
`key:` token passes through as an ordinary search term (colon-bearing terms
like `std::vector`, URLs, and Windows paths search normally). The query
contract is owned by the tool description (`SYMBOL_SEARCH_QUERY_DESCRIPTION`
in `tools/symbol-search.ts`); this page does not restate it. Both the pi
`symbol_search` tool and the MCP `pilens_symbol_search` mirror inherit the
syntax for free since both pass their `query` argument straight through to
`searchWordIndex` (the entry point where parsing happens).

DF-normalization: BM25's per-token `idf` is computed from the FULL,
unfiltered posting for that token before `fileFilter` is applied per
candidate file — a filtered query reuses the global, corpus-wide document
frequency rather than recomputing it over the filtered subset. Documented as
an acceptable approximation (see the doc comment on `searchWordIndex`).

## Lifecycle

The index is built/refreshed in **every** startup mode: load the persisted
copy from the project snapshot, rebuild if stale by project seq, persist
back into the same snapshot (`serializeWordIndex`/`deserializeWordIndex`).
It shares one file-walk-and-read implementation (`collectWordIndexDocs`)
across every build path — session-start, quick-mode warmup, and the cold
background trigger — so a bound or skip-rule change lands once.

`symbol_search` / `pilens_symbol_search` are otherwise stateless callers: no
`RuntimeCoordinator`, no session lifecycle, just a synchronous read of the
persisted snapshot. When no index exists yet for a workspace (an MCP-only
session that never ran `pilens_session_start`, or the session-start build
hasn't finished), the call never blocks on a project walk — it fires a
single bounded background build (`triggerBackgroundWordIndexBuild`, deduped
per resolved cwd) and returns `available: false` with an honest retry hint
immediately (#348 phase 1, decision 3).

## Warm per-edit maintenance (#348 phase 2, #6776)

One live index per root, owned by `clients/word-index-live.ts`. A session_start
publish makes the session's index that object, and a search reads it. After
each edit or delete, `refreshWordIndexForFile` admits only what a full build
admits and replaces or drops the document. With no live index the path is noted
and applied at the next publish or load; only `pilens_analyze` (and the hook
through it) loads the stored copy on an edit, since no session may publish in
that process.

## Caps and boundaries

- **≤6000 files, ≤512KB per file** (the file cap is passed into the walk;
  `WORD_INDEX_MAX_BYTES` in `clients/word-index.ts`) — shared by every
  build path and the per-edit update path alike.
- **Deletes** reach the index for files the agent deletes (a removed folder
  drops every document under it). A delete made outside the agent ages out at
  the next session-start refresh.
- **What it is not**: not a substring/trigram index — raw substring search
  is `grep`'s job, not this index's. Not a semantic/embedding index — no
  vector store, no model call; pure deterministic BM25 over identifier
  tokens, zero new dependencies.

## See also

- `clients/word-index.ts` — implementation, tokenization, BM25, persistence,
  cold-build trigger, debounced per-edit persist
- `tools/symbol-search.ts` — pi tool wrapper
- `mcp/server.ts` (`pilens_symbol_search` handler) — MCP wrapper + staleness note
- `clients/lens-engine.ts` (`symbolSearch`) — the shared engine seam both surfaces call
- `clients/word-index-live.ts` (`refreshWordIndexForFile`,
  `acquireWarmWordIndex`) — the per-edit maintenance seam and the live index
- `tests/clients/word-index.test.ts`, `word-index-incremental.test.ts`,
  `word-index-per-edit.test.ts`, `word-index-persist.test.ts`,
  `word-index-lifecycle.test.ts` — unit + equivalence tests
- `tests/tools/symbol-search.test.ts` — pi tool test
- [docs/module-report-read-symbol.md](module-report-read-symbol.md) — the
  next two steps of the discovery funnel
