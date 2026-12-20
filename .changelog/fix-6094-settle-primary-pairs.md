---
section: Fixed
audience: user
area: lsp
---

- **Late primary findings now reach the agent before settlement.** A settling session collects its own primary language-server answers, records blocking findings for the commit gate, and restores uncollected pairs with a bounded coverage gap. Foreign sessions' pairs and the injected transcript prefix stay unchanged. (refs #6094)
