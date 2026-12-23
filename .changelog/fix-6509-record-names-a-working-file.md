---
section: Fixed
audience: user
area: install
---

- **Managed tools are recorded only after their installed file starts.** A download that
  does not start no longer replaces a working tool, a tool whose file changed
  behind its record is downloaded again, and records written by an older
  version download each tool once, one per session. (refs #6509)
