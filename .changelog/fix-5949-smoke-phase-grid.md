---
section: Added
audience: internal
---

- **The nightly LSP smoke runs a phase grid on every gated row.** Each row answers six phases (finding appears, fix reads confirmed clean, repeat write stays silent, created module seen, second project, never-dirty file confirmed clean), or cites an open issue for the phase it cannot run; a governance census fails closed on a missing cell or a cell citing only closed issues. The nightly also runs the opt-in live suites against the managed TypeScript. (refs #5949)
