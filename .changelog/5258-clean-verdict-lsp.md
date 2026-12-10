---
section: Fixed
audience: user
area: lsp
---

- **`lsp_diagnostics` reads "confirmed clean" only when a language server answered for this content.** A second pi-lens session sharing a checkout read "confirmed clean" when the first session's reply carried no confirmation. The same happened to a file whose check returned no answer, which then fell back to the last stored diagnostics. Both now read unconfirmed and say that no language server answer arrived. These rows do not update the footer and do not retire a blocker, and a confirmation kind that pi-lens does not recognize is never read as clean. For TypeScript, a row from tsserver, a capability that publishes on a clean file, or the tsserver sync request is still enough to confirm clean. Workspace results cached before this change are checked again, and a result that stays unconfirmed is not cached. (refs #5258)
