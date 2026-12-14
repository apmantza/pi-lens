---
section: Fixed
audience: user
area: host
---

- **Linux process sampling now reads `/proc` directly instead of calling `pidusage`.** On Linux, `pidusage` could leave a `/proc/<pid>/stat` file descriptor open when a short-lived child exited mid-read, leaking descriptors over long host sessions. Reading `/proc/<pid>/stat` directly with `fs.promises.readFile` avoids descriptor leaks and extra subprocesses, while macOS stays on `pidusage` and Windows keeps its guarded CIM path. (refs #6139)
