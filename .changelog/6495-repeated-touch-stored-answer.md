---
section: Fixed
audience: user
area: lsp
---

- **A repeated touch of unchanged text now keeps the helper server answer.** The second touch sends opengrep, ast-grep, and typos nothing for text they already hold, so it now reads their stored answer as confirmed instead of waiting up to 2 s and reporting partial. A rule-file edit after opengrep starts still reads partial. (refs #6495)
