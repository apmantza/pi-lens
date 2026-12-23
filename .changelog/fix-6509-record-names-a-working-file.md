---
section: Fixed
audience: user
area: install
---

- **Managed tools are recorded only after their installed file starts.** A download that
  does not start no longer replaces a working tool, a tool whose file changed
  behind its record is downloaded again, and records written by an older
  version download each tool once, one per session. A version that fails its
  start check is not downloaded again for a day or until a newer one appears,
  ktlint and SpotBugs are not downloaded without Java, and a linked `tools`
  folder is refused before anything is downloaded. A missing runtime is
  reported to you with what to install. (refs #6509)
