---
section: Fixed
audience: user
area: lsp
---

- **A clean rust file no longer reads "check timed out" after an early timer.** `lsp_diagnostics` waits out rust-analyzer's 1500 ms begin window before it trusts an empty answer. The wait ended on a timer, and a timer can fire a millisecond before the clock the verdict reads, so the verdict still found the answer inside the window and reported a timeout. The wait now ends only when that clock has reached the window's end. (refs #6257)
