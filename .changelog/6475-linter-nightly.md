---
section: Added
audience: internal
---

- The nightly now asks every linter with a fixture row the same questions (planted rule, clean file, excluded file, broken config, autofix bytes), and `scripts/local-nightly.mjs --linters=` runs them locally. (refs #6475)
