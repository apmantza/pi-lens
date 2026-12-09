---
section: Fixed
audience: user
area: blockers
---

- **A blocker no longer outlives its file being changed outside the agent's edits.** When a file with a recorded blocker is changed by something pi-lens did not analyse (an editor, a script, a checkout) and the language server cannot confirm the change, `lens_diagnostics` and the commit gate now drop the record instead of holding the commit forever. The file reads as not checked, never as clean. Deleting such a file releases the commit gate too. A re-check that times out or says nothing still clears nothing, a file whose bytes are unchanged keeps its blocker, and a file pi-lens cannot read keeps its blocker and says so once in the session log. (refs #5932)
