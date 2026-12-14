---
section: Fixed
audience: user
area: runners
---

- **A cold first tool probe now gets a first-use budget instead of skipping the tool.** On a cold host the first version probe or toolchain scan can outlast the warm budget, so an installed tool such as helm or go-vet was skipped on the first edit of a session. The first probe of each tool now runs under a stated budget the edit wall can wait for, and a runner that probes several checkers in series (cpp-check's compiler search, fish-indent, elixir-check, psscriptanalyzer's PowerShell search) shares one wall deadline across them instead of restarting the budget per probe, so the first edit keeps its findings or skip reason. Warm checks, missing tools and explicit timeouts are unchanged. (refs #6118)