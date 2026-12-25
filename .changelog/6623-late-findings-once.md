---
section: Fixed
audience: user
area: blockers
---

- **Late linter findings are told once and named in the terminal.** A late row
  the session transcript still holds is not sent again, and the line pi draws
  says what was told. With `contextInjection.show` on, a line also names what
  pi-lens added to an edit or write.
  Late scanner findings follow the same rule, at turn end and when idle, and
  read in plain words ("opengrep found 1 warning:") with the rule's first
  sentence. The collapsed line names the key that expands it. (refs #6623)
