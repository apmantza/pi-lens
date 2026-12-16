---
section: Changed
audience: internal
---

- **SonarCloud analysis now runs from CI with the Unit shards' coverage.** The `SonarCloud scan (advisory)` job of `ci.yml` merges each shard's lcov report and scans with `sonar-project.properties`, which replaces `.sonarcloud.properties`, so the quality gate's new-code coverage condition can run. (refs #6266)
