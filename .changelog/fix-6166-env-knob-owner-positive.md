---
section: Changed
audience: user
area: config
---

- **Numeric `PI_LENS_*` settings now read one rule per kind.** A setting that cannot be zero reads the leading integer, so `12ms` is 12 for `INSTALL_TIMEOUT_MS`, `INSTALL_LOCK_TIMEOUT_MS`, `LSP_SYNC_BUDGET_MS`, `LSP_NOTIFY_BUDGET_MS`, `LSP_NOTIFY_WEDGED_CAP_MS`, `LSP_WORKSPACE_PULL_MS`, `SEQUENCE_READ_BUDGET_MS` and six more, and `-5`, `0` or `Infinity` give the default (`TOOLCALL_TOUCH_MS` was 0, `CASCADE_NEIGHBOUR_BUDGET` was 5). A setting where zero is a value reads a whole number, so `12ms` is the default for `AUX_GRACE_MS`, `LATE_AUX_REARM_TTL_MS`, `LSP_WARMUP_RETRY_BACKOFF_MS` and `VULTURE_MIN_CONFIDENCE`. A refused value is reported once in `/lens-perf`. (refs #6166)
