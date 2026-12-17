---
section: Fixed
audience: user
area: lsp
---

- **A late primary language error now reaches you and blocks commit.** While its check still runs a Rust file reads as not finished instead of clean, and the error is delivered at turn end and held by the commit gate while it stands. (refs #6094)
