---
section: Changed
audience: user
area: config
---

- **Every numeric `PI_LENS_*` setting now reads one whole-number rule.** The value is a whole number with an optional `ms` and spaces, so `12ms` is 12 everywhere. `10s`, `2m`, `2e5`, `1e3`, `+7`, `12.5`, `-5` and `12MS` run on the default and are reported once in `/lens-perf`; `10s` and `2m` were 10 and 2 ms on about 14 timeouts and budgets. A setting that is set but blank reads as unset, with no report. A setting that cannot be zero (`TOOLCALL_TOUCH_MS`, `INSTALL_TIMEOUT_MS`, `READ_GUARD_HASH_MAX_LINES`) gives the default for `0`. `READ_GUARD_RELOCATION_WINDOW_PER_EDIT` now takes `0`, which it ignored. The log limits read the same text. (refs #6166)
