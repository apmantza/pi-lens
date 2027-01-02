---
section: Added
audience: user
area: security
---

- **While pi-lens is on, command output hides known token shapes from the agent.** Bash and
  PowerShell results show `[REDACTED:kind]` where they printed a token of a
  known shape, and the saved session holds the same text. This is a floor, not
  a guarantee, and `read` still shows a file as it is. (refs #2804)
