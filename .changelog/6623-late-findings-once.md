---
section: Fixed
audience: user
area: blockers
---

- **Late linter findings are told once and named in the terminal.** A late row
  is not sent again until its file is written; if a checker still reports it
  then, it is told again. While pi is idle, one error starts at most one
  request per prompt of yours. Late scanner findings follow the same rule, in
  plain words ("opengrep found 1 warning:"), errors first. Rows that the size
  limit cuts come later, and the heading says so ("7 of 12 here"). With
  `contextInjection.show` on, a line also names what pi-lens added to an edit.
  The note that a finding is outdated comes once. "Address 🔴 blockers before
  continuing" appears only with a blocker, an error or a failed test.
  (refs #6623)
