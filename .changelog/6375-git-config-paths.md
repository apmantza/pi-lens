---
section: Fixed
audience: user
area: config
---

- **Paths from git and config files now name the right file.** Ignored and
  tracked files with accented names are recognised, `tsconfig.json` path aliases
  start at the config that sets them, and the commit check, yamllint, opengrep
  and seed lanes work from a folder reached through a link. (refs #6375)
