---
section: Fixed
audience: user
area: tools
---

- **ast-grep searches no longer start npm when a direct binary exists.** Lookup asked a cached `npx` copy before the ast-grep that pi-lens ships, and then ran every search through npm. A search took about 450 ms instead of 6 ms. `npx` is now the last choice before an install. (refs #4835)
