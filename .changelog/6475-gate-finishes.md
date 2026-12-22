---
section: Fixed
audience: internal
---

- The nightly tool-smoke harness no longer ends halfway and reads as passed: `smoke-tools.mjs` holds its process until `main()` settles, prints each row as it is decided, fails a missing row or an empty report by name, and the notifier treats a success step with no report as red (refs #6475).
