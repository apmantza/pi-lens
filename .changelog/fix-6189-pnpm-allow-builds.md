---
section: Fixed
audience: user
area: install
---

- **pnpm git installs now run the approved `@ast-grep/cli` postinstall.** `pnpm-workspace.yaml` lists the packages `allowScripts` approves under `allowBuilds`, the one place pnpm 11 and 12 read them from, so `ast-grep` no longer warns and resolves its binary on every call, and `check:allow-scripts` fails when the two lists drift. (refs #6189)
