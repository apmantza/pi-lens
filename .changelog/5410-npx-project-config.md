---
section: Fixed
audience: user
area: runners
---

- **Tools with no local install now follow the project's config.** Biome, Prettier, madge, jscpd and the test runners no longer run through `npx` from pi-lens's own folder, where your `biome.json` and other config were not read, so excluded files could be rewritten. pi-lens now uses an installed tool, and installs Biome, Prettier, madge or jscpd when allowed. A test runner that is not installed is skipped. (refs #5410)
