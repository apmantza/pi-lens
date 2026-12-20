---
section: Added
audience: user
area: config
---

- **`widget.autoClearTurns` retires stale footer rows.** With a whole number N, a footer row whose file last had evidence more than N full untouched turns ago leaves the widget at the next turn boundary, and only while it holds no finding, unchecked notice, or formatter failure. `0` (default) keeps every row until a newer check replaces it. (refs #6414)
