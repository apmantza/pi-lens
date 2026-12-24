---
section: Fixed
audience: user
area: host
---

- **pi no longer risks an abort at exit while a cache is being compressed.** The process could end with SIGABRT when it stopped its background cache writer in the instant that writer was creating a gzip stream. (refs #6448)
