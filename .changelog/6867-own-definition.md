---
section: Fixed
audience: user
area: tools
---

- **A file that calls its own function is no longer a listed dependent.** The turn-end note "Cascade could not place every dependent" named JavaScript, TypeScript, Python, Go and shell files that define the name themselves. A file stays listed when anything in it may bind that name again, such as a parameter, a local variable or a later import. (refs #6867)
