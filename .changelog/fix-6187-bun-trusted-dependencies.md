---
section: Fixed
audience: user
area: install
---

- **Bun git installs now run the approved `@ast-grep/cli` postinstall.** `trustedDependencies`
  lists the packages `allowScripts` approves, so `ast-grep` no longer warns and resolves its binary
  on every call, and `check:allow-scripts` fails when the two lists drift. (refs #6187)
