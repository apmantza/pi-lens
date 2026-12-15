---
section: Added
audience: user
area: config
---

- **A refused numeric setting is now reported once.** A `PI_LENS_*` number that is text, negative, or zero where zero is invalid runs on its default, and the `env-knob-invalid` row of `/lens-perf` and `pilens_health` names the setting and the refused text. (refs #6166)
