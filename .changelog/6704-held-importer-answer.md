---
section: Fixed
audience: user
area: lsp
---

- **pi-lens confirms a fixed Java importer more often in a large project.** After you fixed a file, pi-lens could say that a Java file which uses it had no confirmed clean result, although the Java language server had already cleared its error. pi-lens now asks the server once more when it holds such an answer back. It still says "unconfirmed" when the server skipped an earlier check. (refs #6704)
