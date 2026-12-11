---
section: Fixed
audience: user
area: host
---

- **Anchor edits from pi-better-edit now clear a stale read binding when it sends ranges.** The extension reports the line range each edit resolves to, and the read guard accepts the edit when a newer read delivered exactly those lines unchanged, even after another writer changed the file elsewhere or the file passes 3,000 lines. A range that is not exactly `{ from, to }` is ignored with one record per reason per session. A supplied range now also has to fall inside a read, as for every other range-reporting edit tool. An edit that sends malformed line numbers is now blocked, and one that names billions of lines is now checked; both used to pass unchecked. (refs #5920)
