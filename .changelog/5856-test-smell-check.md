---
section: Added
audience: internal
---

- **Advisory diff-scoped test-smell check.** `node scripts/test-smells/check-test-smells.mjs --base <ref>` reports the mechanical test smells (no assertion, tautology on the test's own setup, smoke-only assertions) on lines a PR diff adds against the merge base. T1 and T6 are disabled pending precision review; `--audit-disabled` includes them for evaluation. It never gates; the per-smell table with its counter-examples lives in `docs/pi-lens-reviewer.md` "Test smells in added lines" (refs #5856).
