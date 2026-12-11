---
section: Fixed
audience: user
area: lsp
---

- **The first C# check of a session now returns its diagnostics.** A language
  server that registers pull diagnostics after a check has started, as
  csharp-ls does, is now asked for them at once. The check used to wait for a
  message that never came and then reported a timeout. (refs #6073)
