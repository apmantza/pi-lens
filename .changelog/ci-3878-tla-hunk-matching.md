---
section: Changed
audience: internal
---

- **The TLA+ coverage gate now judges a change by the symbol each changed line lands in.** A coverage-map row may list anchors (a top-level symbol, a `Class.member` or an index.ts hook) with the families that model each, and the PR-body lint places every added and removed line by AST (oxc-parser). Rows of four or more families no longer print a note in place of the gate: a line in a family symbol needs a model change or a `TLA+ unaffected:` line, and a line outside every family symbol passes. A line the lint cannot attribute gates on the whole row. (refs #3878)
