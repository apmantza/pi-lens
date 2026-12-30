---
section: Changed
audience: internal
---

- **The linter nightly checks four more things.** It compares a finding's line and severity, reds a file a run adds to the project (outside each tool's named cache and lock files), lints a file in an awkward folder, and reads a root config from a nested file where the linter has one. Rows run in two parallel shards. (refs #6475)
