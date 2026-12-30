---
section: Fixed
audience: user
area: runners
---

- **A linter that names your file from another folder no longer reads clean.** Each linter runner now reads a reported path against the folder its tool uses, and a report that names no file that exists counts as no answer. Rust workspace members, Trivy, SpotBugs, Helm paths with spaces, shfmt and fish_indent lines are fixed. (refs #6761)
