---
section: Fixed
audience: user
area: runners
---

- **Lint warnings are no longer hidden by an unrelated finding on their line.**
  A warning from ESLint, oxlint, Biome, ShellCheck or another linter
  disappeared when the language server reported something else there, and a
  blocking Trivy check disappeared beside a hadolint warning. A finding is now
  left out only when another one reports the same problem, so you may see
  warnings that were hidden before. With Biome, an unused variable or import now
  blocks from its lint finding on the first check, where it was a hint before.
  A pair whose lint copy is an error still shows twice, as before. (refs #6590)
