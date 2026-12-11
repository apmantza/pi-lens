---
section: Fixed
audience: user
area: lsp
---

- **The first C# check of a session now returns its diagnostics.** A language
  server that registers pull diagnostics after a check has started, as
  csharp-ls does, is now asked for them at once. The check used to wait for a
  message that never came and then reported a timeout. A file is also no longer
  reported clean on an answer asked for or given before the server announced
  that it was loading the project. (refs #6073)
