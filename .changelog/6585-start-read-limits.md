---
section: Fixed
audience: user
area: config
---

- **Session start now reads only regular project files of a limited size.** Before, pi-lens read settings, `package.json`, `tsconfig.json`, `.gitignore`, language manifests and the TypeScript build cache whole, so a very large file or a named pipe could use up memory or stop the session from starting. Settings files stop at 1 MiB, other project files at 8 MiB and a build cache at 64 MiB. A file that is not read is reported once per session and is not treated as empty or absent. Links to regular files work as before. (refs #6585)
