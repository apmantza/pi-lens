---
section: Changed
audience: internal
---

- release-qa gains `--mode release`, where a SKIPPED or UNTESTED `git-install-*` row leaves the run INCONCLUSIVE (exit 3) instead of ship-with-caveats; an unknown `--mode` is a usage error (refs #6239)
