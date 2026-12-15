---
section: Fixed
audience: user
area: install
---

- **pi-lens installs from git under Bun and pnpm.** A `pi install git:` under Bun now builds pi-lens with Bun's own `bun x` where it used to stop at the build step, and pnpm 10 and 11 no longer stop on the `packageManager` pin. A release is now tagged and published only after a git install of that exact commit under npm, Bun and pnpm loads in pi. pnpm 12 installs but skips the build step, so pi-lens does not load there yet. (refs #6193, #6194)
