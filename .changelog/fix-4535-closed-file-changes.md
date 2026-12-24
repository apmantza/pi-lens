---
section: Fixed
audience: user
area: lsp
---

- **Rust, Go and Python files no longer read clean after another program changes their imports.**
  Before a diagnostics answer, pi-lens compares the closed files that a language
  server asked it to watch, in the asked file's own project too, and tells the
  server of each one that changed or was deleted. In a project too large to
  check, or with a folder that can be entered but not listed, the answer reads
  unconfirmed instead of clean. An open file that another program deletes is
  closed on its server, so a Rust, Python, TypeScript or Go file that imports it
  reports the missing module. For files that are not open, servers that ask to
  watch no files, TypeScript's among them, are not covered: such a file can
  still read clean.
  (refs #4535)
