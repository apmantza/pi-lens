---
section: Changed
audience: internal
---

- **SonarCloud analysis now runs from CI, with coverage from the Unit shards of a push to master.** The `SonarCloud scan (advisory)` job of `ci.yml` merges each shard's lcov report and scans with `sonar-project.properties`, so the quality gate's new-code coverage condition can run; pull request shards build and test as before. (refs #6266)
