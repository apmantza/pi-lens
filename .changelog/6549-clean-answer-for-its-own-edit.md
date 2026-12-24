---
section: Fixed
audience: user
area: lsp
---

- **A late clean answer no longer makes the next edit look clean.** When a language server answered one edit only after you had made the next, its "no errors" could be shown as the result of the new edit, even if that edit broke the file, and a commit went through. With a server that answers once per edit, or that pi-lens can ask, such as TypeScript, the file now reads as not confirmed until the new edit has its own answer. A clean answer can still count too early from a server that repeats its answers, such as taplo, or that takes far longer than on the edit before. (refs #6549)
