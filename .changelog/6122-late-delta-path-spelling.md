---
section: Fixed
audience: user
area: blockers
---

- **Windows late-answer findings now keep path identity.** On Windows, late language-server answers now match rows from the inline dispatch across path spellings: old late errors keep their existing-finding note and are not requested again when `contextInjection.requirePreExistingFixes` is false; late primary blockers deduplicate against held-back notes and open errors; repeated blocker lines stay suppressed, and the turn-end replay replaces its stale text instead of repeating it. Late findings keep their relative display path and error history. (refs #6122)
