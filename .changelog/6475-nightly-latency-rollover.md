---
section: Fixed
audience: internal
---

- The nightly harness keeps the latency rows written just before a log rollover, and the SonarCloud gate moved to the coverage workflow so a red Sonar gate no longer reds the tool smoke (its rollup and persist jobs still can). (refs #6475)
