---
section: Fixed
audience: user
area: tools
---

- **`lens_config` no longer reports a runner as selected when the lint policy skips it.** On a project with an ESLint config, oxlint and biome-check-json showed `selected` while dispatch skipped both, and ktlint did the same in a project that formats with ktfmt. `effective_config` and `pilens_health` now ask each runner's own policy gate and name the reason dispatch uses (`not-preferred`, `configured-non-biome-linter`). (refs #5830)
