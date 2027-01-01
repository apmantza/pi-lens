---
section: Changed
audience: user
area: blockers
---

- **An unchanged blocker is no longer repeated at each turn end.** A turn that has other things to report leaves out the line of a file it did not write, when the conversation still shows that file's errors at their lines. The commit guard and `lens_diagnostics` still list every one. A line that says it was not re-checked, or why it stands although its own tool is silent, is still repeated; a line whose only note is that its age is unknown is left out like any other. (refs #6815)
