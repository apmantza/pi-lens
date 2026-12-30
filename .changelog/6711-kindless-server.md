---
section: Fixed
audience: user
area: lsp
---

- **A write is now checked when only a language server knows the file.** A `.typ` file, or an extension only your own configured server handles, read "no analyzer handles this file type" while the server held an error. (refs #6711)
