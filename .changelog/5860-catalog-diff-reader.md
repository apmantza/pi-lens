---
section: Fixed
audience: internal
---

- `scripts/brief-catalog.mjs` reads the diff the same way under any git config: a `color.diff=always` host no longer hides every added line, a non-ASCII changed path matches an exact path trigger, and an added line that begins with `++` reaches the diff regex. (refs #5860)
