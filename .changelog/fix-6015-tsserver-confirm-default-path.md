---
section: Fixed
audience: user
area: lsp
---

- **TypeScript edits are confirmed by tsserver's answer on the default path.** The tsserver diagnostics confirm used to run only when no auxiliary scanner was enabled, so with the default scanners a clean TypeScript edit waited the server's full 1000 ms and was called clean because nothing was published. The confirm now runs beside the scanners: a clean warm edit took about 700 ms instead of about 1020 ms, and the scanners' findings stay in the result. A clean diagnostics pull also ends the wait at once instead of holding it 250 ms for a retry that could not change the answer. (refs #6015)
