---
section: Changed
audience: internal
---

- GitHub's nightly `tool-smoke` workflow now fails on any row that did not run unless declared absent with a reason (OmniSharp, Groovy, Swift, Haskell, Nix), fails if a declared-absent row runs, reports `covered-by-primary` rows instead of skipping them, sets up JDK 25 and jdtls before the handshake layer for all layers while keeping JDK 21 default, removes the stale ElixirLS gate exemption, and excludes `ruby-lsp` gem stubs from the managed tool-tree cache. (refs #6735, #6475)
