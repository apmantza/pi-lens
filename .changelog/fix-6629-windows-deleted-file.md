---
section: Fixed
audience: user
area: lsp
---

- **On Windows a deleted file with a capital letter is closed in its language server.** After
  `Dep.ts`, or the folder that holds it, was deleted, pi-lens looked it up as
  `dep.ts`, so the server kept answering from the old text and a file that
  imports it could read as clean. A deleted Rust module such as `Live.rs` is
  now also found when a file still declares it. (refs #6629)
