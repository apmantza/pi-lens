---
section: Fixed
audience: user
area: host
---

- **On Windows, a Git Bash drive path in a bash command now names the tracked file.** A `cat /c/repo/a.ts` is credited as a read, and a redirect, `rm`, `mv`, `cd` or `git -C /c/repo` resolves to `C:\repo` instead of `C:\c\repo`. A POSIX host keeps `/c/...` as a real directory. (refs #5972)
