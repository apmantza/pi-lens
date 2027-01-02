---
section: Added
audience: user
area: host
---

- **Claude hears when an edit breaks another file.** The Claude Code edit hook now also checks the files that depend on the edited file and lists their errors in its report. It waits at most 2 seconds for them, and says `dependents not fully checked` and why when some did not answer. pi and the hook also check a dependent that was edited earlier, which could be left out before. (refs #6776)
