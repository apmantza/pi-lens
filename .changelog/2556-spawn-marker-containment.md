---
section: Fixed
audience: internal
---

- The LSP spawn marker takes only an absolute `--config` path strictly inside the temp directory, on whole path segments: a sibling of the temp directory, a relative or empty value and the temp directory itself get no registry marker, and `pr-worktree close` refuses a worktree on another Windows drive (refs #2556).
