---
section: Fixed
audience: user
area: tools
---

- **`effective_config` no longer reports an opt-in runner as selected while it is off.** `trivy-config` and `helm-render` showed `selected` on every default project, although dispatch skips both until `trivy.enabled` or `helm.renderValidation.enabled` is set. A file's `tools[]` now names them `not-enabled`, the reason dispatch uses. On an unconfigured Go, Kotlin or PHP project, `golangci-lint`, `detekt` and `phpstan` now skip as `not-configured` instead of `not-preferred`. Asking the report also no longer emits a config notice: the opt-in gates read consent quietly, while dispatch still reports. (refs #5830)
