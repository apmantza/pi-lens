---
section: Fixed
audience: internal
---

- `Prove diff` no longer ends in `tool failure` on tests that import `dist/` or fail the mutation dry run outside the diff (closes #6062): both trees now run `build:dist` after the build, and a dry run that fails on a test the diff does not reach drops it, names it under `mutate ... test file(s) excluded` and retries once.
