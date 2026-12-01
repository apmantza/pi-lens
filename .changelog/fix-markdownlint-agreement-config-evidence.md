---
section: Fixed
audience: user
area: runners
---

- **Markdown autofix now runs in projects that hold a markdownlint config.** A project with no `package.json`, such as a Nix or Go repository, never qualified. Agreement needed lockfile evidence for `markdownlint-cli2`. A `.markdownlint-cli2.jsonc` or similar config now establishes agreement when no package declares the tool. A declared package with no lockfile still declines. (refs #3005)
