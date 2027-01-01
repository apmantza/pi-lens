---
section: Fixed
audience: internal
---

- A test run no longer falls back to a `.ts` source when its built `.js` is missing. The import fails and asks for `npm run build`. (refs #4909)
