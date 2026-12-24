---
section: Fixed
audience: user
area: lsp
---

- **Edits stay inside the session folder when a link moves or a name holds a backslash.** A server edit
  that moves a link has each later change checked against where the link now
  leads, and stops at the first change that would leave the workspace.
  `ast_grep_replace` checks the file it rewrites by the name the file system
  uses. A lock release creates its own marker file, never writes through an
  existing one, and records when it could not.
