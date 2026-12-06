---
section: Fixed
audience: user
area: runners
---

- **Every linter autofix now requires host project trust.** Project config and PATH binaries run only in a trusted project, markdownlint autofix enforces target-only writes on both lockfile and PATH routes, and package-wide fixers (Clippy, Dart) require an explicit `autofix.packageWide` opt-in in the project's `.pi-lens.json`, never the global config, and name any non-target modified files. Markdownlint autofix checks the CLI2 options file and the plain rules file alike, and declines when either is a `.markdownlint-cli2.cjs`/`.mjs` executable config or a `.markdownlint-cli2.yml` CLI2 never reads, is larger than 1 MiB, cannot be parsed, or defines negative globs. It also declines when the target path contains characters outside `[A-Za-z0-9_./-]` or a POSIX backslash, or when the CLI2 binary on PATH predates `--no-globs`. Each decline names its reason. (refs #3005, #5851)
