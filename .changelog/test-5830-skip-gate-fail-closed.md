---
section: Changed
audience: internal
---

- The runner skip-gate census scanner (`tests/support/runner-skip-gate-scan.ts`) now fails closed: it admits a listed set of forms, each with the runner that uses it, and counts every other loader, write or computed name as unresolved. Census exemption rows now mute named forms only, so detekt and phpstan still owe `requiresConfig`. (refs #5830)
