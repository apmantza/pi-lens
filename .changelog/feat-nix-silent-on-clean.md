---
section: Fixed
audience: user
area: lsp
---

- **Nix files now report clean on the first touch.** `nil` publishes findings
  when a file opens and says nothing when the file is clean, so every clean
  `.nix` file paid the full wait and came back unconfirmed. Treating that silence
  as a clean answer makes `lsp_diagnostics` and turn-end checks finish quickly on
  Nix files.
