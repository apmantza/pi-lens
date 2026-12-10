---
section: Fixed
audience: user
area: blockers
---

- **Circular dependencies and config writes are no longer missed through a link.** Three places compared two spellings of one path as two paths. A circular dependency the whole-project scan found was missed on a later check of the same file under another spelling, the read guard stamped the edited file again when the pipeline named it through a link, and a write to the global config through a link left the language policy cache stale. (refs #2556)
