---
section: Fixed
audience: user
area: config
---

- **A negative or zero value no longer gives a zero or tiny budget.** `-5` now reads as the default for `PI_LENS_TOOLCALL_TOUCH_MS` (it was 0), `PI_LENS_CASCADE_NEIGHBOUR_BUDGET` (5), `PI_LENS_CASCADE_TRANSITIVE_DEPTH` (1), `PI_LENS_LSP_RENAME_NOTIFY_TIMEOUT_MS` (50), `PI_LENS_DIRECT_LSP_NEGATIVE_TTL_MS` (30 s), `PI_LENS_READ_GUARD_HASH_MAX_LINES`, `PI_LENS_READ_GUARD_RELOCATION_WINDOW_MIN` and `PI_LENS_READ_GUARD_RELOCATION_WINDOW_MAX`. `PI_LENS_INSTALL_LOCK_TIMEOUT_MS=-5` is no longer a deadline already past, and `PI_LENS_INSTALL_TIMEOUT_MS=0` is the default, not a 0 ms spawn budget, and `Infinity` gives that default, not the 30 s spawn fallback. (refs #6166)
