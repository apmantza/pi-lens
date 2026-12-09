---
section: Fixed
audience: user
area: blockers
---

- **A Windows `git checkout --theirs` restore no longer keeps the agent's credit.** The opaque-mutation scan looked up git's forward-slashed index listing with a backslash key for any file below the repo root, so the conflict-side comparison never ran there; the pathspec and the key now use git's spelling. (refs #5973)
