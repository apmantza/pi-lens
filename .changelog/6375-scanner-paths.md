---
section: Fixed
audience: user
area: runners
---

- **Project scan findings land on the right file behind a linked folder.** When knip, madge, jscpd, gitleaks, trivy, opengrep, govulncheck or the dead-code scan names a file with `..` after a linked folder, pi-lens now opens the file the tool meant. (refs #6375)
