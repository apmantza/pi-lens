---
section: Changed
audience: internal
---

- The nightly LSP conformance matrix probes twelve more rules: how a server handles the watched-file events the client sends for its own writes (the evidence for `skipUnopenedCreatedWatch` and `echoesOwnNotice`), whether a cancelled request still gets a response, the pull family (an `unchanged` report only for a pull that carried a result id; related documents, refreshes and ServerCancelled are recorded, since the client declares none of them), and whether the server's position encoding is one the client offered. The client row now judges five client obligations (`initialized` once, shutdown then exit, balanced open and close, close after open, rising change versions) on every measured server's trace, from a document the client opens, changes and closes itself and from its graceful shutdown. Report-only; no client behaviour changes. (refs #6279)
