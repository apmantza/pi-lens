---
section: Changed
audience: internal
---

- **A nightly check that did not run now fails on GitHub.** The workflow sets up jdtls before its first use, keeps Ruby gem launchers out of the tool cache, runs the ElixirLS gate row, and names the five language servers it does not install. (refs #6735)
