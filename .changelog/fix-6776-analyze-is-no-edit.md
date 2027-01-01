---
section: Changed
audience: user
area: host
---

- **Asking for diagnostics is no longer an edit.** `pilens_analyze` checks the file and refreshes symbol search, but no longer adds the file to the `pilens_turn_end` list; pass `files` to `pilens_turn_end` for a file no after-edit hook reported, and it says so when nothing was checked. `pi-lens-analyze` records an edit only for a PostToolUse payload of an edit tool or for `--hook` without a payload, so a hook that pipes a payload without `hook_event_name`, or passes `--file` without `--hook`, no longer registers the file. (refs #6776)
