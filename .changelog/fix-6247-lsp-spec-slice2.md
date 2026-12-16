---
section: Changed
audience: internal
---

- The LSP spec contract now has a rule row for every method the client sends or handles (49 rows, 35 new, each quoting its 3.18 text), and a census test refuses a send or handler with no rule, a rule with no send or handler, and any method it cannot resolve to a literal. The conformance probe writes a `#` comment for Dockerfile, CMakeLists.txt, `.cmake`, `.fish` and `.zsh`. (refs #6247)
