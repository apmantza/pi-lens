---
section: Fixed
audience: user
area: blockers
---

- **Late linter findings are told once and named in the terminal.** A late row
  is not sent again until its file is written; an error still reported then
  comes as one short line, in full if fixed and back, and a
  warning that became an error is told again. While pi is idle, one error starts at most one
  request per prompt of yours. Late scanner findings follow the same rule, in
  plain words ("opengrep found 1 warning:"). Rows the size
  limit cuts come later, and the heading says so ("7 of 12 here"). With
  `contextInjection.show` on, a line names what an edit added.
  The note that a finding is outdated comes once. "Address 🔴 blockers before
  continuing" appears only with a blocker, an error or a failed test.
  (refs #6623)
