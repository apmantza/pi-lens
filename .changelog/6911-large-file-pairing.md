---
section: Fixed
audience: user
area: runners
---

- **The host no longer freezes for minutes after an edit to a large generated file.** In a file over 2 MiB with a very long line and hundreds of findings, pairing the earlier blockers with the new ones hashed that line once per pair and held the host's only thread for many minutes. (refs #6911)
