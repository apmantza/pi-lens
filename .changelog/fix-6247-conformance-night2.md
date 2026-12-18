---
section: Fixed
audience: internal
---

- **The nightly LSP conformance matrix now skips cancelled probes, keeps error responses inconclusive except the LSP 3.18 rename RequestFailed refusal, and reads save=none as n/a.** Five auxiliary fixtures carry clean text for the stale-burst probe, and the nightly provisions elixir-ls, Lean, ocamllsp and shuck under the managed tool tree. (refs #6247)
