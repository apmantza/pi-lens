---
section: Added
audience: internal
---

- Add the advisory `Prove diff (advisory)` per-PR CI job in `.github/workflows/ci.yml` running `scripts/prove-diff.mjs --base HEAD^1` with a `timeout-minutes` pin at least 20 minutes above `MUTATION_BUDGET_MINUTES` (refs #5854).
