---
section: Added
audience: user
area: config
---

- **`widget.autoClearTurns` retires stale footer rows.** With a whole number N, a footer row retires after N full untouched turns without new evidence, once the file's last check completed and the row holds no finding, unchecked notice, or formatter failure; unfinished records are kept. `0` (default) keeps every row until a newer check replaces it. (refs #6415)
