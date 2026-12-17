---
section: Changed
audience: internal
---

- The nightly known-red baseline marks the terraform-ls warm-clean row intermittent: after #6298 merged the scheduled master run 50050290664 and branch run 50088515795 burned it (1546 and 1567 ms of 1500 ms) while manual master run 50082336614 passed it at 977 ms, so by the standing admission rule one pass reads it intermittent instead of stale. (refs #6175)
