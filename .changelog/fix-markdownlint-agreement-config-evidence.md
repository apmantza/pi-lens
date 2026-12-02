---
section: Fixed
audience: user
area: runners
---

- **Markdown autofix can use a PATH binary.** This works without a Node package. It needs a project config and a working `markdownlint-cli2` command. The PATH version can differ from CI. A declared package without lockfile evidence still declines. (refs #3005, #5851)
- **Autofix needs project trust.** Target-file autofix writers now check host project trust before they resolve a tool and again after they take the file hold. Clippy and Dart autofix do not change yet. (refs #5851)
