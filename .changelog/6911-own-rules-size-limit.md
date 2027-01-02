---
section: Changed
audience: user
area: rules
---

- **pi-lens's own rules now skip a file over 1 MB.** Its ast-grep, tree-sitter and fact rules, secret checks included, and the import reading for blocker checks, no longer read such a file; the edit and the full scan say "not checked: too large", a skip never holds a commit, and an earlier blocker from those rules is dropped unconfirmed, and returns as new if the file shrinks back under 1 MB. Language servers and linters still run. (refs #6911)
