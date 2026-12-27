---
section: Added
audience: user
area: runners
---

- **pi-lens treats files marked `linguist-generated` in `.gitattributes` as generated.** A `set` or `true` answer from `git check-attr` skips normal analysis while secret scanning keeps covering the file; false/unset does not count, a global git attribute applies only where repository attributes leave the path open, and a failed git read keeps the old path/content rules with a bounded record. (refs #6647)
