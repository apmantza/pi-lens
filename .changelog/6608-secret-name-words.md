---
section: Fixed
audience: user
area: rules
---

- **The hardcoded-secret rules no longer flag names that only contain a secret word.** Python, Go, Ruby and C now stay quiet on `author`, `tokenizer`, `passwordless`, names ending in words such as `type` or `url`, and values with no literal text. Some joined names, such as `authcode`, no longer fire. Thanks @dedlocc. (refs #6608)
