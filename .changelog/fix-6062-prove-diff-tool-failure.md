---
section: Fixed
audience: internal
---

- `Prove diff` no longer ends in `tool failure` on tests that import `dist/` or fail the mutation dry run outside the diff (refs #6062): both trees now run `build:dist` after the build, and a dry run that fails on a test that is not the PR's own, covers no changed line and passes when run alone drops it, names it under `mutate ... test file(s) dropped after failing the dry run` and retries once.
