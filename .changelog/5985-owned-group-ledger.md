---
section: Fixed
audience: user
area: host
---

- **Helper processes a tool or language server leaves behind now end with pi-lens.** A runner or language server can start helpers that outlive it in its process group, such as a build server or a process that ignores SIGTERM after a timeout. pi-lens now keeps owning that group after the tool exits: it is ended when the host exits, and a host killed with SIGKILL leaves a record the next pi-lens start uses to end it. A language server launch cancelled by a session reset now ends its whole process group. Linux and macOS only. (refs #5985)
