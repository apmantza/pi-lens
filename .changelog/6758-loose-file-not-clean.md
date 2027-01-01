---
section: Fixed
audience: user
area: lsp
---

- **A file with no project is no longer read clean after an edit.** A loose Rust, C#, F# or Lean file now reads "not checked", saying that no project file was found. It holds no commit, and a blocker recorded while the project file existed stays until the file is back in a project or is deleted. The full scan also stops advising a re-run for such files. (refs #6758)
