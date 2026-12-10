---
section: Fixed
audience: user
area: lsp
---

- **Pull-capable language servers answer edits at once instead of on a timer.** The client now declares the `textDocument.diagnostic` client capability, so the JSON, CSS, HTML and Svelte servers answer the diagnostics pull they used to refuse, and pyright registers its pull. A clean warm edit on those servers went from about 800 ms to 250 to 500 ms on the primary-only path, and pyright's from about 850 ms to about 450 ms. A server that still refuses the pull is treated as a push server for the session, and every failed pull is recorded. An empty answer that names the edited document version (typos) now settles a wait that sent that version, and an auxiliary server that keeps running to its own deadline is demoted again even behind a slow primary. (refs #6014)
