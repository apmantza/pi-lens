---
section: Fixed
audience: user
area: lsp
---

- **Rust, Go and Python files no longer read clean after another program changes their imports.**
  Before a diagnostics answer, pi-lens compares the closed files that a language
  server asked it to watch, and tells the server of every one that changed or
  was deleted. A Rust module, a Go package two imports away, and a changed
  Python module are read again. It looks at the asked file's own project too,
  not only at the working directory. In a project too large to check, or with a
  folder that cannot be listed, the answer reads unconfirmed instead of clean.
  Servers that ask to watch no files, TypeScript's among them, are not covered:
  such a file can still read clean.
  (refs #4535)
