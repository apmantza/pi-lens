---
section: Changed
audience: internal
---

- The nightly LSP conformance matrix probes seven more rules on real servers: whether the first answer to an open is final, whether a late answer carries the findings of an earlier text after a burst of two changes, whether a bare save adds a publish, whether a ranged change and a save in one tick are answered with the right set, and the opengrep, fsautocomplete and work-done-progress readiness signals. The flags that rest on them (`seedFirstPush`, `diagnosticsFence`, `rescansOnSave`, `changeAnsweredOnSave`, `didSaveOvertakesChange`, `silentQuietWindowMs`, the progress pair and the vendor notices) now read their probe's own field instead of "not exercised". A checkpoint written mid-run counts only the fixtures already visited. Report-only; no client behaviour changes. (refs #6279)
