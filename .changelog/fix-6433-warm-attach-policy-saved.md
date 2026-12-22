---
section: Fixed
audience: user
area: lsp
---

- **Warm-attached diagnostics now honor the requester's save and scanner coverage.** A judged touch sends its save declaration to the warm process so save-only scanners refresh, and a requested scanner the warm process skips is reported as unconfirmed instead of cached clean. (refs #6433)
