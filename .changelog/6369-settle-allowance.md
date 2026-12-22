---
section: Fixed
audience: user
area: lsp
---

- **The end of an answer no longer waits again for a slow auxiliary scanner.** Each scanner gets one 3 s allowance counted from when the file was sent to it; a scanner whose time is used up is read once, reported as a coverage gap if it has not answered, and left pending. (refs #6369)
