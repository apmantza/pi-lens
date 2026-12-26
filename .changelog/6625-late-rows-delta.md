---
section: Fixed
audience: user
area: blockers
---

- **Errors now show whatever their age, and old warnings stay quieter.** With
  delta mode on (the default), an edit lists each linter or scanner error in the file that does not block, with
  its line, rule and message. An old one also gets a request to fix it. While
  the conversation still shows an error, a repeat is one short line and starts
  no new request. Turn end and the idle message no longer report late linter or
  scanner warnings the file already had, and turn end counts the ones pi-lens
  cannot place. The fallback Biome config reports style rules as warnings. With
  `contextInjection.requirePreExistingFixes: false`, old errors are listed
  without the request to fix them. (refs #6625)
