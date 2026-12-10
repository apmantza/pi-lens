---
section: Changed
audience: internal
---

- Folded the path-identity sweep and the project JSON read ratchet into one kernel registry (`tests/support/kernel-registry.ts`) and one sweep. Each kernel row names its owner module, its primitives and pinned exceptions with reasons. A row pins each site's key, and the live keys must be a sub-multiset of them: a fix that removes a site needs no re-pin while its primitive stays at or above its floor, and a swap or a new site is red. Each primitive's floor is four fifths of its pinned keys, rounded up; a fall past it is red until the fallen keys are pruned, so a partly blind matcher is red. `auditSymbolCounts` gained the one-sided mode the subset check runs on.
