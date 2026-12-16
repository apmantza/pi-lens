---
section: Fixed
audience: internal
---

- A scheduled `install-smoke.yml` or `grammar-health.yml` run with a failed or cancelled job now files or refreshes one tracking issue per workflow, named by the red job set, and a macOS leg that never got a runner is rerun once first. (refs #6238)
