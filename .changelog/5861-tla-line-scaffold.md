---
section: Changed
audience: internal
---

- `scripts/pr-body-sections.mjs` now also generates the `TLA+ unaffected:` line: a refused stub naming the family the coverage map's unmet row gates on, nothing (or a stderr advisory) for rows that satisfy, unmodelled or unclassifiable, and exit 2 when the map is unreadable. (refs #5861)
