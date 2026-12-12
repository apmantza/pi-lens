---
section: Fixed
audience: user
area: lsp
---

- **Untrusted projects now say why their checks are off.** When pi has not trusted a project, the edit result, `lens_diagnostics` (per file and in the full sweep) and the coverage notice name the refusal instead of "could not be started", and you and the model are told once per session to run `/trust` or start a headless run with `--approve`. (refs #6098)
