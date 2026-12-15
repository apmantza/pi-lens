---
section: Changed
audience: user
area: config
---

- **Every numeric `PI_LENS_*` setting now reads one whole-number rule.** The value is a whole number with an optional `ms` and spaces, so `12ms` is 12 everywhere. `10s`, `2m`, `2e5`, `+7`, `-5`, `12MS` and decimals run on the default and are reported once in `/lens-perf`; `10s` and `2m` were 10 and 2 ms on about 14 timeouts. A decimal such as `1500.5` was floored or kept by every numeric setting except the log limits and `TREE_SITTER_CACHE_SCAN_CAP`, so `WARMUP_DELAY_MS=1500.5` now waits the 2000 ms default. A blank value reads as unset. `TOOLCALL_TOUCH_MS`, `INSTALL_TIMEOUT_MS` and `READ_GUARD_HASH_MAX_LINES` give the default for `0`; `READ_GUARD_RELOCATION_WINDOW_PER_EDIT` now takes `0`. (refs #6166)
