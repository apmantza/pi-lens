---
section: Changed
audience: internal
---

- **The TLA+ coverage gate now judges a change by the symbol it lands in.** A coverage-map row may list anchors (a top-level symbol, a `Class.member` or an index.ts hook) with the families that model each, and the PR-body lint compares the pre- and post-image ASTs (oxc-parser). Rows of four or more families no longer print a note in place of the gate. A change only to comments, whitespace or types passes, and so does one inside an existing function no anchor names that registers no hook. A change inside an anchored symbol needs a model change or a `TLA+ unaffected:` line for its families, and every other change gates on the whole row. (refs #3878)
