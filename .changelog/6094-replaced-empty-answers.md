---
section: Fixed
audience: user
area: lsp
---

- **A finding that replaces a language server's early "clean" now reaches you.** Servers such as ElixirLS, SourceKit-LSP and the F# server can answer "no problems" while they still load, and report the error a moment later. That error now arrives at the end of the turn or run. With `--lens-guard`, it also blocks a commit while it stands. A finding you had not yet been told also survives your next edit unless the server has answered again; it is shown as a warning that says it was found before that edit. (refs #6094)
