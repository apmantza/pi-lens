---
section: Fixed
audience: internal
---

- **Provision dune beside ocaml-lsp and gate its PATH precondition.** tool-smoke copies dune 3.25.0 from the same opam switch as ocaml-lsp-server 1.21.0, links it on PATH, and warns once while withdrawing ocamllsp when it is installed without dune. (refs #6247)
