---
section: Added
audience: internal
---

- **A nightly run tests pi-lens inside the standalone pi download** (refs #6475). Every other job started a pi that runs on Node, so scripts that pi-lens started on pi itself (#6794) reached a user first. `node scripts/standalone-pi-smoke.mjs` runs the same rows on your machine.
