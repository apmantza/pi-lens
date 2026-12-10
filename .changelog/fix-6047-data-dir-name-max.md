---
section: Fixed
audience: user
area: blockers
---

- **Long project paths now keep their cache directories usable.** Project data directory names stay within the filesystem component limit, so cache inspection no longer blocks commits solely because the project root is long. Existing writable directory names stay unchanged. (refs #6047)
