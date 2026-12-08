---
section: Fixed
audience: user
area: blockers
---

- **Files a git merge brings in are no longer checked as the agent's own edits.** A successful `git merge --no-commit` (and the same for `pull --no-commit` and `merge --squash`) staged the other side's files, and the turn reported findings in them as blockers. Those files are now skipped, and a `git checkout <ref> -- <file>` restore keeps its diagnostic refresh but withholds edit credit when Git status confirms the restored content. Named later edits and file-specific staging keep their checks; scope-wide staging such as `git add -A` can still hide later edits. A completed merge followed by an indexed agent patch keeps the patch's check. A refused integration keeps checks even when the shell masks its failure or an earlier call left a merge marker; no-commit cherry-pick and revert keep checks because Git leaves no reliable success token. (refs #5896)
