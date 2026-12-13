---
section: Added
audience: internal
---

- **The nightly tool smoke times a first clean LSP check.** A new `python-explicit-command` row launches Pyright through an explicit `lsp.serverOverrides` command beside the auto-discovered Python row, and its confirmed-clean cell reds over a stated multiple of its committed baseline (or "no baseline" when none is recorded), so a verdict that stays right but regresses in time reads red. (refs #6117)
