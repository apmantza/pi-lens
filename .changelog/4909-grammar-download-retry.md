---
section: Fixed
audience: user
area: install
---

- **A git install now retries a failed grammar download once.** A network
  error, a stall, a 429 or a 5xx no longer leaves a parser missing after
  one try. An npm install is not affected: the parsers are in the package.
  (refs #4909)
