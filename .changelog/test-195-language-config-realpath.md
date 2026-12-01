---
section: Fixed
audience: internal
---

- `tests/clients/language-config.test.ts` compares the dropped-key record's file by its real path, so the test passes on macOS, where the temp directory sits under the `/tmp` -> `/private/tmp` link. (refs #195)
