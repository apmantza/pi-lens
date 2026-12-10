---
section: Fixed
audience: user
area: blockers
---

- **A damaged commit-gate record no longer refuses every commit for good.** When the `--lens-guard` record is not valid JSON, the next clean write by a session that holds no blocker replaces it, and the commit goes through. The replacement is noted once in the health summary. A record that cannot be read at all (a permission error) now reads as unreadable instead of malformed, and its refusal names the file to repair. A record that parses, or whose freshness stamp is damaged, is still refused. (refs #5997)
