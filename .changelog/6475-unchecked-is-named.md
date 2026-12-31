---
section: Fixed
audience: user
area: runners
---

- **Without Node.js, an unchecked file no longer reads as clean.** On pi's
  standalone binary, the notice now names each linter that needs a missing
  runtime, and a language server that cannot start says that it needs Node.js.
  A linter that timed out, had no time left, or found that no build target
  includes the file also keeps it unconfirmed on every write. (refs #6475)
