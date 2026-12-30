---
section: Changed
audience: internal
---

- **The linter nightly checks four more things on every linter.** It compares a finding's line and severity, requires that a run leave the project's files alone, lints a file in an awkward folder, and reads a root config from a nested file. Rows run in two parallel shards. (refs #6475)
