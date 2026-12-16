---
section: Changed
audience: internal
---

- The release workflow installs the published package under npm, pnpm and Bun with the latest pi and opens a p1 issue when pi does not load it, and release-qa gains `--mode release`, where a SKIPPED or UNTESTED `git-install-*` row is no ship verdict (refs #6239)
