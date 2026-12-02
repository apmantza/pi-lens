---
section: Changed
audience: internal
---

- The two private backslash-to-slash folds (`normalizedPath` in `clients/language-config.ts`, and an inline `replaceAll` in `clients/out-of-band-changes.ts`) are gone: the first read the path through `toPosix` and the second needed no fold because `relativeInside` already returns a forward-slashed path. Cells drive both former sites. (refs #4907)
