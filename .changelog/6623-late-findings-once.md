---
section: Fixed
audience: user
area: blockers
---

- **Late linter findings are told once and named in the terminal.** A late row
  is not sent again until its file is written. An error still reported then
  comes as one short line, or in full if it was fixed and came back or a
  compaction removed its text. Rows the size limit cuts come later ("7 of 12
  here"). While pi is idle, one error starts at most one request per prompt.
  When a second edit replaces a running linter, the next run lists the first
  edit's new warnings. "No action required" no longer heads a part with an
  error, and dismissed findings read "2 hidden because you marked them". With
  `contextInjection.show` on, a line names what an edit added. (refs #6623)
