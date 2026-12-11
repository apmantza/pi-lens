---
section: Fixed
audience: internal
---

- The LSP spawn marker checks containment on whole path segments. A `--config` path in a sibling of the temp directory no longer gets a registry marker (refs #2556).
