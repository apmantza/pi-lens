---
section: Fixed
audience: user
area: runners
---

- **A file pi-lens's own autofix rewrote beside your edit no longer reads as an outside change.** When the immediate autofix (a whole-package fixer such as `cargo clippy --fix`) also rewrote another file, the end-of-turn sweep reported that file as a change no tool explained and replayed it as one. (refs #5551)
