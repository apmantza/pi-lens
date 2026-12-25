---
section: Fixed
audience: user
area: blockers
---

- **Old errors now show in full and old warnings stay quieter.** An edit lists
  each linter error the file already had and asks for a fix, without blocking.
  Turn end no longer lists late warnings the file already had, and counts the
  ones pi-lens cannot place. The fallback Biome config reports style rules as
  warnings. (refs #6625)
