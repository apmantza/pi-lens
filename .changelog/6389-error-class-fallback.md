---
section: Fixed
audience: internal
area: host
---

- **A thrown non-Error reads as `unknown error` in both degradation reasons.** `faultDetail` answered
  a bare `error` and the complexity-delta record recorded the thrown value's type, so one throw read
  two ways. Both call the shared `errorClassName` leaf now, and a census refuses a new copy.
  (refs #6389)
