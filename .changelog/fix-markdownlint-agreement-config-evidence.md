---
section: Fixed
audience: user
area: runners
---

- **Markdown autofix can use a PATH binary.** This works without a Node package. It needs a project config and a working `markdownlint-cli2` command. The PATH version can differ from CI. A declared package without lockfile evidence still declines. Target-file autofix writers now need host project trust before tool resolution and after the file hold. Clippy and Dart autofix do not change yet. (refs #3005, #5851)
