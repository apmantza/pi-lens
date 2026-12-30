---
section: Fixed
audience: user
area: lsp
---

- **A repaired error in an importer is no longer reported as current.** The check after an edit now asks a language server again when it can, instead of trusting an answer sent before the check started. TypeScript, Python, Java and C++ dependents are affected. An importer the server does not answer for is named as not confirmed. An importer whose repeated send got no answer is sent once more when its server answered others. (refs #6708)
