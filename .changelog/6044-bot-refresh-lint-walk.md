---
section: Fixed
audience: internal
---

- Forwarded `options.testCorpus` through `lintLocalPrBody` (`scripts/check-pr-body.mjs`) and reused one per-file `testCorpus` walk in `tests/scripts/bot-refresh-pr-body-lint.test.ts`, cutting per-test duration from ~1.05 s to ~6-53 ms so CI shard 1 no longer times out at 5000 ms. (refs #6044)
