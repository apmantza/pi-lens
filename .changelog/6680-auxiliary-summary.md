---
section: Changed
audience: user
area: tools
---

- **Auxiliary diagnostics are summarized by default instead of flooding the result.** `lens_diagnostics` and `lsp_diagnostics` now summarize auxiliary findings by default, filter them by rule with the new `includeRules` and `excludeRules` parameters, page large summaries with `ruleOffset`, and hide them on request with `auxiliary` (`summary`, `full`, or `none`), all under a 16,000-character cap with explicit omitted and filtered counts. (refs #6680)
