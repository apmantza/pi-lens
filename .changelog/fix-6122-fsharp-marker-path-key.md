---
section: Fixed
audience: internal
---

- The #6050 analyzed-marker wait fixture now derives its file path and file-URI spellings from the host's own root and the repo's one file-URI producer, so the Windows lane no longer keys the analyzed marker under the raw URI string and miss every wait. (refs #6122)