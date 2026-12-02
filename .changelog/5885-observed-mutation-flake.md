---
section: Fixed
audience: internal
---

- The observed-mutation integration tests no longer end a wait on a count of timer turns or on the production settle deadline, so a loaded runner can no longer read zero dispatched pipelines. (refs #5885)
