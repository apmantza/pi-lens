---
section: Changed
audience: internal
---

- Eight positive-number `PI_LENS_*` knob readers (the LSP budget, the full-scan timeout, the review-graph memory and persist caps, the word-index memo backstop, the batch file deadline) read through `toPositiveFinite` instead of their own copy of its guard. No knob changes meaning. (refs #4907)
