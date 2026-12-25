---
section: Fixed
audience: user
area: rules
---

- **The hardcoded-secret rules no longer flag names that only contain a secret word.** Python, Go, Ruby and C now judge whole words of a variable name, so `author`, `tokenizer` and `token_type` stay quiet. An empty or interpolation-only value is quiet too. Thanks @dedlocc. (refs #6608)
