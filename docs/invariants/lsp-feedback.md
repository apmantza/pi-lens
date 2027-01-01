<important if="touching LSP feedback, conformance, and verdict rules">

### LSP feedback and conformance

- pi-lens builds real-time LSP feedback in three layers. The LSP 3.18
  specification is the default. A per-server trait is only a declared, measured
  deviation from a named rule. pi-lens verdict and timing policy is not a
  specification deviation and never hides in a trait.
- **Specification default.** `clients/lsp/spec-contract.ts` owns the rule ids
  (`SPEC_RULES`, `RULE_IDS`) and the one read path (`deviationFor`). Implement
  each rule's default handler once, keyed by rule id. `answerRulesFor`
  (`clients/lsp/answer-rules.ts`) resolves a client's rules once.
  `CONFORMANT_ANSWER_RULES` (`clients/lsp/diagnostic-evidence.ts`) is the
  default for a server that declares no deviation.
- **Measured deviation.** A deviation names its rule id, observed behaviour,
  server version, and measured matrix cell (`Deviation` in
  `clients/lsp/spec-contract.ts`). `clients/lsp/server-traits.ts` declares
  server traits (`LspServerTraitDeclaration`, `serverTraits`). Delete or
  measure a trait that names no rule id or no matrix measurement. Read every
  deviation through `deviationFor`; no per-server name branch outside the
  deviation table decides a verdict.
- **pi-lens policy.** `clients/lsp/wait-policy/` owns wait tiers and timing
  strategy (`SERVER_DIAGNOSTIC_STRATEGIES`, `confirmSilence`), and
  `clients/lsp-budget.ts` owns the cross-process LSP budget (`decideLspBudget`,
  `getLspBudgetCeiling`). `clients/lsp/diagnostic-binding.ts` owns touch
  confirmation and unavailable semantics (`resolveTouchVerdict`,
  `primaryUnavailableCause`). `clients/dispatch/types.ts` owns the clean
  verdict (`cleanVerdict`, `checkedVerdict`). Keep this policy in its owning
  modules, never encoded as a specification deviation.
- **File size.** `.oxlintrc.json` caps the code lines of `clients/lsp/client.ts`
  and `clients/lsp/index.ts`; a change that takes lines out of either lowers
  its cap in the same PR, and one that needs more moves something out first.
- **Correctness.** A verdict (clean, blocker, inconclusive, unavailable)
  describes the bytes the agent last wrote, or says it cannot. Read a stored
  answer through `readStoredAnswer` (`clients/lsp/diagnostic-evidence.ts`). A
  stale, mismatched, or unattributed version-less answer never confirms clean
  (`emptyAnswerStands`, `AnswerRules`). An empty answer that may belong to an
  earlier send is unattributed, and the tsserver ask counts only for the send
  held before and after it (#6549). `isPreEditAnswer`
  (`clients/dispatch/integration.ts`) rules a pre-edit answer unconfirmed, and
  `unansweredPrimaries` (`clients/lsp/index.ts`) names a file no primary
  answered. Keep unavailable and inconclusive distinct from clean: only
  `checkedVerdict` and `cleanVerdict` may prove clean.
- **Timeliness.** Give every wait a named budget from the wait policy table
  (`aggregateWaitMs`, `debounceMs`, `pullRetryBudgetMs`, `silentQuietWindowMs`,
  `workspaceIndexingWarmWaitMs`, `coldSpawnSyncConfirmMs`,
  `progressBeginGraceMs`; most live in `clients/lsp/wait-policy/strategies.ts`,
  find the rest with `git grep`), capped by
  its dispatch ceiling and sized from a measurement. A burned budget reads
  inconclusive, never clean (`resolveTouchVerdict` with `diagnosticsTimedOut`).
  The nightly production-budget layer (`scripts/lib/lsp-production-budgets.mjs`:
  `productionBudgetMs`, `classifyWarmClean`) reads the built wait policy and
  dispatch ceilings at production values, and it reds on a budget burn.
- **Entry.** Add a behaviour as a rule id in `SPEC_RULES`
  (`clients/lsp/spec-contract.ts`) with its default handler and probe, then
  measure it in the nightly matrix (`scripts/probe-lsp-conformance.mjs`;
  `DECLARED` and `judgeRow` in `scripts/lib/lsp-conformance.mjs`). Declare a
  deviation through `deviationFor` only with its `Deviation.measuredIn` record.
  A deviation names a measured probe, never a pending rule (`ruleProbeKey`).
- **Deletion proof.** A conforming matrix cell can measure a pi-lens handler
  working; it never proves the handler is unnecessary. Delete a trait only
  when you measure its guarded path, its cell carries multi-night evidence
  (`carryNights` in `scripts/lib/lsp-conformance.mjs`; `nights` and
  `reproduced` in the matrix; `nights` counts consecutive UTC capture days,
  so several runs on one day are one night), and you name the client reader whose verdict
  would change (`flagEvidence`; `STRATEGY_TABLE_TRAITS` in
  `clients/lsp/server-traits.ts`).

</important>
