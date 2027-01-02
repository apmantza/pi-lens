---
section: Changed
audience: internal
---

- **The local nightly image holds every tool its rows check.** PSScriptAnalyzer 1.25.0 comes from the shared linter recipe through PSModulePath in the image and tool-smoke.yml, the linter and format rows declare no skips, a linter run that checks SwiftLint also provisions its Swift toolchain, and ElixirLS is provisioned into the prod mix cache its launcher starts from.
