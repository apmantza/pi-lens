---
section: Changed
audience: user
area: host
---

- **Asking for diagnostics is no longer an edit.** `pilens_analyze` checks the file and refreshes symbol search, but no longer adds the file to the `pilens_turn_end` list; pass `files` to `pilens_turn_end` for a file no after-edit hook reported. (refs #6776)
