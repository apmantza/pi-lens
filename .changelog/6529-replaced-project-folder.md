---
section: Fixed
audience: user
area: lsp
---

- **A language server is restarted when its project folder was deleted and made again.** This
  happens when a git worktree is added again or a project is cloned again at the same path. The
  old server kept running in the deleted folder, and Swift's server then reported broken files as
  clean for the rest of the session. The next check now starts one new server. (refs #6529)
