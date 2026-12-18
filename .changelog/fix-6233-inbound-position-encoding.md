---
section: Fixed
audience: user
area: lsp
---

- **Findings from a UTF-8 language server now report the right column.** A server that picked UTF-8 positions (rust-analyzer, recent gopls) had every finding past a multibyte character reported one or more columns off, and its code actions were requested at a doubly shifted position. Inbound positions are now converted once, when the answer is stored, so the displayed column, cross-server deduplication, and code-action requests all agree. (refs #6233)
