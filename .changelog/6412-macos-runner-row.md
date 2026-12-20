---
section: Fixed
audience: user
area: host
---

- **A spawned command's registry row lands during macOS session startup.** A child row queued while the host entry is still being written now waits for the serialized registry write instead of being dropped when the file is not on disk yet; a row with no host entry behind it drops without running the identity read or recreating a removed home. (refs #6412)