---
section: Fixed
audience: user
area: config
---

- **A UTF-16 `pyrightconfig.json` or markdownlint JSON rules file is now reported by its encoding.** Both read through the same JSON reader as `tsconfig.json`, so the encoding is logged once, and the markdownlint autofix decline says to re-save the file as UTF-8 instead of "cannot be parsed". (refs #5980)
