---
section: Fixed
audience: user
area: blockers
---

- **Files a git merge brings in are no longer checked as the agent's own edits.** After a successful `git merge --no-commit`, `pull --no-commit` or `merge --squash`, the other side's staged files are skipped instead of reported as blockers. A `git checkout <ref> -- <file>` restore keeps its diagnostic refresh but withholds edit credit. Named later edits, file-specific staging, an indexed agent patch after a completed merge, and a file named after `--` (even one starting with a dash) keep their checks; scope-wide staging such as `git add -A` can still hide later edits. A refused integration keeps checks even when the shell masks its failure or an earlier call left a merge marker. (refs #5896)
