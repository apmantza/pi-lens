---
section: Added
audience: user
area: blockers
---

- **A warning on a line the agent edits can now block like an error.** Turn it on with
  `--lens-warnings-as-errors` or `warningsAsErrors.enabled` in `~/.pi-lens/config.json`.
  Such a warning stops the turn, counts as an error in the widget and footer, and gates
  the commit guard until it is fixed, also when a later write leaves it advisory. Warnings
  elsewhere in the file, info and hints, and findings marked false-positive or suppressed
  stay advisory. (refs #5910)
