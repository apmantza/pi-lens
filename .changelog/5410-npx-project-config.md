---
section: Fixed
audience: user
area: runners
---

- **Tools with no local install now follow the project's config.** Biome, Prettier, madge, jscpd and the test runners no longer run through `npx` from pi-lens's own folder, where your `biome.json` and other config were not read, so excluded files could be rewritten. pi-lens installs the tool and runs it in your project, or says it is unavailable. (refs #5410)
