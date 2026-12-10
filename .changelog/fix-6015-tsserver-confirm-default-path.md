---
section: Fixed
audience: user
area: lsp
---

- **TypeScript edits are confirmed by tsserver's answer on the default path.** The tsserver diagnostics confirm used to run only when no auxiliary scanner was enabled, so with the default scanners a clean TypeScript edit waited the server's full 1000 ms and was called clean because nothing was published. The confirm now runs beside the scanners: a clean warm edit took about 700 ms instead of about 1020 ms, and the scanners' findings stay in the result. tsserver's answer now decides the edit even when an earlier edit's publish lands first, so back-to-back edits no longer read the previous edit's errors or its clean result. (refs #6015)
