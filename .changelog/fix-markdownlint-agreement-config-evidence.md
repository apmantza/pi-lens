---
section: Fixed
audience: user
area: runners
---

- **Every linter autofix now requires host project trust.** Project config and PATH binaries run only in a trusted project, markdownlint autofix enforces target-only writes on both lockfile and PATH routes, and package-wide fixers (Clippy, Dart) require an explicit `autofix.packageWide` opt-in in `.pi-lens.json` and name any non-target modified files. The markdownlint PATH fallback declines when the selected rules file is a `.markdownlint-cli2.cjs`/`.mjs` executable config, is larger than 1 MiB, cannot be parsed, or defines negative globs, when the target path contains characters outside `[A-Za-z0-9_./-]`, or when the CLI2 binary on PATH predates `--no-globs`; each decline names its reason in the diagnostics it reports. (refs #3005, #5851)
