---
section: Fixed
audience: user
area: runners
---

- **A Windows-shaped path now finds its Dockerfile or Makefile on any host.** `detectFileKind` and the LSP language lookup read the last segment with the host's path rules, so on Linux `C:\work\Dockerfile` matched no basename pattern while `C:/work/Dockerfile` did. They now share one shape-aware basename with the other file lookups, and a POSIX file whose name contains a backslash is no longer split at it by the language registry or the formatter cache invalidation. (refs #4907)
