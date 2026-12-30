---
section: Fixed
audience: user
area: runners
---

- **A linter that rejected its config, or never read it, is not clean.** The notice
  names the config. Covers clippy, taplo, PSScriptAnalyzer and others. htmlhint now uses a project's `.htmlhintrc`. A slow clippy
  test build no longer pauses clippy for the session. (refs #6735)
