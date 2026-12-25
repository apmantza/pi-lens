---
section: Fixed
audience: user
area: runners
---

- **A busy machine no longer makes pi-lens drop a finished command's output.** Before,
  pi-lens could miss what a command printed and treat the file as clean. The commit
  check of `--lens-guard` could then allow a commit it should refuse. (refs #6621)
