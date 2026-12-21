---
section: Fixed
audience: user
area: lsp
---

- **Late primary findings now reach the agent before settlement.** A settling session collects its own primary language-server answers, records blocking findings for the commit gate, keeps a delivered blocker pair watermarked without spending its re-arm budget, retires the persisted git-guard record on a clean answer, and restores uncollected pairs with a bounded coverage gap. Settle claims cannot evict each other, and releasing an evicted pair preserves newer marks. Foreign sessions' pairs and the injected transcript prefix stay unchanged. (refs #6094)
