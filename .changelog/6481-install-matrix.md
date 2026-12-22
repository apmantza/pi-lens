---
section: Fixed
audience: user
area: install
---

- **A release now installs the package before it publishes it.** The packed file it publishes must install under npm, pnpm and Bun on Linux and Windows, start within budget and run every command. macOS is judged the same way, but an install still waiting for a runner does not hold the release. (refs #6481)
