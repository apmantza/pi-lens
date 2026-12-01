---
section: Fixed
audience: user
area: tools
---

- **`effective_config` no longer reports a runner as selected when the lint policy skips it.** On a project with an ESLint config, oxlint and biome-check-json showed `selected` while dispatch skipped both, and ktlint did the same in a project that formats with ktfmt. A file's `tools[]` now asks each runner's own policy gate and names the reason dispatch uses (`not-preferred`, `configured-non-biome-linter`). `pilens_health` is unchanged: it reads no per-file view. (refs #5830)
