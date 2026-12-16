---
section: Fixed
audience: user
area: lsp
---

- **A server edit that carries both edit shapes is now applied once.** An edit with both `documentChanges` and `changes` wrote both; only `documentChanges` is applied now, as LSP 3.18 requires. The client also declares `workspace.applyEdit`, which some servers (ruff, for one) check before they send an edit, and a refused edit names the change that failed. (refs #6247)
