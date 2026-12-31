---
section: Fixed
audience: user
area: runners
---

- **Without Node.js, an unchecked file no longer reads as clean.** On pi's
  standalone binary, the notice now names each linter that needs a missing
  runtime, and a language server that cannot start says that it needs Node.js.
  A linter paused after a timeout also keeps the file unconfirmed on later
  writes. (refs #6475)
