---
section: Changed
audience: internal
---

- Folded the path-identity sweep and the project JSON read ratchet into one kernel registry (`tests/support/kernel-registry.ts`) and one sweep. Each kernel row names its owner module, its primitives and pinned exceptions with reasons. A row pins each site's key, and the live keys need only be a subset of them: a fix that removes a site needs no re-pin, while a swap or a new site is red. Each primitive's floor is four fifths of its pinned keys, so a partly blind matcher is red. `auditSymbolCounts` gained the one-sided mode the subset check runs on.
