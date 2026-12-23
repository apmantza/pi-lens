---
section: Fixed
audience: user
area: lsp
---

- **Dockerfile and Gleam fixes are checked again after the first open.** The official Docker language server now gets the document re-opened on each edit, and Gleam no longer loses its clearing answer when a file was written just before the server started. (refs #5961)
