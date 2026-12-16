---
section: Changed
audience: internal
---

- **SonarCloud analysis now runs from a nightly workflow, with coverage from the Unit suite.** `sonar-coverage.yml` runs the five Unit shards under V8 coverage, merges their lcov reports and scans with `sonar-project.properties`, so the quality gate's new-code coverage condition can run; the required `ci.yml` run is unchanged. (refs #6266)
