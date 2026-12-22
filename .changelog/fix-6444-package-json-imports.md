---
section: Fixed
audience: user
area: blockers
---

- **Cascade now follows dependents that import through package.json subpath imports.** The review graph and reverse-dependency index resolve `#` imports from the nearest package scope, checking tsconfig `paths` first and honoring conditions, `*` patterns, and source twins. (refs #6444)
