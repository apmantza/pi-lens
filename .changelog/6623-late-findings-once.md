---
section: Fixed
audience: user
area: blockers
---

- **Late linter findings are told once and named in the terminal.** A late row
  the session transcript still holds is not sent again, and the line pi draws
  says what was told. With `contextInjection.show` on, a line also names what
  pi-lens added to an edit or write.
  Late scanner findings follow the same rule, in plain words ("opengrep found 1
  warning:"), errors first. Rows that the size limit cuts come in the next
  message. The collapsed line names the key that expands it.
  The note that a finding is outdated comes once, and again only when the
  finding is confirmed or changes. "Address 🔴 blockers before continuing"
  appears only with a blocker, an error or a failed test.
  (refs #6623)
