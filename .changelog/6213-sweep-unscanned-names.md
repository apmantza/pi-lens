---
section: Fixed
audience: user
area: host
---

- **Slow filesystems no longer starve the settled sweep.** Recordability is checked as each file is reached. Timeout records name the known unscanned file relative to the session root and count entries not yet classified, without further filesystem checks. (refs #6213)
