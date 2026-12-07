---
section: Fixed
audience: user
area: blockers
---

- **Files a git merge brings in are no longer checked as the agent's own edits.** A successful `git merge --no-commit` (and the same for `pull --no-commit`, `cherry-pick -n`, `revert -n` and `merge --squash`) staged the other side's files, and the turn reported findings in them as blockers. Those files are now skipped, and a `git checkout <ref> -- <file>` restore keeps its diagnostic refresh but no longer claims the content as an edit. A file the agent edits afterwards is checked when it is not staged. (refs #5896)
