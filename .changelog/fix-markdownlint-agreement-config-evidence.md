---
section: Fixed
audience: user
area: runners
---

- **Every linter autofix now requires host project trust.** Project config and PATH binaries run only in a trusted project, markdownlint autofix enforces target-only writes on both lockfile and PATH routes, and package-wide fixers (Clippy, Dart) require an explicit `autofix.packageWide` opt-in in `.pi-lens.json` and name any non-target modified files. (refs #3005, #5851)
