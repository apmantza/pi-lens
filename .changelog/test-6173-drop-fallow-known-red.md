---
section: Changed
audience: internal
---

- The nightly production-budget known-red baseline drops the fallow-lsp auxiliary row: runs 50289658415 and 50351403782 passed the cell at 1334 and 1337 ms of 1500 ms, so the strict row read stale and the nightly failed. (refs #6173)
