---
section: Fixed
audience: user
area: runners
---

- **A Markdown edit now lints only the edited file.** When a project's
  `markdownlint-cli2` config listed `globs`, each edit linted every file they
  match, which took seconds in a large project. A clean file also got a warning
  that the linter failed whenever another file had findings. A file the linter
  did not read is now shown as skipped, not clean. (refs #1884)
