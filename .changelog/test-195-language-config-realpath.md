---
section: Fixed
audience: internal
---

- `tests/clients/language-config.test.ts` and `tests/clients/language-profile.test.ts` compare the paths the resolvers record by their real path, so they pass under a symlinked temp directory, as on macOS (`/tmp` -> `/private/tmp`). (refs #195)
