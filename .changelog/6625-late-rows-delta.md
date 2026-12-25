---
section: Fixed
audience: user
area: blockers
---

- **Old errors now show in full and old warnings stay quieter.** An edit lists
  each linter error the file already had and asks for a fix, without blocking.
  Turn end and the idle message no longer report late linter or scanner warnings
  the file already had, and turn end counts the ones pi-lens cannot place. The
  fallback Biome config reports style rules as warnings. With
  `contextInjection.requirePreExistingFixes: false`, old errors are listed
  without the request to fix them. (refs #6625)
