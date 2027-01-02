---
section: Fixed
audience: user
area: runners
---

- **A linter run that checked nothing, or dropped your config, no longer reads as clean.** `go vet` now checks the edited file by itself when another file of its package does not compile, golangci-lint's autofix now fixes the edited file in a package of several files, and SwiftLint and PSScriptAnalyzer now say when they could not read your settings file. (refs #6775)
