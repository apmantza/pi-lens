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
  a first install of ktlint or SpotBugs does not download without Java, and a
  background update refuses a linked `tools` folder before it downloads
  anything. A missing runtime is reported to you with what to install.
  (refs #6509)
