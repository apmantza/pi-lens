---
section: Fixed
audience: user
area: runners
---

- **A linter that names your file from another folder no longer reads clean.** The linters that keep only your file's findings now read each reported path against the folder the tool uses. If none of the reported paths exists, the run counts as unanswered. Rust workspace members, Trivy, SpotBugs, Helm paths with spaces, and the line numbers of shfmt and fish_indent are fixed. (refs #6761)
