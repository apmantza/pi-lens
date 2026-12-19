---
section: Fixed
audience: user
area: rules
---

- **CodeRabbit ast-grep rules now resolve through the shared rule-source owner.** Rule descriptions load the coderabbit rules directory in both the client and the rule manager, rule-id normalization keeps every bundled CodeRabbit language suffix under aliased rule paths, and bundled rule health keeps reporting the package rule directories when user rule paths alias them. (refs #6385)
