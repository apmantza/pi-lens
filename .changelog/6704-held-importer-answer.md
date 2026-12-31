---
section: Fixed
audience: user
area: lsp
---

- **A fixed Java importer counts as fixed in a large project.** After you fixed a file, pi-lens could say that a Java file which uses it had no confirmed clean result, although the Java language server had already cleared its error. pi-lens now asks the server once more when it cannot count that answer yet. (refs #6704)
