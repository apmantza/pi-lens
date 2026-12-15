---
section: Fixed
audience: user
area: install
---

- **pnpm now has the `@ast-grep/cli` postinstall approved.** `pnpm-workspace.yaml` lists the packages `allowScripts` approves under `allowBuilds`, the one place pnpm 11 and 12 read them from, and `check:allow-scripts` fails when the two lists drift. A `pi install git:` under pnpm still stops on the `packageManager` check before it runs any script. (refs #6189, #6194)
