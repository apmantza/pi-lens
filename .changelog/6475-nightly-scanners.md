---
section: Added
audience: internal
---

- The linter nightly runs the project-wide scanners (madge, knip, jscpd,
  vulture, gitleaks, trivy, govulncheck, opengrep) through `mode=full`, and
  knip, vulture, gitleaks, trivy and govulncheck at turn end too. (refs #6475)
