---
section: Fixed
audience: user
area: lsp
---

- **A repeated touch of unchanged text now keeps the helper server answer.** The second touch sends opengrep, ast-grep, and typos nothing for text they already hold, so it now reads their stored answer as confirmed instead of waiting up to 2 s and reporting partial. A repeat also stays partial when opengrep's rule file is edited or removed after it starts; a touch that sends the file still accepts an answer made under the old rules. (refs #6495)
