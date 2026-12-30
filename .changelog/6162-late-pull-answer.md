---
section: Fixed
audience: user
area: lsp
---

- **A main language server's late answer to a document check keeps its error.** The request used to be cancelled at its time limit and the answer thrown away. It now stays open and its reply is told at the next turn end, even one that edits nothing; ruby-lsp keeps the cancel, because it answers such a request from the old text. The "silent" coverage notice no longer counts as a code-quality warning. (refs #6162)
