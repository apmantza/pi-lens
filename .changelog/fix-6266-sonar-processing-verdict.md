---
section: Fixed
audience: internal
---

- **The SonarCloud coverage workflow now waits for report processing and fails when the task fails.** `sonar-coverage.yml` polls the Compute Engine task from `.scannerwork/report-task.txt` after the scan, so a rejected report reds the advisory nightly instead of staying green while master has no analysis. (refs #6266)
