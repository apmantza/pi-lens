---
section: Fixed
audience: user
area: runners
---

- **Diagnostics checks no longer rewrite files under a project fix setting.** The check passes fix-off flags where the CLI accepts them, runs RuboCop on stdin and stylelint and markdownlint through their package API with fixing off, and skips a missing markdownlint or stylelint package instead of spawning a CLI that could write. Lint/ScriptPermission is not checked by the diagnostics pass (RuboCop skips it under --stdin). (refs #5310)
