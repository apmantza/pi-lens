---
section: Fixed
audience: user
area: runners
---

- **Windows reports Go compile errors again.** `go vet` prefixes a compile error with `vet.exe: `, which pi-lens read as part of the file name. The cue, gleam and terragrunt formatters that pi-lens installs also run when they are not on PATH. (refs #6475)
