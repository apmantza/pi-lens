---
section: Fixed
audience: user
area: blockers
---

- **A second session's turn end no longer drops the first session's fix marks.** The record of which files a turn already autofixed was cleared for every session at once, so when a second session shared the process, its turn end dropped the first session's marks and the next edit of the same file ran the immediate autofix again. Each mark now belongs to the session that made it: it skips only that session's repeat autofix, and it clears at that session's turn end or when its run ends, so a subagent's fixes never suppress the parent session's autofix. (refs #6226)
