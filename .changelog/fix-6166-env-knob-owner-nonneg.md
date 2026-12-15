---
section: Changed
audience: user
area: config
---

- **Settings where zero is a value now read a whole number.** `PI_LENS_AUX_GRACE_MS`, `PI_LENS_LATE_AUX_REARM_TTL_MS`, `PI_LENS_LSP_WARMUP_RETRY_BACKOFF_MS`, `PI_LENS_TSSERVER_SYNC_GRACE_MS` and `PI_LENS_VULTURE_MIN_CONFIDENCE` give the default for `12ms` (it was 12), and `1e3` is 1000. `PI_LENS_VULTURE_MIN_CONFIDENCE=-5` is 60, not 0. `PI_LENS_READ_GUARD_RELOCATION_WINDOW_PER_EDIT=0` now means no per-edit growth, where it was 20. (refs #6166)
