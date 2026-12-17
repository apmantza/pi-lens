---
section: Fixed
audience: internal
---

- Every real-session case in the #5998 formatter test file now shares one 60 s block budget sized from the six-prompt case's measured loaded runtime, replacing its default 5 s cap and per-case arguments. (refs #6309)
