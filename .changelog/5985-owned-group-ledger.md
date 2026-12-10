---
section: Fixed
audience: user
area: host
---

- **Helper processes a tool or language server leaves behind now end with pi-lens.** A runner or language server can start helpers that outlive it in its process group, such as a build server or a process that ignores SIGTERM after a timeout. pi-lens now keeps owning that group after the tool exits, and ends it only while a member still carries pi-lens's own owner tag. On Linux the group ends when pi-lens exits; on macOS, after a SIGKILL, or when the owner check cannot run, pi-lens keeps a record that the next start uses to end it. A language server launch cancelled by a session reset now ends its whole process group. (refs #5985)
