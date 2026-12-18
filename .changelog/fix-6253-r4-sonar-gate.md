---
section: Fixed
audience: internal
---

- **Clear the remaining Sonar gate issues in CI and helper scripts.** The coverage workflow installs from the lockfile without lifecycle scripts and runs only the needed prepare pieces explicitly, the lcov argument parser checks argv length, and the Sonar processing verdict flattens control characters before logging. (refs #6253)
