---
section: Changed
audience: user
area: config
---

- **Settings that cannot take zero now read the leading integer of their value.** `12ms` now sets `PI_LENS_INSTALL_TIMEOUT_MS`, `PI_LENS_INSTALL_LOCK_TIMEOUT_MS`, `PI_LENS_LSP_SYNC_BUDGET_MS`, `PI_LENS_LSP_NOTIFY_BUDGET_MS`, `PI_LENS_LSP_NOTIFY_WEDGED_CAP_MS`, `PI_LENS_LSP_NOTIFY_STALL_CPU_SAMPLE_MS`, `PI_LENS_LSP_WORKSPACE_PULL_MS`, `PI_LENS_LSP_WORKSPACE_PER_FILE_MS`, `PI_LENS_LSP_WORKSPACE_PREOPEN_CHUNK`, `PI_LENS_LSP_AUX_NOTIFY_INFLIGHT`, `PI_LENS_SEQUENCE_READ_BUDGET_MS` and `PI_LENS_GRAPH_CHECKPOINT_EVERY_FILES`, where it was the default. `1e3` now reads as 1, not 1000, and a fraction rounds down. (refs #6166)
