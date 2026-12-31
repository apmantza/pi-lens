---
section: Changed
audience: user
area: blockers
---

- **An unchanged blocker is no longer repeated at each turn end.** A turn that has other things to report leaves out the line of a file it did not write, when the conversation still shows that file's errors at their lines. The commit guard and `lens_diagnostics` still list every one. A line with a status note, such as "not re-checked", is still repeated. (refs #6815)
