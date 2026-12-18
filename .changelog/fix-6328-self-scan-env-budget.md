---
section: Fixed
audience: internal
---

- Wall-clock budgets now come from loaded measurements: the five whole-tree ast-grep self-scan cases get 120 s, the env PATH composition census 240 s, and the pi-mock child-vitest case 60 s; the other self-scan cases keep the 5 s default. The changed-test shuffle job starts its child vitest with the checkout's `node_modules/.bin` on PATH. (refs #6328)
