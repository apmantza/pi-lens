---
section: Fixed
audience: user
area: blockers
---

- **A commit no longer passes silently when a linter did not check a staged file.** With `--lens-guard`, a linter that is paused after a timeout, or gave no answer for another reason, now refuses the commit once and says why. Committing the same content again accepts the gap and records it. A linter that failed still refuses every time. (refs #6759)
