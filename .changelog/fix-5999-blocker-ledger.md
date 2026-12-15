---
section: Fixed
audience: user
area: blockers
---

- **A blocker still in a file edited outside pi-lens now keeps the commit gate shut.** When a later look finds it again, the recorded blocker moves to the line it now sits on, so the session read, the footer and the commit gate keep reporting it instead of dropping it after three turns. A commit right after an outside edit is refused once and asks for a re-check before the record goes. An unreadable file keeps its footer rows, and a retired blocker no longer lingers in the commit gate's reason. (refs #5998, #5999, #5967)
