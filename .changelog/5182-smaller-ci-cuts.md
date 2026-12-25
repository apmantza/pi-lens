---
section: Changed
audience: internal
area: config
---

- **A pull request spends fewer runner minutes.** The model check runs only the
  `formal/` folders the diff moves, the ast-grep self-scan runs once in the lint
  job instead of in every Unit shard, and the advisory LSP handshake job of
  install-smoke runs by dispatch only (the nightly runs the same command).
  (refs #5182, #3801)
