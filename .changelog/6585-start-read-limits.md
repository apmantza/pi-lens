---
section: Fixed
audience: user
area: config
---

- **Oversized or unusual project files no longer stop a session from starting.** Before, pi-lens read settings, `package.json`, `tsconfig.json`, `.gitignore`, language manifests and the TypeScript build cache whole, so a very large file or a named pipe could use up memory or stop the session from starting. Settings files stop at 1 MiB, other project files at 8 MiB and a build cache at 64 MiB. A file past its limit is left unread and reported once per session, and what it says does not apply. Links to regular files work as before. (refs #6585)
