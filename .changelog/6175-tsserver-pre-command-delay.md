---
section: Changed
audience: user
area: lsp
---

- **Faster edits with classic TypeScript.** On a project served by `typescript-language-server`, pi-lens now asks for diagnostics as soon as it has sent the change, instead of waiting up to 300 ms for a pushed answer. A warm clean edit of a small file drops from about 315 ms to about 14 ms. Edits to one large file that arrive within half a second of each other can now take longer to answer. The `PI_LENS_TSSERVER_SYNC_GRACE_MS` environment variable is removed and no longer has any effect. (refs #6175)
