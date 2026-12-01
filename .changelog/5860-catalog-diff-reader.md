---
section: Fixed
audience: internal
---

- `scripts/brief-catalog.mjs` reads the diff the same way under a host's colour, path-quoting, `+++`-content and external-diff settings: a `color.diff=always` host no longer hides every added line, a non-ASCII changed path matches an exact path trigger, an added line that begins with `++` reaches the diff regex, and a `diff.external` driver no longer replaces the patch. (refs #5860)
